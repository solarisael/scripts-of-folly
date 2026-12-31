import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Keep the race and fault doors outside the root scanned at idle.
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
const zone_path = /^\/after\/([1-9]|1\d|2[0-6]|[abcd]|adjacent|fail|drop|malformed|redirect|nonhtml)\/$/;

function response(body, type) {
  const headers = {
    "Content-Type": type, "Cache-Control": "no-store",
    "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp",
  };

  if (type.startsWith("image/")) return new Response(body, { headers });
  headers["Content-Encoding"] = "gzip";
  return new Response(Bun.gzipSync(body), { headers });
}

function after_paint(_, src) {
  return `<script>
    new PerformanceObserver((list, observer) => {
      if (!list.getEntriesByName("first-contentful-paint").length) return;
      observer.disconnect();
      import(${JSON.stringify(src)});
    }).observe({ type: "paint", buffered: true });
  </script>`;
}

function documents(directory) {
  const built = readFileSync(join(directory, "index.html"), "utf8");
  const module = /<script\b[^>]*\bsrc=["']?([^"'\s>]+)[^>]*><\/script>/i;

  const deferred = built.replace(module, after_paint);
  const baseline = built.replace(module, "");

  assert.notEqual(deferred, built, "Missing zone module entry");

  // Exercise installation before the very first paint deterministically.
  // Only this stress leg uses the browser's render barrier. The parser leg
  // keeps the original unblocked module; neither delays import via JS.
  const early = built.match(module)[0].replace("<script", '<script blocking="render"');
  const normal = baseline.replace(/<title>/i, tag => early + tag);

  return (query, zone) => {
    let html = deferred;

    if (query.has("baseline")) html = baseline;
    if (query.has("normal")) html = normal;
    if (query.has("parser")) html = built;

    const next = Number(zone) < 26 ? `<a id="next" href="/after/${Number(zone) + 1}/">Next</a>` : "";
    const type = zone === "nonhtml" ? "text/plain" : "text/html";

    return response(html.replaceAll("__ZONE__", zone).replace("__NEXT__", next), `${type}; charset=utf-8`);
  };
}

export function zone_server(directory) {
  const document = documents(directory);
  const assets = new Map(), requests = [], pending = [], finished = [], wire = [];

  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (name !== "index.html") assets.set(`/after/${name}`, response(readFileSync(path), Bun.file(path).type));
  }

  async function serve(url) {
    wire.push({ url: url.href, received: performance.now() });
    const zone = zone_path.exec(url.pathname)?.[1];

    if (!zone) return assets.get(url.pathname)?.clone() ?? new Response("Missing asset", { status: 404 });

    requests.push(zone);

    if (zone === "redirect") return Response.redirect(new URL("/after/2/", url), 302);
    if (zone === "fail") return new Response("Failed crossing", { status: 500 });
    if (zone === "malformed") return response("<!doctype html><p>No zone</p>", "text/html; charset=utf-8");

    // /drop/ sends real headers; the driver resets that response through CDP.
    if (delays[zone]) {
      const done = Bun.sleep(delays[zone]).then(() => finished.push(zone));
      pending.push(done);
      await done;
    }

    return document(url.searchParams, zone);
  }

  return { serve, requests, pending, finished, wire };
}

// Do not open either gate. Record the native idle callback that actually
// issued each fetch, not an unrelated idle opportunity earlier in the load.
export function instrument(save_data) {
  if (!navigator.connection) Object.defineProperty(navigator, "connection", { value: new EventTarget() });
  Object.defineProperty(navigator.connection, "saveData", { value: save_data, writable: true, configurable: true });
  window.roots = [];

  const schedule = window.requestIdleCallback, send = window.fetch;
  const hints = [];
  let idle;

  window.requestIdleCallback = (callback, options) => schedule.call(window, (deadline) => {
    if (!deadline.didTimeout) idle = performance.now();
    try { callback(deadline); }
    finally { idle = undefined; }
  }, options);

  window.fetch = function (input, init) {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.pathname.endsWith("/")) hints.push({ url: url.href, idle, start: performance.now() });
    return send.call(this, input, init);
  };

  const observer = new PerformanceObserver((list) => { window.lcp = list.getEntries().at(-1).startTime; });
  observer.observe({ type: "largest-contentful-paint", buffered: true });

  window.end_wire = () => {
    observer.disconnect();
    window.fetch = send;
    return hints;
  };
}

function timing() {
  const start = (name, type) => performance.getEntriesByName(name, type)[0]?.startTime;
  const fp = start("first-paint", "paint"), fcp = start("first-contentful-paint", "paint");
  const router = start("zone-router", "mark");

  const module = document.querySelector('script[type="module"][src]')?.src;
  const visible = document.querySelector("#ink").offsetHeight > 0;

  const response = performance.getEntriesByType("navigation")[0].responseStart;

  return { fp, fcp, response, lcp: window.lcp, router, hints: window.end_wire(),
    scripts: document.scripts.length, module, visible, isolated: crossOriginIsolated,
    save_data: navigator.connection.saveData };
}

// CDP and the server can run on different machines. Use monotonic clocks:
// browser ms from navigationStart, server ms from receipt of the document.
function reconcile(sent, received, navigation) {
  assert.equal(sent.length, received.length, "CDP/server request count mismatch");
  const unmatched = received.slice();

  return sent.map(({ url, type, via, timestamp, bytes }) => {
    const i = unmatched.findIndex((entry) => entry.url === url);
    assert(i >= 0, `No server receipt for ${url}`);
    assert(bytes > 0, `No completed cold transfer for ${url}`);

    const server_ms = unmatched.splice(i, 1)[0].received - received[0].received;
    const cdp_ms = (timestamp - navigation) * 1000;
    return { url, type, via, cdp_ms, server_ms, bytes };
  });
}

export async function begin_wire(page, cdp, server, kind) {
  server.requests.length = server.pending.length = server.finished.length = server.wire.length = 0;
  const sent = [];

  function request({ requestId, request, timestamp, type, initiator }) {
    if (/^https?:/.test(request.url)) sent.push({ requestId, url: request.url, timestamp, type, via: initiator.type });
  }
  function transfer({ requestId, encodedDataLength }) {
    const row = sent.findLast((entry) => entry.requestId === requestId);
    if (row) row.bytes = encodedDataLength;
  }

  cdp.on("Network.requestWillBeSent", request);
  cdp.on("Network.loadingFinished", transfer);
  await cdp.send("Network.enable");

  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  await cdp.send("Performance.enable");
  await page.evaluateOnNewDocument(instrument, kind === "saver");

  return async () => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    const navigation = metrics.find((item) => item.name === "NavigationStart").value;

    cdp.off("Network.requestWillBeSent", request);
    cdp.off("Network.loadingFinished", transfer);

    await Promise.all([cdp.send("Network.disable"), cdp.send("Performance.disable")]);
    return reconcile(sent, server.wire, navigation);
  };
}

const parser_module = kind => kind === "normal" || kind === "parser";

function check_module(kind, clock, wire) {
  const { fp, fcp, lcp, router, scripts, module, visible, isolated, save_data } = clock;
  const script = wire.find((entry) => new URL(entry.url).pathname.endsWith(".js"));

  assert(isolated && visible && fp > 0 && fcp >= fp && lcp >= fcp, `Cold ${kind} metrics missing`);
  assert.equal(save_data, kind === "saver");

  assert.equal(scripts > 0, kind !== "baseline");
  assert.equal(Boolean(script), kind !== "baseline");

  if (!script) return;
  assert(router >= script.cdp_ms, JSON.stringify({ router, script }));

  if (!parser_module(kind)) {
    assert(script.cdp_ms >= fcp, JSON.stringify({ script, fcp }));
    return script.cdp_ms;
  }

  assert.equal(module, script.url, "Expected a normal type=module script");
  assert.equal(script.via, "parser");
  assert(script.cdp_ms <= fcp, JSON.stringify({ script, fcp }));

  if (kind === "normal") assert(clock.router < clock.fcp, JSON.stringify({ router, fcp }));

  return script.cdp_ms;
}

function check_hints(kind, clock, wire, requests) {
  const streaming = kind !== "baseline" && kind !== "saver";
  const expected = streaming ? ["2", "adjacent"] : [];

  assert.deepEqual([...requests].sort(), ["1", ...expected]);
  assert.equal(clock.hints.length, expected.length);

  const hints = clock.hints.map(({ url, start, idle }) => {
    const row = wire.find((item) => item.url === url);
    assert(row, `Missing speculative request ${url}`);

    row.idle_ms = idle;
    row.fetch_ms = start;
    return row;
  });

  // The server saw the HTML request before the browser saw its first byte.
  // This bounds elapsed time across independent clocks without assuming sync.
  const script = wire.find(row => row.type === "Script");
  const early = hints.filter(({ idle_ms, fetch_ms, cdp_ms, server_ms }) =>
    !(idle_ms >= clock.fcp && idle_ms >= clock.router && fetch_ms >= idle_ms && cdp_ms >= idle_ms &&
      server_ms > script.server_ms && server_ms >= fetch_ms - clock.response));

  assert.equal(early.length, 0, JSON.stringify({ clock, early }));
  return { hints, before_paint_or_idle: early.length };
}

const bytes = (wire) => wire.reduce((sum, row) => sum + row.bytes, 0);
const before_fcp = (report) => report.wire.filter((row) => row.cdp_ms < report.FCP_ms);

function mobile_budget(report, native, total, baseline) {
  // Only the trial selector on the document differs. Preserve asset queries
  // and duplicates, so neither an extra request nor a version change passes.
  const paths = (rows) => rows.map(({ type, url }) => type === "Document" ? url.replace(/&(mobile|baseline)$/, "") : url).sort();

  const control = before_fcp(baseline);
  assert.deepEqual(paths(native), paths(control), "Mobile changed the pre-FCP request set");

  const delta = {
    FCP_ms: report.FCP_ms - baseline.FCP_ms, before_FCP_bytes: bytes(native) - bytes(control),
    total_bytes: total - bytes(baseline.wire),
  };

  // Under one 150 ms RTT, half a KiB for bootstrap, 2.6 s at 1.6 Mbps for the whole page.
  // Pillar 4 added the VRAM governor, the frame pacer, the loading kernel,
  // shadow zones and the direct burn: 500,000 became 520,000.
  assert(delta.FCP_ms <= 100 && delta.before_FCP_bytes <= 512 && total <= 520_000,
    `Mobile cold-load budget exceeded: ${JSON.stringify({ delta, total_bytes: total })}`);

  return delta;
}

export async function cold(page, kind, server, finish_wire, baseline) {
  await page.waitForFunction(() => window.lcp > 0);
  const clock = await page.evaluate(timing);
  const wire = await finish_wire();

  const module_ms = check_module(kind, clock, wire);
  const { hints, before_paint_or_idle } = check_hints(kind, clock, wire, server.requests);
  const report = { wire, module_ms, router_ms: clock.router, FCP_ms: clock.fcp, LCP_ms: clock.lcp, paint_ms: clock.fp };

  // Charge the complete compressed transfer at request time. The engine's
  // embedded WASM counts in JS; external assets count regardless of suffix.
  const native = before_fcp(report), speculative = bytes(hints), total = bytes(wire);

  const early = bytes(native), late = total - early - speculative;
  assert(early > 0, JSON.stringify(wire));
  if (clock.scripts && !parser_module(kind)) assert(late > 0, JSON.stringify(wire));

  return { ...report, requested_before_FCP_KB: early / 1000, after_FCP_KB: late / 1000,
    speculative_KB: speculative / 1000, total_KB: total / 1000, idle_ms: hints[0]?.idle_ms,
    first_hint_ms: hints[0]?.cdp_ms, speculative: hints.length, before_paint_or_idle,
    delta: kind === "mobile" ? mobile_budget(report, native, total, baseline) : undefined };
}
