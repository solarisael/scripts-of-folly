import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { measure } from "./burn_pixels.js";

export const burn_html = `<!doctype html><link rel="icon" href="data:,"><canvas></canvas>
<script type="module" src="./main.js"></script>`;

const geometry = { origin_x: 203, origin_y: 141, view_width: 640, view_height: 400 };
const count = 320 * 200;
const dark = [23, 20, 21], light = [247, 239, 222];
const pigments = { dark: [0.84, 0.77, 0.63, 1], light: [0.12, 0.105, 0.085, 1] };

function check_metric() {
  const rim = (rgb, paper) => measure(Buffer.alloc(count * 4, Buffer.from([...rgb, 255])), paper).rim;

  for (const paper of [light, dark]) assert.equal(rim(paper, paper), 0, `pure paper ${paper}`);
  assert.equal(rim([255, 255, 214], light), 0, "brighter warm light paper");
  assert.equal(rim([200, 192, 175], light), 0, "dimmed paper without a warmer hue");

  assert.equal(rim([128, 128, 128], dark), 0, "neutral glow on dark paper");
  assert.equal(rim([36, 20, 0], dark), 0, "warm tint without a visible glow");
}

function check_polarity(data, paper, name, mode, { width, height }) {
  const { origin_x, origin_y, view_width, view_height } = geometry;
  const x = Math.floor(origin_x * width / view_width), y = Math.floor(origin_y * height / view_height);
  const far_x = x < width / 2 ? width - 1 : 0, far_y = y < height / 2 ? height - 1 : 0;

  const probe = (x, y, solid) => {
    const i = 4 * (y * width + x);
    const expected = solid ? [...paper, 255] : [0, 0, 0, 0];

    assert.deepEqual([...data.subarray(i, i + 4)], expected, `${name}: polarity at (${x},${y})`);
  };

  probe(x, y, !mode);
  probe(far_x, far_y, mode);
}

function check_frame(stats, name, mode, progress) {
  if (progress === "clear" || progress === mode) assert.equal(stats.clear, count, name);
  else if (progress === 1 - mode) assert.equal(stats.solid, count, name);
  else {
    assert(stats.rim >= 200, `${name}: only ${stats.rim} rim pixels`);
    assert(stats.solid && stats.clear, `${name}: missing paper or hole`);
  }
}

// The band on the row of the origin, to its right: its width, and the
// distances from the origin to its two edges, in CSS pixels.
function band_row(data, { origin_x, origin_y, view_width }) {
  const width = view_width / 2, row = Math.floor(origin_y / 2) * width;
  const start = Math.floor(origin_x / 2);
  let samples = 0, near = null, far = null;

  for (let x = start; x < width; x++) {
    if (data[4 * (row + x) + 3] === 0) continue;

    samples++;
    near ??= (x - start) * 2;
    far = (x - start) * 2;
  }

  return { band: samples * 2, near, far };
}

// A direct burn is a band with nothing on either side: never paper.
function check_band(stats, name, progress, total) {
  if (progress === 0 || progress === 1) return assert.equal(stats.clear, total, name);

  assert.equal(stats.solid, 0, `${name}: paper in a direct burn`);
  assert(stats.rim >= 200, `${name}: only ${stats.rim} rim pixels`);
  assert(stats.clear > total / 2, `${name}: the band covers ${total - stats.clear} of ${total} pixels`);
}

function check_sequence(cases, label, mode) {
  const [a, b, c] = [0.35, 0.5, 0.7].map(p => cases[`${label}-${p}`].opaque);

  assert(mode ? a > b && b > c : a < b && b < c, `${label}: opaque counts ${a}, ${b}, ${c}`);
}

// Both edges must move. A band that only grows wider is not a moving front.
function check_expansion(cases, label) {
  const rows = [0.35, 0.5, 0.7].map(p => cases[`${label}-${p}`]);

  for (const edge of ["near", "far"]) {
    const [a, b, c] = rows.map(row => row[edge]);

    assert(a !== null && a < b && b < c, `${label}: the ${edge} edge of the band is at ${a}, ${b}, ${c} px`);
  }
}

async function sample(page, backend, directory, reference, name, frame, paper) {
  const result = await page.evaluate((input) => window.sample(input), frame);
  const data = Buffer.from(result.pixels, "base64");
  const total = frame.view_width * frame.view_height / 4;

  assert.deepEqual([result.width, result.height], [frame.view_width / 2, frame.view_height / 2]);
  assert.equal(data.length, total * 4);

  const stats = measure(data, paper, reference.get(name), frame.ember === "ink" ? frame.ink : null);
  console.log(backend, name, JSON.stringify(stats));

  if (frame.mode === 2) {
    check_band(stats, name, frame.progress, total);
    Object.assign(stats, band_row(data, frame));
  } else check_frame(stats, name, frame.mode, frame.progress);

  if (frame.progress === 0.5 && frame.mode !== 2) check_polarity(data, paper, name, frame.mode, result);

  if (backend === "webgpu") reference.set(name, data);
  else assert.equal(stats.delta, 0, `${name}: parity`);

  if (result.png) writeFileSync(join(directory, `${backend}-${name}.png`), Buffer.from(result.png.split(",")[1], "base64"));
  return stats;
}

async function sample_cases(page, backend, directory, reference) {
  const cases = {};
  const rgba = (rgb, alpha) => [...rgb.map((v) => v / 255), alpha];

  for (const [scheme, paper] of Object.entries({ dark, light })) {
    // Even a translucent input must cover every pixel at the swap.
    const palette = { paper: rgba(paper, 0.5), ink: rgba(paper === dark ? light : dark, 1) };

    for (const mode of [0, 1]) {
      const label = `${scheme}-${mode ? "reveal" : "cover"}`;

      for (const progress of [0, 0.35, 0.5, 0.7, 1, ...(!mode ? ["clear"] : [])]) {
        const name = `${label}-${progress}`;
        const frame = { mode, progress, ...palette, ...geometry };

        cases[name] = await sample(page, backend, directory, reference, name, frame, paper);
      }

      check_sequence(cases, label, mode);
    }

    for (const progress of [0, 0.35, 0.5, 0.7, 1]) {
      const name = `${scheme}-through-${progress}`;

      cases[name] = await sample(page, backend, directory, reference, name, { mode: 2, progress, ...palette, ...geometry }, paper);
    }
    check_expansion(cases, `${scheme}-through`);

    // Ink replaces gold. Count opaque samples near the requested pigment,
    // not merely warm pixels (which would also accept the default ember).
    const ink = pigments[scheme];
    const inkName = `${scheme}-ink-through`;
    const inkFrame = { mode: 2, progress: 0.5, ...palette, ...geometry, ink, ember: "ink" };
    cases[inkName] = await sample(page, backend, directory, reference, inkName, inkFrame, paper);

    // The edge grows with the screen. The old fixed rim was 14 px: on an
    // ultrawide desktop the band is now several times that.
    const wide = { mode: 2, progress: 0.5, ...palette, origin_x: 1100, origin_y: 600, view_width: 3416, view_height: 1304 };
    const name = `${scheme}-through-ultrawide`;

    cases[name] = await sample(page, backend, directory, reference, name, wide, paper);

    const [small, large] = [cases[`${scheme}-through-0.5`].band, cases[name].band];
    console.log(backend, scheme, "band width", JSON.stringify({ small, large }));
    assert(small >= 28 && large >= 56 && large > small, `${name}: band ${small} px, then ${large} px`);
  }

  return cases;
}

// Counts the glowing pixels of a screenshot and reads two points of it.
function read_shot(file, points, ink) {
  const { data, width } = PNG.sync.read(readFileSync(file));
  const rgb = ink?.slice(0, 3).map(v => Math.round(v * 255));
  let ember = 0, pigment = 0;

  for (let i = 0; i < data.length; i += 4) {
    if (data[i] > 200 && data[i] - data[i + 2] > 70 && data[i + 1] > 110) ember++;
    // Outside the fixture's text column, only the moving front can supply ink.
    if (rgb && (i / 4) % width >= 640 && rgb.every((v, j) => Math.abs(data[i + j] - v) <= 5)) pigment++;
  }

  return { ember, pigment, points: points.map(([x, y]) => [...data.subarray(4 * (y * width + x), 4 * (y * width + x) + 3)]) };
}

function subset(actual, expected, message) {
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key => [key, actual?.[key]])), expected, message);
}

const rgb = ([r, g, b]) => `rgb(${r}, ${g}, ${b})`;
const hex = color => [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));

// What the page reports for a zone in each of its three states.
const leaving = { state: "leaving", z: "2", position: "fixed", visibility: "visible", inert: true, hidden: null, clip: "polygon(evenodd," };
const active = { state: "active", z: "1", position: "relative", visibility: "visible", contain: "none", inert: false, hidden: null, clip: "", rendered: true };
const occluded = { state: "occluded", z: "0", visibility: "hidden", contain: "strict", inert: true, hidden: "true", clip: "", rendered: false };

const zone = (state, title) => state.zones.find(z => z.title === title);

// A room at rest has no ember pixels, so the count of a later shot of it is
// only the burn.
async function check_rest(page, file, ink) {
  await page.screenshot({ path: file });
  const { ember, pigment } = read_shot(file, [], ink);

  assert.equal(ember, 0, `${file}: glowing pixels before the burn`);
  assert.equal(pigment, 0, `${file}: pigment before the burn`);
}

// Two rooms in shadow zones on the real compositor: the old room burns
// away over the live new room, forward and on Back, with no paper between.
async function check_through(page, backend, directory, scheme, viewport, ink) {
  const papers = scheme === "dark" ? ["#151213", "#101a20"] : ["#f7efde", "#e3ecea"];
  const colors = ["rgb(104, 152, 214)", "rgb(96, 190, 178)"];

  const { width, height } = viewport;

  // A click burns from where it landed. Back burns from the default origin.
  const origins = { forward: [0.75, 0.5], back: [0.5, 0.35] };
  const shot = join(directory, `${backend}-through-${scheme}-${width}x${height}${ink ? "-ink" : ""}`);

  await page.setViewport({ ...viewport, deviceScaleFactor: 1 });

  const opened = await page.evaluate((name, pigment) => window.through_open(name, pigment), scheme, ink);

  assert.deepEqual(opened.zones.map(z => [z.state, z.color, z.paper, z.mark, z.inert]), [["active", colors[0], rgb(hex(papers[0])), "mounted 1", false]]);
  assert.deepEqual([opened.light_titles, opened.mains], [0, 0], "the first page is still in the light DOM");
  assert.equal(opened.backend, backend, "the zone burn uses a different backend");

  async function mid(label, state, old, fresh, papers) {
    assert.deepEqual([state.phase, state.mode], [4, 2], `${label}: not a direct burn`);
    assert(state.frames >= 20, `${label}: the burn reached ${state.progress} in ${state.frames} frames`);

    subset(zone(state, old), leaving, `${label}: old room`);
    subset(zone(state, fresh), active, `${label}: new room`);

    // The same #title and .copy rules, two rooms, two results.
    assert.deepEqual([zone(state, "The Gilded Seam").color, zone(state, "The Quiet Kiln").color], colors, `${label}: styles leaked`);
    assert.deepEqual([state.canvas, state.menu, state.light_titles, state.painter],
      [["70"], "polygon(evenodd,", 0, "host"], `${label}: burn layer`);

    // The first point is where the burn started. The second burns last.
    const [x, y] = origins[label];
    const points = [[Math.round(width * x), Math.round(height * y)], [262, height - 12]];

    await page.screenshot({ path: `${shot}-${label}.png` });
    const picture = read_shot(`${shot}-${label}.png`, points, ink);

    console.log(backend, scheme, label, JSON.stringify({ progress: state.progress, frames: state.frames, ...picture }));

    // The new room shows through the hole. The old room stands beyond the front.
    assert.deepEqual(picture.points, papers.map(hex), `${label}: wrong room at the probes`);

    if (ink) {
      assert.equal(picture.ember, 0, `${label}: gold in the ink burn`);
      assert(picture.pigment >= width, `${label}: only ${picture.pigment} ink pixels`);
    } else assert(picture.ember >= width, `${label}: only ${picture.ember} glowing pixels`);
  }

  await check_rest(page, `${shot}-forward-rest.png`, ink);
  const forward = await page.evaluate(() => window.through_go(0.3));
  await mid("forward", forward, "The Gilded Seam", "The Quiet Kiln", [papers[1], papers[0]]);

  assert.deepEqual(forward.starts.map(s => s.direct), [true]);
  assert.deepEqual([forward.path.split("/").pop(), forward.title, forward.scroll], ["room-b", "Second room", 0]);
  assert.deepEqual(forward.hooks, ["mount 1", "mount 2", "enter 2"]);

  const settled = await page.evaluate(() => window.through_settle());

  subset(zone(settled, "The Gilded Seam"), occluded, "the old room is not occluded");
  subset(zone(settled, "The Quiet Kiln"), active, "the new room is not active");

  assert.deepEqual([settled.phase, settled.canvas, settled.menu], [0, [], ""]);
  assert.deepEqual(settled.hooks.slice(3), ["occlude 1"]);

  await check_rest(page, `${shot}-back-rest.png`, ink);

  // Back: the occluded room wakes with the same nodes and burns in again.
  const back = await page.evaluate(() => window.through_back(0.3));

  subset(zone(back.at_pop, "The Gilded Seam"), { ...active, mark: "mounted 1" }, "the room was not live at popstate");
  assert.equal(zone(back.at_pop, "The Quiet Kiln").state, "leaving");

  await mid("back", back, "The Quiet Kiln", "The Gilded Seam", [papers[0], papers[1]]);
  assert.deepEqual(back.scroll, 400, "the scroll position of the first room");

  const home = await page.evaluate(() => window.through_settle());

  subset(zone(home, "The Quiet Kiln"), occluded, "the left room is not occluded");
  subset(zone(home, "The Gilded Seam"), { ...active, mark: "mounted 1" }, "the first room did not resume");

  assert.deepEqual(home.hooks, ["mount 1", "mount 2", "enter 2", "occlude 1", "resume 1", "enter 1", "occlude 2"]);
  assert.deepEqual(home.fetched.map(path => path.split("/").pop()), ["room-b"], "a return fetched the page again");
  assert.deepEqual(home.starts.map(s => s.direct), [true, true]);

  await page.evaluate(() => window.through_close());

  return { forward: forward.progress, back: back.progress, frames: [forward.frames, back.frames] };
}

function observe(page) {
  const plain = { warnings: [], errors: [], pageErrors: [] };
  const loss = { warnings: [], errors: [], pageErrors: [] };
  let current = plain;

  page.on("pageerror", (error) => current.pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "warning" || message.type() === "warn") current.warnings.push(message.text());
    if (message.type() === "error") current.errors.push(message.text());
  });

  return { plain, loss, begin_loss() { current = loss; } };
}

function check_messages(messages, warnings) {
  assert.deepEqual(messages.pageErrors, [], "page errors");
  assert.deepEqual(messages.errors, [], "console errors");
  assert.deepEqual(messages.warnings, warnings, "console warnings");
}

function walk(page, step) {
  return page.evaluate((name) => Promise.race([
    window[name](),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`Burn ${name} timed out`)), 15000)),
  ]), step);
}

async function check_backend(page, origin, backend, directory, reference) {
  const messages = observe(page);
  const viewport = { width: 674, height: 438, deviceScaleFactor: 1 };

  await page.setViewport({ width: 800, height: 600, deviceScaleFactor: 1 });
  await page.exposeFunction("resizeViewport", () => page.setViewport(viewport));
  await page.goto(`${origin}?backend=${backend}`);

  const { kind, live } = await walk(page, "burn");
  assert.equal(kind, backend);
  console.log(backend, "live", JSON.stringify(live));

  const cases = await sample_cases(page, backend, directory, reference);
  const through = {};

  for (const [scheme, size] of [["dark", { width: 3416, height: 1305 }], ["light", { width: 1280, height: 800 }]]) {
    through[scheme] = await check_through(page, backend, directory, scheme, size);
    through[`${scheme}-ink`] = await check_through(page, backend, directory, scheme, size, pigments[scheme]);
  }

  await page.setViewport(viewport);
  const result = await page.evaluate(() => window.finish());
  console.log(backend, JSON.stringify({ ...result, ...messages.plain }));

  check_messages(messages.plain, []);
  assert.deepEqual(result.faults, []);
  assert(result.scopes > 0);

  assert(result.adapter?.trim(), `${backend}: missing device identity`);
  assert.doesNotMatch(result.adapter, /swiftshader|llvmpipe|lavapipe|softpipe|software/i);

  messages.begin_loss();
  live.loss = await walk(page, "lose");
  console.log(backend, "loss", JSON.stringify({ ...live.loss, ...messages.loss }));

  const reason = backend === "webgpu" ? "GPUDeviceLostInfo" : "Object";
  assert.deepEqual(live.loss.faults, []);
  check_messages(messages.loss, [`[folly] burn painter failed [object ${reason}]`]);

  return { ...result, ...messages.plain, lossMessages: messages.loss, live, cases, through };
}

export async function check_burn(browser, origin, directory, adapter) {
  check_metric();
  mkdirSync(directory, { recursive: true });

  const metrics = { adapter };
  const reference = new Map();

  for (const backend of ["webgpu", "webgl2"]) {
    const page = await browser.newPage();

    try {
      metrics[backend] = await check_backend(page, origin, backend, directory, reference);
    } finally {
      await page.close();
    }
  }

  writeFileSync(join(directory, "metrics.json"), JSON.stringify(metrics, null, 2));
}
