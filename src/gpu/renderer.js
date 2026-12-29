import { report } from "./admission.js";
import { create_gpu_backend } from "./backend.js";
import { open_gpu } from "./open_gpu.js";

export { open_gpu };

export async function create_renderer(
  canvas,
  {
    backend = "auto",
    is_alive = () => true,
    on_lost = () => {},
    budget,
    open,
    present,
    signal,
  } = {},
) {
  const alive = () => !signal?.aborted && is_alive();

  if (!canvas || !alive()) return null;

  // The text page and Pretext stage span route swaps. Host openers own
  // selection and admission too, so never enqueue an opener inside another.
  const request = {
    document: canvas.ownerDocument, persistent: true, timing: Boolean(budget), signal,
  };
  let renderer;

  try {
    const opened = open
      ? await open(backend === "webgl2" ? "webgl2" : "webgpu", request)
      : await open_gpu(backend === "webgl2" ? "webgl2" : "auto", request);

    renderer = await create_gpu_backend(canvas, opened, {
      is_alive: alive, on_lost, budget, present,
    });

    // The page may have been retired during asynchronous surface validation.
    if (!renderer || !alive()) {
      dispose_renderer(renderer);
      canvas.remove?.();
      return null;
    }

    if (renderer.backend !== opened.kind) {
      throw new Error(`Invalid ${opened.kind} backend state`);
    }

    return renderer;
  } catch (error) {
    dispose_renderer(renderer);
    canvas.remove?.();
    throw error;
  }
}

export function dispose_renderer(renderer_state) {
  if (!renderer_state) return;

  try {
    renderer_state.dispose();
  } catch (error) {
    report(error);
  }
}
