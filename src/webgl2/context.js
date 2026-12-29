// The gpu of the WebGL2 leg: its context, errors, loss and dispose.
//
// One hidden WebGL2 context per gpu owns every program, texture and target,
// the way one GPUDevice does, so compile() stays context-free and a target
// pass may run before any surface exists.

import { gpu_lifecycle } from "../gpu/admission.js";
import {
  copy_external_image,
  create_texture,
  write_texture,
} from "./textures.js";

function create_context(doc) {
  const view = doc?.defaultView ?? globalThis;
  const Canvas = view.OffscreenCanvas ?? globalThis.OffscreenCanvas;
  const canvas = typeof Canvas === "function" ? new Canvas(1, 1) : doc?.createElement("canvas");

  if (!canvas) throw new Error("No canvas is available for WebGL2.");

  const gl = canvas.getContext("webgl2", {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,
    depth: false,
    stencil: false,
  });

  if (!gl) throw new Error("WebGL2 is unavailable.");

  gl.bindVertexArray(gl.createVertexArray());
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

  return { gl, canvas };
}

function error_scopes(gl, report) {
  // Mirrors pushErrorScope/popErrorScope: the scope opens with a clear error
  // flag, and the pop returns the first WebGL2 error inside it, or null.
  const read_error = () => {
    const code = gl.getError();

    return code === gl.NO_ERROR || gl.isContextLost()
      ? null
      : new Error(`WebGL2 error 0x${code.toString(16)}.`);
  };

  const push_error_scope = () => {
    const earlier = read_error();

    if (earlier) report(earlier);
  };

  return { read_error, push_error_scope };
}

export const init = async ({ document: doc = globalThis.document } = {}) => {
  const { gl, canvas } = create_context(doc);
  const listeners = new Set();

  const { read_error, push_error_scope } = error_scopes(gl, (error) => gpu.report(error));
  const { promise: lost, resolve: resolve_lost } = Promise.withResolvers();

  // A restored canvas cannot make the programs of this GPU valid again.
  function context_lost() {
    gpu.context_lost = true;
    gpu.programs.clear();
    resolve_lost({ reason: "unknown", message: "WebGL2 context lost." });
  }

  const gpu = {
    kind: "webgl2",
    canvas,
    gl,
    float_targets: Boolean(gl.getExtension("EXT_color_buffer_float")),
    float_linear: Boolean(gl.getExtension("OES_texture_float_linear")),
    // With this extension the driver links off the main thread and answers
    // COMPLETION_STATUS_KHR without waiting (./programs.js).
    parallel_compile: gl.getExtension("KHR_parallel_shader_compile"),
    programs: new Map(),
    surfaces: new Map(),
    disposed: false,
    context_lost: false,
    device: {
      createTexture: (descriptor) => create_texture(gl, descriptor),
      pushErrorScope: push_error_scope,
      popErrorScope: async () => read_error(),
    },
    gpu: {
      lost,
      pushErrorScope: push_error_scope,
      popErrorScope: async () => read_error(),
      queue: {
        writeTexture: (destination, data, layout, size) =>
          write_texture(gl, destination, data, layout, size),
        copyExternalImageToTexture: (source, destination, size) =>
          copy_external_image(gl, source, destination, size),
      },
    },
    report(error) {
      for (const listener of listeners) listener(error);
    },

    onError(listener) {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },

    async settled() {
      const error = read_error();

      if (error) gpu.report(error);
    },

    dispose() {
      if (gpu.disposed) return;

      gpu.disposed = true;
      canvas.removeEventListener?.("webglcontextlost", context_lost);
      gpu.programs.clear();

      for (const surface of [...gpu.surfaces.keys()]) surface.dispose();

      resolve_lost({ reason: "destroyed", message: "WebGL2 gpu disposed." });
      gpu_lifecycle(doc).retire(() => {
        if (!gl.isContextLost()) gl.getExtension("WEBGL_lose_context")?.loseContext();
      });
    },
  };

  canvas.addEventListener("webglcontextlost", context_lost, { once: true });

  return gpu;
};
