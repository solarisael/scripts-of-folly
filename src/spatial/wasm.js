// Lazy on-demand loader for folly-spatial WASM (Writing Constellation & Rubedo
// camera/label solver, side-menu lettering/36-moth/6-mote flock builder, and
// About portrait hull/breath/rift-crumbs physics). Never imported into the
// core inline folly-engine bundle.
import { SPATIAL_CONSTELLATION, SPATIAL_CRUMB, SPATIAL_MOTH } from "./abi.generated.js";
import { wasm } from "./wasm.generated.js";

export { SPATIAL_CONSTELLATION, SPATIAL_CRUMB, SPATIAL_MOTH };

let compiled_module = null;
let shared_engine = null;

function decode_base64(encoded) {
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(encoded);
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const finite_or = (value, fallback) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  if (typeof value === "string") {
    const s = value.trim();
    if (!s) return fallback;
    const n = Number(s);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
};

const bound_or = (value, fallback) => {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "number") return Number.isNaN(value) ? NaN : value;
  if (typeof value === "string") {
    const s = value.trim();
    if (!s) return NaN;
    return Number(s);
  }
  return NaN;
};

const u32_or = (value, fallback = 0) => {
  const n = finite_or(value, NaN);
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) return fallback;
  return n >>> 0;
};

const i32_or = (value, fallback = -1) => {
  const n = finite_or(value, NaN);
  if (!Number.isInteger(n) || n < -0x80000000 || n > 0x7fffffff) return fallback;
  return n | 0;
};

const is_byte_buffer = (value) =>
  value instanceof Uint8Array || value instanceof Uint8ClampedArray;

export function load_spatial_engine() {
  if (!compiled_module) compiled_module = new WebAssembly.Module(decode_base64(wasm));
  const instance = new WebAssembly.Instance(compiled_module, {});
  const api = instance.exports;
  const u8 = () => new Uint8Array(api.memory.buffer);
  const u32 = () => new Uint32Array(api.memory.buffer);
  const f32 = () => new Float32Array(api.memory.buffer);
  const f64 = () => new Float64Array(api.memory.buffer);

  let next_plan_gen = 0;
  let active_plan_gen = 0;

  return {
    api,

    plan_zoom(from, to, span, depth) {
      const x0 = finite_or(from?.x, NaN);
      const y0 = finite_or(from?.y, NaN);
      const z0 = finite_or(from?.z, NaN);
      const x1 = finite_or(to?.x, NaN);
      const y1 = finite_or(to?.y, NaN);
      const z1 = finite_or(to?.z, NaN);
      const s = finite_or(span, NaN);
      const d = finite_or(depth, NaN);
      const gen = ++next_plan_gen;
      active_plan_gen = gen;
      const duration = api.spatial_zoom_plan(x0, y0, z0, x1, y1, z1, s, d);
      return {
        duration,
        at(t) {
          if (active_plan_gen !== gen) {
            api.spatial_zoom_plan(x0, y0, z0, x1, y1, z1, s, d);
            active_plan_gen = gen;
          }
          if (!api.spatial_zoom_eval(finite_or(t, NaN))) return null;
          const p = (api.spatial_zoom_ptr() >>> 0) >>> 3;
          const view = f64();
          return { x: view[p], y: view[p + 1], z: view[p + 2] };
        },
      };
    },

    clamp_camera(eye, bounds) {
      if (!api.spatial_clamp_camera(
        finite_or(eye?.x, NaN), finite_or(eye?.y, NaN), finite_or(eye?.z, NaN),
        bound_or(bounds?.min_x, -Infinity), bound_or(bounds?.max_x, Infinity),
        bound_or(bounds?.min_y, -Infinity), bound_or(bounds?.max_y, Infinity),
        bound_or(bounds?.min_z, -Infinity), bound_or(bounds?.max_z, Infinity),
      )) return null;
      const p = (api.spatial_zoom_ptr() >>> 0) >>> 3;
      const view = f64();
      return { x: view[p], y: view[p + 1], z: view[p + 2] };
    },

    depth_share(cam_z, home_z, entry_z, near_mult = 1.5, far_mult = 3.0) {
      return api.spatial_depth_share(
        finite_or(cam_z, NaN),
        finite_or(home_z, NaN),
        finite_or(entry_z, NaN),
        finite_or(near_mult, 1.5),
        finite_or(far_mult, 3.0),
      );
    },

    label_share(fade) {
      return api.spatial_label_share(finite_or(fade, 0));
    },

    solve_labels(options) {
      const opts = options ?? {};
      const {
        stage_w = 0,
        stage_h = 0,
        gap = 6,
        pad = 8,
        obstacles = [],
        candidates = [],
      } = opts;
      api.spatial_labels_reset(
        finite_or(stage_w, 0),
        finite_or(stage_h, 0),
        finite_or(gap, 6),
        finite_or(pad, 8),
      );
      if (Array.isArray(obstacles)) {
        for (const obs of obstacles) {
          if (!obs) continue;
          api.spatial_labels_add_obstacle(
            finite_or(obs.x0, NaN), finite_or(obs.y0, NaN),
            finite_or(obs.x1, NaN), finite_or(obs.y1, NaN),
          );
        }
      }
      if (Array.isArray(candidates)) {
        for (const c of candidates) {
          if (!c) continue;
          const prev = i32_or(c.prev_slot, -1);
          const safe_prev = prev >= 0 && prev < SPATIAL_CONSTELLATION.SLOTS ? prev : -1;
          api.spatial_labels_add_candidate(
            u32_or(c.id, 0),
            finite_or(c.anchor_x, NaN),
            finite_or(c.anchor_y, NaN),
            finite_or(c.width, NaN),
            finite_or(c.height, NaN),
            finite_or(c.priority, 0),
            safe_prev,
            i32_or(c.group_id, -1),
          );
        }
      }
      const count = api.spatial_labels_solve() >>> 0;
      const p = (api.spatial_labels_out_ptr() >>> 0) >>> 2;
      const u32_buf = u32();
      const f32_buf = f32();
      const out = new Array(count);
      for (let i = 0; i < count; i++) {
        const o = p + i * 6;
        out[i] = {
          id: u32_buf[o],
          x0: f32_buf[o + 1],
          y0: f32_buf[o + 2],
          x1: f32_buf[o + 3],
          y1: f32_buf[o + 4],
          slot: f32_buf[o + 5] | 0,
        };
      }
      return out;
    },

    seed_moths(options) {
      const {
        seed = 1,
        near_water = 0,
        far_water = 0,
        near_idx = 0,
        near_cnt = 1,
        far_idx = 0,
        far_cnt = 1,
        mote_idx = 0,
        mote_cnt = 1,
      } = options ?? {};
      const count = api.spatial_moths_seed(
        u32_or(seed, 1),
        finite_or(near_water, 0),
        finite_or(far_water, 0),
        u32_or(near_idx, 0), u32_or(near_cnt, 1),
        u32_or(far_idx, 0), u32_or(far_cnt, 1),
        u32_or(mote_idx, 0), u32_or(mote_cnt, 1),
      ) >>> 0;
      const p = (api.spatial_moths_ptr() >>> 0) >>> 2;
      return f32().slice(p, p + count * SPATIAL_MOTH.STRIDE);
    },

    rebind_moths(options) {
      const {
        near_idx = 0,
        near_cnt = 1,
        far_idx = 0,
        far_cnt = 1,
        mote_idx = 0,
        mote_cnt = 1,
      } = options ?? {};
      const count = api.spatial_moths_rebind(
        u32_or(near_idx, 0), u32_or(near_cnt, 1),
        u32_or(far_idx, 0), u32_or(far_cnt, 1),
        u32_or(mote_idx, 0), u32_or(mote_cnt, 1),
      ) >>> 0;
      if (!count) return null;
      const p = (api.spatial_moths_ptr() >>> 0) >>> 2;
      return f32().slice(p, p + count * SPATIAL_MOTH.STRIDE);
    },

    visible_moths(viewport_w) {
      return api.spatial_moths_visible(finite_or(viewport_w, 1024)) >>> 0;
    },

    assembly_duration(group_index, segment_count) {
      return api.spatial_lettering_assembly_duration(
        u32_or(group_index, 0),
        u32_or(segment_count, 0),
      );
    },

    canvas_span(first_top, last_bottom, reach, content_end) {
      const ok = api.spatial_lettering_canvas_span(
        finite_or(first_top, NaN),
        finite_or(last_bottom, NaN),
        finite_or(reach, 0),
        finite_or(content_end, 0),
      );
      if (!ok) return { top: 0, height: 0 };
      const p = (api.spatial_u32_out_ptr() >>> 0) >>> 2;
      const v = u32();
      return { top: v[p], height: v[p + 1] };
    },

    build_portrait_hull(rgba, width, height, alpha_threshold = 20) {
      const w = u32_or(width, 0);
      const h = u32_or(height, 0);
      const byte_len = w * h * 4;
      if (
        !is_byte_buffer(rgba) ||
        byte_len === 0 ||
        byte_len > SPATIAL_CRUMB.MAX_RGBA ||
        rgba.length < byte_len
      ) {
        api.spatial_hull_build(0, 0, 0);
        api.spatial_rgba_alloc(0);
        return 0;
      }
      const ptr = api.spatial_rgba_alloc(byte_len) >>> 0;
      if (!ptr) {
        api.spatial_hull_build(0, 0, 0);
        return 0;
      }
      u8().set(rgba.subarray(0, byte_len), ptr);
      return api.spatial_hull_build(w, h, u32_or(alpha_threshold, 20)) >>> 0;
    },

    portrait_slot(side, root_w, img_left, img_top, img_w, img_h, y, line_h, pad_px = 76, center_gap = 24) {
      const side_id = side === "right" || side === 1 ? 1 : side === "left" || side === 0 ? 0 : 2;
      const blocked = api.spatial_hull_slot(
        side_id,
        finite_or(root_w, NaN),
        finite_or(img_left, NaN),
        finite_or(img_top, NaN),
        finite_or(img_w, NaN),
        finite_or(img_h, NaN),
        finite_or(y, NaN),
        finite_or(line_h, NaN),
        finite_or(pad_px, 76),
        finite_or(center_gap, 24),
      );
      const p = (api.spatial_f64_out_ptr() >>> 0) >>> 3;
      const v = f64();
      return { left: v[p], right: v[p + 1], blocked: blocked === 1 };
    },

    breath_at(now_ms, poke_offset_sec = 0) {
      return api.spatial_breath_at(finite_or(now_ms, 0), finite_or(poke_offset_sec, 0));
    },

    gather_at(from, to, start_ms, duration_ms, now_ms) {
      return api.spatial_gather_at(
        finite_or(from, NaN),
        finite_or(to, NaN),
        finite_or(start_ms, NaN),
        finite_or(duration_ms, NaN),
        finite_or(now_ms, NaN),
      );
    },

    cut_crumbs(rgba, width, height, options) {
      const opts = options ?? {};
      const w = u32_or(width, 0);
      const h = u32_or(height, 0);
      const byte_len = w * h * 4;
      if (
        !is_byte_buffer(rgba) ||
        byte_len === 0 ||
        byte_len > SPATIAL_CRUMB.MAX_RGBA ||
        rgba.length < byte_len
      ) {
        api.spatial_crumbs_cut(0, 0, 0, 0, 0, 0, 0, 0);
        api.spatial_rgba_alloc(0);
        return 0;
      }
      const ptr = api.spatial_rgba_alloc(byte_len) >>> 0;
      if (!ptr) {
        api.spatial_crumbs_cut(0, 0, 0, 0, 0, 0, 0, 0);
        return 0;
      }
      u8().set(rgba.subarray(0, byte_len), ptr);
      return api.spatial_crumbs_cut(
        w,
        h,
        u32_or(opts.ink_detail === undefined ? 1 : opts.ink_detail, 0),
        finite_or(opts.seam_x, NaN),
        finite_or(opts.seam_half === undefined ? 0 : opts.seam_half, NaN),
        finite_or(opts.sheet_h, NaN),
        finite_or(opts.speed, NaN),
        u32_or(opts.seed === undefined ? 1 : opts.seed, 1),
      ) >>> 0;
    },

    crumbs_total() {
      return api.spatial_crumbs_total() >>> 0;
    },

    step_crumbs(elapsed_ms) {
      const count = api.spatial_crumbs_step(finite_or(elapsed_ms, -1)) >>> 0;
      if (!count) return { count: 0, positions: new Float32Array(0), colors: new Uint32Array(0) };
      const pp = (api.spatial_crumbs_pos_ptr() >>> 0) >>> 2;
      const cp = (api.spatial_crumbs_col_ptr() >>> 0) >>> 2;
      return {
        count,
        positions: f32().slice(pp, pp + count * 3),
        colors: u32().slice(cp, cp + count),
      };
    },
  };
}

export function spatial_engine() {
  if (!shared_engine) shared_engine = load_spatial_engine();
  return shared_engine;
}
