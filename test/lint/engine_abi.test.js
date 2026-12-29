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

test.each(["SPATIAL_FLAG", "SPATIAL_LOD", "SPATIAL_LAYOUT"])("reject an incomplete ABI missing %s", async (group) => {
  const source = await Bun.file(actions).text();
  await Bun.write(actions, source.replace(group, "OTHER_GROUP"));

  expect(() => abi_module([actions, budget])).toThrow(`Missing engine constants: ${group}`);
});

test("a nonliteral budget level must not be silently dropped from the JS index", async () => {
  await Bun.write(budget, `
    pub const BUDGET_SOURCE_GAPS: u32 = 0;
    const STILL: (f32, f32) = (0.5, 0.0);
    pub const BUDGET_LEVELS: [(f32, f32); 2] = [(1.0, 1.0), STILL];
  `);

  expect(() => abi_module([actions, budget])).toThrow("BUDGET_LEVELS");
});
