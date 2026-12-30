import { open_gpu } from "../gpu/open_gpu.js";
import { shader_module } from "../webgl2/shader_module.js";
import { dark, output, RAGGED, RIM } from "./burn_soft.js";
import { FRAG } from "./glsl.generated.js";
import paper_burn from "./wgsl.generated.js";

// The controller loads this module on demand. It holds the shader text of
// both legs, which a page with a different transition mode never needs.
const shader = shader_module(paper_burn, { frag: FRAG });

// The uniform block of paper_burn.wgsl.
const uniforms = () => ({
  viewport: [1, 1], origin: [0, 0], progress: 0, mode: 0, seed: 0, dark: 0,
  pixel: [1, 1], ragged: RAGGED, rim: RIM, paper: [1, 1, 1, 1], ink: [0, 0, 0, 1],
});

// `size` is the backing store. The shader works in CSS pixels.
function write(burn, frame, size) {
  burn.viewport[0] = frame.view_width;
  burn.viewport[1] = frame.view_height;

  burn.pixel[0] = frame.view_width / size[0];
  burn.pixel[1] = frame.view_height / size[1];

  burn.origin[0] = frame.origin_x;
  burn.origin[1] = frame.origin_y;

  burn.progress = frame.progress;
  burn.mode = frame.mode;
  burn.seed = frame.seed;

  burn.dark = Number(dark(frame.paper));
  burn.paper = frame.paper;
  burn.ink = frame.ink;
}

// Throws after the device fails, so the controller changes to the 2D painter.
function watch(gpu) {
  let failure;
  const fail = (error) => { failure = error; };

  gpu.lost.then(fail);
  gpu.onError(fail);

  return () => {
    if (failure) throw failure;
    if (gpu.disposed || gpu.gl?.isContextLost()) throw new Error("The burn GPU is unavailable.");
  };
}

async function build({ api, gpu, kind }, document, show) {
  const drawing = document.createElement("canvas");
  const set = { burn: uniforms() };

  const surface = api.surface(gpu, drawing, {
    size: [1, 1], autoResize: false, dpr: 1, alphaMode: "premultiplied",
    clearColor: [0, 0, 0, 0], ...(kind === "webgl2" && { present: show }),
  });
  const effect = api.effect(gpu, shader, { set, label: "paper-burn" });

  await effect.compile(surface);
  await gpu.settled();

  return { drawing, set, surface, effect };
}

export async function open_burn_painter(canvas, { document = canvas.ownerDocument, backend = "auto" } = {}) {
  const { context, fit, clear } = output(canvas, document.defaultView);
  const leg = await open_gpu(backend, { document, persistent: true });
  const { api, gpu, kind } = leg;

  const check = watch(gpu);

  // The GPU draws on its own canvas. A copy on the 2D canvas keeps the last
  // frame while the page waits under the paper, and lets `clear` act at once.
  const show = (image, x, y, width, height) => {
    context.globalCompositeOperation = "copy";
    context.drawImage(image, x, y, width, height, 0, 0, width, height);
    context.globalCompositeOperation = "source-over";
  };

  try {
    const { drawing, set, surface, effect } = await build(leg, document, show);
    const render = (current) => current.pass(surface, effect);

    check();

    function draw(frame) {
      check();
      const size = fit(frame);

      if (surface.size[0] !== size[0] || surface.size[1] !== size[1]) surface.resize(size);

      write(set.burn, frame, size);
      effect.set(set);
      api.frame(gpu, render);

      check();
      if (kind === "webgpu") show(drawing, 0, 0, size[0], size[1]);
    }

    return { kind, draw, clear, dispose: () => gpu.dispose() };
  } catch (error) {
    gpu.dispose();

    throw error;
  }
}
