import { expect, test } from "bun:test";
import { create_atlas, create_spatial, SPATIAL_LOD, SPATIAL_FLAG, SPATIAL_LAYOUT } from "../../src/spatial/index.js";
import { scene_for } from "../../src/scene/index.js";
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

test("camera snapshots isolate Rust from writes and survive Wasm growth", () => {
  const doc = {};
  const world = create_spatial({ ...viewport, doc });
  const center = { x: 1e9, y: -1e9, z: 9e8 };
  world.fly_to({ ...center, zoom: 20, instant: true });
  world.node({ ...center, id: 1 });

  const matrix = world.view_proj;
  const origin = world.origin;
  world.view_proj.fill(NaN);
  world.origin.fill(0);
  memory(doc).grow(1);

  expect(matrix).toHaveLength(16);
  expect(matrix.every(Number.isFinite)).toBe(true);
  expect(world.view_proj).toEqual(matrix);
  expect([...origin]).toEqual([center.x, center.y, center.z]);
  expect(world.origin).toEqual(origin);
  expect(world.hit(400, 300)).toBe(1);
  world.dispose();
  expect(world.view_proj).toBeNull();
  expect(world.origin).toBeNull();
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

// Drive the compositor boundary on a private document. Explicit requests
// draw even when the motion clock does not request a continuation.
function atlas_page(recover = false) {
  const doc = { createElement: () => ({ ownerDocument: doc, querySelectorAll: () => [] }) };
  const planes = [], stats = { frames: 0 };
  let wants_frame, pending;

  scene_for(doc).compose = async (_, options) => {
    wants_frame = options.wants_frame;
    if (recover) options.on_recover();

    return {
      stats,
      instanced(_layer, plane) { planes.push(plane); },
      render() {
        pending = Promise.withResolvers();
        return pending.promise;
      },
    };
  };

  return {
    canvas: doc.createElement(),
    tick(now) {
      if (!wants_frame(now) && !pending) return false;
      for (const plane of planes) {
        const { data } = plane.read({ size: [viewport.width, viewport.height], opacity: 1 });
        if (data.byteLength) plane.on_upload(data.byteLength);
      }
      stats.frames++;
      pending?.resolve(true);
      pending = null;
      return true;
    },
  };
}

test("recovery before compose resolves paints once after the planes attach", async () => {
  const page = atlas_page(true);
  const frames = [];
  const atlas = await create_atlas(page.canvas, { ...viewport, on_frame: now => frames.push(now) });
  expect(page.tick(20)).toBe(true);
  await Promise.resolve();
  expect(frames).toEqual([20]);
  expect(atlas.awake).toBe(false);
  expect(page.tick(40)).toBe(false);
  atlas.dispose();
});

test("the first requested frame advances motion without integrating idle time", async () => {
  const page = atlas_page();
  const atlas = await create_atlas(page.canvas, viewport);
  expect(page.tick(0)).toBe(false);
  atlas.fly_to({ x: 100 });
  await Promise.resolve();
  expect(page.tick(10_000)).toBe(true);
  const origin = atlas.origin;
  expect(origin[0]).toBeGreaterThan(0);
  expect(origin[0]).toBeLessThan(100);
  origin.fill(0);
  expect(atlas.origin[0]).toBeGreaterThan(0);
  await Promise.resolve();
  expect(page.tick(12_000)).toBe(true);
  expect(atlas.origin[0]).toBe(100);
  expect(page.tick(12_020)).toBe(false);
  atlas.dispose();
});

test("route disposal cancels deferred frame and upload notifications", async () => {
  const page = atlas_page();
  const events = [];
  const atlas = await create_atlas(page.canvas, {
    ...viewport,
    on_frame: now => events.push(now),
    on_upload: bytes => events.push(bytes),
  });
  atlas.node({ id: 1, x: 0, y: 0 });
  const rendered = atlas.render();
  await Promise.resolve();
  expect(page.tick(20)).toBe(true);
  expect(atlas.stats.uploads).toBe(1);
  gpu_lifecycle(page.canvas.ownerDocument).swap(() => {});
  expect(await rendered).toBe(false);
  expect(events).toEqual([]);
});
