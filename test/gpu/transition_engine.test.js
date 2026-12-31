import { expect, test } from "bun:test";
import { engine } from "../../src/engine/index.js";
import {
  TRANSITION_ACTION as action, TRANSITION_MODE as mode, TRANSITION_PHASE as phase,
} from "../../src/engine/abi.generated.js";

function start(api) {
  return api.transition_start(42, 19, 100, 200, 0);
}

function ready(api) {
  const token = start(api);

  expect(api.transition_mark_ready(token)).toBe(action.NONE);
  expect(api.transition_tick(token, 100)).toBe(action.DRAW | action.SWAP);
  expect(api.transition_phase()).toBe(phase.SWAP_READY);
  return token;
}

function retired(api, token) {
  expect(api.transition_phase()).toBe(phase.IDLE);
  expect(api.transition_token()).toBe(0);
  expect(api.transition_tick(token, 500)).toBe(action.NONE);
  expect(api.transition_mark_ready(token)).toBe(action.NONE);
  expect(api.transition_cancel(token)).toBe(action.NONE);
}

test("the inline engine exposes the transition ABI", () => {
  const { api } = engine({});

  for (const name of [
    "start", "start_reveal", "mark_ready", "tick", "commit_swap", "cancel", "phase", "progress",
    "mode", "origin_x", "origin_y", "seed", "token",
  ]) {
    expect(typeof api[`transition_${name}`]).toBe("function");
  }

  expect(phase).toEqual({ IDLE: 0, COVERING: 1, HOLDING: 2, SWAP_READY: 3, REVEALING: 4 });
  expect(mode).toEqual({ COVER: 0, REVEAL: 1, THROUGH: 2 });
  expect(action).toEqual({ NONE: 0, DRAW: 1, SWAP: 2, HIDE: 4 });
});

test("the document engine keeps the page covered until the swap commits", () => {
  const { api } = engine({});
  const token = start(api);

  expect(token).toBe(1);
  expect(api.transition_token()).toBe(token);
  expect(api.transition_phase()).toBe(phase.COVERING);
  expect(api.transition_mode()).toBe(mode.COVER);
  expect([api.transition_origin_x(), api.transition_origin_y()]).toEqual([42, 19]);
  expect(api.transition_tick(token, 100)).toBe(action.DRAW);
  expect(api.transition_phase()).toBe(phase.HOLDING);
  expect(api.transition_progress()).toBe(1);
  expect(api.transition_mark_ready(token)).toBe(action.SWAP);
  expect(api.transition_phase()).toBe(phase.SWAP_READY);
  expect(api.transition_commit_swap(token, 500)).toBe(action.DRAW);
  expect(api.transition_phase()).toBe(phase.REVEALING);
  expect(api.transition_mode()).toBe(mode.REVEAL);
  expect(api.transition_progress()).toBe(0);
  expect(api.transition_tick(token, 600)).toBe(action.DRAW);
  expect(api.transition_progress()).toBe(0.5);
  expect(api.transition_tick(token, 700)).toBe(action.HIDE);
  retired(api, token);
});

test("the unsigned contour seed changes only when paper hides the new origin", () => {
  const { api } = engine({});
  const token = ready(api);
  const seed = api.transition_seed() >>> 0;

  expect(seed).toBe(2831084092);
  expect(api.transition_commit_swap(token, 100)).toBe(action.DRAW);
  expect(api.transition_tick(token, 200)).toBe(action.DRAW);
  expect(api.transition_seed() >>> 0).toBe(seed);

  const next = api.transition_start(7, 8, 200, 100, 200);

  expect(next).toBe(2);
  expect(api.transition_tick(next, 250)).toBe(action.DRAW);
  expect(api.transition_seed() >>> 0).toBe(seed);
  expect(api.transition_origin_x()).toBe(42);
  expect(api.transition_tick(next, 300)).toBe(action.DRAW);
  expect(api.transition_phase()).toBe(phase.HOLDING);
  expect(api.transition_seed() >>> 0).toBe(2055130248);
  expect(api.transition_origin_x()).toBe(7);
});

test.each([false, true])("visibility retires the swap with committed=%s", (committed) => {
  const { api } = engine({});
  const token = ready(api);

  if (committed) expect(api.transition_commit_swap(token, 200)).toBe(action.DRAW);

  api.visibility_changed(true);
  retired(api, token);
  expect(start(api)).toBe(0);
  expect(api.transition_commit_swap(token, 300)).toBe(action.HIDE);
  api.visibility_changed(false);
  retired(api, token);
  expect(api.transition_commit_swap(token, 400)).toBe(action.NONE);
  expect(start(api)).toBe(2);
});

test.each([false, true])("page hide retires the burn with persisted=%s", (persisted) => {
  const { api } = engine({});
  const token = ready(api);

  api.page_hide(persisted);
  retired(api, token);
  expect(api.transition_commit_swap(token, 200)).toBe(persisted ? action.HIDE : action.NONE);

  if (persisted) {
    api.visibility_changed(true);
    api.visibility_changed(false);
    expect(start(api)).toBe(0);
  }

  api.page_show();
  retired(api, token);
  expect(start(api)).toBe(2);
});

test("a hidden document cannot start a burn until visible", () => {
  const { api } = engine({ visibilityState: "hidden" });

  expect(start(api)).toBe(0);
  api.visibility_changed(false);
  expect(start(api)).toBe(1);
});

test("device loss retires the active token but permits a fresh start", () => {
  const owner = engine({});
  const token = start(owner.api);

  owner.lost();
  retired(owner.api, token);
  expect(start(owner.api)).toBe(2);
});

test("stopping the engine retires the active token and refuses new starts", () => {
  const { api } = engine({});
  const token = ready(api);

  api.engine_stop();
  retired(api, token);
  expect(start(api)).toBe(0);
});
