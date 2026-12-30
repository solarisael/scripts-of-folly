import { awakening } from "../engine/awakening.js";
import { create_render_queue, scene_for } from "../scene/index.js";
import { awaiting_paint, painted, surfaces } from "../gpu/snapshot.js";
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

// Like other window uniforms, the shader opts in by declaring the field.
export function uses_awakening(definition) {
  return definition.layers?.some((layer) =>
    layer?.shader?.reflection?.bindings?.some(({ name, layout }) =>
      name === "win" && layout?.members?.some((member) => member.name === "awake")));
}

export function create_clock({ host, panel, definition, uniforms, visible, progressive }, request) {
  const view = host.ownerDocument.defaultView ?? globalThis;
  const reduced_motion = view.matchMedia?.("(prefers-reduced-motion: reduce)");

  let bloom = progressive ? awakening(host) : null;
  let motion = NO_MOTION;

  let restyled = false;
  let moving = true, resting = false;
  let last = null, seconds = 0;

  const wants_frame = () => {
    const wanted = moving && visible();
    resting = !wanted;

    return wanted;
  };

  const wake = () => {
    moving = true;

    if (!resting) return;

    // A rest is not a long frame. A window that still moves keeps its clock.
    resting = false;
    last = null;

    request();
  };

  const awaken = (now, still) => {
    if (!bloom || !visible()) return;

    uniforms.awake = bloom.sample(now, still || uniforms.motion === 0);
    if (uniforms.awake < 1) return;

    bloom.dispose();
    bloom = null;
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

    const still = reduced_motion?.matches;

    awaken(now, still);

    seconds = still ? 0 : seconds + step;
    uniforms.time = seconds;
    moving = !still && (motion.step(step) || bloom !== null || !definition.still);
  };

  return {
    wake, advance, wants_frame,

    attach(canvas) {
      Object.assign(uniforms, read_appearance(host, panel, definition.name));
      if (bloom) uniforms.awake = uniforms.motion === 0 ? 1 : 0;

      motion = definition.motion?.(canvas, uniforms, wake) ?? NO_MOTION;
    },

    restyle() {
      restyled = true;
      wake();
    },

    resume() {
      last = null;
      restyled = true;
    },

    refresh() {
      restyled = true;
      moving = true;
      request();
    },

    dispose() {
      bloom?.dispose();
      motion.dispose();
    },
  };
}

function compose(scene, canvas, options, clock, release, recover) {
  const { definition, signal, open_gpu } = options;

  return scene.compose(canvas, {
    signal, open_gpu, zone: options.zone,
    max_pixels: definition.max_pixels,
    levels: definition.levels,
    share: definition.share,

    wants_frame: clock.wants_frame,
    on_release: release,
    on_recover: recover,
  });
}

// One canvas and clock per opening. Each replacement device must present
// a fresh frame before the window can hide its native ink again.
export async function open_painting(options) {
  const { host, definition, pictures, uniforms, stay, fail, signal, token, present } = options;
  const doc = host.ownerDocument;
  // Register the visible batch before image decoding or pipeline compilation
  // can reorder it. The clock starts on the first draw, not on registration.
  const clock = create_clock(options, () => render?.(false));

  let canvas, compositor = null, render = null, layers = null;
  let drawn = {};
  let disposed = false;

  const fit = () => {
    Object.assign(uniforms, measure_window(host, canvas));
    drawn = draw_pictures(pictures, host, uniforms);
  };

  function drop_queue() {
    awaiting_paint.delete(canvas);
    render?.dispose();
    render = null;
  }

  function dispose() {
    if (disposed) return;

    disposed = true;
    signal.removeEventListener("abort", dispose);
    drop_queue();

    try {
      clock.dispose();
    } finally {
      if (canvas) {
        surfaces.delete(canvas);
        canvas.remove();
      }
      compositor?.dispose();
    }
  }

  const painting = {
    wake: clock.wake,
    restyle: clock.restyle,
    dispose,

    fits() {
      const { resolution, pixel_ratio } = measure_window(host, canvas);

      return pixel_ratio === uniforms.pixel_ratio &&
        resolution.every((side, index) => side === uniforms.resolution[index]);
    },

    refit() {
      fit();
      if (!render) return;

      layers.refit();
      clock.refresh();
    },
  };

  function start() {
    // A recovery during compose resolves with the new device. The initial
    // setup below will request its first frame once the layers exist.
    if (!layers || disposed) return;

    const generation = token();
    const draw = () => compositor.render({
      width: uniforms.resolution[0],
      height: uniforms.resolution[1],
    });

    const reveal = () => {
      if (generation === token() && stay()) present(painting, generation);
    };
    const queue = create_render_queue(draw, {
      report() {
        if (painted.has(canvas)) reveal();
        else awaiting_paint.set(canvas, reveal);
      },

      on_error(error) {
        if (render === queue && generation === token()) fail(error);
      },
    });

    render = queue;
    void queue();
  }

  function release(error, recoverable) {
    drop_queue();
    if (!recoverable) fail(error);
  }

  function recover() {
    clock.resume();
    start();
  }

  async function prepare() {
    const [files] = await Promise.all([load_pictures(doc, pictures), doc.fonts?.ready]);

    if (!stay()) return dispose();

    canvas = create_canvas(host);
    const scene = scene_for(doc);

    compositor = await compose(scene, canvas, options, clock, release, recover);

    if (!stay()) return dispose();

    // Motion can give its uniforms a first value. What Folly measures wins.
    clock.attach(canvas);
    fit();

    layers = add_layers(compositor, scene.layer(host), {
      definition, files, uniforms, advance: clock.advance, drawn: () => drawn,
    });

    start();
  }

  signal.addEventListener("abort", dispose, { once: true });

  try {
    await prepare();
  } catch (error) {
    dispose();
    throw error;
  }
}
