import { EFFECT_SLOTS, EFFECT_SLOT_COUNT } from "./effect_slots.js";
import { create_fence_meter } from "./fence_meter.js";
import {
  MASK_DRAWS,
  SEQUENCE_PAGE_BYTES,
  create_sequence,
  sequence_layout,
  sequence_refusal,
  sequence_steps,
} from "./sequence_passes.js";
import { validated } from "./shared.js";
import { load_text_shader } from "./text_shaders.generated.js";
import { water_bank } from "./water_bank.js";

function program_key(kind, names, water) {
  if (kind === "transition") return "transition";
  if (names.length !== 1) return "general";
  if (kind === "panel") return "panel";
  if (names[0] === "drown" && water) return water.general ? "general" : "water";

  return names[0];
}

const ZERO = Object.freeze([0, 0, 0, 0]);
const UNIT = Object.freeze([0, 0, 1, 1]);

function finite(value, fallback = 0) {
  const number = Number(value);

  return Number.isFinite(number) ? number : fallback;
}

function color(value, fallback = [0, 0, 0]) {
  if (!Array.isArray(value) && !ArrayBuffer.isView(value)) return fallback;

  return [finite(value[0]), finite(value[1]), finite(value[2])];
}

function physical_size(canvas, captured) {
  const source_width = finite(canvas?.width, 0);
  const source_height = finite(canvas?.height, 0);
  const width = Math.max(
    1,
    Math.round(source_width || finite(captured?.width, 1)),
  );
  const height = Math.max(
    1,
    Math.round(source_height || finite(captured?.height, 1)),
  );

  return [width, height];
}

// Unnamed slots have zero intensity. Replacing all rows on capture also
// clears effects left on a draw by its previous owner.
function pack_effects(effect_names, parameter_sets) {
  const settings = Array(EFFECT_SLOT_COUNT).fill(ZERO);
  const colors = Array(EFFECT_SLOT_COUNT).fill(ZERO);

  for (let i = 0; i < effect_names.length; i += 1) {
    const slot = EFFECT_SLOTS[effect_names[i]];

    if (slot === undefined)
      throw new Error(`Unknown vgpu effect: ${effect_names[i]}`);

    const params = parameter_sets[i] ?? {};
    settings[slot] = [
      finite(params.intensity),
      finite(params.motion, 1),
      finite(params.speed, 1),
      finite(params.font_size),
    ];
    colors[slot] = [
      ...color(params.accent),
      slot === EFFECT_SLOTS.rift && params.color_override ? 1 : 0,
    ];
  }

  return { settings, colors };
}

function update_values(handle, entry, clock, now) {
  const { values, drawable } = handle;
  const { rect, clip, ripple } = values;
  const drop = handle.water?.drop;
  const update_wave = drop || ripple?.[3];
  const awake = entry.item?.awake ?? 1;
  const fading = values.base && values.base[3] !== awake;
  if (fading) values.base[3] = awake;

  // A paused draw keeps its own time. The rest of the frame is the page's.
  if (handle.time !== undefined) {
    values.frame.set(clock.frame);
    values.frame[2] = handle.time;
  }

  if (drop) {
    const age = Math.max(0, now - drop.started) / 1000;
    ripple[0] = drop.x;
    ripple[1] = drop.y;
    ripple[2] = age;
    ripple[3] = age < 1.2 && clock.frame[2] > 0 ? 1 : 0;
    handle.settle_at = ripple[3] ? drop.started + 1200 : undefined;

    if (age >= 1.2) handle.water.drop = null;
  }

  // VGPU packs every supplied binding. Stable tiles need only a clock
  // update unless the reader has disturbed this part of the water.
  if (
    !values.transition && !fading &&
    rect[0] === entry.rect.left && rect[1] === entry.rect.top &&
    rect[2] === entry.rect.width && rect[3] === entry.rect.height &&
    clip[0] === entry.clip.left && clip[1] === entry.clip.top &&
    clip[2] === entry.clip.right && clip[3] === entry.clip.bottom
  ) {
    drawable.set(update_wave ? handle.wave_clock : handle.clock ?? clock);

    return;
  }

  rect[0] = finite(entry.rect.left);
  rect[1] = finite(entry.rect.top);
  rect[2] = Math.max(1, finite(entry.rect.width, handle.width));
  rect[3] = Math.max(1, finite(entry.rect.height, handle.height));
  clip[0] = finite(entry.clip.left);
  clip[1] = finite(entry.clip.top);
  clip[2] = finite(entry.clip.right, rect[0] + rect[2]);
  clip[3] = finite(entry.clip.bottom, rect[1] + rect[3]);

  if (values.transition) {
    values.transition.set(entry.transition ?? ZERO);
    values.travel.set(entry.travel ?? ZERO);
  }

  drawable.set(values);
}

function copy_capture(gpu, texture, soft_texture, captured, width, height) {
  const queue = gpu.gpu?.queue;

  if (!queue || typeof queue.copyExternalImageToTexture !== "function")
    throw new Error("vgpu native queue cannot upload a capture");

  queue.copyExternalImageToTexture(
    { source: captured.canvas, flipY: false },
    { texture: texture.gpu, premultipliedAlpha: false, colorSpace: "srgb" },
    { width, height, depthOrArrayLayers: 1 },
  );

  // The mask needs only alpha; keep the native premultiplied channels.
  if (captured.soft_canvas) {
    const source = captured.soft_canvas;
    queue.copyExternalImageToTexture(
      { source, flipY: false },
      { texture: soft_texture.gpu, premultipliedAlpha: true, colorSpace: "srgb" },
      { width: source.width, height: source.height, depthOrArrayLayers: 1 },
    );
  }
}

// `opened` is { kind, api, gpu } from renderer.js: the vgpu module or the
// WebGL2 leg, and the gpu its init() returned.
export async function create_gpu_backend(
  canvas,
  opened,
  {
    is_alive = () => true,
    on_lost = () => {},
    budget,
    present,
  } = {},
) {
  const { kind: backend_kind, api, gpu } = opened;
  const view = canvas?.ownerDocument?.defaultView ?? globalThis;
  let disposed = false;
  let device_lost = false;

  // A custom opener can lose the device while surface validation is still
  // pending. Its loss promise can signal that through either channel.
  function lost(reason) {
    if (disposed || !is_alive()) return;

    device_lost = true;
    on_lost(reason);
  }

  const loss = gpu.lost ?? gpu.gpu?.lost;
  loss?.then(lost, lost);

  if (!canvas || typeof canvas.getContext !== "function") {
    disposed = true;
    gpu.dispose();
    throw new Error("GPU backend requires a canvas");
  }
  if (!is_alive()) {
    disposed = true;
    gpu.dispose();

    return null;
  }

  const webgpu = backend_kind === "webgpu";
  const canvas_format = webgpu
    ? (view.navigator?.gpu?.getPreferredCanvasFormat?.() ?? "bgra8unorm")
    : "rgba8unorm";
  const alive = () => !disposed && !device_lost && !gpu.disposed && is_alive();
  const handles = new Set();
  let current_size = physical_size(canvas, {
    width: canvas.width,
    height: canvas.height,
  });
  let pending_size = null;
  let current_dpr = 1;
  // Device pixels per CSS pixel of the surface: dpr times the render scale.
  // The shader keeps the real dpr, so a lower scale changes only the pixel
  // count, not the look.
  let current_density = 1;
  // The part of the surface that the next render draws into, from its top
  // left, in device pixels. `fit` leaves the surface larger than this part.
  let area = { x: 0, y: 0, width: current_size[0], height: current_size[1] };
  const frame = new Float32Array(4);
  const clock = { frame };
  let glyph_sampler;
  let canvas_surface;
  // A WebGL frame owns its bitmap only until frame() returns. The text
  // surface has one pass target per submission, starting at the origin.
  let tiles;
  const direct = backend_kind === "webgl2" && present;
  const show = (image) => {
    present(tiles, image);
    tiles = null;
  };

  try {
    canvas_surface = await validated(gpu, () => api.surface(gpu, canvas, {
      autoResize: false,
      size: current_size,
      dpr: 1,
      format: canvas_format,
      colorSpace: "srgb",
      label: "folly-vgpu.surface",
      ...(direct && { present: show }),
    }));

    if (!alive()) {
      disposed = true;
      canvas_surface.dispose();
      gpu.dispose();

      return null;
    }
  } catch (error) {
    disposed = true;
    gpu.dispose();
    throw error;
  }

  // GPU timing: each effect draws in its own pass, and the pass reports its
  // time under the name of its handle. Without the feature all effects share
  // one pass, untimed.
  let timer = null;
  let unsubscribe_timer = () => {};
  let next_span_id = 0;
  let timer_block = 0;

  function receive_times(batch) {
    // All passes in a submission belong to its encoding generation.
    for (const name in batch) {
      budget.timestamp_batch(batch, Number(name.slice(name.lastIndexOf("/") + 1)));
      break;
    }
  }

  function open_timer(block) {
    unsubscribe_timer();
    timer?.dispose();
    timer = null;

    try {
      timer = api.timer(gpu);
      unsubscribe_timer = timer.onResults(receive_times);
      timer_block = block;
    } catch (error) {
      console.warn("[Scripts of Folly] GPU timing unavailable", error);
      timer?.dispose();
      timer = null;
    }
  }

  if (
    budget &&
    webgpu &&
    typeof api.timer === "function" &&
    gpu.gpu?.features?.has?.("timestamp-query")
  ) {
    open_timer(budget.generation >>> 8);
  }

  // Keep both ends of every fence measurement on the same clock.
  const host = view.performance && view.MessageChannel ? view : globalThis;
  const meter = budget && backend_kind === "webgl2" && gpu.gl?.fenceSync
    ? create_fence_meter(gpu.gl, budget, host) : null;

  budget?.backend_opened({ timestamps: Boolean(timer), fences: Boolean(meter) });

  const span_of = (handle, pass = 0) => {
    if (budget?.source !== "timestamps") return undefined;

    const generation = budget.generation;
    // vgpu interns names until disposal. Bound its cache without reusing a
    // name while an old readback can still arrive.
    const block = generation >>> 8;
    if (timer_block !== block) open_timer(block);
    if (!timer) {
      budget.timestamp_failed();
      return undefined;
    }

    handle.span_name ??= `fx${++next_span_id}`;
    return timer.span(`${handle.span_name}/${pass}/${generation}`);
  };

  const submit = (frame_time, encode) => {
    const fences = budget?.source === "fences";
    const start = fences ? host.performance.now() : 0;

    api.frame(gpu, encode);

    if (fences) meter.submitted(frame_time, start);
  };

  // Captures can reuse draws of the same shader once their handles retire.
  // Bound the idle draws across all shaders, not per pool.
  const MAX_IDLE_DRAWS = 32;
  const pools = new Map();
  let last_text_pool;
  let bank;
  let spare_count = 0;

  const full = () => spare_count >= MAX_IDLE_DRAWS;

  // An ink draw returns straight color. An image filter returns the
  // premultiplied color that it read.
  const make_draw = (pool, kind) =>
    api.draw(gpu, {
      label: `folly-vgpu.${kind}`,
      shader: pool.shader,
      vertices: 6,
      blend: pool.blend ?? "alpha",
      depth: false,
    });

  const take_draw = (pool, kind) => {
    if (!pool.idle.length) return make_draw(pool, kind);

    spare_count--;

    return pool.idle.pop();
  };

  const give_draw = (pool, drawable) => {
    if (disposed || full()) drawable.dispose?.();
    else {
      pool.idle.push(drawable);
      spare_count++;
    }
  };

  // Warm the last text program only. A Whisper page never needs a general draw.
  const warm = async () => {
    const pool = last_text_pool;

    if (!pool || !alive() || pool.idle.length || full()) return;

    let spare;

    try {
      await validated(gpu, () => { spare = make_draw(pool, "text"); });
      give_draw(pool, spare);
    } catch (error) {
      spare?.dispose?.();
      throw error;
    }
  };

  // Sets the density and the extent of the next render: `width` x `height`
  // CSS pixels. `scale` (0 to 1) renders with fewer pixels than the dpr asks.
  const set_extent = (width, height, dpr, scale, grow) => {
    if (disposed) return;

    current_dpr = Math.max(1, finite(dpr, 1));
    current_density =
      current_dpr * Math.min(1, Math.max(0.1, finite(scale, 1)));
    const w = Math.max(
      1, Math.round(finite(width, current_size[0]) * current_density),
    );
    const h = Math.max(
      1, Math.round(finite(height, current_size[1]) * current_density),
    );

    if (w !== area.width || h !== area.height)
      area = { x: 0, y: 0, width: w, height: h };

    const next_width = grow ? Math.max(w, current_size[0]) : w;
    const next_height = grow ? Math.max(h, current_size[1]) : h;

    // Resize in the submission's own validation scope, not in another
    // target's outstanding upload or the page-wide error stream.
    pending_size = next_width === current_size[0] && next_height === current_size[1]
      ? null : [next_width, next_height];
  };

  // A transition fills its surface. Atlas batches draw into its top left
  // and keep the backing when a smaller group is due.
  const resize = (width, height, dpr = 1, scale = 1) =>
    set_extent(width, height, dpr, scale, false);
  const fit = (width, height, dpr = 1, scale = 1) =>
    set_extent(width, height, dpr, scale, true);

  const create_texture = (label, width, height) =>
    gpu.device.createTexture({
      kind: "2d",
      label,
      size: [width, height],
      format: "rgba8unorm",
      usage: ["copy_dst", "texture_binding", "render_attachment"],
    });

  // The pool of one program, with its shader loaded.
  const open_pool = async (key) => {
    let pool = pools.get(key);

    if (!pool) {
      pool = { idle: [], loading: load_text_shader(key) };

      if (key === "image_blur" || key === "image_mix") pool.blend = "premultiplied";

      pools.set(key, pool);
    }

    if (!pool.shader) {
      let shader;

      try {
        shader = await pool.loading;
      } catch (error) {
        // A later waiter must not evict a replacement for the failed load.
        if (pools.get(key) === pool) pools.delete(key);

        throw error;
      }

      if (!alive()) throw new Error("Shader load became stale");

      pool.shader = shader;
    }

    return pool;
  };

  const linear_sampler = () =>
    glyph_sampler ??= api.sampler(gpu, {
      minFilter: "linear",
      magFilter: "linear",
      mipmapFilter: "nearest",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
      addressModeW: "clamp-to-edge",
    });

  // `time` pauses the draw at that many seconds, whatever the page clock says.
  const prepare = async (
    captured,
    effect_names = [],
    parameter_sets = [],
    kind = "text",
    water,
    time,
  ) => {
    if (!alive()) throw new Error("vgpu backend is not alive");
    if (!captured?.canvas)
      throw new Error("vgpu prepare requires a captured canvas");

    const [texture_width, texture_height] = physical_size(
      captured.canvas,
      captured,
    );

    const width = Math.max(1, finite(captured.width, texture_width));
    const height = Math.max(1, finite(captured.height, texture_height));
    const { soft_canvas } = captured;
    const key = program_key(kind, effect_names, water);
    const pool = await open_pool(key);
    let field;

    if (key === "water") {
      bank ??= water_bank(gpu);
      field = await bank.load(water.url);

      if (!alive()) throw new Error("Water upload became stale");
    }

    let texture, soft_texture, drawable, base;

    // Compilation needs the draw and target format, not the glyph upload.
    const compile_and_settle = async () => {
      await drawable.compile({ colors: [canvas_format] });
      await gpu.settled();
    };

    try {
      await validated(gpu, () => {
        texture = create_texture("folly-vgpu.capture", texture_width, texture_height);
        soft_texture = soft_canvas
          ? create_texture("folly-vgpu.soft-capture", soft_canvas.width, soft_canvas.height)
          : texture;

        const base_color = parameter_sets.find((values) => values?.base_color)
          ?.base_color ?? captured.base_color;

        base = [...color(base_color, [1, 1, 1]), 1];
        drawable = take_draw(pool, kind);
        drawable.set({
          glyph: texture,
          soft_glyph: soft_texture,
          glyph_sampler: linear_sampler(),
          surface: [
            width,
            height,
            Math.max(1, finite(captured.font_size, 16)),
            kind === "panel" ? 1 : 0,
          ],
          base,
          ...pack_effects(kind === "transition" ? [] : effect_names, parameter_sets),
          ...(kind === "transition" && { transition: ZERO, travel: ZERO }),
          ...(field && { water_bank: field, variation: water.variation, ripple: ZERO }),
        });
        copy_capture(gpu, texture, soft_texture, captured, texture_width, texture_height);
      }, webgpu ? compile_and_settle : undefined);

      if (!webgpu) await compile_and_settle();

      if (!alive()) throw new Error("vgpu prepare became stale");
    } catch (error) {
      texture?.dispose();

      if (soft_texture !== texture) soft_texture?.dispose();

      drawable?.dispose?.();
      throw error;
    }

    // Do not retain the source canvases after upload. The draw owns its
    // constant bindings; only geometry and time change on a text frame.
    const values = {
      frame: time === undefined ? frame : new Float32Array(4),
      rect: [0, 0, 0, 0],
      clip: [0, 0, 0, 0],
    };

    if (kind === "transition") {
      values.transition = new Float32Array(4);
      values.travel = new Float32Array(4);
    } else {
      values.base = base;
    }

    const handle = {
      drawable,
      width,
      height,
      values,
      dispose(reuse = true) {
        if (!handles.delete(this)) return;

        texture.dispose();

        if (soft_texture !== texture) soft_texture.dispose();

        if (reuse) give_draw(pool, drawable);
        else drawable.dispose?.();
      },
    };

    if (time !== undefined) {
      handle.time = time;
      handle.clock = { frame: values.frame };
    }
    if (field) {
      values.ripple = new Float32Array(4);
      handle.water = water;
      handle.wave_clock = { frame: values.frame, ripple: values.ripple };
    }

    handles.add(handle);

    if (kind === "text") last_text_pool = pool;

    return handle;
  };

  // Bytes of sequence images that the live handles may allocate.
  let sequence_bytes = 0;

  // `groups` holds { names, parameter_sets } for each group of an ordered
  // sequence, GPU names only. Throws a sequence refusal when the images
  // would exceed a limit: nothing is allocated before that decision.
  const prepare_sequence = async (captured, groups, time, progressive = true) => {
    if (!alive()) throw new Error("vgpu backend is not alive");
    if (!captured?.canvas)
      throw new Error("vgpu prepare requires a captured canvas");

    const [texture_width, texture_height] = physical_size(
      captured.canvas,
      captured,
    );
    const width = Math.max(1, finite(captured.width, texture_width));
    const height = Math.max(1, finite(captured.height, texture_height));
    const dpr = texture_width / width;
    const layout = sequence_layout(
      { width, height }, groups, dpr,
      finite(gpu.device.limits?.maxTextureDimension2D, Infinity),
    );

    if (sequence_bytes + layout.bytes > SEQUENCE_PAGE_BYTES) {
      throw sequence_refusal("limit",
        `The sequences of this page already hold ${sequence_bytes} of ${SEQUENCE_PAGE_BYTES} image bytes.`);
    }

    const steps = sequence_steps(groups, dpr);
    const filters = steps.some((step) => step.blur || step.masks);
    // Every program loads before any GPU object exists.
    const [blur_pool, mix_pool, ...ink_pools] = await Promise.all([
      filters ? open_pool("image_blur") : null,
      progressive && steps.length > 1 ? open_pool("image_mix") : null,
      ...steps.map((step, index) =>
        !index || step.names.length
          ? open_pool(program_key("text", step.names))
          : null),
    ]);

    if (!alive()) throw new Error("Shader load became stale");

    const { soft_canvas } = captured;
    const font_size = Math.max(1, finite(captured.font_size, 16));
    const base_color = groups[0].parameter_sets.find((values) => values?.base_color)
      ?.base_color ?? captured.base_color;
    const base = [...color(base_color, [1, 1, 1]), 1];
    const taken = [];
    let texture, soft_texture, draws, mix;

    const take = (pool, bindings) => {
      const drawable = take_draw(pool, "sequence");
      taken.push([pool, drawable]);
      drawable.set(bindings);

      return drawable;
    };

    const compile_and_settle = async () => {
      await Promise.all(taken.map(([, drawable]) =>
        drawable.compile({ colors: [canvas_format] })));
      await gpu.settled();
    };

    try {
      await validated(gpu, () => {
        texture = create_texture("folly-vgpu.capture", texture_width, texture_height);
        soft_texture = soft_canvas
          ? create_texture("folly-vgpu.soft-capture", soft_canvas.width, soft_canvas.height)
          : texture;
        const sampler = linear_sampler();
        // A filter reads an image of the sequence. The capture stands in
        // until the first draw allocates those images.
        const filter = () => take(blur_pool, {
          image: texture, image_sampler: sampler, source: UNIT, kernel: ZERO,
        });

        if (mix_pool) {
          mix = take(mix_pool, {
            glyph: texture, glyph_sampler: sampler, image: texture, letters: UNIT, amount: ZERO,
          });
        }

        draws = steps.map((step, index) => ({
          draw: ink_pools[index] ? take(ink_pools[index], {
            glyph: texture,
            soft_glyph: soft_texture,
            glyph_sampler: sampler,
            // The fourth value tells a later group that its glyph is an
            // image with premultiplied color.
            surface: index
              ? [layout.width, layout.height, font_size, 2]
              : [width, height, font_size, 0],
            base,
            ...pack_effects(step.names, step.parameter_sets),
          }) : null,
          blur: step.blur && {
            intensity: step.blur.intensity,
            draws: Array.from({ length: 2 * step.blur.rounds }, filter),
          },
          mask_draws: step.masks ? Array.from({ length: MASK_DRAWS }, filter) : null,
        }));
        copy_capture(gpu, texture, soft_texture, captured, texture_width, texture_height);
      }, webgpu ? compile_and_settle : undefined);

      if (!webgpu) await compile_and_settle();

      if (!alive()) throw new Error("vgpu prepare became stale");
    } catch (error) {
      texture?.dispose();

      if (soft_texture !== texture) soft_texture?.dispose();

      for (const [, drawable] of taken) drawable.dispose?.();

      throw error;
    }

    const values = {
      frame: time === undefined ? frame : new Float32Array(4),
      rect: [0, 0, 0, 0],
      clip: [0, 0, 0, 0],
    };
    if (steps.length === 1) values.base = base;
    const sequence = create_sequence(
      { api, gpu, format: canvas_format, span_of }, layout, { width, height, texture }, draws, mix,
    );
    const handle = {
      // The draw of the last pass. encode_text sets it from the sequence.
      drawable: undefined,
      width: layout.width,
      height: layout.height,
      values,
      sequence,
      // Releases the images, not the capture. The next draw allocates again.
      rest: sequence.rest,
      dispose(reuse = true) {
        if (!handles.delete(this)) return;

        sequence_bytes -= layout.bytes;
        texture.dispose();

        if (soft_texture !== texture) soft_texture.dispose();

        sequence.rest();

        for (const [pool, drawable] of taken) {
          if (reuse) give_draw(pool, drawable);
          else drawable.dispose?.();
        }
      },
    };

    if (time !== undefined) {
      handle.time = time;
      handle.clock = { frame: values.frame };
    }

    handles.add(handle);
    sequence_bytes += layout.bytes;

    return handle;
  };

  function draw_entry(pass, entry, now) {
    try {
      update_values(entry.handle, entry, clock, now);
      pass.draw(entry.handle.drawable);
    } catch (error) {
      // A transition is one indivisible draw, not an atlas of text items.
      if (!entry.item) throw error;

      entry.item.fail(error);
    }
  }

  function encode_text(entries, time_seconds, frame_time) {
    if (pending_size) {
      canvas_surface.resize(pending_size);
      current_size = pending_size;
      pending_size = null;
    }

    // The draws map their CSS rects onto the extent, not onto the surface.
    frame[0] = area.width / current_density;
    frame[1] = area.height / current_density;
    frame[2] = finite(time_seconds);
    frame[3] = current_dpr;

    if (direct) tiles = entries;

    submit(frame_time, (current_frame) => {
      // The images of a sequence come from this frame. Encode them before
      // the atlas pass that draws their last step.
      for (const entry of entries) {
        const handle = entry?.handle;

        if (!handle?.sequence || !handles.has(handle)) continue;

        try {
          const last = handle.sequence.encode(current_frame, handle, entry, frame, current_density);

          // A change of scale can change the last draw. Send it the tile again.
          if (last !== handle.drawable) {
            handle.drawable = last;
            handle.values.rect[2] = 0;
          }
        } catch (error) {
          if (!entry.item) throw error;

          entry.item.fail(error);
        }
      }

      const options = { target: canvas_surface, clear: ZERO, viewport: area };

      if (budget?.source !== "timestamps") {
        current_frame.pass(options, (pass) => {
          for (const entry of entries) {
            if (!handles.has(entry?.handle)) continue;

            draw_entry(pass, entry, frame_time);
          }
        });

        return;
      }

      let first = true;

      for (const entry of entries) {
        if (!handles.has(entry?.handle)) continue;

        current_frame.pass(
          {
            ...options,
            clear: first ? ZERO : false,
            timer: span_of(entry.handle),
          },
          (pass) => draw_entry(pass, entry, frame_time),
        );
        first = false;
      }

      // All draws may have been disposed since scheduling. Still clear.
      if (first) current_frame.pass(options, () => {});
    });

    // A host-supplied WebGL leg can still paint the canvas itself.
    return tiles === null;
  }

  const settle_frame = async (presented) => {
    await gpu.settled();

    return presented;
  };

  const render = async (entries = [], time_seconds = 0, frame_time) => {
    if (!alive()) return;

    const resizing = pending_size !== null;

    try {
      const presented = await validated(
        gpu, () => encode_text(entries, time_seconds, frame_time),
        webgpu ? settle_frame : undefined,
      );

      if (!webgpu) await gpu.settled();

      // Loss or disposal can arrive while the other promise is still pending.
      if (!alive()) throw new Error("vgpu render became stale");

      return presented;
    } catch (error) {
      // A rejected enlargement is not a usable high-water mark. Let the
      // next tile request its own extent instead of inheriting that size.
      if (resizing) current_size = [0, 0];

      throw error;
    } finally {
      tiles = undefined;
    }
  };

  const dispose = () => {
    if (disposed) return;

    disposed = true;

    for (const handle of handles) handle.dispose();

    bank?.dispose();

    for (const { idle } of pools.values()) {
      for (const drawable of idle) drawable.dispose?.();
    }

    pools.clear();
    unsubscribe_timer();
    meter?.dispose();
    timer?.dispose();
    canvas_surface.dispose();
    gpu.dispose();
  };

  return {
    canvas,
    backend: backend_kind,
    gpu,
    opened, span_of, submit,
    resize,
    fit,
    prepare,
    prepare_sequence,
    render,
    warm,
    dispose,
  };
}
