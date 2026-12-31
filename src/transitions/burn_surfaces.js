import { TRANSITION_MODE } from "../engine/abi.generated.js";
import { create_soft_burn_painter } from "./burn_soft.js";

// The browser gives a popover a box, a background and a scroll area. The
// second row removes them.
const STYLE = Object.freeze({
  position: "fixed", inset: "0", width: "100%", height: "100%", pointerEvents: "none", display: "none",
  background: "transparent", border: "0", padding: "0", margin: "0", overflow: "visible",
});

// The burn canvases of one document. A canvas context cannot change type,
// so the 2D painter and the primary painter each own a canvas. Only one is
// attached and shown. Each canvas is cleared before it is hidden.
//
// No z-index is above an open modal dialog. With `top_layer`, the shown
// canvas is a manual popover, so the dialog burns under the fire.
export function burn_surfaces(doc, z_index, open_burn_painter, top_layer = z_index >= 70) {
  const view = doc.defaultView;
  const lifetime = new AbortController();
  const { signal } = lifetime;

  let soft, primary, visible, opening;
  // The canvas in the top layer, and the last request to put one there.
  let raised, request;
  let warmed = false;

  function surface() {
    const canvas = doc.createElement("canvas");

    canvas.setAttribute("aria-hidden", "true");
    Object.assign(canvas.style, STYLE, { zIndex: String(z_index) });

    return canvas;
  }

  function lower() {
    if (!raised) return;

    const canvas = raised;
    raised = null;

    try { canvas.hidePopover(); }
    catch (error) { console.warn("[folly] burn popover failed to hide", error); }

    // This also takes the canvas out of the top layer after a failed hide.
    canvas.removeAttribute("popover");
  }

  // The last element to enter the top layer is above the others. A dialog
  // can open under the paper, so the canvas enters again for each new beat
  // and for the reveal.
  function raise({ canvas }, beat, mode) {
    if (!top_layer || typeof canvas.showPopover !== "function" || typeof canvas.hidePopover !== "function") return;
    if (request?.canvas === canvas && request.beat === beat && request.mode === mode) return;

    lower();
    request = { canvas, beat, mode };
    raised = canvas;

    try {
      canvas.setAttribute("popover", "manual");
      canvas.showPopover();
    } catch (error) {
      // The canvas stays a fixed element at its z-index.
      raised = null;
      canvas.removeAttribute("popover");
      console.warn("[folly] burn popover failed to show", error);
    }
  }

  function release(target) {
    if (target === primary) primary = null;
    if (target === soft) soft = null;

    target.canvas.remove();

    try { target.painter.dispose(); }
    catch (error) { console.warn("[folly] burn disposal failed", error); }
  }

  function clear(target, retire = false) {
    const { canvas, painter } = target;

    if (target === visible) visible = request = null;

    try { painter.clear(); }
    catch (error) {
      // Any context can retain stale pixels. Never show or reuse this canvas.
      retire = true;
      console.warn("[folly] burn clear failed", error);
    }

    if (raised === canvas) lower();
    canvas.style.display = "none";

    if (retire) release(target);
  }

  function hide() {
    if (visible) clear(visible);
  }

  function fail(error) {
    console.warn("[folly] burn painter failed", error);

    if (primary) clear(primary, true);
  }

  async function load(canvas) {
    if (open_burn_painter) return open_burn_painter(canvas, { signal });

    // The shader of the default painter is not part of the first load.
    const module = await import("./burn_painter.js");

    return module.open_burn_painter(canvas, { document: doc, signal });
  }

  async function open() {
    try {
      const canvas = surface();
      const painter = await load(canvas);

      if (signal.aborted) release({ canvas, painter });
      else primary = { canvas, painter, name: open_burn_painter ? "host" : "gpu" };
    } catch (error) {
      if (!signal.aborted) fail(error);
    }
  }

  // The two painters draw different edges. A burn that shows the 2D canvas
  // changes to the primary canvas only while its frame is paper everywhere.
  function can_change(frame) {
    if (visible !== soft || !visible) return true;

    return frame.mode === TRANSITION_MODE.COVER ? frame.progress >= 1 : frame.progress <= 0;
  }

  function draw_primary(frame) {
    if (!primary || !can_change(frame)) return;

    try {
      primary.painter.draw(frame);
      warmed = true;

      return primary;
    } catch (error) {
      fail(error);
    }
  }

  function draw_soft(frame) {
    if (!soft) {
      const canvas = surface();

      soft = { canvas, painter: create_soft_burn_painter(canvas, view), name: "soft" };
    }

    try { soft.painter.draw(frame); }
    catch (error) {
      clear(soft, true);

      throw error;
    }

    return soft;
  }

  function show(target) {
    hide();

    if (target === primary) soft?.canvas.remove();
    if (!target.canvas.isConnected) (doc.body ?? doc.documentElement).append(target.canvas);

    target.canvas.style.display = "block";
    visible = target;
  }

  // `beat.released` can change during a draw: a painter can report device
  // loss synchronously, and the engine then releases the beat.
  function draw(frame, beat) {
    if (signal.aborted) return;

    opening ??= open();

    if (beat.released || signal.aborted) return;

    const target = draw_primary(frame) ?? (beat.released || signal.aborted ? null : draw_soft(frame));
    if (!target) return;

    if (beat.released) {
      if (visible !== target) clear(target);

      return;
    }

    if (visible !== target) show(target);
    raise(target, beat, frame.mode);
  }

  async function warm(make_frame) {
    if (signal.aborted) return;

    await (opening ??= open());
    if (warmed || visible || !primary) return;

    try {
      primary.painter.draw(make_frame());
      if (signal.aborted) return;

      clear(primary);
      warmed = true;
    } catch (error) {
      fail(error);
    }
  }

  function dispose() {
    hide();
    lifetime.abort();

    if (primary) release(primary);
    if (soft) release(soft);
  }

  return { draw, warm, hide, dispose, get name() { return visible?.name; } };
}
