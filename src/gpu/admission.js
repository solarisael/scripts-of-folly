import { engine } from "../engine/index.js";

const documents = new WeakMap();

export function report(error) {
  if (globalThis.reportError) globalThis.reportError(error);
  else console.error(error);
}

function frame_queue(doc, e) {
  const callbacks = new Map();
  const view = () => doc.defaultView ?? globalThis;
  let scheduled;

  function tick(token, time) {
    if (!e.step(13, token)) return;

    for (const [id, { callback, epoch }] of callbacks) {
      const action = e.step(14, id, epoch);

      if (!action) break;
      callbacks.delete(id);
      if (action === 1) {
        try { callback(time); }
        catch (error) { report(error); }
      }
    }
  }

  function requestFrame(callback, { route } = {}) {
    const id = e.step(17);
    const token = e.step(12);

    if (token) {
      try { scheduled = view().requestAnimationFrame((time) => tick(token, time)); }
      catch (error) {
        e.step(15, 0);

        throw error;
      }
    }

    callbacks.set(id, { callback, epoch: route ? e.epoch : 0 });

    return id;
  }

  function cancelFrame(id) {
    if (callbacks.delete(id) && e.step(15, callbacks.size)) view().cancelAnimationFrame(scheduled);
  }

  e.on("swap", () => {
    for (const [id, { epoch }] of callbacks) if (!e.step(16, epoch)) cancelFrame(id);
  });

  return { requestFrame, cancelFrame };
}

function close_backend(opened) {
  opened.gpu.dispose();
}

function create_admission(doc) {
  const e = engine(doc);
  const pending = new Set();
  const releases = [];
  const visit = new AbortController();
  let route = new AbortController();

  // Yield a browser task between native calls, not a microtask. A detached
  // acquisition retains its own discard callback but no longer owns the slot.
  function schedule() {
    if (!e.step(4, releases.length, pending.size)) return;
    if (globalThis.scheduler?.postTask) scheduler.postTask(advance);
    else setTimeout(advance, 0);
  }

  async function acquire(job) {
    const { signal, token, epoch, start, discard } = job;
    let opened;

    try {
      opened = await start(signal);
    } catch (error) {
      if (e.step(6, token, epoch)) job.reject(error);
      return;
    } finally {
      signal.removeEventListener("abort", job.cancel);
    }

    if (e.step(6, token, epoch)) job.resolve(opened);
    else discard(opened);
  }

  async function advance() {
    const job = pending.values().next().value;
    const token = e.step(5, releases.length, job?.epoch, pending.size);

    try {
      if (token === 1) releases.shift()();
      else if (token) {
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
    const { discard = close_backend } = options;
    const epoch = options.persistent ? 0 : e.epoch;

    return new Promise((resolve, reject) => {
      signal.throwIfAborted();

      const job = { start, signal, discard, resolve, reject, epoch, token: 0 };
      job.cancel = () => {
        pending.delete(job);
        e.step(7, job.token);
        reject(signal.reason);

        schedule();
      };

      signal.addEventListener("abort", job.cancel, { once: true });
      pending.add(job);
      schedule();
    });
  }

  function retire(release) {
    if (e.step(11)) return release();
    releases.push(release);
    schedule();
  }

  function swap(replace) {
    const epoch = e.step(1);

    if (!epoch) return replace();

    const previous = route;
    route = new AbortController();
    previous.abort();

    e.emit("swap", epoch);
    try { return replace(); }
    finally { e.emit("swapped", epoch); }
  }

  function stop(error) {
    if (!e.step(3)) return;

    visit.abort(error);
    route.abort(error);
    e.emit("stop", error);

    while (releases.length) {
      try { releases.shift()(); }
      catch (cause) { report(cause); }
    }
  }

  e.on("show", () => e.step(9));

  return {
    open, retire, swap, stop, signalFor, ...frame_queue(doc, e),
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
