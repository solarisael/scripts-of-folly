// Times the first approach to one Whisper phrase in a real browser.
//
// bun run gpu:whisper --before <revision or directory> [--after <directory>]
//
// The script builds one page from each tree and serves both. A walk loads the
// page, waits, presses End, and waits until the phrase at the bottom shows.
// Each walk starts a new browser with a new profile and shader cache.
// There are four walks of the same phrase:
//   native text      No effect: the cost of the page and of the probes.
//   archived, cold   The `--before` tree opens its program on the approach.
//   archived, presented before the scroll
//                    The same phrase also shows at the top of the page, so the
//                    program is ready. The startup phase holds that work.
//   candidate, cold  The `--after` tree: this repository by default. It gives
//                    a phrase with only Whisper its own program.
//
// A walk records the backend that Folly opened, the shader text that Folly
// compiled, the time from the End key to the first canvas of the phrase, and
// for each phase (startup, scroll, steady):
//   frame gap    The longest time between two animation frames.
//   input delay  The longest time from the timestamp of a key to its handler.
//   key press    The longest round trip of a key from this script. It holds
//                protocol time too: compare it with the native walk.
// With reduced motion Folly draws a settled frame at time 0. Then the three
// drawn walks must agree within one step per 8-bit colour channel.
//
// The script fails when a phrase does not get its GPU canvas, when the canvas
// shows no ink, when the walks use different backends, when the candidate
// does not compile less shader text than the archive, and when a picture
// differs. A failed walk stays in the report with its cause.
//
// The browser:
//   --executable <path>  A Chromium browser to start, headless, with software
//                        WebGL2. The default is CHROME_PATH.
//   --firefox [path]     Start Firefox over WebDriver BiDi, with the graphics
//                        that it selects. The path comes from this option,
//                        from --executable, or from FIREFOX_PATH.
//   --headed             Show the browser window.
//   --backend <name>     Request webgl2 or webgpu. Use native Vulkan on
//                        Chromium. Fail if Folly selects another backend.
//
// Other options:
//   --motion <list>      "reduced", "full", or both. The default is both.
//   --walks <count>      Repeat each walk. The report then gives the median
//                        and the worst value. The default is 1.
//   --reverse            Walk in the opposite order.
//   --idle <ms>          The wait between startup and the End key. The
//                        default is 1000. Use 0 to scroll immediately.
//   --settle <ms>        The length of the steady phase. The default is 1000.
//   --timeout <ms>       The limit of each wait. The default is 30000.
//   --port <number>      The port of the page server. The default is 4399.
//   --out <directory>    Save report.json and the screenshots.

import { createHash } from "node:crypto";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import puppeteer from "puppeteer-core";
import { PNG } from "pngjs";

const here = import.meta.dir;
const repository = resolve(here, "..");
const flag = (name) => process.argv.includes(`--${name}`);
const option = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);

  return index < 0 ? fallback : process.argv[index + 1];
};

function usage(message) {
  console.error(message);
  process.exit(2);
}

const before = option("before", null);

if (!before) usage("gpu:whisper needs --before <revision or directory>.");

const firefox = flag("firefox");
const backend = option("backend", null);

if (backend !== null && !["webgl2", "webgpu"].includes(backend))
  usage("--backend takes webgl2 or webgpu.");

// `--firefox` can carry the path itself.
const named = option("firefox", undefined);
const executable = named && !named.startsWith("--")
  ? named
  : option("executable", firefox ? process.env.FIREFOX_PATH : process.env.CHROME_PATH);

if (!executable) usage("gpu:whisper needs --executable <path>.");

const modes = option("motion", "reduced,full").split(",");

if (modes.some((mode) => mode !== "reduced" && mode !== "full"))
  usage('--motion takes "reduced", "full", or both.');

const rounds = Number(option("walks", "1"));

if (!Number.isInteger(rounds) || rounds < 1) usage("--walks takes a count of 1 or more.");

const idle = Number(option("idle", "1000"));
const settle = Number(option("settle", "1000"));
const timeout = Number(option("timeout", "30000"));
const port = Number(option("port", "4399"));
const out = option("out", null);
const headless = !flag("headed");
const after = resolve(option("after", repository));

if (![idle, settle, timeout].every(Number.isFinite) || idle < 0 || settle < 0 || timeout <= 0)
  usage("Use non-negative delays and a positive timeout in milliseconds.");

// `page` is the case that the page sets up. `tree` is the build that serves it.
const WALKS = [
  { id: "native", label: "native text", tree: "before", page: "native" },
  { id: "archived-cold", label: "archived, cold", tree: "before", page: "cold" },
  {
    id: "archived-ready", label: "archived, presented before the scroll",
    tree: "before", page: "ready",
  },
  { id: "candidate-cold", label: "candidate, cold", tree: "after", page: "cold" },
];
const order = flag("reverse") ? WALKS.toReversed() : WALKS;
const PHASES = ["startup", "scroll", "steady"];
// The pause between two probe keys.
const PROBE_MS = 40;
// A screenshot with no more lit pixels than this shows no phrase.
const MIN_INK = 40;

const work = mkdtempSync(join(tmpdir(), "folly-whisper-"));
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

// The archived tree needs its sources and the packages. A directory with
// packages serves as it is. A directory without them, and a revision, become
// a copy with the packages of the candidate. Only a revision needs git.
async function archived_tree(source) {
  const directory = existsSync(source) && statSync(source).isDirectory();

  if (directory && existsSync(join(source, "node_modules"))) return resolve(source);

  const target = join(work, "before");
  mkdirSync(target);

  if (directory) {
    cpSync(join(source, "src"), join(target, "src"), { recursive: true });
  } else {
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
      throw new Error(`"${source}" is not a directory, and git has no such revision.`);
  }

  symlinkSync(join(after, "node_modules"), join(target, "node_modules"));

  return target;
}

async function build_page(name, tree) {
  const source = join(work, `page-${name}`);
  const html = readFileSync(join(here, "gpu_compare", "whisper.html"), "utf8");
  const script = readFileSync(join(here, "gpu_compare", "whisper_page.js"), "utf8");

  mkdirSync(source);
  writeFileSync(join(source, "index.html"), html);
  writeFileSync(join(source, "main.js"), script.replaceAll("__REPO__", tree));

  const result = await Bun.build({
    entrypoints: [join(source, "index.html")],
    outdir: join(work, `dist-${name}`),
  });

  if (!result.success) {
    console.error(result.logs);
    throw new Error(`The page of the ${name} tree does not build.`);
  }
}

// A cold walk needs a new browser: the program cache of a running browser
// outlives its pages. Puppeteer gives each browser a new profile.
function launch(reduced) {
  // Mesa and the NVIDIA driver keep compiled shaders outside the profile.
  // This moves only their cache directory. It changes no driver setting.
  const cache = mkdtempSync(join(work, "shaders-"));
  const env = {
    ...process.env,
    MESA_SHADER_CACHE_DIR: cache,
    __GL_SHADER_DISK_CACHE_PATH: cache,
  };

  if (firefox) {
    return puppeteer.launch({
      browser: "firefox",
      // BiDi setViewport can wait forever on an unmanaged X display.
      defaultViewport: null,
      args: ["--width=940", "--height=820"],
      protocolTimeout: timeout,
      executablePath: executable,
      headless,
      env,
      extraPrefsFirefox: {
        // Firefox BiDi has no media emulation. The profile sets the motion.
        "ui.prefersReducedMotion": reduced ? 1 : 0,
        "layout.css.devPixelsPerPx": "1.0",
        "webgl.sanitize-unmasked-renderer": false,
        ...(backend && { "dom.webgpu.enabled": backend === "webgpu" }),
      },
    });
  }

  return puppeteer.launch({
    executablePath: executable,
    headless,
    env,
    args: [
      "--ignore-gpu-blocklist",
      ...(backend ? [
        "--enable-features=Vulkan", "--use-angle=vulkan", "--use-vulkan=native",
        backend === "webgpu" ? "--enable-unsafe-webgpu" : "--disable-features=WebGPUService",
      ] : ["--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--disable-features=WebGPUService"]),
      "--force-device-scale-factor=1",
    ],
  });
}

// Brave randomizes the renderer string that a page reads. Ask the browser.
async function chromium_adapter(browser) {
  try {
    const session = await browser.target().createCDPSession();
    const { gpu } = await session.send("SystemInfo.getInfo");

    return gpu.auxAttributes?.glRenderer ??
      gpu.devices.map((device) => `${device.vendorString} ${device.deviceString}`.trim()).join("; ");
  } catch (error) {
    // The name of the adapter is a label. Its loss does not void a walk.
    return `unknown (${error.message})`;
  }
}

function read_picture(png, result) {
  const { width, height, data } = PNG.sync.read(Buffer.from(png));
  result.picture = createHash("sha256").update(data).digest("hex");
  result.dimensions = [width, height];
  result.ink = 0;

  for (let i = 0; i < data.length; i += 4) {
    if (Math.max(data[i], data[i + 1], data[i + 2]) > 48) result.ink++;
  }

  if (result.mode === "reduced" && result.id !== "native") {
    writeFileSync(join(work, result.picture), data);
  }
}

// Even the two archived controls can differ by one 8-bit step in the fog.
// Count and report those samples. A larger difference fails at any position.
function compare_picture(reference, walk) {
  if (walk.dimensions.join() !== reference.dimensions.join()) return "image dimensions changed";
  if (walk.picture === reference.picture) return null;

  const expected = readFileSync(join(work, reference.picture));
  const actual = readFileSync(join(work, walk.picture));
  let changed = 0;
  let max = 0;

  for (let i = 0; i < expected.length; i++) {
    const delta = Math.abs(actual[i] - expected[i]);
    if (delta) changed++;
    max = Math.max(max, delta);
  }

  walk.difference = { changed, max };
  console.log(`  ${walk.label}: ${changed} channel differences, maximum ${max}/255`);

  return max > 1 ? `maximum difference ${max}/255` : null;
}

// What a finished walk must show. The ready attribute alone also passes with
// an empty canvas, so the screenshot must hold ink. While the attribute is
// set, the native ink is transparent: the ink is then the GPU canvas.
function fault(walk) {
  if (walk.reduced !== (walk.mode === "reduced"))
    return `the browser did not apply ${walk.mode} motion`;
  if (!(walk.ink > MIN_INK)) return `the picture shows no phrase: ${walk.ink} lit pixels`;
  if (walk.id === "native")
    return walk.backend ? `native text opened the ${walk.backend} backend` : null;
  if (!walk.backend) return "Folly opened no GPU backend";
  if (backend && walk.backend !== backend) return `requested ${backend}, got ${walk.backend}`;
  if (!walk.shader) return "no shader compilation was observed";
  if (walk.page === "cold" && walk.marks.compiled !== 0) return "cold program started before scroll";
  if (walk.page === "ready" && !walk.marks.compiled) return "program was not ready before scroll";
  if (!walk.presented) return "the GPU canvas of the phrase did not stay";

  return null;
}

// One walk in a new browser. The result keeps a failed walk and its cause.
async function walk(entry, mode, round, origin) {
  const reduced = mode === "reduced";
  const result = { ...entry, mode, round, failure: null, console: [] };
  const presses = { startup: 0, scroll: 0, steady: 0 };
  let browser;

  try {
    browser = await launch(reduced);
    result.browser = await browser.version();

    const page = await browser.newPage();

    page.on("console", (message) => {
      if (["warn", "error"].includes(message.type())) result.console.push(message.text());
    });
    page.on("pageerror", (error) => result.console.push(`PAGEERROR ${error.message}`));
    if (!firefox) {
      await page.setViewport({ width: 900, height: 700, deviceScaleFactor: 1 });
      await page.emulateMediaFeatures([
        { name: "prefers-reduced-motion", value: reduced ? "reduce" : "no-preference" },
      ]);
    }

    await page.bringToFront();
    await page.goto(`${origin}/${entry.tree}/?case=${entry.page}`, {
      waitUntil: "domcontentloaded",
    });

    const state = () => page.evaluate(() => window.__whisper?.state());
    const press = async (key, phase) => {
      const start = performance.now();

      await page.keyboard.press(key);
      presses[phase] = Math.max(presses[phase], performance.now() - start);
    };
    // Presses Shift at a steady pace until `done`. A key waits for the main
    // thread of the page, so each press samples the input delay of its phase.
    const probe = async (phase, done, limit = timeout) => {
      const deadline = performance.now() + limit;

      for (;;) {
        await press("Shift", phase);

        const now = await state();

        if (now && done(now)) return true;
        if (performance.now() > deadline) return false;

        await pause(PROBE_MS);
      }
    };
    const hold = (phase, ms) => {
      const end = performance.now() + ms;

      return probe(phase, () => performance.now() >= end, Infinity);
    };
    const steps = async () => {
      if (!(await probe("startup", (now) => now.started))) {
        return entry.page === "ready"
          ? "no GPU presentation of the phrase at the top during startup"
          : "the page did not settle";
      }

      await hold("startup", idle);
      await press("End", "scroll");

      if (!(await probe("scroll", (now) => now.phase === "steady"))) {
        return (await state()).arrived
          ? "no GPU presentation of the phrase"
          : "the End key did not bring the phrase into view";
      }

      await hold("steady", settle);

      return null;
    };

    result.failure = await steps();

    const clip = await page.evaluate(() => window.__whisper?.clip());

    if (!clip) {
      result.failure = "the page did not start";
      return result;
    }

    // The picture comes first: the record then tells whether the canvas of
    // the phrase was still there when the browser took it.
    const png = await page.screenshot({ clip, captureBeyondViewport: false });
    const { phases, adapter, ...record } = await page.evaluate(() => window.__whisper.record());

    Object.assign(result, record);
    read_picture(png, result);
    result.adapter = firefox ? adapter : await chromium_adapter(browser);
    result.phases = {};

    for (const phase of PHASES) {
      result.phases[phase] = {
        gap: phases[phase].gap,
        input: phases[phase].delay,
        press: presses[phase],
      };
    }

    if (out) writeFileSync(join(out, `${mode}-${entry.id}-${round}.png`), png);

    result.failure ??= fault(result);
  } catch (error) {
    result.failure = `the walk stopped: ${error.message}`;
  } finally {
    try {
      await browser?.close();
    } catch (error) {
      result.failure ??= `browser cleanup failed: ${error.message}`;
    }
  }

  return result;
}

// The checks across the walks of one motion mode.
function problems_of(mode, walks) {
  const problems = walks
    .filter((walk) => walk.failure)
    .map((walk) => `${walk.label}, walk ${walk.round}: ${walk.failure}`);
  const good = (id) => walks.filter((walk) => walk.id === id && !walk.failure);
  const drawn = walks.filter((walk) => walk.id !== "native" && !walk.failure);
  const backends = [...new Set(drawn.map((walk) => walk.backend))];

  if (backends.length > 1)
    problems.push(`the walks used different backends: ${backends.join(", ")}`);

  const viewports = new Set(walks.filter((walk) => !walk.failure).map((walk) => walk.viewport.join()));

  if (viewports.size > 1) problems.push("viewport or pixel ratio changed between walks");

  const [archived] = good("archived-cold");

  // The list already holds the failure of the archived walk.
  if (!archived) return problems;

  for (const walk of good("candidate-cold")) {
    if (!(walk.shader < archived.shader)) {
      problems.push(
        `${walk.label}, walk ${walk.round}: not a smaller program: ` +
          `${walk.shader} characters of shader text, archived ${archived.shader}`,
      );
    }
  }

  // With motion the pictures depend on the clock.
  if (mode !== "reduced") return problems;

  for (const walk of drawn) {
    const problem = compare_picture(archived, walk);

    if (problem) problems.push(`${walk.label}, walk ${walk.round}: ${problem}`);
  }

  return problems;
}

const median = (values) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
// One value, or the median and the worst value of several walks.
const spread = (values) =>
  values.length > 1
    ? `${median(values).toFixed(1)} (worst ${Math.max(...values).toFixed(1)})`
    : values[0].toFixed(1);

function report(mode, walks) {
  console.log(`\n${mode} motion`);

  for (const { id, label } of WALKS) {
    const good = walks.filter((walk) => walk.id === id && !walk.failure);

    console.log(`  ${label}: ${good.length} of ${rounds} walks`);

    if (!good.length) continue;

    const [first] = good;

    console.log(
      `    backend ${first.backend ?? "none"}, level ${first.level ?? "none"}, ` +
        `${first.shader} characters of shader text (${first.marks.compiled} before the End key)`,
    );

    for (const phase of PHASES) {
      const of = (key) => spread(good.map((walk) => walk.phases[phase][key]));

      console.log(
        `    ${phase.padEnd(7)} frame gap ${of("gap")} ms, input delay ${of("input")} ms, ` +
          `key press ${of("press")} ms`,
      );
    }

    if (first.marks.warm !== undefined) {
      const times = good.map((walk) => walk.marks.warm);

      console.log(`    first canvas at the top ${spread(times)} ms after the navigation`);
    }

    if (id !== "native") {
      const times = good.map((walk) => walk.marks.presented - walk.marks.input);

      console.log(`    first canvas of the phrase ${spread(times)} ms after the End key`);
    }

    console.log(`    picture ${first.picture.slice(0, 16)}, ${first.ink} lit pixels`);
  }

  const problems = problems_of(mode, walks);

  if (!problems.length) {
    console.log(
      "  passed: GPU canvases with ink, one backend, a smaller candidate program, " +
        (mode === "reduced" ? "pictures within 1/255" : "no picture check with motion"),
    );
  }

  for (const problem of problems) console.log(`  FAILED ${problem}`);
  for (const walk of walks) {
    if (walk.failure && walk.console.length)
      console.log(`  console of ${walk.label}, walk ${walk.round}:`, walk.console.slice(0, 4));
  }

  return problems;
}

let server;
let failed = true;

try {
  const trees = { before: await archived_tree(before), after };

  for (const [name, tree] of Object.entries(trees)) await build_page(name, tree);

  server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    async fetch(request) {
      const [, name, ...rest] = new URL(request.url).pathname.split("/");
      const file = Bun.file(join(work, `dist-${name}`, rest.join("/") || "index.html"));

      return (await file.exists())
        ? new Response(file)
        : new Response("not found", { status: 404 });
    },
  });

  if (out) mkdirSync(out, { recursive: true });

  const walks = [];

  // Each round takes every walk once, so that drift of the machine reaches all.
  for (const mode of modes) {
    for (let round = 1; round <= rounds; round += 1) {
      for (const entry of order) {
        const result = await walk(entry, mode, round, `http://127.0.0.1:${server.port}`);

        walks.push(result);
        console.log(`${mode} motion, walk ${round}, ${entry.label}: ${result.failure ?? "done"}`);
      }
    }
  }

  console.log(`\nbefore ${trees.before}\nafter  ${after}`);
  console.log(
    `browser ${walks.find((walk) => walk.browser)?.browser ?? "did not start"}, ` +
      `adapter ${walks.find((walk) => walk.adapter)?.adapter ?? "not reported"}`,
  );

  const problems = modes.flatMap((mode) =>
    report(mode, walks.filter((walk) => walk.mode === mode)),
  );

  if (out) {
    writeFileSync(
      join(out, "report.json"),
      JSON.stringify({ before: trees.before, after, executable, problems, walks }, null, 2),
    );
  }

  failed = problems.length > 0;
} finally {
  server?.stop(true);
  rmSync(work, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
