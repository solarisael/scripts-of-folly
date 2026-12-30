import assert from "node:assert/strict";
import { ready, residency, rest, retained, run } from "./zone_checks.js";

const history_length = page => page.evaluate(() => history.length);

async function supersede(page, before) {
  await page.evaluate(() => window.__zones.hold("c"));
  await page.click("#c");
  await page.waitForFunction(() => window.__zones.snapshot().held === "c");

  const withheld = await run(page, "snapshot");
  assert.equal(withheld.prepared.at(-1), "c");
  assert.deepEqual(withheld.used, []);

  assert.equal(withheld.zone, "1");
  assert.equal(await history_length(page), before);
  await page.click("#d");
}

async function race(trial, before) {
  const { page, server, kind } = trial;
  const index = server.requests.length, aborted = [];
  const mid = kind === "mid";

  function record_abort(request) {
    if (request.failure().errorText === "net::ERR_ABORTED") aborted.push(new URL(request.url()).pathname.split("/")[2]);
  }

  page.on("requestfailed", record_abort);
  try {
    if (mid) await supersede(page, before);
    else for (const id of ["a", "b", "c", "d"]) await page.click(`#${id}`);

    const state = await ready(trial, "d");
    await Promise.all(server.pending);

    assert.deepEqual(server.requests.slice(index), mid ? ["c", "d"] : ["a", "b", "c", "d"]);
    assert.deepEqual(server.finished, mid ? ["c", "d"] : ["d", "c", "b", "a"]);

    assert.deepEqual(aborted.sort(), mid ? [] : ["a", "b", "c"]);
    assert.deepEqual(state.aborts, aborted);
    assert.deepEqual(state.retired, mid ? ["c"] : []);

    return { state, aborted, response_order: [...server.finished] };
  } finally {
    page.off("requestfailed", record_abort);
  }
}

async function check_winner(trial, state, before, seal_resources) {
  const { page, first } = trial;
  assert.equal(await history_length(page), before + 1);
  assert.deepEqual(state.changes, ["1", "d"]);

  assert.deepEqual(state.errors, []);
  assert.deepEqual(state.used, ["d"]);
  assert.notEqual(state.pixels.signature, first.pixels.signature);

  residency(state, ["1"], first.warm_zones);
  assert(state.resources <= first.resources + seal_resources, `GPU growth after slam: ${state.resources}`);
  await retained(trial, "d", ["1", "d"]);

  await rest(page);
}

async function replay(trial, target, reference) {
  const { page, first, server } = trial;
  const index = server.requests.length;
  const back = target === "1";

  if (back) await page.goBack();
  else await page.goForward();

  const state = await ready(trial, target);
  const pop = state.pops.at(-1);
  assert.equal(pop.zone, target);

  assert(pop.same && pop.restored);
  assert.equal(pop.pixels.signature, reference);
  assert.equal(state.pixels.signature, reference);

  assert.deepEqual(state.errors, []);
  assert.equal(server.requests.length, index);
  residency(state, [back ? "d" : "1"], first.warm_zones);

  await retained(trial, target, ["1", "d"]);

  return state;
}

export async function slam(trial, seal_resources) {
  const { page, first } = trial;
  const before = await history_length(page);
  const { state, aborted, response_order } = await race(trial, before);

  await check_winner(trial, state, before, seal_resources);
  const back = await replay(trial, "1", first.pixels.signature);

  assert.deepEqual(back.changes, ["1", "d", "1"]);
  assert(back.resources <= state.resources, `GPU growth on Back: ${back.resources}`);
  await rest(page);

  return { winner: state.zone, signature: state.pixels.signature, aborted, response_order, retired: state.retired, resources: state.resources,
    observers: state.observers, canvases: state.total_canvases, history: [before, await history_length(page)], back: back.zone };
}

async function fault(trial, name, winner) {
  const { page, url } = trial;
  const result = name === "fail" ? page.waitForResponse(`${url}fail/`) :
    new Promise(resolve => page.once("requestfailed", resolve));

  await page.click(`#${name}`);
  await page.waitForFunction(id => window.__zones.snapshot().errors.at(-1) === id, { timeout: 5000 }, name);
  const observed = await result;

  assert.equal(observed.url(), `${url}${name}/`);
  if (name === "fail") assert.equal(observed.status(), 500);
  else assert.equal(observed.failure().errorText, "net::ERR_CONNECTION_RESET");

  const state = await ready(trial, "d");
  residency(state, ["1"], []);
  assert.equal(state.pixels.signature, winner.pixels.signature);

  assert.equal(state.resources, winner.resources);
  assert.deepEqual(state.changes, winner.changes);
  await retained(trial, "d", ["1", "d"]);
}

export async function recover(trial, signature) {
  const { page, cdp, url, errors } = trial;
  const winner = await replay(trial, "d", signature);
  const reset = `${url}drop/`;

  function disconnect({ requestId }) {
    cdp.send("Fetch.failRequest", { requestId, errorReason: "ConnectionReset" }).catch(error => errors.push(error.message));
  }

  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: reset, requestStage: "Response" }] });
  cdp.on("Fetch.requestPaused", disconnect);

  try {
    await fault(trial, "fail", winner);
    await fault(trial, "drop", winner);
  } finally {
    cdp.off("Fetch.requestPaused", disconnect);
    await cdp.send("Fetch.disable");
  }

  await page.click("#recover");
  const state = await ready(trial, "26");
  residency(state, ["1", "d"], []);

  assert.deepEqual(state.errors, ["fail", "drop"]);
  assert.deepEqual(state.changes, ["1", "d", "1", "d", "26"]);
  await rest(page);

  return { failures: state.errors, recovery: state.zone };
}
