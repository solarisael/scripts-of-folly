// Run after book:build with the sample book. Each walk gets its own storage.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import puppeteer from "puppeteer-core";

const executablePath = process.env.CHROME_PATH;
const backend = process.env.BOOK_BACKEND;
const published = process.env.BOOK_URL;

if (!executablePath) throw new Error("Set CHROME_PATH to a Chromium executable.");
if (backend && !["webgpu", "webgl2"].includes(backend)) throw new Error("Unknown BOOK_BACKEND.");

const root = resolve(process.env.FOLLY_BOOK_OUT ?? resolve(import.meta.dir, "../dist/book"));
const server = published ? null : Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const file = Bun.file(root + (path === "/" ? "/index.html" : path));

    if (!(await file.exists())) return new Response("Missing file", { status: 404 });

    return new Response(file);
  },
});
const url = published ?? server.url;
const next = "nav button:last-child";
const previous = "nav button:first-child";
const ink = '[data-folly-gpu-text="ready"] canvas';

async function pixels(page, count) {
  await page.waitForFunction((selector, expected) => {
    const tiles = document.querySelectorAll(selector);

    return tiles.length === expected && [...tiles].every((canvas) => {
      const { width, height } = canvas;
      const { data } = canvas.getContext("2d").getImageData(0, 0, width, height);

      return data.some((byte, offset) => offset % 4 === 3 && byte > 0);
    });
  }, {}, ink, count);
}

function collect_errors(page, errors) {
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
}

async function play(browser, gpu) {
  const context = await browser.createBrowserContext();
  const errors = [];
  let banks = 0;

  async function open(id) {
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.on("request", (request) => {
      if (request.url().endsWith("/water.bin")) banks++;
    });
    collect_errors(page, errors);
    await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
    await page.goto(new URL(gpu ? "" : "?gpu=off", url).href);
    await page.waitForSelector(`[data-passage-id="${id}"]`);

    return page;
  }

  try {
    const page = await open("shore");
    assert.equal(await page.$eval("article span", (span) => span.textContent), "stay.");
    assert.equal(await page.$eval(previous, (button) => button.disabled), true);
    assert.equal(banks, 0);

    if (gpu) {
      await pixels(page, 1);
      const actual = await page.$eval(".folly-gpu-canvas", (canvas) => canvas.dataset.follyRenderer);

      assert.equal(actual, backend || "webgl2");
      console.log(`Reader opened ${actual}`);
    }

    await page.click(next);
    await page.waitForSelector('[data-passage-id="landing"]');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), "The landing");
    assert.equal(await page.$("article .sol__text_fx_whisper"), null);

    if (gpu) {
      await pixels(page, 2);
      assert.equal(banks, 1);
    } else {
      assert.equal(await page.$("canvas"), null);
      assert.equal(banks, 0);
    }

    await page.click(next);
    const seal = ".folly-reader-discover";
    await page.waitForSelector(seal);
    assert.doesNotMatch(await page.$eval("article", (node) => node.innerText), /sixty years/);

    if (gpu) await pixels(page, 1);

    await page.focus(seal);
    await page.keyboard.press(gpu ? "Enter" : "Space");
    assert.match(await page.$eval("article", (node) => node.innerText), /sixty years/);
    assert.equal(await page.$(seal), null);
    await page.close();

    const restored = await open("letter");
    assert.match(await restored.$eval("article", (node) => node.innerText), /sixty years/);
    await restored.click(previous);
    await restored.click(previous);
    await restored.waitForSelector('[data-passage-id="shore"]');
    const whispers = await restored.$$eval("article .sol__text_fx_whisper", (nodes) =>
      nodes.map((node) => node.textContent),
    );
    assert.deepEqual(whispers, ["Are you there?", "stay."]);

    if (gpu) {
      await pixels(restored, 2);
    } else {
      assert.equal(await restored.$("canvas"), null);
      assert.equal(await restored.$eval("article span", (span) => getComputedStyle(span).fontStyle), "italic");
    }

    if (gpu && process.argv[2]) await restored.screenshot({ path: process.argv[2] });
    assert.deepEqual(errors, []);
    console.log(`${gpu ? "GPU ink" : "Native ink"}: water, discovery, fresh page and return OK`);
  } finally {
    await context.close();
  }
}

async function delayed_bank(browser) {
  const page = await browser.newPage();
  const errors = [];
  const is_bank = (request) => request.url().endsWith("/water.bin");

  page.setDefaultTimeout(15000);
  collect_errors(page, errors);
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    if (!is_bank(request)) void request.continue();
  });
  await page.goto(String(url));
  await page.waitForSelector(next);

  const [request] = await Promise.all([page.waitForRequest(is_bank), page.click(next)]);
  await page.click(previous);
  await page.waitForSelector('[data-passage-id="shore"]');
  assert.equal(await page.$("article .sol__text_fx_drown"), null);

  // The shore can draw before the download ends. Wait for the browser to
  // finish the response body, not just release the intercepted request.
  await request.continue();
  await page.waitForFunction((bank) => {
    const [entry] = performance.getEntriesByName(bank, "resource");

    return entry?.responseStatus === 200 && entry.decodedBodySize > 0;
  }, {}, request.url());

  await pixels(page, 1);
  assert.equal(await page.$eval(ink, (node) => node.parentElement.textContent), "stay.");
  assert.equal(await page.$("article .sol__text_fx_drown"), null);
  await page.close();
  assert.deepEqual(errors, []);
  console.log("Turn during water download OK");
}

let browser;
try {
  browser = await puppeteer.launch({
    executablePath,
    args: backend ? [
      "--enable-features=Vulkan", "--use-angle=vulkan", "--use-vulkan=native",
      backend === "webgpu" ? "--enable-unsafe-webgpu" : "--disable-features=WebGPUService",
    ] : [
      "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
      "--ignore-gpu-blocklist", "--disable-features=WebGPUService",
    ],
  });
  await play(browser, false);
  await play(browser, true);
  await delayed_bank(browser);
} finally {
  await browser?.close();
  server?.stop(true);
}
