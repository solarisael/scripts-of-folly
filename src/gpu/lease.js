import { DataTexture } from "../scene/data_texture.js";

export const scoped = new WeakSet();

export function release(resource, end = "dispose") {
  try {
    resource[end]();
  } catch (error) {
    console.error("[Scripts of Folly] GPU resource cleanup failed.", error);
  }
}

// Neither leg owns every allocation on behalf of its caller. In particular,
// vgpu leaves draws, offscreen targets and Device textures to the caller.
// Keep their actual identity (including private fields and WeakMap keys).
function resources() {
  const live = new Map();

  function own(value, end = "dispose") {
    if (!value?.[end] || live.has(value)) return value;

    live.set(value, end);

    if (value.onDestroy) {
      value.onDestroy(() => live.delete(value));
    } else {
      const dispose = value[end];
      value[end] = () => {
        if (live.delete(value)) return dispose.call(value);
      };
    }

    return value;
  }

  return {
    own,
    dispose() {
      for (const [value, end] of live) release(value, end);
      live.clear();
    },
  };
}

// Outside an explicit operation, a listener and concurrent settled() callers
// must all see the same failed submission.
function validation(gpu, borrowed, check) {
  const listeners = new Set();
  const pending = new Set();
  const settle = gpu.settled?.bind(gpu);

  let batch = {};

  function report(error) {
    if (!error || gpu.disposed) return;

    batch.error ??= error;

    for (const listener of listeners) {
      try { listener(error); }
      catch (cause) { console.error("[Scripts of Folly] GPU error listener failed.", cause); }
    }
  }

  if (borrowed) gpu.onError(report);
  else gpu.report = report;

  gpu.onError = (listener) => {
    listeners.add(listener);

    return () => listeners.delete(listener);
  };

  const native = gpu.gpu;
  gpu.settled = async () => {
    check();

    const current = batch;
    const work = gpu.gl && native?.popErrorScope
      ? native.popErrorScope().then(report)
      : settle?.();

    if (pending.size) await Promise.all([work, ...pending]);
    else await work;

    if (current.error) {
      if (current === batch) batch = {};

      throw current.error;
    }

    check();
  };

  function run(operation, receiver, args) {
    check();

    if (!native?.pushErrorScope || scoped.has(gpu)) return operation.apply(receiver, args);

    native.pushErrorScope("validation");
    scoped.add(gpu);

    try {
      return operation.apply(receiver, args);
    } finally {
      scoped.delete(gpu);
      const delivery = native.popErrorScope().then(report, report);
      pending.add(delivery);
      delivery.then(() => pending.delete(delivery));
    }
  }

  return { run, dispose: () => listeners.clear() };
}

export function lease({ kind, api, gpu: owner }, gpu, borrowed, leases, check_device, drop) {
  // vgpu looks up its private kernel by object identity. initFromDevice gives
  // each client a real kernel, its own async error stream and no destroy rights
  // over the shared GPUDevice. GL shares the program cache and hidden canvas,
  // but auto-resize must only visit the surfaces of this client.

  if (borrowed) {
    gpu.device.adapterInfo = owner.device.adapterInfo;
    gpu.isFallbackAdapter = owner.isFallbackAdapter;
  } else {
    if (owner.device) gpu.device = Object.create(owner.device);
    if (owner.surfaces) gpu.surfaces = new Map();
  }

  const check = () => {
    check_device();

    if (!leases.has(gpu)) throw new Error("The GPU lease is disposed.");
  };

  const close = borrowed && gpu.dispose.bind(gpu);
  const owned = resources();
  const errors = validation(gpu, borrowed, check);

  gpu.lost = new Promise((resolve) => leases.set(gpu, resolve));
  gpu.dispose = () => {
    if (!leases.delete(gpu)) return;

    drop();

    errors.dispose();
    owned.dispose();

    if (borrowed) {
      // The native loss promise retains vgpu's Device until loss. Leave no
      // closures on it that would retain our effect or resource registry.
      delete gpu.device.createTexture;
      delete gpu.device.createBuffer;
      close();
    } else {
      gpu.disposed = true;
    }
  };

  const local = { ...api, DataTexture };

  for (const name of ["surface", "target", "sampler", "draw", "effect", "compute", "bundle", "timer", "frame"]) {
    const factory = api[name];

    if (!factory) continue;

    local[name] = (...args) => {
      const value = errors.run(factory, api, args);

      if (name === "frame") return value;
      if (name === "sampler" && value?.handle && gpu.gl && !value.dispose) {
        value.dispose = () => gpu.gl.deleteSampler(value.handle);
      }
      if ((name === "surface" || name === "target") && value.resize) {
        // A manual resize also allocates outside the frame. Drain its driver
        // errors now, before a sibling opens its next scope.
        const resize = value.resize;
        value.resize = (...args) => errors.run(resize, value, args);
      }

      return owned.own(value, name === "target" ? "destroy" : "dispose");
    };
  }

  for (const name of ["createTexture", "createBuffer"]) {
    const create = gpu.device?.[name];

    if (!create) continue;

    gpu.device[name] = (...args) => owned.own(errors.run(create, gpu.device, args));
  }

  const queue = gpu.gpu?.queue;
  gpu.queue = {};

  for (const name of ["copyExternalImageToTexture", "writeTexture"]) {
    const upload = queue?.[name];

    if (upload) gpu.queue[name] = (...args) => errors.run(upload, queue, args);
  }

  return { kind, api: local, gpu };
}
