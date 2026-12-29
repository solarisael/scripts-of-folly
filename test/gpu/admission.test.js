import { expect, test } from "bun:test";
import { gpu_lifecycle } from "../../src/gpu/admission.js";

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
