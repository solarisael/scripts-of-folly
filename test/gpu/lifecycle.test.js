import { expect, test } from "bun:test";
import { gpu_lifecycle } from "../../src/gpu/admission.js";
import { join_gpu_page, zone_id } from "../../src/gpu/lifecycle.js";
import { surfaces } from "../../src/gpu/snapshot.js";
import { fake_leg } from "./fake_leg.js";

function create_page() {
  const timers = new Map(), canvases = new Set();
  const doc = new EventTarget(), view = new EventTarget();
  let media_queries = 0;

  Object.assign(view, {
    setTimeout(callback, delay) {
      timers.set(callback, delay);

      return callback;
    },
    clearTimeout: (callback) => timers.delete(callback),
    matchMedia() {
      media_queries++;

      return new EventTarget();
    },
  });

  Object.assign(doc, {
    defaultView: view,
    visibilityState: "visible",
    body: {
      append(canvas) {
        canvas.parentElement = this;
        canvases.add(canvas);
      },
      querySelectorAll: () => canvases,
    },
    createElement: () => ({
      ownerDocument: doc,
      dataset: {},
      setAttribute() {},
      getContext() {},
      remove() { canvases.delete(this); },
    }),
  });

  function timer(delay) {
    for (const [callback, ms] of timers) if (ms === delay) return callback;

    throw new Error(`No pending ${delay} ms timer`);
  }

  return {
    view, doc, timers, timer, canvases,
    get queries() { return media_queries; },
    join(open_gpu, client = { release() {}, recover() {} }) {
      return join_gpu_page(doc, { open_gpu, zone: zone_id(0xffffffff) }, client, "composition");
    },
  };
}

test("a late loss retry cannot cancel the last client's hold or retire a replacement", async () => {
  const page = create_page();
  const loss = Promise.withResolvers(), released = Promise.withResolvers();
  const first = fake_leg().opened;
  first.gpu.lost = loss.promise;
  let opens = 0, recoveries = 0;
  const member = page.join(() => ++opens === 1 ? first : fake_leg().opened, {
    release: (reason, recoverable) => released.resolve({ reason, recoverable }),
    recover() { recoveries++; },
  });
  const renderer = await member.lifecycle.boot();
  expect(surfaces.has(renderer.canvas)).toBe(true);

  loss.reject(new Error("GPU lost"));
  expect((await released.promise).recoverable).toBe(true);
  expect(surfaces.has(renderer.canvas)).toBe(false);
  expect(page.canvases.size).toBe(0);
  const retry = page.timer(250);
  member.leave();
  expect(page.timers.has(retry)).toBe(false);
  const hold = page.timer(1500);
  retry();
  expect(page.timers.has(hold)).toBe(true);
  expect(recoveries).toBe(0);

  const next = page.join();
  const replacement = await next.lifecycle.boot();
  expect(opens).toBe(2);
  expect(page.timers.has(hold)).toBe(false);
  hold();
  expect(next.lifecycle.renderer).toBe(replacement);
  expect(page.canvases.has(replacement.canvas)).toBe(true);
  next.leave();
  page.timer(1500)();
  expect(page.canvases.size).toBe(0);
  gpu_lifecycle(page.doc).stop();
});

test("nonpersisted pagehide aborts admission, a visible join reopens, and stop fences all joins", async () => {
  const page = create_page();
  const admission = Promise.withResolvers(), retired = Promise.withResolvers();
  const late = fake_leg().opened;
  late.gpu.dispose = retired.resolve;
  let signal;
  const member = page.join((_, request) => {
    if (signal) return fake_leg().opened;

    signal = request.signal;

    return admission.promise;
  });
  const boot = member.lifecycle.boot();
  page.view.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
  expect(signal.aborted).toBe(true);
  expect(await boot).toBeNull();

  const next = page.join();
  const live = await next.lifecycle.boot();
  admission.resolve(late);
  await retired.promise;
  expect(next.lifecycle.renderer).toBe(live);
  expect(page.canvases.has(live.canvas)).toBe(true);
  member.leave();
  next.leave();
  expect(page.timers.size).toBeGreaterThan(0);

  gpu_lifecycle(page.doc).stop();
  expect(page.timers.size).toBe(0);
  expect(page.canvases.size).toBe(0);
  expect(next.lifecycle.dead).toBe(true);
  const queries = page.queries;
  const dead = page.join();
  expect(dead.lifecycle.dead).toBe(true);
  expect(await dead.lifecycle.boot()).toBeNull();
  expect(page.queries).toBe(queries);
  expect(page.timers.size).toBe(0);
});
