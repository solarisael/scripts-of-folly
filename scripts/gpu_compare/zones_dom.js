// Native once and AbortSignal removals bypass removeEventListener. Count them
// explicitly, without giving a long-lived signal a reference to the listener,
// its target or the page that owns it.
function event_listeners() {
  const proto = EventTarget.prototype;
  const { addEventListener: add, removeEventListener: remove } = proto;

  const targets = new WeakMap(), types = Object.create(null);
  let listeners = 0;

  function registration(type, callbacks, ref, signal) {
    let retired = false;

    function retire() {
      if (retired) return;
      retired = true;
      callbacks.delete(ref.deref());

      if (signal) remove.call(signal, "abort", retire);
      if (!--types[type]) delete types[type];
      listeners--;
    }

    if (signal) add.call(signal, "abort", retire, { once: true });
    types[type] = (types[type] ?? 0) + 1;
    listeners++;

    return retire;
  }

  const key = (type, options) => `${options === true || options?.capture ? 1 : 0}:${type}`;

  proto.addEventListener = function (type, callback, options) {
    if (!callback || options?.signal?.aborted) return add.call(this, type, callback, options);

    let groups = targets.get(this);
    if (!groups) targets.set(this, groups = new Map());

    const name = key(type, options);
    let callbacks = groups.get(name);
    if (!callbacks) groups.set(name, callbacks = new WeakMap());

    if (callbacks.has(callback)) return;

    const entry = { actual: callback };

    if (options?.once) entry.actual = function (event) {
      entry.retire();

      if (typeof callback === "function") return callback.call(this, event);
      return callback.handleEvent(event);
    };

    add.call(this, type, entry.actual, options);
    callbacks.set(callback, entry);
    entry.retire = registration(type, callbacks, new WeakRef(callback), options?.signal);
  };

  proto.removeEventListener = function (type, callback, options) {
    const entry = targets.get(this)?.get(key(type, options))?.get(callback);
    remove.call(this, type, entry?.actual ?? callback, options);
    entry?.retire();
  };

  return () => ({ listeners, listener_types: types });
}

function performance_observers() {
  const proto = PerformanceObserver.prototype;
  const { observe, disconnect } = proto;

  const active = new WeakSet();
  let count = 0;

  proto.observe = function (options) {
    observe.call(this, options);

    if (!active.has(this)) {
      active.add(this);
      count++;
    }
  };

  proto.disconnect = function () {
    disconnect.call(this);
    if (active.delete(this)) count--;
  };

  return () => count;
}

function node_observers() {
  let observers = 0;
  const targets = new WeakMap();

  for (const type of [MutationObserver, ResizeObserver, IntersectionObserver]) {
    const proto = type.prototype;
    const { observe, unobserve, disconnect } = proto;

    proto.observe = function (node, options) {
      observe.call(this, node, options);
      let entry = targets.get(this);

      if (!entry) {
        targets.set(this, entry = { nodes: new WeakSet(), count: 0 });
        observers++;
      }

      if (!entry.nodes.has(node)) {
        entry.nodes.add(node);
        entry.count++;
      }
    };
    if (unobserve) proto.unobserve = function (node) {
      unobserve.call(this, node);
      const entry = targets.get(this);

      if (entry?.nodes.delete(node) && !--entry.count) {
        targets.delete(this);
        observers--;
      }
    };

    proto.disconnect = function () {
      disconnect.call(this);
      if (targets.delete(this)) observers--;
    };
  }

  return () => observers;
}

function idle_tasks() {
  const idle = new Set();
  const request = window.requestIdleCallback, cancel = window.cancelIdleCallback;
  if (!request) return idle;

  window.requestIdleCallback = (callback, options) => {
    const id = request.call(window, (deadline) => {
      idle.delete(id);
      callback(deadline);
    }, options);

    idle.add(id);
    return id;
  };

  window.cancelIdleCallback = (id) => {
    idle.delete(id);
    cancel.call(window, id);
  };

  return idle;
}

export function pending_work() {
  const listeners = event_listeners();
  const observers = node_observers();

  const performance = performance_observers();
  const idle = idle_tasks();

  return () => ({ ...listeners(), observers: observers(), performance_observers: performance(), idle_tasks: idle.size });
}
