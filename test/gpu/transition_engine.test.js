import { expect, test } from "bun:test";
import { engine } from "../../src/engine/index.js";
import {
  TRANSITION_ACTION as action, TRANSITION_MODE as mode, TRANSITION_PHASE as phase,
} from "../../src/engine/abi.generated.js";

test("the document engine keeps the page covered until the swap commits", () => {
  const doc = {};
  const { api } = engine(doc);
  const token = api.transition_start(42, 19, 100, 200, 0);
  expect(token).not.toBe(0);
  expect(api.transition_token()).toBe(token);
  expect([api.transition_origin_x(), api.transition_origin_y()]).toEqual([42, 19]);
  expect(api.transition_seed()).not.toBe(0);
  expect(api.transition_tick(token, 100)).toBe(action.DRAW);
  expect(api.transition_phase()).toBe(phase.HOLDING);
  expect(api.transition_progress()).toBe(1);
  expect(api.transition_mark_ready(token)).toBe(action.SWAP);
  expect(api.transition_commit_swap(token, 500)).toBe(action.DRAW);
  expect(api.transition_mode()).toBe(mode.REVEAL);
  expect(api.transition_progress()).toBe(0);
  expect(api.transition_tick(token, 600)).toBe(action.DRAW);
  expect(api.transition_progress()).toBe(0.5);
  expect(api.transition_tick(token, 700)).toBe(action.HIDE);
  expect(api.transition_phase()).toBe(phase.IDLE);

  const next = api.transition_start(0, 0, 100, 100, 800);
  expect(api.transition_phase()).toBe(phase.COVERING);
  engine(doc).lost();
  expect(api.transition_phase()).toBe(phase.IDLE);
  expect(api.transition_token()).toBe(0);
  expect(api.transition_cancel(next)).toBe(action.NONE);
});
