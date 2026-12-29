import { expect, test } from "bun:test";
import { create_spatial, SPATIAL_LOD, SPATIAL_FLAG, SPATIAL_LAYOUT } from "../../src/spatial/index.js";
import { memory } from "../../src/engine/index.js";
import { gpu_lifecycle } from "../../src/gpu/admission.js";

const viewport = { width: 800, height: 600, dpr: 2 };

test("CSS picking, straight color and packed rows survive memory growth and unrelated world edits", () => {
  const doc = {};
  const first = create_spatial({ ...viewport, doc });
  const second = create_spatial({ ...viewport, doc });
  const id = 0xffffffff;
  first.node({ id, x: 0, y: 0, radius: 6, color: 0xff8000ff });
  second.node({ id, x: 40, y: 0 });

  const before = first.pack();
  expect(before.nodes).toHaveLength(SPATIAL_LAYOUT.NODE_FLOATS);
  expect(before.nodes.buffer).toBe(memory(doc).buffer);
  expect(first.hit(400, 300)).toBe(id);
  expect(second.hit(400, 300)).toBe(0);
  expect(first.ray([0, 0, 20], [0, 0, -1])).toBe(id);
  memory(doc).grow(1);
  second.dispose();

  const after = first.pack();
  expect(after.nodes.buffer).toBe(memory(doc).buffer);
  expect(after.generation).toBe(before.generation);
  expect(after.nodes[0]).toBeCloseTo(400);
  expect(after.nodes[1]).toBeCloseTo(300);
  expect(after.nodes[4]).toBe(1);
  expect(after.nodes[5]).toBeCloseTo(128 / 255);
  expect(after.nodes[6]).toBe(0);
  expect(after.nodes[7]).toBe(1);
  expect(first.view_proj).toHaveLength(16);

  first.highlight(id, id);
  const picked = first.pack();
  expect(picked.generation).not.toBe(after.generation);
  expect([...picked.nodes.slice(10)]).toEqual([1, 1]);
  expect(() => first.remove_node(-1)).toThrow(RangeError);
  expect(() => first.remove_node(2 ** 32)).toThrow(RangeError);
  expect(first.hit(400, 300)).toBe(id);
  gpu_lifecycle(doc).stop();
  expect(first.disposed).toBe(true);
  expect(first.hit(400, 300)).toBe(0);
  expect(() => first.pack()).toThrow();
});

test("a moved, hidden or deleted endpoint changes both the packed plane and hit index", () => {
  const world = create_spatial(viewport);
  world.node({ id: 1, x: 0, y: 0 });
  world.node({ id: 2, x: 100, y: 0, z: -10 });
  world.edge({ id: 1, src: 1, dst: 2 });
  expect(world.pack().edges).toHaveLength(SPATIAL_LAYOUT.EDGE_FLOATS);

  world.slice(-1, 1);
  expect(world.pack().edges).toHaveLength(0);
  world.slice();
  world.target(1, 50, 0, 0);
  expect(world.awake).toBe(true);
  for (let i = 0; i < 600 && world.awake; i++) world.step(16);
  expect(world.awake).toBe(false);
  expect(world.hit(450, 300)).toBe(1);
  expect(world.hit(400, 300)).toBe(0);

  world.node({ id: 1, x: 50, y: 0, flags: SPATIAL_FLAG.HIDDEN });
  expect(world.hit(450, 300)).toBe(0);
  expect(world.pack().edges).toHaveLength(0);
  world.remove_node(1);
  world.node({ id: 1, x: 50, y: 0 });
  expect(world.pack().edges).toHaveLength(0);
  world.dispose();
});

test("anchor results are owned by the caller; camera zoom selects the handoff band", () => {
  const world = create_spatial(viewport);
  world.territory({ id: 7, x: 100, y: 80, z: 5, radius: 15 });
  const first = world.anchor(7, 1);
  const second = world.anchor(7, 2);
  expect(first).not.toEqual(second);
  expect(first).toEqual(world.anchor(7, 1));
  expect(Math.hypot(first[0] - 100, first[1] - 80, first[2] - 5)).toBeLessThanOrEqual(15.001);
  world.fly_to({ zoom: 0.4, instant: true });
  expect(world.lod).toBe(SPATIAL_LOD.MACRO);
  world.fly_to({ zoom: 4, instant: true });
  expect(world.lod).toBe(SPATIAL_LOD.MICRO);
  world.remove_territory(7);
  expect(world.anchor(7, 1)).toBeNull();
  world.dispose();
});
