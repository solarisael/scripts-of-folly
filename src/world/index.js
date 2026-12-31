// Always-loaded 3D world canvas & LOD host (Pillar 5, Option C: coordinate regions + portals).
// Lazy WASM module — never pulled into the core inline folly-engine bundle.
import { WORLD_LOD, WORLD_PRESSURE, WORLD_TRAVEL } from "./abi.generated.js";
import { wasm } from "./wasm.generated.js";
import { create_spatial_acoustics } from "./acoustics.js";

export { WORLD_LOD, WORLD_PRESSURE, WORLD_TRAVEL, create_spatial_acoustics };

let compiled_module = null;

function decode_base64(encoded) {
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(encoded);

  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const valid_id = (id) => Number.isInteger(id) && id > 0 && id <= 0xffffffff;
const valid_vec3 = (v) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length >= 3 && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);
const valid_vec2 = (v) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length >= 2 && Number.isFinite(v[0]) && Number.isFinite(v[1]);
const clamp_uint = (v, max) => (Number.isFinite(v) ? Math.min(max, Math.max(0, Math.floor(v))) : 0);

export function load_world_engine() {
  if (!compiled_module) compiled_module = new WebAssembly.Module(decode_base64(wasm));

  const instance = new WebAssembly.Instance(compiled_module, {});
  const api = instance.exports;
  const f32 = () => new Float32Array(api.memory.buffer);
  const u32 = () => new Uint32Array(api.memory.buffer);

  return {
    api,
    read_camera() {
      const ptr = api.world_camera_ptr() >>> 2;
      return f32().slice(ptr, ptr + 16);
    },
    read_effects() {
      const ptr = api.world_effects_ptr() >>> 2;
      return f32().slice(ptr, ptr + 8);
    },
    read_optics(count = 24) {
      const n = clamp_uint(count, 24);
      const ptr = api.world_optics_ptr() >>> 2;
      return f32().slice(ptr, ptr + n);
    },
    mix_acoustics(now_ms, reduced_motion) {
      return api.world_acoustics_mix(now_ms, reduced_motion ? 1 : 0) >>> 0;
    },
    read_acoustics(count) {
      const n = clamp_uint(count, 8);
      const ids_ptr = api.world_acoustics_ids_ptr() >>> 2;
      const buf_ptr = api.world_acoustics_ptr() >>> 2;
      const ids = u32();
      const buf = f32();
      const voices = [];

      for (let i = 0; i < n; i++) {
        const o = buf_ptr + i * 8;
        voices.push({
          region_id: ids[ids_ptr + i],
          gain: buf[o + 1],
          pan: buf[o + 2],
          base_hz: buf[o + 3],
          harmonic_hz: buf[o + 4],
          cutoff_hz: buf[o + 5],
          warmth: buf[o + 6],
          breath: buf[o + 7],
        });
      }
      return voices;
    },
  };
}

export function create_world_host(options = {}) {
  const world = load_world_engine();
  const { api } = world;
  const { vram = null, on_lod_change = null } = options;
  const audio_opts = Object.hasOwn(options, "AudioContext") ? { AudioContext: options.AudioContext } : {};
  const acoustics = create_spatial_acoustics(world, audio_opts);
  let disposed = false;
  let in_tick = false;

  function register_region(cfg = {}) {
    if (disposed || !cfg || typeof cfg !== "object") return false;
    const {
      id, center = [0, 0, 0], radius = 10,
      lod0 = 30, lod1 = 120, lod2 = 400, priority = 0,
      voice = null,
    } = cfg;
    if (!valid_id(id) || !valid_vec3(center)) return false;

    const ok = Boolean(api.world_register_region(
      id, center[0], center[1], center[2], radius, lod0, lod1, lod2, clamp_uint(priority, 0xffffffff),
    ));

    if (ok && voice) {
      api.world_acoustics_set_region(
        id,
        voice.base_hz ?? 110,
        voice.fifth_ratio ?? 1.5,
        voice.cutoff_hz ?? 640,
        voice.warmth ?? 0.6,
        voice.gain_cap ?? 0.8,
      );
    }
    return ok;
  }

  function remove_region(id) {
    if (disposed || !valid_id(id)) return false;
    return Boolean(api.world_remove_region(id));
  }

  function set_active_region(id) {
    if (disposed || !(id === 0 || valid_id(id))) return false;
    return Boolean(api.world_set_active_region(id));
  }

  function set_camera(cfg = {}) {
    if (disposed || !cfg || typeof cfg !== "object") return false;
    const {
      position = [0, 0, 10], target = [0, 0, 0],
      fov = 1.0471976, aspect = 16 / 9, near = 0.1, far = 4000,
      focus_dist, aperture,
    } = cfg;
    if (!valid_vec3(position) || !valid_vec3(target)) return false;

    const ok = Boolean(api.world_set_camera(
      position[0], position[1], position[2],
      target[0], target[1], target[2],
      fov, aspect, near, far,
    ));

    if (ok && (focus_dist !== undefined || aperture !== undefined)) {
      const cam = world.read_camera();
      api.world_set_optics(focus_dist ?? cam[14], aperture ?? cam[15]);
    }
    return ok;
  }

  function fly_to(cfg = {}) {
    if (disposed || !cfg || typeof cfg !== "object") return false;
    const {
      position, target, duration_ms = 650,
      travel_kind = WORLD_TRAVEL.FLIGHT, now_ms = 0, reduced_motion = false,
    } = cfg;
    if (!valid_vec3(position) || !valid_vec3(target)) return false;

    return Boolean(api.world_fly_to(
      position[0], position[1], position[2],
      target[0], target[1], target[2],
      duration_ms, (Number.isInteger(travel_kind) && travel_kind >= 0 && travel_kind <= WORLD_TRAVEL.BOUNDED ? travel_kind : WORLD_TRAVEL.FLIGHT), now_ms, reduced_motion ? 1 : 0,
    ));
  }

  function tick(now_ms, opts = {}) {
    if (disposed || in_tick || !Number.isFinite(now_ms) || now_ms < 0) return [];

    const { reduced_motion = false, pressure } = opts ?? {};
    in_tick = true;
    const transitions = [];
    let first_error = null;

    try {
      const level = pressure !== undefined ? pressure : (vram?.pressure ?? 0);
      api.world_set_pressure(clamp_uint(level, WORLD_PRESSURE.CRITICAL));

      const count = api.world_tick(now_ms, reduced_motion ? 1 : 0) >>> 0;

      // Drain all Rust transitions before firing any external callbacks.
      for (let i = 0; i < count; i++) {
        const id = api.world_next_transition() >>> 0;
        if (!id) break;
        transitions.push({
          id,
          prev: api.world_transition_prev() >>> 0,
          next: api.world_transition_next() >>> 0,
        });
      }

      for (const change of transitions) {
        if (disposed) break;
        if (vram?.set_zone_occluded) {
          try { vram.set_zone_occluded(change.id, change.next >= WORLD_LOD.ADJACENT, now_ms); }
          catch (err) { first_error ??= err; }
        }
        if (disposed) break;
        if (on_lod_change) {
          try { on_lod_change(change); }
          catch (err) { first_error ??= err; }
        }
      }
    } finally {
      if (!disposed) {
        try { acoustics.step(now_ms, reduced_motion); }
        catch (err) { first_error ??= err; }
      }
      in_tick = false;
    }

    if (first_error) throw first_error;
    return transitions;
  }

  function fog_reset() {
    if (!disposed) api.world_fog_reset();
  }

  function fog_step(now_ms, { paused = false, reduced_motion = false } = {}) {
    if (disposed) return null;

    api.world_fog_step(now_ms, paused ? 1 : 0, reduced_motion ? 1 : 0);
    const [time, reveal, drift_x, drift_y, density, breath] = world.read_effects();
    return { time, reveal, drift_x, drift_y, density, breath };
  }

  function mantle_step(now_ms, { intensity = 1, pointer = [0.5, 0.5], reduced_motion = false } = {}) {
    if (disposed) return null;
    const p = valid_vec2(pointer) ? pointer : [0.5, 0.5];

    api.world_mantle_step(now_ms, intensity, p[0], p[1], reduced_motion ? 1 : 0);
    const [glow, px, py, pulse, warmth] = world.read_effects();
    return { glow, pointer: [px, py], pulse, warmth };
  }

  function depth_project(cfg = {}) {
    if (disposed || !cfg || typeof cfg !== "object") return null;
    const { depth = 0, padding = 0, inner = 0, pointer = [0.5, 0.5], reduced_motion = false } = cfg;
    const p = valid_vec2(pointer) ? pointer : [0.5, 0.5];

    api.world_depth_project(depth, padding, inner, p[0], p[1], reduced_motion ? 1 : 0);
    const [dx, dy, scale, shadow_x, shadow_y, blur] = world.read_effects();
    return { dx, dy, scale, shadow_x, shadow_y, blur };
  }

  function gaussian_plan(radius_px, width, height, budget_level = 0) {
    if (disposed) return null;

    const tap_count = api.world_optics_gaussian(radius_px, width, height, clamp_uint(budget_level, 4)) >>> 0;
    const buf = world.read_optics(4 + tap_count * 2);
    const taps = [];

    for (let i = 0; i < tap_count; i++) {
      taps.push({ offset: buf[4 + i * 2], weight: buf[5 + i * 2] });
    }
    return { downsample: buf[0], effective_radius: buf[1], tap_count, sigma: buf[3], taps };
  }

  function bokeh_plan({ focus_dist = 10, aperture = 0.35, max_blur_px = 16, budget_level = 0 } = {}) {
    if (disposed) return null;

    const samples = api.world_optics_bokeh(focus_dist, aperture, max_blur_px, clamp_uint(budget_level, 4)) >>> 0;
    const [focus, ap, max_coc, sample_count, res_scale, highlight_gain, near_scale, far_scale] = world.read_optics(8);
    return { focus_dist: focus, aperture: ap, max_coc, sample_count: samples || sample_count, res_scale, highlight_gain, near_scale, far_scale };
  }

  function set_acoustics_master(gain, breath_period_ms = 7200) {
    if (!disposed) api.world_acoustics_set_master(gain, breath_period_ms);
  }

  function dispose() {
    if (disposed) return;

    disposed = true;
    acoustics.dispose();
  }

  return {
    register_region,
    remove_region,
    set_active_region,
    set_camera,
    fly_to,
    tick,
    fog_reset,
    fog_step,
    mantle_step,
    depth_project,
    gaussian_plan,
    bokeh_plan,
    set_acoustics_master,
    acoustics,
    dispose,
    region_lod: (id) => (disposed || !valid_id(id) ? WORLD_LOD.CULLED : api.world_region_lod(id) >>> 0),
    region_distance: (id) => (disposed || !valid_id(id) ? Infinity : api.world_region_distance(id)),
    region_in_frustum: (id) => (!disposed && valid_id(id) && Boolean(api.world_region_in_frustum(id))),
    travel_progress: () => (disposed ? 1 : api.world_travel_progress()),
    travel_kind: () => (disposed ? WORLD_TRAVEL.FLIGHT : api.world_travel_kind() >>> 0),
    camera: () => (disposed ? null : world.read_camera()),
  };
}
