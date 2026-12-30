import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { check_spans, difference, geometry, precision, round, timings, unchanged } from "./atlas_metrics.js";

export const atlas_html = `<!doctype html>
<html data-site-fps="display">
<meta charset="utf-8"><title>Folly · Spatial atlas</title><link rel="icon" href="data:,">
<style>
  body { margin: 0; background: #080c12; color: #efefef; font: 16px Georgia, serif; }
  #atlas { display: block; width: 960px; height: 640px; cursor: grab; }
  #atlas:active { cursor: grabbing; }
  #atlas:focus { outline: 2px solid currentColor; outline-offset: 2px; }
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

function photographer(page, backend, directory, shots) {
  return async (name, clip = full) => {
    const file = Buffer.from(await page.screenshot({ clip }));
    if (directory) writeFileSync(join(directory, `${backend}-${name}.png`), file);

    const png = PNG.sync.read(file);
    if (clip === full) assert.deepEqual([png.width, png.height], [full.width, full.height]);

    shots[name] = png.data;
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

// A single cumulative baseline catches uploads and repacks even in the
// middle of a gesture or between two screenshots of identical poses.
function sequence({ run, photo, backend }, ready) {
  let baseline = ready, previous = ready;
  const pixels = {};

  async function pose(name, from, minimum = 0, steps = 1) {
    const state = await run("picture");
    const image = await photo(name);

    unchanged(baseline, state, name);
    assert(state.stats.frames - previous.stats.frames >= steps, `${name}: missing intermediate draws`);

    const { visible } = difference(from, image);
    assert(visible > minimum, `${name}: only ${visible} visible pixels changed`);

    pixels[name] = visible;
    previous = state;
    return state;
  }

  async function transfer(action, nodes, edges) {
    await run(action);
    const state = await run("picture");
    await photo(action);

    geometry(state, backend, nodes, edges);
    assert.equal(state.transfers - previous.transfers, 2, `${action}: expected both planes`);
    assert.equal(state.stats.packs - previous.stats.packs, action === "lose" ? 0 : 1);

    previous = baseline = state;
  }

  return { pose, transfer, pixels };
}

async function scrub({ page, shots, pose }) {
  const base = coverage(shots.initial);
  assert(base.warm > 10000 && base.cool > 10000 && base.edge > 150, JSON.stringify(base));

  await page.focus("#depth");
  await page.keyboard.press("End");
  await pose("slice", shots.initial, 20000);

  const cut = coverage(shots.slice);
  assert(cut.warm > 10000 && cut.cool === 0 && cut.edge === 0, JSON.stringify(cut));

  await page.keyboard.press("Home");
  await pose("unslice", shots.slice, 20000);

  assert(shots.initial.equals(shots.unslice), "Clearing the slice did not restore the field");
  return base;
}

async function orbit({ page, run, pose, shots }) {
  await page.mouse.move(356, 268);

  await page.mouse.down();
  await page.mouse.move(412, 276, { steps: 8 });
  await page.mouse.up();

  const after = await pose("orbit", shots.initial, 30000);
  assert.equal(after.hit, undefined, "A drag opened a plaque");
  assert(Math.abs(parallax(shots.initial)) < 1);

  const parallax_px = parallax(shots.orbit);
  assert(parallax_px > 25 && parallax_px < 40, `Wrong orbit parallax: ${parallax_px}px`);

  const sweep = await run("sustain");
  await pose("sweep", shots.orbit, 30000, sweep.frames);

  return { ...timings(sweep), parallax_px };
}

async function travel({ page, run, pose, shots }) {
  await run("fly");
  await pose("fly", shots.sweep, 30000, 5);

  await run("resize");
  await pose("viewport", shots.fly, 10000);

  await run("restore");
  await pose("home", shots.viewport, 30000);
  assert(shots.home.equals(shots.initial), "Viewport or camera reset failed");

  await run("pan");
  const moved = await pose("pan", shots.home, 30000, 5);
  assert.equal(moved.shifted, 5051, "Pan disagrees with picking");

  await page.keyboard.down("Shift");

  await page.mouse.down();
  await page.mouse.move(364, 276);
  await page.mouse.up();

  await page.keyboard.up("Shift");

  const back = await pose("drag", shots.pan, 30000);

  assert.equal(back.center, 5051, "Shift-drag did not reverse pan");
  assert.equal(back.hit, undefined, "Shift-drag opened a plaque");
  assert(shots.drag.equals(shots.home), "Shift-drag did not restore the field");

  await page.keyboard.press("=");
  await pose("zoom", shots.drag, 30000, 5);

  await run("restore");
  await pose("reset", shots.zoom, 30000);
  assert(shots.reset.equals(shots.home), "Zoom did not reset");
}

async function edits({ run, pose, transfer, shots, pixels }) {
  await transfer("edit", 10000, 5000);
  pixels.edit = difference(shots.reset, shots.edit).visible;
  assert(pixels.edit > 500, "Node and edge edit was not visible");

  await transfer("lose", 10000, 5000);
  assert(shots.lose.equals(shots.edit), "Device recovery did not restore the edited scene");

  await transfer("precision", 10007, 5002);

  await run("select");
  await pose("selected", shots.precision, 40);
  precision(shots.precision, shots.selected);

  for (const name of ["span_10000", "span_1000", "span_100", "span_1"]) {
    await transfer(name, 10011, 5005);
    check_spans(shots[name], name);
  }

  await run("restore");
  await pose("field", shots.span_1, 30000);
  assert(shots.field.equals(shots.edit), "Restoring the camera changed the edited scene");
}

async function approach({ page, pose, shots }) {
  await page.mouse.move(480, 320);
  const hovered = await pose("hover", shots.field, 20);
  assert.equal(hovered.hover, 5051, "Pointer hover missed the center");

  await page.mouse.wheel({ deltaY: -800 });
  await pose("wheel", shots.hover, 30000, 5);

  await page.mouse.wheel({ deltaY: -800 });
  const zoomed = await pose("detail", shots.wheel, 30000, 5);
  assert(zoomed.close && zoomed.center === 5051, "Zoom did not reach the detail band");

  await page.mouse.move(480, 700);
  const plain = await pose("close", shots.detail, 50);
  assert.equal(plain.hover, 0);

  // At exp(1) zoom the white center has a 21.75px radius, not 8px.
  for (const x of [461, 480, 499]) {
    const i = (320 * 960 + x) * 4;
    assert(shots.close[i] > 220 && shots.close[i + 1] > 235 && shots.close[i + 2] > 220, `No core at ${x}`);
  }

  return plain;
}

async function inspect({ page, run, photo }, reduced, before, plain) {
  await page.mouse.click(480, 320);
  const opened = await run("opened");
  const { hit, native, state, leases, samples, rect, stone, letters, early, late } = opened;

  const image = await photo(reduced ? "reduced" : "plaque", rect);
  const selected = await photo(reduced ? "reduced-selection" : "selection");

  unchanged(before, opened, "selection");
  assert(difference(plain, selected).visible > 20, "Missing selection highlight");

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

  let relief = 0;

  for (let i = 0; i < image.length; i += 4) {
    const green = image[i + 1];
    if (green > 80 && Math.abs(green - 196) > 8) relief++;
  }

  assert(relief > 5000, `Only ${relief} textured pixels in the composited plaque`);
  return { bloom_frames: samples.length, early, late, relief };
}

async function idle(run) {
  const { before, after } = await run("idle");

  for (const key of ["frames", "submits", "uploads", "transfers", "bytes"])
    assert.equal(after[key] - before[key], 0, `${key} at rest`);

  assert.deepEqual(after.stats, before.stats, "Atlas changed at rest");
  assert.equal(after.raf, 0, "Frame loop survived rest");
  assert.equal(after.timers, 0, "Timer survived rest");
}

async function retire(run) {
  const left = await run("swap");

  assert.equal(left.disposed, true);
  assert.equal(left.state, "disposed");
  assert.equal(left.canvases, 0);

  assert.equal(left.controls_restored, true, "Controls left focus or touch policy behind");

  assert.equal(left.leases, 0);
  assert.deepEqual(left.resources, []);
  assert.equal(left.timers, 0);

  await idle(run);

  const stopped = await run("stop");
  assert.equal(stopped.released, true);

  for (const key of ["timers", "raf", "observers", "listeners", "performance_observers", "idle_tasks"])
    assert.equal(stopped[key], 0, `Leaked ${key}: ${JSON.stringify(stopped.listener_types)}`);

  assert.deepEqual(stopped.resources, []);
}

async function trial(context, url, reduced) {
  const { page, backend, run, photo } = context;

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
    const initial = await photo("reduced-initial");
    await inspect(context, true, ready, initial);
    await idle(run);
    await retire(run);

    return;
  }

  const hits = await run("hits");
  assert(hits.found > 0 && hits.found < hits.runs && hits.hit_ms < 0.5, JSON.stringify(hits));
  assert(hits.intersections > 0 && hits.intersections < hits.runs && hits.ray_ms < 0.5, JSON.stringify(hits));

  await photo("initial");
  const sequence_context = { ...context, ...sequence(context, ready) };

  const base = await scrub(sequence_context);
  const motion = await orbit(sequence_context);
  await idle(run);

  await travel(sequence_context);
  const camera = await run("status");

  const deltas = {
    packs: camera.stats.packs - ready.stats.packs, uploads: camera.stats.uploads - ready.stats.uploads,
    driver_transfers: camera.transfers - ready.transfers, driver_bytes: camera.bytes - ready.bytes,
  };

  await edits(sequence_context);
  const plain = await approach(sequence_context);
  const bloom = await inspect(context, false, plain, context.shots.close);

  await idle(run);
  await retire(run);

  console.log(`atlas ${backend} ${ready.adapter}:`, {
    nodes: ready.stats.nodes, edges: ready.stats.edges, hit_ms: round(hits.hit_ms), ray_ms: round(hits.ray_ms),
    ...motion, ...base, ...bloom, camera: deltas, visible_pixels: sequence_context.pixels,
  });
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

      const shots = {};
      const run = (name) => page.evaluate((method) => window.demo[method](), name);
      const photo = photographer(page, backend, directory, shots);

      const context = { page, backend, run, shots, photo };

      await trial(context, url, false);
      await trial(context, url, true);

      legs[backend] = shots;
      assert.deepEqual(errors, []);
    } catch (error) {
      console.error(backend, errors, await page.evaluate(() => window.demo?.status()));
      throw error;
    } finally {
      await page.close();
    }
  }

  const mismatches = [];

  for (const [name, a] of Object.entries(legs.webgpu)) {
    const delta = difference(a, legs.webgl2[name]);

    console.log(`atlas parity ${name}:`, delta);
    if (delta.changed) mismatches.push(name);
  }

  assert.deepEqual(mismatches, [], "Expected exact RGBA parity on every atlas and plaque pose");
}
