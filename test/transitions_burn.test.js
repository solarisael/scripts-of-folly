import { expect, test } from "bun:test";
import { engine } from "../src/engine/index.js";
import { gpu_lifecycle } from "../src/gpu/admission.js";
import { TRANSITION_MODE as mode, TRANSITION_PHASE as phase } from "../src/engine/abi.generated.js";
import { colors_of, create_page_transition, TRANSITION_MODES } from "../src/transitions/index.js";

function element(children, fills, writes) {
  const trace = [];
  const node = {
    trace,
    style: new Proxy({}, {
      set(object, key, value) {
        if (key === "display") trace.push(value);

        writes.push([key, value]);
        object[key] = value;
        return true;
      },
    }),
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; },
    append(child) { child.parent = this; },
    get isConnected() { return children.has(this) || this.parent?.isConnected === true; },
    remove() { children.delete(this); this.parent = null; },
    clear() { trace.push("clear"); node.blank = true; },
    getContext: kind => kind !== "2d" ? null : {
      clearRect: () => node.clear(),
      fillRect(...rect) { node.blank = false; fills.push(rect); },
      save() {}, scale() {}, beginPath() {}, rect() {}, moveTo(x, y) { node.edge = [x, y]; }, lineTo() {},
      closePath() {}, fill() { node.blank = false; }, stroke() {}, restore() {},
    },
  };

  return node;
}

function book({ reduced, reject, stopped, hidden, builtin, ...options } = {}) {
  const frames = new Map(), children = new Set();
  const draws = [], clears = [], events = [], fills = [], writes = [];
  let clock = 0, next = 0, host, fail = false, releases = 0, signal;

  const doc = Object.assign(new EventTarget(), {
    visibilityState: hidden ? "hidden" : "visible",
    body: { append: child => children.add(child) }, createElement: () => element(children, fills, writes),
    documentElement: { classList: { add() {}, toggle() {} }, style: { removeProperty() {} }, animate() {} },
    head: { append() {} }, getElementById: () => null,
    defaultView: Object.assign(new EventTarget(), {
      CustomEvent, innerWidth: 800, innerHeight: 600,
      matchMedia: () => ({ matches: reduced }), performance: { now: () => clock },
      requestAnimationFrame(callback) { frames.set(++next, callback); return next; },
      cancelAnimationFrame: id => frames.delete(id),
    }),
  });

  for (const name of ["started", "finished"])
    doc.addEventListener(`folly:transition-${name}`, ({ detail }) => events.push([name, detail]));

  if (stopped) gpu_lifecycle(doc).stop();

  async function open_burn_painter(canvas, request) {
    host = canvas;
    signal = request.signal;

    if (reject) throw new Error("no GPU");

    return {
      draw(frame) {
        draws.push(frame);
        canvas.blank = false;

        if (fail) throw new Error("draw failed");
      },
      clear() { clears.push(canvas.style.display); canvas.clear(); },
      dispose() { releases++; },
    };
  }

  const transition = create_page_transition({
    document: doc, mode: () => "burn", cover_ms: 100, reveal_ms: 100,
    colors: () => ({ paper: [1, 1, 1, 1], ink: [0, 0, 0, 1] }),
    ...(!builtin && { open_burn_painter }), ...options,
  });

  async function tick(time) {
    clock = time;

    for (const [id, fn] of [...frames]) if (frames.delete(id)) fn(time);

    await Promise.resolve();
  }

  return {
    doc, transition, tick, frames, draws, clears, events, children, fills, writes, api: engine(doc).api,
    fail() { fail = true; }, get host() { return host; }, get releases() { return releases; },
    get signal() { return signal; },
  };
}

test("burn covers before the update, waits for it and clears before hiding", async () => {
  expect(TRANSITION_MODES).toEqual(["burn", "ink", "fade", "off"]);
  const b = book();
  const { api, transition, tick, draws, frames, clears, events, writes } = b;
  const gate = Promise.withResolvers();
  let swaps = 0;
  b.doc.startViewTransition = () => { throw new Error("unexpected snapshot"); };
  await transition.warm();
  expect(draws[0]).toMatchObject({ mode: mode.COVER, progress: 0 });
  expect(clears).toEqual(["none"]);
  transition.lead([0.25, 0.5]);
  expect(draws.at(-1)).toMatchObject({ origin_x: 200, origin_y: 300, progress: 0 });
  expect(b.host["aria-hidden"]).toBe("true");
  expect(b.host.style).toMatchObject({ display: "block", position: "fixed", pointerEvents: "none" });
  const count = writes.length;
  const done = transition.run(() => {
    swaps++;
    expect(api.transition_phase()).toBe(phase.SWAP_READY);
    expect(draws.at(-1)).toMatchObject({ mode: mode.COVER, progress: 1 });
    return gate.promise;
  });
  await tick(50);
  expect(swaps).toBe(0);
  expect(draws.at(-1).progress).toBe(0.5);
  await tick(100);
  expect(swaps).toBe(1);
  expect(frames.size).toBe(0);
  gate.resolve();
  await Promise.resolve();
  expect(draws.at(-1)).toMatchObject({ mode: mode.REVEAL, progress: 0 });
  await tick(150);
  expect(draws.at(-1)).toMatchObject({ mode: mode.REVEAL, progress: 0.5 });
  expect(writes.length).toBe(count);
  await tick(200);
  await done;
  expect(writes.some(([key]) => key === "clip-path" || key === "style")).toBe(false);
  expect(clears).toEqual(["none", "block"]);
  expect(b.host.style.display).toBe("none");
  expect(frames.size).toBe(0);
  expect(events).toEqual(["started", "finished"].map(name => [name, { mode: "burn", painter: "host" }]));
  transition.dispose();
});

test("a slow fetch holds its cover without a frame loop", async () => {
  const { transition, tick, api, frames, draws } = book();
  await transition.warm();
  transition.lead();
  await tick(100);
  expect(api.transition_phase()).toBe(phase.HOLDING);
  expect(frames.size).toBe(0);
  await tick(5000);
  const done = transition.run(() => expect(draws.at(-1).progress).toBe(1));
  await Promise.resolve();
  expect(frames.size).toBe(1);
  await tick(5100);
  await done;
  transition.dispose();
});

for (const reveal of [false, true]) {
  test(`a second lead takes the ${reveal ? "reveal" : "cover"} without a gap`, async () => {
    const { transition, tick, draws, clears, api } = book();
    const changes = [];
    await transition.warm();
    const first = transition.run(() => changes.push(1));
    if (reveal) await tick(100);
    const time = reveal ? 150 : 50;
    await tick(time);
    const previous = api.transition_token();
    const last = draws.at(-1);
    expect(last.progress).toBe(0.5);
    expect(last.mode).toBe(reveal ? mode.REVEAL : mode.COVER);
    transition.lead([1, 1]);
    expect(api.transition_token()).not.toBe(previous);
    expect(draws.at(-1)).toMatchObject({ mode: last.mode, progress: last.progress, origin_x: last.origin_x });
    const second = transition.run(() => changes.push(2));
    await first;
    expect(changes).toEqual([1]);
    expect(clears).toEqual(["none"]);
    await tick(time + 100);
    expect(changes).toEqual([1, 2]);
    await tick(time + 200);
    await second;
    expect(clears).toEqual(["none", "block"]);
    transition.dispose();
  });
}

function visibility(doc, state) {
  doc.visibilityState = state;
  doc.dispatchEvent(new Event("visibilitychange"));
}

const pagehide = (doc, persisted) =>
  doc.defaultView.dispatchEvent(Object.assign(new Event("pagehide"), { persisted }));

const interruptions = {
  "pagehide persisted": b => pagehide(b.doc, true),
  "pagehide unloaded": b => pagehide(b.doc, false),
  "visibilitychange hidden": b => visibility(b.doc, "hidden"),
  lost: b => engine(b.doc).lost(),
  dispose(b) {
    b.transition.dispose();

    expect(b.releases).toBe(1);
    expect(b.children.size).toBe(0);
    expect(b.signal.aborted).toBe(true);
  },
  stop: b => gpu_lifecycle(b.doc).stop(),
  cancel: b => b.transition.cancel(),
  end_lead: b => b.transition.end_lead(),
};

function expect_hidden(b) {
  expect(b.api.transition_phase()).toBe(phase.IDLE);
  expect(b.frames.size).toBe(0);
  expect(b.host.trace.slice(-2)).toEqual(["clear", "none"]);

  expect(b.host.blank).toBe(true);
  expect(b.host.style.display).toBe("none");
  expect(b.clears).toEqual(["none", "block"]);
}

async function interrupt_run(name, interrupt) {
  const b = book();
  const gate = Promise.withResolvers();
  let changes = 0;

  await b.transition.warm();
  const done = b.transition.run(() => {
    changes++;
    if (name === "SWAP_READY" || name === "HOLDING") return gate.promise;
  });

  await b.tick(name === "COVERING" ? 50 : 100);
  // Only a lead can hold. Take the cover while the old update is pending.
  if (name === "HOLDING") b.transition.lead();

  expect(b.api.transition_phase()).toBe(phase[name]);
  expect(b.host.style.display).toBe("block");
  expect(b.events.map(([event]) => event)).toEqual(["started"]);

  expect(changes).toBe(name === "COVERING" ? 0 : 1);
  interrupt(b);
  expect_hidden(b);

  gate.resolve();

  await done;
  expect(changes).toBe(1);
  expect(b.events.map(([event]) => event)).toEqual(["started", "finished"]);

  expect_hidden(b);
  b.transition.dispose();
  expect(b.releases).toBe(1);

  expect(b.children.size).toBe(0);
}

for (const [reason, interrupt] of Object.entries(interruptions)) {
  for (const name of ["COVERING", "HOLDING", "SWAP_READY", "REVEALING"]) {
    test(`${reason} in ${name} clears before hiding and finishes one update`, () => interrupt_run(name, interrupt));
  }

  test(`${reason} releases a held lead without emitting run events`, async () => {
    const b = book();

    await b.transition.warm();
    b.transition.lead();
    await b.tick(100);

    expect(b.api.transition_phase()).toBe(phase.HOLDING);
    interrupt(b);
    expect_hidden(b);

    expect(b.events).toEqual([]);
    b.transition.dispose();
  });
}

test("device loss after idle leaves the finished burn alone", async () => {
  const b = book();
  let changes = 0;

  await b.transition.warm();
  const done = b.transition.run(() => changes++);

  await b.tick(100);
  await b.tick(200);
  await done;

  expect_hidden(b);
  engine(b.doc).lost();
  expect_hidden(b);

  expect(changes).toBe(1);
  expect(b.events.map(([event]) => event)).toEqual(["started", "finished"]);
  b.transition.dispose();
});

for (const reason of ["initially hidden", "visibilitychange hidden", "pagehide persisted", "pagehide unloaded"]) {
  const title = reason === "pagehide unloaded" ? "pagehide unloaded while hidden" : reason;

  test(`${title} skips the burn until the page is visible again`, async () => {
    const b = book({ hidden: reason === "initially hidden" });
    let changes = 0;

    if (reason !== "initially hidden") interruptions[reason](b);
    if (reason === "pagehide unloaded") visibility(b.doc, "hidden");

    const skipped = b.transition.run(() => changes++);
    expect(changes).toBe(1);
    await skipped;

    expect(b.api.transition_phase()).toBe(phase.IDLE);
    expect(b.frames.size).toBe(0);
    expect(b.events).toEqual([]);

    expect(b.host).toBeUndefined();
    expect(b.children.size).toBe(0);
    expect(b.draws).toEqual([]);

    if (reason.startsWith("pagehide")) b.doc.defaultView.dispatchEvent(new Event("pageshow"));
    if (b.doc.visibilityState === "hidden") visibility(b.doc, "visible");

    await b.transition.warm();
    const done = b.transition.run(() => changes++);
    expect(b.api.transition_phase()).toBe(phase.COVERING);

    await b.tick(100);
    expect(b.api.transition_phase()).toBe(phase.REVEALING);
    await b.tick(200);

    await done;
    expect(changes).toBe(2);
    expect_hidden(b);

    b.transition.dispose();
  });
}

test("a failing partial draw paints the same frame in 2D and clears before hiding", async () => {
  const b = book();
  let changes = 0;

  await b.transition.warm();
  const done = b.transition.run(() => changes++);

  await b.tick(25);
  expect(b.host.style.display).toBe("block");
  b.fail();

  await b.tick(50);
  const [soft] = b.children;
  expect(b.draws.at(-1)).toMatchObject({ mode: mode.COVER, progress: 0.5 });

  expect(b.host.isConnected).toBe(false);
  expect(b.host.trace.slice(-2)).toEqual(["clear", "none"]);
  expect(b.releases).toBe(1);

  expect(soft.blank).toBe(false);
  expect(soft.style.display).toBe("block");
  expect(b.fills).toEqual([]);

  // The half cover reaches beyond x=600. The earlier quarter-time edge does not.
  expect(soft.edge[0]).toBeGreaterThan(600);
  expect(soft.edge[1]).toBe(b.draws.at(-1).origin_y);

  await b.tick(100);
  await b.tick(200);
  await done;

  expect(changes).toBe(1);
  expect(soft.trace.slice(-2)).toEqual(["clear", "none"]);
  expect(soft.blank).toBe(true);

  b.transition.dispose();
});

for (const painter of ["primary", "2D"]) {
  test(`the ${painter} painter picks up a resize on the next frame`, async () => {
    const b = book();

    if (painter === "primary") await b.transition.warm();

    b.transition.lead();
    const [canvas] = b.children;

    if (painter === "2D") expect([canvas.width, canvas.height]).toEqual([400, 300]);
    else expect(b.draws.at(-1)).toMatchObject({ view_width: 800, view_height: 600 });

    Object.assign(b.doc.defaultView, { innerWidth: 640, innerHeight: 960 });
    await b.tick(50);

    if (painter === "2D") expect([canvas.width, canvas.height]).toEqual([320, 480]);
    else expect(b.draws.at(-1)).toMatchObject({ view_width: 640, view_height: 960, progress: 0.5 });

    expect(canvas.style.display).toBe("block");
    b.transition.dispose();
  });
}

test("a rejected change removes the cover and preserves the error", async () => {
  const b = book();
  await b.transition.warm();
  const failure = new Error("swap failed");
  const done = b.transition.run(async () => { throw failure; });
  await b.tick(100);
  await expect(done).rejects.toBe(failure);
  expect(b.clears).toEqual(["none", "block"]);
  expect(b.host.style.display).toBe("none");
  expect(b.api.transition_phase()).toBe(phase.IDLE);
  b.transition.dispose();
});

for (const reject of [true, false]) {
  test(`${reject ? "open" : "draw"} failure gives the full cover to 2D on the same frame`, async () => {
    const b = book({ reject });
    await b.transition.warm();
    const done = b.transition.run(() => {
      expect(b.fills).toEqual([[0, 0, 400, 300]]);
      expect(b.children.size).toBe(1);
      expect([...b.children][0].style.display).toBe("block");
    });
    await b.tick(50);
    b.fail();
    await b.tick(100);
    if (!reject) {
      expect(b.draws.at(-1).progress).toBe(1);
      expect(b.clears).toEqual(["none", "block"]);
      expect(b.releases).toBe(1);
    }
    await b.tick(200);
    await done;
    expect(b.events.at(-1)[1].painter).toBe("soft");
    expect([...b.children][0].blank).toBe(true);
    b.transition.dispose();
  });
}

for (const option of ["reduced", "stopped"]) {
  test(`${option} disables burn even without native transitions`, async () => {
    const b = book({ [option]: true });
    expect(b.transition.mode()).toBe("off");
    let changes = 0;
    const done = b.transition.run(() => changes++);
    expect(changes).toBe(1);
    await done;
    expect(b.children.size).toBe(0);
    b.transition.dispose();
  });
}

test("without WebAssembly the update needs neither a painter nor a frame", async () => {
  const wasm = globalThis.WebAssembly;
  let b;
  try {
    globalThis.WebAssembly = undefined;
    b = book();
  } finally {
    globalThis.WebAssembly = wasm;
  }
  expect(b.api).toBeNull();
  expect(b.transition.mode()).toBe("off");
  let updates = 0;
  await b.transition.run(() => updates++);
  expect(updates).toBe(1);
  expect(b.host).toBeUndefined();
  b.transition.dispose();
});

test("a cold run draws synchronously and the host takes over only under full paper", async () => {
  const b = book();
  let swaps = 0;
  const done = b.transition.run(() => swaps++);
  const [soft] = b.children;
  expect(soft.style.display).toBe("block");
  expect(b.events[0][1].painter).toBe("soft");
  await Promise.resolve();
  await b.tick(50);
  // The host is open, but its edge differs. The partial cover stays soft.
  expect(b.host).toBeDefined();
  expect(b.draws).toEqual([]);
  expect([...b.children]).toEqual([soft]);
  await b.tick(100);
  expect(soft.isConnected).toBe(false);
  expect(soft.blank).toBe(true);
  expect([...b.children]).toEqual([b.host]);
  // The tick also ran the update and started the reveal.
  expect(b.draws.map(draw => [draw.mode, draw.progress])).toEqual([[mode.COVER, 1], [mode.REVEAL, 0]]);
  await b.tick(200);
  await done;
  expect(swaps).toBe(1);
  expect(b.host.blank).toBe(true);
  b.transition.dispose();
});

test("a late update failure cannot clear a newer run", async () => {
  const b = book();
  const change = Promise.withResolvers();
  await b.transition.warm();
  const first = b.transition.run(() => change.promise);
  await b.tick(100);
  const second = b.transition.run(() => {});
  change.reject(new Error("late failure"));
  await expect(first).rejects.toThrow("late failure");
  expect(b.clears).toEqual(["none"]);
  expect(b.host.style.display).toBe("block");
  await b.tick(200);
  await second;
  expect(b.clears).toEqual(["none", "block"]);
  b.transition.dispose();
});

test("ink to burn to ink keeps each painter on its own frames", async () => {
  let selected = "ink";
  const rings = [];
  const b = book({
    mode: () => selected,
    async open_painter() {
      return { draw: frame => rings.push(frame), dispose() {} };
    },
  });

  b.doc.startViewTransition = change => ({ ready: Promise.resolve(), finished: Promise.resolve(change()) });
  await b.transition.warm();
  await b.transition.run(() => {}, { origin: [0.25, 0.5] });

  expect(rings.at(-1)).toMatchObject({ x: 200, y: 300, radius: 0 });
  expect(b.host).toBeUndefined();
  const count = rings.length;

  selected = "burn";
  await b.transition.warm();
  const done = b.transition.run(() => {});

  await b.tick(100);
  await b.tick(200);
  await done;

  expect(rings).toHaveLength(count);
  expect(b.draws.at(-1)).toMatchObject({ mode: mode.REVEAL, progress: 0 });
  const burns = b.draws.length;

  selected = "ink";
  await b.transition.run(() => {}, { origin: [0.75, 0.5] });

  expect(rings.at(-1)).toMatchObject({ x: 600, y: 300, radius: 0 });
  expect(b.draws).toHaveLength(burns);
  expect(b.signal.aborted).toBe(false);

  b.transition.dispose();
  expect(b.signal.aborted).toBe(true);
});

test("a ring opener alone leaves burn on the default GPU path", async () => {
  let rings = 0, adapters = 0;
  const b = book({
    builtin: true,
    async open_painter() { rings++; return { draw() {}, dispose() {} }; },
  });

  b.doc.defaultView.navigator = { gpu: { async requestAdapter() { adapters++; return null; } } };
  await b.transition.warm();

  expect(rings).toBe(0);
  expect(adapters).toBe(1);
  b.transition.lead();

  await b.tick(50);
  expect([...b.children][0].blank).toBe(false);
  b.transition.dispose();
});

function palette_context() {
  const pixels = {
    transparent: [0, 0, 0, 0], black: [0, 0, 0, 1], white: [255, 255, 255, 1],
    ivory: [255, 255, 240, 1], navy: [0, 0, 128, 1], slate: [119, 119, 119, 1],
    "#fff": [255, 255, 255, 1], "#121212": [18, 18, 18, 1], "#0000": [0, 0, 0, 0],
    "rgba(0, 0, 0, 0.05)": [0, 0, 0, 0.05], "rgba(200, 0, 0, 0.5)": [200, 0, 0, 0.5],
  };
  const data = new Uint8ClampedArray(this.width * 4);
  let fill = pixels.black;

  return {
    set fillStyle(color) {
      if (pixels[color]) fill = pixels[color];
    },
    fillRect(x, y, width) {
      const alpha = fill[3];

      for (let i = x * 4; i < (x + width) * 4; i += 4) {
        const behind = data[i + 3] / 255 * (1 - alpha);
        const opacity = alpha + behind;

        if (!opacity) continue;

        for (let c = 0; c < 3; c++) data[i + c] = (fill[c] * alpha + data[i + c] * behind) / opacity;
        data[i + 3] = 255 * opacity;
      }
    },
    getImageData(x, y, width) { return { data: data.subarray(x * 4, (x + width) * 4) }; },
  };
}

function palette(body, root, color, colorScheme = "normal", prefers_dark) {
  const doc = {
    documentElement: { backgroundColor: root, colorScheme, color },
    defaultView: { getComputedStyle: element => element },
    createElement: () => ({ getContext: palette_context }),
  };

  if (prefers_dark !== undefined) {
    doc.defaultView.matchMedia = query => ({ matches: query === "(prefers-color-scheme: dark)" && prefers_dark });
  }

  const element = body === null ? doc.documentElement : { backgroundColor: body, color };

  element.ownerDocument = doc;
  return colors_of(element);
}

test("without a 2D context the palette uses black ink on white paper", () => {
  const doc = {
    documentElement: { colorScheme: "dark" },
    defaultView: { getComputedStyle: element => element },
    createElement: () => ({ getContext: () => null }),
  };

  expect(colors_of({ ownerDocument: doc })).toEqual({ paper: [1, 1, 1, 1], ink: [0, 0, 0, 1] });
});

test("a five percent black tint keeps light paper near white", () => {
  const tint = "rgba(0, 0, 0, 0.05)";
  const paper = [242 / 255, 242 / 255, 242 / 255, 1];

  expect(palette(tint, "transparent", "black").paper).toEqual(paper);
  expect(palette(null, tint, "black").paper).toEqual(paper);
});

test("translucent body and ink blend over the root in paint order", () => {
  const red = "rgba(200, 0, 0, 0.5)";

  expect(palette(red, "navy", red)).toEqual({
    paper: [100 / 255, 0, 64 / 255, 1],
    ink: [150 / 255, 0, 32 / 255, 1],
  });
});

test("missing or invalid colors do not repeat the previous fill", () => {
  for (const color of ["", "not-a-color"]) {
    const tint = "rgba(0, 0, 0, 0.05)";

    expect(palette(color, tint, "navy").paper).toEqual([242 / 255, 242 / 255, 242 / 255, 1]);
    expect(palette("navy", "white", color).ink).toEqual([1, 1, 1, 1]);
  }
});

test("a mixed color scheme uses light paper without matchMedia", () => {
  expect(palette("transparent", "transparent", "black", "light dark").paper).toEqual([1, 1, 1, 1]);
});

test("transparent body uses root paper without losing the text color", () => {
  const ink = [0, 0, 128 / 255, 1];

  expect(palette("transparent", "ivory", "navy")).toEqual({ paper: [1, 1, 240 / 255, 1], ink });
  expect(palette("white", "ivory", "navy")).toEqual({ paper: [1, 1, 1, 1], ink });
});

test("transparent root follows the canvas scheme and preserves author ink", () => {
  const light = [1, 1, 1, 1], dark = [18 / 255, 18 / 255, 18 / 255, 1];
  const canvas = (scheme, preference, ink) => palette("transparent", "transparent", ink, scheme, preference);

  expect(canvas("normal", true, "white")).toEqual({ paper: light, ink: light });
  expect(canvas("light", true, "white")).toEqual({ paper: light, ink: light });
  expect(canvas("dark", false, "black")).toEqual({ paper: dark, ink: [0, 0, 0, 1] });
  expect(canvas("light dark", false, "navy").paper).toEqual(light);
  expect(canvas("light dark", true, "navy").paper).toEqual(dark);
});

test("fully transparent ink contrasts with the sampled paper", () => {
  expect(palette("transparent", "transparent", "transparent").ink).toEqual([0, 0, 0, 1]);
  expect(palette("transparent", "transparent", "transparent", "dark").ink).toEqual([1, 1, 1, 1]);
  expect(palette("transparent", "slate", "transparent").ink).toEqual([1, 1, 1, 1]);
  expect(palette("ivory", "slate", "transparent").ink).toEqual([0, 0, 0, 1]);
});

test("join skips the native animation and removes a waiting cover", async () => {
  const b = book();
  await b.transition.warm();
  b.transition.lead();
  let skips = 0;
  await b.transition.join({ ready: Promise.resolve(), finished: Promise.resolve(), skipTransition() { skips++; } });
  expect(skips).toBe(1);
  expect(b.host.style.display).toBe("none");
  expect(b.api.transition_phase()).toBe(phase.IDLE);
  b.transition.dispose();
});

// The layers of a direct burn, as a zone router supplies them.
function layers() {
  const calls = [];

  return {
    calls,
    begin() { calls.push("begin"); },
    frame(frame) { calls.push(frame.progress); },
    done() { calls.push("done"); },
  };
}

test("a direct burn changes the page at once and burns the old page with no paper", async () => {
  const starts = [], chrome = [];
  const b = book({
    through_ms: 200, on_transition_start: detail => starts.push(detail), burn_chrome: frame => chrome.push(frame),
  });
  const { api, transition, tick, draws, events, writes, clears } = b;
  const old = layers();
  let changed = 0;

  await transition.warm();
  draws.length = 0;

  const done = transition.run(() => { changed++; expect(old.calls).toEqual(["begin"]); }, { origin: [0.25, 0.5], through: old });

  // Back and Forward need the new page live before the listener returns.
  expect(changed).toBe(1);
  await Promise.resolve();

  expect([api.transition_phase(), api.transition_mode()]).toEqual([phase.REVEALING, mode.THROUGH]);
  expect(starts).toEqual([{ mode: "burn", direct: true, origin: [200, 300] }]);
  expect(events).toEqual([["started", { mode: "burn", painter: "host", direct: true }]]);
  expect(draws).toHaveLength(1);
  expect(draws[0]).toMatchObject({ mode: mode.THROUGH, progress: 0, origin_x: 200, origin_y: 300 });
  expect(old.calls).toEqual(["begin", 0]);

  // The burn is above the chrome of a host that burns its chrome.
  expect(writes).toContainEqual(["zIndex", "70"]);
  expect(chrome[0].clip()).toBe("none");

  for (const time of [50, 100, 150]) await tick(time);

  const seen = draws.map(frame => frame.progress);
  expect(seen).toEqual([0, 0.15625, 0.5, 0.84375]);
  expect(draws.every(frame => frame.mode === mode.THROUGH)).toBe(true);
  expect(old.calls).toEqual(["begin", ...seen]);
  expect(chrome.map(frame => frame.progress)).toEqual(seen);
  expect(chrome[2].clip(10, 20)).toStartWith("polygon(evenodd,-10px -20px,790px -20px,");
  expect(b.host.blank).toBe(false);

  await tick(200);
  await done;

  expect(old.calls).toEqual(["begin", ...seen, "done"]);
  expect(chrome.at(-1)).toBeNull();
  expect(api.transition_phase()).toBe(phase.IDLE);
  expect(b.host.blank).toBe(true);
  expect(b.host.style.display).toBe("none");
  expect(clears.at(-1)).toBe("block");
  expect(events.at(-1)).toEqual(["finished", { mode: "burn", painter: "host", direct: true }]);
  expect(b.frames.size).toBe(0);
});

test("a newer direct burn, a paper cover and a cancel each put the old page away once", async () => {
  for (const next of ["through", "lead", "cancel"]) {
    const b = book({ through_ms: 200 });
    const { api, transition, tick } = b;
    const first = layers(), second = layers();

    const done = transition.run(() => {}, { through: first });
    await Promise.resolve();
    await tick(50);
    const token = api.transition_token();

    if (next === "through") transition.run(() => {}, { through: second });
    else if (next === "lead") transition.lead([0.5, 0.5]);
    else transition.cancel();

    expect(first.calls).toEqual(["begin", 0, 0.15625, "done"]);
    await done;
    await tick(100);
    expect(first.calls.filter(call => call === "done")).toHaveLength(1);
    expect(api.transition_tick(token, 100)).toBe(0);

    if (next === "through") {
      expect(second.calls).toEqual(["begin", 0, 0.15625]);
      expect(api.transition_mode()).toBe(mode.THROUGH);
    } else if (next === "lead") {
      expect([api.transition_phase(), api.transition_mode()]).toEqual([phase.COVERING, mode.COVER]);
      expect(api.transition_progress()).toBe(0.5);
    } else {
      expect(api.transition_phase()).toBe(phase.IDLE);
      expect(b.host.style.display).toBe("none");
    }

    transition.dispose();
    if (next === "through") expect(second.calls.at(-1)).toBe("done");
  }
});

test("a navigation that arrives during the change of a direct burn ends it before the first frame", async () => {
  const b = book({ through_ms: 200 });
  const { api, transition } = b;
  const first = layers(), second = layers();
  const gate = Promise.withResolvers();

  const done = transition.run(() => gate.promise, { through: first });
  expect(first.calls).toEqual(["begin"]);

  const next = transition.run(() => {}, { through: second });
  expect(first.calls).toEqual(["begin", "done"]);

  gate.resolve();
  await done;
  await Promise.resolve();

  expect(first.calls).toEqual(["begin", "done"]);
  expect(second.calls).toEqual(["begin", 0]);
  expect(api.transition_phase()).toBe(phase.REVEALING);

  transition.dispose();
  await next;
});

for (const [name, change] of [["false", () => false], ["a promise for false", async () => false]]) {
  test(`a direct change that returns ${name} puts the old page away and burns nothing`, async () => {
    const starts = [], chrome = [];
    const b = book({
      through_ms: 200, on_transition_start: detail => starts.push(detail), burn_chrome: frame => chrome.push(frame),
    });
    const stale = layers(), old = layers();

    // Do not wait for the run: a burn that starts by mistake needs frames.
    b.transition.run(change, { through: stale });
    await new Promise(setImmediate);

    expect(stale.calls).toEqual(["begin", "done"]);
    expect(b.api.transition_phase()).toBe(phase.IDLE);
    expect(chrome.filter(Boolean)).toEqual([]);
    expect([starts, b.events, b.draws]).toEqual([[], [], []]);
    expect([b.children.size, b.frames.size]).toEqual([0, 0]);

    // The next change burns. Only `false` means that nothing changed.
    const done = b.transition.run(() => {}, { through: old });

    await Promise.resolve();
    expect(old.calls).toEqual(["begin", 0]);
    expect(chrome.filter(Boolean)).toHaveLength(1);

    b.transition.dispose();
    await done;
  });
}

test("a paper run in the middle of a direct burn gets its own cover", async () => {
  const b = book({ through_ms: 200 });
  const { api, transition, tick } = b;
  const old = layers();
  let changed = 0;

  const first = transition.run(() => {}, { through: old });
  await Promise.resolve();
  await tick(50);
  const token = api.transition_token();

  const second = transition.run(() => { changed++; });

  expect(old.calls).toEqual(["begin", 0, 0.15625, "done"]);
  expect(api.transition_token()).not.toBe(token);
  expect([api.transition_phase(), api.transition_mode()]).toEqual([phase.COVERING, mode.COVER]);
  await first;

  await tick(100);
  expect(changed).toBe(0);

  await tick(150);
  expect(changed).toBe(1);

  await tick(250);
  await second;

  expect(api.transition_phase()).toBe(phase.IDLE);
  expect(old.calls.filter(call => call === "done")).toHaveLength(1);
  expect(b.events.map(([event]) => event)).toEqual(["started", "started", "finished", "finished"]);
});

for (const next of ["run", "lead"]) {
  test(`a paper ${next} ends a direct burn that waits for its change`, async () => {
    const b = book({ through_ms: 200 });
    const { api, transition, tick } = b;
    const gate = Promise.withResolvers(), old = layers();

    transition.run(() => gate.promise, { through: old });
    const second = transition[next](next === "run" ? () => {} : [0.5, 0.5]);
    const token = api.transition_token();

    expect(old.calls).toEqual(["begin", "done"]);

    gate.resolve();
    await new Promise(setImmediate);
    await tick(50);

    // The late change must not start a direct burn over the paper.
    expect(old.calls).toEqual(["begin", "done"]);
    expect(api.transition_token()).toBe(token);
    expect([api.transition_phase(), api.transition_mode()]).toEqual([phase.COVERING, mode.COVER]);

    transition.dispose();
    await second;
  });
}

test("a host that burns its chrome gets the burn in the top layer at any z-index", async () => {
  for (const [options, shown] of [[{ burn_chrome() {}, z_index: 60 }, 1], [{ z_index: 70 }, 1], [{}, 0]]) {
    const b = book({ through_ms: 200, ...options });
    const create = b.doc.createElement;
    let shows = 0, hides = 0;

    b.doc.createElement = () => Object.assign(create(), { showPopover() { shows++; }, hidePopover() { hides++; } });
    await b.transition.warm();

    const done = b.transition.run(() => {}, { through: layers() });

    await Promise.resolve();
    await b.tick(50);
    expect([shows, hides]).toEqual([shown, 0]);

    for (const time of [100, 150, 200]) await b.tick(time);
    await done;
    expect([shows, hides]).toEqual([shown, shown]);

    b.transition.dispose();
  }
});

test("a failed change, a hidden document and device loss never leave the old page on top", async () => {
  const failed = book({ through_ms: 200 });
  const old = layers();

  await expect(failed.transition.run(() => { throw new Error("mount failed"); }, { through: old })).rejects.toThrow("mount failed");
  expect(old.calls).toEqual(["begin", "done"]);
  expect(failed.api.transition_phase()).toBe(phase.IDLE);
  expect(failed.events).toEqual([]);

  const hidden = book({ through_ms: 200, hidden: true });
  const unseen = layers();
  let changed = 0;

  await hidden.transition.run(() => { changed++; }, { through: unseen });
  expect(changed).toBe(1);
  expect(unseen.calls).toEqual(["begin", "done"]);
  expect(hidden.draws).toEqual([]);

  for (const event of ["lost", "hide", "stop"]) {
    const b = book({ through_ms: 200 });
    const layer = layers();
    const done = b.transition.run(() => {}, { through: layer });

    await Promise.resolve();
    await b.tick(50);

    if (event === "lost") engine(b.doc).lost(new Error("lost"));
    else if (event === "hide") b.doc.defaultView.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    else gpu_lifecycle(b.doc).stop();

    await done;
    expect(layer.calls).toEqual(["begin", 0, 0.15625, "done"]);
    expect(b.host.style.display).toBe("none");
    expect(b.frames.size).toBe(0);
  }
});

test("a failed painter gives the rest of a direct burn to the 2D band", async () => {
  const b = book({ through_ms: 200 });
  const old = layers();

  await b.transition.warm();
  const done = b.transition.run(() => {}, { through: old });

  await Promise.resolve();
  b.fail();
  await b.tick(50);
  await b.tick(100);

  expect(old.calls).toEqual(["begin", 0, 0.15625, 0.5]);
  expect(b.releases).toBe(1);
  expect(b.fills).toEqual([]); // a band has no paper

  await b.tick(150);
  await b.tick(200);
  await done;
  expect(old.calls.at(-1)).toBe("done");
});

test("reduced motion and the other modes change the page and leave the layers alone", async () => {
  for (const options of [{ reduced: true }, { mode: () => "off" }]) {
    const b = book(options);
    const old = layers();
    let changed = 0;

    await b.transition.run(() => { changed++; }, { through: old });
    expect(changed).toBe(1);
    expect(old.calls).toEqual([]);
    expect(b.draws).toEqual([]);
  }
});
