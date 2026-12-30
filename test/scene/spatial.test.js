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
  expect([...after.nodes.subarray(0, 4)]).toEqual([0, 0, 0, 6]);
  expect(after.nodes[4]).toBe(1);
  expect(after.nodes[5]).toBeCloseTo(128 / 255);
  expect(after.nodes[6]).toBe(0);
  expect(after.nodes[7]).toBe(1);
  expect(first.view_proj).toHaveLength(16);

  first.highlight(id, id);
  const picked = first.pack();
  expect(picked.generation).toBe(after.generation);
  expect([...picked.nodes.slice(10)]).toEqual([65535, 65535]);
  expect([first.hovered, first.selected]).toEqual([id, id]);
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
  expect([...world.pack().edges]).toEqual([0, 0, 0, 1, 100, 0, -10, 0]);
  expect(world.hit(498, 300)).toBe(0);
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

test("camera, slice and focus preserve both world planes through every animation step", () => {
  const world = create_spatial(viewport);
  world.node({ id: 1, x: 24, y: -12, z: 120, radius: 1 });
  world.node({ id: 2, x: -20, y: 32 });
  world.edge({ id: 1, src: 2, dst: 1, weight: 3 });

  const { nodes, edges, generation } = world.pack();
  const snapshot = [nodes.slice(), edges.slice()];
  expect(world.zoom_at(430, 315, 1.5)).toBe(true);
  for (let i = 0; i < 100 && world.awake; i++) {
    world.step(16);
    expect(world.hit(430, 315)).toBe(1);
    expect(world.pack().generation).toBe(generation);
  }
  expect(world.awake).toBe(false);

  world.orbit(0.5, 0.25);
  world.pan(40, -35);
  world.zoom(0.5);
  world.snap();
  expect(world.awake).toBe(false);

  world.viewport(500, 400, 1.25);
  world.slice(-10, 10, 2);
  world.slice_range.fill(0);
  expect([...world.slice_range]).toEqual([-10, 10, 2]);
  world.highlight(1, 2);
  world.fly_to({ x: 25, y: -50, yaw: -1 });

  for (let i = 0; i < 100 && world.awake; i++) {
    world.step(20);
    expect(world.pack().generation).toBe(generation);
  }
  expect(world.awake).toBe(false);
  expect([nodes, edges]).toEqual(snapshot);

  world.target(2, 20, 32);
  expect(world.pack().generation).toBe(generation);
  world.step(50);
  const animated = world.pack();
  expect(animated.generation).not.toBe(generation);
  expect(animated.edges[0]).toBeGreaterThan(-20);
  world.remove_node(1);
  expect(world.hovered).toBe(0);
  expect(world.selected).toBe(2);
  world.dispose();
});

test("instant flags use JS truthiness and a unit zoom cannot finish another camera command", () => {
  const world = create_spatial(viewport);
  world.fly_to({ x: 12, instant: "now" });
  expect(world.origin[0]).toBe(12);
  world.zoom_at(500, 300, 2, {});
  expect(world.awake).toBe(false);
  expect(world.origin[0]).toBe(62);

  for (const begin of [() => world.pan(20, 5), () => world.orbit(0.2, 0.1), () => world.fly_to({ zoom: 3 })]) {
    begin();
    world.step(20);
    const origin = world.origin, matrix = world.view_proj;
    expect(world.zoom_at(700, 300, 1, true)).toBe(false);
    expect(world.awake).toBe(true);
    expect(world.origin).toEqual(origin);
    expect(world.view_proj).toEqual(matrix);
    world.snap();
  }
  world.dispose();
});

test("instant zoom at a pending limit pins the new cursor, not the previous wheel anchor", () => {
  const world = create_spatial(viewport);
  world.zoom_at(100, 100, 10000);
  world.step(16);
  const [x, y] = world.origin;
  world.node({ id: 1, x: x + world.view_proj[15] / 2, y, radius: 0.001 });
  expect(world.hit(700, 300)).toBe(1);
  expect(world.zoom_at(700, 300, 1.05, true)).toBe(true);
  expect(world.hit(700, 300)).toBe(1);
  expect(world.awake).toBe(false);
  world.dispose();
});

test("soft limits scale with zoom, spring back and stop at the displayed pose on interruption", () => {
  const world = create_spatial(viewport);
  const bounds = { min: [-10, -10, -10], max: [10, 10, 10] };
  world.fly_to({ x: 110, y: -110, zoom: 2 });
  world.constrain(bounds, 40);
  world.snap();
  const [x, y] = world.origin;
  expect(x).toBeGreaterThan(10);
  expect(x).toBeLessThan(30);
  expect(y).toBe(-x);

  world.constrain(bounds);
  world.step(50);
  const midway = world.origin;
  expect(midway[0]).toBeLessThan(x);
  expect(midway[0]).toBeGreaterThan(10);
  world.halt();
  expect(world.awake).toBe(false);
  expect(world.origin).toEqual(midway);
  world.constrain(bounds);
  world.step(2000);
  expect([...world.origin]).toEqual([10, -10, 0]);
  expect(world.constrain({ min: bounds.max, max: bounds.min })).toBe(false);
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
  const uniforms = {};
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
    uniforms,
    tick(now) {
      if (!wants_frame(now) && !pending) return false;
      for (const plane of planes) {
        const { data, set } = plane.read({ size: [viewport.width, viewport.height], opacity: 1 });
        uniforms[plane.label] = set.plane;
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

test("camera bindings follow relocated worlds and memory; focus uses exact sorted slots", async () => {
  const page = atlas_page();
  const doc = page.canvas.ownerDocument;
  const other = create_spatial({ doc });
  const atlas = await create_atlas(page.canvas, viewport);
  const id = 0xffff_ff01;
  atlas.node({ id, x: 1, y: 2 });
  atlas.node({ id: 7, x: 0, y: 0 });
  atlas.highlight(id, 7);

  await Promise.resolve();
  page.tick(0);
  await Promise.resolve();
  const plane = page.uniforms["atlas-nodes"];
  expect(plane.ids).toEqual([id, 7]);
  expect(plane.slots).toEqual([2, 1]);

  other.dispose();
  memory(doc).grow(0);
  atlas.fly_to({ x: 120, y: -40, z: -5, yaw: 0.4, instant: true });
  atlas.slice(-5, 50, 16);
  atlas.highlight(0, id);
  await Promise.resolve();
  page.tick(20);

  expect([...plane.origin]).toEqual([120, -40, -5]);
  expect([...plane.slice]).toEqual([-5, 50, 16]);
  expect(plane.view_proj).toEqual(atlas.view_proj);
  expect(plane.ids).toEqual([0, id]);
  expect(plane.slots).toEqual([0, 2]);
  expect(atlas.stats.packs).toBe(1);
  expect(atlas.stats.last_pack_ms).toBe(0);
  atlas.dispose();
  expect(atlas.signal.aborted).toBe(true);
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
