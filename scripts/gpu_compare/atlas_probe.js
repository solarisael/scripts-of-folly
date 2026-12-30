// Installed in a fresh document per leg. Observe the driver entry points as
// well as Folly's counters: counting render() calls misses autonomous frames.
function watch(object, name, after) {
  const original = object[name];
  object[name] = function (...args) {
    const result = original.apply(this, args);
    after(this, args, result);
    return result;
  };
}

function pending_tasks() {
  const frames = new Set(), timers = new Set();

  function track(start, cancel, jobs, repeat = false) {
    const schedule = window[start];

    window[start] = (callback, ...args) => {
      const id = schedule.call(window, (...values) => {
        if (!repeat) jobs.delete(id);

        callback.apply(window, values);
      }, ...args);

      jobs.add(id);
      return id;
    };

    watch(window, cancel, (_, [id]) => jobs.delete(id));
  }

  track("requestAnimationFrame", "cancelAnimationFrame", frames);
  track("setTimeout", "clearTimeout", timers);
  track("setInterval", "clearInterval", timers, true);

  return () => ({ raf: frames.size, timers: timers.size });
}

// A lone plaque has one 144-byte Window UBO. Identify it by its two CSS
// insets and read the actual uploaded awake word, not the JS clock target.
function observe_window(sample, data, offset = 0, length) {
  const stride = data.BYTES_PER_ELEMENT ?? 1;
  const size = length === undefined ? data.byteLength - offset * stride : length * stride;

  if (size !== 144) return;

  const words = new Float32Array(data.buffer ?? data, (data.byteOffset ?? 0) + offset * stride, 11);

  // The narrow-page rule limits the plaque inset to .75rem by 1.5rem.
  const wide = words[4] === 28 && words[5] === 30;
  const narrow = words[4] === 12 && words[5] === 24;

  if (!wide && !narrow) return;

  sample(words[10]);
}

function webgpu(probe, sample) {
  for (const resource of [GPUBuffer, GPUTexture, GPUQuerySet]) {
    const name = resource.name.slice(3);
    watch(GPUDevice.prototype, `create${name}`, (_, args, value) => probe.own(value, name));
    watch(resource.prototype, "destroy", (value) => probe.drop(value));
  }

  watch(GPURenderPassEncoder.prototype, "draw", (_, [, instances]) => probe.draw(instances));
  const queue = GPUQueue.prototype;

  watch(queue, "submit", probe.submit);
  watch(queue, "copyExternalImageToTexture", probe.upload);

  watch(queue, "writeBuffer", (_, [, , data, offset, size]) => {
    probe.upload();
    observe_window(sample, data, offset, size);
  });

  function write(destination, size) {
    probe.upload();
    if (destination.texture.format === "rgba32float")
      probe.transfer(size.width ?? size[0], size.height ?? size[1] ?? 1);
  }

  watch(queue, "writeTexture", (_, [destination, , , size]) => write(destination, size));
  watch(GPUCommandEncoder.prototype, "copyBufferToTexture", (_, [, destination, size]) => write(destination, size));
}

function webgl2(probe, sample) {
  const gl = WebGL2RenderingContext.prototype;

  // Linked programs and the one VAO live with the document context. The
  // lifecycle stop must retire that context, not just clear its cache.
  for (const name of ["Buffer", "Texture", "Framebuffer", "Renderbuffer", "Sampler", "Shader", "Query", "Sync"]) {
    watch(gl, name === "Sync" ? "fenceSync" : `create${name}`, (_, args, value) => probe.own(value, name));
    watch(gl, `delete${name}`, (_, [value]) => probe.drop(value));
  }

  watch(gl, "drawArraysInstanced", (_, [, , , instances]) => {
    probe.submit();
    probe.draw(instances);
  });

  for (const method of ["drawArrays", "drawElements", "drawElementsInstanced"]) watch(gl, method, probe.submit);
  watch(gl, "bufferData", probe.upload);

  watch(gl, "texImage2D", (context, [, , , width, height, , , type, data]) => {
    probe.upload();
    if (type === context.FLOAT && data !== null) probe.transfer(width, height);
  });

  watch(gl, "bufferSubData", (context, [target, , bytes, offset, size]) => {
    probe.upload();
    if (target === context.UNIFORM_BUFFER) observe_window(sample, bytes, offset, size);
  });

  watch(gl, "texSubImage2D", (context, [, , , , width, height, , type]) => {
    probe.upload();
    if (type === context.FLOAT) probe.transfer(width, height);
  });
}

// Only an explicitly triggered and observed loss authorizes a different
// physical device. The atlas and plaque must still share its replacement.
function physical_device(backend) {
  const lost = new WeakSet(), destroyed = new WeakSet();
  let device;

  function accept(gpu) {
    const next = gpu.gl ?? gpu.gpu;

    if (lost.has(next) || (device && next !== device && !lost.has(device))) {
      gpu.dispose();
      throw new Error("Atlas and plaque did not share one live physical device.");
    }

    if (device === next) return;

    device = next;

    if (!gpu.gl) next.lost.then(({ reason }) => {
      if (reason === "destroyed") destroyed.add(next);
    });
  }

  async function lose() {
    const previous = device;

    if (backend === "webgpu") {
      previous.destroy();
      const { reason } = await previous.lost;

      if (reason !== "destroyed") throw new Error(`Unexpected WebGPU loss: ${reason}`);
    } else {
      const extension = previous.getExtension("WEBGL_lose_context");
      if (!extension) throw new Error("Missing WEBGL_lose_context");

      const event = new Promise(resolve => previous.canvas.addEventListener("webglcontextlost", resolve, { once: true }));
      extension.loseContext();
      await event;

      if (!previous.isContextLost()) throw new Error("WebGL2 context did not report loss");
    }

    lost.add(previous);
  }

  return {
    accept, lose,
    get released() { return backend === "webgpu" ? destroyed.has(device) : device?.isContextLost(); },
  };
}

function hardware(backend, { gpu, kind }) {
  const { gl } = gpu;
  const info = gl?.getExtension("WEBGL_debug_renderer_info");
  const driver = gpu.device.adapterInfo;

  const adapter = gl ? gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER)
    : driver && `${driver.vendor} ${driver.architecture} ${driver.description}`;

  if (kind !== backend || gpu.isFallbackAdapter || /swiftshader|llvmpipe|lavapipe|software/i.test(adapter)) {
    gpu.dispose();
    throw new Error(`Requested hardware ${backend}, got ${kind}: ${adapter}`);
  }

  return adapter;
}

export function observe(backend, open_gpu, sample) {
  const pending = pending_tasks();
  const live = new Map(), leases = new Set();

  const calls = { submits: 0, uploads: 0, bytes: 0, transfers: 0, frames: 0 };
  const cpu_ms = [], submitted = [], draws = [];

  const device = physical_device(backend);
  let adapter, awake, stale_leases, stale_resources;

  const native = backend === "webgpu" ? webgpu : webgl2;

  native({
    own: (value, name) => live.set(value, name),
    drop(value) {
      live.delete(value);
      stale_resources?.delete(value);
    },
    draw(instances) { if (instances > 1) draws.push(instances); },

    submit() { calls.submits++; },
    upload() { calls.uploads++; },
    transfer(width, height) { calls.transfers++; calls.bytes += width * height * 16; },
  }, (value) => { awake = value; });

  // Never reset the live counters on loss. The old generation must really
  // dispose every allocation, even if the next one has already opened.
  function lose() {
    stale_leases = new Set(leases);
    stale_resources = new Set(live.keys());

    return device.lose();
  }

  async function open(_, request) {
    const opened = await open_gpu(backend, request);
    const { api, gpu } = opened;

    adapter = hardware(backend, opened);
    device.accept(gpu);

    gpu.onError((error) => console.error(String(error)));
    leases.add(gpu);

    watch(gpu, "dispose", () => {
      leases.delete(gpu);
      stale_leases?.delete(gpu);
    });

    const frame = api.frame;

    api.frame = (...args) => {
      // Ignore initialization writes before the first draw. Presentation is
      // synchronous just after encoding, before the next microtask.
      awake = undefined;
      const start = performance.now();
      const result = frame(...args);

      const end = performance.now();

      submitted.push(end);
      cpu_ms.push(end - start);
      calls.frames++;

      if (awake !== undefined) {
        const value = awake;
        queueMicrotask(() => sample(value));
      }

      return result;
    };

    return opened;
  }

  return {
    open, lose, calls, draws, cpu_ms, submitted,
    snapshot: () => ({
      adapter, ...pending(), leases: leases.size, resources: [...live.values()],
      stale_leases: stale_leases?.size ?? 0, stale_resources: stale_resources?.size ?? 0,
      released: device.released, ...calls,
    }),
  };
}
