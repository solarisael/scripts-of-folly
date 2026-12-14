import { expect, test } from "bun:test";
import { disturb, water_variants } from "../../src/book/water.js";

test("a passage replays its shuffle without adjacent duplicates across bags", () => {
  const sequence = (id) => Array.from({ length: 128 }, water_variants(id));
  const fields = sequence("landing");
  expect(sequence("landing")).toEqual(fields);
  expect(sequence("shore")).not.toEqual(fields);

  const columns = fields.map(([column]) => column);
  for (let i = 0; i < columns.length; i += 8) {
    expect(new Set(columns.slice(i, i + 8))).toEqual(new Set([0, 1, 2, 3, 4, 5, 6, 7]));
    if (i) expect(columns[i]).not.toBe(columns[i - 1]);
  }
});

test("a drop travels from one origin across differently sized words and respects reduced motion", () => {
  const view = { matchMedia: () => ({ matches: false }), performance: { now: () => 320 } };
  const word = (left, top, width) => ({
    ownerDocument: { defaultView: view },
    getBoundingClientRect: () => ({ left, top, width, height: 20 }),
  });
  const source = word(20, 10, 40);
  const neighbour = word(60, 50, 80);
  const far = word(20, 500, 40);
  const water = new Map([source, neighbour, far].map((target) => [target, { variation: [1, 0, 1, 1] }]));
  disturb(water, source, { x: 44, y: 14 });
  expect(water.get(source).drop).toEqual({ x: 4, y: -6, started: 320 });
  expect(water.get(neighbour).drop).toEqual({ x: -56, y: -46, started: 320 });
  expect(water.get(far).drop).toBeUndefined();

  view.matchMedia = () => ({ matches: true });
  disturb(water, source, { x: 66, y: 42 });
  expect(water.get(source).drop.x).toBe(4);
});
