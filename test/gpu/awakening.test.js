import { expect, test } from "bun:test";
import { awakening } from "../../src/engine/awakening.js";
import { engine } from "../../src/engine/index.js";
import { gpu_lifecycle } from "../../src/gpu/admission.js";

function page() {
  const motion = Object.assign(new EventTarget(), { matches: false });
  const doc = {
    defaultView: {
      innerWidth: 1000,
      innerHeight: 600,
      matchMedia: () => motion,
      requestAnimationFrame() { throw new Error("second frame loop"); },
      setTimeout() { throw new Error("private awakening timer"); },
    },
  };

  function host(x, y, parentElement = null) {
    return {
      ownerDocument: doc,
      parentElement,
      getBoundingClientRect: () => ({ left: x - 20, top: y - 10, width: 40, height: 20 }),
    };
  }

  return { doc, host, motion };
}

test("windows and visible text share a center-out wave regardless of draw order", () => {
  const { doc, host } = page();
  const edge = awakening(host(70, 300));
  const top = awakening(host(500, 80));
  const text = awakening({ parentElement: null }, doc, { left: 480, right: 520, top: 290, bottom: 310 });
  const wave = [edge, top, text];

  expect(wave.map((item) => item.sample(0))).toEqual([0, 0, 0]);
  const [outer, middle, center] = wave.map((item) => item.sample(100));

  expect(center).toBeGreaterThan(middle);
  expect(middle).toBeGreaterThan(outer);
  for (let now = 200; now <= 1000; now += 100) {
    for (const item of wave) item.sample(now);
  }
  expect(wave.map((item) => item.sample(0))).toEqual([1, 1, 1]);
});

test("a central ancestor follows its off-center grandchild without promoting the whole subtree", () => {
  const { host } = page();
  const root = host(500, 300);
  const branch = host(490, 300, root);
  const parent = awakening(root);
  const leaf = awakening(host(110, 300, host(290, 300, branch)));
  const sibling = awakening(host(510, 300));
  const child = awakening(branch);

  for (const item of [parent, leaf, sibling, child]) {
    item.sample(0);
    item.sample(100);
  }

  expect(sibling.sample(200)).toBeGreaterThan(leaf.sample(200));
  expect(leaf.sample(200)).toBeGreaterThan(child.sample(200));
  expect(child.sample(200)).toBeGreaterThan(parent.sample(200));
});

test("cancelled descendants do not delay parents and disposed draws stay retired", () => {
  const { host } = page();
  const root = host(500, 300);
  const parent = awakening(root);
  const cancelled = awakening(host(100, 300, root));
  const other = awakening(host(600, 300));

  cancelled.dispose();
  parent.sample(0);
  other.sample(0);
  expect(parent.sample(100)).toBeGreaterThan(other.sample(100));
  parent.dispose();
  parent.dispose();
  expect(parent.sample(150)).toBe(1);
  expect(cancelled.sample(150)).toBe(1);
});

test("reduced motion and explicit still snap to a terminal picture", () => {
  const { doc, host, motion } = page();
  const active = awakening(host(500, 300));
  const still = awakening(host(500, 200));

  expect(still.sample(0, true)).toBe(1);
  expect(active.sample(0)).toBe(0);
  motion.matches = true;
  expect(active.sample(10)).toBe(1);
  const reduced = awakening({ ownerDocument: doc });

  expect(reduced.sample(0)).toBe(1);
  motion.matches = false;
  for (const item of [active, reduced, still]) expect(item.sample(30)).toBe(1);
});

test("a motion change between paints retires the whole document wave without a new tick", () => {
  const { doc, host, motion } = page();
  const { api } = engine(doc);
  const active = awakening(host(500, 300));
  const sibling = awakening(host(420, 200));

  active.sample(0);
  sibling.sample(0);
  const pending = awakening(host(300, 250));

  motion.matches = true;
  motion.dispatchEvent(new Event("change"));
  expect(api.awakening_enqueue(0, 0)).toBe(0);
  const reduced = awakening({ ownerDocument: doc });

  motion.matches = false;
  motion.dispatchEvent(new Event("change"));
  const fresh = awakening(host(250, 250));

  for (const item of [active, sibling, pending, reduced]) expect(item.sample(50)).toBe(1);
  expect(fresh.sample(50)).toBe(0);
  expect(fresh.sample(70)).toBeGreaterThan(0);
  fresh.dispose();
});

test("a sample observes a preference change before the media query event arrives", () => {
  const { host, motion } = page();
  const active = awakening(host(500, 300));
  const sibling = awakening(host(550, 300));

  active.sample(0);
  sibling.sample(0);
  const pending = awakening(host(520, 300));

  motion.matches = true;
  expect(active.sample(20, true)).toBe(1);
  motion.matches = false;
  expect(sibling.sample(40)).toBe(1);
  expect(pending.sample(40)).toBe(1);
});

test("route replacement cancels both DOM registrations and active WASM clocks", () => {
  const { doc, host } = page();
  const lifecycle = gpu_lifecycle(doc);
  const started = awakening(host(500, 300));

  started.sample(0);
  const pending = awakening(host(500, 300));

  lifecycle.swap(() => {});
  const replacement = awakening(host(100, 300));

  expect(started.sample(20)).toBe(1);
  expect(pending.sample(20)).toBe(1);
  expect(replacement.sample(20)).toBe(0);
  expect(replacement.sample(40)).toBeGreaterThan(0);
  lifecycle.stop();
  expect(replacement.sample(60)).toBe(1);
});
