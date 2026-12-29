const MEDIA = [
  "(prefers-color-scheme: dark)",
  "(prefers-reduced-motion: reduce)",
  "(forced-colors: active)",
];
const watches = new WeakMap();

function create_watch(doc) {
  const listeners = new Set();
  const notify = () => {
    for (const listener of listeners) listener();
  };

  const view = doc.defaultView ?? globalThis;
  const media = MEDIA.map((query) => view.matchMedia?.(query)).filter(Boolean);
  const observer = view.MutationObserver && doc.documentElement
    ? new view.MutationObserver(notify)
    : null;

  observer?.observe(doc.documentElement, { attributes: true });

  for (const query of media) query.addEventListener?.("change", notify);

  return {
    listeners,
    stop() {
      observer?.disconnect();
      for (const query of media) query.removeEventListener?.("change", notify);
    },
  };
}

// Tells every listener when the page can look different: a setting on the root
// element, or a preference of the reader. One set of observers per document.
export function watch_display(doc, listener) {
  let watch = watches.get(doc);

  if (!watch) watches.set(doc, (watch = create_watch(doc)));

  watch.listeners.add(listener);

  return () => {
    if (!watch.listeners.delete(listener) || watch.listeners.size) return;

    watch.stop();
    watches.delete(doc);
  };
}
