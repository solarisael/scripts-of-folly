import { engine } from "../engine/index.js";

// Never let implicit WebAssembly i32 coercion alias a different record.
function uint(value, min = 0) {
  if (!Number.isInteger(value) || value < min || value > 0xffff_ffff)
    throw new RangeError(`Expected an unsigned integer from ${min} to 4294967295.`);
  return value;
}

const key = (value) => uint(value, 1);

function geometry(api, h, change) {
  return {
    territory({ id, x, y, z = 0, radius, flags = 0 }) {
      return change(api.spatial_territory(h, key(id), x, y, z, radius, uint(flags)));
    },
    node({ id, x, y, z = 0, radius = 2, color = 0xffffffff, kind = 0, weight = 1, flags = 0 }) {
      return change(api.spatial_node(h, key(id), x, y, z, radius, uint(color), uint(kind), weight, uint(flags)));
    },
    edge({ id, src, dst, weight = 1, kind = 0, flags = 0 }) {
      return change(api.spatial_edge(h, key(id), key(src), key(dst), weight, uint(kind), uint(flags)));
    },
    target(id, x, y, z = 0) { return change(api.spatial_target(h, key(id), x, y, z)); },
    highlight(hover = 0, selected = 0) { return change(api.spatial_highlight(h, uint(hover), uint(selected))); },
    remove_node(id) { return change(api.spatial_remove_node(h, key(id))); },
    remove_edge(id) { return change(api.spatial_remove_edge(h, key(id))); },
    remove_territory(id) { return change(api.spatial_remove_territory(h, key(id))); },
  };
}

function camera(api, h, change) {
  return {
    fly_to({ x = 0, y = 0, z = 0, zoom = 1, yaw = 0, pitch = 0, instant = false } = {}) {
      return change(api.spatial_fly_to(h, x, y, z, zoom, yaw, pitch, Boolean(instant)));
    },
    pan(dx, dy) { return change(api.spatial_pan(h, dx, dy)); },
    orbit(yaw, pitch) { return change(api.spatial_orbit(h, yaw, pitch)); },
    zoom(factor) { return change(api.spatial_zoom(h, factor)); },
    zoom_at(x, y, factor, instant = false) {
      return change(api.spatial_zoom_at(h, x, y, factor, Boolean(instant)));
    },
    snap() { return change(api.spatial_snap(h)); },
    halt() { return change(api.spatial_halt(h)); },
    constrain({ min, max }, softness = 0) {
      return change(api.spatial_constrain(h, min[0], min[1], min[2], max[0], max[1], max[2], softness));
    },
    slice(min = -Infinity, max = Infinity, feather = 0) {
      return change(api.spatial_slice(h, min, max, feather));
    },
    hit(x, y, padding = 0) { return api.spatial_hit(h, x, y, padding) >>> 0; },
    ray([x, y, z], [dx, dy, dz]) { return api.spatial_ray(h, x, y, z, dx, dy, dz) >>> 0; },
  };
}

function dimensions(width, height, dpr) {
  if (![width, height].every((v) => v >= 1 / 64 && v <= 1e9) ||
      !Number.isFinite(Math.fround(dpr)) || Math.fround(dpr) <= 0)
    throw new RangeError("Expected positive viewport dimensions and pixel ratio.");
}

export function create_spatial(options) {
  return open_world(options).world;
}

export function open_world({ doc, width = 1, height = 1, dpr = 1 } = {}, invalidate) {
  dimensions(width, height, dpr);
  const owner = engine(doc);
  if (owner.stopped) throw owner.failure ?? new Error("Graphics stopped.");

  const { api } = owner;
  const h = api.spatial_create() >>> 0;
  if (!h) throw new Error("Cannot allocate a spatial world.");

  let disposed = false;
  api.spatial_viewport(h, width, height, dpr);

  function change(changed) {
    if (changed) invalidate?.();
    return Boolean(changed);
  }

  function snapshot(ptr, length) {
    return ptr ? owner.slice(Float32Array, ptr >>> 0, length).slice() : null;
  }

  // Offsets and the memory buffer can both change on any allocating call.
  // The returned data belongs to the engine and is only borrowed synchronously.
  function pack() {
    const generation = api.spatial_pack(h) >>> 0;
    if (!generation) throw new Error("The spatial world is disposed.");

    const nodes = owner.slice(Float32Array, api.spatial_nodes_ptr(h) >>> 0, api.spatial_nodes_len(h) >>> 0);
    const edges = owner.slice(Float32Array, api.spatial_edges_ptr(h) >>> 0, api.spatial_edges_len(h) >>> 0);
    return { nodes, edges, generation, width, height, dpr };
  }

  // The World can move even without memory growth (another world was added
  // or removed). Recheck its inline camera offsets, not just the buffer.
  function borrow(previous, ptr, length) {
    return previous?.byteOffset === ptr && previous.buffer === owner.memory.buffer
      ? previous : new Float32Array(owner.memory.buffer, ptr, length);
  }

  function read_frame(frame) {
    const generation = api.spatial_generation(h) >>> 0;
    if (!generation || generation !== frame.generation || !frame.nodes.buffer.byteLength)
      Object.assign(frame, pack());

    frame.width = width;
    frame.height = height;
    frame.dpr = dpr;

    frame.view_proj = borrow(frame.view_proj, api.spatial_matrix_ptr(h) >>> 0, 16);
    frame.origin = borrow(frame.origin, api.spatial_origin_ptr(h) >>> 0, 3);
    frame.slice = borrow(frame.slice, api.spatial_slice_ptr(h) >>> 0, 3);

    frame.ids[0] = api.spatial_hovered(h) >>> 0;
    frame.ids[1] = api.spatial_selected(h) >>> 0;

    frame.slots[0] = api.spatial_hover_slot(h) >>> 0;
    frame.slots[1] = api.spatial_selected_slot(h) >>> 0;

    return frame;
  }

  const world = {
    ...geometry(api, h, change), ...camera(api, h, change), pack,
    get slice_range() { return snapshot(api.spatial_slice_ptr(h), 3); },
    get hovered() { return api.spatial_hovered(h) >>> 0; },
    get selected() { return api.spatial_selected(h) >>> 0; },
    get awake() { return Boolean(api.spatial_is_awake(h)); },
    get disposed() { return disposed || owner.stopped; },
    get lod() { return api.spatial_lod(h); },
    get view_proj() { return snapshot(api.spatial_matrix_ptr(h), 16); },
    get origin() { return snapshot(api.spatial_origin_ptr(h), 3); },
    anchor(territory, id) {
      return snapshot(api.spatial_anchor(h, key(territory), key(id)), 3);
    },
    viewport(next_width, next_height, ratio = dpr) {
      dimensions(next_width, next_height, ratio);
      if (!api.spatial_viewport(h, next_width, next_height, ratio)) return false;

      width = next_width;
      height = next_height;
      dpr = ratio;

      return change(true);
    },
    step(ms) { return Boolean(api.spatial_step(h, ms)); },
    dispose() {
      if (disposed) return;
      disposed = true;

      // A retained world accessor must not pin the dead renderer and canvas.
      invalidate = undefined;
      api.spatial_dispose(h);
    },
  };

  return { world, read_frame };
}

