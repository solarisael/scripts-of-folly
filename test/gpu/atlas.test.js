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
async function make_page(count, width = WIDTH, height = HEIGHT) {
  const leg = fake_leg();
  const backend = await create_gpu_backend(
    { width: 1, height: 1, getContext() {} },
    leg.opened,
  );
  const frames = [];
  const timers = [];
  const root_element = { getAttribute: () => null };
  let now = 0;
  const view = {
    devicePixelRatio: 1,
    innerWidth: 800,
    innerHeight: 600,
    performance: { now: () => now },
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
          width,
          height,
        }),
        parentElement: null,
      },
      names: ["glow"],
      kind: "text",
      animated: true,
      handle: await backend.prepare(
        {
          canvas: { width: Math.ceil(width), height: Math.ceil(height) },
          width,
          height,
        },
        ["glow"],
        [{ intensity: 1 }],
      ),
      width,
      height,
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
  const items = new Map(effects.map(({ item }) => [item.target, item]));
  const loop = create_frame_loop({
    view,
    document_value,
    texts: new Set([{ root: document_value, items, restore_target() {} }]),
    compositions: new Set(),
    budget: create_frame_budget({ now: () => now }),
    lifecycle: {
      dead: false,
      renderer: backend,
      async recover(error) {
        throw error;
      },
    },
  });

  return {
    leg,
    view,
    effects,
    backend,
    // Puts the effects at `indices` in the viewport and the others far below.
    show(indices) {
      effects.forEach((effect, index) => {
        effect.top = indices.includes(index) ? 0 : 5000;
      });
    },
    async frame() {
      loop.schedule();
      for (const timer of timers.splice(0)) timer();
      now += 1000 / 60;
      frames.shift()(now);
      await loop.drawing;
      await Promise.resolve();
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
  await grown.frame();

  // Compare the same animation tick: the exact-size atlas keeps its
  // geometry while the grown one repacks its surviving tiles.
  const exact = await make_page(5);
  exact.show(range(0, 5));
  await exact.frame();
  await exact.frame();

  expect(grown.leg.record.surface.size).toEqual([4018, 102]);
  expect(exact.leg.record.surface.size).toEqual([2008, 50]);
  const grown_pass = grown.leg.record.passes[1];
  const exact_pass = exact.leg.record.passes[1];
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

test("fractional CSS sizes fill the last pixel of every tile at the live density", async () => {
  const page = await make_page(2, 400.2, 50.1);
  page.view.devicePixelRatio = 1.25;
  await page.frame();
  const [pass] = page.leg.record.passes;
  const second = pass.draws[1];
  // Two 501 x 63 tiles, separated by a two-device-pixel gutter.
  expect(pass.options.viewport).toEqual({ x: 0, y: 0, width: 1004, height: 63 });
  expect(second.frame[3]).toBe(1.25);
  expect(second.rect[0] * 1.25).toBeCloseTo(503);
  expect(second.rect[2] * 1.25).toBeCloseTo(501);
  expect(second.rect[3] * 1.25).toBeCloseTo(63);
  expect(second.clip[2] * 1.25).toBeCloseTo(1004);
  expect(second.clip[3] * 1.25).toBeCloseTo(63);
  expect(page.effects[1].copy.slice(1)).toEqual([503, 0, 501, 63, 0, 0, 401, 51]);
});

test("a lower render scale shrinks the viewport, not the shader DPR or CSS frame", async () => {
  const { backend, leg, effects } = await make_page(1, 400, 52);
  const { item } = effects[0];
  const entry = {
    handle: item.handle,
    rect: { left: 0, top: 0, width: 400, height: 52 },
    clip: { left: 0, top: 0, right: 400, bottom: 52 },
  };

  backend.fit(400, 52, 1.5);
  await backend.render([entry], 1);
  backend.fit(400, 52, 1.5, 0.5);
  await backend.render([entry], 2);

  const reduced = leg.record.passes[1];
  expect(leg.record.surface.size).toEqual([600, 78]);
  expect(reduced.options.viewport).toEqual({ x: 0, y: 0, width: 300, height: 39 });
  expect(reduced.draws[0].frame).toEqual([400, 52, 2, 1.5]);
  expect(reduced.draws[0].rect).toEqual([0, 0, 400, 52]);
  backend.dispose();
});

test("soft-mask uploads use their own dimensions, not those of the sharp ink", async () => {
  const leg = fake_leg();
  const uploads = [];
  leg.opened.gpu.gpu.queue.copyExternalImageToTexture = ({ source }, _, size) => {
    uploads.push([source.width, source.height, size.width, size.height]);
  };
  const renderer = await create_gpu_backend(
    { width: 1, height: 1, getContext() {} },
    leg.opened,
  );
  await renderer.prepare({
    canvas: { width: 401, height: 51 },
    soft_canvas: { width: 201, height: 104 },
    width: 400.2,
    height: 50.1,
  }, ["glow"], [{ intensity: 1 }]);
  expect(leg.record.textures.map(({ size }) => size)).toEqual([[401, 51], [201, 104]]);
  expect(uploads).toEqual([[401, 51, 401, 51], [201, 104, 201, 104]]);
  renderer.dispose();
});
