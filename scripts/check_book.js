// Run after book:build with the sample chapter. Use a fresh browser profile.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import puppeteer from "puppeteer-core";

const executablePath = process.env.CHROME_PATH;

if (!executablePath) throw new Error("Set CHROME_PATH to a Chromium executable.");

const root = resolve(import.meta.dir, "../dist/book");
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const file = Bun.file(root + (path === "/" ? "/index.html" : path));

    if (!(await file.exists())) return new Response("Missing file", { status: 404 });

    return new Response(file);
  },
});

let browser;
try {
  browser = await puppeteer.launch({
    executablePath,
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
  });
  const page = await browser.newPage();
  const errors = [];
  let banks = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/water.bin")) banks++;
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.setDefaultTimeout(10000);
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);

  for (const query of ["?gpu=off", ""]) {
    await page.goto(new URL(query, server.url).href);
    await page.waitForSelector('[data-passage-id="shore"]');
    assert.equal(await page.$eval("article span", (span) => span.textContent), "stay.");
    assert.equal(await page.$eval("nav button", (button) => button.disabled), true);

    await page.click("nav button:last-child");
    await page.waitForSelector('[data-passage-id="landing"]');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), "The landing");
    assert.equal(await page.$("article .sol__text_fx_whisper"), null);

    if (query) {
      assert.equal(await page.$("article canvas"), null);
      assert.equal(banks, 0);
    } else {
      await page.waitForFunction(() =>
        document.querySelectorAll('.sol__text_fx_drown[data-folly-gpu-text="ready"] canvas').length === 2,
      );
      assert.equal(banks, 1);
    }

    await page.click("nav button:first-child");
    await page.waitForSelector('[data-passage-id="shore"]');

    if (query) {
      assert.equal(await page.$("canvas"), null);
      assert.equal(await page.$eval("article span", (span) => getComputedStyle(span).fontStyle), "italic");
    } else {
      const ink = '[data-folly-gpu-text="ready"] canvas';
      await page.waitForSelector(ink);
      const pixels = await page.$$eval(ink, (canvases) => canvases.map((canvas) => {
        const { width, height } = canvas;
        const { data } = canvas.getContext("2d").getImageData(0, 0, width, height);

        return data.some((byte, offset) => offset % 4 === 3 && byte > 0);
      }));
      assert.deepEqual(pixels, [true]);
    }
    assert.deepEqual(errors, []);
    console.log(query ? "Native chapter and navigation OK" : "Shared water, Whisper pixels and navigation OK");
  }

  if (process.argv[2]) await page.screenshot({ path: process.argv[2] });
} finally {
  await browser?.close();
  server.stop(true);
}
