// Unified Rust skyline glyph-atlas rectangle packer shared by scripts-of-folly
// Terminal Effect Windows and solarisael.com side-menu lettering.
import { PRETEXT_ATLAS, load_pretext_engine } from "./wasm.js";

export const MAX_ATLAS_DIMENSION = PRETEXT_ATLAS.MAX_DIM;

export function pack_atlas_rects(sizes, max_dimension = MAX_ATLAS_DIMENSION) {
  if (!Array.isArray(sizes)) {
    throw new TypeError("pack_atlas_rects expects an array of { width, height } sizes.");
  }
  if (
    !Number.isInteger(max_dimension) ||
    max_dimension < 64 ||
    max_dimension > MAX_ATLAS_DIMENSION
  ) {
    throw new RangeError(
      `Atlas max_dimension must be an integer in [64, ${MAX_ATLAS_DIMENSION}], got ${max_dimension}.`,
    );
  }
  const max_dim = max_dimension;
  const eng = load_pretext_engine();
  eng.api.pretext_atlas_reset(max_dim);

  for (let i = 0; i < sizes.length; i++) {
    const item = sizes[i];
    const width = Number(item?.width);
    const height = Number(item?.height);
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 0 ||
      height < 0 ||
      (width === 0) !== (height === 0)
    ) {
      throw new RangeError(`Atlas rect ${i} has invalid dimensions: ${width}x${height}.`);
    }
    if (width > max_dim || height > max_dim) {
      throw new RangeError(`Atlas rect ${i} (${width}x${height}) exceeds ${max_dim}px.`);
    }
    const id = eng.api.pretext_atlas_add(width, height) >>> 0;
    if (id === 0xffffffff) {
      throw new RangeError(`Atlas rect ${i} could not be added (limit exceeded).`);
    }
  }

  if (!eng.api.pretext_atlas_pack()) {
    throw new Error(
      `The ${sizes.length} rects cannot fit in a ${max_dim} × ${max_dim} skyline-packed atlas.`,
    );
  }

  const width = eng.api.pretext_atlas_width() >>> 0;
  const height = eng.api.pretext_atlas_height() >>> 0;
  const count = eng.api.pretext_atlas_count() >>> 0;
  const raw_rects = eng.read_atlas_rects(count);
  const raw_uvs = eng.read_atlas_uvs(count);
  const rects = new Array(count);

  for (let i = 0; i < count; i++) {
    const base = i * 4;
    rects[i] = {
      x: raw_rects[base],
      y: raw_rects[base + 1],
      width: raw_rects[base + 2],
      height: raw_rects[base + 3],
      uv: [raw_uvs[base], raw_uvs[base + 1], raw_uvs[base + 2], raw_uvs[base + 3]],
    };
  }

  return { width, height, rects };
}
