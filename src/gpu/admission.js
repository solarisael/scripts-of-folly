import { ROUTE_ACTION } from "../engine/abi.generated.js";
import { engine } from "../engine/index.js";

const documents = new WeakMap();

export function report(error) {
  if (globalThis.reportError) globalThis.reportError(error);
  else console.error(error);
}

function frame_queue(view, e) {
  const callbacks = new Map();
  let scheduled;

  function tick(token, time) {
    if (!e.api.route_tick(token)) return;

    scheduled = undefined;
    for (const [id, { callback, epoch }] of callbacks) {
      const action = e.api.route_dispatch(id, epoch);

      if (action === ROUTE_ACTION.DEFER) break;
      callbacks.delete(id);
      if (action === ROUTE_ACTION.RUN) {
        try { callback(time); }
        catch (error) { report(error); }
      }
    }
  }

  function requestFrame(callback, { route } = {}) {
    if (e.stopped) return 0;

    const id = e.api.route_callback() >>> 0;
    const token = e.api.route_request_frame() >>> 0;

    if (token) {
      try { scheduled = view.requestAnimationFrame((time) => tick(token, time)); }
      catch (error) {
        e.api.route_cancel_frame();
        throw error;
      }
    }

    callbacks.set(id, { callback, epoch: route ? e.epoch : 0 });
    return id;
  }

  function cancel() {
    if (scheduled !== undefined) view.cancelAnimationFrame(scheduled);
    scheduled = undefined;
  }

  function cancelFrame(id) {
    if (callbacks.delete(id) && !callbacks.size && e.api.route_cancel_frame()) cancel();
  }

  e.on("swap", () => {
    for (const [id, { epoch }] of callbacks) if (!e.api.route_current(epoch)) cancelFrame(id);
  });
  e.on("stop", () => {
    callbacks.clear();
    cancel();
  });

  return { requestFrame, cancelFrame };
}

function watch_recovery(clock, e) {
  let timer;

  function clear() {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
  }

  e.on("lost", () => {
    clear();
    const token = e.api.route_recovery() >>> 0;

    if (!token) return;

    timer = clock.setTimeout(() => {
      if (e.api.route_recovered(token)) timer = undefined;
    }, e.api.route_recovery_ms());
  });

  function clear_retired() {
    if (!e.api.route_recovery()) clear();
  }

  e.on("swap", clear_retired);
  e.on("stop", clear);

  e.on("show", clear_retired);
  e.on("hide", clear_retired);
  e.on("visibility", clear_retired);
}

function close_backend(opened) {
  opened.gpu.dispose();
}

function create_admission(doc) {
  const e = engine(doc);
  const view = doc.defaultView ?? globalThis;
  const clock = view.setTimeout && view.clearTimeout ? view : globalThis;

  const pending = new Set();
  const releases = [];

  const visit = new AbortController();
  let route = new AbortController();

  if (e.stopped) {
    visit.abort(e.failure);
    route.abort(e.failure);
  } else {
    watch_recovery(clock, e);
  }

  // Yield a browser task between native calls, not a microtask. A detached
  // acquisition retains its own discard callback but no longer owns the slot.
  function schedule() {
    if (!e.api.route_post(releases.length > 0, pending.size > 0)) return;

    if (view.scheduler?.postTask) view.scheduler.postTask(advance).catch(stop);
    else clock.setTimeout(advance, 0);
  }

  function superseded(job) {
    job.reject(job.signal.reason ?? new DOMException("Route superseded", "AbortError"));
  }

  async function acquire(job) {
    const { signal, token, epoch, start, discard } = job;
    let opened;

    try {
      opened = await start(signal);
    } catch (error) {
      if (e.api.route_finish(token, epoch)) job.reject(error);
      else if (!signal.aborted) superseded(job);

      return;
    } finally {
      signal.removeEventListener("abort", job.cancel);
    }

    if (e.api.route_finish(token, epoch)) return job.resolve(opened);

    if (!signal.aborted) superseded(job);
    discard(opened);
  }

  function next_job() {
    for (const job of pending) {
      if (!job.signal.aborted && e.api.route_current(job.epoch)) return job;

      // Physical abort delivery can lag the atomic Rust transition. Never
      // repost a task with the same ineligible head still in the queue.
      pending.delete(job);
      job.signal.removeEventListener("abort", job.cancel);
      superseded(job);
    }
  }

  async function advance() {
    const job = next_job();
    const token = e.api.route_advance(releases.length > 0, job?.epoch ?? 0, Boolean(job)) >>> 0;

    try {
      if (token === ROUTE_ACTION.RETIRE) releases.shift()();
      else if (token !== ROUTE_ACTION.NONE) {
        pending.delete(job);
        job.token = token;
        await acquire(job);
      }
    } catch (error) {
      report(error);
    } finally {
      schedule();
    }
  }

  function signalFor({ persistent = false, signal } = {}) {
    const lifetime = persistent ? visit.signal : route.signal;

    return signal ? AbortSignal.any([lifetime, signal]) : lifetime;
  }

  function open(start, options = {}) {
    const signal = signalFor(options);
    if (signal.aborted) return Promise.reject(signal.reason);
    if (e.stopped) return Promise.reject(visit.signal.reason);

    const { discard = close_backend } = options;
    const epoch = options.persistent ? 0 : e.epoch;

    return new Promise((resolve, reject) => {
      const job = { start, signal, discard, resolve, reject, epoch, token: 0 };
      job.cancel = () => {
        pending.delete(job);
        e.api.route_cancel(job.token);

        reject(signal.reason);
        schedule();
      };

      signal.addEventListener("abort", job.cancel, { once: true });
      pending.add(job);
      schedule();
    });
  }

  function retire(release) {
    if (e.stopped) return release();

    releases.push(release);
    schedule();
  }

  function swap(replace) {
    if (e.stopped) return replace();

    const epoch = e.api.route_swap() >>> 0;
    const previous = route;
    route = new AbortController();

    try {
      previous.abort();
      e.emit("swap", epoch);
      return replace();
    } finally {
      e.api.route_swapped();
      e.emit("swapped", epoch);
    }
  }

  function stop(error) {
    if (e.stopped) return;

    e.api.engine_stop();

    visit.abort(error);
    route.abort(error);
    e.emit("stop", error);

    while (releases.length) {
      try { releases.shift()(); }
      catch (cause) { report(cause); }
    }
  }

  return {
    open, retire, swap, stop, signalFor, ...frame_queue(view, e),
    get failure() { return visit.signal.reason; },
  };
}

export function gpu_lifecycle(doc = globalThis.document ?? globalThis) {
  let owner = documents.get(doc);

  if (!owner) {
    owner = create_admission(doc);
    documents.set(doc, owner);
  }

  return owner;
}
