import assert from "node:assert/strict";

export const run = (page, method) => page.evaluate((name) => window.__zones[name](), method);

export function pixels(counts) {
  for (const surface of ["text", "window", "atlas"]) assert(counts[surface] > 0, `Blank ${surface}`);
}

export async function ready({ page, backend, first }, zone, devices = 1) {
  if (zone) await page.waitForFunction((id) => window.__zones?.snapshot().zone === id, { timeout: 10000 }, zone);

  const state = await run(page, "ready");

  if (zone) assert.equal(state.zone, zone);
  assert.equal(new URL(page.url()).pathname, `/after/${state.zone}/`);

  assert.equal(state.backend, backend);
  assert.equal(state.devices, devices, "Unexpected physical device count");

  assert.equal(state.renderer, 1);
  assert.equal(state.canvases, 3);

  // Ink owns one reusable soft ring canvas after the first crossing.
  assert.equal(state.total_canvases, state.canvases + state.renderer + Number(state.changes.length > 1));

  if (first) {
    for (const key of ["observers", "performance_observers", "listeners"])
      assert.equal(state[key], first[key], `Changed ${key} at ${state.zone}`);
  }

  assert.equal(state.warm_frames, 0);
  assert(state.warm_uploads >= state.prepared.length, "Missing GPU badge upload");
  assert.deepEqual(state.seals, state.used, "Missing rendered seal");

  assert(state.resources > 0 && state.frames > 0 && state.uploads > 0);
  pixels(state.pixels);

  return state;
}

// The original HTML (or the page active at device loss) has no preparation.
// Compare owners by name too: a stale lease cannot replace a missing one.
export function residency(state, parked, warm, unprepared = "1") {
  assert.equal(state.parked, parked.length);
  assert.equal(state.warm, warm.length);

  assert.deepEqual(state.parked_zones.toSorted(), parked.toSorted());
  assert.deepEqual(state.warm_zones.toSorted(), warm.toSorted());

  const owners = [state.zone, ...parked, ...warm].filter(zone => zone !== unprepared);

  assert.deepEqual(state.prepared.toSorted(), [...state.retired, ...owners].sort());
  assert.equal(state.leases, 1 + owners.length);
}

export async function rest(page) {
  const { before, after } = await run(page, "idle");

  for (const key of ["frames", "uploads", "submits"]) assert.equal(after[key], before[key], `${key} at rest`);
  assert.equal(after.raf + after.timers + after.idle_tasks, 0, "Work survived rest");

  return { idle_frames: after.frames - before.frames, idle_uploads: after.uploads - before.uploads };
}

// Each fresh mount registered exactly one weak reference, in creation order.
// Check identities as well as labels: a cold return must not keep its old root.
export async function retained({ page, cdp }, zone, expected) {
  await cdp.send("HeapProfiler.collectGarbage");

  const { roots, active } = await page.evaluate(() => {
    const main = document.querySelector("main");

    return {
      roots: window.roots.map(ref => ref.deref()?.dataset.zone ?? null),
      active: window.roots.findIndex(ref => ref.deref() === main),
    };
  });

  assert.deepEqual(roots, expected, "Wrong live roots after GC");
  assert.equal(active, expected.indexOf(zone), "Wrong active root identity");

  return roots.filter(Boolean).length;
}
