import { PANEL_READY_ATTRIBUTE, TEXT_READY_ATTRIBUTE } from "./markers.js";

// History copies attributes and canvases, but not their owners or pixels.
export const windows = new WeakSet();
export const surfaces = new WeakSet();
export const presenters = new WeakMap();

function restore(node) {
  const canvas = presenters.get(node);

  if (canvas?.parentElement !== node) {
    node.removeAttribute(TEXT_READY_ATTRIBUTE);
    node.removeAttribute(PANEL_READY_ATTRIBUTE);
    node.removeAttribute("data-folly-positioned");
  }
  if (!windows.has(node)) {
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
