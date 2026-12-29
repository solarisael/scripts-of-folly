import { expect, test } from "bun:test";
import { createMockGPUDevice } from "@vgpu/core";
import * as vgpu from "vgpu/mock";
import * as webgl from "../../src/webgl2/index.js";
import banner_shader from "../../src/vision/wgsl.generated.js";
import { gpu_lifecycle } from "../../src/gpu/admission.js";
import { create_gpu_backend } from "../../src/gpu/backend.js";
import { open_webgpu } from "../../src/gpu/open_gpu.js";
import { shared_gpu, validated } from "../../src/gpu/shared.js";
import { fake_gl, calls_of } from "../webgl2/fake_gl.js";

function physical() {
  const loss = Promise.withResolvers();
  const native = createMockGPUDevice();
  native.lost = loss.promise;
  let starts = 0;
  let closes = 0;
  const start = async () => {
    starts++;
    const gpu = await vgpu.initFromDevice(native);
    const dispose = gpu.dispose;
    gpu.dispose = () => {
      closes++;
      dispose();
    };

    return { api: vgpu, kind: "webgpu", gpu };
  };

  return { start, native, loss, count: () => [starts, closes] };
}

test("the first caller can leave mid-request without taking a document client or new route down", async () => {
  const doc = {};
  const owner = gpu_lifecycle(doc);
  const device = physical();
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const first = shared_gpu(doc, async (signal) => {
    started.resolve(signal);
    await gate.promise;
    signal.throwIfAborted();

    return device.start();
  });
  const signal = await started.promise;
  const persistent = shared_gpu(doc, device.start, { persistent: true });
  const next = owner.swap(() => shared_gpu(doc, device.start));

  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  expect(signal.aborted).toBe(false);
  gate.resolve();
  const [page, route] = await Promise.all([persistent, next]);
  expect(page.gpu).not.toBe(route.gpu);
  expect(page.gpu.gpu).toBe(route.gpu.gpu);
  page.gpu.dispose();
  route.gpu.dispose();
  const later = await shared_gpu(doc, device.start);
  expect(later.gpu.gpu).toBe(device.native);
  expect(device.count()).toEqual([1, 0]);
  owner.stop(new Error("closed"));
  expect(later.gpu.disposed).toBe(true);
  expect(device.count()).toEqual([1, 1]);
});

test("last cancellation releases admission before the late device arrives", async () => {
  const doc = {};
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const controller = new AbortController();
  const device = physical();
  const pending = shared_gpu(doc, async () => {
    started.resolve();
    await gate.promise;

    return device.start();
  }, { signal: controller.signal });
  await started.promise;
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  const lease = await shared_gpu(doc, device.start);
  expect(device.count()).toEqual([1, 0]);
  gate.resolve();
  await gpu_lifecycle(doc).open(() => {});
  expect(device.count()).toEqual([2, 1]);
  expect(lease.gpu.disposed).toBe(false);
  gpu_lifecycle(doc).stop();
  expect(device.count()).toEqual([2, 2]);
});

test("actual vgpu kernels share one device but free only their own targets, surfaces and textures", async () => {
  const doc = {};
  const device = physical();
  const first = await shared_gpu(doc, device.start);
  const second = await shared_gpu(doc, device.start);
  const { api, gpu } = first;
  let unconfigured = 0;
  const canvas = {
    width: 2, height: 2,
    getContext: () => ({ configure() {}, unconfigure() { unconfigured++; } }),
  };
  api.surface(gpu, canvas, { autoResize: false, format: "rgba8unorm" });
  const texture = gpu.device.createTexture({
    kind: "2d", format: "rgba8unorm", size: [2, 2], usage: ["texture_binding"],
  });
  const draw = api.draw(gpu, { shader: banner_shader, vertices: 6 });
  const target = api.target(gpu, { size: [4, 4] });
  let destroyed = 0;
  target.onDestroy(() => destroyed++);
  const peer = second.api.target(second.gpu, { size: [2, 2] });

  gpu.dispose();
  gpu.dispose();
  expect(unconfigured).toBe(1);
  expect(() => texture.view).toThrow(/destroyed/);
  expect(() => draw.set({})).toThrow(/disposed/);
  expect(destroyed).toBe(1);
  peer.resize([6, 6]);
  expect(peer.size).toEqual([6, 6]);
  expect(device.count()).toEqual([1, 0]);
  gpu_lifecycle(doc).stop();
});

test("async validation reaches only the issuing lease; a real loss closes all active leases", async () => {
  const doc = {};
  const device = physical();
  const bad = new Error("bad pass");
  const pop = Promise.withResolvers();
  device.native.pushErrorScope = () => {};
  device.native.popErrorScope = () => pop.promise;
  const a = await shared_gpu(doc, device.start);
  const b = await shared_gpu(doc, device.start);
  const seen = [];
  a.gpu.onError((error) => seen.push(["a", error]));
  b.gpu.onError((error) => seen.push(["b", error]));
  a.api.frame(a.gpu, () => {});
  const results = Promise.allSettled([a.gpu.settled(), a.gpu.settled()]);
  await b.gpu.settled();
  pop.resolve(bad);
  expect(await results).toEqual([
    { status: "rejected", reason: bad },
    { status: "rejected", reason: bad },
  ]);
  expect(seen).toEqual([["a", bad]]);
  await a.gpu.settled();

  const info = { reason: "unknown", message: "reset" };
  device.loss.resolve(info);
  expect(await a.gpu.lost).toBe(info);
  expect(await b.gpu.lost).toBe(info);
  expect(a.gpu.disposed).toBe(true);
  expect(b.gpu.disposed).toBe(true);
  expect(device.count()).toEqual([1, 1]);
  await expect(shared_gpu(doc, device.start)).rejects.toThrow(/recovering/);

  const replacement = physical();
  const fresh = await gpu_lifecycle(doc).swap(() => shared_gpu(doc, replacement.start));
  expect(fresh.gpu.gpu).toBe(replacement.native);
  gpu_lifecycle(doc).stop();
});

test("native loss rejection blocks reentry until recovery; swap and stop disarm the view timer", async () => {
  const timers = new Set();
  const doc = { defaultView: {
    scheduler: { postTask: (run) => Promise.resolve().then(run) },
    setTimeout(callback) {
      timers.add(callback);

      return callback;
    },
    clearTimeout: (callback) => timers.delete(callback),
  } };

  const owner = gpu_lifecycle(doc);
  const devices = [];
  const closed = [];
  const open = () => shared_gpu(doc, () => {
    const loss = Promise.withResolvers();
    devices.push(loss);

    return {
      kind: "webgpu", api: {},
      gpu: { gpu: { lost: loss.promise }, dispose: () => closed.push(loss) },
    };
  });

  const first = await open();
  const reason = new Error("device unavailable");
  devices[0].reject(reason);
  expect(await first.gpu.lost).toBe(reason);
  const [late] = timers;
  expect(timers.size).toBe(1);
  const second = await owner.swap(open);
  expect(timers.size).toBe(0);

  devices[1].resolve(reason);
  await second.gpu.lost;
  late();
  await expect(open()).rejects.toThrow(/recovering/);

  const [recover] = timers;
  timers.delete(recover);
  recover();
  const third = await open();

  devices[2].reject(reason);
  await third.gpu.lost;
  expect(timers.size).toBe(1);
  owner.stop();
  expect(timers.size).toBe(0);
  expect(closed).toEqual(devices);
});

test("only a nonpersisted pagehide retires a shared device and allows a fresh join", async () => {
  const view = new EventTarget();
  const doc = { defaultView: view };
  const first = physical();
  const second = physical();
  const lease = await shared_gpu(doc, first.start);

  view.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
  expect(first.count()).toEqual([1, 0]);
  view.dispatchEvent(new Event("pageshow"));

  view.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
  expect(first.count()).toEqual([1, 1]);
  expect(lease.gpu.disposed).toBe(true);

  const fresh = await shared_gpu(doc, second.start);
  expect(fresh.gpu.disposed).toBe(false);
  gpu_lifecycle(doc).stop();
  expect(second.count()).toEqual([1, 1]);
});

test("overlapping page submissions claim only their own validation, even after a throw", async () => {
  const doc = {};
  const device = physical();
  const pops = [];
  let depth = 0;
  device.native.pushErrorScope = () => depth++;
  device.native.popErrorScope = () => {
    depth--;
    const result = Promise.withResolvers();
    pops.push(result);

    return result.promise;
  };
  const { gpu, api } = await shared_gpu(doc, device.start);
  const submit = () => api.frame(gpu, () => {});
  const first = validated(gpu, submit);
  const second = validated(gpu, submit);
  const third = validated(gpu, () => {
    submit();
    throw new Error("encoding failed");
  });

  expect(depth).toBe(0);
  expect(pops).toHaveLength(3);
  pops[1].resolve(null);
  await second;
  pops[2].resolve(new Error("unsubmitted"));
  await expect(third).rejects.toThrow("encoding failed");
  pops[0].resolve(new Error("bad pass"));
  await expect(first).rejects.toThrow("bad pass");
  await gpu.settled();
  gpu_lifecycle(doc).stop();
});

test("async build errors take precedence without holding the native validation stack open", async () => {
  const doc = {};
  const device = physical();
  const pop = Promise.withResolvers();
  let active = false;
  device.native.pushErrorScope = () => { active = true; };
  device.native.popErrorScope = () => {
    active = false;

    return pop.promise;
  };
  const { gpu } = await shared_gpu(doc, device.start);
  const work = validated(gpu, async () => {
    expect(active).toBe(true);
    throw new Error("host build failed");
  });

  expect(active).toBe(false);
  await Promise.resolve();
  pop.resolve(new Error("invalid texture"));
  await expect(work).rejects.toThrow("host build failed");
  await gpu.settled();
  gpu_lifecycle(doc).stop();
});

const glyph = { canvas: { width: 2, height: 2 }, width: 2, height: 2 };
const next_turn = () => new Promise(setImmediate);

async function open_text_backend(doc, { start, native }) {
  const opened = await shared_gpu(doc, start);
  let texture;
  const context = {
    configure({ format, usage }) {
      texture = native.createTexture({ size: [2, 2], format, usage });
    },
    getCurrentTexture: () => texture,
    unconfigure() { texture?.destroy(); },
  };
  const canvas = { width: 2, height: 2, getContext: () => context };
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  Object.defineProperty(globalThis, "navigator", {
    configurable: true, value: { gpu: {} },
  });
  try {
    // The preferred format is read synchronously, before surface validation.
    return create_gpu_backend(canvas, opened);
  } finally {
    if (saved) Object.defineProperty(globalThis, "navigator", saved);
    else delete globalThis.navigator;
  }
}

function deferred_scopes(native) {
  const scopes = [];
  native.pushErrorScope = () => scopes.push(null);
  native.popErrorScope = () => Promise.resolve(scopes.pop());

  return {
    open: () => scopes.length > 0,
    hold(promise) {
      expect(scopes.length).toBeGreaterThan(0);
      scopes[scopes.length - 1] = promise;
    },
  };
}

test("a WebGPU text frame starts settlement early but cannot publish after validation failure or loss", async () => {
  const doc = {};
  const device = physical();
  const validation = Promise.withResolvers();
  const completion = Promise.withResolvers();
  const late_validation = Promise.withResolvers();

  try {
    device.native.queue.copyExternalImageToTexture = () => {};
    const renderer = await open_text_backend(doc, device);
    const handle = await renderer.prepare(glyph);
    const scopes = deferred_scopes(device.native);
    device.native.queue.submit = () => scopes.hold(validation.promise);
    let settlement_started = false;
    device.native.queue.onSubmittedWorkDone = () => {
      // Vgpu's Frame.done fence starts in the scope; the lease fence must
      // start after popping it, before the scope's result is available.
      if (!scopes.open()) settlement_started = true;
      return completion.promise;
    };

    const entry = {
      handle,
      rect: { left: 0, top: 0, width: 2, height: 2 },
      clip: { left: 0, top: 0, right: 2, bottom: 2 },
    };
    let ready = false;
    const render = renderer.render([entry]).then(
      () => { ready = true; },
      (error) => error,
    );

    expect(settlement_started).toBe(true);
    completion.resolve();
    await next_turn();
    expect(ready).toBe(false);

    const problem = new Error("invalid text submission");
    validation.resolve(problem);
    expect(await render).toBe(problem);

    device.native.queue.submit = () => {};
    expect(await renderer.render([entry])).toBe(false); // The caller copies the atlas.

    device.native.queue.submit = () => scopes.hold(late_validation.promise);
    const stale = renderer.render([entry]).then(() => false, (error) => error);
    await next_turn(); // Settlement has no pending queue work now.
    device.loss.resolve({ reason: "unknown", message: "reset" });
    await renderer.gpu.lost;
    late_validation.resolve(null);

    expect(await stale).toBeInstanceOf(Error);
  } finally {
    validation.resolve(null);
    completion.resolve();
    late_validation.resolve(null);
    gpu_lifecycle(doc).stop();
  }
});

test("WebGPU compiles ahead of upload validation and does not release a handle before work settles", async () => {
  const doc = {};
  const device = physical();
  const validation = Promise.withResolvers();
  const pipeline = Promise.withResolvers();
  const completion = Promise.withResolvers();

  try {
    const renderer = await open_text_backend(doc, device);
    const scopes = deferred_scopes(device.native);
    device.native.queue.copyExternalImageToTexture = () => scopes.hold(validation.promise);
    const compiling = Promise.withResolvers();
    device.native.createRenderPipelineAsync = () => {
      compiling.resolve();

      return pipeline.promise;
    };
    let settling = false;
    device.native.queue.onSubmittedWorkDone = () => {
      settling = true;

      return completion.promise;
    };

    let ready = false;
    const preparing = renderer.prepare(glyph).then(
      (handle) => { ready = true; return handle; },
      (error) => error,
    );

    // Module loading can cross a task boundary. Compilation must still
    // start before upload validation resolves.
    await Promise.race([compiling.promise, preparing.then((result) => { throw result; })]);
    validation.resolve(null);
    await next_turn();
    expect(ready).toBe(false);

    pipeline.resolve({});
    await next_turn();
    expect(settling).toBe(true);
    expect(ready).toBe(false);
    completion.resolve();
    (await preparing).dispose();
  } finally {
    validation.resolve(null);
    pipeline.resolve({});
    completion.resolve();
    gpu_lifecycle(doc).stop();
  }
});

test("native queue upload validation stays with the uploader", async () => {
  const doc = {};
  const device = physical();
  const problem = new Error("invalid upload");
  const seen = [];
  device.native.pushErrorScope = () => {};
  device.native.popErrorScope = async () => problem;
  device.native.queue.writeTexture = function () { expect(this).toBe(device.native.queue); };
  const { gpu } = await shared_gpu(doc, device.start);
  const other = await shared_gpu(doc, device.start);
  gpu.onError((error) => seen.push(error));
  other.gpu.onError(() => seen.push("other client"));
  gpu.queue.writeTexture();

  await expect(gpu.settled()).rejects.toBe(problem);
  await other.gpu.settled();
  expect(seen).toEqual([problem]);
  gpu_lifecycle(doc).stop();
});

test("WebGL shares its driver but does not resize, destroy or report a sibling's resources", async () => {
  const doc = {};
  const { gl, calls } = fake_gl();
  const gpu = {
    gl, canvas: { width: 2, height: 2 }, surfaces: new Map(),
    device: {}, gpu: {}, dispose() {},
  };
  const start = () => ({ api: webgl, kind: "webgl2", gpu });
  const a = await shared_gpu(doc, start);
  const b = await shared_gpu(doc, start);
  const canvas = { width: 2, height: 2, clientWidth: 12, clientHeight: 10, getContext: () => ({}) };
  a.api.surface(a.gpu, canvas);
  a.api.sampler(a.gpu);
  a.api.target(a.gpu, { size: [1, 1] });
  const errors = [];
  b.gpu.onError((error) => errors.push(error));
  a.gpu.report(new Error("bad draw"));
  await expect(a.gpu.settled()).rejects.toThrow("bad draw");
  b.api.frame(b.gpu, () => {});
  await b.gpu.settled();
  expect(errors).toEqual([]);
  expect(canvas.width).toBe(2);
  a.gpu.dispose();
  expect(calls_of(calls, "deleteSampler")).toHaveLength(1);
  expect(calls_of(calls, "deleteFramebuffer")).toHaveLength(2);
  expect(calls_of(calls, "deleteTexture")).toHaveLength(2);
  expect(gl.isContextLost()).toBe(false);
  gl.getExtension("WEBGL_lose_context").loseContext();
  expect(() => b.api.frame(b.gpu, () => {})).toThrow(/device lost/);
  expect(b.gpu.disposed).toBe(true);
});

test("WebGL resize and upload errors are claimed before a sibling can consume them", async () => {
  const doc = {};
  const resize = new Error("resize refused");
  const upload = new Error("bad data texture");
  let driver_error = null;
  const owner = {
    gpu: {
      queue: { writeTexture() { driver_error = upload; } },
      pushErrorScope() {},
      async popErrorScope() {
        const error = driver_error;
        driver_error = null;

        return error;
      },
    },
    gl: fake_gl().gl,
    device: { createTexture: () => ({ gpu: {}, dispose() {} }) },
    dispose() {},
  };
  const api = {
    ...webgl,
    target: () => ({ resize() { driver_error = resize; }, destroy() {} }),
  };
  const start = () => ({ kind: "webgl2", api, gpu: owner });
  const a = await shared_gpu(doc, start);
  const b = await shared_gpu(doc, start);
  const target = a.api.target(a.gpu, { size: [2, 2] });
  target.resize([4, 4]);

  await b.gpu.settled();
  await expect(a.gpu.settled()).rejects.toBe(resize);

  const data = webgl.DataTexture(a.gpu, { size: 16, label: "metrics" });
  data.write(new Float32Array(4));

  await b.gpu.settled();
  await expect(a.gpu.settled()).rejects.toBe(upload);
  gpu_lifecycle(doc).stop();
});

test("the first WebGPU request preserves adapter metadata and negotiates timestamps once", async () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const device = physical();
  const info = { vendor: "adapter", isFallbackAdapter: true };
  const requests = [];
  const adapter = {
    info,
    features: new Set(["timestamp-query", "shader-f16"]),
    async requestDevice(options) {
      requests.push(options.requiredFeatures);

      return device.native;
    },
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true, value: { gpu: { requestAdapter: async () => adapter } },
  });
  const doc = {};

  try {
    const open = async (signal) => ({
      kind: "webgpu", api: vgpu,
      gpu: await open_webgpu(vgpu, signal, { requiredFeatures: ["shader-f16"] }),
    });
    const first = await shared_gpu(doc, open);
    first.gpu.dispose();
    const later = await shared_gpu(doc, open);
    expect(later.gpu.device.adapterInfo).toBe(info);
    expect(later.gpu.isFallbackAdapter).toBe(true);
    expect(requests).toEqual([["shader-f16", "timestamp-query"]]);
  } finally {
    gpu_lifecycle(doc).stop();
    if (saved) Object.defineProperty(globalThis, "navigator", saved);
    else delete globalThis.navigator;
  }
});

test("one document tick allows cancellation during dispatch and defers new clients", () => {
  const callbacks = [];
  const calls = [];
  const doc = { defaultView: {
    requestAnimationFrame: (fn) => callbacks.push(fn),
    cancelAnimationFrame: (id) => calls.push(["cancel", id]),
  } };
  const { requestFrame, cancelFrame } = gpu_lifecycle(doc);
  const first = requestFrame((time) => {
    calls.push(["first", time]);
    cancelFrame(cancelled);
    requestFrame((next) => calls.push(["next", next]));
  });
  const cancelled = requestFrame(() => calls.push(["cancelled"]));
  requestFrame((time) => calls.push(["last", time]));
  expect(first).toBeGreaterThan(0);
  expect(callbacks).toHaveLength(1);
  callbacks.shift()(10);
  expect(calls).toEqual([["first", 10], ["last", 10]]);
  callbacks.shift()(20);
  expect(calls.at(-1)).toEqual(["next", 20]);
  const frame = requestFrame(() => calls.push(["unwanted"]));
  cancelFrame(frame);
  expect(calls.at(-1)).toEqual(["cancel", 1]);
});
