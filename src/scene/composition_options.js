import { accepted_levels } from "../gpu/budget.js";
import { zone_id } from "../gpu/lifecycle.js";

export function composition_options(options) {
  const { backend = "auto", max_pixels = 1048576, share = 1 } = options;

  if (!["auto", "webgpu", "webgl2"].includes(backend))
    throw new RangeError("Unknown scene backend.");
  if (!Number.isSafeInteger(max_pixels) || max_pixels < 1)
    throw new RangeError("The scene pixel budget must be positive.");
  if (!Number.isFinite(share) || share <= 0)
    throw new RangeError("A composition share must be positive.");

  for (const key of ["wants_frame", "on_release", "on_recover"]) {
    if (options[key] !== undefined && typeof options[key] !== "function")
      throw new TypeError(`${key} must be a function.`);
  }

  return {
    accepted: accepted_levels(options.levels), id: zone_id(options.zone),
    backend, max_pixels, share,
  };
}
