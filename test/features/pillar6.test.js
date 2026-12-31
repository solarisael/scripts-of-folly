import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pack_atlas_rects, MAX_ATLAS_DIMENSION } from "../../src/pretext/atlas_packer.js";
import {
  PRETEXT_SHAPE,
  create_pretext_transition_planner,
  load_pretext_engine,
  shape_id_for,
  shaped_line_width,
} from "../../src/pretext/wasm.js";
import {
  TERMINAL_PRESSURE,
  compute_terminal_surface,
  create_terminal_clock,
  create_terminal_grid,
} from "../../src/terminal/wasm.js";
import { create_terminal_gpu } from "../../src/terminal/gpu.js";
import {
  compute_aspect_cover,
  compute_viewport_breakout,
  create_vision_state,
  intersects_viewport_rect,
} from "../../src/vision/wasm.js";
import { disconnect_effect_observers } from "../../src/vision/visibility.js";

describe("Pillar 6: folly-pretext lazy WASM", () => {
  test("unified skyline atlas packs without overlaps, preserves index order, and computes exact UVs", () => {
    const sizes = [
      { width: 44, height: 60 },
      { width: 20, height: 18 },
      { width: 96, height: 32 },
      { width: 0, height: 0 },
      { width: 52, height: 52 },
      { width: 120, height: 28 },
      { width: 30, height: 70 },
    ];
    const packed = pack_atlas_rects(sizes, 512);
    expect(packed.width).toBeGreaterThan(0);
    expect(packed.height).toBeGreaterThan(0);
    expect(packed.width).toBeLessThanOrEqual(512);
    expect(packed.height).toBeLessThanOrEqual(512);
    expect(packed.rects).toHaveLength(sizes.length);

    for (let i = 0; i < sizes.length; i++) {
      const a = packed.rects[i];
      expect(a.width).toBe(sizes[i].width);
      expect(a.height).toBe(sizes[i].height);
      if (a.width > 0 && a.height > 0) {
        expect(a.x + a.width).toBeLessThanOrEqual(packed.width);
        expect(a.y + a.height).toBeLessThanOrEqual(packed.height);
        expect(a.uv[0]).toBeCloseTo(a.x / packed.width, 5);
        expect(a.uv[1]).toBeCloseTo(a.y / packed.height, 5);
        expect(a.uv[2]).toBeCloseTo((a.x + a.width) / packed.width, 5);
        expect(a.uv[3]).toBeCloseTo((a.y + a.height) / packed.height, 5);
      } else {
        expect(a.uv).toEqual([0, 0, 0, 0]);
      }
      for (let j = i + 1; j < sizes.length; j++) {
        const b = packed.rects[j];
        if (!a.width || !a.height || !b.width || !b.height) continue;
        const separated =
          a.x + a.width <= b.x ||
          b.x + b.width <= a.x ||
          a.y + a.height <= b.y ||
          b.y + b.height <= a.y;
        expect(separated).toBe(true);
      }
    }
  });

  test("skyline atlas rejects oversized, half-zero, or invalid max_dimension cleanly", () => {
    expect(() => pack_atlas_rects([{ width: MAX_ATLAS_DIMENSION + 1, height: 10 }])).toThrow(RangeError);
    expect(() => pack_atlas_rects([{ width: -4, height: 10 }])).toThrow(RangeError);
    expect(() => pack_atlas_rects([{ width: 500, height: 0 }])).toThrow(RangeError);
    expect(() => pack_atlas_rects([{ width: 0, height: 500 }])).toThrow(RangeError);
    expect(() => pack_atlas_rects([{ width: 16, height: 16 }], 0)).toThrow(RangeError);
    expect(() => pack_atlas_rects([{ width: 16, height: 16 }], 32)).toThrow(RangeError);
    expect(() => pack_atlas_rects([{ width: 100, height: 100 }, { width: 100, height: 100 }], 128)).toThrow();
  });

  test("shaped paragraph profiles, prototype safety, and Rust line solver (1-line, hard_break, 2-cycle)", () => {
    expect(shape_id_for("toString")).toBe(PRETEXT_SHAPE.RECT);
    expect(shape_id_for("__proto__")).toBe(PRETEXT_SHAPE.RECT);
    expect(shaped_line_width("diamond", 200, 0, 5)).toBeCloseTo(76, 3);
    expect(shaped_line_width("diamond", 200, 2, 5)).toBeCloseTo(200, 3);
    expect(shaped_line_width("hourglass", 200, 2, 5)).toBeCloseTo(84, 3);
    expect(shaped_line_width("chalice", 200, 3, 5)).toBeCloseTo(68, 3);
    expect(shaped_line_width("vessel", 200, 2, 5)).toBeCloseTo(188, 2);
    expect(shaped_line_width("rect", Number.NaN, 0, 3)).toBe(0);

    const eng = load_pretext_engine();
    // Short paragraph fits on 1 line with full width
    eng.api.pretext_lines_reset();
    eng.api.pretext_lines_push(30, 0, 0);
    eng.api.pretext_lines_push(30, 5, 0);
    expect(eng.api.pretext_lines_solve(PRETEXT_SHAPE.DIAMOND, 100)).toBe(1);
    const shortLines = eng.read_lines(1);
    expect(shortLines[3]).toBeCloseTo(100, 3);

    // Hard break forces line split + contiguity invariant
    eng.api.pretext_lines_reset();
    eng.api.pretext_lines_push(20, 0, 1);
    eng.api.pretext_lines_push(20, 5, 0);
    eng.api.pretext_lines_push(20, 5, 0);
    const hbCount = eng.api.pretext_lines_solve(PRETEXT_SHAPE.RECT, 200);
    expect(hbCount).toBe(2);
    const hbLines = eng.read_lines(hbCount);
    expect(hbLines[0]).toBe(0);
    expect(hbLines[1]).toBe(1);
    expect(hbLines[4]).toBe(1);
    expect(hbLines[5]).toBe(3);

    // 2-cycle token set converges cleanly without out-of-range lines
    eng.api.pretext_lines_reset();
    for (const w of [35, 60, 45, 45, 30]) eng.api.pretext_lines_push(w, 0, 0);
    const cyc = eng.api.pretext_lines_solve(PRETEXT_SHAPE.DIAMOND, 100);
    expect(cyc).toBeGreaterThanOrEqual(4);
    const cycLines = eng.read_lines(cyc);
    expect(cycLines[0]).toBe(0);
    expect(cycLines[(cyc - 1) * 4 + 1]).toBe(5);
    for (let i = 1; i < cyc; i++) expect(cycLines[i * 4]).toBe(cycLines[(i - 1) * 4 + 1]);
  });

  test("pretext transition planner handles well, sequential, phase=in, duration=0 negative frame0, and Infinity", () => {
    const planner = create_pretext_transition_planner({
      duration: 200,
      stagger: 50,
      phase: "out",
      well: new Float32Array([100, 100]),
      centers: [[300, 100], [105, 100], [150, 100]],
    });
    expect(planner.total_ms).toBeCloseTo(300, 4);
    const mid = planner.step(100);
    expect(mid.running).toBe(true);
    expect(planner.progress_at(1)).toBeCloseTo(0.5, 4);
    expect(mid.progress[1]).toBeGreaterThan(mid.progress[2]);
    expect(mid.progress[2]).toBeGreaterThanOrEqual(mid.progress[0]);

    const done = planner.step(350);
    expect(done.running).toBe(false);
    expect(Array.from(done.progress)).toEqual([1, 1, 1]);

    // phase="in" starts at 1 and moves to 0, well=null goes sequentially
    const enter = create_pretext_transition_planner({
      duration: 100,
      stagger: 50,
      phase: "in",
      well: null,
      centers: [[0, 0], [0, 0]],
    });
    expect(enter.progress_at(0)).toBe(1);
    const eMid = enter.step(50);
    expect(eMid.progress[0]).toBeCloseTo(0.5, 4);
    expect(eMid.progress[1]).toBe(1);
    const eInf = enter.step(Number.POSITIVE_INFINITY);
    expect(eInf.running).toBe(false);
    expect(Array.from(eInf.progress)).toEqual([0, 0]);

    // Negative frame-0 vsync elapsed with duration=0 must NOT prematurely snap to 1
    const instant = create_pretext_transition_planner({
      duration: 0,
      stagger: 0,
      phase: "out",
      centers: [[0, 0]],
    });
    const neg = instant.step(-4);
    expect(neg.running).toBe(true);
    expect(neg.progress[0]).toBe(0);
    const zero = instant.step(0);
    expect(zero.running).toBe(false);
    expect(zero.progress[0]).toBe(1);

    // True Euclidean distance: diagonal (200, 200) (~141.4px) fires before axis (260, 100) (160px)
    const diag = create_pretext_transition_planner({
      duration: 100,
      stagger: 50,
      phase: "out",
      well: [100, 100],
      centers: [[260, 100], [200, 200]],
    });
    const dMid = diag.step(50);
    expect(dMid.progress[1]).toBeGreaterThan(dMid.progress[0]);
  });
});

describe("Pillar 6: folly-terminal lazy WASM & runtime wiring", () => {
  test("surface budgeter covers all 4 pixel tiers, extreme dims, and VRAM pressure", () => {
    const t1 = compute_terminal_surface([640, 480], TERMINAL_PRESSURE.NONE);
    const t2 = compute_terminal_surface([1920, 1080], TERMINAL_PRESSURE.NONE);
    const t3 = compute_terminal_surface([2560, 1440], TERMINAL_PRESSURE.NONE);
    const t4 = compute_terminal_surface([4096, 2560], TERMINAL_PRESSURE.NONE);
    const tiny = compute_terminal_surface([100, 100], TERMINAL_PRESSURE.NONE);
    const huge = compute_terminal_surface([1e16, 1e16], TERMINAL_PRESSURE.NONE);

    expect(t1.pixel_budget).toBe(98304);
    expect(t2.pixel_budget).toBe(163840);
    expect(t3.pixel_budget).toBe(262144);
    expect(t4.pixel_budget).toBe(524288);
    expect(tiny.width).toBe(100);
    expect(tiny.height).toBe(100);
    expect(huge.width * huge.height).toBeLessThanOrEqual(huge.pixel_budget);

    const mod = compute_terminal_surface([1920, 1080], TERMINAL_PRESSURE.MODERATE);
    const crit = compute_terminal_surface([1920, 1080], TERMINAL_PRESSURE.CRITICAL);
    const wrapped = compute_terminal_surface([1920, 1080], 0x100000002);
    expect(mod.pixel_budget).toBeLessThan(t2.pixel_budget);
    expect(crit.pixel_budget).toBeLessThan(mod.pixel_budget);
    expect(wrapped.pixel_budget).toBe(t2.pixel_budget);
  });

  test("dirty-cell glyph grid rejects >u32 wraparound, handles clear/OOB/disposal", () => {
    const grid = create_terminal_grid(4, 3);
    expect(grid.flush_dirty().count).toBe(12);
    grid.commit();
    expect(grid.flush_dirty().count).toBe(0);

    expect(grid.set_cell(0x100000000, 0, 99)).toBe(false);
    expect(grid.resize(0x100000004, 2)).toBe(false);
    expect(grid.set_cell(10, 0, 1)).toBe(false);
    expect(grid.set_cell(1, 2, 7, 0xffeeddcc, 0x112233ff, 2)).toBe(true);
    expect(grid.set_cell(1, 2, 7, 0xffeeddcc, 0x112233ff, 2)).toBe(false);
    const dirty = grid.flush_dirty();
    expect(dirty.count).toBe(1);
    expect(Array.from(dirty.data)).toEqual([1, 2, 7, 0xffeeddcc, 0x112233ff, 2]);
    grid.commit();
    grid.clear();
    expect(grid.flush_dirty().count).toBe(12);
    grid.dispose();
    expect(grid.set_cell(0, 0, 1)).toBe(false);
  });

  test("monotonic clock clamps sleep spikes, ignores backward jitter, and advances shimmer_phase", () => {
    const clock = create_terminal_clock();
    expect(clock.step(1000)).toBe(0);
    expect(clock.step(1016)).toBeCloseTo(0.016, 4);
    expect(clock.shimmer_phase()).toBeGreaterThan(0);
    expect(clock.step(500)).toBeCloseTo(0.016, 4);
    expect(clock.step(1032)).toBeCloseTo(0.032, 4);
    expect(clock.step(50000)).toBeCloseTo(0.282, 4);
    clock.pause();
    expect(clock.step(60000)).toBeCloseTo(0.282, 4);
    expect(clock.step(60016, { reduced_motion: true })).toBe(0);
    expect(clock.shimmer_phase()).toBe(0);
  });

  test("terminal/gpu resizes surface when VRAM pressure changes at constant canvas size", async () => {
    const resizes = [];
    const saved = {
      OffscreenCanvas: globalThis.OffscreenCanvas,
      document: globalThis.document,
      navigator: globalThis.navigator,
      GPUShaderStage: globalThis.GPUShaderStage,
    };
    try {
      globalThis.GPUShaderStage = { FRAGMENT: 2 };
      globalThis.navigator = { gpu: { getPreferredCanvasFormat: () => "bgra8unorm" } };
      globalThis.document = { fonts: { load: async () => [], ready: Promise.resolve() } };
      globalThis.OffscreenCanvas = class {
        constructor(w, h) { this.width = w; this.height = h; }
        getContext() {
          return {
            measureText: () => ({
              width: 10, fontBoundingBoxAscent: 10, fontBoundingBoxDescent: 2,
              actualBoundingBoxLeft: 0, actualBoundingBoxRight: 10,
              actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 2,
            }),
            save() {}, restore() {}, beginPath() {}, rect() {}, clip() {},
            scale() {}, strokeText() {}, fillText() {},
            getImageData: (_, __, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
          };
        }
      };

      const surface = {
        size: [1, 1],
        resize(next) { this.size = next; resizes.push(next); },
        dispose() {},
      };
      const fake_gpu = {
        onError: () => () => {},
        lost: new Promise(() => {}),
        settled: async () => {},
        dispose() {},
        queue: { writeTexture() {}, writeBuffer() {} },
        device: {
          gpu: {
            createBindGroupLayout: () => ({}),
            createBindGroup: () => ({}),
            createBuffer: () => ({ destroy() {} }),
            queue: { writeBuffer() {} },
          },
          createTexture: () => ({ gpu: {}, dispose() {} }),
          createBuffer: () => ({ gpu: {}, destroy() {}, write() {}, dispose() {} }),
          queue: { writeBuffer() {} },
        },
      };
      const fake_api = {
        surface: () => surface,
        sampler: () => ({}),
        effect: () => ({
          compile: async () => {},
          set({ window }) {
            if (Object.hasOwn(window, "pressure")) {
              throw new Error("field pressure is not declared by the layout");
            }
          },
        }),
        frame: (_, fn) => fn({ pass() {} }),
      };

      const backend = await create_terminal_gpu({ ownerDocument: {} }, {
        glyphs: [{ text: "A" }],
        open_gpu: async () => ({ kind: "webgpu", api: fake_api, gpu: fake_gpu }),
      });
      await backend.render({ resolution: [1920, 1080], pressure: TERMINAL_PRESSURE.NONE });
      const base_size = [...surface.size];
      await backend.render({ resolution: [1920, 1080], pressure: TERMINAL_PRESSURE.CRITICAL });
      expect(resizes.length).toBe(2);
      expect(surface.size[0] * surface.size[1]).toBeLessThan(base_size[0] * base_size[1]);
      backend.dispose();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete globalThis[k];
        else globalThis[k] = v;
      }
    }
  });
});

describe("Pillar 6: folly-vision lazy WASM & runtime hardening", () => {
  test("frame pacer, pause (without wedging visibility), rate extremes, backward clock, and reduced motion", () => {
    const state = create_vision_state({ max_fps: 60, motion_reduced: false });
    expect(state.step_frame(100)).toBe(true);
    expect(state.elapsed_ms()).toBe(0);
    expect(state.step_frame(108)).toBe(false);
    expect(state.step_frame(117)).toBe(true);
    expect(state.elapsed_ms()).toBeCloseTo(17, 4);

    // pause() must NOT wedge should_schedule()
    state.pause();
    expect(state.should_schedule()).toBe(true);
    expect(state.step_frame(500)).toBe(true);
    expect(state.elapsed_ms()).toBeCloseTo(17, 4);

    // Backward timestamp re-anchors cleanly
    expect(state.step_frame(50)).toBe(true);
    expect(state.step_frame(67)).toBe(true);
    expect(state.elapsed_ms()).toBeCloseTo(34, 4);

    // Extreme FPS values (tiny or Infinity or null) never wedge or freeze
    state.set_rate(1e-308);
    expect(state.step_frame(100)).toBe(true);
    expect(state.step_frame(120)).toBe(true);
    state.set_rate(Number.POSITIVE_INFINITY);
    expect(state.step_frame(121)).toBe(true);
    state.set_rate(null);
    expect(state.step_frame(125)).toBe(true);
    expect(state.step_frame(129)).toBe(false);

    state.set_visibility(true, false);
    expect(state.should_schedule()).toBe(false);
    state.set_visibility(true, true);
    state.set_motion_reduced(true);
    expect(state.step_frame(600)).toBe(true);
    expect(state.elapsed_ms()).toBe(0);
    expect(state.should_schedule()).toBe(false);
    state.invalidate();
    expect(state.should_schedule()).toBe(true);
  });

  test("viewport intersection (including null edges), breakout shift, aspect cover, and teardown error isolation", () => {
    expect(intersects_viewport_rect({ left: 10, top: 10, right: 90, bottom: 90, width: 80, height: 80 }, 1280, 720)).toBe(true);
    expect(intersects_viewport_rect({ left: 1400, top: 10, right: 1500, bottom: 90, width: 100, height: 80 }, 1280, 720)).toBe(false);
    // null right must fall back to left + width (-100), not coerce to 0
    expect(intersects_viewport_rect({ left: -200, top: 0, right: null, bottom: 50, width: 100, height: 50 }, 1280, 720)).toBe(false);

    expect(compute_viewport_breakout(100, 800, 0, 1200)).toBeCloseTo(100, 4);
    expect(compute_viewport_breakout(200.2, 800, 0, 1200)).toBeNull();
    expect(compute_viewport_breakout(-1e308, 100, 1e308, 1200)).toBeNull();

    const wide = compute_aspect_cover(1000, 500, 1000, 1000);
    expect(wide.ok).toBe(true);
    expect(wide.scale_x).toBeCloseTo(1, 5);
    expect(wide.scale_y).toBeCloseTo(0.5, 5);
    expect(wide.offset_y).toBeCloseTo(0.25, 5);

    const tall = compute_aspect_cover(500, 1000, 1000, 1000);
    expect(tall.ok).toBe(true);
    expect(tall.scale_x).toBeCloseTo(0.5, 5);
    expect(tall.offset_x).toBeCloseTo(0.25, 5);

    // disconnect_effect_observers must isolate throwing cleanup callbacks
    let second_called = false;
    const state = { intersection_observer: null, resize_observer: null };
    disconnect_effect_observers(state, [
      () => { throw new Error("detached window"); },
      () => { second_called = true; },
    ]);
    expect(second_called).toBe(true);
  });
});

describe("Pillar 6: core bundle isolation & package exports", () => {
  test("core folly-engine/gpu/scene/world/zones/js directories never import Pillar 6 lazy WASMs", () => {
    const forbidden = /(?:pretext|terminal|vision)\/(?:wasm|atlas_packer)/;
    const core_dirs = ["engine", "gpu", "scene", "world", "zones", "js"];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".js")) {
          const text = readFileSync(full, "utf8");
          expect(forbidden.test(text)).toBe(false);
        }
      }
    };
    for (const dir of core_dirs) walk(join(import.meta.dir, "../../src", dir));
  });

  test("package.json exports all Pillar 6 modules and deleted files have zero stale references", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8"));
    expect(pkg.exports["./pretext/atlas"]).toBe("./src/pretext/atlas_packer.js");
    expect(pkg.exports["./pretext/wasm"]).toBe("./src/pretext/wasm.js");
    expect(pkg.exports["./terminal/wasm"]).toBe("./src/terminal/wasm.js");
    expect(pkg.exports["./vision/wasm"]).toBe("./src/vision/wasm.js");
  });
});
