import { expect, test } from "bun:test";
import { engine } from "../src/engine/index.js";
import { gpu_lifecycle } from "../src/gpu/admission.js";
import { TRANSITION_MODE as mode, TRANSITION_PHASE as phase } from "../src/engine/abi.generated.js";
import { create_page_transition, TRANSITION_MODES } from "../src/transitions/index.js";

function book({ reduced = false, reject = false, stopped = false } = {}) {
  const frames = new Map(), children = new Set();
  const draws = [], clears = [], events = [], fills = [], writes = [];
  let clock = 0, next = 0, host, fail = false, releases = 0;

  function canvas(tag) {
    const node = {
      style: new Proxy({}, {
        set(object, key, value) {
          writes.push([key, value]);
          object[key] = value;
          return true;
        },
      }),
      setAttribute(name, value) { this[name] = value; },
      get isConnected() { return children.has(this); },
      remove() { children.delete(this); },
      getContext: () => ({
        clearRect() { node.blank = true; },
        fillRect(...rect) { node.blank = false; fills.push(rect); },
        save() {}, scale() {}, beginPath() {}, rect() {}, moveTo() {}, lineTo() {},
        closePath() {}, fill() { node.blank = false; }, stroke() {}, restore() {},
      }),
    };
    if (tag !== "canvas") writes.push([tag]);
    return node;
  }

  const doc = Object.assign(new EventTarget(), {
    body: { append: child => children.add(child) }, createElement: canvas,
    defaultView: {
      CustomEvent, innerWidth: 800, innerHeight: 600,
      matchMedia: () => ({ matches: reduced }), performance: { now: () => clock },
      requestAnimationFrame(callback) { frames.set(++next, callback); return next; },
      cancelAnimationFrame: id => frames.delete(id),
    },
  });
  for (const name of ["started", "finished"])
    doc.addEventListener(`folly:transition-${name}`, ({ detail }) => events.push([name, detail]));

  if (stopped) gpu_lifecycle(doc).stop();
  const transition = create_page_transition({
    document: doc, mode: () => "burn", cover_ms: 100, reveal_ms: 100,
    colors: () => ({ paper: [1, 1, 1, 1], ink: [0, 0, 0, 1] }),
    async open_painter(canvas) {
      host = canvas;
      if (reject) throw new Error("no GPU");
      return {
        draw(frame) {
          draws.push(frame);
          canvas.blank = false;
          if (fail) throw new Error("draw failed");
        },
        clear() { clears.push(canvas.style.display); canvas.blank = true; },
        dispose() { releases++; },
      };
    },
  });

  async function tick(time) {
    clock = time;
    for (const [id, fn] of [...frames]) if (frames.delete(id)) fn(time);
    await Promise.resolve();
  }

  return {
    doc, transition, tick, frames, draws, clears, events, children, fills, writes, api: engine(doc).api,
    fail() { fail = true; }, get host() { return host; }, get releases() { return releases; },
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

for (const reason of ["cancel", "end_lead", "dispose", "lost", "lost during reveal", "hide", "stop"]) {
  test(`${reason} releases the waiting update and clears the live canvas`, async () => {
    const b = book();
    const { transition, doc, api, tick } = b;
    let changes = 0;
    await transition.warm();
    const done = transition.run(() => changes++);
    if (reason === "lost during reveal") {
      await tick(100);
      expect(api.transition_phase()).toBe(phase.REVEALING);
    }
    if (reason.startsWith("lost")) engine(doc).lost();
    else if (reason === "hide") engine(doc).page({ type: "pagehide", persisted: false });
    else if (reason === "stop") gpu_lifecycle(doc).stop();
    else transition[reason]();
    expect(b.host.style.display).toBe("none");
    expect(b.clears).toEqual(["none", "block"]);
    expect(b.frames.size).toBe(0);
    await done;
    expect(changes).toBe(1);
    transition.dispose();
    expect(b.releases).toBe(1);
    expect(b.children.size).toBe(0);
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
