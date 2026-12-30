import { TRANSITION_MODE } from "../engine/abi.generated.js";
import { create_soft_burn_painter } from "./burn_soft.js";

const STYLE = Object.freeze({
  position: "fixed", inset: "0", width: "100%", height: "100%", pointerEvents: "none", display: "none",
});

// The burn canvases of one document. A canvas context cannot change type,
// so the 2D painter and the primary painter each own a canvas. Only one is
// attached and shown. Each canvas is cleared before it is hidden.
export function burn_surfaces(doc, z_index, open_painter) {
  const view = doc.defaultView;
  let soft, primary, visible, opening;
  let disposed = false, warmed = false;

  function surface() {
    const canvas = doc.createElement("canvas");

    canvas.setAttribute("aria-hidden", "true");
    Object.assign(canvas.style, STYLE, { zIndex: String(z_index) });

    return canvas;
  }

  function clear(target) {
    try { target.painter.clear(); }
    catch (error) {
      // Do not reuse pixels from a failed device or host.
      target.canvas.width = 0;
      console.warn("[folly] burn clear failed", error);
    }
  }

  function hide() {
    if (!visible) return;

    clear(visible);
    visible.canvas.style.display = "none";
    visible = null;
  }

  function release(target) {
    target.canvas.remove();

    try { target.painter.dispose(); }
    catch (error) { console.warn("[folly] burn disposal failed", error); }
  }

  function fail(error) {
    console.warn("[folly] burn painter failed", error);
    if (!primary) return;

    if (visible === primary) hide();
    else clear(primary);

    release(primary);
    primary = null;
  }

  async function load(canvas) {
    if (open_painter) return open_painter(canvas);

    // The shader of the default painter is not part of the first load.
    const { open_burn_painter } = await import("./burn_painter.js");

    return open_burn_painter(canvas, { document: doc });
  }

  async function open() {
    try {
      const canvas = surface();
      const painter = await load(canvas);

      if (disposed) release({ canvas, painter });
      else primary = { canvas, painter, name: open_painter ? "host" : "gpu" };
    } catch (error) {
      if (!disposed) fail(error);
    }
  }

  // The two painters draw different edges. A burn that shows the 2D canvas
  // changes to the primary canvas only while its frame is paper everywhere.
  function can_change(frame) {
    if (visible !== soft || !visible) return true;

    return frame.mode === TRANSITION_MODE.REVEAL ? frame.progress <= 0 : frame.progress >= 1;
  }

  function draw_primary(frame) {
    if (!primary || !can_change(frame)) return null;

    const target = primary;

    try {
      target.painter.draw(frame);
      warmed = true;

      return target;
    } catch (error) {
      fail(error);

      return null;
    }
  }

  function draw_soft(frame) {
    if (!soft) {
      const canvas = surface();

      soft = { canvas, painter: create_soft_burn_painter(canvas, view), name: "soft" };
    }

    try { soft.painter.draw(frame); }
    catch (error) {
      if (visible !== soft) clear(soft);

      throw error;
    }

    return soft;
  }

  function show(target) {
    hide();
    const spare = target === soft ? primary : soft;

    spare?.canvas.remove();
    if (!target.canvas.isConnected) doc.body.append(target.canvas);

    target.canvas.style.display = "block";
    visible = target;
  }

  // `beat.released` can change during a draw: a painter can report device
  // loss synchronously, and the engine then releases the beat.
  function draw(frame, beat) {
    opening ??= open();
    if (beat.released) return;

    const target = draw_primary(frame) ?? (beat.released ? null : draw_soft(frame));
    if (!target || visible === target) return;

    if (beat.released) clear(target);
    else show(target);
  }

  async function warm(make_frame) {
    await (opening ??= open());
    if (disposed || warmed || visible || !primary) return;

    try {
      primary.painter.draw(make_frame());
      clear(primary);

      warmed = true;
    } catch (error) {
      fail(error);
    }
  }

  function dispose() {
    disposed = true;

    if (primary) release(primary);
    if (soft) release(soft);

    primary = soft = null;
  }

  return { draw, warm, hide, dispose, get name() { return visible?.name; } };
}
