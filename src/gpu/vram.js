// The GPU memory governor. Rust owns the watermarks, the victim order and the
// rule that a visible lease is never evicted. This module probes the device
// and frees memory through the `on_evict` callback of each lease.
import { engine } from "../engine/index.js";
import { report } from "./admission.js";

export { VRAM_PRESSURE, VRAM_TIER } from "../engine/abi.generated.js";

const SMALL_SCREEN = 1024;
const MOBILE_AGENT = /Android|iPhone|iPad|iPod|Mobile/i;

// The engine counts whole bytes. A fraction rounds up.
const whole_bytes = Math.ceil;

// The place of a lease in an eviction pass. A pass owns its victims until it
// ends: a pass that starts inside a callback must not take them.
const IDLE = 0, QUEUED = 1, FREEING = 2;

// Every governor of a document shares its engine, so any of them can receive
// the victims of another. One table per engine finds the right callback.
const tables = new WeakMap();

function table_of(owner) {
  const known = tables.get(owner);
  if (known) return known;

  const table = { leases: new Map(), configured: false };
  tables.set(owner, table);

  // The engine drops its leases here too. The device or the page is gone, so
  // there is no memory left to free and no callback runs.
  owner.on("transition", (name, persisted) => {
    if (name === "lost" || name === "stop" || (name === "hide" && !persisted)) table.leases.clear();
  });

  return table;
}

function is_mobile(view, navigator) {
  // Android tablets can request a desktop layout without being desktop GPUs.
  if (navigator?.userAgentData?.mobile) return true;

  if (MOBILE_AGENT.test(navigator?.userAgent ?? "")) return true;

  // An iPad asks for desktop pages with a Mac user agent.
  const { width, height } = view.screen ?? {};

  return Math.min(width, height) <= SMALL_SCREEN &&
    Boolean(view.matchMedia?.("(pointer: coarse)")?.matches);
}

const known_limit = (value) => Number.isFinite(value) && value > 0 ? value : 0;

// WebGL2 has no buffer limit. Half of the largest RGBA8 surface stands in for
// it: 8192 px gives 128 MiB (constrained), 16384 px gives 512 MiB (desktop)
// and 32768 px gives 2 GiB (discrete). A lost context gives 0, "unknown".
function probe(adapter, gl) {
  const limits = adapter?.limits;

  if (limits) return [known_limit(limits.maxBufferSize), known_limit(limits.maxStorageBufferBindingSize)];
  if (!gl) return [0, 0];

  const side = Math.min(
    gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),
  );

  return [known_limit(side * side * 2), 0];
}

// Frees the leases of one engine for one governor. `clock` is its clock.
function create_evictor(api, leases, clock) {
  function release(id) {
    leases.delete(id);

    return Boolean(api.vram_release(id));
  }

  // The engine has one queue, and a callback can start a pass that replaces
  // it. Take every victim out before the first callback runs.
  function drain() {
    const victims = [];
    let id;

    while ((id = api.vram_next_evict() >>> 0)) victims.push([id, leases.get(id)]);

    return victims;
  }

  // Returns the number of leases that this pass freed.
  function evict(victims) {
    const taken = victims.filter(([, lease]) => !lease?.state);
    let count = 0;

    for (const [, lease] of taken) if (lease) lease.state = QUEUED;

    for (const [id, lease] of taken) {
      // An earlier callback can release a victim or show it again.
      if (lease && (leases.get(id) !== lease || lease.state !== QUEUED)) continue;

      if (lease) lease.state = FREEING;

      try { lease?.on_evict?.(); }
      catch (error) { report(error); }
      finally { if (release(id)) count++; }
    }

    return count;
  }

  // Makes room for `bytes`, or evicts nothing. The engine can choose victims
  // that this call cannot free: `growing`, and those of an outer pass. Ask
  // again for their bytes too, until the other victims are sufficient.
  // Returns true after a pass: a callback can also free leases itself.
  function reclaim(bytes, growing) {
    let held = 0;

    while (api.vram_reclaim(bytes + held, clock())) {
      const victims = drain();
      const blocked = victims.filter(([, lease]) => lease && (lease === growing || lease.state));
      const total = blocked.reduce((sum, [, lease]) => sum + lease.bytes, 0);

      if (total === held) {
        evict(victims.filter((victim) => !blocked.includes(victim)));

        return true;
      }

      held = total;
    }

    return false;
  }

  return { release, reclaim, pass: () => evict(drain()) };
}

// A lease in use again leaves the pass that queued it.
function keep(lease) {
  if (lease.state === QUEUED) lease.state = IDLE;
}

// The handle that a client gets for one lease.
function lease_handle(api, leases, clock, { release, reclaim }, id) {
  const lease = leases.get(id);

  function resize(size) {
    const bytes = whole_bytes(size);
    const request = () => Boolean(api.vram_resize(id, size, clock()));
    let done = request();

    if (!done && bytes > lease.bytes && leases.get(id) === lease && reclaim(bytes - lease.bytes, lease)) {
      done = request();
    }

    if (!done) return false;

    lease.bytes = bytes;
    keep(lease);

    return true;
  }

  function set_visibility(shown, occluded = false) {
    const known = Boolean(api.vram_set_visibility(id, Boolean(shown), Boolean(occluded), clock()));

    if (known && shown && !occluded) keep(lease);

    return known;
  }

  return { id, resize, release: () => release(id), set_visibility };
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

  const table = table_of(owner);
  const { leases } = table;

  const own = {};
  let disposed = false;

  const evictor = create_evictor(api, leases, clock);
  const [buffer, storage] = probe(adapter, gl);

  // A governor that knows no limit must not replace the measured watermarks
  // of the governor before it.
  if (buffer || storage || !table.configured) {
    api.vram_configure(
      buffer, storage, device_memory ?? navigator?.deviceMemory ?? 0,
      Boolean(mobile ?? is_mobile(view, navigator)),
    );

    table.configured = true;
  }

  function reserve(bytes, { zone = 0, priority = 0, visible = true, on_evict } = {}) {
    if (disposed) return null;

    const request = () => api.vram_reserve(bytes, zone, priority, Boolean(visible), clock()) >>> 0;
    let id = request();

    if (!id && evictor.reclaim(bytes)) {
      // A callback can dispose this governor. Nothing would free a new lease.
      if (disposed) return null;

      id = request();
    }

    if (!id) return null;

    leases.set(id, { own, on_evict, bytes: whole_bytes(bytes), state: IDLE });

    return lease_handle(api, leases, clock, evictor, id);
  }

  return {
    get tier() { return api.vram_tier(); },
    reserve,

    // Returns the number of leases evicted.
    tick(time = clock()) {
      if (disposed || !api.vram_tick(time)) return 0;

      return evictor.pass();
    },

    set_zone_occluded(zone, occluded) {
      if (disposed) return;

      api.vram_set_zone_occluded(zone, Boolean(occluded), clock());
    },

    set_pressure(level) {
      if (disposed) return;

      api.vram_set_pressure(level);
    },

    stats: () => ({
      used: api.vram_used(), peak: api.vram_peak(),
      floor: api.vram_floor(), ceiling: api.vram_ceiling(),
      tier: api.vram_tier(), pressure: api.vram_pressure(),
    }),

    // The caller frees its own memory. This only returns the bytes.
    dispose() {
      disposed = true;

      for (const [id, lease] of leases) if (lease.own === own) evictor.release(id);
    },
  };
}
