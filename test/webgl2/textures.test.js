import { expect, test } from "bun:test";
import { frame, surface, target } from "../../src/webgl2/index.js";
import {
  bind_texture,
  copy_external_image,
  create_texture,
  write_texture,
} from "../../src/webgl2/textures.js";
import { calls_of, fake_gl } from "./fake_gl.js";

const binding = { name: "image", unit: 0 };

test("a cached binding and upload destination cannot reuse a retired texture", () => {
  const { gl, calls } = fake_gl();
  const image = create_texture(gl, { size: [1, 1], label: "old sheet" });
  const destination = { texture: image.gpu };
  const state = { gpu: { gl }, bag: { image }, label: "names" };
  const pixels = new Uint8Array(4);

  bind_texture(state, binding);
  image.dispose();
  image.dispose();
  expect(calls_of(calls, "deleteTexture")).toHaveLength(1);

  const next = create_texture(gl, { size: [1, 1] });
  calls.length = 0;

  expect(() => bind_texture(state, binding)).toThrow(/old sheet.*disposed/);
  expect(() => write_texture(gl, destination, pixels, {}, [1, 1])).toThrow(
    /disposed/,
  );
  expect(() => copy_external_image(gl, {}, destination, [1, 1])).toThrow(
    /disposed/,
  );
  expect(calls).toEqual([]);

  state.bag.image = next;
  bind_texture(state, binding);
  write_texture(gl, { texture: next.gpu }, pixels, {}, [1, 1]);
  expect(calls_of(calls, "bindTexture")).toEqual([
    [gl.TEXTURE_2D, next.gpu.handle],
    [gl.TEXTURE_2D, next.gpu.handle],
  ]);
  expect(calls_of(calls, "texSubImage2D")).toHaveLength(1);
});

test("a retired target cannot reallocate or draw into a different framebuffer", () => {
  const { gl, calls } = fake_gl();
  const gpu = { gl, surfaces: new Map() };
  const sheet = target(gpu, { size: [8, 4] });

  sheet.destroy();
  sheet.destroy();
  expect(calls_of(calls, "deleteFramebuffer")).toHaveLength(1);
  expect(calls_of(calls, "deleteTexture")).toHaveLength(1);
  calls.length = 0;

  expect(() => sheet.resize([2, 2])).toThrow(/disposed/);
  expect(sheet.size).toEqual([8, 4]);
  expect(() => frame(gpu, (f) => f.pass({ target: sheet }, () => {}))).toThrow(
    /disposed/,
  );
  expect(calls).toEqual([]);
});

test("a color attachment retired after the pass cannot be presented", () => {
  const { gl, calls } = fake_gl();
  const gpu = { gl, surfaces: new Map(), canvas: { width: 8, height: 4 } };
  const output = surface(
    gpu,
    { width: 8, height: 4 },
    {
      autoResize: false,
      present() {
        throw new Error("unexpected presentation");
      },
    },
  );

  expect(() =>
    frame(gpu, (f) => {
      f.pass(output, () => {});
      output.color.dispose();
    }),
  ).toThrow(/disposed/);
  expect(calls_of(calls, "blitFramebuffer")).toEqual([]);
  output.dispose();
  expect(calls_of(calls, "deleteTexture")).toHaveLength(1);
});
