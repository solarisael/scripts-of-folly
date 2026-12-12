import { owner_intersects_viewport } from "./visibility.js";

export const minimum_frame_interval = (maximum_frame_rate) =>
  Number.isFinite(maximum_frame_rate) && maximum_frame_rate > 0
    ? 1000 / maximum_frame_rate
    : 0;

export const create_frame_state = (owner, motion_reduced) => ({
  disposed: false,
  document_visible:
    !globalThis.document || document.visibilityState !== "hidden",
  elapsed_ms: 0,
  first_frame_rendered: false,
  frame: null,
  intersection_observer: null,
  last_frame_time: null,
  motion_reduced,
  needs_render: true,
  owner_visible: owner_intersects_viewport(owner),
  rendering: false,
  resize_observer: null,
  size: { width: 0, height: 0, dpr: 0 },
});

export const advance_frame_clock = (state, frame_time) => {
  if (state.motion_reduced) {
    state.elapsed_ms = 0;
  } else if (state.last_frame_time !== null) {
    state.elapsed_ms += Math.max(0, frame_time - state.last_frame_time);
  }
  state.last_frame_time = state.motion_reduced ? null : frame_time;
};

