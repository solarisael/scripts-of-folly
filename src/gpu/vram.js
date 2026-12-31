// The GPU memory governor. Rust owns the watermarks, the victim order and the
// rule that a visible lease is never evicted. This module probes the device
// and frees memory through the `on_evict` callback of each lease.
import { engine } from "../engine/index.js";
import { report } from "./admission.js";

export { VRAM_PRESSURE, VRAM_TIER } from "../engine/abi.generated.js";

const SMALL_SCREEN = 1024;
const MOBILE_AGENT = /Android|iPhone|iPad|iPod|Mobile/i;

// Every governor of a document shares its engine, so any of them can receive
// the victims of another. One table per engine finds the right callback.
const tables = new WeakMap();

function table_of(owner) {
  const known = tables.get(owner);
  if (known) return known;

  const leases = new Map();
  tables.set(owner, leases);

  // The engine drops its leases here too. The device or the page is gone, so
  // there is no memory left to free and no callback runs.
  owner.on("transition", (name, persisted) => {
    if (name === "lost" || name === "stop" || (name === "hide" && !persisted)) leases.clear();
  });

  return leases;
}

function is_mobile(view, navigator) {
  const hint = navigator?.userAgentData?.mobile;

  if (hint !== undefined) return hint;

  if (MOBILE_AGENT.test(navigator?.userAgent ?? "")) return true;

  // An iPad asks for desktop pages with a Mac user agent.
  const { width, height } = view.screen ?? {};

  return Math.min(width, height) <= SMALL_SCREEN &&
    Boolean(view.matchMedia?.("(pointer: coarse)").matches);
}

// WebGL2 has no buffer limit. Half of the largest RGBA8 surface stands in for
// it: 8192 px gives 128 MiB (constrained), 16384 px gives 512 MiB (desktop)
// and 32768 px gives 2 GiB (discrete). A lost context gives 0, "unknown".
function probe(adapter, gl) {
  const limits = adapter?.limits;

  if (limits) return [limits.maxBufferSize, limits.maxStorageBufferBindingSize];
  if (!gl) return [0, 0];

  const side = Math.min(
    gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),
  );

  return [side * side * 2, 0];
}

export function create_vram_governor({
  document: doc = globalThis.document,
  adapter,
  gl,
  device_memory,
  mobile,
  now,
} = {}) {
  const owner = engine(doc);
  const { api } = owner;

  if (!api) return null;

  const view = doc?.defaultView ?? globalThis;
  const navigator = view.navigator ?? globalThis.navigator;
  const clock = now ?? (() => (view.performance ?? globalThis.performance).now());

  const leases = table_of(owner);
  const own = {};
  let disposed = false;

  const [buffer, storage] = probe(adapter, gl);

  api.vram_configure(
    buffer, storage, device_memory ?? navigator?.deviceMemory ?? 0,
    Boolean(mobile ?? is_mobile(view, navigator)),
  );

  function release(id) {
    leases.delete(id);

    return Boolean(api.vram_release(id));
  }

  function evict() {
    let count = 0;
    let id;

    while ((id = api.vram_next_evict() >>> 0)) {
      const lease = leases.get(id);

      // A callback can reserve and start a nested pass. The outer pass still
      // frees this lease, so do not call its callback twice.
      if (lease?.evicting) continue;

      if (lease) lease.evicting = true;

      try { lease?.on_evict?.(); }
      catch (error) { report(error); }

      release(id);
      count++;
    }

    return count;
  }

  function reserve(bytes, { zone = 0, priority = 0, visible = true, on_evict } = {}) {
    if (disposed) return null;

    const request = () => api.vram_reserve(bytes, zone, priority, Boolean(visible), clock()) >>> 0;
    let id = request();

    if (!id && api.vram_reclaim(bytes, clock())) {
      evict();
      id = request();
    }

    if (!id) return null;

    leases.set(id, { own, on_evict, evicting: false });

    return {
      id,
      resize: (size) => Boolean(api.vram_resize(id, size, clock())),
      release: () => release(id),
      set_visibility: (shown, occluded = false) =>
        Boolean(api.vram_set_visibility(id, Boolean(shown), Boolean(occluded), clock())),
    };
  }

  return {
    get tier() { return api.vram_tier(); },
    reserve,

    // Returns the number of leases evicted.
    tick(time = clock()) {
      if (disposed || !api.vram_tick(time)) return 0;

      return evict();
    },

    set_zone_occluded(zone, occluded) {
      api.vram_set_zone_occluded(zone, Boolean(occluded), clock());
    },

    set_pressure(level) { api.vram_set_pressure(level); },

    stats: () => ({
      used: api.vram_used(), peak: api.vram_peak(),
      floor: api.vram_floor(), ceiling: api.vram_ceiling(),
      tier: api.vram_tier(), pressure: api.vram_pressure(),
    }),

    // The caller frees its own memory. This only returns the bytes.
    dispose() {
      disposed = true;

      for (const [id, lease] of leases) if (lease.own === own) release(id);
    },
  };
}
