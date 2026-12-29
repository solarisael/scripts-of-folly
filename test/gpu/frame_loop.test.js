import { expect, test } from "bun:test";
import { engine } from "../../src/engine/index.js";
import { gpu_lifecycle } from "../../src/gpu/admission.js";
import { create_frame_budget } from "../../src/gpu/budget.js";
import { create_frame_loop } from "../../src/gpu/frame_loop.js";

const VISIBLE_STYLE = {
  display: "block",
  visibility: "visible",
  opacity: "1",
  overflow: "visible",
  overflowX: "visible",
  overflowY: "visible",
};

function make_item(parent = null) {
  const attributes = new Map();
  const target = {
    getAttribute: (name) => attributes.get(name) ?? null,
    setAttribute: (name, value) => attributes.set(name, value),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 20 }),
    parentElement: parent,
  };

  return {
    target,
    names: ["glow"],
    kind: "text",
    animated: true,
    handle: {},
    width: 100,
    height: 20,
    dpr: 1,
    presentation: {
      canvas: { parentNode: target, width: 0, height: 0, style: {} },
      context: { clearRect() {}, drawImage() {} },
    },
  };
}

function enqueue(queue, callback) {
  queue.push(callback);
  return callback;
}

function cancel(queue, callback) {
  const index = queue.indexOf(callback);

  if (index !== -1) queue.splice(index, 1);
}

// A page with one renderer whose `render` waits until the test releases it.
function make_page({ reduced_motion, fps = null }) {
  const frames = [];
  const timers = [];
  const first_render = Promise.withResolvers();
  const renders = [];
  const styles_read = [];
  let release = () => {};
  let now = 0;
  const element = { getAttribute: () => fps, clientWidth: 800, clientHeight: 600 };
  const view = {
    devicePixelRatio: 1,
    innerWidth: 800,
    innerHeight: 600,
    performance: { now: () => now },
    matchMedia: () => ({ matches: reduced_motion }),
    getComputedStyle: (node) => {
      styles_read.push(node);
      return VISIBLE_STYLE;
    },
    requestAnimationFrame: (callback) => enqueue(frames, callback),
    cancelAnimationFrame: (callback) => cancel(frames, callback),
    setTimeout: (callback) => enqueue(timers, callback),
    clearTimeout: (callback) => cancel(timers, callback),
  };
  const document_value = {
    nodeType: 9,
    defaultView: view,
    visibilityState: "visible",
    documentElement: element,
    body: element,
  };
  const lifecycle = {
    dead: false,
    renderer: {
      canvas: {},
      fit() {},
      render(entries) {
        first_render.resolve();
        renders.push(entries.length);
        return new Promise((resolve) => (release = resolve));
      },
    },
  };
  const items = new Map();
  const compositions = new Set();
  const budget = create_frame_budget({ now: () => now });
  const restored = [];
  const texts = new Set([{ root: document_value, items, restore_target: (target) => restored.push(target) }]);
  const frame = create_frame_loop({
    view,
    document_value,
    texts,
    compositions,
    budget,
    lifecycle,
  });
  return {
    frames, first_render: first_render.promise,
    timers,
    frame,
    budget,
    items,
    compositions,
    renders,
    styles_read, restored, texts, view, document_value, lifecycle,
    // Runs the frame that the loop asked for, after the timer that paces it.
    // False when the loop asked for none.
    run_frame(time = now + 1000 / 60) {
      now = time;
      for (const timer of timers.splice(0)) timer();
      const callback = frames.shift();
      if (!callback) return false;
      callback(time);
      return true;
    },
    async finish_render() {
      const drawing = frame.drawing;
      release();
      await drawing;
      await Promise.resolve();
    },
  };
}

test("a throwing capture cannot strand a queued draw or its siblings", async () => {
  const page = make_page({ reduced_motion: true });
  const item = make_item();
  page.items.set(item.target, item);
  const failure = new Error("capture");
  const errors = [];
  const report = globalThis.reportError;
  globalThis.reportError = (error) => errors.push(error);

  try {
    page.frame.schedule();
    page.frame.request_capture(() => { throw failure; });
    page.frame.request_capture(() => {
      page.frame.reset_clock();
      page.frame.invalidate();
      page.frame.schedule();
      errors.push("next");
    });
    page.run_frame();
  } finally {
    if (report) globalThis.reportError = report;
    else delete globalThis.reportError;
  }

  expect(errors).toEqual([failure, "next"]);
  await page.finish_render();
  expect(item.target.getAttribute("data-folly-gpu-text")).toBe("ready");
  expect(page.run_frame()).toBe(false);
});

test("swap inside capture drops the old batch but not a fresh route request", () => {
  const page = make_page({ reduced_motion: true });
  const route = gpu_lifecycle(page.document_value);
  const calls = [];

  page.frame.request_capture(() => route.swap(() => {
    page.frame.request_capture(() => calls.push("fresh"));
  }));
  page.frame.request_capture(() => calls.push("stale"));
  page.run_frame();
  expect(calls).toEqual([]);
  page.run_frame();
  expect(calls).toEqual(["fresh"]);
});

test("a capture-only tick can start a draw without requesting a second rAF", async () => {
  const page = make_page({ reduced_motion: true });
  const item = make_item();

  page.items.set(item.target, item);
  page.frame.request_capture(() => page.frame.schedule());
  page.run_frame();

  expect(page.renders).toEqual([1]);
  expect(page.frames).toEqual([]);
  await page.finish_render();
  expect(page.run_frame()).toBe(false);
});

test("cancelling a capture preserves a queued draw and drops capture-only rAFs", async () => {
  const page = make_page({ reduced_motion: true });
  const item = make_item();
  const calls = [];
  const capture = () => calls.push("capture");

  page.frame.request_capture(capture);
  page.frame.cancel_capture(capture);
  expect(page.run_frame()).toBe(false);

  page.items.set(item.target, item);
  page.frame.request_capture(capture);
  page.frame.schedule();
  page.frame.cancel_capture(capture);
  page.run_frame();
  await page.finish_render();

  expect(calls).toEqual([]);
  expect(page.renders).toEqual([1]);
});

test("swap and disposal cancel pacing timers, ticks, and pending captures", async () => {
  const page = make_page({ reduced_motion: false, fps: "5" });
  const route = gpu_lifecycle(page.document_value);
  const item = make_item();
  const calls = [];

  page.items.set(item.target, item);
  page.frame.schedule();
  page.run_frame(16);
  await page.finish_render();

  const [stale] = page.timers;

  page.frame.request_capture(() => calls.push("old"));
  route.swap(() => {});
  expect(page.frames).toEqual([]);
  expect(page.timers).toEqual([]);

  page.frame.schedule();
  page.run_frame(32);
  await page.finish_render();
  stale();
  expect(page.timers).toHaveLength(1);
  expect(page.frames).toEqual([]);

  page.frame.request_capture(() => calls.push("disposed"));
  page.frame.dispose();
  page.frame.schedule();
  page.frame.request_capture(() => calls.push("late"));
  expect(page.run_frame()).toBe(false);
  expect(calls).toEqual([]);
  expect(page.timers).toEqual([]);
});

test("a capture can revoke a pacing timer and use its own tick for the new draw", async () => {
  const page = make_page({ reduced_motion: true, fps: "5" });
  const item = make_item();

  page.items.set(item.target, item);
  page.frame.schedule();
  page.run_frame(16);
  await page.finish_render();

  page.frame.invalidate();
  page.frame.schedule();
  const [stale] = page.timers;

  page.frame.request_capture(() => page.frame.reset_clock());
  // A capture is due at the next refresh, before the pacing timeout.
  page.frames.shift()(32);

  expect(page.timers).toEqual([]);
  expect(page.renders).toEqual([1, 1]);
  stale();
  expect(page.frames).toEqual([]);
  await page.finish_render();
  expect(page.run_frame()).toBe(false);
});

test("a released renderer settling late cannot present or finish its replacement", async () => {
  const page = make_page({ reduced_motion: true });
  const item = make_item();
  const old = Promise.withResolvers();
  const renderer = page.lifecycle.renderer;

  page.items.set(item.target, item);
  page.lifecycle.renderer = { ...renderer, render: () => old.promise };
  page.frame.schedule();
  page.run_frame();

  const first = page.frame.drawing;

  page.frame.stop(true);
  page.lifecycle.renderer = renderer;
  page.frame.schedule();
  page.run_frame();

  const replacement = page.frame.drawing;

  old.resolve();
  await first;
  expect(page.frame.drawing).toBe(replacement);
  expect(item.target.getAttribute("data-folly-gpu-text")).toBeNull();
  await page.finish_render();
  expect(item.target.getAttribute("data-folly-gpu-text")).toBe("ready");
  expect(page.run_frame()).toBe(false);
});

test("visibility suspends a capture batch and resumes only unconsumed requests", () => {
  const page = make_page({ reduced_motion: true });
  const e = engine(page.document_value);
  const calls = [];
  const visibility = (hidden) => {
    page.document_value.visibilityState = hidden ? "hidden" : "visible";
    e.api.visibility_changed(hidden);
    e.emit("visibility", hidden);
  };

  page.frame.request_capture(() => {
    calls.push("hide");
    visibility(true);
  });
  page.frame.request_capture(() => calls.push("resume"));
  page.run_frame();
  expect(calls).toEqual(["hide"]);
  expect(page.run_frame()).toBe(false);

  visibility(false);
  page.run_frame();
  expect(calls).toEqual(["hide", "resume"]);
  expect(page.run_frame()).toBe(false);
});

test("a text submission error stops animation and cancels the pending refresh probe", async () => {
  const page = make_page({ reduced_motion: false, fps: "display" });
  const item = make_item();
  const failure = new Error("text marker");
  const errors = [];
  const report = globalThis.reportError;

  item.target.setAttribute = () => { throw failure; };
  page.items.set(item.target, item);
  globalThis.reportError = (error) => errors.push(error);

  try {
    page.frame.schedule();
    page.run_frame();
    await expect(page.frame.drawing).rejects.toBe(failure);
    await Promise.resolve();
  } finally {
    if (report) globalThis.reportError = report;
    else delete globalThis.reportError;
  }

  expect(errors).toEqual([failure]);
  expect(page.frame.drawing).toBeNull();
  expect(page.run_frame()).toBe(false);
});

test("changing motion revokes a pending presenter and repaints a still at time zero", async () => {
  const page = make_page({ reduced_motion: false });
  const item = make_item();

  page.items.set(item.target, item);
  page.frame.schedule();
  page.run_frame(5_000_000);
  await page.finish_render();
  page.run_frame(5_000_020);
  expect(page.frame.seconds).toBeCloseTo(0.02);

  page.frame.motion.matches = true;
  page.frame.reset_motion();
  page.frame.invalidate();
  page.frame.schedule();
  item.presented = false;
  item.target.setAttribute("data-folly-gpu-text", "pending");
  await page.finish_render();

  expect(item.target.getAttribute("data-folly-gpu-text")).toBe("pending");
  page.run_frame(5_000_040);
  await page.finish_render();
  expect(item.target.getAttribute("data-folly-gpu-text")).toBe("ready");
  expect(page.frame.seconds).toBe(0);
  expect(page.run_frame()).toBe(false);
});

test("reduced motion: an effect added during a frame gets the next frame", async () => {
  const page = make_page({ reduced_motion: true });
  const first = make_item();
  page.items.set(first.target, first);

  page.frame.schedule();
  expect(page.run_frame()).toBe(true);
  expect(page.renders).toEqual([1]);

  // The runtime prepares a second effect while the first frame is on the GPU.
  const second = make_item();
  page.items.set(second.target, second);
  page.frame.invalidate();
  page.frame.schedule();
  await page.finish_render();

  expect(page.run_frame()).toBe(true);
  expect(page.renders).toEqual([1, 2]);
  await page.finish_render();
  expect(second.target.getAttribute("data-folly-gpu-text")).toBe("ready");

  // The picture is now valid, so reduced motion asks for no more frames.
  expect(page.run_frame()).toBe(false);
});

test("scrolling a settled reduced-motion effect only draws newly visible ink", async () => {
  const page = make_page({ reduced_motion: true });
  const first = make_item();
  const second = make_item();
  let top = 700;
  second.target.getBoundingClientRect = () => ({ left: 0, top, width: 100, height: 20 });
  page.items.set(first.target, first);
  page.items.set(second.target, second);
  page.frame.schedule();
  page.run_frame();
  await page.finish_render();
  expect(page.restored).toEqual([second.target]);

  page.frame.check_visibility();
  page.run_frame();
  await page.finish_render();
  expect(page.renders).toEqual([1]);

  top = 80;
  page.frame.check_visibility();
  page.run_frame();
  await page.finish_render();
  expect(page.renders).toEqual([1, 1]);
  expect(second.target.getAttribute("data-folly-gpu-text")).toBe("ready");
  expect(page.run_frame()).toBe(false);
});

test("a renderer that skips display ticks does not set the display interval", async () => {
  const page = make_page({ reduced_motion: false, fps: "display" });
  const item = make_item();
  page.items.set(item.target, item);
  page.frame.schedule();
  page.run_frame(100);
  page.run_frame(108); // The display ticks while the renderer is still busy.
  await page.finish_render();
  page.run_frame(132);
  expect(page.budget.report().frame_ms).toBe(8);
  await page.finish_render();
  page.frame.stop();
});

test("one page tick draws text and both moving compositions against the same budget", async () => {
  const page = make_page({ reduced_motion: false });
  const text = make_item();
  page.items.set(text.target, text);
  const draws = [];
  for (const share of [2, 4]) {
    page.compositions.add({
      share,
      continues: true,
      wants_frame: () => true,
      draw: (now) => draws.push([share, now]),
    });
  }
  page.frame.schedule();
  page.frame.schedule();
  expect(page.frames.length).toBe(1);
  page.run_frame(125);
  await page.first_render;
  await page.finish_render();
  expect(draws).toEqual([[2, 125], [4, 125]]);
  expect(page.renders).toEqual([1]);
  expect(page.budget.report().effects.map((item) => item.share).sort()).toEqual([1, 2, 4]);
});

test("a resting composition takes no share or submission and leaves no tick queued", async () => {
  const page = make_page({ reduced_motion: false });
  let moving = true;
  let draws = 0;
  page.compositions.add({
    continues: true,
    wants_frame: () => moving,
    draw() { draws++; moving = false; },
  });
  page.frame.schedule();
  page.run_frame(32);
  await page.finish_render();
  // A final demand check may run. It must not submit even an empty atlas.
  if (page.run_frame(64)) await page.finish_render();
  expect(draws).toBe(1);
  expect(page.renders).toEqual([]);
  expect(page.budget.report().effects).toEqual([]);
  expect(page.run_frame(96)).toBe(false);
});

test("an invalidated still keeps the text fps limit between requests", async () => {
  const page = make_page({ reduced_motion: true, fps: "5" });
  const item = make_item();
  page.items.set(item.target, item);
  page.frame.schedule();
  page.run_frame(16);
  await page.finish_render();
  page.frame.invalidate();
  page.frame.schedule();
  expect(page.timers.length).toBe(1);
});

test("one frame reads the style of an ancestor that 20 effects share once", async () => {
  const page = make_page({ reduced_motion: true });
  const section = { parentElement: null };
  for (let index = 0; index < 20; index += 1) {
    const item = make_item(section);
    page.items.set(item.target, item);
  }

  page.frame.schedule();
  expect(page.run_frame()).toBe(true);
  await page.finish_render();
  expect(page.renders).toEqual([20]);
  expect(
    page.styles_read.filter((element) => element === section),
  ).toHaveLength(1);
  // And each target once.
  expect(page.styles_read).toHaveLength(21);
});

test("a shared tick clips across installs and doesn't inspect offscreen styles", async () => {
  const page = make_page({ reduced_motion: true });
  const section = { parentElement: null };
  let boxes = 0;
  section.getBoundingClientRect = () => {
    boxes++;
    return { left: 0, top: 0, right: 100, bottom: 20 };
  };
  const style = page.view.getComputedStyle;
  page.view.getComputedStyle = (node) => {
    const visible = style(node);
    return node === section ? { ...visible, overflow: "hidden" } : visible;
  };
  const one = make_item(section);
  const two = make_item(section);
  const clipped = make_item(section);
  clipped.target.getBoundingClientRect = () => ({ left: 100, top: 0, width: 100, height: 20 });
  const outside = make_item(section);
  outside.target.getBoundingClientRect = () => ({ left: 0, top: 600, width: 100, height: 20 });
  for (const item of [one, clipped, outside]) page.items.set(item.target, item);
  page.texts.add({ items: new Map([[two.target, two]]) });

  page.frame.schedule();
  page.run_frame();
  await page.finish_render();
  expect(page.renders).toEqual([2]);
  expect(page.restored).toEqual([clipped.target, outside.target]);
  expect(page.styles_read).not.toContain(outside.target);
  expect(page.styles_read.filter((element) => element === section)).toHaveLength(1);
  expect(boxes).toBe(1);
});

test.each([null, "60"])("60 Hz pacing (data-site-fps=%s) uses the first eligible display tick", async (fps) => {
  const page = make_page({ reduced_motion: false, fps });
  const item = make_item();
  page.items.set(item.target, item);
  page.frame.schedule();
  page.run_frame(100);
  await page.finish_render();
  expect(page.timers).toEqual([]);
  page.run_frame(108);
  expect(page.renders).toEqual([1]);
  page.run_frame(116.67);
  expect(page.renders).toEqual([1, 1]);
  await page.finish_render();
  page.frame.stop();
});

test("display mode rests after one shot, and an explicit scene draw wakes it once", async () => {
  const page = make_page({ reduced_motion: false, fps: "display" });
  const item = make_item();
  item.animated = false;
  page.items.set(item.target, item);
  page.frame.schedule();
  page.run_frame();
  await page.finish_render();
  expect(page.run_frame()).toBe(false);

  let submissions = 0;
  page.compositions.add({
    requested: true,
    wants_frame() { return this.requested; },
    draw() { submissions++; this.requested = false; return true; },
  });
  page.frame.schedule();
  page.run_frame();
  await page.finish_render();
  expect(submissions).toBe(1);
  expect(page.renders).toEqual([1]);
  expect(page.run_frame()).toBe(false);
});

test("hiding during a draw discards its presentation, even after a quick wake", async () => {
  const page = make_page({ reduced_motion: true });
  const item = make_item();
  page.items.set(item.target, item);
  page.frame.schedule();
  page.run_frame();
  page.frame.stop();
  page.frame.invalidate();
  page.frame.schedule();
  await page.finish_render();
  expect(item.target.getAttribute("data-folly-gpu-text")).toBeNull();
  page.run_frame();
  await page.finish_render();
  expect(item.target.getAttribute("data-folly-gpu-text")).toBe("ready");
  expect(page.run_frame()).toBe(false);
});
