import assert from "node:assert/strict";

async function exercise(page, url, backend, rounds) {
  const errors = [];
  const times = { startup: [], interaction: [], return: [] };
  const run = (name, id) => page.evaluate((n, value) => window.routes[n](value), name, id);

  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
    if (msg.type() === "warn") console.warn(backend, msg.text());
  });

  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  await page.bringToFront();

  async function check(id, restores, phase, action) {
    const start = performance.now();
    await action();

    try {
      await page.waitForFunction((expected) => {
        const s = window.routes?.status();

        return s?.id === expected && s.live && s.ready && s.backend;
      }, { timeout: 10000 }, id);
    } catch (error) {
      console.error(backend, id, errors, await page.evaluate(() => window.routes?.status()));
      throw error;
    }

    times[phase].push(Math.round(performance.now() - start));
    const { same, ...status } = await run("status");

    if (phase !== "startup" && !same) errors.push(`Renderer replaced on ${id}`);

    assert.deepEqual(status, {
      id, restores, failures: [], backend,
      renderers: 1, windows: 1, presenters: 1, state: "live", live: true, ready: true,
    });
  }

  await check("start", 0, "startup", () => page.goto(`${url}?backend=${backend}`));
  await check("gap", 0, "interaction", () => run("gap"));

  let previous = "gap";
  for (let i = 0; i < rounds; i++) {
    const id = `page-${i}`;

    await check(id, i * 2, "interaction", () => run("push", id));
    await check(previous, i * 2 + 1, "return", () => run("back"));
    await check(id, i * 2 + 2, "return", () => run("forward"));
    previous = id;
  }

  const { before, idle } = await run("rest");
  assert(before > 0, "No GPU calls observed during startup or navigation");
  assert.equal(idle, 0, `${backend}: GPU submissions at rest`);

  await run("stop");
  assert.equal((await run("status")).renderers, 0);
  assert.deepEqual(errors, []);
  console.log(`${backend}: ${rounds} double swaps, ${rounds * 2} history restores; elapsed ms`, times);
}

export async function check_routes(browser, url, rounds) {
  const failures = [];
  for (const backend of ["webgpu", "webgl2"]) {
    const page = await browser.newPage();

    try {
      await exercise(page, url, backend, rounds);
    } catch (error) {
      console.error(backend, error);
      failures.push(backend);
    } finally {
      await page.close();
    }
  }
  assert.deepEqual(failures, [], "Route stress failed");
}
