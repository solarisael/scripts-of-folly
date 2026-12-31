import { describe, expect, test } from "bun:test";
import { create_world_host, WORLD_LOD, WORLD_PRESSURE, WORLD_TRAVEL } from "../../src/world/index.js";
import { BOKEH_SHADER, GAUSSIAN_SHADER, bokeh_uniforms, gaussian_chain_sizes, gaussian_uniforms } from "../../src/scene/optics.js";

describe("Pillar 5: folly-world WASM host, LOD rings, optics & spatial acoustics", () => {
  test("coordinate regions transition cleanly across LOD 0/1/2/Culled with VRAM coupling", () => {
    const occluded = [];
    const changes = [];
    const fake_vram = {
      pressure: WORLD_PRESSURE.NONE,
      set_zone_occluded(id, state) { occluded.push([id, state]); },
    };
    const world = create_world_host({ vram: fake_vram, on_lod_change: (c) => changes.push(c) });

    expect(world.set_camera({ position: [0, 0, 0], target: [0, 0, -10] })).toBe(true);
    expect(world.register_region({ id: 1, center: [0, 0, -5], radius: 2, lod0: 15, lod1: 60, lod2: 200, voice: { base_hz: 110 } })).toBe(true);
    expect(world.register_region({ id: 2, center: [0, 0, -40], radius: 4, lod0: 15, lod1: 60, lod2: 200, voice: { base_hz: 165 } })).toBe(true);
    expect(world.register_region({ id: 3, center: [0, 0, -120], radius: 5, lod0: 15, lod1: 60, lod2: 200 })).toBe(true);
    expect(world.set_active_region(1)).toBe(true);

    const first = world.tick(0);
    expect(first.length).toBe(3);
    expect(world.region_lod(1)).toBe(WORLD_LOD.ACTIVE);
    expect(world.region_lod(2)).toBe(WORLD_LOD.ADJACENT);
    expect(world.region_lod(3)).toBe(WORLD_LOD.LANDMARK);
    expect(occluded).toContainEqual([1, false]);
    expect(occluded).toContainEqual([2, true]);

    // Pressure demotes landmark 3, never active 1
    fake_vram.pressure = WORLD_PRESSURE.MODERATE;
    const demoted = world.tick(16);
    expect(demoted).toEqual([{ id: 3, prev: WORLD_LOD.LANDMARK, next: WORLD_LOD.CULLED }]);
    expect(world.region_lod(1)).toBe(WORLD_LOD.ACTIVE);
    world.dispose();
  });

  test("camera flight, portal jump, fog clock and depth projection respect reduced motion", () => {
    const world = create_world_host();
    world.set_camera({ position: [0, 0, 0], target: [0, 0, -10] });
    world.fly_to({ position: [100, 0, 0], target: [100, 0, -10], duration_ms: 400, travel_kind: WORLD_TRAVEL.FLIGHT, now_ms: 0 });
    world.tick(100);
    expect(world.travel_progress()).toBeGreaterThan(0);
    expect(world.travel_progress()).toBeLessThan(1);
    world.tick(200, { reduced_motion: true });
    expect(world.travel_progress()).toBe(1);
    expect(world.camera()[0]).toBeCloseTo(100, 3);

    // Continuous fog never freezes at 7s
    let fog;
    for (let i = 0; i <= 90; i++) fog = world.fog_step(i * 100);
    expect(fog.time).toBeGreaterThan(8.5);
    expect(fog.reveal).toBe(1);

    const depth_still = world.depth_project({ depth: 96, padding: 48, inner: 0.5, pointer: [1, 0], reduced_motion: true });
    expect(depth_still.dx).toBe(0);
    expect(depth_still.dy).toBe(0);
    world.dispose();
  });

  test("Gaussian (#10) and Bokeh (#11) optics plans and uniform packers stay valid and normalized", () => {
    const world = create_world_host();
    const g = world.gaussian_plan(28, 1920, 1080, 0);
    expect(g.downsample).toBeGreaterThanOrEqual(2);
    expect(g.tap_count).toBeGreaterThanOrEqual(2);
    expect(gaussian_chain_sizes(1920, 1080, g.downsample).length).toBe(g.downsample + 1);

    const u = gaussian_uniforms(g, 480, 270, "x");
    expect(u.axis[0]).toBeCloseTo(1 / 480, 6);
    expect(u.axis[2]).toBe(g.tap_count);
    expect(GAUSSIAN_SHADER).toBeTruthy();

    const b0 = world.bokeh_plan({ focus_dist: 30, aperture: 0.05, max_blur_px: 18, budget_level: 0 });
    const b2 = world.bokeh_plan({ focus_dist: 30, aperture: 0.05, max_blur_px: 18, budget_level: 2 });
    expect(b0.sample_count).toBeGreaterThan(b2.sample_count);
    const bu = bokeh_uniforms(b0, 1920, 1080);
    expect(bu.lens[2]).toBe(30);
    expect(bu.quality[1]).toBe(b0.sample_count);
    expect(BOKEH_SHADER).toBeTruthy();
    world.dispose();
  });

  test("spatial acoustics mixes only non-culled voices and handles missing WebAudio gracefully", () => {
    const world = create_world_host({ AudioContext: undefined });
    expect(world.acoustics.unlock()).toBe(false);
    world.set_camera({ position: [0, 0, 0], target: [0, 0, -10] });
    world.register_region({ id: 1, center: [15, 0, -10], radius: 2, lod0: 30, lod1: 90, lod2: 200, voice: { base_hz: 110 } });
    world.register_region({ id: 2, center: [0, 0, 900], radius: 2, lod0: 30, lod1: 90, lod2: 200, voice: { base_hz: 220 } });
    world.tick(0);

    const voices = world.acoustics.step(1000, false);
    expect(voices.length).toBe(1);
    expect(voices[0].region_id).toBe(1);
    expect(voices[0].pan).toBeGreaterThan(0);

    const calm = world.acoustics.step(1000, true);
    expect(calm[0].breath).toBe(0.5);
    world.dispose();
  });
});
