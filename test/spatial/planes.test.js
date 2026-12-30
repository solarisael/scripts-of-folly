import { expect, test } from "bun:test";
import { add_atlas_planes } from "../../src/spatial/planes.js";

test("atlas reacquires packed views after memory growth and scales AA to the actual target", () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const draws = new Set();
  const compositor = {
    instanced(_layer, options) {
      draws.add(options);
      return { dispose: () => draws.delete(options) };
    },
  };
  const frame = () => ({
    width: 240, height: 120, dpr: 2, generation: 3,
    edges: new Float32Array(memory.buffer, 0, 8),
    nodes: new Float32Array(memory.buffer, 32, 12),
  });
  const dispose = add_atlas_planes(compositor, {}, frame);
  const [edges, nodes] = draws;
  const full = { size: [480, 240], opacity: 1 };

  frame().edges[0] = 40;
  frame().nodes[0] = 60;
  const before = edges.read(full);

  expect(before.set.plane.pixel).toBe(0.5);
  expect(before.data[0]).toBe(40);
  expect(nodes.read(full).data[0]).toBe(60);

  memory.grow(1);
  const reduced = { size: [120, 60], opacity: 0.4 };
  const edge = edges.read(reduced);
  const node = nodes.read(reduced);

  expect(before.data.byteLength).toBe(0);
  expect(edge.data[0]).toBe(40);
  expect(node.data[0]).toBe(60);
  expect(edge.set.plane.node_count).toBe(0);
  expect(node.set.plane.node_count).toBe(1);

  for (const draw of [edge, node]) {
    expect(draw.set.plane.pixel).toBe(2);
    expect(draw.set.plane.viewport).toEqual([240, 120]);
    expect(draw.set.plane.opacity).toBe(0.4);
  }

  dispose();
  expect(draws.size).toBe(0);
});

test("a failed node registration leaves no edge plane behind", () => {
  let active = false;
  const compositor = {
    instanced() {
      if (active) throw new Error("node registration failed");

      active = true;
      return { dispose() { active = false; } };
    },
  };

  expect(() => add_atlas_planes(compositor, {}, () => ({}))).toThrow("node registration failed");
  expect(active).toBe(false);
});
