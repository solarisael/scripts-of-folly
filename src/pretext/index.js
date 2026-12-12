import {
  layoutNextRichInlineLineRange,
  materializeRichInlineLineRange,
  prepareRichInline,
} from "@chenglou/pretext/rich-inline";
import { is_internal_node } from "../gpu/targets.js";
import { extract_pretext_source } from "./source.js";
import { layout_shaped_pretext_lines } from "./shaped_layout.js";
import { render_pretext_lines } from "./render.js";

const PRETEXT_SELECTOR = '[data-sol-pretext="justify"]';
const HYDRATED_ATTRIBUTE = "data-sol-pretext-hydrated";
const SHAPE_ATTRIBUTE = "data-sol-pretext-shape";
const SHAPE_HYDRATED_ATTRIBUTE = "data-sol-pretext-shape-hydrated";

const generated_attribute = (name) =>
  Boolean(name) &&
  (name.startsWith("data-folly-") ||
    (name.startsWith("data-sol-pretext-") && name !== SHAPE_ATTRIBUTE) ||
    name === "data-text-fx-hydrated" ||
    name === "data-combat-tokens-hydrated");

const GENERATED_LAYOUT_CLASSES = new Set([
  "sol__pretext_justified",
  "sol__pretext_shaped",
  "sol__pretext_transitioning",
  "folly-transition-ink",
  "folly-transition-fade",
]);

const strip_generated_classes = (value) =>
  String(value || "")
    .split(/\s+/u)
    .filter((name) => name && !GENERATED_LAYOUT_CLASSES.has(name))
    .join(" ");

const is_element = (value) => value?.nodeType === 1;
const is_root = (value) => is_element(value) && value.matches(PRETEXT_SELECTOR);

const owner_document = (value) =>
  value?.nodeType === 9 ? value : value?.ownerDocument;

const emit = (root, name) => {
  const view = root.ownerDocument.defaultView;
  if (typeof view?.CustomEvent !== "function") return;

  root.dispatchEvent(
    new view.CustomEvent(name, { bubbles: true, detail: { root } }),
  );
};

const source_cache = new WeakMap();
const last_layout = new WeakMap();

const has_rendered_lines = (root) =>
  root.firstElementChild?.classList.contains("sol__pretext_line");

const rendered_surface = (root) =>
  root.hasAttribute(HYDRATED_ATTRIBUTE) && has_rendered_lines(root);

const generated_surface = (node) =>
  node.matches?.(".sol__pretext_line") || is_internal_node(node);

export const reset_pretext_source = (root, options = {}) => {
  const source = source_cache.get(root);
  if (!source) return;

  const restore = options.restore !== false;
  if (
    restore &&
    rendered_surface(root) &&
    typeof source.author_html === "string"
  ) {
    root.innerHTML = source.author_html;
    root.classList.remove("sol__pretext_justified", "sol__pretext_shaped");
    root.removeAttribute(HYDRATED_ATTRIBUTE);
    root.removeAttribute(SHAPE_HYDRATED_ATTRIBUTE);
  }

  source_cache.delete(root);
  last_layout.delete(root);
};

const read_source = (root) => {
  let source = source_cache.get(root);

  if (!source) {
    if (rendered_surface(root)) return null;

    source = extract_pretext_source(root);
    source_cache.set(root, source);
  }

  return source;
};

const cursor_is_forward = (before, after) =>
  !before ||
  after.itemIndex > before.itemIndex ||
  (after.itemIndex === before.itemIndex &&
    (after.segmentIndex > before.segmentIndex ||
      (after.segmentIndex === before.segmentIndex &&
        after.graphemeIndex > before.graphemeIndex)));

const layout_plain_lines = (prepared, width) => {
  const lines = [];
  let cursor;

  while (true) {
    const range = layoutNextRichInlineLineRange(prepared, width, cursor);
    if (!range || !cursor_is_forward(cursor, range.end)) break;

    lines.push(materializeRichInlineLineRange(prepared, range));
    cursor = range.end;
  }

  return lines;
};

const layout_root = (root, only_if_changed) => {
  if (!is_root(root)) return false;

  const width = root.clientWidth;
  const shape = root.dataset.solPretextShape || null;
  const previous = last_layout.get(root);

  if (!Number.isFinite(width) || width <= 0) return false;
  if (
    only_if_changed &&
    previous?.width === width &&
    previous.shape === shape &&
    rendered_surface(root)
  )
    return true;

  if (previous && !has_rendered_lines(root))
    reset_pretext_source(root, { restore: false });

  emit(root, "folly:pretext-before-layout");

  const source = read_source(root);
  if (!source || !source.items.length) return false;

  const prepared = (source.prepared ??= prepareRichInline(source.items));
  const lines = shape
    ? layout_shaped_pretext_lines({ prepared, width, shape })
    : layout_plain_lines(prepared, width);

  render_pretext_lines({
    root,
    lines,
    metadata: source.metadata,
    width,
    shape,
  });
  last_layout.set(root, { width, shape });

  return lines.length > 0;
};

export const layout_pretext_root = (root) => layout_root(root, false);

const roots_in = (scope) => {
  if (!scope || typeof scope.querySelectorAll !== "function") return [];

  const roots = [];
  if (is_root(scope)) roots.push(scope);

  for (const root of scope.querySelectorAll(PRETEXT_SELECTOR)) roots.push(root);

  return roots;
};

export const hydrate_pretext_justification = (root = document) => {
  const roots = roots_in(root);
  let hydrated = false;

  for (const pretext_root of roots)
    hydrated = layout_pretext_root(pretext_root) || hydrated;

  return hydrated;
};

export const install_pretext = ({ root = document } = {}) => {
  const doc = owner_document(root);
  if (!doc || typeof doc.querySelectorAll !== "function") {
    return { refresh() {}, dispose() {} };
  }

  let disposed = false;
  let refresh_pending = false;
  const observed = new Set();
  let pending = new Map();
  const in_scope = (target) => root.contains(target);

  const resize_observer =
    typeof ResizeObserver === "function"
      ? new ResizeObserver((entries) => {
          if (disposed) return;

          for (const { target } of entries) schedule(target);
        })
      : null;

  const observe_root = (pretext_root) => {
    if (observed.has(pretext_root)) return;

    observed.add(pretext_root);
    resize_observer?.observe(pretext_root);
  };

  const schedule = (pretext_root, stale_source = false) => {
    if (disposed || !is_root(pretext_root) || !in_scope(pretext_root)) return;

    pending.set(pretext_root, stale_source || pending.get(pretext_root));
    if (refresh_pending) return;

    refresh_pending = true;
    queueMicrotask(() => {
      refresh_pending = false;
      if (disposed) return;

      const batch = pending;
      pending = new Map();

      for (const [target, reset_source] of batch) {
        if (!target.isConnected || !observed.has(target) || !in_scope(target))
          continue;

        if (reset_source) reset_pretext_source(target);
        layout_root(target, true);
      }
    });
  };

  const release_root = (target) => {
    resize_observer?.unobserve(target);
    observed.delete(target);
    pending.delete(target);
    reset_pretext_source(target);
  };

  const refresh = (scope = root, moved = false) => {
    if (disposed) return;

    for (const pretext_root of roots_in(scope)) {
      if (!in_scope(pretext_root)) continue;

      const reparented = moved && observed.has(pretext_root);
      observe_root(pretext_root);
      schedule(pretext_root, reparented);
    }
  };

  const handle_children = (record, target) => {
    const pretext_root = target?.closest?.(PRETEXT_SELECTOR);

    if (pretext_root) {
      if (rendered_surface(pretext_root)) {
        // The lines and whitespace are ours. An author replacement consumed
        // by a synchronous layout is also stale by the time it is delivered.
        if (target === pretext_root && record.addedNodes.length > 0) {
          for (const node of record.addedNodes) {
            if (
              node.parentNode === target &&
              node.nodeType !== 3 &&
              !generated_surface(node)
            ) {
              schedule(pretext_root, true);
              break;
            }
          }
        }

        return;
      }

      schedule(pretext_root, true);
    }

    for (const node of record.addedNodes) {
      if (is_element(node) && !generated_surface(node)) refresh(node, true);
    }
  };

  const handle_attribute = (record, target) => {
    const name = record.attributeName;

    if (generated_attribute(name) || is_internal_node(target)) return;
    if (
      name === "class" &&
      strip_generated_classes(record.oldValue) ===
        strip_generated_classes(target.getAttribute("class"))
    )
      return;

    const pretext_root = target?.closest?.(PRETEXT_SELECTOR);

    if (pretext_root) {
      if (target !== pretext_root && rendered_surface(pretext_root)) return;
      if (!in_scope(pretext_root)) return;

      observe_root(pretext_root);
      schedule(pretext_root, name !== SHAPE_ATTRIBUTE);
      return;
    }

    if (observed.has(target) && !is_root(target)) release_root(target);

    // Inherited authored styling may affect every Pretext root below it.
    if (observed.size && target?.firstElementChild) {
      for (const candidate of target.querySelectorAll(PRETEXT_SELECTOR)) {
        if (observed.has(candidate)) schedule(candidate, true);
      }
    }
  };

  const mutation_observer =
    typeof MutationObserver === "function"
      ? new MutationObserver((records) => {
          if (disposed) return;

          for (const record of records) {
            const target = is_element(record.target)
              ? record.target
              : record.target.parentElement;

            if (record.type === "attributes") {
              handle_attribute(record, target);
            } else if (record.type === "childList") {
              for (const node of record.removedNodes) {
                if (
                  !is_element(node) || generated_surface(node) || in_scope(node)
                )
                  continue;

                for (const removed_root of roots_in(node)) {
                  if (observed.has(removed_root)) release_root(removed_root);
                }
              }
              handle_children(record, target);
            } else {
              const pretext_root = target?.closest?.(PRETEXT_SELECTOR);

              if (pretext_root && !rendered_surface(pretext_root))
                schedule(pretext_root, true);
            }
          }
        })
      : null;
  mutation_observer?.observe(root, {
    attributes: true,
    attributeOldValue: true,
    childList: true,
    characterData: true,
    subtree: true,
  });

  const on_swap = (event) => {
    if (disposed) return;

    const target = event?.detail?.target;

    refresh(target && in_scope(target) ? target : event.target ?? root);
  };
  doc.addEventListener("htmx:afterSwap", on_swap);
  doc.addEventListener("htmx:historyRestore", on_swap);

  const fonts = doc.fonts;
  const on_fonts = () => {
    for (const pretext_root of observed) {
      schedule(pretext_root, true);
    }
  };
  fonts?.addEventListener?.("loadingdone", on_fonts);
  fonts?.addEventListener?.("loadingerror", on_fonts);
  if (fonts?.status === "loading") {
    fonts.ready.then(() => {
      if (!disposed) on_fonts();
    });
  }

  refresh(root);

  return {
    refresh(scope = root) {
      refresh(scope);
    },

    dispose() {
      if (disposed) return;

      disposed = true;
      mutation_observer?.disconnect();
      resize_observer?.disconnect();

      doc.removeEventListener("htmx:afterSwap", on_swap);
      doc.removeEventListener("htmx:historyRestore", on_swap);
      fonts?.removeEventListener?.("loadingdone", on_fonts);
      fonts?.removeEventListener?.("loadingerror", on_fonts);

      pending.clear();
      observed.clear();
    },
  };
};

export { extract_pretext_source } from "./source.js";
export { split_text_for_pretext_items } from "./source.js";
export { compute_justified_gap_extra } from "./render.js";
