import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { shader_wgsl, translate } from "../build_glsl.js";
import { prepared_module } from "../prepared_shader.js";

const SHADERS = ["words", "field", "view", "veil"];
const TRANSPARENT = "rgba(0, 0, 0, 0)";
const NATIVE_INK = "rgb(10, 20, 30)";

export const window_html = `<!doctype html><html><head><meta charset="utf-8">
<link rel="icon" href="data:,"><style>
body { margin: 0; min-height: 5000px; background: #fff }
#words, #layers { width: 240px; margin: 40px 60px; padding: 16px; color: ${NATIVE_INK}; font: 24px/1.4 Late, monospace }
#words p { margin: 0 }
[hidden] { display: none }
#words[data-folly-window-state="live"]:not([data-folly-capture]) { color: transparent }
</style></head><body>
<section id="words" hidden><p>AAAA AAAA</p></section>
<section id="layers" hidden>&nbsp;</section>
<script type="module" src="./main.js"></script></body></html>`;

// The page gets the same two legs as a shader that Folly ships.
export async function write_shaders(directory) {
  const scratch = mkdtempSync(join(tmpdir(), "folly-window-"));
  const lines = [];

  try {
    for (const name of SHADERS) {
      const source = `scripts/gpu_compare/window_${name}.wgsl`;
      const { shader, glsl } = await translate({ source, name: `window_${name}`, glsl: true }, scratch);
      writeFileSync(join(directory, `${name}.wgsl.js`), shader);
      writeFileSync(join(directory, `${name}.glsl.js`), glsl);
      lines.push(
        `import ${name}_shader from "./${name}.wgsl.js";`,
        `import { FRAG as ${name}_frag } from "./${name}.glsl.js";`,
        `export const ${name} = { shader: ${name}_shader, frag: ${name}_frag };`,
      );
    }

    // Folly takes it, and only the compiler of the device can refuse it.
    const source = "scripts/gpu_compare/window_words.wgsl";
    const wgsl = (await shader_wgsl({ source })).replace("return vec4f(", "return missing_function() * vec4f(");
    writeFileSync(join(directory, "broken.wgsl.js"), prepared_module("", wgsl, source));
    lines.push(
      'import broken_shader from "./broken.wgsl.js";',
      'const broken_frag = words_frag.replace("void main() {", "void main() { missing_function();");',
      "export const broken = { shader: broken_shader, frag: broken_frag };",
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  writeFileSync(join(directory, "shaders.js"), lines.join("\n"));
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const near = (seen, wanted) => assert(
  seen.every((value, index) => Math.abs(value - wanted[index]) <= 1), `saw ${seen}, expected ${wanted}`,
);
const pixel = (png, x, y) => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 3)];
const hash = (png) => createHash("sha256").update(png.data).digest("hex").slice(0, 16);

export async function check_windows(browser, url, directory) {
  mkdirSync(directory, { recursive: true });
  let checks = 0, failures = 0;

  for (const backend of ["webgpu", "webgl2"]) {
    async function open(query, { reduced = true, scheme = "light" } = {}) {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const session = await page.createCDPSession();
      const media = (features) => session.send("Emulation.setEmulatedMedia", {
        features: Object.entries({
          "prefers-reduced-motion": reduced ? "reduce" : "no-preference",
          "prefers-color-scheme": scheme,
          "forced-colors": "none",
          ...features,
        }).map(([name, value]) => ({ name, value })),
      });
      await media({});
      await page.setViewport({ width: 420, height: 320, deviceScaleFactor: 1 });
      await page.goto(`${url}?backend=${backend}&${query}`);
      await page.waitForFunction(() => window.window_test, { timeout: 20000 });
      const run = (name, ...args) => page.evaluate((n, a) => window.window_test[n](...a), name, args);
      const snapshot = () => run("snapshot");

      return {
        page, errors, media, run, snapshot,
        async state(wanted, name = "words") {
          await page.waitForFunction(
            (n, s) => window.window_test.snapshot().states[n] === s, { timeout: 15000 }, name, wanted,
          ).catch(async () => { throw new Error(`${name} never became ${wanted}: ${JSON.stringify(await snapshot())}`); });
          return snapshot();
        },
        async photo(label) {
          const bytes = await page.screenshot({ path: label && join(directory, `${backend}-${label}.png`) });
          return PNG.sync.read(Buffer.from(bytes));
        },
        scroll: (y) => page.evaluate((top) => scrollTo(0, top), y),
      };
    }

    async function check(label, query, body, options) {
      checks++;
      const view = await open(query, options);

      try {
        await body(view);
        assert.deepEqual(view.errors, [], "page errors");
        console.log(`${backend}: ${label}`);
      } catch (error) {
        failures++;
        console.error(`${backend}: FAILED ${label}: ${error.message}`);
      } finally {
        await view.page.close();
      }
    }

    // The window must leave immediately. Only the shared page renderer can
    // keep a lease during the 1500 ms hold. It must not draw while parked.
    async function released(now, snapshot) {
      if (now.leases) {
        assert.equal(now.leases, 1);
        assert.equal(now.renderer, backend);
        await pause(1650);
        const after = await snapshot();
        assert.equal(after.frames, now.frames, "the held renderer drew again");
        assert.equal(after.renderer, null);
        assert.equal(after.leases, 0, "a GPU lease outlived the hold");
      }
    }

    async function assert_native(now, state, snapshot) {
      assert.equal(now.attribute, state);
      assert.equal(now.ink, NATIVE_INK, "the words are hidden");

      // A retry can have an unpainted, hidden canvas while it opens.
      if (state === "opening") assert.equal(now.visible, false, "a lost canvas is still visible");
      else assert.equal(now.canvases, 0, "a canvas is left");
      await released(now, snapshot);
    }

    await check("one plane shows the words", "", async ({ state, photo }) => {
      const now = await state("live");
      assert.equal(now.renderer, backend);
      assert.equal(now.ink, TRANSPARENT);
      const png = await photo("words");
      near(pixel(png, 200, 105), [200, 180, 140]);
      assert.deepEqual(pixel(png, 45, 60), [255, 255, 255], "outside the sheet");
      let ink = 0;
      for (let y = 56; y < 90; y++) for (let x = 76; x < 316; x++) if (Math.max(...pixel(png, x, y)) < 60) ink++;
      assert(ink > 200, `only ${ink} pixels of ink`);
    });

    await check("a field and two planes", "windows=layers", async ({ state, photo }) => {
      const now = await state("live", "layers");
      assert.equal(now.renderer, backend);
      const png = await photo("layers");
      const [left, right] = [pixel(png, 90, 60), pixel(png, 300, 60)];
      // The field gives red = x. The veil halves it on the left side.
      const red = (x) => ((x + 0.5 - 60) / 272) * 255;
      assert(Math.abs(left[0] - red(90) / 2) <= 3 && Math.abs(right[0] - red(300)) <= 3, `${left} ${right}`);
    });

    await check("a missing picture", "fault=picture", async ({ state, snapshot }) => {
      const now = await state("native");
      await assert_native(now, "native", snapshot);
      assert.match(now.warnings.join(), /missing\.png/);
    });

    await check("a shader that does not compile", "fault=shader", async ({ state, snapshot }) => {
      const now = await state("native");
      await assert_native(now, "native", snapshot);
      assert.match(now.warnings.join(), /missing_function|pipeline compilation failed/);
    });

    await check("a moving frame that fails", "", async ({ state, run, snapshot }) => {
      await state("live");
      await run("fail_next");
      const now = await state("native");
      await assert_native(now, "native", snapshot);
      assert.match(now.warnings.join(), /failed on purpose/);
    }, { reduced: false });

    await check("one window fails, the other keeps drawing", "windows=words,layers", async ({ state, run, snapshot }) => {
      await state("live");
      await state("live", "layers");
      await run("fail_next");
      assert.equal((await state("native")).ink, NATIVE_INK);
      const { frames } = await snapshot();
      await pause(400);
      const now = await snapshot();
      assert.equal(now.states.layers, "live");
      assert(now.frames > frames + 5, "the other window stopped");
    }, { reduced: false });

    for (const reduced of [false, true]) {
      await check(`device loss, ${reduced ? "at rest" : "moving"}`, "", async ({ state, run, snapshot, photo }) => {
        const before = await state("live");
        const now = await run("lose");

        assert.equal(now.leases, 0, "a lost device cannot be held");
        assert.equal(now.renderer, null, "a lost renderer is still attached");
        await assert_native(now, "opening", snapshot);

        const after = await state("live");
        assert.equal(after.opens, before.opens + 1);
        assert.equal(after.renderer, backend);

        assert.equal(after.leases, 1);
        assert.equal(after.canvases, 1);
        assert(after.frames > before.frames);

        // The moving shader adds the same sinusoid (amplitude 0.05) to each channel.
        const [red, green, blue] = pixel(await photo(), 200, 105);

        assert(Math.abs(red - 200) <= 14, "missing recovered window");
        near([red - green, green - blue], [20, 40]);
      }, { reduced });
    }

    for (const held of ["hold", "hold-picture"]) {
      const what = held === "hold" ? "device" : "picture";

      await check(`disposed while its ${what} hangs`, `fault=${held}`, async ({ state, run, snapshot }) => {
        await state("opening");
        await pause(300);
        assert.deepEqual(await run("dispose"), { canvases: 0, style: 0 });
        await run("release");
        await pause(600);
        await assert_native(await snapshot(), null, snapshot);
      });

      await check(`opened again while its old ${what} hangs`, `fault=${held}`, async ({ state, run, snapshot }) => {
        await state("opening");
        await pause(300);
        await run("dispose");
        await run("mount");
        await run("release");
        await state("live");
        await pause(300);
        const now = await snapshot();
        assert.deepEqual([now.states.words, now.canvases, now.leases], ["live", 1, 1]);
      });
    }

    for (const fault of ["scheme", "refresh"]) {
      await check(`${fault} while it opens`, `fault=${fault}`, async ({ state, photo }) => {
        await state("live");
        await pause(300);
        near(pixel(await photo(), 200, 105), [60, 54, 42]);
      });
    }

    await check("off the screen while it opens, then back", "fault=hold", async ({ state, run, scroll, snapshot, page }) => {
      await state("opening");
      await page.evaluate(() => {
        window.seen = [];
        new MutationObserver(() => window.seen.push(window.window_test.snapshot().attribute))
          .observe(document.querySelector("#words"), { attributeFilter: ["data-folly-window-state"] });
      });
      await scroll(3000);
      await pause(200);
      await run("release");
      await assert_native(await state("waiting"), "waiting", snapshot);
      assert.deepEqual(await page.evaluate(() => window.seen), ["waiting"]);
      await scroll(0);
      assert.equal((await state("live")).ink, TRANSPARENT);
      assert.equal((await snapshot()).canvases, 1);
    });

    await check("asleep off the screen, then live again", "", async ({ state, scroll, photo, snapshot }) => {
      await state("live");
      const before = hash(await photo());
      for (let round = 0; round < 2; round++) {
        await scroll(3000);
        await assert_native(await state("waiting"), "waiting", snapshot);
        await scroll(0);
        await state("live");
        assert.equal(hash(await photo()), before, "it came back different");
      }
    });

    await check("resized while it opens", "fault=resize", async ({ state, run }) => {
      await state("live");
      await pause(300);
      assert.equal(await run("fits"), true);
    });

    await check("resized while it is live", "", async ({ state, run, page }) => {
      await state("live");
      await page.evaluate(() => { document.querySelector("#words").style.width = "180px"; });
      await pause(500);
      assert.equal(await run("fits"), true);
    });

    await check("other words of the same size", "", async ({ state, run, photo, snapshot }) => {
      await state("live");
      const first = await photo();
      const { captures } = await snapshot();
      await run("words", "BBBB BBBB");
      await pause(500);
      assert.equal((await snapshot()).captures, captures + 1);
      assert.notEqual(hash(await photo("other-words")), hash(first));
      await run("words", "AAAA AAAA");
      await pause(500);
      assert.equal(hash(await photo()), hash(first));
    });

    await check("a late font", "", async ({ state, run, photo, snapshot }) => {
      await state("live");
      const before = hash(await photo());
      await run("late_font");
      await pause(500);
      assert.notEqual(hash(await photo("late-font")), before);
      assert.equal(await run("fits"), true);
      assert.equal((await snapshot()).states.words, "live");
    });

    await check("reduced motion draws once", "", async ({ state, snapshot }) => {
      await state("live");
      await pause(300);
      const before = await snapshot();
      await pause(600);
      const after = await snapshot();
      assert.equal(after.frames, before.frames, "it still draws");
      assert.equal(after.captures, 1, "it reads its words again and again");
    });

    await check("a still window rests, wakes and rests", "still", async ({ state, run, snapshot }) => {
      await state("live");
      await pause(400);
      const rest = (await snapshot()).frames;
      await pause(600);
      assert.equal((await snapshot()).frames, rest, "it does not rest");
      await run("point", 10);
      await pause(800);
      const woken = (await snapshot()).frames;
      assert(woken >= rest + 10 && woken < rest + 20, `${woken - rest} frames after 10 steps`);
      await pause(600);
      assert.equal((await snapshot()).frames, woken, "it does not rest again");
    }, { reduced: false });

    await check("a moving window does not read its words again", "", async ({ state, snapshot }) => {
      await state("live");
      await pause(800);
      const now = await snapshot();
      assert(now.frames > 20, `only ${now.frames} frames`);
      assert.equal(now.captures, 1);
    }, { reduced: false });

    await check("the scheme changes at rest", "", async ({ state, media, photo }) => {
      await state("live");
      await media({ "prefers-color-scheme": "dark" });
      await pause(400);
      near(pixel(await photo("dark"), 200, 105), [60, 54, 42]);
    });

    await check("forced colours on, then off", "", async ({ state, media, snapshot }) => {
      await state("live");
      await media({ "forced-colors": "active" });
      const now = await state("waiting");
      assert.equal(now.canvases, 0);
      await released(now, snapshot);
      await media({});
      await state("live");
    });
  }

  // `off` needs no device, so one run is enough.
  const page = await browser.newPage();
  await page.goto(`${url}?backend=off`);
  await page.waitForFunction(() => window.window_test?.snapshot().attribute === "native", { timeout: 15000 });
  const off = await page.evaluate(() => window.window_test.snapshot());
  await page.close();
  assert.equal(off.ink, NATIVE_INK);
  assert.equal(off.canvases, 0);
  console.log("off: the words stay native");

  if (failures) throw new Error(`${failures} of ${checks} window checks failed`);

  console.log(`${checks + 1} window checks pass`);
}
