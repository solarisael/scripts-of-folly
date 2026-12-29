import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";

export const atlas_html = `<!doctype html>
<meta charset="utf-8"><title>Folly · Spatial atlas</title><link rel="icon" href="data:,">
<style>
  body { margin: 0; background: #080c12; color: #efefef; font: 16px Georgia, serif; }
  #atlas { display: block; width: 960px; height: 640px; touch-action: none; cursor: grab; }
  #atlas:active { cursor: grabbing; }
  label, aside { display: block; text-align: center; width: 960px; }
  input { vertical-align: middle; }
  aside { margin-top: 44px; }
</style>
<main>
  <canvas id="atlas" width="960" height="640" aria-label="Spatial atlas"></canvas>
  <label>Drag to orbit · Shift-drag to pan · Scroll to zoom · Inspect a node · All depths
    <input id="depth" aria-label="Depth slice" type="range" min="0" max="1" value="0"> Near
  </label>
  <aside></aside>
</main>
<script type="module" src="./main.js"></script>`;

const full = { x: 0, y: 0, width: 960, height: 640 };
const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
const round = (value) => Number(value.toFixed(4));

function photographer(page, backend, directory) {
  return async (name, clip = full) => {
    const file = Buffer.from(await page.screenshot({ clip }));
    if (directory) writeFileSync(join(directory, `${backend}-${name}.png`), file);

    const png = PNG.sync.read(file);
    if (clip === full) assert.deepEqual([png.width, png.height], [full.width, full.height]);

    return png.data;
  };
}

// Count visible core pixels, not just differences against an arbitrary
// background. No nodes occupy the isolated stroke at |y - 320| = 260.
function coverage(data) {
  let cool = 0, warm = 0, edge = 0;

  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    if (b > 175 && g > 125 && b - r > 80) cool++;
    if (r > 175 && g > 100 && r - b > 80) warm++;

    const x = (i / 4) % 960;
    const y = Math.floor(i / 4 / 960);

    if (Math.abs(x - 480) < 120 && Math.abs(Math.abs(y - 320) - 260) < 4 && b > 45) edge++;
  }

  return { cool, warm, edge };
}

// The isolated green and pink sights have equal world X and opposite Z.
// Count their cores in the photograph, independently of WASM's projection.
function parallax(data) {
  let far = 0, near = 0, green = 0, pink = 0;

  for (let y = 296; y < 344; y++) {
    for (let x = 440; x < 520; x++) {
      const i = (y * 960 + x) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];

      if (g > 185 && r < 160 && b < 130) { far += x; green++; }
      if (r > 185 && g < 120 && b > 170) { near += x; pink++; }
    }
  }

  assert(green > 12 && pink > 12, `Missing depth sights: ${green} green, ${pink} pink`);
  return round(far / green - near / pink);
}

function difference(a, b) {
  assert.equal(a.length, b.length);
  let changed = 0, sum = 0;

  for (let i = 0; i < a.length; i += 4) {
    const delta = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);

    if (delta > 60) changed++;
    sum += delta;
  }

  return { changed, mean: round(sum / (3 * a.length / 4)) };
}

function geometry(state, backend, nodes, edges) {
  const { stats, draws, planes } = state;
  assert.equal(state.backend, backend);
  assert.equal(state.leases, 1);

  assert.deepEqual([stats.nodes, stats.edges], [nodes, edges]);
  assert.deepEqual(draws.slice(-2), [edges, nodes]);
  assert.deepEqual(planes.slice(-2).sort((a, b) => a - b), [edges * 32, nodes * 48]);

  assert.equal(stats.bytes, planes.reduce((sum, bytes) => sum + bytes, 0));
  assert.equal(stats.uploads, planes.length);
  assert.equal(state.transfers, planes.length, "Expected one driver transfer per dirty plane");

  assert(state.resources.length > 0 && state.frames > 0 && state.submits > 0 && state.uploads > 0);
  assert(state.bytes >= stats.bytes, `Only ${state.bytes} bytes for ${stats.bytes} bytes of data`);
}

async function scrub(page, run, photo, backend, initial) {
  const base = coverage(initial);
  assert(base.warm > 10000 && base.cool > 10000 && base.edge > 150, JSON.stringify(base));

  await page.focus("#depth");
  await page.keyboard.press("End");
  geometry(await run("picture"), backend, 4999, 2499);

  const trimmed = await photo("slice");
  const cut = coverage(trimmed);
  assert(cut.warm > 10000 && cut.cool === 0 && cut.edge === 0, JSON.stringify(cut));

  const { changed } = difference(initial, trimmed);
  assert(changed > 20000, `Only ${changed} pixels changed with depth`);

  await page.keyboard.press("Home");
  geometry(await run("picture"), backend, 10000, 5000);
  return { ...base, slice_pixels: changed, trimmed };
}

async function orbit(page, run, photo, backend, initial) {
  await page.mouse.move(300, 260);
  const before = await run("begin");

  await page.mouse.down();
  await page.mouse.move(412, 276, { steps: 16 });
  await page.mouse.up();

  const after = await run("finish");
  geometry(after, backend, 10000, 5000);
  assert.equal(after.hit, undefined, "A drag opened a plaque");

  const moved = await photo("orbit");
  const { changed } = difference(initial, moved);
  assert(changed > 30000, `Only ${changed} pixels moved on orbit`);

  assert(Math.abs(parallax(initial)) < 1);
  const parallax_px = parallax(moved);
  assert(parallax_px > 25 && parallax_px < 40, `Wrong orbit parallax: ${parallax_px}px`);

  return { ...timings(before, after), orbit_pixels: changed, parallax_px, moved };
}

function timings(before, after) {
  const { dates, cpu, stats } = after;
  const packs = stats.packs - before.stats.packs;
  const frames = stats.frames - before.stats.frames;

  const gaps = dates.slice(1).map((time, i) => time - dates[i]);

  assert(packs >= 5 && frames >= 5 && cpu.length >= 5, `Only ${packs} packs, ${frames} frames, ${cpu.length} submissions`);
  assert.equal(frames, dates.length);
  assert(gaps.every((gap) => gap > 0));

  assert.equal(stats.bytes - before.stats.bytes, 640000 * packs);
  assert.equal(stats.uploads - before.stats.uploads, 2 * packs);
  assert(stats.pack_ms > before.stats.pack_ms);

  return {
    frames, packs, pack_ms: round((stats.pack_ms - before.stats.pack_ms) / packs),
    upload_KiB: (stats.bytes - before.stats.bytes) / packs / 1024,
    driver_KiB: (after.bytes - before.bytes) / packs / 1024,
    median_frame_gap_ms: round(median(gaps)), median_encode_submit_ms: round(median(cpu)),
  };
}

async function approach(page, run) {
  await page.keyboard.down("Shift");
  for (const offset of [48, 0]) {
    await page.mouse.down();
    await page.mouse.move(412 + offset, 276);
    await page.mouse.up();

    const state = await run("picture");
    assert.equal(offset ? state.shifted : state.center, 5051, "Pan disagrees with picking");
  }
  await page.keyboard.up("Shift");

  await page.mouse.wheel({ deltaY: -800 });
  const zoomed = await run("picture");
  assert(zoomed.close && zoomed.center === 5051, "Zoom did not reach the detail band");
}

async function inspect(page, run, photo, reduced) {
  await page.mouse.click(480, 320);
  const { hit, native, state, leases, samples, rect, stone, letters, early, late } = await run("opened");

  assert.equal(hit, 5051);
  assert.equal(state, "live");
  assert.equal(native, true);

  assert.equal(leases, 1);

  assert(reduced ? samples.length === 1 : samples.length >= 3, `Unexpected bloom samples: ${samples}`);
  assert.equal(samples[0], reduced ? 1 : 0);
  assert.equal(samples.at(-1), 1);

  assert(samples.every((value, i) => value >= (samples[i - 1] ?? 0) && value <= 1));

  if (!reduced) {
    assert(stone > 12000 && letters > 100, `Native plaque: ${stone} stone, ${letters} ink`);
    assert(early > 1000 && late > 1000, `No progressive bloom: ${early}, ${late}, UBO ${samples}`);
  }

  const image = await photo(reduced ? "reduced" : "plaque", rect);
  let relief = 0;

  for (let i = 0; i < image.length; i += 4) {
    const green = image[i + 1];
    if (green > 80 && Math.abs(green - 196) > 8) relief++;
  }

  assert(relief > 5000, `Only ${relief} textured pixels in the composited plaque`);
  return { image, bloom_frames: samples.length, early, late, relief };
}

async function idle(run) {
  const { before, after } = await run("idle");

  for (const key of ["frames", "submits", "uploads", "transfers", "bytes"])
    assert.equal(after[key] - before[key], 0, `${key} at rest`);

  assert.equal(after.raf, 0, "Frame loop survived rest");
  assert.equal(after.timers, 0, "Timer survived rest");
}

async function retire(run) {
  const left = await run("swap");

  assert.equal(left.disposed, true);
  assert.equal(left.state, "disposed");
  assert.equal(left.canvases, 0);

  assert.equal(left.leases, 0);
  assert.deepEqual(left.resources, []);
  assert.equal(left.timers, 0);

  await idle(run);

  const stopped = await run("stop");
  assert.equal(stopped.released, true);

  assert.equal(stopped.timers + stopped.raf, 0);
  assert.deepEqual(stopped.resources, []);
}

async function trial(page, backend, url, directory, reduced) {
  const run = (name) => page.evaluate((method) => window.demo[method](), name);
  const photo = photographer(page, backend, directory);

  await page.emulateMediaFeatures([
    { name: "prefers-reduced-motion", value: reduced ? "reduce" : "no-preference" },
    { name: "prefers-color-scheme", value: "light" },
  ]);
  await page.goto(`${url}?backend=${backend}`);
  await run("start");

  const ready = await run("picture");
  geometry(ready, backend, 10000, 5000);
  await idle(run);

  if (reduced) {
    await inspect(page, run, photo, true);
    await idle(run);
    await retire(run);

    return;
  }

  const hits = await run("hits");
  assert(hits.found > 0 && hits.found < hits.runs && hits.hit_ms < 0.5, JSON.stringify(hits));
  assert(hits.intersections > 0 && hits.intersections < hits.runs && hits.ray_ms < 0.5, JSON.stringify(hits));

  const initial = await photo("initial");
  const { trimmed, ...coverage } = await scrub(page, run, photo, backend, initial);

  const { moved, ...motion } = await orbit(page, run, photo, backend, initial);
  await idle(run);

  await approach(page, run);
  const { image: plaque, ...bloom } = await inspect(page, run, photo, false);

  await idle(run);
  await retire(run);

  console.log(`atlas ${backend} ${ready.adapter}:`, {
    nodes: ready.stats.nodes, edges: ready.stats.edges, hit_ms: round(hits.hit_ms), ray_ms: round(hits.ray_ms),
    ...motion, ...coverage, ...bloom, idle_frames: 0, idle_uploads: 0, leaked_resources: 0, leaked_timers: 0,
  });
  return { initial, trimmed, moved, plaque };
}

export async function check_atlas(browser, url, directory) {
  if (directory?.startsWith("--")) directory = undefined;
  if (directory) mkdirSync(directory, { recursive: true });

  const legs = {};

  for (const backend of ["webgpu", "webgl2"]) {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (entry) => {
      if (entry.type() === "error") errors.push(entry.text());
      if (entry.type() === "warn") console.warn(backend, entry.text());
    });

    try {
      await page.setViewport({ width: 960, height: 960, deviceScaleFactor: 1 });
      await page.bringToFront();

      const session = await page.createCDPSession();
      await session.send("Emulation.setFocusEmulationEnabled", { enabled: true });

      legs[backend] = await trial(page, backend, url, directory, false);
      await trial(page, backend, url, directory, true);
      assert.deepEqual(errors, []);
    } catch (error) {
      console.error(backend, errors, await page.evaluate(() => window.demo?.status()));
      throw error;
    } finally {
      await page.close();
    }
  }

  for (const [name, a] of Object.entries(legs.webgpu)) {
    const delta = difference(a, legs.webgl2[name]);
    console.log(`atlas parity ${name}:`, delta);
    assert(delta.changed < 12000 && delta.mean < 2, `Backends disagree on ${name}`);
  }
}
