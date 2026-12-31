import { engine } from "../engine/index.js";

// A frame-rate cap for one consumer of a display clock. The document engine
// holds the deadline. Call `due` in each display tick and draw on true:
//
//   const pacer = create_frame_pacer();
//   function tick(now) {
//     if (pacer.due(now, 60, resizing)) draw(now);
//     requestAnimationFrame(tick);
//   }
//
// `max_fps` is a number, or Infinity to follow the display. A resize pauses
// the consumer, and the first tick after it is due. Returns null without an
// engine, and after 64 live pacers on one document.
export function create_frame_pacer({ document: doc = globalThis.document } = {}) {
  const { api } = engine(doc);
  const id = api ? api.pacer_create() >>> 0 : 0;
  if (!id) return null;

  let disposed = false;

  return {
    due: (now, max_fps = Infinity, resizing = false) =>
      !disposed && Boolean(api.pacer_due(id, now, max_fps, Boolean(resizing))),

    reset() {
      if (!disposed) api.pacer_reset(id);
    },

    dispose() {
      if (disposed) return false;
      disposed = true;

      return Boolean(api.pacer_remove(id));
    },
  };
}

// The shared breath of a document: a slow phase for ambient motion and
// sound. All consumers that pass the same clock get the same phase.
//
//   phase(now)                      0 to 1 and back, once in each period.
//                                   Reduced motion holds 0.5.
//   resonance(distance, near, far)  1 inside `near`, 0 beyond `far`.
export function create_breath({ document: doc = globalThis.document, period_ms = 6000 } = {}) {
  const { api } = engine(doc);
  if (!api) return null;

  const motion = doc?.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)");

  return {
    phase: (now, reduced_motion = motion?.matches) => api.breath_tick(now, period_ms, Boolean(reduced_motion)),
    resonance: (distance, near_radius, far_radius) => api.breath_resonance(distance, near_radius, far_radius),
  };
}
