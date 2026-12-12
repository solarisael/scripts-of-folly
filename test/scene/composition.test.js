import { afterEach, beforeEach, expect, test } from "bun:test";
import * as leg from "../../src/webgl2/index.js";
import { composition_gpu } from "../../src/scene/composition_gpu.js";
import { draw_composition } from "../../src/scene/composition_frame.js";
import { composition_plan } from "../../src/scene/passes.js";
import { create_input } from "../../src/scene/inputs.js";
import { fake_gl } from "../webgl2/fake_gl.js";

// The real compositor resources on the real WebGL2 leg. Only the driver and
// the canvases are fakes: the hidden canvas of the leg hands out bitmaps that
// the test sees, and each 2d context keeps its draws.
const CSS_SIZE = [96, 64];

const context_2d = (canvas) => ({
  canvas,
  draws: [],
  globalCompositeOperation: "source-over",
  drawImage(...draw) {
    this.draws.push(draw);
  },
  clearRect() {},
});

let bitmaps;
let driver;
const page_offscreen = globalThis.OffscreenCanvas;

beforeEach(() => {
  bitmaps = [];
  driver = fake_gl();
  globalThis.OffscreenCanvas = class {
    constructor(width, height) {
      this.width = width;
      this.height = height;
    }
    getContext(kind) {
      if (kind === "webgl2") return driver.gl;

      return kind === "2d" ? (this.context ??= context_2d(this)) : null;
    }
    addEventListener() {}
    transferToImageBitmap() {
      const bitmap = { source: this, close() {} };
      bitmaps.push(bitmap);
      return bitmap;
    }
  };
});

afterEach(() => {
  if (page_offscreen) globalThis.OffscreenCanvas = page_offscreen;
  else delete globalThis.OffscreenCanvas;
});

// An output canvas that offers only `kinds` of context. A bitmap renderer
// keeps the bitmaps that it shows. A stand-in canvas refuses any context.
function output_canvas(kinds) {
  const canvas = {
    width: 300,
    height: 150,
    contexts: {},
    shown: [],
    ownerDocument: {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext() {
          throw new Error("The stand-in canvas got a context.");
        },
      }),
    },
    getContext(kind) {
      if (!kinds.includes(kind)) return null;

      canvas.contexts[kind] ??=
        kind === "2d"
          ? context_2d(canvas)
          : { transferFromImageBitmap: (bitmap) => canvas.shown.push(bitmap) };
      return canvas.contexts[kind];
    },
  };
  return canvas;
}

// The leg's effects, with the textures that each one samples.
const bags = new Map();
const api = {
  ...leg,
  effect(gpu, shader, options) {
    const drawable = leg.effect(gpu, shader, options);
    const bag = { ...options?.set };
    const set = drawable.set;
    drawable.set = (values) => {
      Object.assign(bag, values);
      return set(values);
    };
    bags.set(drawable, bag);
    return drawable;
  },
};

const layer = { disposed: false, own() {}, disown() {} };
const image = { width: 16, height: 16 };
const source = (rect) => create_input(layer, image, { rect }, () => {}, null);
const backdrop = (rect) =>
  create_input(layer, null, { rect, radius: 4 }, () => {}, null);

// One frame as the compositor draws it, at `scale` of the full output size.
// Returns each pass with its target and the textures that its draws sample.
async function draw(gpu, resources, inputs, scale) {
  const entries = inputs.map((input, index) => ({
    input,
    index,
    order: index,
    opacity: 1,
  }));
  const plan = composition_plan(entries, resources.prepared);
  for (const input of plan.build) {
    resources.prepared.set(input, await resources.prepare(input));
  }
  for (const input of inputs) {
    if (input.kind === "source") {
      await resources.upload(resources.prepared.get(input), input);
    }
  }

  const size = CSS_SIZE.map((length) => length * scale);
  resources.resize(plan, size, 1 << 20, 8192);
  const passes = [];
  const renderer = {
    span_of: () => null,
    submit: (time, encode) =>
      leg.frame(gpu, (current) =>
        encode({
          pass(target, body) {
            const sampled = [];
            const note = (drawable) => {
              const { backdrop, image } = bags.get(drawable);
              sampled.push(backdrop, image);
            };
            passes.push({ target, sampled });

            if (typeof body !== "function") {
              note(body);
              current.pass(target, body);
              return;
            }

            current.pass(target, (open) =>
              body({
                ...open,
                draw(drawable, call) {
                  note(drawable);
                  open.draw(drawable, call);
                },
              }),
            );
          },
        }),
      ),
  };
  resources.present(...CSS_SIZE, () =>
    draw_composition(resources, plan, size, scale, {
      now: 0,
      level: 0,
      renderer,
      item: { handle: {} },
      frame_time: 0,
    }),
  );

  return passes;
}

test("on WebGL2 the top group draws into the output surface, and the leg stretches it into the output's 2d context", async () => {
  const gpu = await leg.init();
  const canvas = output_canvas(["2d", "bitmaprenderer"]);
  const resources = composition_gpu(canvas, { api, gpu, kind: "webgl2" });
  const inputs = [
    source([0, 0, 96, 64]),
    backdrop([8, 8, 40, 30]),
    source([20, 10, 30, 30]),
  ];

  const passes = await draw(gpu, resources, inputs, 0.5);

  const { surface, images } = resources;
  const names = new Map([
    [images.pair[0], "pair 0"],
    [images.pair[1], "pair 1"],
    [images.scratch, "blur scratch"],
    [surface, "surface"],
  ]);
  expect(passes.map(({ target }) => names.get(target))).toEqual([
    "pair 1",
    "blur scratch",
    "pair 0",
    "surface",
  ]);
  for (const { target, sampled } of passes) {
    expect(target.size).toEqual([48, 32]);
    expect(sampled).not.toContain(target.color);
  }
  // The lowest image starts from transparency, with no pass that clears.
  expect(passes[0].sampled[0]).toBe(images.empty.color);
  // One frame bitmap, one copy: stretched over the full output.
  expect(bitmaps).toHaveLength(1);
  expect(canvas.contexts["2d"].draws).toEqual([
    [bitmaps[0], 0, 0, 48, 32, 0, 0, 96, 64],
  ]);
  expect([canvas.width, canvas.height]).toEqual(CSS_SIZE);
  expect(canvas.contexts.bitmaprenderer).toBeUndefined();
});

test("an output that a WebGPU device gave a bitmap renderer still shows each WebGL2 frame", async () => {
  const gpu = await leg.init();
  const canvas = output_canvas(["bitmaprenderer"]);
  const resources = composition_gpu(canvas, { api, gpu, kind: "webgl2" });

  const passes = await draw(
    gpu,
    resources,
    [source([0, 0, 96, 64]), source([10, 10, 20, 20])],
    1,
  );

  expect(passes).toHaveLength(2);
  expect(passes[0].target).toBe(resources.images.pair[1]);
  expect(passes[1].target).toBe(resources.surface);
  for (const { target } of passes) expect(target.size).toEqual(CSS_SIZE);
  const [frame_bitmap, shown] = bitmaps;
  expect(canvas.shown).toEqual([shown]);
  expect(shown.source.context.draws).toEqual([
    [frame_bitmap, 0, 0, 96, 64, 0, 0, 96, 64],
  ]);
});

test("a composition without inputs still clears and shows its output", async () => {
  const gpu = await leg.init();
  const canvas = output_canvas(["2d"]);
  const resources = composition_gpu(canvas, { api, gpu, kind: "webgl2" });

  const passes = await draw(gpu, resources, [], 1);

  expect(passes).toHaveLength(1);
  expect(passes[0].target).toBe(resources.surface);
  expect(canvas.contexts["2d"].draws).toEqual([
    [bitmaps[0], 0, 0, 96, 64, 0, 0, 96, 64],
  ]);
});
