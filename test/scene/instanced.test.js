import { expect, test } from "bun:test";
import { createMockGPUDevice, getMockGPUDeviceInstrumentation } from "@vgpu/core";
import { prepareShader } from "@vgpu/wgsl/prepare";
import * as api from "vgpu/mock";
import { DataTexture } from "../../src/scene/data_texture.js";
import { instanced_plane } from "../../src/scene/instanced.js";
import { create_texture, write_texture } from "../../src/webgl2/textures.js";
import { add_layers } from "../../src/window/layers.js";
import { calls_of, fake_gl } from "../webgl2/fake_gl.js";

function device() {
  const native = createMockGPUDevice();
  native.lost = Promise.withResolvers().promise;
  return native;
}

function crossing() {
  const data = new Float32Array(4108).subarray(4, 4104);
  data[0] = 2;
  data.set([7, 8, 9, 10], 4096);

  return data;
}

test("a sliced WebGL2 upload starts the partial row at the next y without padding", () => {
  const { gl, calls } = fake_gl();
  const gpu = {
    device: { createTexture: desc => create_texture(gl, desc) },
    queue: { writeTexture: (...args) => write_texture(gl, ...args) },
  };
  const data = crossing();
  const map = DataTexture(gpu, { size: data.byteLength });

  map.write_prefix(data);
  const [row, tail] = calls_of(calls, "texSubImage2D");
  expect(row.slice(2, 6)).toEqual([0, 0, 1024, 1]);
  expect(row[8][0]).toBe(2);
  expect(tail.slice(2, 6)).toEqual([0, 1, 1, 1]);
  expect([...tail[8]]).toEqual([7, 8, 9, 10]);
  map.dispose();
});

test("a lost WebGL2 context reports the texture creation failure, not a zero row limit", () => {
  const { gl } = fake_gl();
  gl.getParameter = () => null;
  gl.createTexture = () => null;

  const gpu = { gl, device: { createTexture: desc => create_texture(gl, desc) } };

  expect(() => DataTexture(gpu, { size: 16 })).toThrow("Cannot create DataTexture.");
});

test("WebGPU replacement clears stale records and preserves the view's byte offset", async () => {
  const gpu = await api.initFromDevice(device());
  const data = crossing();
  const map = DataTexture(gpu, { size: data.byteLength });
  const bytes = map.texture.gpu.__vgpuMockBytes;
  const words = new Float32Array(bytes.buffer, bytes.byteOffset, data.length);

  map.write(data);
  expect(words[0]).toBe(2);
  expect([...words.subarray(4096)]).toEqual([7, 8, 9, 10]);
  map.write(data.subarray(4096));
  expect([...words.subarray(0, 4)]).toEqual([7, 8, 9, 10]);
  expect(words[4096]).toBe(0);
  expect(() => map.write_prefix(data.subarray(1))).toThrow(/texels/);
  map.dispose();
  gpu.dispose();
});

// Observe the submitted draw rather than the options handed to vgpu. This
// also exercises vertex texture reflection, pipeline and bind group lifetimes.
async function output() {
  const draws = [];
  const native = device();
  const create = native.createCommandEncoder.bind(native);
  native.createCommandEncoder = (...args) => {
    const encoder = create(...args);
    const begin = encoder.beginRenderPass.bind(encoder);

    encoder.beginRenderPass = desc => ({
      ...begin(desc),
      draw(vertices, instances) { draws.push([vertices, instances]); },
    });
    return encoder;
  };
  const gpu = await api.initFromDevice(native);
  const target = api.target(gpu, { size: [4, 4], format: "rgba8unorm" });

  return {
    gpu, draws, pipelines: getMockGPUDeviceInstrumentation(native),
    paint(input, state) {
      api.frame(gpu, frame => {
        frame.pass({ target }, pass => input.draw(pass, { state, now: 10, size: [4, 4] }));
      });
    },
    dispose() {
      target.destroy();
      gpu.dispose();
    },
  };
}

const fragment = `@fragment fn fs() -> @location(0) vec4f { return vec4f(1.0); }`;

const shader = prepareShader(`
  @group(0) @binding(0) var data_tex: texture_2d<f32>;
  @vertex fn vs(@builtin(instance_index) i: u32) -> @builtin(position) vec4f {
    return textureLoad(data_tex, vec2i(i32(i & 1023u), i32(i >> 10u)), 0);
  }
  ${fragment}`);

test("a non-top plane precompiles the image pair as well as the WebGPU surface", async () => {
  const out = await output();
  const records = { data: new Float32Array(4), generation: 0 };
  const plane = instanced_plane({ shader, stride: 16, read: () => records },
    () => "bgra8unorm", { uploads: 0 });
  const state = await plane.build(out.gpu, api);
  const formats = out.pipelines.createRenderPipelineAsyncDescriptors.map(
    desc => desc.fragment.targets[0].format,
  );

  expect(formats.toSorted()).toEqual(["bgra8unorm", "rgba8unorm"]);
  out.paint(plane, state);
  expect(out.draws).toEqual([[6, 1]]);
  expect(out.pipelines.calls.createRenderPipeline).toBe(0);
  state.dispose();
  out.dispose();
});

test("a WebGPU draw without dispose preserves the original compile failure", async () => {
  const plane = instanced_plane({ shader, stride: 16, read: () => null },
    () => "rgba8unorm", { uploads: 0 });
  const error = new Error("pipeline failed");
  const drawable = { compile: async () => { throw error; } };

  await expect(plane.build({}, { draw: () => drawable })).rejects.toBe(error);
});

test("a throwing texture release cannot strand the instance map", async () => {
  const plane = instanced_plane({ shader, stride: 16, read: () => null },
    () => "rgba8unorm", { uploads: 0 });
  const state = await plane.build({}, { draw: () => ({ compile() {} }) });
  state.map = { dispose() { throw new Error("release failed"); } };

  expect(() => state.dispose()).toThrow("release failed");
  expect(state.map).toBeNull();
});

test("instance storage doubles up to the device limit and releases even without draw disposal", async () => {
  const { gl } = fake_gl();
  gl.getParameter = () => 5;
  const gpu = {
    gl,
    device: { createTexture: desc => create_texture(gl, desc) },
    queue: { writeTexture: (...args) => write_texture(gl, ...args) },
  };
  const records = { generation: 0 };
  const plane = instanced_plane({ shader, stride: 16, read: () => records },
    () => "rgba8unorm", { uploads: 0 });
  const drawable = { compile() {}, set() {} };
  const state = await plane.build(gpu, { draw: () => drawable });
  const paint = (rows) => {
    records.data = new Float32Array(4096 * rows);
    records.generation++;
    plane.draw({ draw() {} }, { state });

    return state.map.texture;
  };

  const initial = paint(2);
  const grown = paint(3);
  expect(initial.gpu.handle).toBeNull();
  expect(paint(4)).toBe(grown);
  const last = paint(5);
  expect(last.size).toEqual([1024, 5]);
  expect(() => paint(6)).toThrow(/texture limit/);
  expect(state.map.texture).toBe(last);
  state.dispose();
  expect(last.gpu.handle).toBeNull();
  expect(state.map).toBeNull();
});

test("instanced planes skip clean uploads and empty draws; growth replaces the binding", async () => {
  const out = await output();
  const records = { data: new Float32Array(8), generation: 0 };
  const uploaded = [];
  const plane = instanced_plane({
    shader, stride: 16, read: () => records, on_upload: bytes => uploaded.push(bytes),
  }, () => "rgba8unorm", { uploads: 0 });
  const state = await plane.build(out.gpu, api);

  out.paint(plane, state);
  const first = state.map.texture;
  records.data = records.data.slice();
  out.paint(plane, state);
  records.data = crossing();
  records.generation++;
  out.paint(plane, state);
  expect(() => first.view).toThrow(/destroyed/);
  records.data = new Float32Array(0);
  records.generation++;
  out.paint(plane, state);
  expect(out.draws).toEqual([[6, 2], [6, 2], [6, 1025]]);
  expect(uploaded).toEqual([32, 16400]);
  state.dispose();
  out.dispose();
});

test("window layers with counts submit the requested geometry and still advance uniforms", async () => {
  const shader = prepareShader(`
    struct Window { awake: f32 }
    @group(0) @binding(0) var<uniform> win: Window;
    @vertex fn vs(@builtin(instance_index) i: u32) -> @builtin(position) vec4f {
      return vec4f(f32(i), win.awake, 0.0, 1.0);
    }
    ${fragment}`);
  const out = await output();
  const uniforms = { awake: 0 };
  let input;
  const compositor = {
    format: "rgba8unorm",
    plane(layer, options) { input = options; },
  };

  add_layers(compositor, {}, {
    definition: { name: "dots", layers: [{ kind: "plane", shader, vertices: 9, instances: 7 }] },
    files: {}, drawn: () => ({}), uniforms,
    advance(now) { uniforms.awake = now / 20; },
  });
  const state = await input.build(out.gpu, api);
  out.paint(input, state);
  expect(out.draws).toEqual([[9, 7]]);
  expect(uniforms.awake).toBe(0.5);
  state.dispose();
  out.dispose();
});
