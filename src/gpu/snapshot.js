import { PANEL_READY_ATTRIBUTE, TEXT_READY_ATTRIBUTE } from "./markers.js";

// History copies attributes and canvases, but not their owners or pixels.
export const windows = new WeakSet();
export const surfaces = new WeakSet();
export const presenters = new WeakMap();

// A zone may retain the last output, but not its renderer. Weak identity
// keeps a history clone (an empty canvas with the same attributes) native.
export const parking = new WeakSet();
export const painted = new WeakSet();
export const held_outputs = new WeakMap();
export const held_text = new WeakMap();
export const held_windows = new WeakMap();

// Claim the old output before an import, device open or pipeline build can
// yield. A failed second opener must not release the first one's picture.
export function claim_output(canvas) {
  const held = held_outputs.get(canvas);
  if (!held || held.claimed) return;

  held.claimed = true;
  return held;
}

// A render report and the browser-facing copy need not arrive in that order.
export const awaiting_paint = new WeakMap();

export function presented(canvas) {
  if (painted.has(canvas)) return;

  painted.add(canvas);
  held_outputs.get(canvas)?.release(true);

  const reveal = awaiting_paint.get(canvas);
  if (!reveal) return;

  awaiting_paint.delete(canvas);
  reveal();
}

// Release undiscovered or failed targets without another DOM scan. A text
// runtime can own a subtree rather than the whole document.
const frozen_text = new WeakMap();

export function hold_text(target, owner) {
  const doc = target.ownerDocument;
  let targets = frozen_text.get(doc);

  if (!targets) {
    targets = new Set();
    frozen_text.set(doc, targets);
  }

  targets.add(target);
  held_text.set(target, owner);
}

export function drop_text(target) {
  frozen_text.get(target.ownerDocument)?.delete(target);
  held_text.delete(target);
}

export function release_frozen(root, keep) {
  const targets = frozen_text.get(root.ownerDocument ?? root);
  if (!targets) return;

  for (const target of targets) {
    if (keep?.has(target)) continue;

    if (root.nodeType === 9 || root.contains(target)) held_text.get(target).release();
  }
}

function restore(node) {
  const canvas = presenters.get(node);

  if (canvas?.parentElement !== node && !held_text.has(node)) {
    node.removeAttribute(TEXT_READY_ATTRIBUTE);
    node.removeAttribute(PANEL_READY_ATTRIBUTE);
    node.removeAttribute("data-folly-positioned");
  }
  if (!windows.has(node) && !held_windows.has(node)) {
    node.removeAttribute("data-folly-window-state");
    node.removeAttribute("data-folly-window");
    node.style?.removeProperty?.("--folly_window_inset_x");
    node.style?.removeProperty?.("--folly_window_inset_y");
  }

  if (!surfaces.has(node) && node.matches?.(".folly-gpu-presenter, .folly-window-canvas, .folly-gpu-canvas"))
    node.remove();
}

export function restore_snapshot(root) {
  if (root.nodeType === 1) restore(root);

  const nodes = (root.querySelectorAll ? root : root.documentElement)?.querySelectorAll?.(
    `[${TEXT_READY_ATTRIBUTE}], [${PANEL_READY_ATTRIBUTE}], [data-folly-positioned], ` +
    "[data-folly-window], [data-folly-window-state], .folly-gpu-presenter, .folly-window-canvas, .folly-gpu-canvas",
  );

  for (const node of nodes ?? []) restore(node);
}
