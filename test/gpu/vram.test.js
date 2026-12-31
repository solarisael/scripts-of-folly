import { expect, spyOn, test } from "bun:test";
import { engine } from "../../src/engine/index.js";
import { VRAM_PRESSURE, VRAM_TIER, create_vram_governor } from "../../src/gpu/vram.js";

const MIB = 2 ** 20;
const GIB = 2 ** 30;

const DESKTOP_AGENT = "Mozilla/5.0 (X11; Linux x86_64) Chrome/150.0.0.0 Safari/537.36";

function page({ navigator = { userAgent: DESKTOP_AGENT }, screen, coarse = false } = {}) {
  return {
    defaultView: {
      navigator, screen, performance: { now: () => 0 },
      matchMedia: () => ({ matches: coarse }),
    },
  };
}

const adapter_of = (maxBufferSize, maxStorageBufferBindingSize = maxBufferSize) =>
  ({ limits: { maxBufferSize, maxStorageBufferBindingSize } });

function gl_of(texture, renderbuffer = texture) {
  const values = { 1: texture, 2: renderbuffer };
  return { MAX_TEXTURE_SIZE: 1, MAX_RENDERBUFFER_SIZE: 2, getParameter: (name) => values[name] };
}

// A desktop governor: 128 MiB soft floor, 512 MiB hard ceiling.
function desktop() {
  const clock = { time: 0 };
  const document = page();
  const governor = create_vram_governor({
    document, adapter: adapter_of(512 * MIB), device_memory: 8, now: () => clock.time,
  });

  return { clock, document, governor };
}

function silence_reports() {
  return globalThis.reportError
    ? spyOn(globalThis, "reportError").mockImplementation(() => {})
    : spyOn(console, "error").mockImplementation(() => {});
}

test.each([
  ["RX 9070 XT", {
    adapter: adapter_of(4 * GIB, 2 * GIB),
    document: page({ navigator: { userAgent: DESKTOP_AGENT, deviceMemory: 8 } }),
  }, VRAM_TIER.DISCRETE, 256, 1024],
  ["mid desktop", {
    adapter: adapter_of(512 * MIB),
    document: page({ navigator: { userAgent: DESKTOP_AGENT, deviceMemory: 8 } }),
  }, VRAM_TIER.DESKTOP, 128, 512],
  ["storage-limited desktop", {
    adapter: adapter_of(512 * MIB, 384 * MIB), device_memory: 8, document: page(),
  }, VRAM_TIER.DESKTOP, 128, 384],
  ["phone with a client hint", {
    adapter: adapter_of(4 * GIB),
    document: page({ navigator: { userAgentData: { mobile: true }, deviceMemory: 8 } }),
  }, VRAM_TIER.CONSTRAINED, 64, 256],
  ["phone with a user agent", {
    adapter: adapter_of(2 * GIB),
    document: page({ navigator: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)" } }),
  }, VRAM_TIER.CONSTRAINED, 64, 256],
  ["tablet with a desktop user agent", {
    adapter: adapter_of(2 * GIB),
    document: page({
      navigator: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
      screen: { width: 1366, height: 1024 }, coarse: true,
    }),
  }, VRAM_TIER.CONSTRAINED, 64, 256],
  ["touch monitor", {
    adapter: adapter_of(512 * MIB),
    document: page({ screen: { width: 2560, height: 1440 }, coarse: true }),
  }, VRAM_TIER.DESKTOP, 128, 512],
  ["explicit desktop", {
    adapter: adapter_of(2 * GIB), mobile: false,
    document: page({ navigator: { userAgentData: { mobile: true } } }),
  }, VRAM_TIER.DISCRETE, 256, 1024],
  ["WebGL2 at 8192", { gl: gl_of(8192), document: page() }, VRAM_TIER.CONSTRAINED, 64, 256],
  ["WebGL2 at 16384", { gl: gl_of(32768, 16384), document: page() }, VRAM_TIER.DESKTOP, 128, 512],
  ["WebGL2 at 32768", { gl: gl_of(32768), document: page() }, VRAM_TIER.DISCRETE, 256, 1024],
  ["lost WebGL2 context", { gl: gl_of(null), document: page() }, VRAM_TIER.DESKTOP, 128, 512],
])("%s selects its own watermarks", (_, options, tier, floor, ceiling) => {
  const governor = create_vram_governor(options);

  expect(governor.tier).toBe(tier);
  expect(governor.stats()).toEqual({
    used: 0, peak: 0, floor: floor * MIB, ceiling: ceiling * MIB,
    tier, pressure: VRAM_PRESSURE.NONE,
  });
});

test("a visible lease survives every pass until it hides", () => {
  const { clock, governor } = desktop();
  const evicted = [];
  const lease = governor.reserve(400 * MIB, { on_evict: () => evicted.push("lease") });

  governor.set_pressure(VRAM_PRESSURE.CRITICAL);
  expect(governor.tick(1)).toBe(0);
  expect(governor.reserve(200 * MIB)).toBeNull();
  expect(governor.stats().used).toBe(400 * MIB);
  expect(evicted).toEqual([]);

  clock.time = 2;
  expect(lease.set_visibility(false)).toBe(true);
  expect(governor.tick(3)).toBe(1);
  expect(evicted).toEqual(["lease"]);
  expect(governor.stats().used).toBe(0);
  expect(lease.resize(1)).toBe(false);
  expect(lease.release()).toBe(false);
});

test("a burst reclaims hidden leases before it is denied", () => {
  const { governor } = desktop();
  const evicted = [];
  const add = (name, bytes, options) => governor.reserve(bytes * MIB, {
    on_evict: () => evicted.push([name, governor.stats().used / MIB]), ...options,
  });

  add("shown", 200);
  add("important", 100, { visible: false, priority: 5 });
  add("cheap", 100, { visible: false });
  add("parked", 100, { zone: 3, priority: 9 });
  governor.set_zone_occluded(3, true);

  // Impossible without the visible lease: evict nothing at all.
  expect(add("huge", 313)).toBeNull();
  expect(evicted).toEqual([]);

  // The bytes return only after the callback has freed the memory.
  expect(add("burst", 150)).not.toBeNull();
  expect(evicted).toEqual([["cheap", 500], ["important", 400]]);
  expect(governor.stats().used).toBe(450 * MIB);
});

test("tick evicts in order, down to the soft floor, once per cooldown", () => {
  const { governor } = desktop();
  const evicted = [];
  const add = (name, priority) => governor.reserve(60 * MIB, {
    visible: false, priority, on_evict: () => evicted.push(name),
  });

  add("c", 2);
  add("a", 0);
  add("b", 1);
  add("d", 3);

  expect(governor.tick(10)).toBe(2);
  expect(evicted).toEqual(["a", "b"]);

  add("e", 0);
  expect(governor.tick(2509)).toBe(0);
  expect(governor.tick(2510)).toBe(1);
  expect(evicted).toEqual(["a", "b", "e"]);
});

test("a throwing callback neither strands its lease nor stops the rest", () => {
  const { governor } = desktop();
  const reports = silence_reports();
  const evicted = [];
  const failure = new Error("texture already destroyed");

  try {
    governor.reserve(200 * MIB, { visible: false, on_evict() { throw failure; } });
    governor.reserve(200 * MIB, { visible: false, on_evict: () => evicted.push("second") });

    expect(governor.tick(0)).toBe(2);
    expect(reports.mock.calls).toEqual([[failure]]);
    expect(evicted).toEqual(["second"]);
    expect(governor.stats().used).toBe(0);
  } finally {
    reports.mockRestore();
  }
});

test("a callback that reserves does not evict its own lease twice", () => {
  const { governor } = desktop();
  let calls = 0;

  governor.reserve(500 * MIB, {
    visible: false,
    on_evict() {
      calls++;
      expect(governor.reserve(100 * MIB)).toBeNull();
    },
  });

  expect(governor.reserve(300 * MIB)).not.toBeNull();
  expect(calls).toBe(1);
  expect(governor.stats().used).toBe(300 * MIB);
});

test("governors of one document share the budget but not disposal", () => {
  const { document, governor } = desktop();
  const other = create_vram_governor({ document, adapter: adapter_of(512 * MIB), now: () => 0 });
  const evicted = [];

  governor.reserve(300 * MIB, { visible: false, on_evict: () => evicted.push("first") });
  expect(other.reserve(300 * MIB)).not.toBeNull();
  expect(evicted).toEqual(["first"]);

  governor.reserve(100 * MIB);
  governor.dispose();
  expect(governor.stats().used).toBe(300 * MIB);
  expect(governor.reserve(1)).toBeNull();
  expect(other.reserve(1)).not.toBeNull();
});

test("device loss drops leases without callbacks and accepts new ones", () => {
  const { document, governor } = desktop();
  const evicted = [];
  const old = governor.reserve(300 * MIB, { visible: false, on_evict: () => evicted.push("old") });

  engine(document).lost(new Error("lost"));
  expect(governor.stats().used).toBe(0);

  const next = governor.reserve(300 * MIB, { visible: false, on_evict: () => evicted.push("next") });
  expect(next.id).toBeGreaterThan(old.id);
  expect(old.release()).toBe(false);
  expect(governor.tick(0)).toBe(1);
  expect(evicted).toEqual(["next"]);
});

test("no engine means no governor", () => {
  const { WebAssembly } = globalThis;

  try {
    globalThis.WebAssembly = undefined;
    expect(create_vram_governor({ document: page() })).toBeNull();
  } finally {
    globalThis.WebAssembly = WebAssembly;
  }
});
