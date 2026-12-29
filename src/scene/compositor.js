import { scene_for } from "./index.js";
import { create_composition } from "./composition_draw.js";
import { engine } from "../engine/index.js";
import { join_gpu_page, zone_id } from "../gpu/lifecycle.js";
import { surfaces } from "../gpu/snapshot.js";
import { accepted_levels } from "../gpu/budget.js";

const active_outputs = new WeakSet();

function options_for(canvas, options) {
  const { backend = "auto", max_pixels = 1048576, share = 1, wants_frame, on_release, on_recover } = options;

  if (!["auto", "webgpu", "webgl2"].includes(backend))
    throw new RangeError("Unknown scene backend.");
  if (!Number.isSafeInteger(max_pixels) || max_pixels < 1)
    throw new RangeError("The scene pixel budget must be positive.");
  if (!Number.isFinite(share) || share <= 0)
    throw new RangeError("A composition share must be positive.");

  if (wants_frame !== undefined && typeof wants_frame !== "function")
    throw new TypeError("wants_frame must be a function.");
  if (on_release !== undefined && typeof on_release !== "function")
    throw new TypeError("on_release must be a function.");
  if (on_recover !== undefined && typeof on_recover !== "function")
    throw new TypeError("on_recover must be a function.");
  if (active_outputs.has(canvas)) throw new Error("This canvas already has a compositor.");

  options.signal?.throwIfAborted();
  const accepted = accepted_levels(options.levels);
  const id = zone_id(options.zone);

  const doc = canvas.ownerDocument;
  const owner = engine(doc);

  if (owner.stopped) throw owner.failure ?? new Error("The page GPU is unavailable.");

  const output = scene_for(doc).layer(canvas, { surface: true });

  return { accepted, id, doc, output, backend, max_pixels, share };
}

function bind_inputs(add) {
  return {
    source: (layer, image, options) => add("source", layer, image, options),
    backdrop: (layer, options) => add("backdrop", layer, null, options),
    field: (layer, options) => add("field", layer, null, options),
    plane: (layer, options) => add("plane", layer, null, options),
  };
}

export async function create_compositor(canvas, options = {}) {
  const { open_gpu, wants_frame, on_release, on_recover, signal } = options;
  const { accepted, id, doc, output, backend, max_pixels, share } = options_for(canvas, options);
  const composition = create_composition(canvas, backend, max_pixels);
  const owns_surface = !surfaces.has(canvas);

  let lifecycle, frame, budget, leave;
  let disposed = false, paused = true, opening = true;
  let retry = null, pending = null, flight = null;
  let dimensions = {};

  const client = {
    target: canvas, share, levels: accepted, handle: {}, continues: false,
    get requested() { return pending !== null; },
    wants_frame(now) {
      if (disposed || output.disposed) return false;

      this.continues = !paused && Boolean(wants_frame?.(now));

      return this.requested || this.continues;
    },
    release,
    recover,
    draw,
  };

  function release(reason, recoverable = false) {
    // Notify after page cleanup but before a rejected render reaches its host.
    if (on_release && !disposed) {
      queueMicrotask(() => {
        if (!disposed) on_release(reason, recoverable);
      });
    }

    if (opening && recoverable && on_recover) {
      // A second loss can revoke a recovery before start() resumes.
      retry?.resolve();
      retry = Promise.withResolvers();
    } else if (retry) {
      retry.resolve({ reason });
      retry = null;
    }

    flight?.reject(reason);
    pending?.reject(reason);
    flight = pending = null;

    paused = true;
    client.continues = false;
    client.handle = {};
    composition.release();
  }

  async function recover() {
    if (disposed) return;
    if (opening) {
      retry?.resolve();
      return;
    }

    const renderer = await lifecycle.boot();
    if (!renderer || renderer !== lifecycle.renderer || disposed) return;

    paused = false;
    on_recover?.();
    frame.schedule();
  }

  function dispose() {
    if (disposed) return;

    disposed = true;
    active_outputs.delete(canvas);
    if (owns_surface) surfaces.delete(canvas);

    signal?.removeEventListener("abort", dispose);
    output.disown(dispose);
    const errors = [];

    function attempt(callback) {
      try {
        callback();
      } catch (error) {
        errors.push(error);
      }
    }

    for (const input of composition.entries) attempt(() => input.dispose());
    attempt(() => release(new Error("The compositor is disposed.")));
    if (leave) attempt(leave);

    if (errors.length) throw new AggregateError(errors, "Compositor cleanup failed.");
  }

  function require_live() {
    if (disposed || output.disposed) throw new Error("The compositor is disposed.");
  }

  function add(kind, layer, source, options) {
    require_live();
    const input = composition.add(kind, layer, source, options);

    if (wants_frame) frame.schedule();

    return input;
  }

  async function open() {
    const renderer = await lifecycle.boot();
    require_live();

    if (!renderer || renderer !== lifecycle.renderer)
      throw new Error("The page GPU is unavailable.");

    return composition.open(renderer);
  }

  async function start() {
    // Windows can join during backoff. Keep membership until the page grants
    // a retry, or rejects the attempt permanently. Other callers fail fast.
    if (on_recover && lifecycle.retrying)
      release(new Error("The page GPU is recovering."), true);

    let recovered = false;

    for (;;) {
      if (retry) {
        const waiting = retry;
        const failure = await waiting.promise;

        if (failure) throw failure.reason;
        require_live();
        if (retry !== waiting) continue;

        retry = null;
        recovered = true;
      }

      const job = flight = Promise.withResolvers();
      open().then(job.resolve, job.reject);

      try {
        const current = await job.promise;
        current.assert_live();
        break;
      } catch (error) {
        if (!retry) throw error;
      }
    }

    flight = null;
    opening = paused = false;

    if (recovered) on_recover();
    if (wants_frame) frame.schedule();
  }

  async function render({ width, height, pixel_ratio = 1, now } = {}) {
    require_live();
    if (pending) throw new Error("A composition render is already pending.");
    if (lifecycle.dead || lifecycle.failed) throw new Error("The page GPU is unavailable.");

    if (![width ?? 1, height ?? 1, pixel_ratio].every((n) => Number.isFinite(n) && n > 0))
      throw new RangeError("Composition dimensions and pixel ratio must be positive.");

    dimensions = { width, height, pixel_ratio };
    paused = false;
    const request = pending = { ...Promise.withResolvers(), now };

    try {
      frame.schedule();
    } catch (error) {
      pending = null;
      throw error;
    }

    return request.promise;
  }

  async function draw(frame_time, frame_ms, quality) {
    const request = pending;
    const job = flight = Promise.withResolvers();
    const now = request?.now ?? frame_time;

    try {
      composition.draw(lifecycle.renderer, budget, client, frame_time, frame_ms, quality, dimensions, now)
        .then(job.resolve, job.reject);

      let rendered;
      try {
        rendered = await job.promise;
      } finally {
        // Release may have already drained this job and started its successor.
        if (flight === job) {
          flight = null;
          composition.finish();
        }
      }
      request?.resolve(rendered);
    } catch (error) {
      // Even if the page invalidated this frame during a swap or hide, the
      // request belongs to this draw and must not wait for a live frame.
      request?.reject(error);
      throw error;
    } finally {
      if (pending === request) pending = null;
    }
  }

  try {
    active_outputs.add(canvas);
    if (owns_surface) surfaces.add(canvas);

    ({ lifecycle, frame, budget, leave } = join_gpu_page(doc, { backend, open_gpu, zone: id }, client, "composition"));
    if (lifecycle.dead) throw new Error("The page GPU is unavailable.");

    output.own(dispose);
    signal?.addEventListener("abort", dispose, { once: true });
    await start();
  } catch (error) {
    dispose();
    throw error;
  }

  return {
    get backend() { return lifecycle.renderer?.backend ?? null; },
    get format() { return composition.format; },
    ...bind_inputs(add),
    get stats() { return composition.stats; },
    dispose,
    render,
  };
}
