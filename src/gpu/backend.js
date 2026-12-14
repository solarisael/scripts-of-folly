// The text-effect backend. It runs on whichever gpu it gets: vgpu on WebGPU,
// or the WebGL2 leg in ../webgl2/. Both legs run the same WGSL: vgpu runs it
// prepared from ./wgsl.generated.js, and the WebGL2 leg runs its naga GLSL
// from ./glsl.generated.js.
import { EFFECT_SLOTS, EFFECT_SLOT_COUNT } from "./effect_slots.js";
import { create_fence_meter } from "./fence_meter.js";
import { validated } from "./shared.js";
import text_shader from "./wgsl.generated.js";
import { FRAG, VERT } from "./glsl.generated.js";
import whisper_shader from "./whisper/wgsl.generated.js";
import { FRAG as whisper_frag, VERT as whisper_vert } from "./whisper/glsl.generated.js";
import drown_shader from "./drown/wgsl.generated.js";
import { FRAG as drown_frag, VERT as drown_vert } from "./drown/glsl.generated.js";
import water_shader from "./water/wgsl.generated.js";
import { FRAG as water_frag, VERT as water_vert } from "./water/glsl.generated.js";
import { water_bank } from "./water_bank.js";
import { shader_module } from "../webgl2/shader_module.js";

const SHADER = shader_module(text_shader, { frag: FRAG, vert: VERT });
const WHISPER = shader_module(whisper_shader, { frag: whisper_frag, vert: whisper_vert });

const DROWN = shader_module(drown_shader, { frag: drown_frag, vert: drown_vert });
const WATER = shader_module(water_shader, { frag: water_frag, vert: water_vert });

const ZERO = Object.freeze([0, 0, 0, 0]);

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
  const { rect, clip } = values;

  const { ripple } = values;
  const drop = handle.water?.drop;
  const update_wave = drop || ripple?.[3];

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
    !values.transition &&
    rect[0] === entry.rect.left && rect[1] === entry.rect.top &&
    rect[2] === entry.rect.width && rect[3] === entry.rect.height &&
    clip[0] === entry.clip.left && clip[1] === entry.clip.top &&
    clip[2] === entry.clip.right && clip[3] === entry.clip.bottom
  ) {
    drawable.set(update_wave ? handle.wave_clock : clock);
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
  if (!canvas || typeof canvas.getContext !== "function") {
    gpu.dispose();
    throw new Error("GPU backend requires a canvas");
  }
  if (!is_alive()) {
    gpu.dispose();
    return null;
  }

  const webgpu = backend_kind === "webgpu";
  const canvas_format = webgpu
    ? (navigator.gpu.getPreferredCanvasFormat?.() ?? "bgra8unorm")
    : "rgba8unorm";
  let disposed = false;
  let device_lost = false;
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

    // A validation error belongs to the submitting effect. Only device
    // loss invalidates every surface on the page.
    const lost = gpu.lost ?? gpu.gpu?.lost;
    lost?.then((reason) => {
      device_lost = true;
      if (!disposed) on_lost(reason);
    });
  } catch (error) {
    gpu.dispose();
    throw error;
  }

  // GPU timing: each effect draws in its own pass, and the pass reports its
  // time under the name of its handle. Without the feature all effects share
  // one pass, untimed.
  let timer = null;
  let unsubscribe_timer = () => {};
  let next_span_id = 0;
  if (
    budget &&
    webgpu &&
    typeof api.timer === "function" &&
    gpu.gpu?.features?.has?.("timestamp-query")
  ) {
    try {
      timer = api.timer(gpu);
      unsubscribe_timer = timer.onResults(budget.timestamp_batch);
    } catch (error) {
      console.warn("[Scripts of Folly] GPU timing unavailable", error);
      timer = null;
    }
  }
  const meter = budget && backend_kind === "webgl2" && gpu.gl?.fenceSync
    ? create_fence_meter(gpu.gl, budget) : null;
  budget?.backend_opened({ timestamps: Boolean(timer), fences: Boolean(meter) });
  const span_of = (handle, pass = 0) => {
    if (budget?.source !== "timestamps") return undefined;
    if (!handle.spans) {
      handle.span_name = `fx${++next_span_id}`;
      handle.spans = [];
    }
    return handle.spans[pass] ??= timer.span(`${handle.span_name}/${pass}`);
  };
  const submit = (frame_time, encode) => {
    const fences = budget?.source === "fences";
    const start = fences ? performance.now() : 0;
    api.frame(gpu, encode);
    if (fences) meter.submitted(frame_time, start);
  };

  // A draw costs main-thread work when it is made (vgpu 0.5 parsed this shader
  // then, about 20 ms; the prepared shader of vgpu 0.6 spares the parse). An
  // item needs its own draw only while it lives. So a disposed handle gives
  // its draw back, and the next capture takes it.
  const MAX_IDLE_DRAWS = 32;
  const general = { shader: SHADER, idle: [] };
  const whisper = { shader: WHISPER, idle: [] };
  let last_text_pool;
  const drown = { shader: DROWN, idle: [] };
  const baked = { shader: WATER, idle: [] };
  const pools = [general, whisper, drown, baked];
  let bank;
  let spare_count = 0;
  const full = () => spare_count >= MAX_IDLE_DRAWS;
  const make_draw = (pool, kind) =>
    api.draw(gpu, {
      label: `folly-vgpu.${kind}`,
      shader: pool.shader,
      vertices: 6,
      blend: "alpha",
      depth: false,
    });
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

  const prepare = async (
    captured,
    effect_names = [],
    parameter_sets = [],
    kind = "text",
    water,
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
    let pool = general;
    let field;
    if (kind === "text" && effect_names.length === 1) {
      if (effect_names[0] === "whisper") pool = whisper;
      if (effect_names[0] === "drown" && water) {
        pool = water.procedural ? drown : baked;
      }
    }

    if (pool === baked) {
      bank ??= water_bank(gpu);
      field = await bank.load(water.url);

      if (!alive()) throw new Error("Water upload became stale");
    }

    let texture, soft_texture, drawable;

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

        glyph_sampler ??= api.sampler(gpu, {
          minFilter: "linear",
          magFilter: "linear",
          mipmapFilter: "nearest",
          addressModeU: "clamp-to-edge",
          addressModeV: "clamp-to-edge",
          addressModeW: "clamp-to-edge",
        });
        const base_color = parameter_sets.find((values) => values?.base_color)
          ?.base_color ?? captured.base_color;
        if (pool.idle.length) {
          drawable = pool.idle.pop();
          spare_count--;
        } else drawable = make_draw(pool, kind);
        drawable.set({
          glyph: texture,
          soft_glyph: soft_texture,
          glyph_sampler,
          surface: [
            width,
            height,
            Math.max(1, finite(captured.font_size, 16)),
            kind === "panel" ? 1 : 0,
          ],
          base: [...color(base_color, [1, 1, 1]), 1],
          ...pack_effects(kind === "transition" ? [] : effect_names, parameter_sets),
          ...(pool === general && { transition: ZERO, travel: ZERO }),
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
      frame,
      rect: [0, 0, 0, 0],
      clip: [0, 0, 0, 0],
    };

    if (kind === "transition") {
      values.transition = new Float32Array(4);
      values.travel = new Float32Array(4);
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
    if (field) {
      values.ripple = new Float32Array(4);
      handle.water = water;
      handle.wave_clock = { frame, ripple: values.ripple };
    }

    handles.add(handle);
    if (kind === "text") last_text_pool = pool;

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
    handles.clear();
    bank?.dispose();
    for (const { idle } of pools) {
      for (const drawable of idle) drawable.dispose?.();
      idle.length = 0;
    }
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
    render,
    warm,
    dispose,
  };
}
