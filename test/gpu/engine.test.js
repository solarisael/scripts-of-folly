import { expect, test } from "bun:test";
import { engine, memory } from "../../src/engine/index.js";
import { gpu_lifecycle } from "../../src/gpu/admission.js";
import { install_gpu_effects } from "../../src/gpu/runtime.js";

test("an engine slice follows memory growth without aliasing another document", () => {
  const doc = {};
  const owner = engine(doc);
  const heap = memory(doc);
  const offset = heap.buffer.byteLength;
  heap.grow(1);
  const read = owner.view(Float64Array, offset, 2);
  read().set([4_294_967.297, -0.001]);

  heap.grow(0);
  expect([...read()]).toEqual([4_294_967.297, -0.001]);
  heap.grow(1);
  read()[1] = 1.25;
  expect(new Float64Array(heap.buffer, offset, 2)[1]).toBe(1.25);
  expect(memory({})).not.toBe(heap);
});

test("a shared view delivers history only to active document owners", () => {
  const view = new EventTarget();
  const first = { defaultView: view };
  const second = { defaultView: view };
  const events = [];
  const show = () => view.dispatchEvent(new Event("pageshow"));

  engine(first).on("show", () => events.push("first"));
  engine(second).on("show", () => events.push("second"));
  show();
  gpu_lifecycle(first).stop();
  show();
  gpu_lifecycle(second).stop();
  show();

  expect(events).toEqual(["first", "second", "second"]);
});

test("without a document the text API reports native output and no GPU work", async () => {
  const controller = install_gpu_effects({ root: null });
  await controller.refresh();
  expect(controller.budget.report()).toMatchObject({ source: null, effects: [] });
  controller.dispose();
});
