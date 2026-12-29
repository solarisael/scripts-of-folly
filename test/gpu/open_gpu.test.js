import { expect, test } from "bun:test";
import { gpu_lifecycle } from "../../src/gpu/admission.js";
import { open_gpu, open_webgpu, webgpu_init_options, within } from "../../src/gpu/open_gpu.js";
import { create_renderer } from "../../src/gpu/renderer.js";
import { warm_shader_transitions } from "../../src/pretext/shader_transition.js";
import { create_renderer as create_vision } from "../../src/vision/renderer.js";
import { fake_gl } from "../webgl2/fake_gl.js";
import { fake_leg } from "./fake_leg.js";

function lend_global(name, value) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });

  return () => {
    if (saved) Object.defineProperty(globalThis, name, saved);
    else delete globalThis[name];
  };
}

test("a route swap discards a pending vision device without replacing its canvas", async () => {
  const doc = {};
  const requested = Promise.withResolvers();
  const device = Promise.withResolvers();
  let replacements = 0;
  let destroyed = 0;
  const canvas = {
    ownerDocument: doc,
    cloneNode() { return this; },
    replaceWith() { replacements++; },
  };
  const restore = lend_global("navigator", {
    gpu: {
      requestAdapter: async () => ({
        features: new Set(),
        requestDevice() {
          requested.resolve();

          return device.promise;
        },
      }),
    },
  });

  try {
    const opening = create_vision(canvas);
    await requested.promise;
    gpu_lifecycle(doc).swap(() => {});
    device.resolve({ queue: {}, destroy() { destroyed++; } });

    expect(await opening).toBeNull();
    // Give the already resolved native request a task to destroy its device.
    await gpu_lifecycle(doc).open(() => {});
    expect(destroyed).toBe(1);
    expect(replacements).toBe(0);
  } finally {
    restore();
  }
});

test("the page renderer and Pretext stage survive a swap that cancels queued vision", async () => {
  let contexts = 0;
  let presented = 0;
  const doc = {
    defaultView: { innerWidth: 40, innerHeight: 20 },
    body: { append() {} },
    createElement: () => ({
      ownerDocument: doc, dataset: {}, style: {}, setAttribute() {}, remove() {},
      getContext: () => ({ drawImage() { presented++; } }),
    }),
  };
  const restore = lend_global("OffscreenCanvas", class {
    addEventListener() {}
    getContext() {
      contexts++;

      return fake_gl().gl;
    }
  });

  try {
    const options = { backend: "webgl2" };
    const page = create_renderer(doc.createElement("canvas"), options);
    const vision = create_vision(doc.createElement("canvas"), options);
    const stage = warm_shader_transitions(doc, options);
    gpu_lifecycle(doc).swap(() => {});

    const [renderer, banner, warmed] = await Promise.all([page, vision, stage]);
    renderer.dispose();

    expect(banner).toBeNull();
    expect(warmed).toBe(true);
    expect(contexts).toBe(1);
    expect(presented).toBe(1);
  } finally {
    restore();
  }
});

test("a host can acquire the page device through the same admission queue", async () => {
  const doc = {};
  const { opened } = fake_leg();
  const renderer = await create_renderer({ ownerDocument: doc, getContext() {} }, {
    open: () => gpu_lifecycle(doc).open(() => opened, { persistent: true }),
  });

  expect(renderer.backend).toBe("webgl2");
  renderer.dispose();
});

test("open_gpu observes loss on the document's own hidden WebGL canvas, without a draw", async () => {
  const canvases = [];
  class Canvas extends EventTarget {
    getContext() {
      canvases.push(this);

      return fake_gl().gl;
    }
  }

  const doc = { defaultView: { OffscreenCanvas: Canvas } };
  const owner = gpu_lifecycle(doc);
  const open = () => open_gpu("webgl2", { document: doc });
  const first = await open();
  const second = await open();

  canvases[0].dispatchEvent(new Event("webglcontextlost"));
  expect(first.gpu.disposed).toBe(true);
  expect(second.gpu.disposed).toBe(true);
  await expect(open()).rejects.toThrow(/recovering/);

  const next = await owner.swap(open);
  expect(next.gpu.canvas).toBe(canvases[1]);
  expect(next.gpu.disposed).toBe(false);
  owner.stop();
});

test("host timing probes use the requesting document's adapter", async () => {
  const features = new Set(["timestamp-query"]);
  const gpu = { requestAdapter: async () => ({ features }) };
  const document = { defaultView: { navigator: { gpu } } };

  expect(await webgpu_init_options({ document, timing: true }))
    .toEqual({ requiredFeatures: ["timestamp-query"] });
  features.clear();
  expect(await webgpu_init_options({ document, timing: true })).toBeUndefined();
});

test("cancellation during device wrapping releases the wrapper and native device exactly once", async () => {
  const controller = new AbortController();
  const closed = [];
  const adapter = {
    features: new Set(),
    requestDevice: async () => ({ destroy: () => closed.push("device") }),
  };

  const navigator = { gpu: { requestAdapter: async () => adapter } };
  const document = { defaultView: { navigator } };
  const api = {
    async initFromDevice() {
      controller.abort(new Error("route changed"));

      return { dispose: () => closed.push("wrapper") };
    },
  };

  await expect(open_webgpu(api, controller.signal, { document })).rejects.toThrow("route changed");
  expect(closed).toEqual(["wrapper", "device"]);
});

test("a timed-out acquisition lets the next open run and retires a late answer", async () => {
  const lifecycle = gpu_lifecycle({});
  const device = Promise.withResolvers();
  let destroyed = 0;
  const opening = lifecycle.open(() =>
    within(device.promise, 0, "WebGPU device", (late) => late.dispose()),
  );
  const next = lifecycle.open(() => fake_leg().opened);

  await expect(opening).rejects.toThrow("WebGPU device did not answer in 0 ms");
  const opened = await next;
  opened.gpu.dispose();
  device.resolve({ dispose() { destroyed++; } });
  await device.promise;

  expect(destroyed).toBe(1);
});
