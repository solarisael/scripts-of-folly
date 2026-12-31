import { create_renderer } from "./renderer.js";
import { gpu_lifecycle } from "../gpu/admission.js";
import {
  owner_intersects_viewport,
  observe_effect_visibility,
  observe_effect_size,
  disconnect_effect_observers,
} from "./visibility.js";
import { create_vision_state } from "./wasm.js";

const reduced_motion_query = "(prefers-reduced-motion: reduce)";

const canvas_pixel_ratio = (dpr_cap) =>
  Math.min(Math.max(globalThis.window?.devicePixelRatio || 1, 1), dpr_cap);

const current_size = (canvas, dpr) => {
  const rect = canvas.getBoundingClientRect?.() ?? {
    width: canvas.clientWidth || 1,
    height: canvas.clientHeight || 1,
  };

  return {
    width: Math.max(1, Math.round(rect.width || 1)),
    height: Math.max(1, Math.round(rect.height || 1)),
    dpr,
  };
};

const read_frame_rate = (maximum_frame_rate) => {
  if (maximum_frame_rate === "display") return 0;

  const value = Number(maximum_frame_rate);

  return Number.isFinite(value) && value > 0 ? value : 60;
};

export const create_gpu_effect_runtime = async ({
  owner,
  canvas,
  image,
  image_width,
  image_height,
  inverted_bowl = false,
  backend = "auto",
  signal,
  on_first_frame = () => {},
  on_renderer_reset = () => {},
  on_error = () => {},
  maximum_frame_rate = 60,
  dpr_cap = 2,
}) => {
  const frames = gpu_lifecycle(canvas.ownerDocument);
  signal = frames.signalFor({ persistent: true, signal });
  if (signal.aborted) return null;

  let renderer = null;
  let handle = null;
  let current_image = image;
  let current_image_width = image_width;
  let current_image_height = image_height;
  let size_dirty = false;
  let previous_limit;

  const motion = globalThis.window?.matchMedia?.(reduced_motion_query);
  const initial_doc_visible =
    !globalThis.document || document.visibilityState !== "hidden";
  const initial_owner_visible = owner_intersects_viewport(owner);
  const controller = create_vision_state({
    max_fps: 60,
    motion_reduced: motion?.matches === true,
    owner_visible: initial_owner_visible,
    doc_visible: initial_doc_visible,
  });
  const state = {
    disposed: false,
    document_visible: initial_doc_visible,
    first_frame_rendered: false,
    frame: null,
    intersection_observer: null,
    motion_reduced: motion?.matches === true,
    owner_visible: initial_owner_visible,
    rendering: false,
    resize_observer: null,
    size: { width: 0, height: 0, dpr: 0 },
  };
  const listener_cleanups = [];
  const alive = () =>
    !state.disposed && !signal?.aborted && owner?.isConnected !== false;
  const active = () => alive() && state.document_visible && state.owner_visible;

  const dispose_renderer = () => {
    handle?.dispose?.();
    handle = null;
    renderer?.dispose?.();
    renderer = null;
  };

  const dispose = () => {
    if (state.disposed) return;

    state.disposed = true;
    cancel_frame();
    disconnect_effect_observers(state, listener_cleanups);
    dispose_renderer();
  };

  const request_frame = () => {
    if (
      !active() ||
      !renderer ||
      state.frame !== null ||
      state.rendering ||
      typeof (canvas.ownerDocument?.defaultView ?? globalThis).requestAnimationFrame !== "function"
    )
      return;
    if (!controller.should_schedule()) return;

    state.frame = frames.requestFrame(draw_frame);
  };

  const update_activity = () => {
    if (!alive()) {
      dispose();

      return;
    }

    controller.set_visibility(state.owner_visible, state.document_visible);
    if (!active()) {
      cancel_frame();

      return;
    }

    request_frame();
  };

  const invalidate = () => {
    if (!alive()) {
      dispose();

      return;
    }

    controller.invalidate();
    request_frame();
  };

  const handle_resize = () => {
    size_dirty = true;
    invalidate();
  };

  function cancel_frame() {
    if (state.frame === null) return;

    frames.cancelFrame(state.frame);
    state.frame = null;
  }

  const initialize_renderer = async () => {
    const next_renderer = await create_renderer(canvas, {
      backend,
      signal,
      is_alive: alive,
      on_lost: (reason) => void handle_renderer_loss(reason),
    });

    if (!next_renderer || !alive()) {
      next_renderer?.dispose?.();

      return null;
    }

    try {
      const next_size = current_size(
        next_renderer.canvas,
        canvas_pixel_ratio(dpr_cap),
      );

      next_renderer.resize(next_size.width, next_size.height, next_size.dpr);
      const next_handle = await next_renderer.prepare({
        image: current_image,
        image_width: current_image_width,
        image_height: current_image_height,
        width: next_size.width,
        height: next_size.height,
        inverted_bowl,
      });

      if (!next_handle || !alive()) {
        next_handle?.dispose?.();
        next_renderer.dispose?.();

        return null;
      }

      return { renderer: next_renderer, handle: next_handle, size: next_size };
    } catch (error_value) {
      next_renderer.dispose?.();

      if (error_value?.name === "AbortError" || !alive()) return null;

      throw error_value;
    }
  };

  function handle_renderer_loss(reason) {
    if (!alive()) return;

    dispose();
    on_renderer_reset(reason);
    on_error(reason);
  }

  async function draw_frame(frame_time) {
    state.frame = null;

    if (!active() || !renderer) {
      controller.pause();

      return;
    }

    if (!Number.isFinite(frame_time) || frame_time < 0) return;

    if (!state.motion_reduced) {
      const limit = typeof maximum_frame_rate === "function"
        ? maximum_frame_rate()
        : maximum_frame_rate;

      if (limit !== previous_limit) {
        previous_limit = limit;
        controller.set_rate(read_frame_rate(limit));
      }
    }

    if (!controller.step_frame(frame_time)) {
      request_frame();

      return;
    }

    state.rendering = true;

    try {
      const dpr = canvas_pixel_ratio(dpr_cap);

      if (size_dirty || dpr !== state.size.dpr) {
        const size = size_dirty
          ? current_size(canvas, dpr)
          : { ...state.size, dpr };
        size_dirty = false;

        if (
          size.width !== state.size.width ||
          size.height !== state.size.height ||
          size.dpr !== state.size.dpr
        ) {
          state.size = size;
          renderer.resize(size.width, size.height, size.dpr);
          handle.resize(size.width, size.height);
        }
      }

      const drawing_renderer = renderer;
      await drawing_renderer.render(
        handle,
        state.motion_reduced ? 0 : controller.elapsed_ms() / 1000,
      );

      if (!alive()) {
        dispose();

        return;
      }

      if (renderer === drawing_renderer && !state.first_frame_rendered) {
        state.first_frame_rendered = true;
        on_first_frame(drawing_renderer.backend);
      }
    } catch (error_value) {
      handle_renderer_loss(error_value);
    } finally {
      state.rendering = false;
      request_frame();
    }
  }

  const initialized = await initialize_renderer();

  if (!initialized || !alive()) {
    initialized?.renderer?.dispose?.();
    initialized?.handle?.dispose?.();

    return null;
  }

  renderer = initialized.renderer;
  handle = initialized.handle;
  state.size = initialized.size;

  try {
    signal.addEventListener("abort", dispose, { once: true });
    listener_cleanups.push(() => signal.removeEventListener("abort", dispose));
    observe_effect_size(canvas, state, listener_cleanups, handle_resize);
    observe_effect_visibility(owner, state, listener_cleanups, update_activity);

    const listener = () => {
      state.motion_reduced = motion.matches === true;
      controller.set_motion_reduced(state.motion_reduced);
      invalidate();
    };

    if (motion?.addEventListener) {
      motion.addEventListener("change", listener);
      listener_cleanups.push(() =>
        motion.removeEventListener("change", listener),
      );
    } else if (motion?.addListener) {
      motion.addListener(listener);
      listener_cleanups.push(() => motion.removeListener(listener));
    }

    if (motion) {
      state.motion_reduced = motion.matches === true;
      controller.set_motion_reduced(state.motion_reduced);
    }

    request_frame();

    return {
      backend: renderer.backend,
      canvas,
      dispose,
      invalidate,
      set_image(next_image, next_width, next_height) {
        current_image = next_image;
        current_image_width = next_width;
        current_image_height = next_height;

        const upload = handle?.set_image?.(next_image, next_width, next_height);
        upload?.then(invalidate, (error_value) =>
          handle_renderer_loss(error_value),
        );
      },
    };
  } catch (error_value) {
    dispose();
    throw error_value;
  }
};
