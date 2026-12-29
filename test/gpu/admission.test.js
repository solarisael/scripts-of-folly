import { expect, test } from "bun:test";
import { engine } from "../../src/engine/index.js";
import { gpu_lifecycle } from "../../src/gpu/admission.js";

test("nested swaps notify recovery once after the outer replacement", () => {
  const doc = {};
  const lifecycle = gpu_lifecycle(doc);
  const events = [];
  engine(doc).on("swapped", (epoch) => events.push(epoch));

  lifecycle.swap(() => {
    lifecycle.swap(() => events.push("inner"));
    events.push("outer");
  });

  expect(events).toEqual(["inner", "outer", 3]);
});

test("blocked Wasm leaves navigation functional without admitting graphics", () => {
  // Compilation is cached by the module. Exercise first import in isolation
  // so neither the CSP denial nor a successful compile leaks between tests.
  const script = `
    import assert from "node:assert/strict";
    const blocked = new WebAssembly.CompileError("CSP blocked Wasm");
    WebAssembly.Module = class { constructor() { throw blocked; } };
    const { gpu_lifecycle } = await import("../../src/gpu/admission.js");
    const { open_gpu } = await import("../../src/gpu/open_gpu.js");
    const doc = {};
    const owner = gpu_lifecycle(doc);
    const calls = [];
    const open = owner.open(() => calls.push("device"));
    const shared = open_gpu("auto", { document: doc });

    assert.ok(owner.failure);
    await Promise.all([open, shared].map(request =>
      assert.rejects(request, error => error === owner.failure)
    ));
    assert.equal(owner.requestFrame(() => calls.push("draw")), 0);
    owner.swap(() => calls.push("content"));
    owner.retire(() => calls.push("cleanup"));
    assert.deepEqual(calls, ["content", "cleanup"]);
  `;
  const result = Bun.spawnSync([process.execPath, "-e", script], { cwd: import.meta.dir });

  expect(result.exitCode, result.stderr.toString()).toBe(0);
});

test("a burst shares one opening slot per document, including after a failure", async () => {
  const doc = {};
  const owner = gpu_lifecycle(doc);
  const started = Promise.withResolvers();
  const device = Promise.withResolvers();
  const order = [];
  const first = owner.open(() => {
    order.push("first");
    started.resolve();
    return device.promise;
  });
  const second = gpu_lifecycle(doc).open(() => {
    order.push("second");
    throw new Error("no adapter");
  }).catch(error => error.message);
  const third = owner.open(() => order.push("third"));

  await started.promise;
  await gpu_lifecycle({}).open(() => order.push("elsewhere"));
  expect(order).toEqual(["first", "elsewhere"]);
  device.resolve("device");
  expect(await first).toBe("device");
  expect(await second).toBe("no adapter");
  await third;
  expect(order).toEqual(["first", "elsewhere", "second", "third"]);
});

test("a swap cancels obsolete work, retires late results and keeps the transition", async () => {
  const owner = gpu_lifecycle({});
  const started = Promise.withResolvers();
  const device = Promise.withResolvers();
  const order = [];
  const old = owner.open(() => {
    started.resolve();
    return device.promise;
  }).catch(error => error.name);
  const queued = owner.open(() => order.push("obsolete")).catch(error => error.name);
  const ring = owner.open(() => order.push("ring"), { persistent: true });

  await started.promise;
  const next = owner.swap(() => {
    const page = owner.open(() => order.push("page"));
    owner.retire(() => order.push("old context"));
    return page;
  });
  expect(await queued).toBe("AbortError");
  expect(order).toEqual([]);
  expect(await old).toBe("AbortError");
  await Promise.all([ring, next]);
  expect(order).toEqual(["old context", "ring", "page"]);
  device.resolve({ gpu: { dispose: () => order.push("late device") } });
  await device.promise;
  expect(order).toEqual(["old context", "ring", "page", "late device"]);
});

test("only the winning route starts, even across two swaps in the same task", async () => {
  const owner = gpu_lifecycle({});
  const order = [];
  const obsolete = owner.swap(() => owner.open(() => order.push("old")));
  const winner = owner.swap(() => owner.open(() => order.push("winner")));

  await expect(obsolete).rejects.toMatchObject({ name: "AbortError" });
  await winner;
  expect(order).toEqual(["winner"]);
});

test("caller cancellation also applies to document clients and cannot close another device", async () => {
  const owner = gpu_lifecycle({});
  const controller = new AbortController();
  const opened = [];
  const pending = owner.open(() => opened.push("menu"), {
    persistent: true, signal: controller.signal,
  });
  controller.abort(new Error("menu closed"));

  await expect(pending).rejects.toThrow("menu closed");
  await owner.open(() => opened.push("text"));
  expect(opened).toEqual(["text"]);
});

test("swap abort listeners acquire the new route signal", async () => {
  const owner = gpu_lifecycle({});
  let next;
  owner.signalFor().addEventListener("abort", () => {
    next = owner.open(() => "next");
  });

  owner.swap(() => {});
  expect(await next).toBe("next");
});

test("swap during dispatch cancels scoped frames and preserves unscoped callbacks", () => {
  const frames = [];
  const owner = gpu_lifecycle({ defaultView: {
    requestAnimationFrame: (fn) => frames.push(fn),
    cancelAnimationFrame() {},
  } });
  const calls = [];
  owner.requestFrame(() => owner.swap(() => {
    owner.requestFrame(() => calls.push("fresh"), { route: true });
  }));
  owner.requestFrame(() => calls.push("obsolete"), { route: true });
  owner.requestFrame(() => calls.push("persistent"));

  frames.shift()(10);
  expect(calls).toEqual(["persistent"]);
  frames.shift()(20);
  expect(calls).toEqual(["persistent", "fresh"]);
});

test("a stale queue head is rejected without reposting it or blocking the winner", async () => {
  const tasks = [];
  const doc = { defaultView: { scheduler: {
    postTask(task) {
      tasks.push(task);

      return Promise.resolve();
    },
  } } };
  const owner = gpu_lifecycle(doc);
  const calls = [];

  const stale = owner.open(() => calls.push("stale")).catch((error) => error.name);

  // Simulate native task dispatch between the atomic route change and
  // physical delivery of abort. No abort listener has removed the head.
  const { api } = engine(doc);
  api.route_swap();
  api.route_swapped();
  const next = owner.open(() => calls.push("next"));

  await tasks.shift()();
  expect(tasks).toEqual([]);
  expect(calls).toEqual(["next"]);
  expect(await stale).toBe("AbortError");
  await next;
});

test("a native answer between route invalidation and abort cannot strand the caller", async () => {
  const doc = {};
  const owner = gpu_lifecycle(doc);
  const { api } = engine(doc);
  const discarded = [];

  const late = owner.open(() => {
    api.route_swap();
    api.route_swapped();

    return "old";
  }, { discard: (answer) => discarded.push(answer) });

  await expect(late).rejects.toMatchObject({ name: "AbortError" });
  expect(discarded).toEqual(["old"]);
  expect(await owner.open(() => "winner")).toBe("winner");
});

test("stop withdraws the outstanding frame and fences a late browser callback", () => {
  const frames = [];
  const cancelled = [];
  const owner = gpu_lifecycle({ defaultView: {
    requestAnimationFrame: (fn) => frames.push(fn),
    cancelAnimationFrame: (id) => cancelled.push(id),
  } });
  const calls = [];

  owner.requestFrame(() => calls.push("before"));
  owner.requestFrame(() => calls.push("route"), { route: true });
  owner.stop();
  frames[0](42);

  expect(owner.requestFrame(() => calls.push("after"))).toBe(0);
  expect(cancelled).toEqual([1]);
  expect(frames).toHaveLength(1);
  expect(calls).toEqual([]);
});

test("explicit stop closes admission across swaps and still releases retired resources", async () => {
  const owner = gpu_lifecycle({});
  const calls = [];
  const request = () => owner.open(() => calls.push("device"), { persistent: true });
  const waiting = request();
  owner.retire(() => calls.push("retired"));
  owner.stop(new Error("reset"));
  owner.stop(new Error("again"));

  await expect(waiting).rejects.toThrow("reset");
  await expect(owner.swap(request)).rejects.toThrow("reset");
  expect(calls).toEqual(["retired"]);
});
