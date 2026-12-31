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

export function load_world_engine() {
  if (!compiled_module) compiled_module = new WebAssembly.Module(decode_base64(wasm));

  const instance = new WebAssembly.Instance(compiled_module, {});
  const api = instance.exports;
  const view = () => new Float32Array(api.memory.buffer);

  return {
    api,
    read_camera() {
      const ptr = api.world_camera_ptr() >>> 2;
      return view().slice(ptr, ptr + 16);
    },
    read_effects() {
      const ptr = api.world_effects_ptr() >>> 2;
      return view().slice(ptr, ptr + 8);
    },
    read_optics(count = 24) {
      const ptr = api.world_optics_ptr() >>> 2;
      return view().slice(ptr, ptr + count);
    },
    mix_acoustics(now_ms, reduced_motion) {
      return api.world_acoustics_mix(now_ms, Boolean(reduced_motion)) >>> 0;
    },
    read_acoustics(count) {
      const ptr = api.world_acoustics_ptr() >>> 2;
      const buf = view();
      const voices = [];

      for (let i = 0; i < count; i++) {
        const o = ptr + i * 8;
        voices.push({
          region_id: buf[o],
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
  const { vram = null, on_lod_change = null, AudioContext: AudioCtor } = options;
  const acoustics = create_spatial_acoustics(world, { AudioContext: AudioCtor });
  let disposed = false;

  function register_region({
    id, center = [0, 0, 0], radius = 10,
    lod0 = 30, lod1 = 120, lod2 = 400, priority = 0,
    voice = null,
  }) {
    if (disposed) return false;

    const ok = Boolean(api.world_register_region(
      id, center[0], center[1], center[2], radius, lod0, lod1, lod2, priority,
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
    if (disposed) return false;
    return Boolean(api.world_remove_region(id));
  }

  function set_active_region(id) {
    if (disposed) return false;
    return Boolean(api.world_set_active_region(id));
  }

  function set_camera({
    position = [0, 0, 10], target = [0, 0, 0],
    fov = 1.0471976, aspect = 16 / 9, near = 0.1, far = 4000,
    focus_dist, aperture,
  }) {
    if (disposed) return false;

    const ok = Boolean(api.world_set_camera(
      position[0], position[1], position[2],
      target[0], target[1], target[2],
      fov, aspect, near, far,
    ));

    if (ok && focus_dist !== undefined && aperture !== undefined) {
      api.world_set_optics(focus_dist, aperture);
    }
    return ok;
  }

  function fly_to({
    position, target, duration_ms = 650,
    travel_kind = WORLD_TRAVEL.FLIGHT, now_ms = 0, reduced_motion = false,
  }) {
    if (disposed) return false;

    return Boolean(api.world_fly_to(
      position[0], position[1], position[2],
      target[0], target[1], target[2],
      duration_ms, travel_kind, now_ms, Boolean(reduced_motion),
    ));
  }

  function tick(now_ms, { reduced_motion = false, pressure } = {}) {
    if (disposed) return [];

    if (pressure !== undefined) api.world_set_pressure(pressure);
    else if (vram) api.world_set_pressure(vram.pressure ?? 0);

    const count = api.world_tick(now_ms, Boolean(reduced_motion)) >>> 0;
    const transitions = [];

    for (let i = 0; i < count; i++) {
      const id = api.world_next_transition() >>> 0;
      if (!id) break;

      const prev = api.world_transition_prev() >>> 0;
      const next = api.world_transition_next() >>> 0;
      const change = { id, prev, next };

      transitions.push(change);
      if (vram?.set_zone_occluded) {
        vram.set_zone_occluded(id, next >= WORLD_LOD.ADJACENT, now_ms);
      }
      on_lod_change?.(change);
    }

    acoustics.step(now_ms, reduced_motion);
    return transitions;
  }

  function fog_step(now_ms, { paused = false, reduced_motion = false } = {}) {
    if (disposed) return null;

    api.world_fog_step(now_ms, Boolean(paused), Boolean(reduced_motion));
    const [time, reveal, drift_x, drift_y, density, breath] = world.read_effects();
    return { time, reveal, drift_x, drift_y, density, breath };
  }

  function mantle_step(now_ms, { intensity = 1, pointer = [0.5, 0.5], reduced_motion = false } = {}) {
    if (disposed) return null;

    api.world_mantle_step(now_ms, intensity, pointer[0], pointer[1], Boolean(reduced_motion));
    const [glow, px, py, pulse, warmth] = world.read_effects();
    return { glow, pointer: [px, py], pulse, warmth };
  }

  function depth_project({ depth = 0, padding = 0, inner = 0, pointer = [0.5, 0.5], reduced_motion = false }) {
    if (disposed) return null;

    api.world_depth_project(depth, padding, inner, pointer[0], pointer[1], Boolean(reduced_motion));
    const [dx, dy, scale, shadow_x, shadow_y, blur] = world.read_effects();
    return { dx, dy, scale, shadow_x, shadow_y, blur };
  }

  function gaussian_plan(radius_px, width, height, budget_level = 0) {
    const tap_count = api.world_optics_gaussian(radius_px, width, height, budget_level) >>> 0;
    const buf = world.read_optics(4 + tap_count * 2);
    const taps = [];

    for (let i = 0; i < tap_count; i++) {
      taps.push({ offset: buf[4 + i * 2], weight: buf[5 + i * 2] });
    }
    return { downsample: buf[0], effective_radius: buf[1], tap_count, sigma: buf[3], taps };
  }

  function bokeh_plan({ focus_dist = 10, aperture = 0.04, max_blur_px = 16, budget_level = 0 } = {}) {
    const samples = api.world_optics_bokeh(focus_dist, aperture, max_blur_px, budget_level) >>> 0;
    const [focus, ap, max_coc, sample_count, res_scale, highlight_gain, near_scale, far_scale] = world.read_optics(8);
    return { focus_dist: focus, aperture: ap, max_coc, sample_count: samples || sample_count, res_scale, highlight_gain, near_scale, far_scale };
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
    fog_step,
    mantle_step,
    depth_project,
    gaussian_plan,
    bokeh_plan,
    acoustics,
    dispose,
    region_lod: (id) => (disposed ? WORLD_LOD.CULLED : api.world_region_lod(id) >>> 0),
    region_distance: (id) => (disposed ? Infinity : api.world_region_distance(id)),
    region_in_frustum: (id) => (!disposed && Boolean(api.world_region_in_frustum(id))),
    travel_progress: () => (disposed ? 1 : api.world_travel_progress()),
    travel_kind: () => (disposed ? WORLD_TRAVEL.FLIGHT : api.world_travel_kind() >>> 0),
    camera: () => world.read_camera(),
  };
}
