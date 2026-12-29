import { expect, test } from "bun:test";
import { engine } from "../../src/engine/index.js";
import { gpu_lifecycle } from "../../src/gpu/admission.js";
import { restore_snapshot } from "../../src/gpu/snapshot.js";
import { scene_for } from "../../src/scene/index.js";
import { fake_leg } from "../gpu/fake_leg.js";

function element(doc) {
  const attributes = new Map();

  return {
    nodeType: 1, ownerDocument: doc, dataset: {}, width: 64, height: 32,
    style: { opacity: "", zIndex: "", removeProperty() {} },
    setAttribute: (name, value) => attributes.set(name, value),
    getAttribute: (name) => attributes.get(name) ?? null,
    removeAttribute: (name) => attributes.delete(name),
    matches(selector) { return selector.includes(`.${this.className}`); },
    getContext: () => ({ clearRect() {} }),
    remove() { this.parentElement = null; },
  };
}

// Use real page, admission, frame and compositor ownership. The test controls
// the display clock, device, and asynchronous plane builds independently.
function page() {
  const frames = new Map(), timers = new Map();
  let id = 0, now = 0;
  const view = Object.assign(new EventTarget(), {
    performance: { now: () => now },
    requestAnimationFrame(callback) {
      frames.set(++id, callback);
      return id;
    },
    cancelAnimationFrame: (key) => frames.delete(key),
    setTimeout(callback) {
      timers.set(++id, callback);
      return id;
    },
    clearTimeout: (key) => timers.delete(key),
  });

  const doc = Object.assign(new EventTarget(), {
    nodeType: 9, visibilityState: "visible", defaultView: view,
    createElement: () => element(doc),
    body: { append(node) { node.parentElement = this; } },
  });
  view.document = doc;
  const canvas = element(doc);
  const scene = scene_for(doc);
  const layer = scene.layer(element(doc));

  function run(queue) {
    const callbacks = [...queue.values()];
    queue.clear();
    for (const callback of callbacks) callback(now);
  }

  return {
    doc, canvas, scene, layer,
    compose: (options) => scene.compose(canvas, { open_gpu: () => fake_leg().opened, ...options }),
    tick() { now += 20; run(frames); },
    retry: () => run(timers),
    visibility(state) {
      doc.visibilityState = state;
      doc.dispatchEvent(new Event("visibilitychange"));
    },
    stop: () => gpu_lifecycle(doc).stop(),
  };
}

const drain = () => new Promise((resolve) => setTimeout(resolve, 0));

test("snapshot repair preserves just the lifetime of a standalone output", async () => {
  const host = page();
  const { canvas, doc } = host;
  doc.body.append(canvas);
  canvas.className = "folly-gpu-canvas";
  const output = await host.compose();

  await expect(host.compose()).rejects.toThrow("already has a compositor");
  restore_snapshot(canvas);
  expect(canvas.parentElement).toBe(doc.body);

  output.dispose();
  restore_snapshot(canvas);
  expect(canvas.parentElement).toBeNull();
  host.stop();
});

test("blocked Wasm rejects composition before taking ownership of a host canvas", () => {
  // Exercise first compilation without poisoning other documents' module cache.
  const script = `
    import assert from "node:assert/strict";
    WebAssembly.Module = class {
      constructor() { throw new WebAssembly.CompileError("CSP blocked Wasm"); }
    };
    const { engine } = await import("../../src/engine/index.js");
    const { scene_for } = await import("../../src/scene/index.js");
    const { surfaces } = await import("../../src/gpu/snapshot.js");
    const doc = Object.assign(new EventTarget(), { nodeType: 9, defaultView: null });
    const scene = scene_for(doc);
    const canvas = { nodeType: 1, ownerDocument: doc, getContext() { assert.fail("canvas acquired"); } };
    const owner = engine(doc);

    assert.ok(owner.failure);
    await assert.rejects(scene.compose(canvas), error => error === owner.failure);
    assert.equal(scene.owner(canvas), null);
    assert.equal(surfaces.has(canvas), false);
  `;
  const result = Bun.spawnSync([process.execPath, "-e", script], { cwd: import.meta.dir });

  expect(result.exitCode, result.stderr.toString()).toBe(0);
});

test("a stopped engine refuses to acquire a canvas or open the GPU", async () => {
  const host = page();
  host.stop();
  let opened = false;

  await expect(host.compose({ open_gpu() { opened = true; } })).rejects.toThrow();
  expect(opened).toBe(false);
  expect(host.scene.owner(host.canvas)).toBeNull();
});

test("a build rejection while hidden settles the request and allows another render", async () => {
  const host = page();
  const output = await host.compose();
  const entered = Promise.withResolvers(), build = Promise.withResolvers();
  let first = true;
  output.plane(host.layer, {
    build() {
      if (!first) return {};
      first = false;
      entered.resolve();
      return build.promise;
    },
    draw() {},
  });

  const result = output.render();
  host.tick();
  await entered.promise;
  host.visibility("hidden");
  const error = new Error("Interrupted plane build");
  build.reject(error);
  await expect(result).rejects.toBe(error);
  await drain();

  host.visibility("visible");
  const next = output.render();
  host.tick();
  expect(await next).toBe(true);
  output.dispose();
  host.stop();
});

test("a failing disposer does not strand other inputs retired during the draw", async () => {
  const host = page();
  const output = await host.compose();
  let retired = 0;
  const first = output.plane(host.layer, {
    build: () => ({ dispose() { retired++; } }),
    draw() {},
  });
  const second = output.plane(host.layer, {
    build: () => ({ dispose() { throw new Error("Input failed to retire"); } }),
    draw() {
      first.dispose();
      second.dispose();
    },
  });

  const result = output.render();
  host.tick();
  await expect(result).rejects.toThrow("Composition input cleanup failed");
  expect(retired).toBe(1);
  await drain();
  output.dispose();
  host.stop();
});

test("device loss interrupts a build, notifies before rejection and retires its late result", async () => {
  const host = page();
  const events = [];
  const output = await host.compose({
    on_release: (_, recoverable) => events.push(recoverable ? "released" : "failed"),
    on_recover: () => events.push("recovered"),
  });
  const entered = Promise.withResolvers(), stale = Promise.withResolvers();
  let builds = 0;
  output.plane(host.layer, {
    build() {
      if (++builds > 1) return {};
      entered.resolve();
      return stale.promise;
    },
    draw() {},
  });

  const result = output.render().catch((reason) => {
    events.push("rejected");
    throw reason;
  });
  host.tick();
  await entered.promise;
  const loss = new Error("Lost device");
  engine(host.doc).lost(loss);
  await expect(result).rejects.toBe(loss);
  expect(events).toEqual(["released", "rejected"]);

  host.retry();
  await drain();
  expect(events).toEqual(["released", "rejected", "recovered"]);
  const next = output.render();
  host.tick();
  expect(await next).toBe(true);

  let retired = 0;
  stale.resolve({ dispose() { retired++; } });
  await drain();
  expect(retired).toBe(1);
  expect(output.stats.frames).toBe(1);
  output.dispose();
  host.stop();
});

test("a window joining during backoff can abort without consuming a sibling's retry", async () => {
  const host = page();
  const first = await host.compose();
  engine(host.doc).lost(new Error("Lost device"));

  const canvas = element(host.doc);
  const controller = new AbortController();
  const released = Promise.withResolvers();
  const joining = host.scene.compose(canvas, {
    signal: controller.signal,
    on_release: (_, recoverable) => released.resolve(recoverable),
    on_recover() { throw new Error("An aborted compositor recovered"); },
  });

  expect(await released.promise).toBe(true);
  controller.abort();
  await expect(joining).rejects.toThrow("disposed");

  host.retry();
  await drain();
  const render = first.render();
  host.tick();
  expect(await render).toBe(true);

  const replacement = await host.scene.compose(canvas);
  replacement.dispose();
  first.dispose();
  host.stop();
});

test("a transient loss during initial opening keeps an opted-in owner until retry", async () => {
  const host = page();
  const entered = Promise.withResolvers(), stale = Promise.withResolvers();
  const events = [];
  let attempts = 0;
  const opening = host.compose({
    open_gpu() {
      if (++attempts > 1) return fake_leg().opened;
      entered.resolve();
      return stale.promise;
    },
    on_release: (_, recoverable) => events.push(recoverable),
    on_recover: () => events.push("recovered"),
  });

  await entered.promise;
  engine(host.doc).lost(new Error("Opening interrupted"));
  await drain();
  expect(events).toEqual([true]);
  host.retry();
  const output = await opening;
  expect(events).toEqual([true, "recovered"]);
  expect(output.format).toBe("rgba8unorm");

  stale.resolve(fake_leg().opened);
  await drain();
  output.dispose();
  host.stop();
});
