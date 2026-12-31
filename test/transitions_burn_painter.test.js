import { afterEach, expect, test } from "bun:test";
import { gpu_lifecycle } from "../src/gpu/admission.js";
import { shared_gpu } from "../src/gpu/shared.js";
import { open_burn_painter } from "../src/transitions/burn_painter.js";
import { create_soft_burn_painter, edge_sizes, through_clip, through_front } from "../src/transitions/burn_soft.js";
import { burn_surfaces } from "../src/transitions/burn_surfaces.js";

const frame = {
  origin_x: 0, origin_y: 0, seed: 0x98132eef, view_width: 640, view_height: 480,
  paper: [23 / 255, 20 / 255, 21 / 255, 1], ink: [1, 1, 1, 1],
};

function fixture() {
  const calls = [], points = [];
  const context = {
    clearRect(...args) { calls.push(["clear", ...args]); },
    fillRect(...args) { calls.push(["paper", this.fillStyle, ...args]); },
    save() {}, restore() {}, beginPath() {}, closePath() {},
    scale(x, y) { calls.push(["scale", x, y]); },
    moveTo(x, y) { points.push([x, y]); },
    lineTo(x, y) { points.push([x, y]); },
    fill() { calls.push(["fill", this.globalCompositeOperation]); },
    stroke() { calls.push(["stroke", this.strokeStyle]); },
  };
  const canvas = { getContext: (kind) => kind === "2d" && context };
  const view = { devicePixelRatio: 1 };
  const painter = create_soft_burn_painter(canvas, view);
  return { calls, points, canvas, view, painter };
}

test("burn endpoints replace the entire frame with exact paper or transparency", () => {
  const { painter, calls } = fixture();
  const clear = ["clear", 0, 0, 320, 240];
  const paper = ["paper", "rgb(23,20,21)", 0, 0, 320, 240];
  for (const [mode, progress] of [[0, 1], [0, 0], [1, 0], [1, 1]]) {
    painter.draw({ ...frame, mode, progress });
    expect(calls.splice(0)).toEqual(mode === progress ? [clear] : [clear, paper]);
  }
});

test("clear uses the resized backing store, not the current display ratio", () => {
  const { painter, canvas, calls, view } = fixture();
  painter.draw({ ...frame, mode: 0, progress: 1 });
  expect([canvas.width, canvas.height]).toEqual([320, 240]);
  view.devicePixelRatio = 2;
  painter.draw({ ...frame, view_width: 751, mode: 0, progress: 1 });
  expect([canvas.width, canvas.height]).toEqual([751, 480]);
  view.devicePixelRatio = 1;
  painter.clear();
  expect(calls.at(-1)).toEqual(["clear", 0, 0, 751, 480]);
});

test("the ragged front follows the click and cuts a hole only on reveal", () => {
  for (const mode of [0, 1]) {
    const { painter, points, calls } = fixture();
    painter.draw({ ...frame, mode, progress: 0.5 });
    // The opposite corner is 800 px away. Cover travels linearly. At this
    // size the rim is 18 px and the front is ragged by 36 px.
    const radii = points.map(([x, y]) => Math.hypot(x, y));
    expect(Math.min(...radii)).toBeGreaterThan(mode ? 135 : 381);
    expect(Math.max(...radii)).toBeLessThan(mode ? 173 : 419);
    expect(Math.max(...radii) - Math.min(...radii)).toBeGreaterThan(24);
    expect(calls.at(-2)).toEqual(["fill", mode ? "destination-out" : undefined]);
    expect(calls.at(-1)).toEqual(["stroke", "#edb54c"]);
  }
});

test("the rim and the ragged edge scale with the short side between their limits", () => {
  expect(edge_sizes(640, 480)).toEqual({ rim: 18, ragged: 36 });
  expect(edge_sizes(5120, 2880)).toEqual({ rim: 44, ragged: 96 });

  // An ultrawide desktop: more than twice the old fixed 14 px line.
  const { rim, ragged } = edge_sizes(3416, 1305);
  expect(rim).toBeCloseTo(31.32, 5);
  expect(ragged).toBeCloseTo(71.775, 5);
  expect(edge_sizes(1305, 3416)).toEqual({ rim, ragged });
});

const wide = { ...frame, origin_x: 1200, origin_y: 500, view_width: 3416, view_height: 1305, mode: 2 };

function hole(clip) {
  const points = clip.slice("polygon(evenodd,".length, -1).split(",")
    .map(point => point.split(" ").map(value => Number(value.slice(0, -2))));

  return { viewport: points.slice(0, 5), hole: points.slice(5) };
}

test("a direct burn cuts the old page on the front that the painters draw", () => {
  expect(through_clip({ ...wide, progress: 0 })).toBe("none");

  const picture = { ...wide, progress: 0.4 };
  const front = through_front(picture);
  const { viewport, hole: points } = hole(through_clip(picture));

  expect(viewport).toEqual([[0, 0], [3416, 0], [3416, 1305], [0, 1305], [0, 0]]);
  expect(points).toHaveLength(97);
  expect(points.at(-1)).toEqual(points[0]);

  // Farthest corner 2216 + 805 = 2357.6 px; margin 3 rims + half the rag.
  const middle = 0.4 * (Math.hypot(2216, 805) + 2 * 129.8475) - 129.8475;
  const radii = points.map(([x, y]) => Math.hypot(x - 1200, y - 500));

  points.forEach(([x, y], i) => {
    const angle = Math.atan2(y - 500, x - 1200);

    expect(Math.abs(radii[i] - front(angle))).toBeLessThan(0.2);
    expect(Math.abs(radii[i] - middle)).toBeLessThanOrEqual(71.775 / 2 + 0.1);
  });
  expect(Math.max(...radii) - Math.min(...radii)).toBeGreaterThan(40);

  // A different seed turns the lobes, so two burns do not look the same.
  expect(through_clip({ ...picture, seed: 0x01020304 })).not.toBe(through_clip(picture));
});

test("the cut moves with the element and ends past every corner", () => {
  const picture = { ...wide, progress: 0.4 };
  const moved = hole(through_clip(picture, 300, -40));
  const fixed = hole(through_clip(picture));

  expect(moved.viewport).toEqual([[-300, 40], [3116, 40], [3116, 1345], [-300, 1345], [-300, 40]]);
  moved.hole.forEach(([x, y], i) => {
    expect(x).toBeCloseTo(fixed.hole[i][0] - 300, 5);
    expect(y).toBeCloseTo(fixed.hole[i][1] + 40, 5);
  });

  // At the end the whole band is outside the viewport.
  const front = through_front({ ...wide, progress: 1 });
  for (let i = 0; i < 360; i++)
    expect(front(i * Math.PI / 180)).toBeGreaterThan(Math.hypot(2216, 805) + 3 * 31.32 - 0.01);
});

// A direct burn frame whose middle circle has this radius.
function at_radius(radius) {
  const { rim, ragged } = edge_sizes(wide.view_width, wide.view_height);
  const margin = 0.5 * ragged + 3 * rim;

  return { ...wide, progress: (radius + margin) / (Math.hypot(2216, 805) + 2 * margin) };
}

const ANGLES = Array.from({ length: 96 }, (_, i) => i * Math.PI / 48);

test("the lobes of the front grow with the circle and are full from 1.5 ragged edges", () => {
  const { ragged } = edge_sizes(wide.view_width, wide.view_height);
  const lobes = size => {
    const front = through_front(at_radius(size * ragged));

    return ANGLES.map(angle => front(angle) - size * ragged);
  };
  const largest = lobes(4);

  expect(Math.max(...largest.map(Math.abs))).toBeGreaterThan(0.25 * ragged);
  expect(Math.max(...largest.map(Math.abs))).toBeLessThanOrEqual(0.5 * ragged);

  for (const [size, share] of [[-1, 0], [0, 0], [0.375, 0.25], [0.75, 0.5], [1.125, 0.75], [1.5, 1], [2, 1]])
    lobes(size).forEach((lobe, i) => expect(lobe).toBeCloseTo(share * largest[i], 6));
});

test("the front opens in every direction at once", () => {
  for (const seed of [0, 0x98132eef, 0x01020304, 0xffffffff]) {
    for (let radius = -60; radius <= 60; radius += 0.5) {
      const picture = { ...at_radius(radius + 0.01), seed };
      const front = through_front(picture);

      expect(new Set(ANGLES.map(angle => front(angle) > 0)).size).toBe(1);
      expect(through_clip(picture) === "none").toBe(radius < 0);
    }
  }
});

// How far the soot reaches from the origin at each angle of the outline.
function soot_reach(picture) {
  let points = [], reach = ANGLES.map(() => 0);
  const paint = extra => {
    reach = reach.map((far, i) => Math.max(far, Math.hypot(points[i][0] - 1200, points[i][1] - 500) + extra));
  };
  const context = {
    clearRect() {}, save() {}, restore() {}, scale() {}, closePath() {},
    beginPath() { points = []; },
    lineTo(x, y) { points.push([x, y]); },
    fill() { paint(0); },
    stroke() { paint(this.lineWidth / 2); },
  };

  create_soft_burn_painter({ getContext: () => context }, { devicePixelRatio: 1 }).draw(picture);

  return reach;
}

test("the 2D band of a direct burn grows from nothing without a jump", () => {
  const { rim } = edge_sizes(wide.view_width, wide.view_height);
  const step = 0.25;
  let last = soot_reach(at_radius(-rim));

  expect(Math.max(...last)).toBe(0);

  for (let radius = -rim + step; radius <= 2 * rim; radius += step) {
    const next = soot_reach(at_radius(radius));

    next.forEach((far, i) => {
      expect(far).toBeGreaterThanOrEqual(last[i]);
      // The lobes add at most a third to the growth of the circle.
      expect(far - last[i]).toBeLessThan(1.5 * step);
      // Angle 0 is next to the last angle.
      expect(Math.abs(far - next[(i + 1) % next.length])).toBeLessThan(0.2 * rim);
    });
    last = next;
  }

  expect(Math.min(...last)).toBeGreaterThan(rim);
});

test("ink ember mode derives the 2D burn palette from paper and ink", () => {
  const { painter, calls } = fixture();
  painter.draw({
    ...wide, progress: 0.4, ember: "ink",
    paper: [18 / 255, 18 / 255, 18 / 255, 1], ink: [0.84, 0.77, 0.63, 1],
  });
  expect(calls.filter(([name]) => name === "stroke")).toEqual([
    ["stroke", "rgb(124,114,95)"],
    ["stroke", "rgb(214,196,161)"],
    ["stroke", "rgb(240,231,212)"],
  ]);
});

test("the 2D painter draws a direct burn as a band and never as paper", () => {
  for (const [progress, strokes] of [[0, 0], [0.4, 3], [1, 0]]) {
    const { painter, points, calls } = fixture();
    painter.draw({ ...wide, progress });

    expect(calls.filter(([name]) => name === "paper" || name === "fill")).toEqual([]);
    expect(calls.filter(([name]) => name === "stroke")).toEqual(
      [["stroke", "#6b1c08"], ["stroke", "#edb54c"], ["stroke", "#fff0bd"]].slice(0, strokes));

    if (!strokes) continue;

    const front = through_front({ ...wide, progress });
    for (const [x, y] of points)
      expect(Math.hypot(x - 1200, y - 500)).toBeCloseTo(front(Math.atan2(y - 500, x - 1200)), 6);
  }
});

const full = { ...frame, mode: 0, progress: 1 };
const pages = [];

afterEach(() => {
  for (const doc of pages.splice(0)) gpu_lifecycle(doc).stop();
});

class Backbuffer {
  constructor(width, height) {
    this.width = width;
    this.height = height;
  }

  transferToImageBitmap() {
    const image = this.image;

    this.image = null;

    return image;
  }
}

function presenter(doc, children) {
  const contexts = [], sizes = [], copies = [], transfers = [], clears = [];
  const bitmap = {
    transferFromImageBitmap(image) {
      if (!image && node.fail_clear) throw new Error("bitmap clear");

      transfers.push(image);
    },
  };
  const context = {
    drawImage(...args) { copies.push([this.globalCompositeOperation, ...args]); },
    clearRect(...rect) {
      if (node.fail_clear) throw new Error("2D clear");

      clears.push([node.style.display, ...rect]);
    },
    fillRect() { node.filled = true; },
  };

  const node = {
    ownerDocument: doc, style: {}, contexts, sizes, copies, transfers, clears, bitmap, context,
    setAttribute(name, value) { this[name] = value; },
    get isConnected() { return children.has(this); },
    remove() { children.delete(this); },
    getContext(kind) {
      contexts.push(kind);

      return kind === "2d" ? context : kind === "bitmaprenderer" ? this.bitmap : null;
    },
  };

  for (const axis of ["width", "height"]) {
    let value = axis === "width" ? 300 : 150;

    Object.defineProperty(node, axis, {
      get: () => value,
      set(next) {
        sizes.push([axis, next]);

        if (node.transferred) throw new DOMException("Offscreen canvas", "InvalidStateError");

        value = next;
      },
    });
  }

  return node;
}

function page() {
  const children = new Set();
  const doc = {
    defaultView: { OffscreenCanvas: Backbuffer, devicePixelRatio: 1 },
    body: { append: node => children.add(node) },
    createElement: () => presenter(doc, children),
  };

  return { doc, children };
}

// Join the document's real session, with a controllable device and frame.
function driver(state) {
  return {
    async initFromDevice() {
      const gpu = {
        device: {},
        onError(listener) { this.fail = listener; },
        dispose() { this.disposed = true; state.closed++; },
      };

      await state.grant;

      return gpu;
    },
    surface(gpu, drawing, { present, size }) {
      state.gpu = gpu;
      state.drawing = drawing;

      return {
        size, present,
        resize(next) {
          [drawing.width, drawing.height] = next;
          this.size = [...next];
        },
      };
    },
    effect() {
      return {
        compile: () => state.compile?.(),
        set({ burn }) { state.burn = burn; },
      };
    },
    frame(gpu, render) {
      render({
        pass({ present }) {
          const { width, height } = state.drawing;
          const image = { width, height, number: state.frames.length };

          state.frames.push(image);
          if (present) present(image, 2, 9, width, height);
          else state.drawing.image = image;
        },
      });
    },
  };
}

async function device(kind = "webgpu") {
  const { doc, children } = page();
  const state = { frames: [], closed: 0 };
  const owner = { kind, api: driver(state), gpu: { device: {}, dispose() {} } };

  pages.push(doc);
  const lease = await shared_gpu(doc, () => owner);

  lease.gpu.dispose();
  state.closed = 0;

  return { doc, children, state, canvas: doc.createElement("canvas") };
}

test("WebGPU transfers each completed bitmap without a 2D copy or a redundant resize", async () => {
  const { canvas, state } = await device();
  const opening = open_burn_painter(canvas);

  expect(canvas.contexts).toEqual([]);

  const painter = await opening;

  expect(painter.kind).toBe("webgpu");
  expect(state.drawing).toBeInstanceOf(Backbuffer);
  expect([state.drawing.width, state.drawing.height]).toEqual([1, 1]);

  painter.draw(full);
  expect(canvas.transfers[0]).toBe(state.frames[0]);
  expect(state.burn.viewport).toEqual([640, 480]);
  expect(state.burn.pixel).toEqual([2, 2]);
  expect([state.burn.rim, state.burn.ragged]).toEqual([18, 36]);

  painter.draw({ ...full, view_width: 3416, view_height: 1305, mode: 2 });
  expect(state.burn.mode).toBe(2);
  expect(state.burn.rim).toBeCloseTo(31.32, 5);
  expect(state.burn.ragged).toBeCloseTo(71.775, 5);
  canvas.sizes.length = 0;
  canvas.transfers.length = 0;
  state.frames.length = 0;
  painter.draw(full);

  painter.draw(full);
  painter.draw({ ...full, view_width: 751 });

  expect(canvas.sizes).toEqual([["width", 320], ["height", 240], ["width", 376]]);
  expect(canvas.transfers).toEqual([
    { width: 320, height: 240, number: 0 }, { width: 320, height: 240, number: 1 },
    { width: 376, height: 240, number: 2 },
  ]);

  painter.clear();
  expect(canvas.transfers.at(-1)).toBeNull();
  expect(canvas.contexts).toEqual(["bitmaprenderer"]);
  expect(canvas.copies).toEqual([]);
  painter.dispose();
});

for (const missing of ["OffscreenCanvas", "bitmaprenderer"]) {
  test(`WebGPU without ${missing} refuses the presenter and releases the lease`, async () => {
    const { canvas, doc, state } = await device();

    if (missing === "OffscreenCanvas") delete doc.defaultView.OffscreenCanvas;
    else canvas.bitmap = null;

    await expect(open_burn_painter(canvas)).rejects.toThrow(missing);
    expect(state.closed).toBe(1);
    expect(canvas.contexts).not.toContain("2d");
  });
}

test("a failed transfer closes the unclaimed bitmap", async () => {
  const { canvas } = await device();
  const painter = await open_burn_painter(canvas);
  const failure = new Error("transfer failed");
  let closed = false;

  canvas.bitmap.transferFromImageBitmap = image => {
    image.close = () => { closed = true; };

    throw failure;
  };

  expect(() => painter.draw(full)).toThrow(failure);
  expect(closed).toBe(true);
  painter.dispose();
});

test("without offscreen rendering the controller draws the cover on a separate 2D canvas", async () => {
  const { doc, children, state } = await device();
  const surfaces = burn_surfaces(doc, 1);

  delete doc.defaultView.OffscreenCanvas;
  await surfaces.warm(() => full);
  surfaces.draw(full, {});

  const [soft] = children;

  expect(soft.filled).toBe(true);
  expect(surfaces.name).toBe("soft");
  expect(state.closed).toBe(1);
  surfaces.dispose();
});

test("WebGL2 copies only the burn rows from the shared bitmap", async () => {
  const { canvas, state } = await device("webgl2");
  const painter = await open_burn_painter(canvas);

  painter.draw(full);
  expect(painter.kind).toBe("webgl2");
  expect(canvas.contexts).toEqual(["2d"]);
  expect(canvas.copies).toEqual([["copy", state.frames[0], 2, 9, 320, 240, 0, 0, 320, 240]]);
  expect(canvas.context.globalCompositeOperation).toBe("source-over");

  painter.clear();
  expect(canvas.clears).toEqual([[undefined, 0, 0, 320, 240]]);
  painter.dispose();
  expect(state.gpu.disposed).toBe(true);
});

test("a zero viewport gives both painters a finite one-pixel sample", async () => {
  const { state, canvas } = await device();
  const painter = await open_burn_painter(canvas);
  const soft = fixture();
  const empty = { ...full, view_width: 0, view_height: 0, progress: 0.5 };

  painter.draw(empty);
  soft.painter.draw(empty);

  expect(state.burn.viewport).toEqual([1, 1]);
  expect(state.burn.pixel).toEqual([1, 1]);
  expect(Object.values(state.burn).flat().every(Number.isFinite)).toBe(true);
  expect([canvas.width, canvas.height]).toEqual([1, 1]);
  expect(soft.calls).toContainEqual(["scale", 1, 1]);
  expect(soft.points.flat().every(Number.isFinite)).toBe(true);
  painter.dispose();
});

test("a device error after open stops the next draw before presentation", async () => {
  const { canvas, state } = await device();
  const painter = await open_burn_painter(canvas);
  const failure = new Error("device failed");

  painter.draw(full);
  state.gpu.fail(failure);

  expect(() => painter.draw(full)).toThrow(failure);
  expect(canvas.transfers).toHaveLength(1);
  painter.dispose();
});

test("an aborted GPU request stops waiting and releases a late device", async () => {
  const { canvas, state } = await device();
  const controller = new AbortController();
  const gate = Promise.withResolvers();

  state.grant = gate.promise;
  const pending = open_burn_painter(canvas, { signal: controller.signal }).catch(error => error);

  controller.abort();
  const result = await Promise.race([pending, new Promise(setImmediate)]);

  gate.resolve();
  await new Promise(setImmediate);

  expect(result).toBe(controller.signal.reason);
  expect(state.closed).toBe(1);
  expect(canvas.contexts).toEqual([]);
});

test("disposing surfaces releases the default GPU lease during compilation", async () => {
  const { doc, state, children } = await device();
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  const surfaces = burn_surfaces(doc, 1);

  state.compile = () => { started.resolve(); return gate.promise; };
  const warm = surfaces.warm(() => full);

  await started.promise;
  surfaces.dispose();
  expect(state.closed).toBe(1);

  gate.resolve();
  await warm;

  expect(state.closed).toBe(1);
  expect(state.frames).toEqual([]);
  expect(children.size).toBe(0);
});

test("aborting an open painter retires the device only once", async () => {
  const { canvas, state } = await device();
  const controller = new AbortController();
  const painter = await open_burn_painter(canvas, { signal: controller.signal });

  controller.abort();
  expect(state.closed).toBe(1);
  expect(() => painter.draw(full)).toThrow();
  painter.dispose();
  expect(state.closed).toBe(1);
});

function host(node, events) {
  return {
    draw() { node.filled = true; },
    clear() {
      events.push(["clear", node.style.display, node.isConnected]);
      if (node.fail_clear) throw new Error("host clear");

      node.filled = false;
    },
    dispose() { events.push(["dispose", node.style.display, node.isConnected]); },
  };
}

test("before body exists, dispose clears on the document element before hiding and releasing", async () => {
  const { doc, children } = page();
  const events = [];

  doc.documentElement = doc.body;
  doc.body = null;
  const surfaces = burn_surfaces(doc, 1, async node => host(node, events));

  await surfaces.warm(() => full);
  surfaces.draw(full, {});
  const [node] = children;

  expect(node.filled).toBe(true);
  surfaces.dispose();

  expect(events).toEqual([["clear", "none", false], ["clear", "block", true], ["dispose", "none", false]]);
  expect(node.filled).toBe(false);
  expect(children.size).toBe(0);
});

test("dispose aborts the host request and releases its late painter without attaching it", async () => {
  const { doc, children } = page();
  const gate = Promise.withResolvers(), events = [];
  let signal, node;

  const surfaces = burn_surfaces(doc, 1, (canvas, options) => {
    node = canvas;
    signal = options.signal;

    return gate.promise;
  });

  const warm = surfaces.warm(() => full);

  expect(signal.aborted).toBe(false);
  surfaces.dispose();
  expect(signal.aborted).toBe(true);

  gate.resolve(host(node, events));
  await warm;
  surfaces.draw(full, {});

  expect(events).toEqual([["dispose", "none", false]]);
  expect(children.size).toBe(0);
  expect(node.filled).toBeUndefined();
});

// A page whose canvases can enter the top layer. `top` is its order.
function popover_page() {
  const { doc, children } = page();
  const top = [], log = [], create = doc.createElement;

  doc.createElement = () => Object.assign(create(), {
    removeAttribute(name) { delete this[name]; },
    showPopover() {
      log.push("show");
      if (this.popover !== "manual" || !this.isConnected || top.includes(this)) throw new Error("InvalidStateError");

      top.push(this);
    },
    hidePopover() {
      log.push("hide");
      top.splice(top.indexOf(this), 1);
    },
  });

  return { doc, children, top, log };
}

const no_painter = () => Promise.reject(new Error("no GPU"));

test("a burn at z-index 70 enters the top layer over an open dialog and leaves it at the end", () => {
  const { doc, children, top, log } = popover_page();
  const surfaces = burn_surfaces(doc, 70, no_painter);
  const beat = {};

  top.push("dialog");
  surfaces.draw({ ...full, progress: 1 }, beat);
  const [node] = children;

  expect(top).toEqual(["dialog", node]);
  expect(node.style).toMatchObject({
    display: "block", position: "fixed", zIndex: "70",
    background: "transparent", border: "0", padding: "0", margin: "0", overflow: "visible",
  });

  // More frames of the same beat do not touch the top layer.
  surfaces.draw(full, beat);
  expect(log).toEqual(["show"]);

  // The change opened a dialog under the paper. The reveal is over it.
  top.push("late dialog");
  surfaces.draw({ ...full, mode: 1, progress: 0 }, beat);
  expect(top).toEqual(["dialog", "late dialog", node]);

  // A newer beat takes the visible canvas.
  top.push("last dialog");
  surfaces.draw({ ...full, mode: 1, progress: 0 }, {});
  expect(top.at(-1)).toBe(node);

  surfaces.hide();
  expect(top).toEqual(["dialog", "late dialog", "last dialog"]);
  expect(node.popover).toBeUndefined();
  expect(node.style.display).toBe("none");

  surfaces.draw(full, {});
  expect(top.at(-1)).toBe(node);
  surfaces.dispose();
  expect(top).toHaveLength(3);
  expect(children.size).toBe(0);
});

test("a change of painter leaves only the new canvas in the top layer", async () => {
  const { doc, children, top } = popover_page();
  const surfaces = burn_surfaces(doc, 70, async node => host(node, []));
  const beat = {};

  surfaces.draw(full, beat);
  const [soft] = children;

  await surfaces.warm(() => full);
  surfaces.draw(full, beat);

  expect(surfaces.name).toBe("host");
  expect(top).toEqual([...children]);
  expect(top).not.toContain(soft);
  surfaces.dispose();
  expect(top).toEqual([]);
});

for (const reason of ["showPopover throws", "popovers are absent", "the z-index is low"]) {
  test(`when ${reason} the burn stays a fixed canvas at its z-index`, () => {
    const { doc, children, log } = reason === "popovers are absent" ? { ...page(), log: [] } : popover_page();
    const throws = reason === "showPopover throws";
    const z_index = reason === "the z-index is low" ? 69 : 70;

    if (throws) {
      const create = doc.createElement;

      doc.createElement = () => Object.assign(create(), {
        showPopover() {
          log.push("show");

          throw new Error("no top layer");
        },
      });
    }

    const surfaces = burn_surfaces(doc, z_index, no_painter);
    const beat = {};

    surfaces.draw(full, beat);
    surfaces.draw(full, beat);
    const [node] = children;

    // A refused canvas does not ask again for each frame.
    expect(log).toEqual(throws ? ["show"] : []);
    expect(node.popover).toBeUndefined();
    expect(node.filled).toBe(true);
    expect(node.style).toMatchObject({ display: "block", position: "fixed", zIndex: String(z_index) });

    surfaces.hide();
    expect(node.style.display).toBe("none");
    expect(log).not.toContain("hide");
    surfaces.dispose();
    expect(children.size).toBe(0);
  });
}

function expect_retired(surfaces, children, node) {
  expect(node.style.display).toBe("none");
  expect(node.isConnected).toBe(false);
  expect(children.size).toBe(0);

  surfaces.draw(full, {});
  const [next] = children;

  expect(next).not.toBe(node);
  expect(next.contexts).toEqual(["2d"]);
  expect(next.filled).toBe(true);
  expect(next.style.display).toBe("block");
  expect(surfaces.name).toBe("soft");
}

test("a failed soft clear removes the canvas and the next draw gets a fresh one", async () => {
  const { doc, children } = page();
  const surfaces = burn_surfaces(doc, 1, async node => host(node, []));

  surfaces.draw(full, {});
  const [soft] = children;
  const ready = surfaces.warm(() => full);

  expect(surfaces.name).toBe("soft");
  soft.fail_clear = true;
  soft.sizes.length = 0;
  surfaces.hide();

  // The 2D painter releases its backing store on disposal.
  expect(soft.sizes).toEqual([["width", 0]]);
  expect_retired(surfaces, children, soft);

  const [next] = children;

  surfaces.dispose();
  expect(next.clears.at(-1)).toEqual(["block", 0, 0, 320, 240]);
  expect(soft.sizes).toEqual([["width", 0]]);
  await ready;
});

for (const name of ["gpu", "host"]) {
  test(`a failed ${name} clear retires the painter and leaves later burns on 2D`, async () => {
    const { doc, state, children } = name === "gpu" ? await device() : page();
    const events = [];
    const opener = name === "host" ? async node => {
      node.transferred = true;

      return host(node, events);
    } : undefined;
    const surfaces = burn_surfaces(doc, 1, opener);

    function expect_disposed_once() {
      if (state) expect(state.closed).toBe(1);
      else expect(events.filter(([action]) => action === "dispose")).toEqual([["dispose", "none", false]]);
    }

    await surfaces.warm(() => full);
    surfaces.draw(full, {});
    const [node] = children;

    expect(surfaces.name).toBe(name);
    node.fail_clear = true;
    surfaces.hide();

    if (node.transferred) expect(node.sizes).toEqual([]);
    expect_disposed_once();
    expect_retired(surfaces, children, node);

    surfaces.hide();
    surfaces.draw(full, {});
    expect(surfaces.name).toBe("soft");

    surfaces.dispose();
    expect_disposed_once();
  });
}
