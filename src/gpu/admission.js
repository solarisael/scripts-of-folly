const documents = new WeakMap();

// The browser can still own an in-flight request after its caller leaves.
// Keep its slot until it returns, then close the result instead of publishing it.
async function acquire(job) {
  const { start, signal, discard, resolve, reject } = job;

  try {
    const opened = await start(signal);

    if (signal.aborted) {
      discard(opened);
      reject(signal.reason);
      return;
    }

    resolve(opened);
  } catch (error) {
    reject(signal.aborted ? signal.reason : error);
  }
}

function close_backend(opened) {
  opened.gpu.dispose();
}

function create_admission() {
  const pending = new Set();
  const releases = [];
  const visit = new AbortController();
  let route = new AbortController();
  let phase = "ready";

  // One native release or acquisition per task. A microtask would run before
  // the browser can present the shell and before all removal observers finish.
  function schedule() {
    if (phase !== "ready" || (!releases.length && !pending.size)) return;

    phase = "scheduled";
    if (globalThis.scheduler?.postTask) scheduler.postTask(advance);
    else setTimeout(advance, 0);
  }

  async function advance() {
    if (phase === "native") return;

    try {
      if (releases.length) {
        phase = "retiring";
        releases.shift()();
      } else if (pending.size) {
        phase = "opening";
        const job = pending.values().next().value;
        pending.delete(job);
        job.signal.removeEventListener("abort", job.cancel);
        await acquire(job);
      }
    } finally {
      if (phase !== "native") {
        phase = "ready";
        schedule();
      }
    }
  }

  function open(start, { persistent = false, signal, discard = close_backend } = {}) {
    const lifetime = persistent ? visit.signal : route.signal;
    const active = signal ? AbortSignal.any([lifetime, signal]) : lifetime;

    return new Promise((resolve, reject) => {
      active.throwIfAborted();
      const job = { start, signal: active, discard, resolve, reject };
      job.cancel = () => {
        pending.delete(job);
        reject(active.reason);
      };
      active.addEventListener("abort", job.cancel, { once: true });
      pending.add(job);
      schedule();
    });
  }

  function retire(release) {
    if (phase === "native") return release();

    releases.push(release);
    schedule();
  }

  function swap(replace) {
    if (phase === "native") return replace();

    route.abort();
    route = new AbortController();
    return replace();
  }

  function stop(error) {
    if (phase === "native") return;

    phase = "native";
    visit.abort(error);
    route.abort(error);
    while (releases.length) releases.shift()();
  }

  return { open, retire, swap, stop, get failure() { return visit.signal.reason; } };
}

export function gpu_lifecycle(doc = globalThis.document ?? globalThis) {
  let owner = documents.get(doc);

  if (!owner) {
    owner = create_admission();
    documents.set(doc, owner);
  }

  return owner;
}
