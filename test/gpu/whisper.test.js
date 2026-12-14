import { expect, test } from "bun:test";
import { create_gpu_backend } from "../../src/gpu/backend.js";
import transition_shader from "../../src/gpu/transition/wgsl.generated.js";
import general from "../../src/gpu/wgsl.generated.js";
import whisper from "../../src/gpu/whisper/wgsl.generated.js";
import { shader_glsl } from "../../src/webgl2/shader_module.js";
import { EFFECT_SLOTS } from "../../src/gpu/effect_slots.js";
import { fake_leg } from "./fake_leg.js";

const glyph = { canvas: { width: 32, height: 16 } };

async function open() {
  const { opened, record } = fake_leg();
  const draw = opened.api.draw;
  const live = new Map();
  opened.api.draw = (gpu, options) => {
    const drawable = draw();
    live.set(drawable, options.shader);
    drawable.dispose = () => live.delete(drawable);

    return drawable;
  };
  const backend = await create_gpu_backend({ ...glyph.canvas, getContext() {} }, opened);

  return { backend, live, record };
}

test("Whisper reuses only compatible draws, including after a mixed atlas and a transition", async () => {
  const { backend, live, record } = await open();
  const first = await backend.prepare(glyph, ["whisper"], [{ intensity: 1 }]);
  const texture = first.drawable.values.glyph;
  expect(live.get(first.drawable)).toBe(whisper);
  first.dispose();

  const mixed = await backend.prepare(glyph, ["whisper", "glow"]);
  const quiet = await backend.prepare(glyph, ["whisper"], [{ intensity: 0 }]);
  expect(live.get(mixed.drawable)).toBe(general);
  expect(shader_glsl(whisper).frag).not.toBe(shader_glsl(general).frag);
  expect(quiet.drawable).toBe(first.drawable);
  expect(quiet.drawable.values.glyph).not.toBe(texture);
  expect(quiet.drawable.values.settings[EFFECT_SLOTS.whisper][0]).toBe(0);
  const entries = [mixed, quiet].map((handle, index) => ({
    handle,
    rect: { left: index * 32, top: 0, width: 32, height: 16 },
    clip: { left: 0, top: 0, right: 64, bottom: 16 },
  }));
  backend.fit(64, 16);
  await backend.render(entries, 1);
  expect(record.passes).toHaveLength(1);
  expect(record.passes[0].draws.map((draw) => draw.rect[0])).toEqual([0, 32]);
  quiet.dispose();
  mixed.dispose();

  const transition = await backend.prepare(glyph, [], [], "transition");
  expect(live.get(transition.drawable)).toBe(transition_shader);
  transition.dispose();
  const again = await backend.prepare(glyph, ["whisper"]);
  expect(live.get(again.drawable)).toBe(whisper);
  backend.dispose();
  expect(live.size).toBe(0);
});

test("idle preparation stays on Whisper and both programs share the spare limit", async () => {
  const { backend, live } = await open();
  const first = await backend.prepare(glyph, ["whisper"]);
  await backend.warm();
  expect([...live.values()]).toEqual([whisper, whisper]);
  first.dispose();

  const handles = [];
  for (let index = 0; index < 34; index++) {
    handles.push(await backend.prepare(glyph, [index % 2 ? "whisper" : "glow"]));
  }
  for (const handle of handles) handle.dispose();
  expect(live.size).toBe(32);
  backend.dispose();
  expect(live.size).toBe(0);
});
