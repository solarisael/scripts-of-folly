// A WebGL2 context for the leg in ../../src/webgl2/. It keeps its calls, and
// its driver finishes a link at a status query or when the test calls
// finish(). Block fields default to vec4f. `uniforms` names the uniforms
// outside blocks. Source `failing` does not compile.
// A constant of the context reads as its name.
const MEMBER = {
  UNIFORM_TYPE: "FLOAT_VEC4",
  UNIFORM_SIZE: 1,
  UNIFORM_OFFSET: 0,
  UNIFORM_ARRAY_STRIDE: -1,
  UNIFORM_MATRIX_STRIDE: -1,
};

export function fake_gl({
  failing = null,
  blocks = [{ bytes: 16, fields: [{ name: "_group_0_binding_0_fs.frame" }] }],
  uniforms = [],
} = {}) {
  const active = [];
  const indices = blocks.map(({ fields }, block) =>
    fields.map((field) => {
      const index = active.length;

      active.push({ ...MEMBER, ...field, UNIFORM_BLOCK_INDEX: block });
      return index;
    }),
  );
  for (const name of uniforms) active.push({ name, UNIFORM_BLOCK_INDEX: -1 });

  const calls = [];
  const programs = [];
  const buffers = new Set();

  let lost = false;
  const fails = (shader) => shader.source === failing;

  const driver = {
    isContextLost: () => lost,
    getError: () => "NO_ERROR",

    getExtension: (name) =>
      name === "WEBGL_lose_context"
        ? {
            loseContext() {
              lost = true;
            },
          }
        : null,
    createProgram() {
      const program = { shaders: [], done: false };
      programs.push(program);
      return program;
    },
    createShader: (stage) => ({ stage, source: "" }),
    shaderSource(shader, source) {
      shader.source = source;
    },
    attachShader(program, shader) {
      program.shaders.push(shader);
    },
    getProgramParameter(program, name) {
      if (name === "COMPLETION_STATUS_KHR") return program.done;

      if (name === "LINK_STATUS") {
        program.done = true;
        return !program.shaders.some(fails);
      }

      return name === "ACTIVE_UNIFORM_BLOCKS" ? blocks.length : active.length;
    },
    getShaderParameter: (shader) => !fails(shader),
    getShaderInfoLog: (shader) => `${shader.stage} log`,
    getProgramInfoLog: () => "link log",
    getActiveUniformBlockParameter: (_program, block, name) =>
      name === "UNIFORM_BLOCK_ACTIVE_UNIFORM_INDICES"
        ? indices[block]
        : blocks[block].bytes,
    getActiveUniforms: (_program, members, name) =>
      members.map((member) => active[member][name]),
    getActiveUniform: (_program, member) => active[member],
    getUniformLocation: (_program, name) =>
      uniforms.includes(name) ? name : null,
    createBuffer() {
      const buffer = {};
      buffers.add(buffer);
      return buffer;
    },
    deleteBuffer(buffer) {
      buffers.delete(buffer);
    },
  };
  const gl = new Proxy(driver, {
    get(target, name) {
      if (typeof name !== "string" || name === "then") return undefined;

      if (/^[A-Z][A-Z0-9_]*$/u.test(name)) return name;

      return (...args) => {
        calls.push([name, ...args]);
        return target[name] ? target[name](...args) : {};
      };
    },
  });

  return {
    gl,
    calls,
    programs,
    buffers,
    // The driver finishes every link that it still runs.
    finish() {
      for (const program of programs) program.done = true;
    },
  };
}

export const calls_of = (calls, name) =>
  calls.filter(([called]) => called === name).map(([, ...args]) => args);
