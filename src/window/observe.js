import { watch_display } from "../gpu/display_watch.js";
import { is_internal_node } from "../gpu/targets.js";
import { scene_for } from "../scene/index.js";

const attachments = new WeakMap();
const is_look = (name) =>
  ["class", "style", "hidden"].includes(name) ||
  name.startsWith("data-text-fx") || name.startsWith("data-block-fx");

function changes_words(record) {
  if (record.type === "attributes") {
    return is_look(record.attributeName) &&
      record.oldValue !== record.target.getAttribute(record.attributeName) &&
      !is_internal_node(record.target);
  }

  if (record.type === "childList") {
    return !is_internal_node(record.target) &&
      ![...record.addedNodes, ...record.removedNodes].every(is_internal_node);
  }

  return true;
}

// Removing an ancestor need not resize or intersect the host. Share one
// child-list watch, and ignore moves that stay in the same document.
function watch_attachment(doc, view, connected, changed) {
  let watch = attachments.get(doc);

  if (!watch) {
    const listeners = new Set();

    const observer = new view.MutationObserver(() => {
      for (const notify of listeners) notify();
    });

    observer.observe(doc, { subtree: true, childList: true });
    watch = { observer, listeners };
    attachments.set(doc, watch);
  }

  let attached = connected();

  const notify = () => {
    const next = connected();

    if (attached === next) return;

    attached = next;
    changed();
  };

  watch.listeners.add(notify);

  return () => {
    watch.listeners.delete(notify);
    if (watch.listeners.size) return;

    watch.observer.disconnect();
    attachments.delete(doc);
  };
}

export function observe_window(host, ignore, { changed, resize, near, connected, display, progressive }) {
  const doc = host.ownerDocument;
  const view = doc.defaultView ?? globalThis;
  const scene = scene_for(doc);

  const words = new view.MutationObserver((records) => {
    if (records.some((r) => changes_words(r) && !scene.ignores_mutation(r) && !ignore(r))) changed();
  });

  const size = new view.ResizeObserver(resize);
  // A progressive window must not finish its bloom just below the fold.
  const screen = new view.IntersectionObserver((entries) => {
    near(entries.at(-1).isIntersecting);
  }, { rootMargin: progressive ? "0px" : "240px" });

  words.observe(host, {
    attributes: true, attributeOldValue: true, characterData: true, childList: true, subtree: true,
  });

  size.observe(host);
  screen.observe(host);

  view.addEventListener?.("resize", resize);
  doc.fonts?.addEventListener?.("loadingdone", changed);

  const leave = watch_display(doc, display);
  const detach = watch_attachment(doc, view, connected, display);

  return () => {
    words.disconnect();
    size.disconnect();
    screen.disconnect();

    view.removeEventListener?.("resize", resize);
    doc.fonts?.removeEventListener?.("loadingdone", changed);

    detach();
    leave();
  };
}
