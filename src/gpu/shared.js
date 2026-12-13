import { gpu_lifecycle } from "./admission.js";

const sessions = new WeakMap();
const scoped = new WeakSet();

function release(resource, end = "dispose") {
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

// A page lease can contain several independent compositions and text targets.
// A native scope covers just the synchronous work of one such submission.
// Pop before yielding: the stack belongs to the device, not to this lease.
// A synchronous submission can start its completion work after the pop,
// without waiting for the validation result to make the round trip.
export async function validated(gpu, operation, complete) {
  const native = gpu.gpu;

  if (!native?.pushErrorScope) {
    const result = operation();

    return complete && !result?.then ? complete(result) : result;
  }

  const nested = scoped.has(gpu);
  let result;
  native.pushErrorScope("validation");
  scoped.add(gpu);

  try {
    result = operation();
  } catch (error) {
    result = Promise.reject(error);
  } finally {
    if (!nested) scoped.delete(gpu);
  }

  const validation = native.popErrorScope();
  const async_operation = Boolean(result?.then);

  if (complete && !async_operation) {
    try {
      result = complete(result);
    } catch (error) {
      result = Promise.reject(error);
    }
  }

  if (async_operation || complete) {
    const [work, scope] = await Promise.allSettled([result, validation]);

    // Prefer a build/encode failure over validation, and validation over
    // failure in the completion step.
    if (async_operation && work.status === "rejected") throw work.reason;
    if (scope.status === "rejected") throw scope.reason;
    if (scope.value) throw scope.value;
    if (work.status === "rejected") throw work.reason;

    return work.value;
  }

  const error = await validation;

  if (error) throw error;

  return result;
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

async function lease({ kind, api, gpu: owner }, leases, check_device) {
  // vgpu looks up its private kernel by object identity. initFromDevice gives
  // each client a real kernel, its own async error stream and no destroy rights
  // over the shared GPUDevice. GL shares the program cache and hidden canvas,
  // but auto-resize must only visit the surfaces of this client.
  const borrowed = kind === "webgpu" && typeof api.initFromDevice === "function";
  const gpu = borrowed ? await api.initFromDevice(owner.gpu) : Object.create(owner);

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

  const local = { ...api };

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

function create_session(lifecycle, start, forget) {
  const visit = lifecycle.signalFor({ persistent: true });
  const opening = new AbortController();
  const waiting = new Set();
  const leases = new Map();
  let opened;
  let published = false;

  function close() {
    if (opening.signal.aborted) return;

    forget();
    visit.removeEventListener("abort", close);
    opening.abort();

    for (const [gpu, lost] of leases) {
      lost(visit.reason?.cause ?? visit.reason);
      release(gpu);
    }

    if (opened) release(opened.gpu);
  }

  function lost(info) {
    if (opening.signal.aborted) return;

    lifecycle.stop(new Error("Graphics lost; using native effects for this visit.", { cause: info }));
  }

  function check_device() {
    if (opened.gpu.gl?.isContextLost?.()) lost("WebGL context lost");

    visit.throwIfAborted();
  }

  function refuse(job, error) {
    if (!waiting.delete(job)) return;

    job.signal.removeEventListener("abort", job.cancel);
    job.reject(error);

    // A route cancellation cannot take a persistent waiter down with it.
    // Once published, the device belongs to the document, even between routes.
    if (!waiting.size && !published) close();
  }

  async function grant(job) {
    try {
      check_device();

      const result = await lease(opened, leases, check_device);

      if (!waiting.delete(job)) return release(result.gpu);

      job.signal.removeEventListener("abort", job.cancel);
      published = true;
      job.resolve(result);
    } catch (error) {
      if (error?.code === "VGPU-DEVICE-LOST") lost(error.cause);

      refuse(job, error);
    }
  }

  visit.addEventListener("abort", close, { once: true });
  lifecycle.open(start, { persistent: true, signal: opening.signal }).then((result) => {
    if (opening.signal.aborted) return release(result.gpu);

    opened = result;
    opened.gpu.gpu?.lost?.then(lost);

    for (const job of waiting) void grant(job);
  }, (error) => {
    if (error?.code === "VGPU-DEVICE-LOST") lost(error.cause);

    for (const job of waiting) refuse(job, error);
  });

  return (signal) => new Promise((resolve, reject) => {
    const job = { signal, resolve, reject };
    job.cancel = () => refuse(job, signal.reason);
    waiting.add(job);
    signal.addEventListener("abort", job.cancel, { once: true });

    if (opened) void grant(job);
  });
}

// `key` isolates independent host loader families (e.g. test devices). All
// ordinary clients omit it, including hosts that supply their own start().
export function shared_gpu(doc, start, options = {}) {
  const lifecycle = gpu_lifecycle(doc);
  const signal = lifecycle.signalFor(options);

  if (signal.aborted) return Promise.reject(signal.reason);

  let page = sessions.get(lifecycle);

  if (!page) sessions.set(lifecycle, (page = new WeakMap()));

  const key = options.key ?? lifecycle;
  let join = page.get(key);

  if (!join) {
    join = create_session(lifecycle, start, () => page.delete(key));
    page.set(key, join);
  }

  return join(signal);
}
