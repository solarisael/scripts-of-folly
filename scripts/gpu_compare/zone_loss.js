import assert from "node:assert/strict";
import { ready, residency, rest, retained, run } from "./zone_checks.js";

async function lose(trial) {
  const { page, first } = trial;

  await page.click("#next");
  const second = await ready(trial, "2");
  assert.notEqual(first.pixels.signature, second.pixels.signature);

  await page.click("#next");
  const before = await ready(trial, "3");
  residency(before, ["1", "2"], ["4", "adjacent"]);

  assert.deepEqual(before.used, ["2", "3"]);
  assert.notEqual(second.pixels.signature, before.pixels.signature);
  await rest(page);

  // Hold off NEW speculation, not the work whose retirement is under test.
  // Both old neighbours must still be present when the device goes away.
  const at_loss = await page.evaluate(() => {
    navigator.connection.saveData = true;
    navigator.connection.dispatchEvent(new Event("change"));
    return window.__zones.snapshot();
  });

  // Zone 1 is static. Zone 2 must still own its prepared lease while parked.
  residency(at_loss, ["1", "2"], ["4", "adjacent"]);
  assert(at_loss.prepared.includes("2") && !at_loss.retired.includes("2"));

  const after = await run(page, "lose");
  assert.equal(after.zone, "3");
  assert.equal(after.pixels.signature, before.pixels.signature);

  assert.equal(after.parked + after.warm, 0);
  assert.equal(after.stale_resources + after.stale_leases, 0);
  assert.deepEqual(after.retired.toSorted(), before.prepared.toSorted());

  return { parked: at_loss.parked_zones, warm: at_loss.warm_zones, retired: after.retired,
    parked_signature: second.pixels.signature, leases_at_loss: at_loss.leases };
}

function recovered(state, owners) {
  assert.deepEqual(state.errors, []);
  assert.equal(state.stale_resources + state.stale_leases, 0);
  residency(state, owners, [], "3");
}

export async function loss(trial) {
  const { page, server } = trial;
  const before = server.requests.length;
  const at_loss = await lose(trial);

  await page.goBack();
  const back = await ready(trial, "2", 2);
  recovered(back, ["3"]);

  const pop = back.pops.at(-1);
  assert.equal(pop.restored, false);
  assert.equal(pop.same, false);

  assert.equal(back.pixels.signature, at_loss.parked_signature);
  await retained(trial, "2", [null, null, "3", "2"]);

  const entered = await page.evaluate(() => window.__zones.navigate("/after/4/"));
  assert(entered);
  const next = await ready(trial, "4", 2);

  recovered(next, ["3", "2"]);
  assert.notEqual(next.pixels.signature, back.pixels.signature);
  assert.deepEqual(next.changes, ["1", "2", "3", "2", "4"]);

  // Both the old parked and the old warm resource need fresh leases.
  assert.deepEqual(server.requests.slice(before), ["3", "4", "2", "4"]);
  await retained(trial, "4", [null, null, "3", "2", "4"]);
  await rest(page);

  return { ...at_loss, devices: next.devices, stale_resources: next.stale_resources,
    stale_leases: next.stale_leases, recovered: [back.zone, next.zone],
    signatures: [back.pixels.signature, next.pixels.signature] };
}
