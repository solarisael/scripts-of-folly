// GLSL programs, effects and draws for the WebGL2 leg.
//
// Rows match WebGPU: row 0 is the top in every target, and uv.y and
// gl_FragCoord.y grow downward. naga flips clip y in generated vertex shaders
// and the fullscreen triangle below puts uv.y = 0 on row 0; only present
// (./surfaces.js) flips.

import {
  GLSL_BINDING,
  block_layout,
  merge_block_layout,
  bind_block,
} from "./uniforms.js";
import { bind_texture } from "./textures.js";
import { shader_glsl } from "./shader_module.js";

const FULLSCREEN_VERTEX = `#version 300 es
precision highp float;
smooth out vec2 _vs2fs_location0;
void main() {
    vec2 corner = vec2(float((gl_VertexID & 1) << 2), float((gl_VertexID & 2) << 1));
    _vs2fs_location0 = corner * 0.5;
    gl_Position = vec4(corner - 1.0, 0.0, 1.0);
}
`;

const BLEND_PRESETS = {
  alpha: ["SRC_ALPHA", "ONE_MINUS_SRC_ALPHA", "ONE", "ONE_MINUS_SRC_ALPHA"],
  premultiplied: ["ONE", "ONE_MINUS_SRC_ALPHA", "ONE", "ONE_MINUS_SRC_ALPHA"],
  additive: ["ONE", "ONE", "ONE", "ONE"],
};

const TOPOLOGIES = {
  "triangle-list": "TRIANGLES",
  "triangle-strip": "TRIANGLE_STRIP",
  "line-list": "LINES",
  "line-strip": "LINE_STRIP",
  "point-list": "POINTS",
};

const REFUSED_DRAW_OPTIONS = ["geometry", "colors", "stencil", "blendConstant"];

const WGSL_BINDING =
  /@(group|binding)\((\d+)\)\s*@(?:group|binding)\((\d+)\)\s*var(?:<[^>]*>)?\s+(\w+)/g;
const WGSL_SAMPLED = /textureSample\w*\(\s*(\w+)\s*,\s*(\w+)/g;

const drawables = new WeakMap();

const wgsl_bindings = (wgsl, label) => {
  const names = new Map();

  for (const [, first, a, b, name] of wgsl.matchAll(WGSL_BINDING)) {
    const [group, binding] = first === "group" ? [a, b] : [b, a];
    names.set(`${group}_${binding}`, name);
  }

  const samplers = new Map();

  for (const [, texture, paired] of wgsl.matchAll(WGSL_SAMPLED)) {
    const known = samplers.get(texture);

    if (known && known !== paired) {
      throw new Error(
        `${label}: ${texture} is sampled with ${known} and ${paired}; GLSL binds one sampler per texture.`,
      );
    }

    samplers.set(texture, paired);
  }

  return { names, samplers };
};

const binding_name = (bindings, glsl_name, label) => {
  const match = GLSL_BINDING.exec(glsl_name);
  const name = match && bindings.names.get(`${match[1]}_${match[2]}`);

  if (!name) {
    throw new Error(`${label}: no WGSL binding behind GLSL "${glsl_name}".`);
  }

  return name;
};

const reflect_program = (gl, handle, bindings, label) => {
  const blocks = new Map();
  const block_count = gl.getProgramParameter(handle, gl.ACTIVE_UNIFORM_BLOCKS);

  for (let block = 0; block < block_count; block += 1) {
    const layout = block_layout(gl, handle, block, label);
    const name = binding_name(bindings, layout.first_member, label);

    let binding = blocks.get(name);
    if (binding) {
      merge_block_layout(binding.layout, layout);
    } else {
      binding = { name, point: blocks.size, layout };
      blocks.set(name, binding);
    }

    gl.uniformBlockBinding(handle, block, binding.point);
  }

  gl.useProgram(handle);
  const textures = new Map();
  const uniform_count = gl.getProgramParameter(handle, gl.ACTIVE_UNIFORMS);
  const uniforms = [...Array(uniform_count).keys()];
  const block_of = gl.getActiveUniforms(
    handle,
    uniforms,
    gl.UNIFORM_BLOCK_INDEX,
  );

  for (const uniform of uniforms) {
    const { name: glsl_name } = gl.getActiveUniform(handle, uniform);

    if (block_of[uniform] !== -1 || !GLSL_BINDING.test(glsl_name)) continue;

    const name = binding_name(bindings, glsl_name, label);

    if (!textures.has(name)) {
      const paired = bindings.samplers.get(name);
      textures.set(name, { name, sampler: paired, unit: textures.size });
    }

    const location = gl.getUniformLocation(handle, glsl_name);
    gl.uniform1i(location, textures.get(name).unit);
  }

  return {
    handle,
    blocks: [...blocks.values()],
    textures: [...textures.values()],
    first_instance: gl.getUniformLocation(handle, "naga_vs_first_instance"),
  };
};

// Loss can precede webglcontextlost. Unlike disposal of one draw or lease,
// it invalidates every program sharing this context.
const check_draw = ({ gpu, label, disposed }) => {
  if (gpu.context_lost || gpu.gl.isContextLost()) {
    gpu.programs.clear();
    throw new Error(`${label}: WebGL2 context lost.`);
  }
  if (disposed) throw new Error(`${label}: the draw is disposed.`);
  if (gpu.disposed) throw new Error(`${label}: the WebGL2 gpu is disposed.`);
};

// A status query waits until the driver has compiled and linked, so a link
// reads no status until its program is needed: both stages compile and the
// program links in one go, and the shader logs are read only on failure.
// gpu.programs holds one link for each GLSL pair, shared by every effect and
// draw of that shader, from its start.
const start_link = ({ gpu, source, glsl }) => {
  const { gl } = gpu;
  const vertex = glsl.vert ?? FULLSCREEN_VERTEX;
  const key = `${vertex}\n${glsl.frag}`;
  const started = gpu.programs.get(key);

  if (started) return started;

  const handle = gl.createProgram();
  const shaders = [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, glsl.frag],
  ].map(([stage, text]) => {
    const shader = gl.createShader(stage);
    gl.shaderSource(shader, text);
    gl.compileShader(shader);
    gl.attachShader(handle, shader);

    return shader;
  });
  gl.linkProgram(handle);

  const link = {
    key,
    handle,
    shaders,
    wgsl: source.wgsl,
    state: "linking", // linking | linked | failed
    failure: null,
    program: null,
    done: null,
  };
  gpu.programs.set(key, link);

  return link;
};

// The one status query of a link; it waits while the driver still links. A
// failed link keeps its reason for the effects that share it and leaves the
// cache, so a later compile of the source starts again.
const settle_link = (state, link) => {
  const { gpu } = state;
  const { gl } = gpu;
  const { handle, shaders } = link;
  const linked = gl.getProgramParameter(handle, gl.LINK_STATUS);

  // LINK_STATUS can block until the context is already gone.
  check_draw(state);

  if (linked) {
    link.state = "linked";
    for (const shader of shaders) gl.detachShader(handle, shader);
  } else {
    const failed = shaders.find(
      (shader) => !gl.getShaderParameter(shader, gl.COMPILE_STATUS),
    );

    link.failure = failed
      ? `GLSL compile failed. ${gl.getShaderInfoLog(failed)}`
      : `GLSL link failed. ${gl.getProgramInfoLog(handle)}`;
    link.state = "failed";
    gpu.programs.delete(link.key);
    gl.deleteProgram(handle);
  }

  for (const shader of shaders) gl.deleteShader(shader);

  link.shaders = [];
};

const finish_link = (state, link) => {
  const { gpu, label } = state;

  check_draw(state);

  // A synchronous draw may already have settled this waiter's link.
  if (link.state !== "failed" && gpu.programs.get(link.key) !== link)
    throw new Error(`${label}: the WebGL2 program is stale.`);

  if (link.state === "linking") settle_link(state, link);

  if (link.state === "failed") throw new Error(`${label}: ${link.failure}`);

  if (!link.program) {
    const program = reflect_program(
      gpu.gl,
      link.handle,
      wgsl_bindings(link.wgsl, label),
      label,
    );

    check_draw(state);

    link.program = program;
  }

  state.program = link.program;
};

const compile_sync = (state) => {
  check_draw(state);

  if (!state.program) finish_link(state, start_link(state));

  return state.program;
};

// Resolves once the driver has finished `link`, without waiting on the main
// thread: KHR_parallel_shader_compile answers COMPLETION_STATUS_KHR at once.
// Without the extension the first status query waits for the driver; it
// comes one task later, so the other links of the caller start first.
const link_done = (gpu, link) => {
  link.done ??= new Promise((resolve) => {
    // The lease that started the link may retire before another waiter.
    const { gl, parallel_compile, programs } = gpu;

    const poll = () => {
      if (
        !parallel_compile ||
        link.state !== "linking" ||
        programs.get(link.key) !== link ||
        gl.isContextLost() ||
        gl.getProgramParameter(
          link.handle,
          parallel_compile.COMPLETION_STATUS_KHR,
        )
      ) {
        resolve();
      } else {
        setTimeout(poll, 0);
      }
    };

    setTimeout(poll, 0);
  });

  return link.done;
};

const apply_output = (gl, state) => {
  const blend = state.blend;

  if (blend) {
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFuncSeparate(...blend.map((factor) => gl[factor]));
  } else {
    gl.disable(gl.BLEND);
  }
  gl.colorMask(...state.write_mask);
};

const use_program = (state) => {
  const { gl } = state.gpu;
  const program = compile_sync(state);

  gl.useProgram(program.handle);

  for (const block of program.blocks) bind_block(state, block);
  for (const binding of program.textures) bind_texture(state, binding);

  state.dirty = false;
  apply_output(gl, state);

  return program;
};

const draw_arrays = (state, program, call) => {
  const { gl } = state.gpu;
  const counts = { ...state.counts, ...call };

  if (program.first_instance) {
    gl.uniform1ui(program.first_instance, counts.firstInstance ?? 0);
  } else if (counts.firstInstance) {
    throw new Error(`${state.label}: firstInstance needs instance_index.`);
  }

  gl.drawArraysInstanced(
    state.mode,
    counts.firstVertex ?? 0,
    counts.vertices,
    counts.instances ?? 1,
  );
};

export const encode = (drawable, call = {}) => {
  const state = drawables.get(drawable);

  if (!state) throw new Error("frame.pass takes a WebGL2 effect or draw.");

  draw_arrays(state, use_program(state), call);
};

const output_state = (gl, options, label) => {
  const blend = options.blend && BLEND_PRESETS[options.blend];

  if (options.blend && !blend) {
    throw new Error(`${label}: the WebGL2 leg mirrors blend presets only.`);
  }

  const topology = TOPOLOGIES[options.topology ?? "triangle-list"];

  if (!topology)
    throw new Error(`${label}: no "${options.topology}" topology.`);

  const mask = options.writeMask ?? ["r", "g", "b", "a"];

  return {
    blend,
    write_mask: ["r", "g", "b", "a"].map((channel) => mask.includes(channel)),
    mode: gl[topology],
  };
};

const create_drawable = (gpu, source, options, counts) => {
  const label = options.label ?? "effect";
  const glsl = shader_glsl(source);

  if (!glsl) {
    throw new Error(
      `${label}: the WebGL2 leg needs shader_module(shader, { frag }) from scripts-of-folly/webgl2.`,
    );
  }

  const state = {
    gpu,
    source,
    glsl,
    label,
    bag: { ...options.set },
    dirty: true,
    disposed: false,
    program: null,
    buffers: new Map(),
    ...output_state(gpu.gl, options, label),
    counts,
  };

  const drawable = {
    set(values) {
      Object.assign(state.bag, values);
      // Omitted bindings can still hold objects that the caller mutated.
      state.dirty = true;

      return drawable;
    },

    compileSync() {
      compile_sync(state);

      return drawable;
    },

    async compile() {
      check_draw(state);

      if (state.program) return drawable;

      const link = start_link(state);
      await link_done(gpu, link);

      finish_link(state, link);

      return drawable;
    },

    // The program stays with the gpu for other draws of the shader. The
    // uniform buffers and the bound resources belong to this drawable.
    dispose() {
      if (state.disposed) return;

      state.disposed = true;

      for (const buffer of state.buffers.values()) {
        gpu.gl.deleteBuffer(buffer.handle);
      }

      state.buffers.clear();
      state.bag = {};
    },
  };
  drawables.set(drawable, state);

  return drawable;
};

export const effect = (gpu, source, options = {}) =>
  create_drawable(gpu, source, options, { vertices: 3, instances: 1 });

const refused_draw_options = (options) => {
  const refused = REFUSED_DRAW_OPTIONS.filter((key) => key in options);

  if (options.cull && options.cull !== "none") refused.push("cull");

  return refused;
};

export const draw = (gpu, options) => {
  const label = options.label ?? "draw";
  const refused = refused_draw_options(options);

  if (refused.length) {
    throw new Error(`${label}: the WebGL2 leg does not mirror ${refused}.`);
  }
  if (typeof shader_glsl(options.shader)?.vert !== "string") {
    throw new Error(`${label}: a WebGL2 draw needs a generated .vert.`);
  }

  return create_drawable(gpu, options.shader, options, {
    vertices: options.vertices ?? 3,
    instances: options.instances ?? 1,
    firstInstance: options.firstInstance ?? 0,
  });
};
