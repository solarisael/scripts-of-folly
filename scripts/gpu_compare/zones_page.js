import "__REPO__/src/css/index.css";
import { open_gpu } from "__REPO__/src/gpu/open_gpu.js";
import { gpu_lifecycle, install_gpu_effects } from "__REPO__/src/gpu/runtime.js";
import { plaque } from "__REPO__/src/playbooks/plaque/index.js";
import { FRAG, VERT } from "__REPO__/src/scene/glsl.generated.js";
import scene from "__REPO__/src/scene/wgsl.generated.js";
import { create_atlas } from "__REPO__/src/spatial/index.js";
import { shader_module } from "__REPO__/src/webgl2/shader_module.js";
import { open_window } from "__REPO__/src/window/index.js";
import { atlas_doors, create_zone_preparer, create_zone_router, ZONE_RING } from "__REPO__/src/zones/index.js";
import { observe_zones, pixels, seal_pixels, signature } from "./zones_probe.js";

const backend = new URLSearchParams(location.search).get("backend");
const adjacent = "/after/adjacent/";
const urls = new Set([location.href]);
const changes = [], requests = [], aborts = [], errors = [], pops = [], seals = [];
const zone_of = (url) => new URL(url).pathname.split("/")[2];
const roots = new Map();
let current, popped, proximity, hold_zone, held;

// The measurement clock itself must not appear as pending application work.
const request = requestAnimationFrame.bind(window);
const frame = () => new Promise(request);
const probe = observe_zones(backend, open_gpu, (awake) => current.awake.push(awake));
const lifecycle = gpu_lifecycle(document);
const shader = shader_module(scene, { frag: FRAG, vert: VERT });

// Compile the real scene copy pass and carve a small, zone-specific seal. No
// surface exists until activation. The plaque pipeline also warms in advance.
const prepare = create_zone_preparer({
  open: probe.open, backend,
  resources({ root }) {
    const source = document.createElement("canvas");
    source.width = 96;
    source.height = 32;

    const ink = source.getContext("2d");

    ink.fillStyle = signature(root.dataset.zone).hex;
    ink.font = "bold 18px monospace";
    ink.fillText(`§ ${root.dataset.zone}`, 4, 22);

    return {
      draws: [{ shader, vertices: 3, depth: false }], textures: [source],
      effects: [{ shader: plaque.layers[0].shader }],
    };
  },
});

function seal(root, lease) {
  const { opened: { api, gpu }, draws: [draw], textures: [image], format } = lease;
  const [width, height] = image.size;
  const output = document.createElement("canvas");

  const surface = api.surface(gpu, output, {
    size: [width, height], autoResize: false, dpr: 1, format, alphaMode: "premultiplied",
  });

  let sampler;

  try {
    sampler = api.sampler(gpu, {});
    draw.set({
      plane: { frame: [width, height, 3, 0], rect: [0, 0, width, height], effect: [1, 0, 0, 0] },
      backdrop: image, image, image_sampler: sampler,
    });

    api.frame(gpu, (encoder) => encoder.pass(surface, draw));
    seal_pixels(output, root.dataset.zone);

    seals.push(root.dataset.zone);
    root.style.background = `url(${output.toDataURL()}) right top no-repeat`;
  } finally {
    sampler?.dispose?.();
    surface.dispose();
  }
}

function constellation(atlas, color) {
  atlas.node({ id: 1, x: 0, y: 0, radius: 17, color });
  atlas.node({ id: 2, x: -90, y: 22, z: 28, radius: 10, color: 0xffb252ff });
  atlas.node({ id: 3, x: 115, y: -24, z: -32, radius: 15, color: 0x61d7ffff });

  atlas.edge({ id: 1, src: 1, dst: 2, weight: 2 });
  atlas.edge({ id: 2, src: 1, dst: 3, weight: 2 });
}

async function paint(view, { root, id, signal, prepared, restored, router }) {
  if (signal.aborted) return;
  if (prepared && !restored) probe.activate(view.zone, prepared, () => seal(root, prepared));

  const options = { backend, open_gpu: probe.page, zone: id };
  view.text = install_gpu_effects({ ...options, root: root.querySelector("#ink"), instant: true });
  view.painting = open_window(root.querySelector("#plaque"), plaque, options);

  const canvas = root.querySelector("#atlas");
  const atlas = await create_atlas(canvas, { ...options, signal, dpr: 1 });
  if (signal.aborted) return atlas.dispose();

  view.atlas = atlas;
  constellation(atlas, view.signature.color);

  if (!await atlas.render()) return;
  signal.throwIfAborted();

  const doors = atlas_doors(router, atlas, (hit) => {
    if (hit !== 1) throw new Error(`Wrong spatial door ${hit}`);
    view.approached = true;
    return adjacent;
  });

  proximity ??= router.ring(adjacent);
  doors.proximity(canvas.clientWidth / 2, canvas.clientHeight / 2);
}

function mount(zone) {
  const { root, restored } = zone;
  const name = root.dataset.zone;
  const same = roots.get(name)?.deref() === root;

  if (same !== restored) throw new Error(`Wrong mounted root for ${name}`);
  const view = current = { zone: name, awake: [], restored, same, signature: signature(name) };

  if (!restored) {
    const ref = new WeakRef(root);
    roots.set(name, ref);
    window.roots.push(ref);

    root.querySelector("#ink").style.color = view.signature.hex;
    root.querySelector("#plaque").style.width = `${view.signature.width}px`;
  }

  // Restored presenters are live immediately. Reopening their producers is
  // separate work: a second traversal can supersede even an unfinished open.
  queueMicrotask(() => paint(view, zone).catch((error) => {
    if (zone.signal.aborted && error.name === "AbortError") return;
    view.error = error;
    console.error(error);
  }));

  return {
    dispose() {
      view.atlas?.dispose();
      view.painting?.dispose();
      view.text?.dispose();
    },
  };
}

function popstate() {
  popped = performance.now();
}

function changed({ root, restored }) {
  const now = performance.now();
  const zone = root.dataset.zone;
  changes.push(zone);

  if (popped === undefined) return;

  if (root !== document.querySelector("main")) throw new Error(`Detached recall: ${zone}`);
  const counts = restored ? pixels(root, true) : undefined;

  pops.push({ zone, ms: now - popped, same: current.same, restored, pixels: counts, checked_ms: performance.now() - popped });
  popped = undefined;
}

async function prepare_zone(zone) {
  const name = zone.root.dataset.zone;
  const lease = await prepare(zone);

  if (zone.signal.aborted) return lease;
  probe.track(name, lease);

  // Hold publication after compilation and upload, not the HTTP response.
  // Return the late lease so the router must retire it on supersession.
  if (hold_zone === name) {
    held = name;
    hold_zone = undefined;

    await new Promise(resolve => zone.signal.addEventListener("abort", resolve, { once: true }));
    held = undefined;
  }

  return lease;
}

window.addEventListener("popstate", popstate, { capture: true });
const router = create_zone_router({
  mount, on_change: changed,
  async fetch(url, init) {
    const zone = zone_of(url);
    urls.add(url);
    requests.push(zone);

    try {
      return await fetch(url, init);
    } catch (error) {
      if (init.signal.aborted) aborts.push(zone);

      throw error;
    }
  },
  prepare: prepare_zone,
  on_error(error, url) {
    const zone = zone_of(url);
    errors.push(zone);
    if (zone !== "fail" && zone !== "drop") console.error(error);
  },
});
performance.mark("zone-router");
changes.push(current.zone);

function snapshot() {
  const warm_zones = [], parked_zones = [];

  for (const url of urls) {
    const ring = router.ring(url);
    if (ring === ZONE_RING.WARM) warm_zones.push(zone_of(url));
    if (ring === ZONE_RING.PARKED) parked_zones.push(zone_of(url));
  }

  return {
    ...probe.snapshot(), zone: current.zone, changes, requests, aborts, errors, pops,
    seals, held, proximity, adjacent: router.ring(adjacent),
    warm: warm_zones.length, parked: parked_zones.length, warm_zones, parked_zones,
    renderer: document.querySelectorAll(".folly-gpu-canvas").length,
    canvases: document.querySelectorAll("main canvas").length,
    total_canvases: document.querySelectorAll("canvas").length,
  };
}

async function settle(test, label) {
  const until = performance.now() + 12000;
  let quiet = 0;

  while (quiet < 5) {
    await frame();
    if (current.error) throw current.error;

    if (performance.now() > until) throw new Error(`Did not settle: ${label} ${JSON.stringify({
      ...snapshot(), awake: current.awake, window: current.painting?.state,
    })}`);

    const state = probe.snapshot();
    quiet = !state.raf && !state.timers && !state.idle_tasks && test(state) ? quiet + 1 : 0;
  }
}

function neighbours_ready() {
  if (navigator.connection?.saveData) return true;
  const next = document.querySelector("#next");

  return router.ring(adjacent) === ZONE_RING.WARM &&
    (!next || [ZONE_RING.WARM, ZONE_RING.PARKED].includes(router.ring(next.href)));
}

function live() {
  const root = document.querySelector("main");

  return current.approached && !current.atlas.awake && current.painting.state === "live" &&
    current.awake.at(-1) === 1 && !root.querySelector("[data-zone-frozen]") &&
    root.querySelector('#ink[data-folly-gpu-text="ready"]');
}

async function ready() {
  await settle(() => live() && neighbours_ready(), current.zone);

  const root = document.querySelector("main");
  const { awake, restored } = current;
  const instant = restored || matchMedia("(prefers-reduced-motion: reduce)").matches;

  if (instant ? awake.some(value => value !== 1) :
      awake[0] !== 0 || !awake.some((value) => value > 0 && value < 1))
    throw new Error(`Incorrect plaque awakening (restored=${restored}): ${awake}`);

  return { ...snapshot(), awake, pixels: pixels(root, false) };
}

async function lose() {
  await probe.lose();
  await settle(state => state.devices === 2 && !state.stale_leases && !state.stale_resources &&
    state.leases === 1 && live(), "device recovery");

  return { ...snapshot(), pixels: pixels(document.querySelector("main"), false) };
}

async function idle() {
  const before = snapshot();
  for (let i = 0; i < 30; i++) await frame();
  return { before, after: snapshot() };
}

async function dispose() {
  window.removeEventListener("popstate", popstate, true);
  router.dispose();
  await settle((state) => !state.leases && !state.observers, "router disposal");

  lifecycle.stop();
  await settle((state) => state.released && !state.resources, "device disposal");

  return snapshot();
}

window.__zones = {
  snapshot, ready, idle, dispose, lose,
  navigate: path => router.navigate(path),
  hold(zone) { hold_zone = zone; },
};
