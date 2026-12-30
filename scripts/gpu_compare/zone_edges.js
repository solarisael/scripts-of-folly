import assert from "node:assert/strict";
import { resolve } from "node:path";

// Use an independent static document. Exercise the public package entry with
// real Response, DOMParser, browser history, idle callbacks and transitions.
async function edges(source) {
  const blob = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  const { create_zone_router, ZONE_RING } = await import(blob);

  URL.revokeObjectURL(blob);

  if (!navigator.connection) Object.defineProperty(navigator, "connection", { value: new EventTarget() });
  const connection = navigator.connection;

  const started = Promise.withResolvers();
  const late = Promise.withResolvers(), release = Promise.withResolvers();

  const changes = [], errors = [], requests = [];
  let aborted = 0, disposed = 0;

  function policy(value) {
    Object.defineProperty(connection, "saveData", { value, configurable: true });
    connection.dispatchEvent(new Event("change"));
  }

  const router = create_zone_router({
    max_inflight: 1,
    fetch(url, options) {
      const path = new URL(url).pathname;
      requests.push(path);

      if (path === "/after/a/") {
        options.signal.addEventListener("abort", () => aborted++);
        started.resolve();
      }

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

  const at_abort = { aborted, requests: [...requests], cold: router.ring("/after/a/") === ZONE_RING.COLD };

  const original = document.querySelector("main");

  const rejected = [];
  for (const href of ["/after/missing/", "/after/malformed/"]) rejected.push(await router.navigate(href));

  const intact = document.querySelector("main") === original && location.pathname === "/after/1/";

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

  router.dispose();

  return { at_abort, rejected, errors, intact, result, disposed, remembered, changes, skipped, back, restored };
}

export async function check_zone_edges(browser, url) {
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../../src/zones/index.js")], target: "browser", format: "esm",
  });

  assert.equal(build.outputs.length, 1);

  const source = await build.outputs[0].text();
  const page = await browser.newPage();

  const errors = [];
  page.on("pageerror", error => errors.push(error.message));

  try {
    await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);
    await page.goto(`${url}1/?baseline`);
    await page.bringToFront();

    const timeout = AbortSignal.timeout(12000);
    const report = await Promise.race([
      page.evaluate(edges, source),
      new Promise((_, reject) => timeout.addEventListener("abort", () => reject(timeout.reason), { once: true })),
    ]);
    await page.waitForFunction(() => !document.activeViewTransition);

    assert.deepEqual(report, {
      at_abort: { aborted: 1, requests: ["/after/a/"], cold: true },
      rejected: [false, false], errors: ["/after/missing/", "/after/malformed/"], intact: true,
      result: [false, true], disposed: 1, remembered: true, changes: ["4", "1"],
      skipped: false, back: true, restored: true,
    });

    assert.deepEqual(errors, []);
    console.log("zones navigation edges:", JSON.stringify(report));
  } finally {
    await page.close();
  }
}
