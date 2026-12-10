import { expect, test } from "bun:test";
import { create_gpu_backend } from "../../src/gpu/backend.js";
import { create_frame_budget } from "../../src/gpu/budget.js";
import { create_frame_loop } from "../../src/gpu/frame_loop.js";
import { fake_leg } from "./fake_leg.js";

const STYLE = {
  display: "block",
  visibility: "visible",
  opacity: "1",
  overflow: "visible",
  overflowX: "visible",
  overflowY: "visible",
};
const WIDTH = 400;
const HEIGHT = 50;

// `count` effects of 400 x 50 CSS pixels at dpr 1, drawn by the backend on a
// fake leg. The canvas starts at 1 x 1 pixel. Each effect keeps the
// arguments of the last copy to its presenter in `copy`.
async function make_page(count) {
  const leg = fake_leg();
  const backend = await create_gpu_backend(
    { width: 1, height: 1, getContext() {} },
    leg.opened,
  );
  const frames = [];
  const timers = [];
  const root_element = { getAttribute: () => null };
  const view = {
    devicePixelRatio: 1,
    innerWidth: 800,
    innerHeight: 600,
    performance: { now: () => 0 },
    matchMedia: () => ({ matches: false }),
    getComputedStyle: () => STYLE,
    requestAnimationFrame: (callback) => frames.push(callback),
    cancelAnimationFrame() {},
    setTimeout: (callback) => timers.push(callback),
    clearTimeout() {},
  };
  const document_value = {
    nodeType: 9,
    visibilityState: "visible",
    documentElement: root_element,
    body: root_element,
  };
  const effects = [];
  for (let index = 0; index < count; index += 1) {
    const effect = { top: 0, copy: null };
    const attributes = new Map();
    effect.item = {
      target: {
        getAttribute: (name) => attributes.get(name) ?? null,
        setAttribute: (name, value) => attributes.set(name, value),
        getBoundingClientRect: () => ({
          left: 0,
          top: effect.top,
          width: WIDTH,
          height: HEIGHT,
        }),
        parentElement: null,
      },
      names: ["glow"],
      kind: "text",
      handle: await backend.prepare(
        {
          canvas: { width: WIDTH, height: HEIGHT },
          width: WIDTH,
          height: HEIGHT,
        },
        ["glow"],
        [{}],
      ),
      width: WIDTH,
      height: HEIGHT,
      dpr: 1,
      presentation: {
        canvas: { width: 0, height: 0, style: {} },
        context: {
          clearRect() {},
          drawImage: (...copy) => {
            effect.copy = copy;
          },
        },
      },
    };
    effects.push(effect);
  }
  const loop = create_frame_loop({
    view,
    document_value,
    root: document_value,
    items: new Map(effects.map(({ item }) => [item.target, item])),
    budget: create_frame_budget({ now: () => 0 }),
    lifecycle: {
      dead: false,
      renderer: backend,
      async recover(error) {
        throw error;
      },
    },
    restore_target() {},
  });
  return {
    leg,
    view,
    effects,
    // Puts the effects at `indices` in the viewport and the others far below.
    show(indices) {
      effects.forEach((effect, index) => {
        effect.top = indices.includes(index) ? 0 : 5000;
      });
    },
    async frame() {
      loop.schedule();
      for (const timer of timers.splice(0)) timer();
      frames.shift()(16);
      await loop.drawing;
    },
  };
}

const range = (from, to) =>
  Array.from({ length: to - from }, (_, index) => from + index);

test("the shared canvas grows to the largest batch, then the visible set changes with no resize", async () => {
  const page = await make_page(20);
  page.show(range(0, 20));
  await page.frame();
  // Two rows of ten tiles: 10 x 400 + 9 gaps of 2, by 2 x 50 + 1 gap.
  expect(page.leg.record.resizes).toEqual([[4018, 102]]);

  page.show(range(15, 20));
  await page.frame();
  page.show(range(0, 20));
  await page.frame();
  page.show([3]);
  await page.frame();
  expect(page.leg.record.resizes).toEqual([[4018, 102]]);
});

test("a small batch on the larger canvas draws and copies the tiles of a canvas of its own size", async () => {
  const grown = await make_page(20);
  grown.show(range(0, 20));
  await grown.frame();
  grown.show(range(15, 20));
  grown.leg.record.passes.length = 0;
  await grown.frame();

  // As before: a canvas of the size of the batch, which the pass fills.
  const exact = await make_page(5);
  exact.show(range(0, 5));
  await exact.frame();

  expect(grown.leg.record.surface.size).toEqual([4018, 102]);
  expect(exact.leg.record.surface.size).toEqual([2008, 50]);
  const [grown_pass] = grown.leg.record.passes;
  const [exact_pass] = exact.leg.record.passes;
  expect(grown_pass.options.viewport).toEqual({
    x: 0,
    y: 0,
    width: 2008,
    height: 50,
  });
  expect(exact_pass.options.viewport).toEqual(grown_pass.options.viewport);
  // The same frame size, rect and clip for each effect: the same pixels in
  // the same place.
  expect(grown_pass.draws).toHaveLength(5);
  expect(grown_pass.draws).toEqual(exact_pass.draws);
  // Each presenter copies the same source rectangle.
  grown.effects.slice(15).forEach((effect, index) => {
    expect(effect.copy.slice(1)).toEqual(exact.effects[index].copy.slice(1));
  });
});

test("a new devicePixelRatio keeps each presenter's backing until a new capture", async () => {
  const page = await make_page(1);
  page.show([0]);
  await page.frame();
  const { canvas } = page.effects[0].item.presentation;
  expect([canvas.width, canvas.height]).toEqual([400, 50]);

  page.view.devicePixelRatio = 1.5;
  await page.frame();
  // The tile has the new density; the copy fits it into the same backing.
  expect(page.effects[0].copy.slice(1)).toEqual([0, 0, 600, 75, 0, 0, 400, 50]);
  expect([canvas.width, canvas.height]).toEqual([400, 50]);
});
