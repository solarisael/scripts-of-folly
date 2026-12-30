import "__REPO__/src/window/styles.css";
import "__REPO__/src/playbooks/plaque/styles.css";
import { open_gpu } from "__REPO__/src/gpu/open_gpu.js";
import { gpu_lifecycle } from "__REPO__/src/gpu/runtime.js";
import { attach_atlas_controls, create_atlas, SPATIAL_LOD } from "__REPO__/src/spatial/index.js";
import { pending_work } from "__REPO__/scripts/gpu_compare/zones_dom.js";
import { open_window } from "__REPO__/src/window/index.js";
import { plaque } from "__REPO__/src/playbooks/plaque/index.js";
import { observe } from "./atlas_probe.js";

const backend = new URLSearchParams(location.search).get("backend");
const canvas = document.querySelector("#atlas");
const width = canvas.clientWidth, height = canvas.clientHeight;
const anchor = 5051;

// Don't count the observer's clock as activity on the page under test.
const request = requestAnimationFrame.bind(window);
const frame = () => new Promise(request);
const samples = [], uploads = [], dates = [];
const pending = pending_work();
const probe = observe(backend, open_gpu, sample);
const route = gpu_lifecycle(document);
const options = { backend, open_gpu: probe.open };
let atlas, host, painting, hit, hover, native;
let checked = 0;
let first, middle, last;

// Near and far move in opposite directions on orbit. Leave a channel at
// the equator for the origin and one isolated edge above the field. All
// other edges pair neighbours, so slicing away one colour has exact counts.
function populate() {
  for (let i = 0; i < 10000; i++) {
    const id = i + 1, row = Math.floor(i / 100);
    const side = row < 50 ? -1 : 1;
    const color = side > 0 ? 0xffb252ff : 0x61d7ffff;

    if (id === anchor) atlas.node({ id, x: 0, y: 0, radius: 8, color: 0xefffefff });
    else if (id <= 2) atlas.node({ id, x: id === 1 ? -150 : 150, y: -260, color });
    // Two sights on the vertical axis: orbit must separate them in X.
    else if (id === 3) atlas.node({ id, x: 0, y: -16, z: -60, radius: 4, color: 0x80ff60ff });
    else if (id === 5001) atlas.node({ id, x: 0, y: 16, z: 60, radius: 4, color: 0xff55eaff });
    else atlas.node({
      id, x: (i % 100 - 49.5) * 7, y: (row - 49.5) * 3.7 + side * 26,
      z: side * 60, radius: 1.6, color,
    });
  }

  for (let id = 1; id <= 5000; id++)
    atlas.edge({ id, src: 2 * id - 1, dst: 2 * id, weight: id === 1 ? 3 : 1.4 });
}

function sample(awake) {
  samples.push(awake);
  const inside = awake > 0.2 && awake < 0.8;

  if (awake !== 0 && awake !== 1 && !inside) return;
  if (awake === 0 ? first : awake === 1 ? last : middle) return;

  const surface = host.querySelector(".folly-window-canvas");
  const copy = document.createElement("canvas");

  copy.width = surface.width;
  copy.height = surface.height;

  const ctx = copy.getContext("2d");
  ctx.drawImage(surface, 0, 0);
  const pixels = ctx.getImageData(0, 0, copy.width, copy.height).data;

  if (inside) middle = pixels;
  else if (awake === 0) first = pixels;
  else last = pixels;
}

function bloom() {
  if (!(first && middle && last)) return { samples };
  if ([middle, last].some((image) => image.length !== first.length))
    throw new Error("Plaque changed resolution during the bloom");

  let stone = 0, letters = 0, early = 0, late = 0;

  for (let i = 0; i < first.length; i += 4) {
    if (first[i + 3] < 240) continue;

    const r = first[i], g = first[i + 1], b = first[i + 2];
    if (Math.abs(r - 201) + Math.abs(g - 196) + Math.abs(b - 186) < 10) stone++;
    if (Math.max(r, g, b) < 64) letters++;

    if (Math.abs(g - middle[i + 1]) > 2) early++;
    if (Math.abs(middle[i + 1] - last[i + 1]) > 2) late++;
  }

  return { samples, stone, letters, early, late };
}

function inspect(id) {
  hit = id;
  if (!hit || painting) return;
  host = document.createElement("article");

  host.className = "sol__block_fx_plaque";
  host.textContent = `Blueprint · Node ${hit}`;
  document.querySelector("aside").append(host);

  painting = open_window(host, plaque, { ...options, zone: 70002 });
  const style = getComputedStyle(host);
  native = style.color === "rgb(29, 26, 22)" && style.backgroundColor === "rgb(201, 196, 186)";
}

function controls() {
  const signal = route.signalFor();

  // Release speed depends on CDP delivery. Keep the final pose reproducible.
  attach_atlas_controls(canvas, atlas, {
    signal, inertia: false, hover_ms: 0, on_select: inspect, on_hover: (id) => { hover = id; },
  });

  document.querySelector("#depth").addEventListener("input", (event) => {
    if (event.target.valueAsNumber) atlas.slice(40, 80);
    else atlas.slice();
  }, { signal });
}

async function start() {
  if (!crossOriginIsolated) throw new Error("The atlas benchmark requires an isolated page clock");

  atlas = await create_atlas(canvas, {
    ...options, width, height, dpr: 1, zone: 70001,
    on_upload: (bytes) => uploads.push(bytes),
    on_frame: (now) => dates.push(now),
  });

  populate();
  controls();
}

function status() {
  return {
    ...probe.snapshot(), ...pending(), hit, hover, native, state: painting?.state, stats: atlas?.stats,
    disposed: atlas?.disposed, canvases: document.querySelectorAll("canvas").length,
    controls_restored: !canvas.hasAttribute("tabindex") && !canvas.style.touchAction,
    awake: samples.at(-1), samples: samples.length,
  };
}

async function settle(test, label) {
  const until = performance.now() + 12000;
  let quiet = 0;

  while (quiet < 5) {
    await frame();
    if (performance.now() > until) throw new Error(`Did not settle: ${label} ${JSON.stringify(status())}`);

    quiet = test() ? quiet + 1 : 0;
  }
}

async function idle() {
  const before = status();
  for (let i = 0; i < 30; i++) await frame();

  return { before, after: status() };
}

async function picture() {
  await settle(() => !atlas.awake && atlas.stats.frames === dates.length, "atlas");

  // Check every intermediate submission, not just the settled draw pair.
  const { draws } = probe;
  const { nodes, edges, frames } = atlas.stats;

  if (draws.length !== frames * 2) throw new Error(`${draws.length} atlas draws in ${frames} frames`);

  for (; checked < draws.length; checked++) {
    const expected = checked % 2 ? nodes : edges;
    if (draws[checked] !== expected)
      throw new Error(`Draw ${checked} had ${draws[checked]} instances, expected ${expected}`);
  }

  return {
    ...status(), backend: atlas.backend, planes: uploads,
    close: atlas.lod === SPATIAL_LOD.MICRO,
    center: atlas.hit(width / 2, height / 2),
    shifted: atlas.hit(width / 2 + 48, height / 2),
  };
}

function hits() {
  const runs = 4096;
  let found = 0;
  const start = performance.now();

  for (let i = 0; i < runs; i++)
    if (atlas.hit(160 + (i * 37 % 640), 140 + (i * 113 % 361))) found++;

  const hit_ms = (performance.now() - start) / runs;

  const eye = [0, 0, height];
  const direction = [0, 0, -height];

  let intersections = 0;
  const ray_start = performance.now();

  for (let i = 0; i < runs; i++) {
    direction[0] = 160 + (i * 37 % 640) - width / 2;
    direction[1] = height / 2 - 140 - (i * 113 % 361);
    if (atlas.ray(eye, direction)) intersections++;
  }

  return { found, runs, hit_ms, intersections, ray_ms: (performance.now() - ray_start) / runs };
}

// Retarget before damping comes to rest. Sample the compositor's own draws
// during the sweep, not the long settling tail, screenshots or CDP round trips.
async function sustain() {
  const start = dates.length, draws = probe.draws.length;
  const { frames, submits } = probe.calls;

  for (let i = 0; i < 10; i++) {
    atlas.orbit(0.028, 0.004);
    await new Promise(resolve => setTimeout(resolve, 200));
  }

  return {
    dates: dates.slice(start), submitted: probe.submitted.slice(frames), cpu: probe.cpu_ms.slice(frames),
    frames: probe.calls.frames - frames, submits: probe.calls.submits - submits, draws: probe.draws.length - draws,
  };
}

function restore() {
  atlas.viewport(width, height);
  atlas.fly_to({ instant: true });
  atlas.highlight();
}

function edit() {
  atlas.node({ id: 1, x: -150, y: -260, radius: 8, color: 0x61d7ffff });
  atlas.edge({ id: 1, src: 1, dst: 2, weight: 7 });
}

async function lose() {
  const uploads = atlas.stats.uploads;
  await probe.lose();

  await settle(() => {
    const state = probe.snapshot();

    return atlas.stats.uploads > uploads && !state.stale_resources && !state.stale_leases && state.leases === 1;
  }, "atlas recovery");
}

// Multiples of 64 are representable here. One decoy shares the low 16 bits;
// the other becomes indistinguishable if IDs pass through a numeric f32.
const high = 0xf0004e20;
function precision() {
  const base = 1e9 - 1024;

  atlas.fly_to({ x: base, y: base, z: base, instant: true });
  atlas.highlight();

  function node(id, x, y, z, radius = 2) {
    atlas.node({ id, x: base + x, y: base + y, z: base + z, radius, color: 0x80ff60ff });
  }

  node(high, 128, 128, 0, 12);
  node(high + 1, -128, 128, 0, 12);
  node(high & 0xffff, 0, 128, 0, 12);

  node(high + 2, -1024, 0, 0);
  node(high + 3, 1024, 0, 0);

  node(high + 4, 0, 0, 768);
  node(high + 5, 128, -128, 0);

  atlas.edge({ id: high, src: high + 2, dst: high + 3, weight: 6 });
  atlas.edge({ id: high + 1, src: high + 4, dst: high + 5, weight: 4 });
}

// Isolate three strokes to the right of the field. The horizontal one
// crosses the eye; the other two reach the right border in opposite orders.
function spans(zoom, depth) {
  const x = 4096;
  const center = high + 6;

  atlas.fly_to({ x, zoom, instant: true });
  atlas.highlight();

  atlas.node({ id: center, x, y: 0, radius: 0.00001 });
  atlas.node({ id: center + 1, x: x + 100, y: 0, z: depth });

  atlas.node({ id: center + 2, x: x + 1e6, y: 1e5 });
  atlas.node({ id: center + 3, x: x + 1e7, y: -1e6 });

  atlas.edge({ id: high + 2, src: center + 1, dst: center, weight: 10 });
  atlas.edge({ id: high + 3, src: center + 2, dst: center, weight: 2 });
  atlas.edge({ id: high + 4, src: center, dst: center + 3, weight: 2 });
}

function select() {
  const id = atlas.hit(608, 192);
  if (id !== high || atlas.hit(352, 192) !== high + 1) throw new Error("High-ID sights disagree with picking");
  atlas.highlight(0, id);
}

async function opened() {
  await settle(() => !atlas.awake && painting?.state === "live" && last && !probe.snapshot().raf, "plaque");
  const { x, y, width, height } = host.getBoundingClientRect();

  return { ...status(), ...bloom(), rect: { x, y, width, height } };
}

async function swap() {
  route.swap(() => {
    painting.dispose();
    document.querySelector("main").remove();
  });

  // The page deliberately holds a renderer for quick route re-entry. Wait
  // out that lease; stop() must not mask a failed route retirement.
  await settle(() => probe.snapshot().leases === 0, "page lease");
  return status();
}

async function stop() {
  route.stop();
  await settle(() => probe.snapshot().released, "device");
  return status();
}

window.demo = {
  start, status, picture, hits, sustain, restore, edit, lose, precision, select, idle, opened, swap, stop,
  fly: () => atlas.fly_to({ x: 48, y: 64, z: 32, yaw: 0.18, pitch: -0.2, zoom: 1.1 }),
  pan: () => atlas.pan(48, 0),
  resize: () => atlas.viewport(800, 540),
  span_10000: () => spans(10000, 1e5),
  span_1000: () => spans(1000, 1e6),
  span_100: () => spans(100, 1e7),
  span_1: () => spans(1, 1e8),
};
