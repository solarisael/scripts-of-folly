import { create_vision_backend } from "./backend.js";
import { open_gpu } from "../gpu/open_gpu.js";

export const create_renderer = async (
  canvas,
  { backend = "auto", is_alive = () => true, on_lost, signal } = {},
) => {
  const alive = () => !signal?.aborted && is_alive();

  if (!canvas || !alive()) return null;

  try {
    const opened = await open_gpu(backend === "webgl2" ? "webgl2" : "auto", {
      document: canvas.ownerDocument,
      signal,
    });

    return await create_vision_backend(canvas, opened, { is_alive: alive, on_lost });
  } catch (error) {
    if (error?.name === "AbortError" || !alive()) return null;

    throw error;
  }
};
