import { validated } from "./shared.js";

// folly-water packs eight columns of 32 frames. Alpha stores crests, so
// upload the bytes directly, without canvas premultiplication or conversion.
const WIDTH = 512;
const HEIGHT = 2048;

export function water_bank(gpu) {
  const uploads = new Map();
  const abort = new AbortController();

  async function upload(url) {
    const response = await fetch(url, { signal: abort.signal });

    if (!response.ok) throw new Error(`Water bank: HTTP ${response.status}`);

    const bytes = await response.arrayBuffer();

    if (bytes.byteLength !== WIDTH * HEIGHT * 4) throw new Error("Invalid water bank size");
    abort.signal.throwIfAborted();

    let texture;

    try {
      await validated(gpu, () => {
        texture = gpu.device.createTexture({
          label: "folly-vgpu.water-bank", kind: "2d", format: "rgba8unorm",
          size: [WIDTH, HEIGHT], usage: ["copy_dst", "texture_binding"],
        });
        gpu.gpu.queue.writeTexture(
          { texture: texture.gpu }, bytes, { bytesPerRow: WIDTH * 4 }, [WIDTH, HEIGHT],
        );
      });

      abort.signal.throwIfAborted();

      return texture;
    } catch (error) {
      texture?.dispose();
      throw error;
    }
  }

  return {
    load(url) {
      if (abort.signal.aborted) return Promise.reject(abort.signal.reason);

      const cached = uploads.get(url);

      if (cached) return cached;

      const loading = upload(url).catch((error) => {
        if (uploads.get(url) === loading) uploads.delete(url);

        throw error;
      });
      uploads.set(url, loading);

      return loading;
    },

    dispose() {
      abort.abort();
      // The shared GPU lease releases its textures, including pending uploads.
      uploads.clear();
    },
  };
}
