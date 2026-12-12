import { expect, test } from "bun:test";
import { frame, surface } from "../../src/webgl2/index.js";

// A gpu of the leg on a WebGL2 context that keeps its calls. A constant of
// the context reads as its name.
function make_gpu() {
  const calls = [];
  const gl = new Proxy(
    {},
    {
      get(_, name) {
        if (name === "isContextLost") return () => false;
        if (typeof name === "string" && /^[A-Z][A-Z0-9_]*$/u.test(name))
          return name;
        return (...args) => {
          calls.push([name, ...args]);
          return {};
        };
      },
    },
  );
  const image = {
    closed: 0,
    close() {
      this.closed++;
    },
  };
  const hidden = { width: 1, height: 1, transferToImageBitmap: () => image };
  const gpu = { gl, canvas: hidden, surfaces: new Map(), disposed: false };
  return { gpu, calls, image };
}

// A 300 x 200 surface, and the copies to its canvas.
function make_surface(gpu) {
  const copies = [];
  const context = { drawImage: (...copy) => copies.push(copy) };
  const canvas = { width: 0, height: 0, getContext: () => context };
  const target = surface(gpu, canvas, { size: [300, 200], autoResize: false });
  return { target, copies };
}

const calls_of = (calls, name) =>
  calls.filter(([called]) => called === name).map(([, ...args]) => args);

test("a pass with a viewport draws into it, and present copies that part of the surface", () => {
  const { gpu, calls, image } = make_gpu();
  const { target, copies } = make_surface(gpu);

  frame(gpu, (current) =>
    current.pass(
      {
        target,
        clear: [0, 0, 0, 0],
        viewport: { x: 0, y: 0, width: 120, height: 40 },
      },
      () => {},
    ),
  );

  expect(calls_of(calls, "viewport")).toEqual([[0, 0, 120, 40]]);
  // Row 0 of the surface is its top; present flips it into the hidden canvas.
  expect(calls_of(calls, "blitFramebuffer")).toEqual([
    [0, 0, 120, 40, 0, 40, 120, 0, "COLOR_BUFFER_BIT", "NEAREST"],
  ]);
  expect(copies).toEqual([[image, 0, 0, 120, 40, 0, 0, 120, 40]]);
  expect([gpu.canvas.width, gpu.canvas.height]).toEqual([120, 40]);
});

test("a pass without a viewport draws into and copies the whole surface", () => {
  const { gpu, calls, image } = make_gpu();
  const { target, copies } = make_surface(gpu);

  frame(gpu, (current) => current.pass({ target }, () => {}));

  expect(calls_of(calls, "viewport")).toEqual([[0, 0, 300, 200]]);
  expect(calls_of(calls, "blitFramebuffer")).toEqual([
    [0, 0, 300, 200, 0, 200, 300, 0, "COLOR_BUFFER_BIT", "NEAREST"],
  ]);
  expect(copies).toEqual([[image, 0, 0, 300, 200, 0, 0, 300, 200]]);
});

test("a surface with a present callback gets the rows of the one frame bitmap, and its canvas gets no context", () => {
  const { gpu, image } = make_gpu();
  const { target: copied, copies } = make_surface(gpu);
  const shown = [];
  const canvas = {
    width: 0,
    height: 0,
    getContext() {
      throw new Error("The canvas got a context.");
    },
  };
  const target = surface(gpu, canvas, {
    size: [64, 32],
    autoResize: false,
    present: (...rows) => shown.push(rows),
  });

  frame(gpu, (current) => {
    current.pass({ target: copied }, () => {});
    current.pass({ target }, () => {});
  });

  expect(copies).toEqual([[image, 0, 0, 300, 200, 0, 0, 300, 200]]);
  expect(shown).toEqual([[image, 0, 200, 64, 32]]);
  expect(image.closed).toBe(1);
  expect([canvas.width, canvas.height]).toEqual([64, 32]);
});
