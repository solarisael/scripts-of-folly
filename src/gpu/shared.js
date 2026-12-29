import { SESSION_ACTION } from "../engine/abi.generated.js";
import { engine } from "../engine/index.js";
import { gpu_lifecycle } from "./admission.js";
import { lease, release, scoped } from "./lease.js";

const sessions = new WeakMap();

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

function watch_device({ kind, gpu }, lost) {
  const native = gpu.gpu?.lost;
  native?.then(lost, lost);
  if (gpu.lost !== native) gpu.lost?.then(lost, lost);

  if (kind !== "webgl2") return;

  const canvas = gpu.canvas ?? gpu.gl?.canvas;
  canvas?.addEventListener?.("webglcontextlost", lost);

  return () => canvas?.removeEventListener?.("webglcontextlost", lost);
}

function create_session(e, lifecycle, start, handle, forget) {
  const visit = lifecycle.signalFor({ persistent: true });
  const opening = new AbortController();
  const waiting = new Map();
  const leases = new Map();

  let opened;
  let unwatch;

  function drop() {
    e.api.session_release(handle);
  }

  function detach(job) {
    waiting.delete(job.id);
    job.signal.removeEventListener("abort", job.cancel);
  }

  function close(error, device_lost = false) {
    if (opening.signal.aborted) return;

    e.api.session_close(handle);
    forget();

    unwatch?.();
    off_hide();
    visit.removeEventListener("abort", stop);

    // Settle before notifying the page: its synchronous transition may
    // dispose a lease and remove its resolver from the map.
    for (const job of waiting.values()) {
      detach(job);
      job.reject(error);
    }
    for (const resolve of leases.values()) resolve(error?.cause ?? error);

    if (device_lost) e.lost(error);

    opening.abort(error);
    for (const gpu of leases.keys()) release(gpu);
    if (opened) release(opened.gpu);
  }

  function stop() {
    close(visit.reason);
  }

  function lost(info) {
    if (e.api.session_closed(handle)) return;

    close(new Error("Graphics device lost.", { cause: info }), true);
  }

  function check_device() {
    if (opened.gpu.gl?.isContextLost?.()) lost("WebGL context lost");

    opening.signal.throwIfAborted();
  }

  function refuse(job, error) {
    if (!waiting.has(job.id)) return;

    detach(job);
    job.reject(error);

    if (e.api.session_refuse(handle, job.id) === SESSION_ACTION.CLOSE) close(error);
  }

  async function grant(job) {
    const { kind, api, gpu: owner } = opened;
    const borrowed = kind === "webgpu" && typeof api.initFromDevice === "function";
    let gpu;

    try {
      check_device();
      gpu = borrowed ? await api.initFromDevice(owner.gpu) : Object.create(owner);
      job.signal.throwIfAborted();
      check_device();

      if (!e.api.session_publish(handle, job.id)) {
        throw new DOMException("GPU request superseded", "AbortError");
      }
    } catch (error) {
      if (borrowed && gpu) release(gpu);
      if (error?.code === "VGPU-DEVICE-LOST" && waiting.has(job.id)) lost(error.cause);

      return refuse(job, error);
    }

    detach(job);
    try {
      job.resolve(lease(opened, gpu, borrowed, leases, check_device, drop));
    } catch (error) {
      if (leases.has(gpu)) release(gpu);
      else {
        drop();
        if (borrowed) release(gpu);
      }

      job.reject(error);
    }
  }

  function ready(result) {
    if (!e.api.session_ready(handle)) return release(result.gpu);

    opened = result;
    unwatch = watch_device(result, lost);
    for (const job of waiting.values()) void grant(job);
  }

  function failed(error) {
    if (error?.code === "VGPU-DEVICE-LOST") lost(error.cause ?? error);
    else close(error);
  }

  const off_hide = e.on("hide", () => {
    if (e.api.session_closed(handle)) close(new DOMException("Page unloaded", "AbortError"));
  });

  visit.addEventListener("abort", stop, { once: true });
  lifecycle.open(start, { persistent: true, signal: opening.signal }).then(ready, failed);

  return (signal, epoch) => new Promise((resolve, reject) => {
    const id = e.api.session_join(handle, epoch) >>> 0;
    if (!id) return reject(new DOMException("GPU session unavailable", "AbortError"));

    const job = { id, signal, resolve, reject };
    job.cancel = () => refuse(job, signal.reason);
    waiting.set(id, job);
    signal.addEventListener("abort", job.cancel, { once: true });

    if (e.api.session_is_ready(handle)) void grant(job);
  });
}

// `key` isolates independent host loader families (e.g. test devices). All
// ordinary clients omit it, including hosts that supply their own start().
export function shared_gpu(doc = globalThis.document ?? globalThis, start, options = {}) {
  const lifecycle = gpu_lifecycle(doc);
  const e = engine(doc);
  const signal = lifecycle.signalFor(options);

  if (signal.aborted) return Promise.reject(signal.reason);
  if (e.stopped) return Promise.reject(lifecycle.failure);
  if (e.api.route_recovery()) return Promise.reject(new Error("Graphics device recovering."));

  let page = sessions.get(lifecycle);

  if (!page) sessions.set(lifecycle, (page = new WeakMap()));

  const key = options.key ?? lifecycle;
  let session = page.get(key);

  if (!session || e.api.session_closed(session.handle)) {
    const handle = e.api.session_open() >>> 0;
    if (!handle) return Promise.reject(new RangeError("GPU session handles exhausted."));

    const join = create_session(e, lifecycle, start, handle, () => {
      if (page.get(key)?.handle === handle) page.delete(key);
    });
    session = { handle, join };
    page.set(key, session);
  }

  return session.join(signal, options.persistent ? 0 : e.epoch);
}
