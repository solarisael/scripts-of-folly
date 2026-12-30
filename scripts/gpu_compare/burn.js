import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const burn_html = `<!doctype html><link rel="icon" href="data:,"><canvas></canvas>
<script type="module" src="./main.js"></script>`;

const geometry = { origin_x: 203, origin_y: 141, view_width: 640, view_height: 400 };
const count = 320 * 200;
const dark = [23, 20, 21], light = [247, 239, 222];
const luma = (data, i = 0) => 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];

function transparent(data, i) {
  return !(data[i] || data[i + 1] || data[i + 2] || data[i + 3]);
}

function matches(data, i, paper) {
  return data[i] === paper[0] && data[i + 1] === paper[1] && data[i + 2] === paper[2];
}

function pixel_error(data, other, i) {
  let error = 0;

  for (let j = i; j < i + 4; j++) {
    error = Math.max(error, Math.abs(data[j] - other[j]));
  }

  return error;
}

function measure(data, paper, other) {
  const base = luma(paper), warmth = paper[0] - paper[2];
  // The scorch darkens light paper but glows on dark paper. Both get warmer.
  const direction = base < 0.5 * 255 ? 1 : -1;
  let opaque = 0, clear = 0, rim = 0, solid = 0, delta = 0, different = 0;

  for (let i = 0; i < data.length; i += 4) {
    if (transparent(data, i)) clear++;

    if (data[i + 3] === 255) {
      opaque++;

      if (matches(data, i, paper)) solid++;
      if (data[i] - data[i + 2] - warmth >= 16 && direction * (luma(data, i) - base) >= 12) rim++;
    }

    if (!other) continue;

    const error = pixel_error(data, other, i);
    if (error) different++;
    delta = Math.max(delta, error);
  }

  return { opaque, clear, solid, rim, ...(other && { delta, different }) };
}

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

function check_sequence(cases, label, mode) {
  const [a, b, c] = [0.35, 0.5, 0.7].map(p => cases[`${label}-${p}`].opaque);

  assert(mode ? a > b && b > c : a < b && b < c, `${label}: opaque counts ${a}, ${b}, ${c}`);
}

async function sample(page, backend, directory, reference, name, frame, paper) {
  const result = await page.evaluate((input) => window.sample(input), frame);
  const data = Buffer.from(result.pixels, "base64");

  assert.deepEqual([result.width, result.height], [320, 200]);
  assert.equal(data.length, count * 4);

  const stats = measure(data, paper, reference.get(name));
  console.log(backend, name, JSON.stringify(stats));

  check_frame(stats, name, frame.mode, frame.progress);
  if (frame.progress === 0.5) check_polarity(data, paper, name, frame.mode, result);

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
  }

  return cases;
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

  return { ...result, ...messages.plain, lossMessages: messages.loss, live, cases };
}

export async function check_burn(browser, origin, directory, adapter) {
  check_metric();
  mkdirSync(directory, { recursive: true });
  assert.match(adapter, /RX 9070 XT/i);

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
