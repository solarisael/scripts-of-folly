import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const burn_html = `<!doctype html><link rel="icon" href="data:,"><canvas></canvas>
<script type="module" src="./main.js"></script>`;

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
  let opaque = 0, clear = 0, rim = 0, solid = 0, delta = 0, different = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (transparent(data, i)) clear++;

    if (data[i + 3] === 255) {
      opaque++;

      if (matches(data, i, paper)) solid++;
      else if (data[i] > data[i + 2] + 24) rim++;
    }

    if (!other) continue;

    const error = pixel_error(data, other, i);
    if (error) different++;
    delta = Math.max(delta, error);
  }
  return { opaque, clear, solid, rim, ...(other && { delta, different }) };
}

const count = 320 * 200;

function check_frame(stats, name, mode, progress) {
  if (progress === "clear" || progress === mode) assert.equal(stats.clear, count, name);
  else if (progress === 1 - mode) assert.equal(stats.solid, count, name);
  else assert(stats.rim && stats.solid && stats.clear, `${name}: missing rim, paper or hole`);
}

async function sample_cases(page, backend, directory, reference) {
  const cases = {};
  const dark = [23, 20, 21], light = [247, 239, 222];
  const rgba = (rgb) => [...rgb.map((v) => v / 255), 1];

  for (const [scheme, paper] of Object.entries({ dark, light })) {
    const palette = { paper: rgba(paper), ink: rgba(paper === dark ? light : dark) };

    for (const mode of [0, 1]) {
      for (const progress of [0, 0.35, 0.5, 0.7, 1, ...(!mode ? ["clear"] : [])]) {
        const name = `${scheme}-${mode ? "reveal" : "cover"}-${progress}`;
        const result = await page.evaluate((frame) => window.sample(frame), { mode, progress, ...palette });

        assert.deepEqual([result.width, result.height], [320, 200]);
        const data = Buffer.from(result.pixels, "base64");
        assert.equal(data.length, count * 4);

        if (result.png) writeFileSync(join(directory, `${backend}-${name}.png`), Buffer.from(result.png.split(",")[1], "base64"));

        const stats = measure(data, paper, reference.get(name));
        cases[name] = stats;
        console.log(backend, name, JSON.stringify(stats));

        if (backend === "webgpu") reference.set(name, data);
        else assert(stats.delta <= 1, `${name}: parity`);
        check_frame(stats, name, mode, progress);
      }
    }
  }

  return cases;
}

export async function check_burn(browser, origin, directory, adapter) {
  mkdirSync(directory, { recursive: true });
  assert.match(adapter, /RX 9070 XT/i);
  const metrics = { adapter };

  const reference = new Map();

  for (const backend of ["webgpu", "webgl2"]) {
    const page = await browser.newPage();
    const errors = [];

    try {
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });

      await page.goto(`${origin}?backend=${backend}`);
      const { kind, live } = await page.evaluate(() => Promise.race([
        window.burn(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("Burn walk timed out")), 15000)),
      ]));

      assert.equal(kind, backend);
      console.log(backend, "live", JSON.stringify(live));

      const cases = await sample_cases(page, backend, directory, reference);
      const result = await page.evaluate(() => window.finish());

      metrics[backend] = { ...result, errors, live, cases };
      console.log(backend, JSON.stringify({ ...result, errors }));

      assert.deepEqual(errors, []);
      assert.deepEqual(result.faults, []);
      assert(result.scopes > 0);

      assert(result.adapter?.trim(), `${backend}: missing device identity`);
      assert.doesNotMatch(result.adapter ?? "", /swiftshader|llvmpipe|lavapipe|software/i);
    } finally {
      await page.close();
    }
  }

  writeFileSync(join(directory, "metrics.json"), JSON.stringify(metrics, null, 2));
}
