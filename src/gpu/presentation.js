// The presenter of an effect: a small 2D canvas inside the target. It shows
// the last picture that the shared GPU surface drew for this effect.
import { is_internal_node } from "./targets.js";
import { presenters, surfaces } from "./snapshot.js";

// Device pixels for each CSS pixel of a capture and of its presenter.
export function effect_dpr(view) {
  return Math.min(1.5, Math.max(1, view.devicePixelRatio || 1));
}

// Adds a presenter to `target`. Null when the target cannot hold one.
export function create_presentation(target, width, height) {
  const document_value = target.ownerDocument;
  const view = document_value.defaultView ?? globalThis;
  const canvas = document_value.createElement("canvas");
  const needs_position_marker = !target.hasAttribute("data-folly-positioned");
  const needs_position = view.getComputedStyle(target).position === "static";

  if (needs_position) {
    for (const descendant of target.querySelectorAll("*")) {
      if (
        !is_internal_node(descendant) &&
        view.getComputedStyle(descendant).position === "absolute"
      )
        return null;
    }
  }

  const context = canvas.getContext("2d");

  if (!context) return null;
  if (needs_position) target.setAttribute("data-folly-positioned", "");

  canvas.className = "folly-gpu-presenter";
  canvas.style.visibility = "hidden";
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  canvas.style.left = "50%";
  canvas.style.top = "50%";
  canvas.style.transform = "translate(-50%, -50%)";

  surfaces.add(canvas);
  presenters.set(target, canvas);
  target.append(canvas);

  return {
    canvas,
    context,
    width,
    height,
    owns_position: needs_position && needs_position_marker,
  };
}

export function dispose_presentation(item) {
  const presentation = item.presentation;
  if (!presentation) return;

  const { target } = item;

  surfaces.delete(presentation.canvas);
  presentation.canvas.remove();

  if (presenters.get(target) === presentation.canvas) presenters.delete(target);
  if (presentation.owns_position)
    target.removeAttribute("data-folly-positioned");

  item.presentation = null;
}

// False when the item has no presenter, or the page removed the presenter
// from its target.
export function presentation_is_attached(item) {
  return item.presentation?.canvas.parentNode === item.target;
}

export function hide_presentation(item) {
  const style = item?.presentation?.canvas.style;

  if (style && style.visibility !== "hidden") style.visibility = "hidden";
}

// Copies the tile of `item` from the GPU surface to its presenter. The tile
// is in device pixels of the surface. The copy keeps the full size, so a
// lower render scale is drawn larger. The size follows the capture, not the
// live devicePixelRatio: a zoom reallocates the presenter once, at the
// capture after the settle, and the browser scales it until then.
export function present_tile(item, source_canvas, tile) {
  const { presentation, width, height, dpr } = item;
  const { canvas, context } = presentation;

  if (
    presentation.width !== width ||
    presentation.height !== height ||
    presentation.dpr !== dpr
  ) {
    const full_width = Math.max(1, Math.ceil(width * dpr));
    const full_height = Math.max(1, Math.ceil(height * dpr));

    if (canvas.width !== full_width) canvas.width = full_width;
    if (canvas.height !== full_height) canvas.height = full_height;

    // A resize resets the context. The whole tile replaces the previous
    // picture, including transparent pixels, without a separate clear.
    context.globalCompositeOperation = "copy";

    if (presentation.width !== width) canvas.style.width = `${width}px`;
    if (presentation.height !== height) canvas.style.height = `${height}px`;

    presentation.width = width;
    presentation.height = height;
    presentation.dpr = dpr;
  }

  context.drawImage(
    source_canvas,
    tile.x,
    tile.y,
    tile.width,
    tile.height,
    0,
    0,
    canvas.width,
    canvas.height,
  );
}
