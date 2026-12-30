import { expect, test } from "bun:test";
import { create_zone_preparer } from "../../src/zones/warm.js";

const resources = () => ({});

test("unavailable GPU leaves native ink, but a canceled open still rejects", async () => {
  const controller = new AbortController();
  const prepare = create_zone_preparer({
    resources,
    open() { throw new Error("No adapter"); },
  });

  expect(await prepare(controller)).toBeUndefined();

  const canceled = create_zone_preparer({
    resources,
    async open() {
      controller.abort(new Error("Superseded"));
      throw new Error("Device unavailable");
    },
  });

  await expect(canceled(controller)).rejects.toThrow("Superseded");
});

test("a lease that arrives after abort is returned without preparing", async () => {
  const controller = new AbortController();
  let released = 0;

  const prepare = create_zone_preparer({
    resources,
    async open() {
      controller.abort(new Error("Gone"));
      return { kind: "webgl2", gpu: { dispose() { released++; } } };
    },
  });

  await expect(prepare(controller)).rejects.toThrow("Gone");
  expect(released).toBe(1);
});

test("abort during preparation returns the lease immediately and only once", async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers(), work = Promise.withResolvers();
  let released = 0;

  const gpu = {
    dispose() { released++; },
    settled() { started.resolve(); return work.promise; },
  };
  const prepare = create_zone_preparer({ resources, open: () => ({ kind: "webgl2", gpu }) });

  const result = prepare(controller);
  await started.promise;
  controller.abort(new Error("Lost"));
  expect(released).toBe(1);

  work.resolve();
  await expect(result).rejects.toThrow("Lost");
  expect(released).toBe(1);
});

test("after publication the resident page alone owns disposal", async () => {
  const controller = new AbortController();
  let released = 0;

  const gpu = { dispose() { released++; }, settled: () => Promise.resolve() };
  const prepare = create_zone_preparer({ resources, open: () => ({ kind: "webgl2", gpu }) });
  const lease = await prepare(controller);

  controller.abort();
  expect(released).toBe(0);

  lease.dispose();
  lease.dispose();
  expect(released).toBe(1);
});

test("compiler errors after admission propagate and release the partial lease", async () => {
  let released = 0;
  const gpu = { dispose() { released++; } };
  const api = { draw: () => ({ compile() { throw new Error("Invalid shader"); } }) };

  const prepare = create_zone_preparer({
    resources: () => ({ draws: [{}] }),
    open: () => ({ kind: "webgl2", api, gpu }),
  });

  await expect(prepare(new AbortController())).rejects.toThrow("Invalid shader");
  expect(released).toBe(1);
});
