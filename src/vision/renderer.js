import { create_vision_backend } from "./backend.js";
import { open_gpu } from "../gpu/open_gpu.js";

const fresh_canvas = (canvas) => {
  const replacement = canvas.cloneNode(false);
  canvas.replaceWith(replacement);
  return replacement;
};

export const create_renderer = async (
  canvas,
  { backend = "auto", is_alive = () => true, on_lost, signal } = {},
) => {
  const alive = () => !signal?.aborted && is_alive();

  if (!canvas || !alive()) return null;

  const attempts = backend === "webgl2" ? ["webgl2"] : ["webgpu", "webgl2"];
  const errors = [];
  let render_canvas = canvas;

  for (const kind of attempts) {
    if (errors.length) render_canvas = fresh_canvas(render_canvas);

    try {
      const opened = await open_gpu(kind, {
        document: render_canvas.ownerDocument,
        signal,
      });

      return await create_vision_backend(render_canvas, opened, {
        is_alive: alive,
        on_lost,
      });
    } catch (error) {
      if (error?.name === "AbortError" || !alive()) return null;

      errors.push(error);
    }
  }

  if (errors.length === 1) throw errors[0];

  throw new AggregateError(errors, "Folly vision renderer initialization failed");
};
