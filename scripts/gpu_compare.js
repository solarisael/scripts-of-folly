// Compares the GPU text runtime of two Folly trees in a real browser.
//
// bun run gpu:compare --before <revision or directory> [--after <directory>]
//
// The script builds one test page from each tree and serves both. It does
// the same steps on each page, and it compares the state and the picture of
// each effect after each step. `--after` is this repository by default.
//
// The browser:
//   --browser <url>      A browser that already runs, by its debugging URL.
//   --executable <path>  A Chromium browser to start, headless, with software
//                        WebGL2. The default is CHROME_PATH.
//   --backend <name>     Request hardware webgpu or webgl2 (native Vulkan).
// A browser on another machine must load the page from its own 127.0.0.1:
// forward the port of this server to it. Other origins are not secure, and
// then the page has no WebGPU.
//
// Other options:
//   --port <number>      The port of the page server. The default is 4399.
//   --settle <ms>        The wait after each step. The default is 900.
//   --motion <list>      "reduced", "full", or both. The default is both.
//   --counters           Also compare the count of canvases and of refreshes.
//                        On a fast GPU these counts depend on the clock.
//   --stale <rounds>     Count the stale captures after a late style change.
//   --bench <rounds>     Time a full recapture of all effects.
//   --catalogue          Compare the complete text catalogue on light and
//                        dark pages at fixed times, then force device loss.
//                        Defaults to --before archive/pre-next.
//   --scenes <directory> Check compositor passes, blends and loss on both
//                        backends and save visible before/after screenshots.
//   --shared <directory> Check a mixed page, its quality levels and device loss.
//   --windows <directory> Check the window host on both backends: what it shows,
//                        when it rests, and how each failure ends.
//   --burn <directory>   Check paper burn pixels, swaps, resize and device loss
//                        on both hardware backends. Save PNGs and metrics.
//   --routes <rounds>    Check animated swaps, history, BFCache and recovery
//                        under CSP on both backends. Requires BFCache enabled.
//   --atlas [directory]  Exercise 10,000 nodes, 5,000 edges and a live plaque
//                        on both hardware backends. Optionally save screenshots.
//   --zones              Benchmark cold HTML, walk 25 zones and stress history,
//                        superseded requests and failures on both GPUs.

import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import puppeteer from "puppeteer-core";
import { catalogue_html, compare_catalogue } from "./gpu_compare/catalogue.js";
import { compare_scenes, check_shared_page, scene_html } from "./gpu_compare/scenes.js";
import { check_windows, window_html, write_shaders } from "./gpu_compare/windows.js";
import { check_routes } from "./gpu_compare/routes.js";
import { burn_html, check_burn } from "./gpu_compare/burn.js";
import { atlas_html, check_atlas } from "./gpu_compare/atlas.js";
import { check_zones, zone_server, zones_html } from "./gpu_compare/zones.js";
import { check_zone_edges } from "./gpu_compare/zone_edges.js";

const here = import.meta.dir;
const repository = resolve(here, "..");
const flag = (name) => process.argv.includes(`--${name}`);
const option = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? fallback : process.argv[index + 1];
};

const catalogue = flag("catalogue");
const before = option("before", catalogue ? "archive/pre-next" : null);
const backend = option("backend", null);
const shared_directory = option("shared", null);
const window_directory = option("windows", null);
const routes = flag("routes");
const burn = flag("burn");
const burn_directory = option("burn");
if (burn && (!burn_directory?.trim() || burn_directory.startsWith("-"))) {
  console.error("Usage: gpu:compare --burn <directory> requires an output directory.");
  process.exit(2);
}
const atlas = flag("atlas");
const zones = flag("zones");
// A standalone check has its own page and runs on both backends.
const standalone_pages = {
  burn: [burn_html, "burn_page.js"], atlas: [atlas_html, "atlas_page.js"],
  zones: [zones_html, "zones_page.js"], routes: [window_html, "route_page.js"],
};
const standalone = Object.keys(standalone_pages).find(flag);
const rounds = Number(option("routes", "0"));
if (routes && (!Number.isSafeInteger(rounds) || rounds < 1))
  throw new Error("--routes takes a positive number of rounds.");
if (![before, shared_directory, window_directory, standalone].some(Boolean)) {
  console.error("gpu:compare needs --before <revision or directory>.");
  process.exit(2);
}
const settle = Number(option("settle", "900"));
const scene_directory = shared_directory ?? option("scenes", null);
const both_backends = scene_directory ?? window_directory ?? standalone;
if (standalone && [burn, routes, atlas, zones, window_directory, scene_directory, before, flag("bench"), flag("stale")].filter(Boolean).length > 1)
  throw new Error("Run --burn, --routes, --atlas and --zones separately from other comparisons.");
const port = Number(option("port", "4399"));
const stale_rounds = Number(option("stale", "0"));
const bench_rounds = Number(option("bench", "0"));
const with_counters = flag("counters");
const modes = option("motion", "reduced,full").split(",");

if (backend !== null && !["webgpu", "webgl2"].includes(backend))
  throw new Error("--backend takes webgpu or webgl2.");
if (both_backends && backend) throw new Error("--scenes, --shared, --windows, --burn, --routes, --atlas and --zones check both backends.");
if (window_directory && scene_directory) throw new Error("Run --windows separately from --scenes and --shared.");
if (catalogue && (both_backends || stale_rounds || bench_rounds))
  throw new Error("Run --catalogue separately from --scenes, --shared, --windows, --stale and --bench.");

const work = mkdtempSync(join(tmpdir(), "folly-gpu-compare-"));

const is_directory = (path) => {
  try {
    return statSync(path).isDirectory();
  } catch (error) {
    // A path that does not exist is a git revision.
    if (error.code === "ENOENT") return false;
    throw error;
  }
};

// A revision becomes a directory with the files of that commit and the
// packages of this repository.
async function tree_of(source) {
  if (is_directory(source)) return resolve(source);
  const target = join(work, "revision");
  mkdirSync(target);
  const archive = Bun.spawn(["git", "archive", source], {
    cwd: repository,
    stdout: "pipe",
    stderr: "inherit",
  });
  const unpack = Bun.spawn(["tar", "-x", "-C", target], {
    stdin: archive.stdout,
    stderr: "inherit",
  });
  if ((await archive.exited) !== 0 || (await unpack.exited) !== 0)
    throw new Error(`git has no revision "${source}".`);
  symlinkSync(join(repository, "node_modules"), join(target, "node_modules"));
  return target;
}

const trees = {
  ...(before && { before: await tree_of(before) }),
  after: resolve(option("after", repository)),
};
const fixtures = join(here, "gpu_compare");
const [html, script] = catalogue ? [catalogue_html, "catalogue_page.js"]
  : standalone ? standalone_pages[standalone]
  : window_directory ? [window_html, "window_page.js"]
  : scene_directory ? [scene_html, "scene_page.js"]
  : [readFileSync(join(fixtures, "index.html"), "utf8"), "page.js"];
const page_script = readFileSync(join(fixtures, script), "utf8");

for (const [name, tree] of Object.entries(trees)) {
  const source = join(work, `page-${name}`);
  mkdirSync(source);
  writeFileSync(join(source, "index.html"), html);
  writeFileSync(join(source, "main.js"), page_script.replaceAll("__REPO__", tree));

  if (window_directory || routes) await write_shaders(source);
  if (atlas || zones) copyFileSync(join(fixtures, "atlas_probe.js"), join(source, "atlas_probe.js"));
  if (zones) {
    ["zones_probe.js", "zones_dom.js"].forEach(file => copyFileSync(join(fixtures, file), join(source, file)));
  }

  const result = await Bun.build({
    entrypoints: [join(source, "index.html")],
    outdir: join(work, `dist-${name}`),
    minify: zones,
    ...(burn && { splitting: true }),
    ...((zones || burn) && { publicPath: "/after/" }),
  });
  if (!result.success) {
    console.error(result.logs);
    throw new Error(`The page of the ${name} tree does not build.`);
  }
  // The plaque resolves its marble relative to import.meta.url at run time.
  if (atlas || zones) copyFileSync(join(tree, "src/playbooks/plaque/stone.webp"), join(work, `dist-${name}`, "stone.webp"));
}

const zone_pages = zones && zone_server(join(work, "dist-after"));
const server = Bun.serve({
  port,
  hostname: "127.0.0.1",
  async fetch(request) {
    const url = new URL(request.url);
    if (zones) return zone_pages.serve(url);
    const [, name, ...rest] = url.pathname.split("/");

    if (routes && name === "away")
      return new Response("<!doctype html><title>Other document</title><link rel=icon href=data:,>", {
        headers: { "Content-Type": "text/html" },
      });

    const file = Bun.file(
      join(work, `dist-${name}`, rest.join("/") || "index.html"),
    );

    if (!(await file.exists())) return new Response("not found", { status: 404 });

    const response = new Response(file);

    if (atlas) {
      // High-resolution performance.now() for short CPU and WASM timings.
      response.headers.set("Cross-Origin-Opener-Policy", "same-origin");
      response.headers.set("Cross-Origin-Embedder-Policy", "require-corp");
    }

    if (routes)
      response.headers.set("Content-Security-Policy", url.searchParams.has("block-wasm")
        ? "script-src 'self'"
        : "script-src 'self' 'wasm-unsafe-eval'");

    return response;
  },
});

const browser_url = option("browser", null);
const executable = option("executable", process.env.CHROME_PATH);
if (!browser_url && !executable) {
  console.error("gpu:compare needs --browser <url> or --executable <path>.");
  process.exit(2);
}
const browser = browser_url
  ? await puppeteer.connect({ browserURL: browser_url })
  : await puppeteer.launch({
      executablePath: executable,
      headless: true,
      // Puppeteer disables history caching even when the browser supports it.
      ignoreDefaultArgs: routes ? ["--disable-back-forward-cache"] : [],
      args: [
        "--no-sandbox",
        "--ignore-gpu-blocklist",
        ...(both_backends || backend
          ? [
              "--enable-features=Vulkan", "--use-angle=vulkan", "--use-vulkan=native",
              backend === "webgl2" ? "--disable-features=WebGPUService" : "--enable-unsafe-webgpu",
            ]
          : ["--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--disable-features=WebGPUService"]),
        "--force-device-scale-factor=1",
      ],
    });

const STEPS = [
  "initial",
  "text",
  "outside_class",
  "outside_style",
  "add_node",
  "change_effect",
  "remove_node",
  "intensity",
  "nested_text",
  "scroll",
  "unclip",
  "replace_page",
  "hide",
  "show",
  "lose_gpu",
  "refresh_api",
  "text_again",
  "dispose_api",
  "after_dispose",
];

async function open(name, reduced, on_page_error) {
  const page = await browser.newPage();
  const logs = [];

  page.on("console", (message) => logs.push(message.text()));
  page.on("pageerror", on_page_error ?? ((error) => logs.push(`PAGEERROR ${error.message}`)));
  await page.setViewport({ width: 900, height: 700, deviceScaleFactor: 1 });
  await page.emulateMediaFeatures([
    {
      name: "prefers-reduced-motion",
      value: reduced ? "reduce" : "no-preference",
    },
  ]);
  await page.goto(`http://127.0.0.1:${server.port}/${name}/`, { waitUntil: "load" });
  await page.waitForFunction(() =>
    window.__ready === true && document.querySelectorAll(".folly-gpu-presenter").length === 6,
    { timeout: 20000 },
  );

  if (backend) {
    const actual = await page.$eval(".folly-gpu-canvas", (canvas) => canvas.dataset.follyRenderer);

    if (actual !== backend) throw new Error(`Requested ${backend}, got ${actual}`);
  }

  return { page, logs };
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const median = (values) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const warnings = (logs) =>
  logs.filter((line) => /error|warn|unavailable/i.test(line)).slice(0, 4);

async function run_steps(name, reduced) {
  let page_error = false;
  const { page, logs } = await open(name, reduced, (error) => {
    page_error = true;
    console.error(`  ${name} PAGEERROR`, error);
  });
  const steps = {};

  for (const step of STEPS) {
    steps[step] = await page.evaluate(
      (step_name, ms) => window.__step(step_name, ms),
      step,
      settle,
    );
  }

  await page.close();

  return { steps, logs, page_error };
}

// With motion the pictures and the copy count depend on the clock.
const comparable = (steps, reduced) =>
  JSON.parse(
    JSON.stringify(steps, (key, value) =>
      (!reduced && (key === "pixels" || key === "copies")) ||
      (!with_counters && key === "counts")
        ? undefined
        : value,
    ),
  );

async function compare_steps(reduced) {
  const old_run = await run_steps("before", reduced);
  const new_run = await run_steps("after", reduced);
  const left = comparable(old_run.steps, reduced);
  const right = comparable(new_run.steps, reduced);
  const same = JSON.stringify(left) === JSON.stringify(right);
  const page_error = old_run.page_error || new_run.page_error;
  const motion = reduced ? "reduced motion" : "full motion";

  console.log(`${motion}: ${same ? "identical" : "DIFFERENT"}${page_error ? " (FAILED: page error)" : ""}`);
  for (const step of ["initial", "lose_gpu", "refresh_api", "dispose_api"]) {
    const brief = ({ steps }) =>
      `${steps[step].renderer}, ${steps[step].presenters} effects`;
    console.log(`  after ${step}: ${brief(old_run)} | ${brief(new_run)}`);
  }
  for (const step of STEPS) {
    for (const key of Object.keys(left[step])) {
      const a = JSON.stringify(left[step][key]);
      const b = JSON.stringify(right[step][key]);
      if (a !== b)
        console.log(`  ${step}/${key}\n    before ${a}\n    after  ${b}`);
    }
  }
  for (const [name, run] of [
    ["before", old_run],
    ["after", new_run],
  ]) {
    const messages = warnings(run.logs);

    if (messages.length) console.log(`  ${name} console:`, messages);
  }

  return same && !page_error;
}

async function count_stale(name) {
  const { page } = await open(name, true);
  await pause(1500);
  const stale = await page.evaluate(
    (rounds, ms) => window.__stale(rounds, ms),
    stale_rounds,
    settle,
  );
  await page.close();
  console.log(`stale ${name}: ${stale} of ${stale_rounds} rounds`);
}

async function bench(name) {
  const { page, logs } = await open(name, false);
  const first = await page.evaluate(() => window.__snapshot());
  const idle_gap = await page.evaluate(() => window.__idle_gap());
  const rounds = await page.evaluate(
    (count) => window.__bench(count),
    bench_rounds,
  );
  await page.close();
  const gaps = rounds.map((round) => round.max_gap);
  console.log(
    `bench ${name}: ${first.renderer}, ${first.presenters} effects, ` +
      `settled in ${median(rounds.map((round) => round.settle_ms)).toFixed(1)} ms, ` +
      `frame gap ${median(gaps).toFixed(1)} ms (worst ${Math.max(...gaps).toFixed(1)}, idle ${idle_gap.toFixed(1)})`,
  );
  if (warnings(logs).length) console.log("  console:", warnings(logs));
}

let failed = false;
let adapter;
try {
  const requested = both_backends ? "webgpu + webgl2" : backend ?? (browser_url ? "auto" : "webgl2");

  const hardware = backend || window_directory || standalone;
  if (catalogue || hardware) {
    // Brave masks adapter names in page scripts. Ask Chromium itself.
    const session = await browser.target().createCDPSession();
    const { gpu } = await session.send("SystemInfo.getInfo");
    await session.detach();
    adapter = gpu.auxAttributes?.glRenderer ?? gpu.devices.map((d) => d.deviceString).join(", ");
    console.log(`${await browser.version()}: requested ${requested}, adapter ${adapter}`);

    if (hardware && (!adapter.trim() || /swiftshader|llvmpipe|lavapipe|softpipe|software/i.test(adapter)))
      throw new Error(`Not hardware: ${adapter}`);
  }

  if (burn) {
    await check_burn(browser, `http://127.0.0.1:${server.port}/after/`, burn_directory, adapter);
  } else if (zones) {
    const url = `http://127.0.0.1:${server.port}/after/`;
    await check_zones(browser, url, zone_pages);
    await check_zone_edges(browser, url);
  } else if (atlas) {
    await check_atlas(browser, `http://127.0.0.1:${server.port}/after/`, option("atlas"));
  } else if (routes) {
    await check_routes(browser, `http://127.0.0.1:${server.port}/after/`, rounds);
  } else if (catalogue) {
    await compare_catalogue(browser, `http://127.0.0.1:${server.port}`, modes, requested);
  } else if (shared_directory) {
    await check_shared_page(browser, `http://127.0.0.1:${server.port}/after/`, shared_directory);
  } else if (window_directory) {
    await check_windows(browser, `http://127.0.0.1:${server.port}/after/`, window_directory);
  } else if (scene_directory) {
    await compare_scenes(browser, `http://127.0.0.1:${server.port}`, scene_directory);
  } else if (stale_rounds > 0) {
    for (const name of ["before", "after"]) await count_stale(name);
  } else if (bench_rounds > 0) {
    // Two passes for each tree show the spread of the numbers.
    for (const name of ["before", "after", "before", "after"]) await bench(name);
  } else {
    for (const mode of modes)
      failed = !(await compare_steps(mode === "reduced")) || failed;
  }
} finally {
  if (browser_url) browser.disconnect();
  else await browser.close();
  server.stop(true);
  rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
