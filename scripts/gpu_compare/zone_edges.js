import assert from "node:assert/strict";
import { resolve } from "node:path";

// Use an independent static document. Exercise the public package entry with
// real Response, DOMParser, browser history, idle callbacks and transitions.
async function open_edges(source) {
  const blob = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  const { create_zone_router, ZONE_RING } = await import(blob);
  URL.revokeObjectURL(blob);

  // Brave may omit NetworkInformation. Control only the policy input.
  const connection = new EventTarget();
  Object.defineProperty(navigator, "connection", { value: connection });

  function policy(value) {
    connection.saveData = value;
    connection.dispatchEvent(new Event("change"));
  }

  const started = Promise.withResolvers(), late = Promise.withResolvers(), release = Promise.withResolvers();
  const changes = [], errors = [], requests = [], starts = [], aborts = [];
  let disposed = 0;

  const original = document.querySelector("main");
  document.addEventListener("folly:transition-started", event => starts.push(event.detail.mode));

  const router = create_zone_router({
    max_inflight: 1,
    fetch(url, options) {
      const path = new URL(url).pathname;
      requests.push(path);
      options.signal.addEventListener("abort", () => aborts.push(path));

      if (path === "/after/a/") started.resolve();

      // Also exercise a host fetch that follows the redirect despite the router's policy.
      if (url.endsWith("/redirect/?follow")) return fetch(url, { ...options, redirect: "follow" });
      return fetch(url, options);
    },
    async prepare({ url }) {
      if (!url.endsWith("/3/")) return;

      late.resolve();
      await release.promise;
      return { dispose() { disposed++; } };
    },
    on_error: (_, url) => errors.push(new URL(url).pathname),
    on_change: ({ root }) => changes.push(root.dataset.zone),
  });

  router.hint("/after/a/", 3);
  await started.promise;
  policy(true);

  return { router, ZONE_RING, policy, original, requests, starts, aborts, errors, changes, late, release,
    get disposed() { return disposed; } };
}

async function refusals({ router, ZONE_RING, original, requests, aborts, errors }) {
  const at_abort = { aborts: [...aborts], requests: [...requests], cold: router.ring("/after/a/") === ZONE_RING.COLD };

  const rejected = [];
  for (const name of ["missing/", "malformed/", "redirect/", "redirect/?follow", "nonhtml/"])
    rejected.push(await router.navigate(`/after/${name}`));

  const intact = document.querySelector("main") === original && location.pathname === "/after/1/";
  return { at_abort, rejected, errors, intact };
}

async function supersede(edge) {
  const { router, original, late, release, starts, changes } = edge;
  const before = history.length;

  const obsolete = router.navigate("/after/3/");
  await late.promise;

  const winner = router.navigate("/after/4/");
  release.resolve();
  const result = await Promise.all([obsolete, winner]);

  router.set_fact(17, true);
  const remembered = router.visited("/after/4/") && !router.visited("/after/3/") && router.fact(17);

  const interrupted = Promise.withResolvers();

  document.addEventListener("folly:transition-started", () => {
    interrupted.resolve(router.navigate("/after/1/?baseline"));
  }, { once: true });

  const skipped = await router.navigate("/after/5/");
  const back = await interrupted.promise;
  const restored = document.querySelector("main") === original && !router.visited("/after/5/");

  return { result, disposed: edge.disposed, remembered, changes, skipped, back, restored, starts,
    pushes: history.length - before };
}

async function landed(page, edge, zone) {
  await page.waitForFunction(({ changes }, id) => changes.at(-1) === id, {}, edge, zone);
  assert.equal(new URL(page.url()).pathname, `/after/${zone}/`);

  return edge.evaluate(({ starts }) => ({
    zone: document.querySelector("main").dataset.zone, visible: document.querySelector("#ink").offsetHeight > 0,
    transitions: starts.length,
  }));
}

// Hold the actual response, not a timer: the click must inherit the hover
// request, even if saveData is turned back on before it can finish.
async function promote(page, cdp, edge, url) {
  await page.hover("#b");
  await page.evaluate(() => new Promise(resolve => requestIdleCallback(() => resolve())));
  assert.equal(await edge.evaluate(({ requests }) => requests.includes("/after/b/")), false);

  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: `${url}d/`, requestStage: "Response" }] });
  const paused = new Promise(resolve => cdp.once("Fetch.requestPaused", resolve));

  await edge.evaluate(({ policy }) => policy(false));
  await page.hover("#d");
  const { requestId, responseStatusCode } = await paused;

  assert.equal(responseStatusCode, 200);
  assert(await edge.evaluate(({ router, ZONE_RING }) => router.ring("/after/d/") === ZONE_RING.PREFETCHING));

  await page.click("#d");
  await edge.evaluate(({ policy }) => policy(true));

  await cdp.send("Fetch.continueRequest", { requestId });
  await cdp.send("Fetch.disable");

  const promoted = await landed(page, edge, "d");
  assert.deepEqual(promoted, { zone: "d", visible: true, transitions: 4 });
  assert.equal(await edge.evaluate(({ aborts }) => aborts.includes("/after/d/")), false);

  return promoted;
}

// The router registered first. Observe the actual root in the same popstate
// dispatch, before waiting for a frame or a subsequent change notification.
function recall(edge) {
  const { router, original, ZONE_RING, starts } = edge;
  const before = starts.length;
  edge.parked = document.querySelector("main");

  const pop = Promise.withResolvers();

  function observe() {
    const restored = document.querySelector("main") === original && location.pathname === "/after/1/";
    const parked = router.ring("/after/d/") === ZONE_RING.PARKED;

    pop.resolve(restored && parked && router.active === document.URL && starts.length === before);
  }

  window.addEventListener("popstate", observe, { once: true });
  history.back();
  return pop.promise;
}

async function cached_clicks(page, edge) {
  assert(await edge.evaluate(recall), "Asynchronous or animated parked pop");
  await page.click("#d");
  const parked = await landed(page, edge, "d");

  assert.deepEqual(parked, { zone: "d", visible: true, transitions: 5 });
  assert(await edge.evaluate(({ parked }) => parked === document.querySelector("main")));

  assert(await edge.evaluate(recall), "Parked pop after forward click failed");

  await edge.evaluate(({ router, policy }) => {
    policy(false);
    router.hint("/after/2/", 3);
  });

  await page.waitForFunction(({ router, ZONE_RING }) => router.ring("/after/2/") === ZONE_RING.WARM, {}, edge);
  await edge.evaluate(({ policy }) => policy(true));

  await page.click("#next");
  const warm = await landed(page, edge, "2");

  assert.deepEqual(warm, { zone: "2", visible: true, transitions: 6 });
  return { parked, warm, synchronous_pops: 2 };
}

async function reduced_motion(page, edge) {
  await page.waitForFunction(() => !document.activeViewTransition);
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  assert(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches));

  await page.click("#recover");
  const reduced = await landed(page, edge, "26");

  assert.deepEqual(reduced, { zone: "26", visible: true, transitions: 6 });
  assert(await page.evaluate(() => !document.activeViewTransition && !document.querySelector("[data-folly-ring-active]")));
  return reduced;
}

async function trials(page, url, source) {
  const cdp = await page.createCDPSession();
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });

  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);
  await page.goto(`${url}1/?baseline`);
  await page.bringToFront();

  const edge = await page.evaluateHandle(open_edges, source);
  const refused = await edge.evaluate(refusals);

  assert.deepEqual(refused, {
    at_abort: { aborts: ["/after/a/"], requests: ["/after/a/"], cold: true },
    rejected: [false, false, false, false, false], intact: true,
    errors: ["/after/missing/", "/after/malformed/", "/after/redirect/", "/after/redirect/", "/after/nonhtml/"],
  });

  const race = await edge.evaluate(supersede);

  assert.deepEqual(race, {
    result: [false, true], disposed: 1, remembered: true, changes: ["4", "1"], skipped: false, back: true,
    restored: true, starts: ["ink", "ink", "ink"], pushes: 2,
  });
  await page.waitForFunction(() => !document.activeViewTransition);

  const promoted = await promote(page, cdp, edge, url);
  const cached = await cached_clicks(page, edge);
  const reduced = await reduced_motion(page, edge);

  const final = await edge.evaluate(({ router, errors, changes }) => {
    router.dispose();
    return { errors, changes };
  });

  assert.deepEqual(final.errors, refused.errors);
  assert.deepEqual(final.changes, ["4", "1", "d", "1", "d", "1", "2", "26"]);
  return { refused, race, promoted, cached, reduced };
}

export async function check_zone_edges(browser, url) {
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../../src/zones/index.js")], target: "browser", format: "esm",
  });

  assert.equal(build.outputs.length, 1);

  const source = await build.outputs[0].text();
  const page = await browser.newPage();

  const errors = [], responses = {};
  let requests = 0;
  page.on("pageerror", error => errors.push(error.message));

  page.on("request", request => {
    if (request.url() === `${url}d/`) requests++;
  });

  page.on("response", response => {
    if (response.url() === `${url}redirect/?follow`) responses.redirect = response.status();
    if (response.url() !== `${url}nonhtml/`) return;

    responses.nonhtml = response.status();
    responses.type = response.headers()["content-type"]?.split(";")[0];
  });

  try {
    page.setDefaultTimeout(5000);
    const timeout = AbortSignal.timeout(12000);

    const report = await Promise.race([
      trials(page, url, source),
      new Promise((_, reject) => timeout.addEventListener("abort", () => reject(timeout.reason), { once: true })),
    ]);

    assert.deepEqual(responses, { redirect: 302, nonhtml: 200, type: "text/plain" });
    assert.equal(requests, 1, "Hover, promotion and parked click must share one network request");
    assert.deepEqual(errors, []);

    console.log("zones navigation edges:", JSON.stringify({ ...report, responses, requests }));
  } finally {
    await page.close();
  }
}
