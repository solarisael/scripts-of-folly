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

test("budget slices follow Rust allocations, offsets and row counts", () => {
  const { api, memory, slice } = engine();
  const ptr = api.budget_inputs(4) >>> 0;
  const ids = slice(Uint32Array, ptr, 4);
  ids.set([11, 22, 33, 44]);
  expect(slice(Uint32Array, ptr, 4)).toBe(ids);
  memory.grow(0);
  expect([...slice(Uint32Array, ptr, 4)]).toEqual([11, 22, 33, 44]);
  expect([...slice(Uint32Array, ptr, 2)]).toEqual([11, 22]);
  expect([...slice(Uint32Array, ptr + 4, 2)]).toEqual([22, 33]);

  const before = memory.buffer;
  const count = before.byteLength / Uint32Array.BYTES_PER_ELEMENT + 1;
  const next = api.budget_inputs(count) >>> 0;
  expect(memory.buffer).not.toBe(before);
  const grown = slice(Uint32Array, next, count);
  expect(grown.buffer).toBe(memory.buffer);
  expect([...grown.subarray(0, 4)]).toEqual([11, 22, 33, 44]);
  grown[count - 1] = 55;
  expect(new Uint32Array(memory.buffer, next, count)[count - 1]).toBe(55);
});

for (const Failure of [WebAssembly.CompileError, WebAssembly.LinkError, RangeError]) {
  test(`native fallback survives a WebAssembly ${Failure.name}`, () => {
    const original = globalThis.WebAssembly;
    const failure = new Failure("blocked");
    try {
      globalThis.WebAssembly = Object.assign(Object.create(original), {
        Instance: class { constructor() { throw failure; } },
      });
      const owner = engine({});
      expect(owner.failure).toBe(failure);
      expect(owner.stopped).toBe(true);
      expect(owner.view(Uint32Array)).toBeNull();
      expect(owner.slice(Uint32Array, 0, 1)).toBeNull();
      expect(owner.lost(failure)).toBe(0);
    } finally {
      globalThis.WebAssembly = original;
    }
  });
}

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
