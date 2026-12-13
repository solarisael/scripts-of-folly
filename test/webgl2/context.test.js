import { expect, test } from "bun:test";
import { gpu_lifecycle } from "../../src/gpu/admission.js";
import { init } from "../../src/webgl2/context.js";
import { fake_gl } from "./fake_gl.js";

test("dispose revokes the gpu immediately and releases WebGL before the next opening", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "OffscreenCanvas");
  const { gl } = fake_gl();
  globalThis.OffscreenCanvas = class extends EventTarget {
    getContext() { return gl; }
  };

  try {
    const gpu = await init();
    const next = gpu_lifecycle().open(() => gl.isContextLost());
    gpu.dispose();
    gpu.dispose();

    expect(gpu.disposed).toBe(true);
    expect(gl.isContextLost()).toBe(false);
    expect((await gpu.gpu.lost).reason).toBe("destroyed");
    expect(await next).toBe(true);
  } finally {
    if (original) Object.defineProperty(globalThis, "OffscreenCanvas", original);
    else delete globalThis.OffscreenCanvas;
  }
});
