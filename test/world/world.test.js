import { describe, expect, test } from "bun:test";
import { create_world_host, WORLD_LOD, WORLD_PRESSURE, WORLD_TRAVEL } from "../../src/world/index.js";
import { BOKEH_SHADER, GAUSSIAN_SHADER, bokeh_uniforms, gaussian_chain_sizes, gaussian_uniforms } from "../../src/scene/optics.js";

function make_mock_audio_context({ initial_state = "suspended", fail_create_gain = false, reject_close = false } = {}) {
  const instances = [];
  class MockAudioContext {
    constructor() {
      this.state = initial_state;
      this.currentTime = 0;
      this.sampleRate = 48000;
      this.destination = { kind: "dest" };
      this.oscillators = [];
      this.resumes = 0;
      this.closes = 0;
      instances.push(this);
    }
    _param(val = 0) {
      return {
        value: val,
        values: [],
        targets: [],
        setValueAtTime(v, t) {
          if (!Number.isFinite(v) || !Number.isFinite(t)) throw new TypeError("non-finite AudioParam");
          this.value = v;
          this.values.push([v, t]);
        },
        setTargetAtTime(v, t, tc) {
          if (!Number.isFinite(v) || !Number.isFinite(t) || !Number.isFinite(tc)) throw new TypeError("non-finite AudioParam");
          this.value = v;
          this.targets.push([v, t, tc]);
        },
      };
    }
    createGain() {
      if (fail_create_gain) throw new Error("gain init failed");
      return { gain: this._param(1), connected: [], disconnected: 0, connect(x) { this.connected.push(x); }, disconnect() { this.disconnected++; } };
    }
    createOscillator() {
      const osc = {
        type: "sine",
        frequency: this._param(440),
        started: 0,
        stopped: 0,
        disconnected: 0,
        connect() {},
        disconnect() { this.disconnected++; },
        start() { this.started++; },
        stop() { this.stopped++; },
      };
      this.oscillators.push(osc);
      return osc;
    }
    createBiquadFilter() {
      return { type: "lowpass", Q: { value: 1 }, frequency: this._param(350), connect() {}, disconnect() {} };
    }
    createStereoPanner() {
      return { pan: this._param(0), connect() {}, disconnect() {} };
    }
    resume() {
      this.resumes++;
      this.state = "running";
      return Promise.resolve();
    }
    close() {
      this.closes++;
      this.state = "closed";
      return reject_close ? Promise.reject(new Error("close failed")) : Promise.resolve();
    }
  }
  return { MockAudioContext, instances };
}

describe("Pillar 5: folly-world WASM host, LOD rings, optics & spatial acoustics", () => {
  test("coordinate regions transition cleanly across LOD 0/1/2/Culled with VRAM coupling", () => {
    const occluded = [];
    const changes = [];
    const fake_vram = {
      pressure: WORLD_PRESSURE.NONE,
      set_zone_occluded(id, state) { occluded.push([id, state]); },
    };
    const world = create_world_host({ vram: fake_vram, on_lod_change: (c) => changes.push(c), AudioContext: undefined });

    expect(world.set_camera({ position: [0, 0, 0], target: [0, 0, -10] })).toBe(true);
    expect(world.register_region({ id: 1, center: [0, 0, -5], radius: 2, lod0: 15, lod1: 60, lod2: 200, voice: { base_hz: 110 } })).toBe(true);
    expect(world.register_region({ id: 2, center: [0, 0, -40], radius: 4, lod0: 15, lod1: 60, lod2: 200, voice: { base_hz: 165 } })).toBe(true);
    expect(world.register_region({ id: 3, center: [0, 0, -120], radius: 5, lod0: 15, lod1: 60, lod2: 200 })).toBe(true);
    expect(world.set_active_region(1)).toBe(true);

    const first = world.tick(0);
    expect(first.length).toBe(3);
    expect(changes).toEqual(first);
    expect(world.region_lod(1)).toBe(WORLD_LOD.ACTIVE);
    expect(world.region_lod(2)).toBe(WORLD_LOD.ADJACENT);
    expect(world.region_lod(3)).toBe(WORLD_LOD.LANDMARK);
    expect(occluded).toContainEqual([1, false]);
    expect(occluded).toContainEqual([2, true]);

    fake_vram.pressure = WORLD_PRESSURE.MODERATE;
    const demoted = world.tick(16);
    expect(demoted).toEqual([{ id: 3, prev: WORLD_LOD.LANDMARK, next: WORLD_LOD.CULLED }]);
    expect(world.region_lod(1)).toBe(WORLD_LOD.ACTIVE);
    world.dispose();
  });

  test("camera flight, portal jump, fog clock and depth projection respect reduced motion", () => {
    const world = create_world_host({ AudioContext: undefined });
    world.set_camera({ position: [0, 0, 0], target: [0, 0, -10] });
    expect(world.fly_to({ position: [100, 0, 0], target: [100, 0, -10], duration_ms: 400, travel_kind: WORLD_TRAVEL.FLIGHT, now_ms: 0 })).toBe(true);
    world.tick(100);
    expect(world.travel_progress()).toBeGreaterThan(0);
    expect(world.travel_progress()).toBeLessThan(1);
    world.tick(200, { reduced_motion: true });
    expect(world.travel_progress()).toBe(1);
    expect(world.camera()[0]).toBeCloseTo(100, 3);

    // Portal jump snaps immediately even when reduced_motion is false
    expect(world.fly_to({ position: [-50, 10, 0], target: [-50, 10, -10], duration_ms: 800, travel_kind: WORLD_TRAVEL.PORTAL, now_ms: 300 })).toBe(true);
    expect(world.travel_kind()).toBe(WORLD_TRAVEL.PORTAL);
    expect(world.travel_progress()).toBe(1);
    expect(world.camera()[0]).toBeCloseTo(-50, 3);

    // Continuous fog never freezes at 7s
    let fog;
    for (let i = 0; i <= 90; i++) fog = world.fog_step(i * 100);
    expect(fog.time).toBeGreaterThan(8.5);
    expect(fog.reveal).toBe(1);
    world.fog_reset();
    expect(world.fog_step(0).time).toBe(0);

    const depth_still = world.depth_project({ depth: 96, padding: 48, inner: 0.5, pointer: [1, 0], reduced_motion: true });
    expect(Object.is(depth_still.dx, 0)).toBe(true);
    expect(Object.is(depth_still.dy, 0)).toBe(true);
    world.dispose();
  });

  test("Gaussian (#10) and Bokeh (#11) optics plans normalize weights and sanitize invalid inputs", () => {
    const world = create_world_host({ AudioContext: undefined });
    const g = world.gaussian_plan(28, 1920, 1080, 0);
    expect(g.downsample).toBeGreaterThanOrEqual(2);
    expect(g.tap_count).toBeGreaterThanOrEqual(2);
    const weight_sum = g.taps[0].weight + g.taps.slice(1).reduce((s, t) => s + 2 * t.weight, 0);
    expect(weight_sum).toBeCloseTo(1.0, 4);
    expect(gaussian_chain_sizes(1920, 1080, g.downsample).length).toBe(g.downsample + 1);
    expect(gaussian_chain_sizes(NaN, -5, NaN)).toEqual([[1, 1]]);

    const u = gaussian_uniforms(g, 480, 270, "x");
    expect(u.axis[0]).toBeCloseTo(1 / 480, 6);
    expect(u.axis[2]).toBe(g.tap_count);
    const empty_u = gaussian_uniforms({ taps: [] }, NaN, Infinity, "y");
    expect(empty_u.axis).toEqual([0, 1, 1, 0]);
    expect(empty_u.taps[0]).toEqual([0, 1, 0, 0]);
    expect(GAUSSIAN_SHADER).toBeTruthy();

    const b0 = world.bokeh_plan({ focus_dist: 30, aperture: 0.5, max_blur_px: 18, budget_level: 0 });
    const b2 = world.bokeh_plan({ focus_dist: 30, aperture: 0.5, max_blur_px: 18, budget_level: 2 });
    expect(b0.sample_count).toBeGreaterThan(b2.sample_count);
    const bu = bokeh_uniforms({ focus_dist: NaN, aperture: -2, max_coc: NaN, sample_count: 2, highlight_gain: -5, near_scale: -1 }, NaN, 0);
    expect(bu.lens).toEqual([1, 1, 10, 0]);
    expect(bu.quality).toEqual([0, 16, 1.6, 1.15]);
    expect(BOKEH_SHADER).toBeTruthy();
    world.dispose();
  });

  test("tick isolates throwing/reentrant callbacks and guards disposal & invalid/negative inputs", () => {
    const occluded = [];
    let calls = 0;
    const world = create_world_host({
      AudioContext: undefined,
      vram: { pressure: -1, set_zone_occluded(id, state) { occluded.push([id, state]); } },
      on_lod_change() {
        calls++;
        // Reentrant tick must no-op cleanly
        expect(world.tick(50)).toEqual([]);
        if (calls === 1) throw new Error("listener boom");
      },
    });

    expect(world.register_region({ id: -1 })).toBe(false);
    expect(world.register_region({ id: 2 ** 32 + 1 })).toBe(false);
    expect(world.register_region()).toBe(false);
    expect(world.set_camera({ position: null })).toBe(false);
    expect(world.fly_to({ position: [0, 0, 0] })).toBe(false);

    world.set_camera({ position: [0, 0, 0], target: [0, 0, -10] });
    world.register_region({ id: 1, center: [0, 0, -5], radius: 2, lod0: 15, lod1: 60, lod2: 200 });
    world.register_region({ id: 2, center: [0, 0, -40], radius: 4, lod0: 15, lod1: 60, lod2: 200 });
    world.register_region({ id: 3, center: [0, 0, -120], radius: 5, lod0: 15, lod1: 60, lod2: 200 });

    // Negative vram.pressure (-1) must clamp to 0 (NONE), NOT wrap to u32::MAX (CRITICAL)!
    expect(() => world.tick(0)).toThrow("listener boom");
    // All 3 VRAM syncs still completed despite listener throw on transition #1!
    expect(occluded.length).toBe(3);
    expect(world.region_lod(3)).toBe(WORLD_LOD.LANDMARK);
    expect(world.tick(NaN)).toEqual([]);

    world.dispose();
    expect(world.gaussian_plan(10, 100, 100)).toBeNull();
    expect(world.bokeh_plan()).toBeNull();
    expect(world.camera()).toBeNull();
    expect(world.fog_step(10)).toBeNull();
    expect(world.tick(10)).toEqual([]);
    expect(world.register_region({ id: 9 })).toBe(false);
  });

  test("spatial acoustics manages WebAudio lifecycle, voice retirement, high u32 IDs & init failures", () => {
    // Init failure closes leaked AudioContext
    const failMock = make_mock_audio_context({ fail_create_gain: true });
    const bad = create_world_host({ AudioContext: failMock.MockAudioContext });
    expect(bad.acoustics.unlock()).toBe(false);
    expect(failMock.instances[0].closes).toBe(1);
    bad.dispose();

    // Full WebAudio lifecycle with suspended->running resume, retirement, high u32 IDs, rejecting close()
    const { MockAudioContext, instances } = make_mock_audio_context({ initial_state: "suspended", reject_close: true });
    const world = create_world_host({ AudioContext: MockAudioContext });
    const hi_id = 16_777_217;
    world.set_camera({ position: [0, 0, 0], target: [0, 0, -10] });
    world.register_region({ id: hi_id, center: [15, 0, -10], radius: 2, lod0: 30, lod1: 90, lod2: 200, voice: { base_hz: 110 } });
    world.register_region({ id: 2, center: [0, 0, 900], radius: 2, lod0: 30, lod1: 90, lod2: 200, voice: { base_hz: 220 } });

    expect(world.acoustics.unlock()).toBe(true);
    const ctx = instances[0];
    expect(world.acoustics.unlocked).toBe(true);

    // Re-unlocking when suspended calls resume() again
    ctx.state = "suspended";
    expect(world.acoustics.unlock()).toBe(true);
    expect(ctx.resumes).toBe(2);

    world.tick(0);
    expect(world.acoustics.active_voice_nodes).toBe(1);
    // Initial pitch set via setValueAtTime (no 440Hz glide)
    expect(ctx.oscillators[0].frequency.values[0][0]).toBeCloseTo(110, 3);

    // Muting adjusts master gain cleanly
    world.acoustics.set_muted(true);
    expect(world.acoustics.muted).toBe(true);
    world.acoustics.set_muted(false);

    // Removing region fades voice and retires oscillators after 1.1s (zero zombie leak!)
    expect(world.remove_region(hi_id)).toBe(true);
    ctx.currentTime = 1.0;
    world.tick(1000);
    expect(world.acoustics.active_voice_nodes).toBe(1);
    ctx.currentTime = 2.2;
    world.tick(2200);
    expect(world.acoustics.active_voice_nodes).toBe(0);
    expect(ctx.oscillators[0].stopped).toBe(1);
    expect(ctx.oscillators[1].stopped).toBe(1);

    // Closed AudioContext recovery clears stale voices and spawns fresh oscillators on new context
    const hi_id_2 = 16_777_216;
    world.register_region({ id: hi_id_2, center: [10, 0, -10], radius: 2, lod0: 30, lod1: 90, lod2: 200, voice: { base_hz: 110 } });
    world.register_region({ id: hi_id, center: [10, 0, -10], radius: 2, lod0: 30, lod1: 90, lod2: 200, voice: { base_hz: 110 } });
    world.tick(2300);
    const ids = world.acoustics.step(2300, false).map((v) => v.region_id);
    expect(ids).toEqual([hi_id_2, hi_id]);
    expect(world.acoustics.active_voice_nodes).toBe(2);

    ctx.state = "closed";
    expect(world.acoustics.unlock()).toBe(true);
    expect(instances.length).toBe(2);
    expect(world.acoustics.active_voice_nodes).toBe(0);
    world.tick(2400);
    expect(world.acoustics.active_voice_nodes).toBe(2);
    expect(instances[1].oscillators.length).toBe(4);

    // Rejecting close() on dispose does not cause unhandled rejection
    world.dispose();
    expect(instances[1].closes).toBe(1);
  });
});
