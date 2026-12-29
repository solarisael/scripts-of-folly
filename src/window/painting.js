import { create_render_queue, scene_for } from "../scene/index.js";
import { surfaces } from "../gpu/snapshot.js";
import { measure_window, read_appearance } from "./appearance.js";
import { add_layers } from "./layers.js";
import { draw_pictures, load_pictures } from "./pictures.js";

const MAX_STEP_SECONDS = 0.1;
const NO_MOTION = Object.freeze({ step: () => false, dispose() {} });

function create_canvas(host) {
  const canvas = host.ownerDocument.createElement("canvas");
  canvas.className = "folly-window-canvas";
  canvas.setAttribute("aria-hidden", "true");

  // Register it first: a new surface is not a change of the words.
  scene_for(host.ownerDocument).layer(canvas, { surface: true });
  surfaces.add(canvas);
  host.prepend(canvas);

  return canvas;
}

// One opening of a window: its canvas, its scene and its clock. It resolves
// after the first picture is on the canvas. `stay` throws when the window no
// longer needs it, `signal` takes the canvas away at once, even while a request
// hangs, and `fail` hears every later failure.
export async function open_painting({
  host, panel, definition, pictures, uniforms, open_gpu, visible, stay, fail, signal,
}) {
  const doc = host.ownerDocument;
  const reduced_motion = doc.defaultView.matchMedia("(prefers-reduced-motion: reduce)");
  const [files] = await Promise.all([load_pictures(doc, pictures), doc.fonts.ready]);
  stay();

  const canvas = create_canvas(host);
  signal.addEventListener("abort", () => canvas.remove(), { once: true });
  let compositor = null, render = null, layers = null;
  let motion = NO_MOTION;
  let drawn = {};
  let restyled = false;
  let moving = true, resting = false;
  let last = null, seconds = 0;
  let disposed = false;

  const wants_frame = () => {
    const wanted = moving && visible();
    resting = !wanted;

    return wanted;
  };

  const wake = () => {
    moving = true;

    if (!resting || disposed) return;

    // A rest is not a long frame. A window that still moves keeps its clock.
    resting = false;
    last = null;
    void render(false);
  };

  // Every layer of one frame gets the same time. The first one advances.
  const advance = (now) => {
    if (now === last) return;

    const step = last === null ? 0 : Math.min(MAX_STEP_SECONDS, (now - last) / 1000);
    last = now;

    if (restyled) {
      restyled = false;
      Object.assign(uniforms, read_appearance(host, panel, definition.name));
    }

    const still = reduced_motion.matches;
    seconds = still ? 0 : seconds + step;
    uniforms.time = seconds;
    moving = !still && (motion.step(step) || !definition.still);
  };

  const fit = () => {
    Object.assign(uniforms, measure_window(host, canvas));
    drawn = draw_pictures(pictures, host, uniforms);
  };

  const dispose = () => {
    if (disposed) return;

    disposed = true;
    render?.dispose();
    motion.dispose();

    try {
      compositor?.dispose();
    } finally {
      canvas.remove();
    }
  };

  try {
    const scene = scene_for(doc);
    compositor = await scene.compose(canvas, {
      signal, open_gpu,
      max_pixels: definition.max_pixels,
      levels: definition.levels,
      share: definition.share,
      wants_frame,
      on_release: fail,
    });
    stay();

    Object.assign(uniforms, read_appearance(host, panel, definition.name));
    // Motion can give its uniforms a first value. What Folly measures wins.
    motion = definition.motion?.(canvas, uniforms, wake) ?? NO_MOTION;
    fit();
    layers = add_layers(compositor, scene.layer(host), {
      definition, files, uniforms, advance, drawn: () => drawn,
    });

    const draw = () => compositor.render({
      width: uniforms.resolution[0],
      height: uniforms.resolution[1],
    });
    render = create_render_queue(draw, { report() {}, on_error: fail });
    await draw();
    stay();
  } catch (error) {
    dispose();
    throw error;
  }

  return {
    wake,
    dispose,

    restyle() {
      restyled = true;
      wake();
    },

    fits() {
      const { resolution, pixel_ratio } = measure_window(host, canvas);

      return pixel_ratio === uniforms.pixel_ratio &&
        resolution.every((side, index) => side === uniforms.resolution[index]);
    },

    refit() {
      fit();
      layers.refit();
      restyled = true;
      moving = true;
      // The compositor keeps the size of the last request.
      void render(false);
    },
  };
}
