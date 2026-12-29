import { expect, test } from "bun:test";
import { engine } from "../../src/engine/index.js";
import { create_gpu_backend } from "../../src/gpu/backend.js";
import { create_frame_budget, create_page_budget } from "../../src/gpu/budget.js";

function page(items = ["glow", "aura"].map((name) => ({ names: [name], handle: { span_name: name } }))) {
  let now = 0;
  const budget = create_frame_budget({ now: () => now });
  function frame(gap) {
    now += gap ?? 0;
    budget.settle(items, 16, gap);
    for (const item of items) {
      if (budget.due(item, now)) budget.drawn(item, now, 16, 100, budget.level_of(item).scale);
    }
  }
  const levels = () => budget.report().effects.map(({ level }) => level);
  return { budget, frame, levels };
}

test("the sum of all timestamp batches loses trust at the observed gap, for the session", () => {
  const { budget, frame, levels } = page();
  const backend = { timestamps: true, fences: false };
  budget.backend_opened(backend);
  frame(null);
  budget.timestamp_batch({ aura: 20 });
  frame(32); // Longer than the target interval, but not longer than this frame.
  expect(budget.report().effects[1].cost_ms).toBe(20);
  budget.timestamp_batch({ glow: 12 });
  budget.timestamp_batch({ aura: 13 });
  frame(16);
  expect(budget.source).toBe("frame_gaps");
  expect(budget.report().effects.map(({ cost_ms }) => cost_ms)).toEqual([null, null]);
  for (let i = 0; i < 40; i++) {
    budget.timestamp_batch({ aura: 25 });
    frame(16);
  }
  expect(levels()).toEqual([0, 0]);
  budget.backend_opened(backend);
  expect(budget.source).toBe("frame_gaps");
  budget.backend_opened({ timestamps: true, fences: true });
  expect(budget.source).toBe("fences");
});

test("late readbacks cannot charge a reused span or reject a new backend", () => {
  const { budget, frame } = page();
  const backend = { timestamps: true, fences: false };
  budget.backend_opened(backend);
  frame(null);
  const old = budget.generation;
  frame(16);
  budget.timestamp_batch({ "glow/0": 20 }, old);
  budget.timestamp_batch({ "glow/0": 2 }, budget.generation);
  frame(16);
  expect(budget.report().effects[0].cost_ms).toBe(2);

  const before_reopen = budget.generation;
  budget.backend_opened(backend);
  budget.timestamp_batch({ glow: 100 }, before_reopen);
  frame(16);
  expect(budget.source).toBe("timestamps");
  expect(budget.report().effects[0].cost_ms).toBeNull();
});

test("a nonfinite draw scale cannot poison the next checked sample", () => {
  const item = { handle: { span_name: "sky" } };
  const budget = create_frame_budget();
  budget.backend_opened({ timestamps: true });
  budget.settle([item], 16);
  budget.drawn(item, 0, 16, 100, NaN);
  budget.timestamp_batch({ sky: 4 });
  budget.settle([item], 16, 16);
  expect(budget.report().effects[0].cost_ms).toBeNull();
  budget.drawn(item, 16, 16, 100, 0.5);
  budget.timestamp_batch({ sky: 1 });
  budget.finish_timestamps(16);
  expect(budget.report().effects[0].cost_ms).toBe(4);
});

test("an isolated draw reports its settled GPU time without another frame", () => {
  const { budget, frame } = page();
  budget.backend_opened({ timestamps: true, fences: false });
  frame(null);
  budget.timestamp_batch({ "glow/0": 1.2, "aura/0": 2, "aura/1": 0.25 });
  budget.finish_timestamps(4);

  expect(budget.report().effects.map(({ cost_ms }) => cost_ms)).toEqual([1.2, 2.25]);
  frame(null);
  budget.timestamp_batch({ glow: 19 });
  budget.finish_timestamps(3);
  expect(budget.source).toBe("frame_gaps");
});

test("submission fences can lower a share even when the frames arrive on time", () => {
  const { budget, frame, levels } = page();
  budget.backend_opened({ timestamps: false, fences: true });
  frame(null);
  for (let i = 0; i < 34; i++) {
    budget.fence_sample(10); // More than the 8 ms page share.
    frame(16);
  }
  expect(levels()).toEqual([0, 1]);
  expect(budget.report().fence_ms).toBe(10);
  expect(budget.report().effects[1].cost_ms).toBeNull();
  budget.fence_failed();
  budget.fence_sample(100); // A late callback must not restore fences.
  expect(budget.report().source).toBe("frame_gaps");
  expect(budget.report().fence_ms).toBeNull();
});

test("missed frames lower only the costliest share; recovery needs uninterrupted room", () => {
  const { frame, levels } = page();
  frame(null);
  for (let i = 0; i < 17; i++) frame(32);
  expect(levels()).toEqual([0, 1]);
  for (let i = 0; i < 180; i++) frame(16);
  frame(32);
  for (let i = 0; i < 188; i++) frame(16);
  expect(levels()).toEqual([0, 1]);
  frame(16);
  expect(levels()).toEqual([0, 0]);
});

test("checked timestamps charge both scene passes to its next accepted quality level", () => {
  let time = 0;
  const budget = create_frame_budget({ now: () => time });
  const scene = { share: 2, levels: [0, 2], handle: { span_name: "sky" } };
  budget.backend_opened({ timestamps: true, fences: false });
  for (; time <= 560; time += 16) {
    budget.settle([scene], 16, time ? 16 : null);
    const scale = budget.level_of(scene).scale;
    budget.drawn(scene, time, 16, 100, scale);
    budget.timestamp_batch({ "sky/0": 6 * scale ** 2, "sky/1": 5 * scale ** 2 });
  }
  const [effect] = budget.report().effects;
  expect(effect.level).toBe(2);
  expect(effect.cost_ms).toBe(2.75);
});

test("a still draws once after stepping down and wakes after sustained headroom", () => {
  let time = 0;
  const budget = create_frame_budget({ now: () => time });
  const item = { share: 1, levels: [0, 5] };
  budget.settle([item], 16);
  budget.drawn(item, time, 16, 100, 1);
  for (time = 32; time <= 544; time += 32) budget.settle([item], 16, 32);

  expect(budget.level_of(item).rate).toBe(0);
  expect(budget.due(item, time)).toBe(true);
  budget.drawn(item, time, 16, 100, 0.5);
  expect(budget.due(item, time + 1000)).toBe(false);
  for (let index = 0; index < 189; index++) {
    time += 16;
    budget.settle([item], 16, 16);
  }
  expect(budget.level_of(item).rate).toBe(1);
  expect(budget.due(item, time)).toBe(true);
});

test("a replacement draws fresh ink at an inherited still level without borrowing recovery time", () => {
  let time = 0;
  const budget = create_frame_budget({ now: () => time });
  const original = { kind: "text", target: {}, names: ["aura", "glow"] };
  const replacement = { ...original, names: ["aura", "glow"] };
  function settle(item, gap) {
    time += gap;
    budget.settle([item], 16, gap);
  }

  for (let i = 0; i < 85; i++) settle(original, 32);

  expect(budget.level_of(original).rate).toBe(0);
  budget.drawn(original, time, 16, 100, 0.5);
  for (let i = 0; i < 188; i++) settle(original, 16);

  settle(replacement, 16);
  expect(budget.level_of(replacement).rate).toBe(0);
  expect(budget.due(replacement, time)).toBe(true);
  expect(budget.due(original, time)).toBe(false);
  budget.drawn(replacement, time, 16, 100, 0.5);
  expect(budget.due(replacement, time + 16)).toBe(false);
});

test("a text replacement keeps its quality but not its checked draw cost", () => {
  const original = { kind: "text", target: {}, names: ["aura"], handle: { span_name: "old" } };
  const { budget, frame } = page([original]);
  budget.backend_opened({ timestamps: true, fences: false });
  frame(null);
  for (let i = 0; i < 33; i++) {
    budget.timestamp_batch({ old: 12 * budget.level_of(original).scale ** 2 });
    frame(16);
  }

  expect(budget.report().effects[0]).toMatchObject({ level: 1, cost_ms: 6.75 });

  const replacement = { ...original, names: ["aura"], handle: { span_name: "new" } };
  budget.settle([replacement], 16);
  expect(budget.report().effects[0]).toMatchObject({ level: 1, cost_ms: null });
});

test.each([
  ["an unrelated element", {}, { target: {} }],
  ["a reordered stack", {}, { names: ["glow", "aura"] }],
  ["a shorter stack", {}, { names: ["aura"] }],
  ["a panel recapture", { kind: "panel", names: ["skill_popup"] }, {}],
])("quality does not carry to %s", (_case, properties, changes) => {
  const original = { kind: "text", target: {}, names: ["aura", "glow"], ...properties };
  const { budget, frame, levels } = page([original]);
  for (let i = 0; i < 17; i++) frame(32);

  expect(levels()).toEqual([1]);
  budget.settle([{ ...original, ...changes }], 16);
  expect(levels()).toEqual([0]);
});

test("a backend reopen clears text quality for the same target and stack", () => {
  const original = { kind: "text", target: {}, names: ["aura"] };
  const { budget, frame, levels } = page([original]);
  const backend = { timestamps: false, fences: false };
  budget.backend_opened(backend);
  for (let i = 0; i < 17; i++) frame(32);

  expect(levels()).toEqual([1]);
  budget.backend_opened(backend);
  budget.settle([{ ...original }], 16);
  expect(levels()).toEqual([0]);
});

test("an independent budget cannot replace a live page's timing or receive its loss", () => {
  const doc = new EventTarget();
  doc.defaultView = new EventTarget();
  const live = create_page_budget({ doc });
  const glow = { handle: { span_name: "glow" } };

  live.backend_opened({ timestamps: true });
  live.settle([glow], 16);
  live.drawn(glow, 0, 16, 100, 1);
  live.timestamp_batch({ glow: 2 });

  const other = create_frame_budget({ doc });
  other.backend_opened({ fences: true });
  other.fence_sample(5);

  live.finish_timestamps(16);
  expect(live.report().effects[0].cost_ms).toBe(2);
  expect(live.source).toBe("timestamps");

  const stale = live.generation;
  engine(doc).lost(new Error("test loss"));
  expect(live.report().effects).toEqual([]);
  expect(other.report()).toMatchObject({ source: "fences", fence_ms: 5 });

  live.backend_opened({ timestamps: true });
  live.settle([glow], 16);
  live.drawn(glow, 16, 16, 100, 1);
  live.timestamp_batch({ glow: 99 }, stale);
  other.dispose();

  live.finish_timestamps(16);
  expect(live.source).toBe("timestamps");
  expect(live.report().effects[0].cost_ms).toBeNull();
  live.dispose();
});

test("bulk shares and pass times follow relocated scratch columns and detached views", () => {
  const doc = new EventTarget();
  const budget = create_page_budget({ doc });
  const items = Array.from({ length: 513 }, (_, i) => ({
    handle: { span_name: `effect${i}` }, share: 1,
  }));

  budget.backend_opened({ timestamps: true });
  budget.settle([items[0]], 16);
  engine(doc).memory.grow(0);
  budget.settle(items, 16, 16);

  for (const item of items) budget.drawn(item, 16, 16, 100, 1);
  engine(doc).memory.grow(0);
  budget.timestamp_batch({ "effect512/1": 1, "effect0/0": 3, "effect512/0": 4 });
  budget.finish_timestamps(16);

  const { effects } = budget.report();
  expect(effects[0].cost_ms).toBe(3);
  expect(effects[1].cost_ms).toBeNull();
  expect(effects[512].cost_ms).toBe(5);
  budget.dispose();
});

test("a rejected device loss during validation cannot open a timing source", async () => {
  const reason = new Error("lost before validation");
  const budget = create_frame_budget();
  const released = [];
  let loss;

  const gpu = {
    lost: Promise.reject(reason),
    dispose() { released.push("device"); },
  };
  const api = {
    async surface() {
      return { dispose() { released.push("surface"); } };
    },
  };

  const result = await create_gpu_backend(
    { getContext() {} },
    { api, gpu, kind: "webgpu" },
    { budget, on_lost(error) { loss = error; } },
  );

  expect(loss).toBe(reason);
  expect(result).toBeNull();
  expect(released).toEqual(["surface", "device"]);
  budget.dispose();
});
