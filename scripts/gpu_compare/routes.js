import assert from "node:assert/strict";
import { PNG } from "pngjs";

const motion = (page, reduced) => page.emulateMediaFeatures([
  { name: "prefers-reduced-motion", value: reduced ? "reduce" : "no-preference" },
  { name: "prefers-color-scheme", value: "light" },
]);

// White background, black window lettering. Each adjacent route uses a
// different primary, including the interrupted route. Check every pixel,
// not a few probes that could miss an old tile at the edge of a presenter.
function inspect(png, { id, channel }, bottom, first) {
  const { width, data } = png;
  const split = width * Math.ceil(bottom) * 4;
  const other = (channel + 1) % 3, last = (channel + 2) % 3;

  let stale = 0, paper = 0, letters = 0, text = 0, moved = 0, shimmer = 0;

  for (let i = 0; i < data.length; i += 4) {
    const value = data[i + channel];
    const rest = Math.max(data[i + other], data[i + last]);
    const changed = first && Math.abs(first[i + other] - data[i + other]) >= 2;

    if (rest > value + 8) stale++;

    if (i < split) {
      if (value - rest > 150) paper++;
      if (Math.max(value, rest) < 50) letters++;
      if (changed) moved++;
    } else {
      if (value > rest + 80) text++;
      if (changed) shimmer++;
    }
  }

  assert.equal(stale, 0, `${id}: previous-route pixels`);
  assert(paper > 12000, `${id}: only ${paper} paper pixels`);
  assert(letters > 100, `${id}: only ${letters} letter pixels`);

  assert(text > 100, `${id}: only ${text} visible text pixels`);
  return moved > 10000 && shimmer > 30;
}

async function animated(page, route, { ink, paper, bottom }) {
  assert(ink.opaque > 100, `${route.id}: transparent text canvas`);
  assert(paper.opaque > 12000, `${route.id}: transparent window canvas`);

  assert.equal(ink.stale, 0, `${route.id}: stale text canvas pixels`);
  assert.equal(paper.stale, 0, `${route.id}: stale window canvas pixels`);

  const photo = async () => PNG.sync.read(Buffer.from(await page.screenshot()));
  const first = await photo();
  inspect(first, route, bottom);

  // Compare against a moving-frame baseline rather than predicting GPU
  // cadence. Near a sinusoid's extremum two consecutive frames can match.
  const until = performance.now() + 3000;

  do {
    if (inspect(await photo(), route, bottom, first.data)) return;
  } while (performance.now() < until);

  assert.fail(`${route.id}: both window light and text glow must move`);
}

async function check_rest(page, backend, run) {
  await motion(page, true);
  const { before, idle } = await run("rest");

  assert(before > 0, "No GPU calls observed during startup or navigation");
  assert.equal(idle, 0, `${backend}: GPU submissions at rest`);
  await run("stop");

  const stopped = await run("status");
  assert.equal(stopped.renderers, 0);
  assert.equal(stopped.leases, 0);
}

async function exercise(page, url, backend, rounds) {
  const times = { startup: [], interaction: [], return: [] };
  const run = (name, arg) => page.evaluate((n, value) => window.routes[n](value), name, arg);
  const start_url = `${url}?backend=${backend}`;

  let restores = 0, opens = 0;

  await motion(page, false);
  await page.bringToFront();
  await page.setViewport({ width: 440, height: 320, deviceScaleFactor: 1 });

  async function check(route, phase, action, reboot = false) {
    const { id } = route;
    const start = performance.now();
    await action();

    await page.waitForFunction((expected) => {
      const state = window.routes?.status();
      return state?.id === expected && state.live && state.ready && state.backend;
    }, { timeout: 10000 }, id);

    times[phase].push(Math.round(performance.now() - start));
    if (reboot) opens++;

    const status = await run("status");
    const expected = { id, restores, opens, leases: 1, backend, same: !reboot };
    const live = { state: "live", live: true, ready: true };

    assert.deepEqual(status, { ...expected, ...live, renderers: 1, windows: 1, presenters: 1 });

    await animated(page, route, await run("pixels", route.channel));
  }

  await check({ id: "start", channel: 0 }, "startup", async () => {
    const response = await page.goto(start_url);
    assert.equal(response.headers()["content-security-policy"], "script-src 'self' 'wasm-unsafe-eval'");
  }, true);

  let previous = { id: "gap", channel: 1 };

  await check(previous, "interaction", async () => {
    const { elapsed, ...gap } = await run("gap", { route: previous, delay: 80 });
    assert(elapsed < 1500, "Short gap exceeded the hold");
    assert.deepEqual(gap, { held: true, renderers: 1, leases: 1, idle: 0 });
  });

  for (let i = 0; i < rounds; i++) {
    const route = { id: `page-${i}`, channel: i % 2 };
    await check(route, "interaction", () => run("push", route));

    restores++;
    await check(previous, "return", () => run("back"));

    restores++;
    await check(route, "return", () => run("forward"));
    previous = route;
  }

  // Real cross-document navigation. A reload or synthetic transition is
  // not a BFCache hit; both trusted persisted events must survive the trip.
  await page.goto(new URL("/away", url).href);
  await check(previous, "return", () => page.goBack());
  assert.deepEqual(await run("history_events"), [["pagehide", true], ["pageshow"]]);

  const a = { id: "loss-A", channel: 2 };

  await check(a, "interaction", async () => {
    const { elapsed, ...gap } = await run("gap", { route: a, delay: 1650 });
    assert(elapsed > 1500, "Hold did not expire");
    assert.deepEqual(gap, { held: false, renderers: 0, leases: 0, idle: 0 });
  }, true);

  const b = { id: "loss-B", channel: 0 };
  await check(b, "interaction", () => run("lose", b), true);

  await check_rest(page, backend, run);
  assert.deepEqual(await run("failures"), []);

  console.log(`${backend}: ${rounds} interrupted swaps, ${restores} history restores, ` +
    "BFCache, hold expiry and loss recovery; animated pixels verified; elapsed ms", times);
}

async function blocked(page, url) {
  const response = await page.goto(`${url}?backend=webgpu&block-wasm`);
  assert.equal(response.headers()["content-security-policy"], "script-src 'self'");

  const fallback = await page.evaluate(async () => {
    const { before, idle } = await window.routes.rest();
    const { state, opens } = window.routes.status();

    return {
      state, opens, submissions: before + idle, native: window.routes.native_ink(),
      attribute: document.querySelector("#words").dataset.follyWindowState,
      blocked: window.routes.wasm_blocked(), failures: window.routes.failures(),
      canvases: document.querySelectorAll("canvas").length,
    };
  });

  assert.deepEqual(fallback, {
    state: "native", attribute: "native", native: true, blocked: true,
    opens: 0, submissions: 0, failures: [], canvases: 0,
  });
  console.log("CSP without wasm-unsafe-eval: native ink, no GPU work");
}

export async function check_routes(browser, url, rounds) {
  const failures = [];

  for (const backend of ["webgpu", "webgl2", "blocked"]) {
    const page = await browser.newPage();
    const errors = [];

    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (msg) => {
      if (msg.type() === "error" && backend !== "blocked") errors.push(msg.text());
      if (msg.type() === "warn") console.warn(backend, msg.text());
    });

    try {
      if (backend === "blocked") await blocked(page, url);
      else await exercise(page, url, backend, rounds);
      assert.deepEqual(errors, []);
    } catch (error) {
      const details = await page.evaluate(() => [window.routes?.status(), window.routes?.failures()]);
      console.error(backend, error, errors, ...details);
      failures.push(backend);
    } finally {
      await page.close();
    }
  }
  assert.deepEqual(failures, [], "Route stress failed");
}
