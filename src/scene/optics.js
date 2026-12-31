// Real GPU separable Gaussian blur (#10) and camera-focused Bokeh depth-of-field (#11)
// shader modules and uniform packers for both WebGPU and WebGL2 legs.
import { shader_module } from "../webgl2/shader_module.js";
import gaussian_wgsl from "./gaussian_wgsl.generated.js";
import { FRAG as GAUSSIAN_FRAG, VERT as GAUSSIAN_VERT } from "./gaussian_glsl.generated.js";
import bokeh_wgsl from "./bokeh_wgsl.generated.js";
import { FRAG as BOKEH_FRAG, VERT as BOKEH_VERT } from "./bokeh_glsl.generated.js";

export const GAUSSIAN_SHADER = shader_module(gaussian_wgsl, { frag: GAUSSIAN_FRAG, vert: GAUSSIAN_VERT });
export const BOKEH_SHADER = shader_module(bokeh_wgsl, { frag: BOKEH_FRAG, vert: BOKEH_VERT });

// Computes mip chain dimensions for wide Gaussian radii (downsample 0..3).
export function gaussian_chain_sizes(width, height, downsample) {
  const levels = Math.max(0, Math.min(3, Math.floor(downsample)));
  const sizes = [[Math.max(1, Math.floor(width)), Math.max(1, Math.floor(height))]];

  for (let i = 0; i < levels; i++) {
    const [w, h] = sizes.at(-1);
    sizes.push([Math.max(1, Math.ceil(w / 2)), Math.max(1, Math.ceil(h / 2))]);
  }
  return sizes;
}

// Packs a Rust gaussian_plan() into the GaussianParams uniform block for one separable axis.
export function gaussian_uniforms(plan, width, height, axis = "x") {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const dir = axis === "y" ? [0, 1 / h] : [1 / w, 0];
  const taps = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  const count = Math.min(9, Math.max(1, plan.taps.length));

  for (let i = 0; i < count; i++) {
    const slot = taps[i >> 1];
    const base = (i & 1) * 2;
    slot[base] = plan.taps[i].offset;
    slot[base + 1] = plan.taps[i].weight;
  }

  return { axis: [dir[0], dir[1], count, 0], taps };
}

// Packs a Rust bokeh_plan() into the BokehParams uniform block (camera-pure, time-free).
export function bokeh_uniforms(plan, width, height) {
  const w = Math.max(1, width);
  const h = Math.max(1, height);

  return {
    lens: [1 / w, 1 / h, plan.focus_dist, plan.aperture],
    quality: [plan.max_coc, plan.sample_count, plan.highlight_gain, plan.near_scale],
  };
}
