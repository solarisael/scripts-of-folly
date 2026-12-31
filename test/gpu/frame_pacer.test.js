import { expect, test } from "bun:test";
import { engine } from "../../src/engine/index.js";
import { create_breath, create_frame_pacer } from "../../src/gpu/frame_pacer.js";

test("consumers of one document cap their own rates on one display clock", () => {
  const doc = {};
  const site = create_frame_pacer({ document: doc });
  const vision = create_frame_pacer({ document: doc });
  const free = create_frame_pacer({ document: doc });
  const drawn = [0, 0, 0];

  // One second at 240 Hz.
  for (let i = 0; i < 240; i++) {
    const now = 16 + i * (1000 / 240);

    drawn[0] += site.due(now, 60);
    drawn[1] += vision.due(now, 30);
    drawn[2] += free.due(now);
  }

  expect(drawn).toEqual([60, 30, 240]);
});

test("a resize pauses a consumer and a reset makes the next tick due", () => {
  const pacer = create_frame_pacer({ document: {} });

  expect(pacer.due(0, 10)).toBe(true);
  expect(pacer.due(50, 10)).toBe(false);
  expect([100, 200].map(now => pacer.due(now, 10, true))).toEqual([false, false]);
  expect(pacer.due(210, 10)).toBe(true);
  expect(pacer.due(250, 10)).toBe(false);

  pacer.reset();
  expect(pacer.due(251, 10)).toBe(true);
});

test("any truthy flag pauses a consumer and calms the breath", () => {
  const pacer = create_frame_pacer({ document: {} });
  const breath = create_breath({ document: {}, period_ms: 4000 });

  // WebAssembly reads "resize" as the number 0.
  expect(pacer.due(0, 10, "resize")).toBe(false);
  expect(pacer.due(0, 10)).toBe(true);
  expect(breath.phase(2000, "reduce")).toBe(0.5);
});

test("a disposed pacer is never due and frees its place", () => {
  const doc = {};
  const pacers = Array.from({ length: 64 }, () => create_frame_pacer({ document: doc }));

  expect(pacers.every(Boolean)).toBe(true);
  expect(create_frame_pacer({ document: doc })).toBeNull();

  expect(pacers[0].dispose()).toBe(true);
  expect(pacers[0].dispose()).toBe(false);
  expect(pacers[0].due(0, 60)).toBe(false);
  expect(create_frame_pacer({ document: doc }).due(0, 60)).toBe(true);

  // A stopped engine gives no pacer.
  engine(doc).api.engine_stop();
  expect(create_frame_pacer({ document: doc })).toBeNull();
});

test("the breath is one phase for all consumers and calm under reduced motion", () => {
  let reduced = false;
  const doc = { defaultView: { matchMedia: () => ({ get matches() { return reduced; } }) } };
  const breath = create_breath({ document: doc, period_ms: 4000 });
  const other = create_breath({ document: doc, period_ms: 4000 });

  expect(breath.phase(0)).toBe(0);
  expect(breath.phase(1000)).toBeCloseTo(0.5, 6);
  expect(breath.phase(2000)).toBeCloseTo(1, 6);
  expect(breath.phase(5000)).toBe(other.phase(1000));

  reduced = true;
  expect(breath.phase(2000)).toBe(0.5);
  expect(breath.phase(2000, false)).toBeCloseTo(1, 6);

  expect(breath.resonance(50, 100, 500)).toBe(1);
  expect(breath.resonance(300, 100, 500)).toBe(0.5);
  expect(breath.resonance(900, 100, 500)).toBe(0);
});
