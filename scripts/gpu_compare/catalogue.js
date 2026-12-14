import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PNG } from "pngjs";

export const catalogue_html = `<!doctype html><html data-site-fps="1"><head>
<meta charset="utf-8"><link rel="icon" href="data:,">
<style>
  body { margin:0; font:24px/1.4 sans-serif; color:#111; background:white;
    --site_style_accent:#1771cc; --text_fx_glow_intensity:1.4;
    --text_fx_wiggle_speed:1.17; --text_fx_wiggle_motion:0.75 }
  body.dark { color:#eee; background:black; --site_style_accent:#ffaf46 }
  body { display:grid; grid-template-columns:repeat(7,1fr); grid-auto-rows:minmax(0,1fr); height:100vh }
  main { display:contents }
  section, footer { display:grid; place-items:center; overflow:hidden }
  .sol__block_fx::before { animation:none !important }
</style></head><body><main></main><footer><span>Folly 37g</span></footer>
<script type="module" src="./main.js"></script></body></html>`;

const transitions = {
  dust: { effect: "dust" },
  fog: { effect: "fog" },
  drift: { effect: "crumble" },
  travel: { effect: "crumble", travel: [56, -28] },
  well: { effect: "crumble", well: [180, 42] },
  priority: { effect: "crumble", well: [180, 42], travel: [-48, 32] },
};

const bytes = (png) => Buffer.from(png.buffer, png.byteOffset, png.byteLength);

// Decode the composited screenshot outside the browser. In particular, native
// typography has no canvas, and a nonempty atlas is not proof of visible ink.
function picture(png, regions, dark) {
  const { data, width, height } = PNG.sync.read(bytes(png));
  const hashes = {};

  for (const { id, clip = { x: 0, y: 0, width, height } } of regions) {
    const hash = createHash("sha256");
    let ink = 0;
    for (let y = clip.y; y < clip.y + clip.height; y++) {
      const start = 4 * (y * width + clip.x);
      const end = start + 4 * clip.width;
      hash.update(data.subarray(start, end));
      for (let i = start; i < end; i += 4) {
        const sum = data[i] + data[i + 1] + data[i + 2];

        if (dark ? sum > 32 : sum < 733) ink++;
      }
    }

    assert(ink > 20, `${id}: ${ink} visible pixels`);
    hashes[id] = hash.digest("hex");
  }

  return hashes;
}

async function install(page) {
  await page.evaluate(() => window.catalogue.install());

  try {
    await page.waitForFunction(() => !window.catalogue.pending().length, { timeout: 60000 });
  } catch (cause) {
    const missing = await page.evaluate(() => window.catalogue.pending());

    throw new Error(`No presentation on ${page.url()}: ${missing.join(", ")}`, { cause });
  }

  return page.evaluate(() => window.catalogue.inspect());
}

async function run(browser, url, mode, dark) {
  const page = await browser.newPage();
  const errors = [];

  try {
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await page.setViewport({ width: 1568, height: 1008, deviceScaleFactor: 1 });
    await page.emulateMediaFeatures([
      { name: "prefers-reduced-motion", value: mode === "reduced" ? "reduce" : "no-preference" },
    ]);
    await page.goto(url);
    const inputs = await page.evaluate(() => window.catalogue.inputs());
    const native = bytes(await page.screenshot());
    const device = await install(page);
    const initial = picture(await page.screenshot(), inputs, dark);
    const result = { inputs, device, initial };

    if (mode === "full") {
      await page.evaluate(() => window.catalogue.advance());
      await page.waitForFunction(() => window.catalogue.advanced);
      await page.evaluate(() => window.catalogue.inspect());
      result.moving = picture(await page.screenshot(), inputs, dark);
      assert.notEqual(result.moving.float, initial.float, "Clock advanced without moving Float");
      result.transitions = {};
      for (const [id, settings] of Object.entries(transitions)) {
        const clip = await page.evaluate((options) => window.catalogue.play(options), settings);
        await page.waitForFunction(() => window.catalogue.visible());
        const png = await page.screenshot({ clip, captureBeyondViewport: false });
        result.transitions[id] = picture(png, [{ id }], dark)[id];
        await page.evaluate(() => window.catalogue.finish());
      }

      const { well, priority, ...others } = result.transitions;
      assert.equal(well, priority, "Travel changed a well");
      assert.equal(new Set([well, ...Object.values(others)]).size, 5, "Indistinguishable transitions");
    } else {
      // Exercise live disposal separately from cleanup after forced loss.
      await page.evaluate(() => window.catalogue.dispose());
      assert(await page.evaluate(() => window.catalogue.clean()), "Disposal left GPU content");
      assert(native.equals(await page.screenshot()), "Disposal did not restore the native page");
      assert.deepEqual(await install(page), device);
      assert.deepEqual(picture(await page.screenshot(), inputs, dark), initial, "Reinstall changed the picture");
    }

    await page.evaluate(() => window.catalogue.lose());
    await page.waitForFunction(() => window.catalogue.clean());
    assert(native.equals(await page.screenshot()), "Loss did not restore the native page");
    await page.evaluate(() => window.catalogue.dispose());
    assert.deepEqual(errors, [], url);

    return result;
  } finally {
    await page.close();
  }
}

export async function compare_catalogue(browser, origin, modes, requested) {
  const changed = [];

  for (const mode of modes) {
    assert(["full", "reduced"].includes(mode), `Unknown motion mode ${mode}`);
    for (const theme of ["light", "dark"]) {
      const sample = async (tree) => {
        const url = `${origin}/${tree}/?backend=${requested}&theme=${theme}`;
        const record = await run(browser, url, mode, theme === "dark");
        const { device, inputs, initial, moving, transitions } = record;
        const digest = createHash("sha256").update(JSON.stringify([initial, moving, transitions])).digest("hex");
        const frames = moving ? "0 + 1000 ms, 6 transitions" : "settled + reinstall";
        console.log(`${tree}/${mode}/${theme}: ${device.backend}, ${inputs.length} cases, ${frames}, loss restored native; ${digest}`);

        if (requested !== "auto") assert.equal(device.backend, requested);
        if (requested === "webgpu") assert(!device.fallback, "WebGPU selected a fallback adapter");

        return record;
      };
      const before = await sample("before");
      const after = await sample("after");
      assert.deepEqual(after.device, before.device, "Different backends");
      assert.deepEqual(after.inputs, before.inputs, "Different catalogue, layout or materials");
      for (const frame of ["initial", "moving", "transitions"]) {
        for (const [id, hash] of Object.entries(before[frame] ?? {})) {
          if (after[frame][id] !== hash) changed.push(`${mode}/${theme}/${frame}/${id}`);
        }
      }
    }
  }

  assert.equal(changed.length, 0, `Changed RGBA: ${changed.join(", ")}`);
}
