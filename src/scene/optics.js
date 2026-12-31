// Real GPU separable Gaussian blur (#10) and camera-focused Bokeh depth-of-field (#11)
// shader modules and uniform packers for both WebGPU and WebGL2 legs.
import { shader_module } from "../webgl2/shader_module.js";
import gaussian_wgsl from "./gaussian_wgsl.generated.js";
import { FRAG as GAUSSIAN_FRAG, VERT as GAUSSIAN_VERT } from "./gaussian_glsl.generated.js";
import bokeh_wgsl from "./bokeh_wgsl.generated.js";
import { FRAG as BOKEH_FRAG, VERT as BOKEH_VERT } from "./bokeh_glsl.generated.js";

export const GAUSSIAN_SHADER = shader_module(gaussian_wgsl, { frag: GAUSSIAN_FRAG, vert: GAUSSIAN_VERT });
export const BOKEH_SHADER = shader_module(bokeh_wgsl, { frag: BOKEH_FRAG, vert: BOKEH_VERT });

const safe_pos = (v, fallback = 1) => (Number.isFinite(v) && v > 0 ? v : fallback);
const safe_nonneg = (v, fallback = 0) => (Number.isFinite(v) && v >= 0 ? v : fallback);

export function gaussian_chain_sizes(width, height, downsample = 0) {
  const w0 = Math.max(1, Math.floor(safe_pos(width, 1)));
  const h0 = Math.max(1, Math.floor(safe_pos(height, 1)));
  const levels = Math.max(0, Math.min(3, Math.floor(safe_nonneg(downsample, 0))));
  const sizes = [[w0, h0]];

  for (let i = 0; i < levels; i++) {
    const [w, h] = sizes.at(-1);
    sizes.push([Math.max(1, Math.ceil(w / 2)), Math.max(1, Math.ceil(h / 2))]);
  }
  return sizes;
}

export function gaussian_uniforms(plan, width, height, axis = "x") {
  const w = Math.max(1, safe_pos(width, 1));
  const h = Math.max(1, safe_pos(height, 1));
  const dir = axis === "y" ? [0, 1 / h] : [1 / w, 0];
  const taps = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  const list = Array.isArray(plan?.taps) ? plan.taps : [];

  if (!list.length) {
    taps[0][0] = 0;
    taps[0][1] = 1;
    return { axis: [dir[0], dir[1], 1, 0], taps };
  }

  const count = Math.min(9, list.length);

  for (let i = 0; i < count; i++) {
    const slot = taps[i >> 1];
    const base = (i & 1) * 2;
    const item = list[i];
    slot[base] = safe_nonneg(item?.offset, 0);
    slot[base + 1] = safe_nonneg(item?.weight, i === 0 ? 1 : 0);
  }

  return { axis: [dir[0], dir[1], count, 0], taps };
}

export function bokeh_uniforms(plan, width, height) {
  const w = Math.max(1, safe_pos(width, 1));
  const h = Math.max(1, safe_pos(height, 1));
  const focus_dist = safe_pos(plan?.focus_dist, 10);
  const aperture = Math.min(2, safe_nonneg(plan?.aperture, 0));
  const max_coc = Math.min(40, safe_nonneg(plan?.max_coc, 0));
  const sample_count = Math.min(64, Math.max(16, Math.floor(safe_pos(plan?.sample_count, 32))));
  const highlight_gain = Math.min(16, safe_nonneg(plan?.highlight_gain, 1.6));
  const near_scale = Math.min(4, safe_nonneg(plan?.near_scale, 1.15));

  return {
    lens: [1 / w, 1 / h, focus_dist, aperture],
    quality: [max_coc, sample_count, highlight_gain, near_scale],
  };
}
