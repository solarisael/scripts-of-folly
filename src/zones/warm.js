import { validated } from "../gpu/shared.js";
import { upload_picture } from "../window/pictures.js";

// A zone borrows a lease, never the active renderer or its surface. The lease
// owns every allocation, including partial builds and later mount resources.
function prepare_gpu({ api, gpu, kind }, plan, document) {
  const format = kind === "webgpu"
    ? (document.defaultView ?? globalThis).navigator.gpu.getPreferredCanvasFormat()
    : "rgba8unorm";
  const draws = [], effects = [], textures = [];
  let bytes = 0;

  for (const options of plan.draws ?? []) {
    if (options.set) throw new TypeError("Bind zone draw inputs at mount.");
    draws.push(api.draw(gpu, options));
  }
  for (const { shader, ...options } of plan.effects ?? []) {
    if (options.set) throw new TypeError("Bind zone effect inputs at mount.");
    effects.push(api.effect(gpu, shader, options));
  }
  for (const source of plan.textures ?? []) {
    const texture = upload_picture(gpu, `zone-${textures.length}`, source);
    const [width, height] = texture.size;
    // Single-level RGBA8. Driver pipeline caches have no queryable size.
    bytes += width * height * 4;
    textures.push(texture);
  }

  return { format, draws, effects, textures, bytes };
}

// Pass open_gpu from scripts-of-folly/gpu. resources(zone) returns a plan of
// draw/effect descriptors (both include shader) and borrowed canvases/images,
// or undefined for native ink. Only mount binds inputs and submits frames.
export function create_zone_preparer({ open, backend = "auto", document = globalThis.document, resources }) {
  return async (zone) => {
    const { signal } = zone;
    signal.throwIfAborted();

    const plan = await resources(zone);

    signal.throwIfAborted();
    if (!plan) return;

    let opened;

    try {
      opened = await open(backend, { document, persistent: true, signal });
    } catch {
      // Device admission is optional. Keep the parsed document for native ink.

      signal.throwIfAborted();
      return;
    }

    const { gpu } = opened;
    let disposed = false;

    function dispose() {
      if (disposed) return;

      disposed = true;
      gpu.dispose();
    }

    signal.addEventListener("abort", dispose, { once: true });

    try {
      signal.throwIfAborted();
      const result = await validated(gpu, () => prepare_gpu(opened, plan, document));

      signal.throwIfAborted();

      const target = { colors: [result.format] };
      // A synchronous compile failure must not orphan earlier async compiles.
      await Promise.all([...result.draws, ...result.effects].map(async (item) => item.compile(target)));

      signal.throwIfAborted();
      await gpu.settled();

      signal.throwIfAborted();

      return { ...result, opened, dispose };
    } catch (error) {
      dispose();
      signal.throwIfAborted();
      throw error;
    } finally {
      // After publication the router owns the lease through park and restore.
      signal.removeEventListener("abort", dispose);
    }
  };
}
