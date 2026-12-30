import assert from "node:assert/strict";
import { ready, residency, rest, retained, run } from "./zone_checks.js";

async function lose(trial) {
  const { page, first } = trial;
  await page.click("#next");
  const before = await ready(trial, "2");

  residency(before, ["1"], ["3", "adjacent"]);
  assert.notEqual(first.pixels.signature, before.pixels.signature);
  await rest(page);

  // Hold off NEW speculation, not the work whose retirement is under test.
  // Both old neighbours must still be present when the device goes away.
  const at_loss = await page.evaluate(() => {
    navigator.connection.saveData = true;
    navigator.connection.dispatchEvent(new Event("change"));
    return window.__zones.snapshot();
  });

  residency(at_loss, ["1"], ["3", "adjacent"]);
  const after = await run(page, "lose");
  assert.equal(after.zone, "2");

  assert.equal(after.parked + after.warm, 0);
  assert.equal(after.stale_resources + after.stale_leases, 0);
  assert.deepEqual(after.retired.toSorted(), before.prepared.toSorted());

  return { parked: at_loss.parked_zones, warm: at_loss.warm_zones, retired: after.retired };
}

function recovered(state, owners) {
  assert.deepEqual(state.errors, []);
  assert.equal(state.stale_resources + state.stale_leases, 0);
  residency(state, owners, [], "2");
}

export async function loss(trial) {
  const { page, first, server } = trial;
  const before = server.requests.length;
  const at_loss = await lose(trial);

  await page.goBack();
  const back = await ready(trial, "1", 2);
  recovered(back, ["2"]);

  const pop = back.pops.at(-1);
  assert.equal(pop.restored, false);
  assert.equal(pop.same, false);

  assert.equal(back.pixels.signature, first.pixels.signature);
  await retained(trial, "1", [null, "2", "1"]);

  const entered = await page.evaluate(() => window.__zones.navigate("/after/3/"));
  assert(entered);
  const next = await ready(trial, "3", 2);

  recovered(next, ["2", "1"]);
  assert.notEqual(next.pixels.signature, back.pixels.signature);
  assert.deepEqual(next.changes, ["1", "2", "1", "3"]);

  // The first /3/ was the old warm asset. The second is a new device lease.
  assert.deepEqual(server.requests.slice(before), ["3", "1", "3"]);
  await retained(trial, "3", [null, "2", "1", "3"]);
  await rest(page);

  return { ...at_loss, devices: next.devices, stale_resources: next.stale_resources,
    stale_leases: next.stale_leases, recovered: [back.zone, next.zone],
    signatures: [back.pixels.signature, next.pixels.signature] };
}
