import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// The static control has the same native ink, layout and CSS. Only the built
// module is absent. Keep the race and fault doors outside the hinted root.
export const zones_html = `<!doctype html>
<meta charset="utf-8"><title>Crossing __ZONE__</title><link rel="icon" href="data:,">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body { margin: 24px; background: #080c12; color: #efefef; font: 18px Georgia, serif; }
  a { display: inline-block; color: #94eaff; padding: 12px; }
  main { width: min(600px, 100%); }
  #atlas { max-width: 100%; }
</style>
<nav>${["a", "b", "c", "d", "fail", "drop", "recover"].map((name) =>
  `<a id="${name}" href="/after/${name === "recover" ? 26 : name}/">${name}</a>`).join("")}</nav>
<main data-zone="__ZONE__">
  <p style="margin:40px;font:26px/1.3 monospace"><span id="ink" class="fx-chroma" style="color:#64e4ff">Zone __ZONE__</span></p>
  <article id="plaque" class="sol__block_fx_plaque">Crossing __ZONE__</article>
  <canvas id="atlas" width="420" height="180" style="display:block;width:420px;height:180px"></canvas>
  __NEXT__
</main>
<script type="module" src="./main.js"></script>`;

const delays = { a: 1400, b: 1050, c: 700, d: 150 };
const zone_path = /^\/after\/([1-9]|1\d|2[0-6]|[abcd]|adjacent|fail|drop|malformed)\/$/;

function response(body, type) {
  const headers = {
    "Content-Type": type, "Cache-Control": "no-store",
    "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp",
  };

  if (type.startsWith("image/")) return new Response(body, { headers });
  headers["Content-Encoding"] = "gzip";
  return new Response(Bun.gzipSync(body), { headers });
}

// Delay even the module request, not just evaluation. The browser can paint
// the native page while all of the enhancement code is still on the server.
function after_paint(_, src) {
  return `<script>
    new PerformanceObserver((list, observer) => {
      if (!list.getEntriesByName("first-contentful-paint").length) return;
      observer.disconnect();
      import(${JSON.stringify(src)});
    }).observe({ type: "paint", buffered: true });
  </script>`;
}

export function zone_server(directory) {
  const built = readFileSync(join(directory, "index.html"), "utf8");
  const module = /<script\b[^>]*\bsrc=["']?([^"'\s>]+)[^>]*><\/script>/i;
  const template = built.replace(module, after_paint);
  const baseline = built.replace(module, "");
  assert.notEqual(template, built, "Missing zone module entry");
  const assets = new Map(), requests = [], pending = [], finished = [];

  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (name !== "index.html") assets.set(`/after/${name}`, response(readFileSync(path), Bun.file(path).type));
  }

  async function serve(url) {
    const zone = zone_path.exec(url.pathname)?.[1];
    if (!zone) return assets.get(url.pathname)?.clone() ?? new Response("Missing asset", { status: 404 });
    requests.push(zone);

    if (zone === "fail") return new Response("Failed crossing", { status: 500 });
    if (zone === "malformed") return response("<!doctype html><p>No zone</p>", "text/html; charset=utf-8");
    // Send a real response to /drop/; CDP resets it at the incoming headers.
    if (delays[zone]) {
      const done = Bun.sleep(delays[zone]).then(() => finished.push(zone));
      pending.push(done);
      await done;
    }

    const next = Number(zone) < 26 ? `<a id="next" href="/after/${Number(zone) + 1}/">Next</a>` : "";
    const html = url.searchParams.has("baseline") ? baseline : template;
    return response(html.replaceAll("__ZONE__", zone).replace("__NEXT__", next), "text/html; charset=utf-8");
  }

  return { serve, requests, pending, finished };
}

// Install before any module, but never advance the paint/idle gates. Compare
// browser resource timestamps with actual paints and native idle callbacks.
function instrument(save_data) {
  // Brave can omit NetworkInformation. Supply only the connection event
  // source in this controlled fixture; requests and cancellations are real.
  if (!navigator.connection) Object.defineProperty(navigator, "connection", { value: new EventTarget() });
  if (save_data) Object.defineProperty(navigator.connection, "saveData", { value: true });
  const schedule = window.requestIdleCallback;

  window.idles = [];
  window.roots = [];

  window.requestIdleCallback = (callback, options) => schedule.call(window, (deadline) => {
    if (!deadline.didTimeout) window.idles.push(performance.now());
    callback(deadline);
  }, options);

  new PerformanceObserver((list) => {
    window.lcp = list.getEntries().at(-1).startTime;
  }).observe({ type: "largest-contentful-paint", buffered: true });
}

function timing() {
  const entries = (type) => performance.getEntriesByType(type);
  const paint = (name) => entries("paint").find((entry) => entry.name === name)?.startTime;
  const fp = paint("first-paint"), fcp = paint("first-contentful-paint");
  const idle = window.idles.find((time) => time >= fp);
  const hints = [];

  let native = entries("navigation")[0].transferSize;
  let late = 0, speculative = 0, module_start;
  for (const { name, transferSize, startTime } of entries("resource")) {
    const path = new URL(name).pathname;

    if (path.endsWith(".js")) module_start ??= startTime;
    if (path.startsWith("/after/") && path.endsWith("/")) {
      hints.push(startTime);
      speculative += transferSize;
    } else if (startTime < fcp) native += transferSize;
    else late += transferSize;
  }

  return { native, late, speculative, module_start, fp, fcp, lcp: window.lcp, idle, hints,
    scripts: document.scripts.length, visible: document.querySelector("#ink").offsetHeight > 0,
    isolated: crossOriginIsolated, save_data: Boolean(navigator.connection.saveData) };
}

async function cold(page, kind, server) {
  await page.waitForFunction(() => window.lcp > 0);
  const { native, late, speculative, module_start, fp, fcp, lcp, idle, hints,
    isolated, scripts, visible, save_data } = await page.evaluate(timing);
  const streaming = kind === "walk" || kind === "mobile";

  assert(isolated && visible && native > 0 && fp > 0 && fcp > 0 && lcp >= fcp, `Cold ${kind} metrics missing`);
  assert.equal(save_data, kind === "saver");
  assert.equal(scripts > 0, kind !== "baseline");
  if (scripts) assert(module_start >= fcp && late > 0, JSON.stringify({ module_start, fcp, late }));

  assert.equal(hints.length, streaming ? 2 : 0);
  assert.deepEqual([...server.requests].sort(), streaming ? ["1", "2", "adjacent"] : ["1"]);

  if (streaming) {
    assert(idle >= fp && Math.min(...hints) >= idle, JSON.stringify({ fp, idle, hints }));
  }

  return { requested_before_FCP_KB: native / 1000, after_FCP_KB: late / 1000, speculative_KB: speculative / 1000,
    total_KB: (native + late + speculative) / 1000, module_ms: module_start, FCP_ms: fcp, LCP_ms: lcp, paint_ms: fp, idle_ms: idle,
    first_hint_ms: streaming ? Math.min(...hints) : undefined, speculative: hints.length,
    before_paint_or_idle: hints.filter((start) => start < fp || start < idle).length };
}

const run = (page, method) => page.evaluate((name) => window.__zones[name](), method);

function pixels(counts) {
  for (const surface of ["text", "window", "atlas"]) assert(counts[surface] > 0, `Blank ${surface}`);
}

async function ready(page, backend, zone) {
  await page.waitForFunction((id) => window.__zones?.snapshot().zone === id, { timeout: 10000 }, zone);
  const state = await run(page, "ready");

  assert.equal(new URL(page.url()).pathname, `/after/${zone}/`);
  assert.equal(state.zone, zone);
  assert.equal(state.backend, backend);

  assert.equal(state.devices, 1, "Device reopened");
  assert.equal(state.renderer, 1);
  assert.equal(state.canvases, 3);

  assert.equal(state.warm_frames, 0);
  assert(state.warm_uploads >= state.prepared.length, "Missing GPU badge upload");
  assert(state.resources > 0 && state.frames > 0 && state.uploads > 0);
  pixels(state.pixels);

  return state;
}

async function rest(page) {
  const { before, after } = await run(page, "idle");
  for (const key of ["frames", "uploads", "submits"]) assert.equal(after[key], before[key], `${key} at rest`);
  assert.equal(after.raf + after.timers + after.idle_tasks, 0, "Work survived rest");
  return { idle_frames: after.frames - before.frames, idle_uploads: after.uploads - before.uploads };
}

// A parked count alone cannot disprove a second list retaining old DOM trees.
// Keep only weak references in the page and force collection at checkpoints.
async function retained(page, cdp, zone) {
  await cdp.send("HeapProfiler.collectGarbage");

  const live = await page.evaluate(() => window.roots.flatMap((ref) => {
    const root = ref.deref();
    return root ? [root.dataset.zone] : [];
  }));

  assert.deepEqual(live, [zone - 3, zone - 2, zone - 1, zone].map(String), "Wrong live roots after GC");
  return live.length;
}

function residency(state, n) {
  const parked = Math.min(3, n - 1);
  const prepared = state.prepared.length - state.retired.length;

  assert.equal(state.parked, parked);
  assert.equal(state.warm, 2);
  assert.equal(prepared, 2 + Math.min(n - 1, 4)); // Initial HTML has no prepared asset.
  assert.equal(state.leases, 1 + prepared);

  assert.equal(state.used.length, n - 1);

  if (n > 1) assert.equal(state.used.at(-1), String(n));
  if (n > 5) assert.equal(state.retired.at(-1), String(n - 4));
  assert.deepEqual(state.errors, []);
}

async function walk(page, cdp, backend, first) {
  let state = first;
  const peak = {}, steady = [];

  for (let n = 1; n <= 25; n++) {
    if (n > 1) {
      await page.click("#next");
      state = await ready(page, backend, String(n));
    }

    residency(state, n);
    await page.evaluate(() => { window.roots.push(new WeakRef(document.querySelector("main"))); });
    if (n % 5 === 0) peak.live_roots = await retained(page, cdp, n);
    if (n >= 6) {
      steady.push(state.resources);
      assert.equal(state.total_canvases, first.total_canvases, "Leaked DOM canvas");
      assert.equal(state.observers, first.observers, "Leaked observer");
    }

    for (const key of ["parked", "warm", "leases", "resources", "total_canvases", "observers"])
      peak[key] = Math.max(peak[key] ?? 0, state[key]);
  }

  assert.deepEqual(state.changes, Array.from({ length: 25 }, (_, i) => String(i + 1)));
  assert.deepEqual(state.retired, Array.from({ length: 20 }, (_, i) => String(i + 2)));
  assert(Math.max(...steady) - Math.min(...steady) <= 4, `Growing GPU pool: ${steady}`);
  await rest(page);

  return { zones: state.changes.length, adapter: state.adapter, device_reboots: state.devices - 1,
    peak, GPU_range: [Math.min(...steady), Math.max(...steady)], prepared_used: state.used.length,
    evicted: state.retired.length, warm_frames: state.warm_frames, blank_canvases: 0 };
}

async function history_mash(page, backend, server) {
  const requests = server.requests.length;
  const jumps = [24, 23, 22, 23, 24, 25, 24, 23, 22, 23, 24, 25];
  let current = 25;

  for (const n of jumps) {
    if (n < current) await page.goBack();
    else await page.goForward();
    current = n;

    await page.waitForFunction((index) => window.roots[index - 1].deref() === document.querySelector("main"),
      { timeout: 5000 }, n);
  }

  const state = await ready(page, backend, "25");
  assert.deepEqual(state.pops.map((pop) => pop.zone), jumps.map(String));
  assert.deepEqual(state.errors, []);
  assert.equal(server.requests.length, requests, "History refetched a parked zone");

  for (const pop of state.pops) {
    assert(pop.ms >= 0 && pop.ms < 5, `Slow popstate: ${JSON.stringify(pop)}`);
    assert(pop.same, `Recreated parked root for ${pop.zone}`);
    pixels(pop.pixels);
  }
  const idle = await rest(page);

  return { jumps: jumps.length, max_recall_ms: Math.max(...state.pops.map((pop) => pop.ms)),
    max_with_readback_ms: Math.max(...state.pops.map((pop) => pop.checked_ms)), ...idle };
}

async function slam(page, backend, server) {
  const aborted = [];
  function record_abort(request) {
    if (request.failure().errorText === "net::ERR_ABORTED") aborted.push(new URL(request.url()).pathname.split("/")[2]);
  }
  page.on("requestfailed", record_abort);

  for (const id of ["a", "b", "c", "d"]) await page.click(`#${id}`);
  await page.waitForFunction(() => window.__zones.snapshot().zone === "d");
  await Promise.all(server.pending);
  const state = await ready(page, backend, "d");
  page.off("requestfailed", record_abort);

  assert.deepEqual(server.requests, ["1", "a", "b", "c", "d"]);
  assert.deepEqual(server.finished, ["d", "c", "b", "a"]);
  assert.deepEqual(aborted.sort(), ["a", "b", "c"]);
  assert.deepEqual(state.aborts, ["a", "b", "c"]);

  assert.deepEqual(state.changes, ["1", "d"]);
  assert.deepEqual(state.errors, []);
  assert.equal(state.parked, 1);
  assert.equal(state.warm, 0);
  assert.deepEqual(state.prepared, ["d"]);
  assert.deepEqual(state.used, ["d"]);

  await rest(page);

  return { winner: state.zone, aborted, response_order: [...server.finished] };
}

async function recover(page, cdp, backend, url, errors) {
  const reset = `${url}drop/`;
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: reset, requestStage: "Response" }] });
  cdp.on("Fetch.requestPaused", ({ requestId }) => {
    cdp.send("Fetch.failRequest", { requestId, errorReason: "ConnectionReset" }).catch((error) => errors.push(error.message));
  });

  for (const name of ["fail", "drop"]) {
    const result = name === "fail" ? page.waitForResponse(`${url}fail/`) :
      new Promise((resolve) => page.once("requestfailed", resolve));
    await page.click(`#${name}`);
    await page.waitForFunction((id) => window.__zones.snapshot().errors.at(-1) === id, { timeout: 5000 }, name);
    const observed = await result;

    if (name === "fail") assert.equal(observed.status(), 500);
    else assert.equal(observed.failure().errorText, "net::ERR_CONNECTION_RESET");
    assert.equal((await run(page, "snapshot")).zone, "d");
  }

  await page.click("#recover");
  const state = await ready(page, backend, "26");
  assert.deepEqual(state.errors, ["fail", "drop"]);
  assert.deepEqual(state.changes, ["1", "d", "26"]);
  await rest(page);
  return { failures: state.errors, recovery: state.zone };
}

async function trial(page, cdp, url, backend, kind, server, errors) {
  server.requests.length = server.pending.length = server.finished.length = 0;
  await page.evaluateOnNewDocument(instrument, kind === "saver");
  await page.goto(`${url}1/?backend=${backend}&${kind}`);

  const first = kind !== "baseline" && await ready(page, backend, "1");
  if (kind === "saver") await page.evaluate(() => new Promise((resolve) => requestIdleCallback(() => resolve())));
  const report = { cold: await cold(page, kind, server) };

  if (kind === "baseline") return report;
  if (kind === "walk") {
    report.walk = await walk(page, cdp, backend, first);
    report.history = await history_mash(page, backend, server);
  } else if (kind === "saver") {
    report.slam = await slam(page, backend, server);
    report.faults = await recover(page, cdp, backend, url, errors);
  }

  const left = await run(page, "dispose");

  for (const key of ["resources", "leases", "renderer", "timers", "raf", "idle_tasks", "observers"])
    assert.equal(left[key], 0, `Leaked ${key}`);
  assert.deepEqual([...left.retired].sort(), [...left.prepared].sort());

  report.leaks = { resources: left.resources, leases: left.leases, timers: left.timers, observers: left.observers,
    frames_pending: left.raf, idle_pending: left.idle_tasks };
  return report;
}

export async function check_zones(browser, url, server) {
  for (const backend of ["webgpu", "webgl2"]) {
    for (const kind of ["baseline", "mobile", "walk", "saver"]) {
      const mobile = kind === "baseline" || kind === "mobile";
      const page = await browser.newPage(), errors = [];

      page.setDefaultTimeout(15000);
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (entry) => {
        if (entry.type() !== "error") return;
        if (kind === "saver" && entry.text().startsWith("Failed to load resource:") &&
          [`${url}fail/`, `${url}drop/`].includes(entry.location().url)) return;
        errors.push(entry.text());
      });

      // Puppeteer's default timeout does not bound promises in page.evaluate.
      let timer;
      try {
        if (mobile) {
          await page.setViewport({ width: 412, height: 915, isMobile: true, deviceScaleFactor: 1 });
          await page.emulateNetworkConditions({ latency: 150, download: 200000, upload: 93750 });
        } else await page.setViewport({ width: 960, height: 960, deviceScaleFactor: 1 });
        await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);
        await page.bringToFront();
        const cdp = await page.createCDPSession();
        await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });

        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out: ${backend} ${kind}`)), kind === "walk" ? 120000 : 45000);
        });
        const report = await Promise.race([trial(page, cdp, url, backend, kind, server, errors), deadline]);
        assert.deepEqual(errors, []);
        const profile = mobile ? "412px 150ms 1.6Mbps" : "960px loopback";
        console.log(`zones ${backend} ${kind} (${profile}):`, JSON.stringify(report));
      } catch (error) {
        console.error(backend, kind, errors, server.requests, await page.evaluate(() => window.__zones?.snapshot()));
        throw error;
      } finally {
        clearTimeout(timer);
        await page.close();
      }
    }
  }
}
