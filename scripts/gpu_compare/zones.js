import assert from "node:assert/strict";
import { begin_wire, cold } from "./zone_wire.js";
import { ready, run } from "./zone_checks.js";
import { walk, history_mash } from "./zone_history.js";
import { loss } from "./zone_loss.js";
import { slam, recover } from "./zone_race.js";

export { zones_html, zone_server } from "./zone_wire.js";

async function teardown(page) {
  const state = await run(page, "dispose");
  const leaks = {};

  for (const key of ["resources", "leases", "renderer", "timers", "raf", "idle_tasks", "observers",
    "listeners", "performance_observers"]) {
    leaks[key] = state[key];
    assert.equal(state[key], 0, `Leaked ${key}: ${JSON.stringify(state.listener_types)}`);
  }

  assert.deepEqual(state.retired.toSorted(), state.prepared.toSorted());
  return leaks;
}

async function trial(context, control) {
  const { page, cdp, url, server, backend, kind } = context;
  const finish = await begin_wire(page, cdp, server, kind);
  await page.goto(`${url}1/?backend=${backend}&${kind}`);

  if (kind === "baseline") return { cold: await cold(page, kind, server, finish) };

  context.first = await ready(context, "1");
  assert.equal(context.first.proximity, 0, "Atlas door must begin cold");
  assert.equal(context.first.warm, kind === "saver" ? 0 : 2);

  if (kind === "saver") await page.evaluate(() => new Promise(resolve => requestIdleCallback(() => resolve())));
  const report = { cold: await cold(page, kind, server, finish, control.baseline) };

  if (kind === "walk") {
    report.walk = await walk(context);
    report.history = await history_mash(context, report.walk);
  } else if (kind === "loss") {
    report.loss = await loss(context);
  } else if (["saver", "race", "mid"].includes(kind)) {
    report.slam = await slam(context, control.seal_resources);
    if (kind === "saver") report.faults = await recover(context, report.slam.signature);
  }

  report.leaks = await teardown(page);
  return report;
}

async function configure({ page, cdp, kind, url, errors }, mobile) {
  page.setDefaultTimeout(15000);
  page.on("pageerror", error => errors.push(error.message));

  page.on("console", entry => {
    if (entry.type() !== "error") return;
    if (kind === "saver" && entry.text().startsWith("Failed to load resource:") &&
        [`${url}fail/`, `${url}drop/`].includes(entry.location().url)) return;

    errors.push(entry.text());
  });

  if (mobile) {
    await page.setViewport({ width: 412, height: 915, isMobile: true, deviceScaleFactor: 1 });
    await page.emulateNetworkConditions({ latency: 150, download: 200000, upload: 93750 });
  } else await page.setViewport({ width: 960, height: 960, deviceScaleFactor: 1 });

  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);
  await page.bringToFront();
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
}

async function exercise(context, control) {
  const { page, kind, backend, server, errors } = context;
  const mobile = kind === "baseline" || kind === "mobile";
  let timer;

  try {
    await configure(context, mobile);
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: ${backend} ${kind}`)), kind === "walk" ? 120000 : 45000);
    });

    const report = await Promise.race([trial(context, control), deadline]);
    assert.deepEqual(errors, []);

    const profile = mobile ? "412px 150ms 1.6Mbps" : "960px loopback";
    console.log(`zones ${backend} ${kind} (${profile}):`, JSON.stringify(report));
    return report;
  } catch (error) {
    const last = await page.evaluate(() => window.__zones?.snapshot()).catch(() => null);
    console.error(backend, kind, errors, server.requests, last);
    throw error;
  } finally {
    clearTimeout(timer);
    await page.close();
  }
}

export async function check_zones(browser, url, server) {
  for (const backend of ["webgpu", "webgl2"]) {
    const control = {};
    for (const kind of ["baseline", "mobile", "normal", "parser", "loss", "walk", "race", "mid", "saver"]) {
      const page = await browser.newPage();
      const cdp = await page.createCDPSession();

      const result = await exercise({ page, cdp, url, server, backend, kind, errors: [] }, control);
      if (kind === "baseline") control.baseline = result.cold;
      if (kind === "walk") control.seal_resources = result.walk.seal_resources;
    }
  }
}
