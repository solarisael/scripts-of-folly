import { expect, test } from "bun:test";
import { create_page_transition } from "../src/transitions/index.js";

const native_transition = () => {
  const ready = Promise.withResolvers();
  const finished = Promise.withResolvers();
  let skipped = false;

  return {
    ready,
    finished,
    get skipped() {
      return skipped;
    },
    view: {
      ready: ready.promise,
      finished: finished.promise,
      skipTransition() {
        skipped = true;
        ready.reject(new Error("Skipped"));
      },
    },
  };
};

const transition_document = () => {
  const frames = new Map();
  const arcs = [];
  const classes = new Set();
  const properties = new Map();
  const animations = [];
  const events = [];
  const motion = { matches: false };
  let clock = 0;
  let next_frame = 0;
  const context = {
    setTransform() {},
    clearRect() {},
    beginPath() {},
    arc(x, y, radius) {
      arcs.push({ x, y, radius });
    },
    stroke() {},
  };
  const element = () => ({
    children: new Set(),
    style: { removeProperty() {} },
    getContext: () => context,
    setAttribute() {},
    removeAttribute() {},
    append(child) {
      this.children.add(child);
      child.parent = this;
    },
    remove() {
      this.parent?.children.delete(this);
      this.parent = null;
    },
    get isConnected() {
      return this.parent?.isConnected ?? false;
    },
  });
  const head = element();
  const body = element();
  head.parent = body.parent = { isConnected: true };
  const document = Object.assign(new EventTarget(), {
    defaultView: {
      innerWidth: 800,
      innerHeight: 600,
      matchMedia: () => motion,
      performance: { now: () => clock },
      CustomEvent,
      requestAnimationFrame(callback) {
        const frame = ++next_frame;
        frames.set(frame, callback);
        return frame;
      },
      cancelAnimationFrame(frame) {
        frames.delete(frame);
      },
    },
    documentElement: {
      classList: {
        add: (name) => classes.add(name),
        toggle: (name, present) =>
          present ? classes.add(name) : classes.delete(name),
      },
      style: {
        setProperty: (name, value) => properties.set(name, value),
        removeProperty: (name) => properties.delete(name),
      },
      animate: (_frames, options) => animations.push(options),
    },
    head,
    body,
    createElement: element,
    getElementById: (id) => [...head.children].find((child) => child.id === id),
    startViewTransition: () => {
      throw new Error("Unexpected native view transition");
    },
  });
  const tick = (now) => {
    clock = now;
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(now);
  };

  for (const phase of ["started", "finished"]) {
    document.addEventListener(`folly:transition-${phase}`, ({ detail }) => {
      events.push({ phase, ...detail });
    });
  }

  const create = (options) =>
    create_page_transition({
      document,
      colors: () => ({ ink: [0, 0, 0] }),
      ...options,
    });

  return {
    document,
    create,
    arcs,
    classes,
    properties,
    animations,
    events,
    motion,
    tick,
  };
};

test("a soft lead grows and then holds without drawing until navigation", () => {
  const { create, arcs, classes, tick } = transition_document();
  const transition = create();

  transition.lead();
  tick(90);
  tick(200);
  expect(arcs).toHaveLength(3);
  expect(arcs[1].radius).toBeGreaterThan(arcs[0].radius);
  expect(arcs[2].radius).toBeGreaterThan(arcs[1].radius);
  tick(400);
  tick(800);
  expect(arcs).toHaveLength(3);

  transition.end_lead();
  expect(classes.has("folly-transition-ink")).toBe(false);
  transition.dispose();
});

test("disposing while a painter opens releases it without painting", async () => {
  const { document } = transition_document();
  const opening = Promise.withResolvers();
  let draws = 0;
  let releases = 0;
  const transition = create_page_transition({
    document,
    open_painter: () => opening.promise,
  });
  const warming = transition.warm();

  transition.dispose();
  opening.resolve({
    draw: () => draws++,
    dispose: () => releases++,
  });
  await warming;
  transition.lead();
  await transition.warm();

  expect(draws).toBe(0);
  expect(releases).toBe(1);
  expect(document.body.children.size).toBe(0);
});

test("run prepares the ring before the snapshot and owns exactly one update", async () => {
  const { document, create, classes, arcs, animations, events, tick } =
    transition_document();
  const native = native_transition();
  const transition = create({ ring_ms: 400 });
  const order = [];
  document.startViewTransition = (update) => {
    expect(classes.has("folly-transition-ink")).toBe(true);
    order.push("snapshot");
    update();

    return native.view;
  };

  const done = transition.run(() => order.push("update"), {
    origin: [0.25, 0.5],
  });
  expect(order).toEqual(["snapshot", "update"]);
  expect(arcs).toHaveLength(0);
  native.ready.resolve();
  await native.view.ready;
  expect(arcs[0]).toEqual({ x: 200, y: 300, radius: 0 });
  expect(animations).toEqual([
    { duration: 400, pseudoElement: "::view-transition-new(root)" },
  ]);
  tick(200);
  expect(arcs[1].radius).toBeGreaterThan(0);
  native.finished.resolve();
  await done;
  tick(400);
  expect(arcs).toHaveLength(2);
  expect(classes.size).toBe(0);
  expect(events).toEqual([
    { phase: "started", mode: "ink", painter: "soft" },
    { phase: "finished", mode: "ink" },
  ]);
  transition.dispose();
});

test("join carries the host drop through a slow update without opening another transition", async () => {
  const { document, create, classes, events, tick } = transition_document();
  const start = document.startViewTransition;
  const native = native_transition();
  const draws = [];
  const transition = create({
    open_painter: () => ({ draw: (frame) => draws.push(frame), dispose() {} }),
  });
  await transition.warm();
  transition.lead([0.75, 0.25]);
  tick(60);
  const done = transition.join(native.view, { origin: [0, 0] });
  transition.end_lead();
  tick(300);
  const drop = draws.at(-1);
  expect(drop.radius).toBeGreaterThan(0);
  expect(document.startViewTransition).toBe(start);
  native.ready.resolve();
  await native.view.ready;
  expect(draws.at(-1)).toEqual(drop);
  expect(events).toEqual([{ phase: "started", mode: "ink", painter: "host" }]);
  tick(900);
  const ring = draws.at(-1);
  expect([ring.x, ring.y]).toEqual([600, 150]);
  expect(ring.radius).toBeGreaterThan(drop.radius);
  expect(classes.has("folly-transition-ink")).toBe(true);
  native.finished.resolve();
  await done;
  expect(events.at(-1)).toEqual({ phase: "finished", mode: "ink" });
  expect(classes.size).toBe(0);
  transition.dispose();
});

test("a replacement lead interrupts the ring and survives its late finish", async () => {
  const { create, classes, arcs, tick } = transition_document();
  const transition = create();
  const first = native_transition();
  const second = native_transition();
  const previous = transition.join(first.view, { origin: [0.25, 0.5] });
  first.ready.resolve();
  await first.view.ready;
  expect(arcs[0]).toEqual({ x: 200, y: 300, radius: 0 });

  transition.lead([0.5, 0.75]);
  expect(first.skipped).toBe(true);
  tick(100);
  const done = transition.join(second.view);
  first.finished.resolve();
  await previous;
  second.ready.resolve();
  await second.view.ready;
  tick(300);
  expect(classes.has("folly-transition-ink")).toBe(true);
  expect(arcs.at(-1).x).toBe(400);
  expect(arcs.at(-1).y).toBe(450);
  transition.dispose();
  expect(second.skipped).toBe(true);
  expect(classes.size).toBe(0);
  const count = arcs.length;
  tick(500);
  expect(arcs).toHaveLength(count);
  second.finished.resolve();
  await done;
});

test("skipping before ready clears the drop but waits for the update's outcome", async () => {
  const { create, classes, arcs, animations, events, tick } =
    transition_document();
  const native = native_transition();
  const transition = create();
  transition.lead();
  const done = transition.join(native.view);
  native.view.skipTransition();
  await Promise.resolve();
  tick(100);
  expect(classes.size).toBe(0);
  expect(arcs).toHaveLength(1);
  expect(animations).toHaveLength(0);
  expect(events).toHaveLength(1);
  const failure = new Error("Update failed");
  native.finished.reject(failure);
  await expect(done).rejects.toBe(failure);
  expect(events.at(-1)).toEqual({ phase: "finished", mode: "ink" });
  transition.dispose();
});

test("joining a fade ends a pending ink drop and releases the duration on finish", async () => {
  const { create, classes, properties, arcs, animations, tick } =
    transition_document();
  const native = native_transition();
  let mode = "ink";
  const transition = create({ mode: () => mode, fade_ms: 325 });
  transition.lead();
  mode = "fade";
  const done = transition.join(native.view);
  native.ready.resolve();
  await native.view.ready;
  tick(90);
  expect([...classes]).toEqual(["folly-transition-fade"]);
  expect(properties.get("--folly-transition-ms")).toBe("325ms");
  expect(arcs).toHaveLength(1);
  expect(animations).toHaveLength(0);
  native.finished.resolve();
  await done;
  expect(properties.size).toBe(0);
  expect(classes.size).toBe(0);
  transition.dispose();
});

for (const reason of ["off", "reduced motion", "missing API"]) {
  test(`${reason}: run updates directly and join skips without painting`, async () => {
    const { document, create, motion, events, arcs, classes } =
      transition_document();

    if (reason === "missing API") delete document.startViewTransition;

    motion.matches = reason === "reduced motion";
    const transition = create({
      mode: () => (reason === "off" ? "off" : "ink"),
    });
    transition.lead();
    let updates = 0;
    await transition.run(() => updates++);
    expect(updates).toBe(1);
    const native = native_transition();
    const done = transition.join(native.view);
    expect(native.skipped).toBe(true);
    native.finished.resolve();
    await done;
    expect(classes.size).toBe(0);
    expect(arcs).toHaveLength(0);
    expect(events).toHaveLength(0);
    transition.dispose();
  });
}

test("a failed native start releases the lead without replaying the change", async () => {
  const { create, classes, arcs, tick } = transition_document();
  const transition = create();
  transition.lead();
  let updates = 0;
  await expect(transition.run(() => updates++)).rejects.toThrow(
    "Unexpected native view transition",
  );
  tick(200);
  expect(updates).toBe(0);
  expect(arcs).toHaveLength(1);
  expect(classes.size).toBe(0);
  transition.dispose();
});
