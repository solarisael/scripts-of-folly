import { expect, test } from "bun:test";
import { createMockGPUDevice } from "@vgpu/core";
import * as vgpu from "vgpu/mock";
import * as webgl from "../../src/webgl2/index.js";
import banner_shader from "../../src/vision/wgsl.generated.js";
import { gpu_lifecycle } from "../../src/gpu/admission.js";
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

test("last cancellation retires the late answer before another device is admitted", async () => {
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
  const next = shared_gpu(doc, () => {
    expect(device.count()).toEqual([1, 1]);

    return device.start();
  });
  gate.resolve();
  const lease = await next;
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
  await expect(shared_gpu(doc, device.start)).rejects.toThrow(/this visit/);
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
  expect(() => b.api.frame(b.gpu, () => {})).toThrow(/this visit/);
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
