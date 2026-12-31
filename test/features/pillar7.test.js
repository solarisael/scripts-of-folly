import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  load_spatial_engine,
  spatial_engine,
  SPATIAL_CONSTELLATION,
  SPATIAL_CRUMB,
  SPATIAL_MOTH,
} from "../../src/spatial/wasm.js";

describe("Pillar 7: lazy folly-spatial WASM", () => {
  test("stays strictly outside the core inline folly-engine bundle", () => {
    const engine_js = readFileSync(resolve(import.meta.dir, "../../src/engine/index.js"), "utf8");
    const core_wasm = readFileSync(resolve(import.meta.dir, "../../src/engine/wasm.generated.js"), "utf8");
    expect(engine_js).not.toContain("folly_spatial");
    expect(engine_js).not.toContain("spatial/wasm");
    expect(core_wasm).not.toContain("spatial_crumbs_cut");
  });

  test("Van Wijk & Nuij zoom flight handles concurrent handles, cancellation, and partial bounds", () => {
    const spatial = load_spatial_engine();
    const f1 = spatial.plan_zoom({ x: 0, y: 0, z: -60 }, { x: 180, y: -90, z: -15 }, 1.25, 0);
    const f2 = spatial.plan_zoom({ x: 500, y: 500, z: -20 }, { x: 600, y: 600, z: -5 }, 1, 0);
    expect(f1.duration).toBeGreaterThan(500);
    expect(f2.duration).toBeGreaterThan(100);
    // Concurrent handle safety: f1.at() must NOT be corrupted by f2 or invalid plan calls
    const bad = spatial.plan_zoom(null, null, NaN, 0);
    expect(bad.duration).toBe(0);
    expect(bad.at(0.5)).toBeNull();
    const s1 = f1.at(0);
    const m1 = f1.at(0.5);
    const e1 = f1.at(1);
    expect(s1.x).toBeCloseTo(0, 6);
    expect(s1.z).toBeCloseTo(-60, 6);
    expect(e1.x).toBeCloseTo(180, 5);
    expect(e1.y).toBeCloseTo(-90, 5);
    expect(e1.z).toBeCloseTo(-15, 5);
    expect(m1.z).toBeLessThan(-60);
    expect(f2.at(1).x).toBeCloseTo(600, 5);

    // Near-degenerate lateral pan cancellation stress
    const tiny = spatial.plan_zoom({ x: 0, y: 0, z: -500 }, { x: 2e-6, y: 0, z: -5 }, 1, 0);
    expect(tiny.at(0).x).toBeCloseTo(0, 10);
    expect(tiny.at(1).x).toBeCloseTo(2e-6, 10);
    expect(tiny.at(1).z).toBeCloseTo(-5, 6);

    // Pure zoom (zero lateral motion)
    const pure = spatial.plan_zoom({ x: 10, y: 20, z: -80 }, { x: 10, y: 20, z: -10 }, 1, 0);
    expect(pure.at(1).z).toBeCloseTo(-10, 6);

    // Partial bounds & full bounds camera clamping
    expect(spatial.clamp_camera({ x: 50, y: 10, z: -100 }, { min_z: -80, max_z: -5 }))
      .toEqual({ x: 50, y: 10, z: -80 });
    expect(spatial.clamp_camera({ x: 50, y: 10, z: -100 }, { min_x: NaN })).toBeNull();
    expect(spatial.clamp_camera({ x: 50, y: 10, z: -100 }, { min_x: Infinity, max_x: Infinity })).toBeNull();
    expect(spatial.depth_share(-30, 0, -20)).toBeCloseTo(1, 5);
    expect(spatial.depth_share(-60, 0, -20)).toBeCloseTo(0, 5);
    expect(spatial.label_share(0.75)).toBeCloseTo(0.5, 5);
  });

  test("28-slot label placement sorts priority, preserves u32::MAX IDs, avoids obstacles, and is null-safe", () => {
    const spatial = load_spatial_engine();
    expect(SPATIAL_CONSTELLATION.SLOTS).toBe(28);
    expect(spatial.solve_labels(null)).toEqual([]);
    expect(spatial.solve_labels({ obstacles: null, candidates: [null] })).toEqual([]);

    const obs = { x0: 410, y0: 270, x1: 530, y1: 315 };
    // Intentionally unsorted priorities + high u32 IDs (> 2^24 and 0xffffffff)
    const placed = spatial.solve_labels({
      stage_w: 1000,
      stage_h: 700,
      gap: 6,
      pad: 8,
      obstacles: [obs],
      candidates: [
        { id: 2, anchor_x: 400, anchor_y: 300, width: 90, height: 22, priority: 5, group_id: 7 },
        { id: 0xffffffff, anchor_x: 400, anchor_y: 300, width: 90, height: 22, priority: 10, group_id: 7 },
        { id: 16_777_217, anchor_x: 400, anchor_y: 300, width: 90, height: 22, priority: 8, group_id: 8 },
      ],
    });
    expect(placed.length).toBe(2);
    expect(placed[0].id).toBe(0xffffffff);
    expect(placed[1].id).toBe(16_777_217);
    expect(placed[0].slot).not.toBe(0);
    for (const p of placed) {
      const hits_obs = p.x0 < obs.x1 + 6 && p.x1 + 6 > obs.x0 && p.y0 < obs.y1 + 6 && p.y1 + 6 > obs.y0;
      expect(hits_obs).toBe(false);
    }
    const [a, b] = placed;
    expect(a.x0 < b.x1 + 6 && a.x1 + 6 > b.x0 && a.y0 < b.y1 + 6 && a.y1 + 6 > b.y0).toBe(false);

    // Hysteresis keeps previous slot when unobstructed
    const kept = spatial.solve_labels({
      stage_w: 1000,
      stage_h: 700,
      candidates: [
        { id: 0xffffffff, anchor_x: 400, anchor_y: 300, width: 90, height: 22, priority: 10, prev_slot: a.slot },
      ],
    });
    expect(kept[0].slot).toBe(a.slot);
  });

  test("side-menu 36-moth/6-mote flock seeding, rebinding, null safety, and canvas span", () => {
    const spatial = load_spatial_engine();
    expect(SPATIAL_MOTH.COUNT).toBe(36);
    expect(SPATIAL_MOTH.NARROW).toBe(24);
    expect(SPATIAL_MOTH.MOTES).toBe(6);
    expect(spatial.rebind_moths(null)).toBeNull();
    expect(spatial.visible_moths(700)).toBe(24);
    expect(spatial.visible_moths(701)).toBe(36);

    const data = spatial.seed_moths({
      seed: 1337,
      near_water: 0.2,
      far_water: 0.8,
      near_idx: 2,
      near_cnt: 4,
      far_idx: 10,
      far_cnt: 4,
      mote_idx: 20,
      mote_cnt: 2,
    });
    expect(data.length).toBe(42 * 16);
    const rebound = spatial.rebind_moths({
      near_idx: 102,
      near_cnt: 5,
      far_idx: 110,
      far_cnt: 5,
      mote_idx: 120,
      mote_cnt: 3,
    });
    expect(rebound[0]).toBe(data[0]);
    expect(rebound[4]).toBe(110);
    expect(rebound[24 * 16 + 4]).toBe(102);
    expect(rebound[36 * 16 + 4]).toBe(120);
    expect(spatial.assembly_duration(2, 10)).toBeCloseTo(0.76 + 0.07 + 0.09, 6);
    expect(spatial.canvas_span(100.4, 300.6, 0, 300.7)).toEqual({ top: 100, height: 201 });
    expect(spatial.canvas_span(5e9, 5e9 + 100, 0, 6e9)).toEqual({ top: 0, height: 0 });
  });

  test("About portrait hull, Uint8ClampedArray, >64KiB memory.grow, stale clear, breath, and crumbs", () => {
    const spatial = load_spatial_engine();
    expect(SPATIAL_CRUMB.SIZE).toBe(2);
    expect(spatial_engine()).toBe(spatial_engine());

    // Uint8ClampedArray (like real Canvas ImageData.data) + exact boundary check
    const rgba = new Uint8ClampedArray(16 * 16 * 4);
    for (let y = 4; y < 12; y++) {
      for (let x = 6; x < 10; x++) {
        const at = (y * 16 + x) * 4;
        rgba[at] = 180;
        rgba[at + 1] = 140;
        rgba[at + 2] = 80;
        rgba[at + 3] = 255;
      }
    }
    expect(spatial.build_portrait_hull(rgba, 16, 16, 20)).toBe(8);
    expect(spatial.portrait_slot("left", 1000, 400, 100, 200, 200, 160, 20, 50, 24).blocked).toBe(true);
    // Exact upper row boundary [130, 150) strictly above opaque rows [150, 250) must NOT block
    expect(spatial.portrait_slot("left", 1000, 400, 100, 200, 200, 130, 20, 50, 24).blocked).toBe(false);

    // Failed build_portrait_hull clears stale state instead of leaking old hull!
    expect(spatial.build_portrait_hull([1, 2, 3, 4], 1, 1, 20)).toBe(0);
    expect(spatial.portrait_slot("left", 1000, 400, 100, 200, 200, 160, 20, 50, 24).blocked).toBe(false);

    // Large >64 KiB upload forces WebAssembly.Memory.grow without detachment bugs
    const big = new Uint8ClampedArray(200 * 200 * 4);
    for (let i = 0; i < big.length; i += 4) {
      big[i] = 90; big[i + 1] = 120; big[i + 2] = 200; big[i + 3] = 255;
    }
    expect(spatial.build_portrait_hull(big, 200, 200, 20)).toBe(200);

    // Breath thirds quantization & Symbol/huge-number safety
    const seen = new Set();
    for (let t = 0; t <= 20_000; t += 500) {
      const b = spatial.breath_at(t, 0);
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThanOrEqual(1);
      expect(Math.abs(b * 3 - Math.round(b * 3))).toBeLessThan(1e-9);
      seen.add(Math.round(b * 3));
    }
    expect(seen.size).toBeGreaterThanOrEqual(3);
    expect(Number.isFinite(spatial.breath_at(Symbol("bad"), 0))).toBe(true);
    expect(Number.isFinite(spatial.breath_at(1e308, 1.797e308))).toBe(true);

    // Crumbs cut, total, step invariants, and stale clear on failed cut
    const count = spatial.cut_crumbs(rgba, 16, 16, {
      ink_detail: 1,
      seam_x: 8,
      seam_half: 4,
      sheet_h: 16,
      speed: 0.2,
      seed: 9,
    });
    expect(count).toBe(8);
    expect(spatial.crumbs_total()).toBe(8);
    const frame = spatial.step_crumbs(220);
    expect(frame.count).toBeGreaterThan(0);
    expect(frame.positions.length).toBe(frame.count * 3);
    expect(frame.colors.length).toBe(frame.count);
    for (let i = 0; i < frame.count; i++) {
      expect(Number.isFinite(frame.positions[i * 3])).toBe(true);
      expect(Number.isFinite(frame.positions[i * 3 + 1])).toBe(true);
      expect(frame.positions[i * 3 + 2]).toBeGreaterThan(0);
      expect(frame.positions[i * 3 + 2]).toBeLessThanOrEqual(1);
    }
    expect(frame.colors[0]).toBe((180 << 16) | (140 << 8) | 80);
    expect(spatial.step_crumbs(10_000).count).toBe(0);
    expect(spatial.cut_crumbs(null, 0, 0, null)).toBe(0);
    expect(spatial.crumbs_total()).toBe(0);
  });
});
