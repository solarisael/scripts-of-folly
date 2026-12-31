// Lazy on-demand loader for folly-terminal WASM (pixel-tier surface budgeter,
// dirty-cell glyph-grid simulation, monotonic elapsed clock). Never pulled into
// the core inline folly-engine bundle. Note: src/terminal/glyph_atlas.js also
// imports ../pretext/atlas_packer.js for unified skyline atlas packing.
import { TERMINAL_PRESSURE } from "./abi.generated.js";
import { wasm } from "./wasm.generated.js";

export { TERMINAL_PRESSURE };

let compiled_module = null;
let shared_helper = null;

const is_u32 = (value) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

function decode_base64(encoded) {
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(encoded);

  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function load_terminal_engine() {
  if (!compiled_module) compiled_module = new WebAssembly.Module(decode_base64(wasm));

  const instance = new WebAssembly.Instance(compiled_module, {});
  const api = instance.exports;
  const u32 = () => new Uint32Array(api.memory.buffer);

  return {
    api,
    read_surface() {
      const ptr = api.terminal_surface_ptr() >>> 2;
      const slice = u32().slice(ptr, ptr + 4);
      return {
        width: slice[0],
        height: slice[1],
        pixel_budget: slice[2],
        estimated_bytes: slice[3],
      };
    },
    read_dirty(count) {
      const n = Math.max(0, Math.floor(Number(count) || 0));
      const ptr = api.terminal_grid_dirty_ptr() >>> 2;
      return u32().slice(ptr, ptr + n * 6);
    },
  };
}

function helper() {
  if (!shared_helper) shared_helper = load_terminal_engine();
  return shared_helper;
}

export function compute_terminal_surface(resolution, pressure = TERMINAL_PRESSURE.NONE) {
  const w = Math.max(Number(resolution?.[0]) || 1, 1);
  const h = Math.max(Number(resolution?.[1]) || 1, 1);
  const level =
    Number.isInteger(pressure) &&
    pressure >= TERMINAL_PRESSURE.NONE &&
    pressure <= TERMINAL_PRESSURE.CRITICAL
      ? pressure
      : TERMINAL_PRESSURE.NONE;
  const eng = helper();
  eng.api.terminal_compute_surface(w, h, level);
  return eng.read_surface();
}

export function create_terminal_clock() {
  const eng = load_terminal_engine();
  return {
    step(now_ms, { reset_anchor = false, reduced_motion = false } = {}) {
      return eng.api.terminal_clock_step(
        Number(now_ms),
        reset_anchor ? 1 : 0,
        reduced_motion ? 1 : 0,
      );
    },
    pause() {
      eng.api.terminal_clock_pause();
    },
    shimmer_phase() {
      return eng.api.terminal_shimmer_phase();
    },
  };
}

export function create_terminal_grid(cols = 0, rows = 0) {
  const eng = load_terminal_engine();
  let disposed = false;
  if (is_u32(cols) && is_u32(rows) && cols > 0 && rows > 0) {
    eng.api.terminal_grid_resize(cols, rows);
  }

  return {
    resize(next_cols, next_rows) {
      if (disposed) return false;
      if (!is_u32(next_cols) || !is_u32(next_rows) || next_cols === 0 || next_rows === 0) {
        return false;
      }
      return Boolean(eng.api.terminal_grid_resize(next_cols, next_rows));
    },
    set_cell(col, row, glyph_id, fg_rgba = 0xffffffff, bg_rgba = 0, flags = 0) {
      if (disposed) return false;
      if (!is_u32(col) || !is_u32(row)) return false;
      return Boolean(
        eng.api.terminal_grid_set_cell(
          col,
          row,
          is_u32(glyph_id) ? glyph_id : 0,
          is_u32(fg_rgba) ? fg_rgba : 0xffffffff,
          is_u32(bg_rgba) ? bg_rgba : 0,
          is_u32(flags) ? flags : 0,
        ),
      );
    },
    clear() {
      if (disposed) return;
      eng.api.terminal_grid_clear();
    },
    flush_dirty() {
      if (disposed) return { count: 0, data: new Uint32Array(0) };
      const count = eng.api.terminal_grid_flush_dirty() >>> 0;
      const data = eng.read_dirty(count);
      return { count, data };
    },
    commit() {
      if (disposed) return;
      eng.api.terminal_grid_commit();
    },
    dispose() {
      disposed = true;
    },
  };
}
