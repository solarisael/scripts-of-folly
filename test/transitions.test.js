import { expect, test } from "bun:test";
import {
  bind_htmx_navigation,
  create_page_transition,
} from "../src/transitions/index.js";

const transition_document = () => {
  const frames = new Map();
  const radii = [];
  const classes = new Set();
  let clock = 0;
  let next_frame = 0;
  const context = {
    setTransform() {},
    clearRect() {},
    beginPath() {},
    arc(_x, _y, radius) {
      radii.push(radius);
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
      matchMedia: () => ({ matches: false }),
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
      style: { removeProperty() {} },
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

  return { document, radii, classes, tick };
};

test("a soft lead grows and then holds without drawing until navigation", () => {
  const { document, radii, classes, tick } = transition_document();
  const transition = create_page_transition({
    document,
    colors: () => ({ ink: [0, 0, 0] }),
  });

  transition.lead();
  tick(90);
  tick(200);
  expect(radii).toHaveLength(3);
  expect(radii[1]).toBeGreaterThan(radii[0]);
  expect(radii[2]).toBeGreaterThan(radii[1]);
  tick(400);
  tick(800);
  expect(radii).toHaveLength(3);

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

test("an unconsumed htmx override restores the existing transition method", async () => {
  const document = new EventTarget();
  document.defaultView = {};
  const original_start = (update) => update();
  document.startViewTransition = original_start;
  const transition = {
    mode: () => "ink",
    run() {
      throw new Error("A canceled swap took over an unrelated transition");
    },
  };
  const binding = bind_htmx_navigation({}, transition, {
    target: "#page",
    document,
    animate_history: false,
  });

  document.addEventListener("htmx:beforeTransition", (event) => {
    event.preventDefault();
  });
  const allowed = document.dispatchEvent(
    new CustomEvent("htmx:beforeTransition", {
      detail: { target: { matches: (selector) => selector === "#page" } },
      cancelable: true,
    }),
  );
  expect(allowed).toBe(false);
  await Promise.resolve();

  expect(document.startViewTransition(() => "native update"))
    .toBe("native update");
  binding.unbind();
  expect(document.startViewTransition).toBe(original_start);
});
