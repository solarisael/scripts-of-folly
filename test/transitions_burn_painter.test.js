import { afterEach, expect, test } from "bun:test";
import { gpu_lifecycle } from "../src/gpu/admission.js";
import { shared_gpu } from "../src/gpu/shared.js";
import { open_burn_painter } from "../src/transitions/burn_painter.js";
import { create_soft_burn_painter } from "../src/transitions/burn_soft.js";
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
    // The opposite corner is 800 px away. Cover travels linearly.
    const radii = points.map(([x, y]) => Math.hypot(x, y));
    expect(Math.min(...radii)).toBeGreaterThan(mode ? 140 : 387);
    expect(Math.max(...radii)).toBeLessThan(mode ? 180 : 413);
    expect(Math.max(...radii) - Math.min(...radii)).toBeGreaterThan(15);
    expect(calls.at(-2)).toEqual(["fill", mode ? "destination-out" : undefined]);
    expect(calls.at(-1)).toEqual(["stroke", "#c8a96b"]);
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
