import { attach_gestures } from "./gesture.js";

function hover_state(view, atlas, { hover_ms = 50, padding = 0, on_hover }) {
  let timer = null, owned = 0, candidate, previous, x, y;

  function cancel() {
    if (timer !== null) view.clearTimeout(timer);
    timer = null;
  }

  function apply(id) {
    owned = id;
    atlas.highlight(id, atlas.selected);
    on_hover?.(id);
  }

  function clear(silent = false) {
    cancel();
    const id = owned;
    owned = 0;

    if (!id || atlas.disposed || id !== atlas.hovered) return;

    atlas.highlight(0, atlas.selected);
    if (!silent) on_hover?.(0);
  }

  function dwell() {
    timer = null;
    // The scene or an external highlight may have changed under a still cursor.
    if (atlas.hovered === previous && atlas.hit(x, y, padding) === candidate) apply(candidate);
  }

  function move(left, top) {
    x = left;
    y = top;

    const id = atlas.hit(x, y, padding);
    const current = atlas.hovered;

    if (timer !== null && candidate === id && previous === current) return;

    cancel();
    if (id === current) return;
    if (!hover_ms) return apply(id);

    candidate = id;
    previous = current;
    timer = view.setTimeout(dwell, hover_ms);
  }

  function reconcile(id) {
    // A click can beat the dwell timer. Never overwrite an external hover.
    if (owned && owned === atlas.hovered && id !== owned) apply(id);
  }

  return { move, cancel, clear, reconcile };
}

function wheel_factor(event, mode, height) {
  const unit = mode === 1 ? 16 : 1;
  const pixels = event.deltaY * (mode === 2 ? height : unit);
  const delta = pixels * (event.ctrlKey ? 0.01 : 0.002);

  return Math.exp(-Math.max(-0.5, Math.min(0.5, delta)));
}

const motion_keys = new Map([
  ["w", atlas => atlas.pan(0, 40)], ["s", atlas => atlas.pan(0, -40)],
  ["a", atlas => atlas.pan(40, 0)], ["d", atlas => atlas.pan(-40, 0)],
  ["arrowleft", atlas => atlas.orbit(-0.1, 0)], ["arrowright", atlas => atlas.orbit(0.1, 0)],
  ["arrowup", atlas => atlas.orbit(0, -0.1)], ["arrowdown", atlas => atlas.orbit(0, 0.1)],
  ["=", atlas => atlas.zoom(1.2)], ["+", atlas => atlas.zoom(1.2)], ["-", atlas => atlas.zoom(1 / 1.2)],
]);

function owns_key(canvas, event) {
  if (event.defaultPrevented || event.target !== canvas || canvas.isContentEditable || event.isComposing) return false;
  return !event.ctrlKey && !event.metaKey && !event.altKey;
}

export function attach_atlas_controls(canvas, atlas, options = {}) {
  const { on_select, on_reset, reduced_motion, bounds, padding = 0 } = options;
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, atlas.signal, options.signal].filter(Boolean));

  signal.throwIfAborted();

  const view = canvas.ownerDocument.defaultView ?? globalThis;
  const motion = reduced_motion == null && view.matchMedia?.("(prefers-reduced-motion: reduce)");
  const reduced = () => reduced_motion ?? motion?.matches ?? false;

  const hover = hover_state(view, atlas, options);
  const touch_action = canvas.style.touchAction;
  const add_focus = !canvas.hasAttribute("tabindex");

  function select(id, event) {
    atlas.highlight(atlas.hovered, id);
    on_select?.(id, event);
  }

  function click(event) {
    if ((event.button ?? 0) !== 0) return;

    const rect = canvas.getBoundingClientRect();
    const id = atlas.hit(event.clientX - rect.left, event.clientY - rect.top, padding);

    hover.reconcile(id);
    if (!signal.aborted) select(id, event);
  }

  function wheel(event) {
    // Some browsers expose different delta units if deltaY is read first.
    const mode = event.deltaMode;
    if (event.defaultPrevented || !event.deltaY) return;

    event.preventDefault();
    if (pointer_active()) return;

    const rect = canvas.getBoundingClientRect();
    const factor = wheel_factor(event, mode, rect.height);

    atlas.zoom_at(event.clientX - rect.left, event.clientY - rect.top, factor, reduced());
    if (bounds) settle();
  }

  function settle() {
    if (bounds) atlas.constrain(bounds);
    if (reduced()) atlas.snap();
  }

  function keydown(event) {
    if (!owns_key(canvas, event)) return;

    const key = event.key.toLowerCase();
    const move = motion_keys.get(key);

    if (!move && key !== "escape" && key !== "0" && key !== "r") return;

    event.preventDefault();
    if (key === "escape") return select(0, event);

    if (move) move(atlas);
    else if (on_reset) on_reset(event);
    else atlas.fly_to();

    if (!signal.aborted) settle();
  }

  canvas.style.touchAction = "none";
  if (add_focus) canvas.tabIndex = 0;

  const pointer_active = attach_gestures(canvas, atlas, options, { signal, view, hover, click, reduced, settle });
  canvas.addEventListener("wheel", wheel, { passive: false, signal });
  canvas.addEventListener("keydown", keydown, { signal });

  if (motion) motion.addEventListener("change", () => {
    if (motion.matches) atlas.snap();
  }, { signal });

  signal.addEventListener("abort", () => {
    if (canvas.style.touchAction === "none") canvas.style.touchAction = touch_action;
    if (add_focus && canvas.tabIndex === 0) canvas.removeAttribute("tabindex");
  }, { once: true });

  return { dispose: () => controller.abort() };
}
