import { wasm } from "./wasm.generated.js";

const documents = new WeakMap();
const views = new WeakMap();
let compiled;

// Retain a slice, not a detached typed array, across alloc or memory.grow(0).
export function bind_memory(memory, Type, byteOffset = 0, length) {
  let array;

  return () => {
    const buffer = memory.buffer;

    if (array?.buffer !== buffer) array = new Type(buffer, byteOffset, length);
    return array;
  };
}

function instantiate() {
  if (!globalThis.WebAssembly) return { api: null, failure: new Error("WebAssembly unavailable") };

  try {
    compiled ??= new WebAssembly.Module(Uint8Array.from(atob(wasm), (ch) => ch.charCodeAt(0)));
    return { api: new WebAssembly.Instance(compiled).exports };
  } catch (failure) {
    // CSP may allow scripts but forbid compilation. Never hide native ink.
    if (!(failure instanceof WebAssembly.CompileError ||
      failure instanceof WebAssembly.LinkError || failure instanceof RangeError)) throw failure;
    return { api: null, failure };
  }
}

function create_registry(view) {
  const owners = new Set();
  const retired = new FinalizationRegistry(remove);

  function remove(ref) {
    if (!owners.delete(ref) || owners.size !== 0) return;

    view.removeEventListener?.("pagehide", dispatch);
    view.removeEventListener?.("pageshow", dispatch);
    views.delete(view);
  }

  function unregister(ref) {
    retired.unregister(ref);
    remove(ref);
  }

  const dispatch = (event) => {
    for (const ref of [...owners]) {
      const owner = ref.deref();

      if (owner) owner.page(event);
      else unregister(ref);
    }
  };

  view.addEventListener?.("pagehide", dispatch);
  view.addEventListener?.("pageshow", dispatch);

  return (owner, ref) => {
    owners.add(ref);
    retired.register(owner, ref, ref);

    return unregister.bind(null, ref);
  };
}

function observe(doc, owner) {
  const view = doc.defaultView ?? globalThis;
  if (!views.has(view)) views.set(view, create_registry(view));

  const ref = new WeakRef(owner);
  const unregister = views.get(view)(owner, ref);
  const visibility = visibility_changed.bind(null, doc, ref);

  owner.api.visibility_changed(doc.visibilityState === "hidden");
  doc.addEventListener?.("visibilitychange", visibility);

  owner.on("stop", () => {
    doc.removeEventListener?.("visibilitychange", visibility);
    unregister();
  });
}

function visibility_changed(doc, ref) {
  const owner = ref.deref();
  if (!owner) return;

  const hidden = doc.visibilityState === "hidden";
  owner.api.visibility_changed(hidden);
  owner.emit("visibility", hidden);
}

// Dispatch only after the whole document has committed its transition. A
// replacement mounted by a listener cannot receive the event of its predecessor.
function notify(group, first, second) {
  if (!group?.size) return;

  for (const fn of [...group]) {
    if (!group.has(fn)) continue;

    try { fn(first, second); }
    catch (error) {
      if (globalThis.reportError) globalThis.reportError(error);
      else console.error(error);
    }
  }
}

const transitions = new Set(["swap", "swapped", "hide", "show", "visibility", "lost", "stop"]);

function create_engine() {
  const { api, failure } = instantiate();
  const listeners = new Map();
  const slices = new Map();

  function slice(Type, ptr, len) {
    if (!api) return null;

    const buffer = api.memory.buffer;
    const cached = slices.get(Type);
    if (cached?.buffer === buffer && cached.byteOffset === ptr && cached.length === len) return cached;

    const array = new Type(buffer, ptr, len);
    slices.set(Type, array);

    return array;
  }

  function on(name, fn) {
    if (!listeners.has(name)) listeners.set(name, new Set());

    const group = listeners.get(name);
    group.add(fn);
    return () => group.delete(fn);
  }

  function emit(name, value) {
    if (transitions.has(name)) notify(listeners.get("transition"), name, value);
    notify(listeners.get(name), value);
    if (name === "stop") listeners.clear();
  }

  return {
    api, failure, on, emit,
    memory: api?.memory,
    view: (Type, offset, length) => api ? bind_memory(api.memory, Type, offset, length) : null,
    slice,
    get epoch() { return api?.route_epoch() >>> 0; },
    get stopped() { return !api || Boolean(api.engine_stopped()); },
    lost(error) {
      if (!api) return 0;

      const token = api.on_device_lost() >>> 0;
      if (token) emit("lost", error);

      return token;
    },
    page(event) {
      if (!api) return;
      if (event.type === "pagehide") {
        api.page_hide(event.persisted);
        emit("hide", event.persisted);
      } else {
        api.page_show();
        emit("show");
      }
    },
  };
}

// Standalone budgets have independent clocks. Document clients share one instance.
export function engine(doc) {
  if (!doc) return create_engine();
  const current = documents.get(doc);
  if (current) return current;

  const owner = create_engine();
  documents.set(doc, owner);
  if (owner.api) observe(doc, owner);

  return owner;
}

export function memory(doc = globalThis.document) {
  return engine(doc).memory;
}
