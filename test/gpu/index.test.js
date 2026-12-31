import { expect, test } from "bun:test";

// The package name goes through the `exports` map, as it does for a host.
test("the gpu entry loads and gives its documented exports", async () => {
  const gpu = await import("scripts-of-folly/gpu");

  for (const name of [
    "install_gpu_effects", "gpu_lifecycle", "shared_gpu", "open_gpu", "open_webgpu",
    "create_frame_pacer", "create_breath", "create_vram_governor",
  ]) expect(gpu[name], name).toBeFunction();

  expect(gpu.VRAM_TIER.DESKTOP).toBeNumber();
  expect(gpu.VRAM_PRESSURE.NONE).toBe(0);
});

test("the small entries share their functions with the gpu entry", async () => {
  const gpu = await import("scripts-of-folly/gpu");
  const pacer = await import("scripts-of-folly/gpu/frame-pacer");
  const vram = await import("scripts-of-folly/gpu/vram");

  expect(gpu.create_frame_pacer).toBe(pacer.create_frame_pacer);
  expect(gpu.create_vram_governor).toBe(vram.create_vram_governor);
});
