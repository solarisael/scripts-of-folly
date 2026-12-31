import { open_gpu } from "../gpu/open_gpu.js";
import { shader_module } from "../webgl2/shader_module.js";
import { canvas_fit, dark, edge_sizes, lobe_phase, output } from "./burn_soft.js";
import { FRAG } from "./glsl.generated.js";
import paper_burn from "./wgsl.generated.js";

// The controller loads this module on demand. It holds the shader text of
// both legs, which a page with a different transition mode never needs.
const shader = shader_module(paper_burn, { frag: FRAG });

// The uniform block of paper_burn.wgsl.
const uniforms = (viewport) => ({
  viewport, origin: [0, 0], progress: 0, mode: 0, seed: 0, dark: 0,
  pixel: [1, 1], ragged: 0, rim: 0, paper: [1, 1, 1, 1], ink: [0, 0, 0, 1],
  lobes: [1, 0, 1, 0],
});

// `size` is the backing store. The shader works in CSS pixels.
function write(burn, frame, size) {
  const { rim, ragged } = edge_sizes(burn.viewport[0], burn.viewport[1]);

  burn.rim = rim;
  burn.ragged = ragged;

  burn.pixel[0] = burn.viewport[0] / size[0];
  burn.pixel[1] = burn.viewport[1] / size[1];

  burn.origin[0] = frame.origin_x;
  burn.origin[1] = frame.origin_y;

  burn.progress = frame.progress;
  burn.mode = frame.mode;
  burn.seed = frame.seed;

  for (let i = 0; i < 2; i++) {
    const phase = lobe_phase(frame.seed, i);

    burn.lobes[2 * i] = Math.cos(phase);
    burn.lobes[2 * i + 1] = Math.sin(phase);
  }

  burn.dark = Number(dark(frame.paper)) | (frame.ember === "ink" ? 2 : 0);
  burn.paper = frame.paper;
  burn.ink = frame.ink;
}

// Throws after the device fails, so the controller changes to the 2D painter.
function watch(gpu, signal) {
  let failure;
  const fail = (error) => { failure = error; };

  gpu.lost.then(fail);
  gpu.onError(fail);

  return () => {
    signal?.throwIfAborted();

    if (failure) throw failure;
    if (gpu.disposed || gpu.gl?.isContextLost()) throw new Error("The burn GPU is unavailable.");
  };
}

// A 2D copy from a hidden GPU canvas can fault the driver. Transfer ownership
// of the frame instead, so the visible canvas can hold it across the swap.
function bitmap_output(canvas, { OffscreenCanvas }) {
  if (!OffscreenCanvas) throw new Error("The burn needs an OffscreenCanvas for WebGPU.");

  const drawing = new OffscreenCanvas(1, 1);
  const bitmap = canvas.getContext("bitmaprenderer");

  if (!bitmap) throw new Error("The burn needs a bitmaprenderer for WebGPU.");

  function transfer() {
    const image = drawing.transferToImageBitmap();

    try { bitmap.transferFromImageBitmap(image); }
    catch (error) {
      image.close();
      throw error;
    }
  }

  return { drawing, transfer, clear: () => bitmap.transferFromImageBitmap(null) };
}

// WebGL2 supplies the rows of this surface in a shared frame bitmap.
function gl_output(canvas, document) {
  const { context, clear } = output(canvas);

  function present(image, x, y, width, height) {
    context.globalCompositeOperation = "copy";
    context.drawImage(image, x, y, width, height, 0, 0, width, height);
    context.globalCompositeOperation = "source-over";
  }

  return { drawing: document.createElement("canvas"), present, clear };
}

async function build({ api, gpu, kind }, canvas, document, check) {
  const { drawing, transfer, present, clear } = kind === "webgpu"
    ? bitmap_output(canvas, document.defaultView) : gl_output(canvas, document);

  const { fit, viewport } = canvas_fit(canvas, document.defaultView);
  const set = { burn: uniforms(viewport) };
  const options = {
    size: [1, 1], autoResize: false, dpr: 1, alphaMode: "premultiplied", clearColor: [0, 0, 0, 0],
  };

  if (present) options.present = present;

  const surface = api.surface(gpu, drawing, options);
  const effect = api.effect(gpu, shader, { set, label: "paper-burn" });
  const render = (current) => current.pass(surface, effect);

  await effect.compile(surface);
  check();
  await gpu.settled();

  function draw(frame) {
    check();

    const size = fit(frame);
    const current = surface.size;

    if (current[0] !== size[0] || current[1] !== size[1]) surface.resize(size);

    write(set.burn, frame, size);
    effect.set(set);
    api.frame(gpu, render);

    check();
    transfer?.();
  }

  return { draw, clear };
}

export async function open_burn_painter(canvas, { document = canvas.ownerDocument, backend = "auto", signal } = {}) {
  const leg = await open_gpu(backend, { document, persistent: true, signal });
  const { gpu, kind } = leg;
  let released = false;

  function dispose() {
    if (released) return;

    released = true;
    signal?.removeEventListener("abort", dispose);
    gpu.dispose();
  }

  try {
    signal?.throwIfAborted();
    signal?.addEventListener("abort", dispose, { once: true });

    const check = watch(gpu, signal);
    const { draw, clear } = await build(leg, canvas, document, check);

    check();

    return { kind, draw, clear, dispose };
  } catch (error) {
    dispose();
    signal?.throwIfAborted();

    throw error;
  }
}
