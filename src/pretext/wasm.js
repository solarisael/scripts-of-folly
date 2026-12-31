// Lazy on-demand loader for folly-pretext WASM (skyline atlas packer, shaped
// paragraph layout, transition well/stagger choreography). Never imported into
// the core inline folly-engine bundle.
import { PRETEXT_ATLAS, PRETEXT_SHAPE } from "./abi.generated.js";
import { wasm } from "./wasm.generated.js";

export { PRETEXT_ATLAS, PRETEXT_SHAPE };

let compiled_module = null;
let shared_helper = null;

function decode_base64(encoded) {
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(encoded);

  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function load_pretext_engine() {
  if (!compiled_module) compiled_module = new WebAssembly.Module(decode_base64(wasm));

  const instance = new WebAssembly.Instance(compiled_module, {});
  const api = instance.exports;
  const f32 = () => new Float32Array(api.memory.buffer);
  const u32 = () => new Uint32Array(api.memory.buffer);

  return {
    api,
    read_atlas_rects(count) {
      const n = Math.max(0, Math.floor(Number(count) || 0));
      const ptr = api.pretext_atlas_rects_ptr() >>> 2;
      return u32().slice(ptr, ptr + n * 4);
    },
    read_atlas_uvs(count) {
      const n = Math.max(0, Math.floor(Number(count) || 0));
      const ptr = api.pretext_atlas_uvs_ptr() >>> 2;
      return f32().slice(ptr, ptr + n * 4);
    },
    read_lines(count) {
      const n = Math.max(0, Math.floor(Number(count) || 0));
      const ptr = api.pretext_lines_ptr() >>> 2;
      return f32().slice(ptr, ptr + n * 4);
    },
    read_transition_progress(count) {
      const n = Math.max(0, Math.floor(Number(count) || 0));
      const ptr = api.pretext_transition_progress_ptr() >>> 2;
      return f32().slice(ptr, ptr + n);
    },
  };
}

function helper() {
  if (!shared_helper) shared_helper = load_pretext_engine();
  return shared_helper;
}

const SHAPE_IDS = Object.freeze(
  Object.assign(Object.create(null), {
    rect: PRETEXT_SHAPE.RECT,
    diamond: PRETEXT_SHAPE.DIAMOND,
    hourglass: PRETEXT_SHAPE.HOURGLASS,
    chalice: PRETEXT_SHAPE.CHALICE,
    vessel: PRETEXT_SHAPE.VESSEL,
  }),
);

export function shape_id_for(shape) {
  return typeof shape === "string" && shape in SHAPE_IDS
    ? SHAPE_IDS[shape]
    : PRETEXT_SHAPE.RECT;
}

const clamp_u32 = (value, fallback) => {
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.min(0xffffffff, Math.floor(value));
};

export function shaped_line_width(shape, width, line_index, line_count) {
  if (!Number.isFinite(width) || width <= 0) return 0;
  const idx = clamp_u32(line_index, 0);
  const count = Math.max(1, clamp_u32(line_count, 1));
  return helper().api.pretext_shape_width(shape_id_for(shape), width, idx, count);
}

export function create_pretext_transition_planner({
  duration,
  stagger,
  phase = "out",
  well = null,
  centers = [],
}) {
  const eng = load_pretext_engine();
  const has_well =
    (Array.isArray(well) || ArrayBuffer.isView(well)) &&
    well.length >= 2 &&
    Number.isFinite(well[0]) &&
    Number.isFinite(well[1]);
  eng.api.pretext_transition_reset(
    Number(duration) || 0,
    Number(stagger) || 0,
    phase === "out" ? 1 : 0,
    has_well ? 1 : 0,
    has_well ? well[0] : 0,
    has_well ? well[1] : 0,
  );
  let count = 0;
  for (const center of centers) {
    const cx = Number(center?.[0]);
    const cy = Number(center?.[1]);
    const idx = eng.api.pretext_transition_add(
      Number.isFinite(cx) ? cx : 0,
      Number.isFinite(cy) ? cy : 0,
    ) >>> 0;
    if (idx === 0xffffffff) throw new Error("Pretext transition fragment limit exceeded.");
    count++;
  }
  const total_ms = eng.api.pretext_transition_total_ms();
  let last_progress = eng.read_transition_progress(count);

  return {
    count,
    total_ms,
    step(elapsed_ms) {
      const running = Boolean(eng.api.pretext_transition_step(Number(elapsed_ms)));
      last_progress = eng.read_transition_progress(count);
      return { running, progress: last_progress };
    },
    progress_at(index) {
      return last_progress[index] ?? 0;
    },
  };
}
