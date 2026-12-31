import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { abi_module } from "../../scripts/build_engine.js";

let directory;
let actions;
let budget;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "folly-abi-"));
  actions = join(directory, "actions.rs");
  budget = join(directory, "budget.rs");

  await Bun.write(actions, `
    // pub const PAGE_ACTION_HOLD: u32 = 4;
    const EXAMPLE: &str = "pub const PAGE_ACTION_FAKE: u32 = 9;";
    const PAGE_ACTION_PRIVATE: u32 = 8;
    pub const PAGE_ACTION_HOLD: u32 = 1;
    pub const FRAME_ACTION_REQUEST_FRAME: u32 = 2;
    pub const WINDOW_STATE_EMPTY: u32 = 0;
    pub const WINDOW_ACTION_RESET: u32 = 16;
    pub const SPATIAL_FLAG_HIDDEN: u32 = 1;
    pub const SPATIAL_LOD_MACRO: u32 = 0;
    pub const SPATIAL_LAYOUT_ROW_FLOATS: u32 = 4096;
    pub const ZONE_RING_COLD: u32 = 0;
    pub const ZONE_RING_PREFETCHING: u32 = 1;
    pub const ZONE_RING_WARM: u32 = 2;
    pub const ZONE_RING_ACTIVE: u32 = 3;
    pub const ZONE_RING_PARKED: u32 = 4;
    pub const ZONE_RING_OCCLUDED: u32 = 5;
    pub const VRAM_TIER_DESKTOP: u32 = 2;
    pub const VRAM_PRESSURE_NONE: u32 = 0;
    pub const LOADING_KIND_DOCUMENT: u32 = 0;
    pub const LOADING_STATE_IDLE: u32 = 0;
    pub const LOADING_MS_REVEAL: u32 = 3000;
    pub const ZONE_ACTION_FETCH: u32 = 1;
    pub const ZONE_ACTION_CANCEL: u32 = 2;
    pub const ZONE_ACTION_READY: u32 = 3;
    pub const ZONE_ACTION_EVICT: u32 = 4;
    pub const TRANSITION_ACTION_NONE: u32 = 0;
    pub const TRANSITION_MODE_COVER: u32 = 0;
    pub const TRANSITION_PHASE_IDLE: u32 = 0;
  `);
  await Bun.write(budget, `
    pub const BUDGET_SOURCE_GAPS: u32 = 0;
    pub const BUDGET_ITEM_NONE: u32 = 4294967295;
    pub const BUDGET_LEVELS: [(f32, f32); 2] = [
      (1.0, 1.0),
      (0.5, 0.0),
    ];
  `);
});

afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

test("the ABI exports only Rust declarations and freezes nested budget choices", async () => {
  const generated = join(directory, "abi.generated.js");
  const source = abi_module([actions, budget]);
  expect(abi_module([budget, actions])).toBe(source);
  await Bun.write(generated, source);

  const abi = await import(generated);
  expect(abi.PAGE_ACTION).toEqual({ HOLD: 1 });
  expect(abi.FRAME_ACTION.REQUEST_FRAME).toBe(2);
  expect(abi.ZONE_RING).toEqual({ COLD: 0, PREFETCHING: 1, WARM: 2, ACTIVE: 3, PARKED: 4, OCCLUDED: 5 });
  expect(abi.ZONE_ACTION).toEqual({ FETCH: 1, CANCEL: 2, READY: 3, EVICT: 4 });
  expect(abi.BUDGET_ITEM.NONE).toBe(4294967295);
  expect(abi.BUDGET_LEVELS).toEqual([{ scale: 1, rate: 1 }, { scale: 0.5, rate: 0 }]);
  expect(Object.values(abi).every(Object.isFrozen)).toBe(true);
  expect(abi.BUDGET_LEVELS.every(Object.isFrozen)).toBe(true);
});

test.each([
  ["pub const PAGE_ACTION_HOLD: u32 = 7;", "Duplicate engine constant: PAGE_ACTION_HOLD"],
  ["pub const PAGE_ACTION_START: u32 = 1 << 3;", "decimal literal"],
  ["pub const PAGE_ACTION_START: u32 = 4294967296;", "decimal literal"],
])("the ABI rejects conflicting or unrepresentable constants: %s", async (declaration, reason) => {
  const extra = join(directory, "extra.rs");
  await Bun.write(extra, declaration);

  expect(() => abi_module([actions, budget, extra])).toThrow(reason);
});

test.each([
  "SPATIAL_FLAG", "SPATIAL_LOD", "SPATIAL_LAYOUT", "ZONE_RING", "ZONE_ACTION",
  "TRANSITION_ACTION", "TRANSITION_MODE", "TRANSITION_PHASE",
  "VRAM_TIER", "VRAM_PRESSURE", "LOADING_KIND", "LOADING_STATE", "LOADING_MS",
])("reject an incomplete ABI missing %s", async (group) => {
  const source = await Bun.file(actions).text();
  await Bun.write(actions, source.replaceAll(group, "OTHER_GROUP"));

  expect(() => abi_module([actions, budget])).toThrow(`Missing engine constants: ${group}`);
});

test.each([
  ["ZONE_RING_PARKED", "ZONE_RING_ARCHIVED", "ZONE_RING_PARKED = 4"],
  ["ZONE_ACTION_CANCEL: u32 = 2", "ZONE_ACTION_CANCEL: u32 = 1", "ZONE_ACTION_CANCEL = 2"],
])("reject a missing or renumbered zone constant: %s", async (original, replacement, expected) => {
  const source = await Bun.file(actions).text();
  await Bun.write(actions, source.replace(original, replacement));

  expect(() => abi_module([actions, budget])).toThrow(expected);
});

test("a nonliteral budget level must not be silently dropped from the JS index", async () => {
  await Bun.write(budget, `
    pub const BUDGET_SOURCE_GAPS: u32 = 0;
    const STILL: (f32, f32) = (0.5, 0.0);
    pub const BUDGET_LEVELS: [(f32, f32); 2] = [(1.0, 1.0), STILL];
  `);

  expect(() => abi_module([actions, budget])).toThrow("BUDGET_LEVELS");
});
