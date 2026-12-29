import { create_gpu_input, create_input } from "./inputs.js";
import { instanced_plane } from "./instanced.js";
import { composition_gpu, dispose_input } from "./composition_gpu.js";
import { composition_plan, scaled_size } from "./passes.js";
import { draw_composition } from "./composition_frame.js";
import { validated } from "../gpu/shared.js";
import { LEVELS } from "../gpu/budget.js";

function layout(entries) {
  return [...entries]
    .filter((input) => !input.disposed)
    .map((input, index) => {
      const style = input.layer.element.style;
      const order = Number.parseFloat(style.zIndex) || 0;
      const opacity = style.opacity === "" ? 1 : Number(style.opacity);

      return { input, index, order, opacity };
    });
}

function measure(canvas, dimensions, quality, max_pixels, renderer) {
  const {
    width = canvas.clientWidth || canvas.width,
    height = canvas.clientHeight || canvas.height,
    pixel_ratio = 1,
  } = dimensions;

  const full_density = Math.min(pixel_ratio, Math.sqrt(max_pixels / (width * height)));
  const density = full_density * quality.scale;

  const limit = renderer.gpu.device.limits?.maxTextureDimension2D ?? 8192;
  const size = scaled_size(width, height, density, max_pixels, limit);

  return { width, height, full_density, density, limit, size };
}

async function prepare(current, plan, gpu, counts) {
  const states = current.prepared;

  for (const input of plan.build) {
    current.assert_live();
    if (input.disposed) throw new Error("A composition input was disposed before build.");

    await validated(gpu, async () => {
      const prepared = await current.prepare(input);

      try {
        current.assert_live();
        if (input.disposed) throw new Error("Composition ownership changed during preparation.");
      } catch (error) {
        dispose_input(prepared);
        throw error;
      }

      states.set(input, prepared);
    });
  }

  for (const { input } of plan.ordered) {
    current.assert_live();
    const state = states.get(input);

    if (!state || input.disposed)
      throw new Error("A composition input changed during preparation.");
    if (input.kind === "source" && state.revision !== input.image_revision) {
      const revision = input.image_revision;
      await current.upload(state, input);
      current.assert_live();
      state.revision = revision;
      counts.uploads++;
    }
  }
}

// Entries outlive a device. Prepared inputs and a cached presentation belong
// only to the output that built them; an interrupted build may finish later.
export function create_composition(canvas, backend, max_pixels) {
  const entries = new Set();
  const counts = { frames: 0, uploads: 0, passes: 0 };
  const retired = [];

  let resources = null, rendering = false;
  let membership = 0, signature = null;

  function add(kind, layer, source, options = {}) {
    if (layer.disposed) throw new Error("Cannot compose a disposed layer.");
    if (layer.element === canvas)
      throw new Error("The output layer cannot also be an input.");

    if (layer.element.ownerDocument !== canvas.ownerDocument)
      throw new Error("Composition inputs must share the output document.");
    if (source === canvas)
      throw new Error("A compositor cannot sample its own output.");

    if (kind === "instanced") {
      kind = "plane";
      options = instanced_plane(options, () => resources.format, counts);
    }

    const input = kind === "field" || kind === "plane"
      ? create_gpu_input(kind, layer, options, entries, remove)
      : create_input(layer, source, options, remove, canvas);

    entries.add(input);
    membership++;

    return input;
  }

  function remove(input) {
    entries.delete(input);
    membership++;
    const state = resources?.prepared.get(input);

    if (!state) return;

    resources.prepared.delete(input);
    if (rendering) retired.push(state);
    else dispose_input(state);
  }

  function finish() {
    rendering = false;
    if (!retired.length) return;

    const failures = [];

    while (retired.length) {
      try {
        dispose_input(retired.pop());
      } catch (error) {
        failures.push(error);
      }
    }

    if (failures.length)
      throw new AggregateError(failures, "Composition input cleanup failed.");
  }

  function release() {
    const previous = resources;
    resources = signature = null;

    try {
      previous?.dispose();
    } finally {
      finish();
    }
  }

  function open(renderer) {
    if (backend !== "auto" && renderer.backend !== backend)
      throw new Error(`The page uses ${renderer.backend}, not ${backend}.`);

    return validated(renderer.gpu, () => {
      resources = composition_gpu(canvas, renderer.opened);

      return resources;
    });
  }

  async function draw(renderer, budget, client, frame_time, frame_ms, quality, dimensions, now) {
    const current = resources ?? await open(renderer);

    current.assert_live();
    rendering = true;

    const { width, height, full_density, density, limit, size } =
      measure(canvas, dimensions, quality, max_pixels, renderer);
    const plan = composition_plan(layout(entries), current.prepared);

    const next_signature = plan.dynamic ? null : JSON.stringify([
      membership, width, height, ...size,
      ...plan.ordered.map(({ index, order, opacity, input }) => [index, order, opacity, input.revision]),
    ]);

    if (!plan.dynamic && next_signature === signature) return false;

    await prepare(current, plan, renderer.gpu, counts);
    current.assert_live();

    const passes = await validated(renderer.gpu, () => {
      current.resize(plan, size, max_pixels, limit);
      budget.drawn(client, frame_time, frame_ms, width * height * full_density ** 2, quality.scale);

      return current.present(
        Math.max(1, Math.floor(width * full_density)),
        Math.max(1, Math.floor(height * full_density)),
        () => draw_composition(current, plan, size, density, {
          now, level: LEVELS.indexOf(quality), renderer, item: client, frame_time,
        }),
      );
    });

    // Settle this submission before another composition or text atlas can
    // inherit its validation error.
    current.assert_live();
    await renderer.gpu.settled();
    current.assert_live();

    counts.passes += passes;
    counts.frames++;
    signature = next_signature;

    return true;
  }

  return {
    entries, add, open, draw, release, finish,
    get format() { return resources?.format ?? null; },
    get stats() { return { ...counts }; },
  };
}
