import { expect, test } from "bun:test";
import { draw, effect } from "../../src/webgl2/index.js";
import { encode } from "../../src/webgl2/programs.js";
import { shader_module } from "../../src/webgl2/shader_module.js";
import { calls_of, fake_gl } from "./fake_gl.js";

const PARALLEL = { COMPLETION_STATUS_KHR: "COMPLETION_STATUS_KHR" };
const FRAG = "#version 300 es\n// the fragment of the tests";

// A gpu of the leg; `parallel_compile` stands for KHR_parallel_shader_compile.
function make_gpu(options, parallel_compile = PARALLEL) {
  const driver = fake_gl(options);
  const gpu = {
    gl: driver.gl,
    parallel_compile,
    programs: new Map(),
    surfaces: new Map(),
    disposed: false,
  };
  return { gpu, ...driver };
}

const shader = (extra = "") =>
  shader_module(
    Object.freeze({
      version: 2,
      wgsl: `@group(0) @binding(0) var<uniform> plane: Plane;\n${extra}`,
    }),
    { frag: FRAG },
  );

// A few tasks, so a link that the driver still runs is polled.
const later = () => new Promise((resolve) => setTimeout(resolve, 10));

const program_queries = (calls) =>
  calls_of(calls, "getProgramParameter").map(([, name]) => name);

test("the effects of one shader share one link, which compiles without a status query that waits", async () => {
  const { gpu, calls, programs, finish } = make_gpu();
  const source = shader();
  const effects = [
    effect(gpu, source, { label: "a" }),
    effect(gpu, source, { label: "b" }),
  ];
  let compiled = false;
  const compiling = Promise.all(effects.map((drawable) => drawable.compile()));
  compiling.then(() => (compiled = true));
  await later();

  expect(programs).toHaveLength(1);
  expect(calls_of(calls, "compileShader")).toHaveLength(2);
  expect(calls_of(calls, "linkProgram")).toHaveLength(1);
  expect(calls_of(calls, "getShaderParameter")).toEqual([]);
  expect(new Set(program_queries(calls))).toEqual(
    new Set(["COMPLETION_STATUS_KHR"]),
  );
  expect(compiled).toBe(false);

  finish();
  expect(await compiling).toEqual(effects);
  expect(
    program_queries(calls).filter((name) => name === "LINK_STATUS"),
  ).toHaveLength(1);
  // The linked program keeps its binary; the shader objects go.
  expect(calls_of(calls, "detachShader")).toHaveLength(2);
  expect(calls_of(calls, "deleteShader")).toHaveLength(2);
});

test("a draw before the driver finishes links at once, and the pending compile resolves", async () => {
  const { gpu, calls, programs } = make_gpu();
  const drawable = effect(gpu, shader());
  const pending = drawable.compile();

  encode(drawable);
  expect(calls_of(calls, "drawArraysInstanced")).toHaveLength(1);
  expect(await pending).toBe(drawable);
  expect(programs).toHaveLength(1);
});

test("a failed link names the stage that failed, frees its objects, and the next compile links again", async () => {
  const { gpu, calls, programs, finish } = make_gpu({ failing: FRAG });
  const source = shader();
  const first = effect(gpu, source, { label: "first" });
  const second = effect(gpu, source, { label: "second" });
  const results = Promise.allSettled([first.compile(), second.compile()]);
  finish();
  const [a, b] = await results;

  expect(a.reason.message).toBe(
    "first: GLSL compile failed. FRAGMENT_SHADER log",
  );
  expect(b.reason.message).toBe(
    "second: GLSL compile failed. FRAGMENT_SHADER log",
  );
  expect(calls_of(calls, "deleteProgram")).toHaveLength(1);
  expect(calls_of(calls, "deleteShader")).toHaveLength(2);
  expect(gpu.programs.size).toBe(0);
  expect(() => first.compileSync()).toThrow("first: GLSL compile failed.");
  expect(programs).toHaveLength(2);
});

test("without KHR_parallel_shader_compile a compile still resolves", async () => {
  const { gpu, calls } = make_gpu({}, null);
  const drawable = effect(gpu, shader());

  expect(await drawable.compile()).toBe(drawable);
  expect(program_queries(calls)).not.toContain("COMPLETION_STATUS_KHR");
  expect(program_queries(calls)).toContain("LINK_STATUS");
});

const uploads = (calls) =>
  calls_of(calls, "bufferSubData").map(([, , bytes]) => [...new Float32Array(bytes)]);

const vertex_block = {
  bytes: 16,
  fields: [
    { name: "_group_0_binding_0_vs.viewport", UNIFORM_TYPE: "FLOAT_VEC2" },
    { name: "_group_0_binding_0_vs.pixel", UNIFORM_TYPE: "FLOAT", UNIFORM_OFFSET: 8 },
    { name: "_group_0_binding_0_vs.edges", UNIFORM_TYPE: "FLOAT", UNIFORM_OFFSET: 12 },
  ],
};
const fragment_block = {
  bytes: 32,
  fields: [
    { name: "_group_0_binding_0_fs.edges", UNIFORM_TYPE: "FLOAT", UNIFORM_OFFSET: 12 },
    { name: "_group_0_binding_0_fs.tint", UNIFORM_OFFSET: 16 },
  ],
};

for (const first of ["vertex", "fragment"]) {
  test(`an instanced draw packs both stages into one UBO (${first} reflected first)`, () => {
    const texture_name = "_group_0_binding_1_vs";
    const { gpu, calls, programs, buffers } = make_gpu({
      blocks: first === "vertex"
        ? [vertex_block, fragment_block]
        : [fragment_block, vertex_block],
      uniforms: [texture_name, "naga_vs_first_instance"],
    });
    const source = shader_module(
      {
        version: 2,
        wgsl: `@group(0) @binding(0) var<uniform> plane: Plane;
               @group(0) @binding(1) var data_tex: texture_2d<f32>;`,
      },
      { vert: "#version 300 es\n// vertex", frag: FRAG },
    );
    const data_tex = { gpu: { handle: {}, format: "rgba32float" } };
    const plane = {
      viewport: [640, 480],
      pixel: 0.5,
      edges: 1,
      tint: [1, 0.5, 0, 0.75],
    };
    const drawable = draw(gpu, { shader: source, vertices: 6 });

    drawable.set({ plane, data_tex });
    encode(drawable, { instances: 10_000, firstInstance: 3 });

    expect(buffers.size).toBe(1);
    expect(calls_of(calls, "uniformBlockBinding")).toEqual([
      [programs[0], 0, 0],
      [programs[0], 1, 0],
    ]);
    expect(calls_of(calls, "bufferData")).toEqual([["UNIFORM_BUFFER", 32, "DYNAMIC_DRAW"]]);
    expect(uploads(calls)).toEqual([[640, 480, 0.5, 1, 1, 0.5, 0, 0.75]]);
    expect(calls_of(calls, "uniform1i")).toEqual([[texture_name, 0]]);
    expect(calls_of(calls, "bindTexture")).toEqual([["TEXTURE_2D", data_tex.gpu.handle]]);
    expect(calls_of(calls, "bindSampler")).toEqual([[0, null]]);
    expect(calls_of(calls, "uniform1ui")).toEqual([["naga_vs_first_instance", 3]]);
    expect(calls_of(calls, "drawArraysInstanced")).toEqual([["TRIANGLES", 0, 6, 10000]]);

    calls.length = 0;
    plane.tint[3] = 0.25;
    encode(drawable.set({ plane }), { instances: 2 });
    expect(uploads(calls)).toEqual([[640, 480, 0.5, 1, 1, 0.5, 0, 0.25]]);
    expect(calls_of(calls, "uniform1ui")).toEqual([["naga_vs_first_instance", 0]]);

    calls.length = 0;
    encode(drawable.set({ plane }), { instances: 1 });
    expect(uploads(calls)).toEqual([]);
  });
}

test("a shared array packs the longest active prefix once, with its std140 stride", () => {
  const block = (stage, count) => ({
    bytes: 48,
    fields: [{
      name: `_group_0_binding_0_${stage}.points[0]`,
      UNIFORM_TYPE: "FLOAT_VEC2",
      UNIFORM_ARRAY_STRIDE: 16,
      UNIFORM_SIZE: count,
    }],
  });
  const { gpu, calls } = make_gpu({ blocks: [block("fs", 1), block("vs", 3)] });
  let reads = 0;
  const plane = {
    get points() {
      reads += 1;
      return [[1, 2], [3, 4], [5, 6]];
    },
  };
  encode(effect(gpu, shader(), { set: { plane } }));
  expect(uploads(calls)).toEqual([[1, 2, 0, 0, 3, 4, 0, 0, 5, 6, 0, 0]]);
  expect(reads).toBe(1);
});

test.each([true, false])("trimmed matrix array retains both strides, trimmed first: %s", (first) => {
  const short = {
    bytes: 32,
    fields: [{ name: "_group_0_binding_0_fs.transforms", UNIFORM_TYPE: "FLOAT_MAT2" }],
  };
  const full = {
    bytes: 64,
    fields: [{
      name: "_group_0_binding_0_vs.transforms[0]", UNIFORM_TYPE: "FLOAT_MAT2",
      UNIFORM_ARRAY_STRIDE: 32, UNIFORM_MATRIX_STRIDE: 16, UNIFORM_SIZE: 2,
    }],
  };
  const { gpu, calls } = make_gpu({ blocks: first ? [short, full] : [full, short] });
  const plane = { transforms: [[1, 2, 3, 4], [5, 6, 7, 8]] };

  encode(effect(gpu, shader(), { set: { plane } }));
  expect(uploads(calls)).toEqual([[1, 2, 0, 0, 3, 4, 0, 0, 5, 6, 0, 0, 7, 8, 0, 0]]);
});

test("updating a clock uploads only changed uniform bytes, including mutations of omitted bindings", () => {
  const { gpu, calls } = make_gpu({
    blocks: [
      { bytes: 16, fields: [{ name: "_group_0_binding_0_fs.frame" }] },
      { bytes: 16, fields: [{ name: "_group_0_binding_1_fs.time" }] },
    ],
  });
  const plane = { frame: new Float32Array([0, 1, 3, 4]) };
  const clock = { time: [1, 0, 0, 0] };
  const drawable = effect(gpu, shader("@group(0) @binding(1) var<uniform> clock: Clock;"), {
    set: { plane, clock },
  });

  encode(drawable);
  expect(uploads(calls)).toEqual([[0, 1, 3, 4], [1, 0, 0, 0]]);

  calls.length = 0;
  clock.time[0] = 2;
  encode(drawable.set({ clock }));
  expect(uploads(calls)).toEqual([[2, 0, 0, 0]]);

  calls.length = 0;
  plane.frame[0] = -0;
  encode(drawable.set({ clock }));
  expect(uploads(calls)).toEqual([[-0, 1, 3, 4]]);

  calls.length = 0;
  encode(drawable.set({ clock: { time: [2 + 2 ** -26, 0, 0, 0] } }));
  expect(uploads(calls)).toEqual([]);

  calls.length = 0;
  encode(drawable.set({ plane: undefined }));
  expect(uploads(calls)).toEqual([[0, 0, 0, 0]]);
});

test("a reused draw rebinds its own uniform buffer without uploading unchanged data", () => {
  const { gpu, calls } = make_gpu();
  const source = shader();
  const first = effect(gpu, source, { set: { plane: { frame: [1, 2, 3, 4] } } });
  const second = effect(gpu, source, { set: { plane: { frame: [4, 3, 2, 1] } } });

  encode(first);
  const [[, point, original]] = calls_of(calls, "bindBufferBase");

  calls.length = 0;
  encode(second);
  const [[, , other]] = calls_of(calls, "bindBufferBase");
  expect(other).not.toBe(original);

  calls.length = 0;
  encode(first.set({}));
  expect(calls_of(calls, "bindBufferBase")).toEqual([["UNIFORM_BUFFER", point, original]]);
  expect(uploads(calls)).toEqual([]);
});

test("dispose frees the uniform buffers of a draw, and other draws keep the shared program", () => {
  const { gpu, calls, buffers } = make_gpu();
  const source = shader();
  const set = { plane: { frame: [1, 2, 3, 4] } };
  const kept = effect(gpu, source, { set });
  const dropped = effect(gpu, source, { set });
  encode(kept);
  encode(dropped);
  expect(buffers.size).toBe(2);

  dropped.dispose();
  expect(buffers.size).toBe(1);
  expect(() => encode(dropped)).toThrow("effect: the draw is disposed.");

  encode(kept);
  expect(calls_of(calls, "deleteProgram")).toEqual([]);
  expect(calls_of(calls, "drawArraysInstanced")).toHaveLength(3);
});
