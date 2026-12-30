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
      return change(api.spatial_fly_to(h, x, y, z, zoom, yaw, pitch, instant));
    },
    pan(dx, dy) { return change(api.spatial_pan(h, dx, dy)); },
    orbit(yaw, pitch) { return change(api.spatial_orbit(h, yaw, pitch)); },
    zoom(factor) { return change(api.spatial_zoom(h, factor)); },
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

export function create_spatial({ doc, width = 1, height = 1, dpr = 1 } = {}, invalidate) {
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

  return {
    ...geometry(api, h, change), ...camera(api, h, change), pack,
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
}

