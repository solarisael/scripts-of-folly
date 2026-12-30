import { engine } from "../engine/index.js";
import { gpu_lifecycle } from "../gpu/admission.js";
import { claim_output } from "../gpu/snapshot.js";
import { scene_for } from "../scene/index.js";
import { add_atlas_planes } from "./planes.js";
import { open_world } from "./world.js";
import { SPATIAL_LAYOUT } from "../engine/abi.generated.js";

export { create_spatial } from "./world.js";
export { attach_atlas_controls } from "./input.js";
export { SPATIAL_FLAG, SPATIAL_LOD, SPATIAL_LAYOUT } from "../engine/abi.generated.js";

function presentation({ world, read_frame }, doc, options, signal) {
  const clock = doc.defaultView?.performance ?? globalThis.performance;
  const stats = { uploads: 0, bytes: 0, packs: 0, pack_ms: 0, last_pack_ms: 0, nodes: 0, edges: 0 };

  const packet = { ids: [0, 0], slots: [0, 0] };
  let previous, timestamp, sampled;

  function wants_frame(now) {
    timestamp = now;
    sampled = false;

    if (!world.awake) {
      previous = undefined;
      return false;
    }

    // A wake already has a render queued. Advance one display period rather
    // than submitting the resting pose again or integrating the idle gap.
    const elapsed = previous === undefined ? engine(doc).api.frame_period() : Math.max(0, now - previous);
    const changed = world.step(elapsed);

    const awake = world.awake;
    previous = awake ? now : undefined;

    return changed || awake;
  }

  function notify(callback, value) {
    if (callback) queueMicrotask(() => {
      if (!signal.aborted) callback(value);
    });
  }

  function read() {
    if (sampled) return packet.nodes.buffer.byteLength ? packet : read_frame(packet);

    const generation = packet.generation;
    const start = clock.now();
    read_frame(packet);

    sampled = true;
    notify(options.on_frame, timestamp);

    stats.last_pack_ms = 0;
    if (generation === packet.generation) return packet;

    stats.packs++;
    stats.last_pack_ms = clock.now() - start;
    stats.pack_ms += stats.last_pack_ms;

    stats.nodes = packet.nodes.length / SPATIAL_LAYOUT.NODE_FLOATS;
    stats.edges = packet.edges.length / SPATIAL_LAYOUT.EDGE_FLOATS;
    return packet;
  }

  function upload(bytes) {
    stats.uploads++;
    stats.bytes += bytes;
    notify(options.on_upload, bytes);
  }

  return { wants_frame, read, upload, stats };
}

// Only explicit edits enqueue a render. Motion uses the compositor's shared
// browser tick. A write during an in-flight draw gets one trailing render.
function requests(signal, options) {
  let output, pending, dirty = false;

  async function drain() {
    try {
      while (dirty && !signal.aborted) {
        dirty = false;
        await output.render(options);
      }
      return !signal.aborted;
    } catch (error) {
      if (signal.aborted) return false;
      throw error;
    } finally {
      pending = undefined;
    }
  }

  function request() {
    if (signal.aborted) return Promise.resolve(false);

    // Startup recovery can request a frame before compose() returns.
    dirty = true;
    if (!output) return;

    if (!pending) {
      pending = Promise.resolve().then(drain);
      // An automatic wake may have no caller awaiting its result.
      pending.catch((error) => console.error("[Folly] Atlas render failed.", error));
    }

    return pending;
  }

  return {
    request,
    attach(value) {
      output = value;
      if (dirty && !signal.aborted) request();
    },
    get pending() { return Boolean(pending); },
  };
}

export async function create_atlas(canvas, options = {}) {
  const held = claim_output(canvas);

  try {
    return await open_atlas(canvas, options, held);
  } catch (error) {
    held?.release();
    throw error;
  }
}

function initial_size(canvas, options) {
  const view = canvas.ownerDocument.defaultView ?? globalThis;

  return {
    width: options.width ?? (canvas.clientWidth || canvas.width),
    height: options.height ?? (canvas.clientHeight || canvas.height),
    pixel_ratio: options.dpr ?? (view.devicePixelRatio || 1),
  };
}

async function open_atlas(canvas, options, held) {
  const doc = canvas.ownerDocument;
  const size = initial_size(canvas, options);

  const controller = new AbortController();
  const signal = gpu_lifecycle(doc).signalFor({
    signal: options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal,
  });

  signal.throwIfAborted();

  const queue = requests(signal, size);
  const source = open_world({ doc, width: size.width, height: size.height, dpr: size.pixel_ratio }, queue.request);

  const { world } = source;
  const frame = presentation(source, doc, options, signal);

  const scene = scene_for(doc);
  const layer = scene.layer(doc.createElement("div"));

  const dispose = () => controller.abort();
  let surface;

  signal.addEventListener("abort", () => {
    held?.release();
    surface?.disown(dispose);
    try { layer.dispose(); } finally { world.dispose(); }
  }, { once: true });

  try {
    const output = await scene.compose(canvas, {
      backend: options.backend, open_gpu: options.open_gpu, zone: options.zone, signal,
      max_pixels: options.max_pixels, share: options.share, levels: [0, 1, 2],
      wants_frame: frame.wants_frame,
      on_release: held ? (...args) => {
        held.release();
        options.on_release?.(...args);
      } : options.on_release,
      on_recover: queue.request,
    });
    signal.throwIfAborted();

    surface = scene.layer(canvas, { surface: true });
    surface.own(dispose);

    add_atlas_planes(output, layer, frame.read, frame.upload);
    queue.attach(output);

    return atlas_controls(world, output, size, frame, queue, dispose, signal);
  } catch (error) {
    // A route abort disposes the compositor while its open is pending.
    // Propagate that cancellation rather than the teardown's rejection.
    const aborted = signal.aborted;
    dispose();
    if (aborted) signal.throwIfAborted();

    throw error;
  }
}

function atlas_controls(world, output, size, frame, queue, dispose, signal) {
  return {
    node: world.node, edge: world.edge, territory: world.territory, anchor: world.anchor,
    remove_node: world.remove_node, remove_edge: world.remove_edge, remove_territory: world.remove_territory,
    target: world.target, highlight: world.highlight, slice: world.slice,
    orbit: world.orbit, pan: world.pan, zoom: world.zoom, fly_to: world.fly_to,
    zoom_at: world.zoom_at, snap: world.snap, halt: world.halt, constrain: world.constrain, signal,
    hit: world.hit, ray: world.ray, render: queue.request, dispose,
    get hovered() { return world.hovered; },
    get selected() { return world.selected; },
    get slice_range() { return world.slice_range; },
    get stats() { return { ...frame.stats, frames: output.stats.frames }; },
    get disposed() { return world.disposed; },
    get backend() { return output.backend; },
    get awake() { return queue.pending || world.awake; },
    get lod() { return world.lod; },
    get view_proj() { return world.view_proj; },
    get origin() { return world.origin; },
    viewport(width, height, dpr = size.pixel_ratio) {
      if (!world.viewport(width, height, dpr)) return false;

      size.width = width;
      size.height = height;
      size.pixel_ratio = dpr;

      return true;
    },
  };
}
