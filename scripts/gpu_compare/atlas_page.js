import "__REPO__/src/window/styles.css";
import "__REPO__/src/playbooks/plaque/styles.css";
import { open_gpu } from "__REPO__/src/gpu/open_gpu.js";
import { gpu_lifecycle } from "__REPO__/src/gpu/runtime.js";
import { create_atlas, SPATIAL_LOD } from "__REPO__/src/spatial/index.js";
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
const probe = observe(backend, open_gpu, sample);
const route = gpu_lifecycle(document);
const options = { backend, open_gpu: probe.open };
let atlas, host, painting, hit, native;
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

function inspect(event) {
  hit = atlas.hit(event.offsetX, event.offsetY);
  if (!hit || painting) return;

  atlas.highlight(0, hit);
  host = document.createElement("article");

  host.className = "sol__block_fx_plaque";
  host.textContent = `Blueprint · Node ${hit}`;
  document.querySelector("aside").append(host);

  painting = open_window(host, plaque, { ...options, zone: 70002 });
  const style = getComputedStyle(host);
  native = style.color === "rgb(29, 26, 22)" && style.backgroundColor === "rgb(201, 196, 186)";
}

function controls() {
  const listener = { signal: route.signalFor() };
  let moved, x, y;

  canvas.addEventListener("pointerdown", (event) => {
    moved = false;
    x = event.clientX;
    y = event.clientY;

    canvas.setPointerCapture(event.pointerId);
  }, listener);

  canvas.addEventListener("pointermove", (event) => {
    if (!canvas.hasPointerCapture(event.pointerId)) return;

    const dx = event.clientX - x, dy = event.clientY - y;
    if (!dx && !dy) return;

    moved = true;
    x += dx;
    y += dy;

    if (event.shiftKey) atlas.pan(dx, dy);
    else atlas.orbit(dx / 400, dy / 400);
  }, listener);

  canvas.addEventListener("click", (event) => { if (!moved) inspect(event); }, listener);
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    atlas.zoom(Math.exp(-event.deltaY / 1000));
  }, { ...listener, passive: false });

  document.querySelector("#depth").addEventListener("input", (event) => {
    if (event.target.valueAsNumber) atlas.slice(40, 80);
    else atlas.slice(0, 0);
  }, listener);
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
  await atlas.render();
}

function status() {
  return {
    ...probe.snapshot(), hit, native, state: painting?.state,
    disposed: atlas?.disposed, canvases: document.querySelectorAll("canvas").length,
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
  const before = probe.snapshot();
  for (let i = 0; i < 30; i++) await frame();

  return { before, after: probe.snapshot() };
}

async function picture() {
  await settle(() => !atlas.awake, "atlas");
  return {
    ...status(), backend: atlas.backend, stats: atlas.stats, planes: uploads, draws: probe.draws,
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

function begin() {
  dates.length = probe.cpu_ms.length = 0;
  return { ...probe.calls, stats: atlas.stats };
}

async function finish() {
  const result = await picture();
  return { ...result, dates, cpu: probe.cpu_ms };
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

window.demo = { start, status, picture, hits, begin, finish, idle, opened, swap, stop };
