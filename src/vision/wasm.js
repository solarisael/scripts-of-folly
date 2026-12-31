// Lazy on-demand loader for folly-vision WASM (frame pacing/clock/visibility
// state machine, viewport intersection, breakout shift, and aspect-cover UV).
// Retires src/vision/frame_state.js. Never pulled into core folly-engine.
import { VISION_DEFAULT } from "./abi.generated.js";
import { wasm } from "./wasm.generated.js";

export { VISION_DEFAULT };

let compiled_module = null;
let shared_helper = null;

function decode_base64(encoded) {
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(encoded);

  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const numeric_or_nan = (value) =>
  typeof value === "number" ? value : Number.NaN;

const parse_fps = (fps) => {
  if (typeof fps === "number") return fps;
  if (typeof fps === "string" && fps.trim() !== "") return Number(fps);
  return VISION_DEFAULT.FPS;
};

export function load_vision_engine() {
  if (!compiled_module) compiled_module = new WebAssembly.Module(decode_base64(wasm));

  const instance = new WebAssembly.Instance(compiled_module, {});
  const api = instance.exports;
  const f32 = () => new Float32Array(api.memory.buffer);

  return {
    api,
    read_cover() {
      const ptr = api.vision_cover_ptr() >>> 2;
      return f32().slice(ptr, ptr + 4);
    },
  };
}

function helper() {
  if (!shared_helper) shared_helper = load_vision_engine();
  return shared_helper;
}

export function intersects_viewport_rect(rect, viewport_width, viewport_height) {
  if (!rect) return true;
  return Boolean(
    helper().api.vision_intersects_viewport(
      numeric_or_nan(rect.left),
      numeric_or_nan(rect.top),
      numeric_or_nan(rect.right),
      numeric_or_nan(rect.bottom),
      numeric_or_nan(rect.width),
      numeric_or_nan(rect.height),
      numeric_or_nan(viewport_width),
      numeric_or_nan(viewport_height),
    ),
  );
}

export function compute_viewport_breakout(banner_left, banner_width, current_shift, inner_width) {
  const next = helper().api.vision_viewport_breakout(
    numeric_or_nan(banner_left),
    numeric_or_nan(banner_width),
    numeric_or_nan(current_shift),
    numeric_or_nan(inner_width),
  );
  return Number.isFinite(next) ? next : null;
}

export function compute_aspect_cover(canvas_width, canvas_height, image_width, image_height) {
  const eng = helper();
  const ok = Boolean(
    eng.api.vision_aspect_cover(
      numeric_or_nan(canvas_width),
      numeric_or_nan(canvas_height),
      numeric_or_nan(image_width),
      numeric_or_nan(image_height),
    ),
  );
  const cover = eng.read_cover();
  return {
    ok,
    scale_x: cover[0],
    scale_y: cover[1],
    offset_x: cover[2],
    offset_y: cover[3],
  };
}

export function create_vision_state({
  max_fps = VISION_DEFAULT.FPS,
  motion_reduced = false,
  owner_visible = true,
  doc_visible = true,
} = {}) {
  const eng = load_vision_engine();
  eng.api.vision_reset(parse_fps(max_fps), motion_reduced ? 1 : 0);
  eng.api.vision_set_visibility(owner_visible ? 1 : 0, doc_visible ? 1 : 0);

  return {
    set_rate(fps) {
      eng.api.vision_set_rate(parse_fps(fps));
    },
    set_motion_reduced(reduced) {
      eng.api.vision_set_motion_reduced(reduced ? 1 : 0);
    },
    pause() {
      eng.api.vision_pause();
    },
    set_visibility(owner, doc) {
      eng.api.vision_set_visibility(owner ? 1 : 0, doc ? 1 : 0);
    },
    invalidate() {
      eng.api.vision_invalidate();
    },
    should_schedule() {
      return Boolean(eng.api.vision_should_schedule());
    },
    step_frame(now_ms) {
      return Boolean(eng.api.vision_step_frame(Number(now_ms)));
    },
    elapsed_ms() {
      return eng.api.vision_elapsed_ms();
    },
  };
}
