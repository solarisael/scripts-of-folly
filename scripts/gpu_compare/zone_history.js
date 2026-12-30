import assert from "node:assert/strict";
import { pixels, ready, residency, rest, retained } from "./zone_checks.js";

const sequence = (count, start = 1) => Array.from({ length: count }, (_, i) => String(start + i));
const cohort = sequence(4, 22);
const warm = ["26", "adjacent"];

function roots(n) {
  return [...Array(n - 4).fill(null), ...sequence(4, n - 3)];
}

function crossing(state, n, peak) {
  const parked = Math.min(3, n - 1);
  residency(state, sequence(parked, n - parked), [String(n + 1), "adjacent"]);

  assert.deepEqual(state.errors, []);
  assert.equal(state.used.length, n - 1);

  if (n > 1) assert.equal(state.used.at(-1), String(n));
  if (n > 5) assert.equal(state.retired.at(-1), String(n - 4));

  for (const key of ["parked", "warm", "leases", "resources", "total_canvases", "observers", "listeners", "performance_observers"])
    peak[key] = Math.max(peak[key] ?? 0, state[key]);
}

export async function walk(trial) {
  const { page, first, server } = trial;
  const peak = {}, steady = [], signatures = [];
  let state = first, seal_resources;

  for (let n = 1; n <= 25; n++) {
    if (n > 1) {
      await page.click("#next");
      state = await ready(trial, String(n));
    }

    crossing(state, n, peak);
    signatures.push(state.pixels.signature);
    if (n % 5 === 0) peak.live_roots = await retained(trial, state.zone, roots(n));

    // One new seal above the same two warm neighbours; use this cost
    // to bound the race with and without speculative preparations.
    if (n === 2) seal_resources = state.resources - first.resources;
    if (n >= 6) steady.push(state.resources);
  }

  assert.deepEqual(state.changes, sequence(25));
  assert.deepEqual(state.retired, sequence(20, 2));
  assert.deepEqual(server.requests.toSorted(), [...sequence(26), "adjacent"].sort());

  assert.equal(new Set(signatures).size, 25, "Non-distinct zone signatures");
  assert(Math.max(...steady) - Math.min(...steady) <= 4, `Growing GPU pool: ${steady}`);
  await rest(page);

  return { zones: state.changes.length, adapter: state.adapter, device_reboots: state.devices - 1,
    peak, GPU_range: [Math.min(...steady), Math.max(...steady)], seal_resources, signatures,
    prepared_used: state.used.length, evicted: state.retired.length, warm_frames: state.warm_frames, blank_canvases: 0 };
}

async function hop(page, from, to) {
  if (to < from) await page.goBack();
  else await page.goForward();

  await page.waitForFunction((n) => window.roots[n - 1].deref() === document.querySelector("main"),
    { timeout: 5000 }, to);
}

async function burst(trial, count) {
  const { page } = trial;

  await page.evaluate(() => {
    history.go(-1);
    history.go(-1);
    history.go(1);
  });

  // Browsers can coalesce same-task traversals. Require a real pop, then
  // follow the actual settled entry rather than assuming three callbacks.
  await page.waitForFunction(n => window.__zones.snapshot().pops.length > n, { timeout: 5000 }, count);

  const state = await ready(trial);
  const entries = state.pops.slice(count).map(pop => pop.zone);

  assert.equal(entries.at(-1), state.zone);
  assert(cohort.includes(state.zone));

  return { state, entries };
}

async function checkpoint(trial, state, expected, walk) {
  const parked = expected.filter(zone => zone && zone !== state.zone);
  residency(state, parked, warm);

  assert.deepEqual(state.errors, []);
  assert(state.resources <= walk.GPU_range[1], `History GPU growth: ${state.resources}`);
  assert.equal(state.pixels.signature, walk.signatures[Number(state.zone) - 1]);

  await retained(trial, state.zone, expected);
}

function recalls(pops, signatures) {
  for (const pop of pops) {
    assert(pop.ms >= 0 && pop.ms < 5, `Slow popstate: ${JSON.stringify(pop)}`);
    assert(pop.same && pop.restored, `Recreated parked root for ${pop.zone}`);
    assert(cohort.includes(pop.zone));

    pixels(pop.pixels);
    assert.equal(pop.pixels.signature, signatures[Number(pop.zone) - 1]);
  }

  return { jumps: pops.length, max_recall_ms: Math.max(...pops.map(pop => pop.ms)),
    max_with_readback_ms: Math.max(...pops.map(pop => pop.checked_ms)) };
}

async function cold_back(trial, before, walk) {
  const { page, server } = trial;
  const index = server.requests.length;
  await page.goBack();

  const state = await ready(trial, "21");
  const pop = state.pops.at(-1);

  assert.equal(state.pops.length, before.pops.length + 1);
  assert.equal(pop.zone, "21");

  assert.equal(pop.restored, false);
  assert.equal(pop.same, false);

  assert.deepEqual(server.requests.slice(index), ["21"]);
  assert.deepEqual(state.used, [...before.used, "21"]);
  assert.deepEqual(state.retired, [...before.retired, "25"]);

  const expected = roots(25);
  expected[24] = null;
  expected.push("21");

  await checkpoint(trial, state, expected, walk);

  return { cold_back: pop.zone, resources: state.resources, leases: state.leases, ...await rest(page) };
}

export async function history_mash(trial, walk) {
  const { page, server } = trial;
  const requests = server.requests.length;
  const jumps = [24, 23, 22, 23, 24, 25, 24, 23, 22, 23, 24, 25, 24];

  let current = 25;

  for (const n of jumps) {
    await hop(page, current, n);
    current = n;
  }

  const mash = await ready(trial, "24");
  assert.deepEqual(mash.pops.map(pop => pop.zone), jumps.map(String));
  await checkpoint(trial, mash, roots(25), walk);

  const { state, entries } = await burst(trial, jumps.length);
  await checkpoint(trial, state, roots(25), walk);

  for (let n = Number(state.zone); n > 22; n--) await hop(page, n, n - 1);
  const before = await ready(trial, "22");
  await checkpoint(trial, before, roots(25), walk);

  assert.equal(server.requests.length, requests, "History refetched a parked zone");
  const report = recalls(before.pops, walk.signatures);
  await rest(page);

  return { ...report, burst: entries, ...await cold_back(trial, before, walk) };
}
