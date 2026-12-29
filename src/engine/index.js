import { wasm } from "./wasm.generated.js";

const documents = new WeakMap();
let compiled;

// Standalone budgets have independent clocks. Document clients share one instance.
export function engine(doc) {
  const current = documents.get(doc);
  if (current) return current;

  compiled ??= new WebAssembly.Module(Uint8Array.from(atob(wasm), (ch) => ch.charCodeAt(0)));
  const { step } = new WebAssembly.Instance(compiled).exports;
  const listeners = new Map();
  const owner = {
    step: (op, a, b, c, d) => step(op, a, b, c, d) >>> 0,
    get epoch() { return step(2) >>> 0; },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());

      const group = listeners.get(name);
      group.add(fn);
      return () => group.delete(fn);
    },
    emit(name, value) {
      const group = listeners.get(name);
      if (!group?.size) return;

      // A callback can mount a replacement. It must not receive this event.
      for (const fn of [...group]) {
        if (group.has(fn)) fn(value);
      }
    },
  };

  if (doc) {
    documents.set(doc, owner);

    doc.defaultView?.addEventListener?.("pagehide", (event) => owner.emit("hide", event.persisted));
    doc.defaultView?.addEventListener?.("pageshow", () => owner.emit("show"));
  }

  return owner;
}
