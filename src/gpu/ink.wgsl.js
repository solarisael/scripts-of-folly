import { BLUR_RADII } from "./blur_levels.js";

// Parts of the ink that the text programs share. ./wgsl.js sets them into
// each program; the program declares the bindings they read.

export const EFFECT_ACTIVE_WGSL = String.raw`
// Composition order is fixed below. Unnamed slots have zero intensity.
fn effect_active(slot: u32) -> bool {
  return settings[slot].x > 0.0;
}
`;

/*
The ink simplex functions below include code adapted from @vgpu/wgsl-std 0.4.1.

MIT License
Copyright (c) 2025 Vercel, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

export const INK_PCG3_WGSL = String.raw`
// Keep the plume field on the menu's @vgpu/wgsl-std 0.4.1 simplex lattice.
fn ink_pcg3(value: vec3u) -> vec3u {
  var hashed = value * 1664525u + 1013904223u;
  hashed.x = hashed.x + hashed.y * hashed.z;
  hashed.y = hashed.y + hashed.z * hashed.x;
  hashed.z = hashed.z + hashed.x * hashed.y;
  hashed = hashed ^ (hashed >> vec3u(16u));
  hashed.x = hashed.x + hashed.y * hashed.z;
  hashed.y = hashed.y + hashed.z * hashed.x;
  hashed.z = hashed.z + hashed.x * hashed.y;
  hashed = hashed ^ (hashed >> vec3u(16u));
  return hashed;
}
`;

export const INK_SIMPLEX_WGSL = String.raw`
fn ink_grad_dot(index: u32, d: vec3f) -> f32 {
  let pair = index / 4u;
  let a = select(d.x, d.y, pair == 2u);
  let b = select(select(d.y, d.z, pair == 1u), d.z, pair == 2u);
  let sa = select(a, -a, (index & 1u) != 0u);
  let sb = select(b, -b, (index & 2u) != 0u);
  return sa + sb;
}

fn ink_simplex_kernel(cell: vec3i, d: vec3f) -> f32 {
  let t = 0.5 - dot(d, d);
  if (t <= 0.0) { return 0.0; }
  let t2 = t * t;
  let index = ink_pcg3(bitcast<vec3u>(cell)).x % 12u;
  return t2 * t2 * ink_grad_dot(index, d);
}

fn ink_simplex(position: vec3f) -> f32 {
  let skew = (position.x + position.y + position.z) * 0.3333333333333333;
  let base = floor(position + vec3f(skew));
  let cell = vec3i(base);
  let unskew = (base.x + base.y + base.z) * 0.16666666666666666;
  let d0 = position - (base - vec3f(unskew));
  var o1 = vec3f(0.0);
  var o2 = vec3f(0.0);
  if (d0.x >= d0.y) {
    if (d0.y >= d0.z)      { o1 = vec3f(1.0, 0.0, 0.0); o2 = vec3f(1.0, 1.0, 0.0); }
    else if (d0.x >= d0.z) { o1 = vec3f(1.0, 0.0, 0.0); o2 = vec3f(1.0, 0.0, 1.0); }
    else                   { o1 = vec3f(0.0, 0.0, 1.0); o2 = vec3f(1.0, 0.0, 1.0); }
  } else {
    if (d0.y < d0.z)       { o1 = vec3f(0.0, 0.0, 1.0); o2 = vec3f(0.0, 1.0, 1.0); }
    else if (d0.x < d0.z)  { o1 = vec3f(0.0, 1.0, 0.0); o2 = vec3f(0.0, 1.0, 1.0); }
    else                   { o1 = vec3f(0.0, 1.0, 0.0); o2 = vec3f(1.0, 1.0, 0.0); }
  }
  let d1 = d0 - o1 + vec3f(0.16666666666666666);
  let d2 = d0 - o2 + vec3f(0.3333333333333333);
  let d3 = d0 - vec3f(1.0) + vec3f(0.5);
  let total = ink_simplex_kernel(cell, d0)
    + ink_simplex_kernel(cell + vec3i(o1), d1)
    + ink_simplex_kernel(cell + vec3i(o2), d2)
    + ink_simplex_kernel(cell + vec3i(1, 1, 1), d3);
  return 76.0 * total;
}
`;

export const INK_FBM_WGSL = String.raw`
fn ink_fbm(position: vec3f) -> f32 {
  var sum = 0.0;
  var amplitude = 1.0;
  var sample = position;
  for (var i = 0; i < 3; i = i + 1) {
    sum += amplitude * ink_simplex(sample);
    sample *= 2.0;
    amplitude *= 0.5;
  }
  return sum / 1.75;
}
`;

export const INK_NOISE_WGSL = INK_PCG3_WGSL + INK_SIMPLEX_WGSL + INK_FBM_WGSL;

export const EFFECT_COLOR_WGSL = String.raw`
fn effect_color(slot: u32) -> vec3f {
  let candidate = colors[slot].rgb;
  let present = max(candidate.x, max(candidate.y, candidate.z)) > 0.0001;
  return select(base.rgb, candidate, present);
}
`;

export const SAMPLE_RGBA_WGSL = String.raw`
fn sample_rgba(uv: vec2f) -> vec4f {
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) {
    return vec4f(0.0);
  }
  return textureSampleLevel(glyph, glyph_sampler, uv, 0.0);
}
`;

export const SOFT_MASK_WGSL = String.raw`
fn sample_soft_mask(uv: vec2f, layer: f32) -> f32 {
  if (layer == 0.0) {
    return textureSampleLevel(glyph, glyph_sampler, uv, 0.0).a;
  }

  // Blur layers start at radius 2. Keep bilinear taps within their own
  // row even when the half-density atlas is magnified.
  let layers = ${BLUR_RADII.length - 1}.0;
  let half_texel = 0.5 * layers / max(layers, f32(textureDimensions(soft_glyph).y));
  let y = clamp(uv.y, half_texel, 1.0 - half_texel);
  let atlas_uv = vec2f(uv.x, (layer - 1.0 + y) / layers);

  return textureSampleLevel(soft_glyph, glyph_sampler, atlas_uv, 0.0).a;
}

fn soft_mask(uv: vec2f, radius: vec2f) -> f32 {
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) {
    return 0.0;
  }

  // Each crossed interval adds one level; only the current one contributes a fraction.
  let requested = max(radius.x * surface.x, radius.y * surface.y);
  let level = ${BLUR_RADII.slice(1).map((end, i) =>
    `clamp((requested - ${BLUR_RADII[i]}.0) / ${end - BLUR_RADII[i]}.0, 0.0, 1.0)`,
  ).join("\n    + ")};
  let lower = floor(level);
  let mask = sample_soft_mask(uv, lower);

  if (level == lower) { return mask; }

  return mix(mask, sample_soft_mask(uv, lower + 1.0), level - lower);
}
`;

export const OVER_WGSL = String.raw`
fn over(under: vec4f, rgb: vec3f, alpha: f32) -> vec4f {
  let source_alpha = clamp(alpha, 0.0, 1.0);
  let under_alpha = clamp(under.a, 0.0, 1.0);
  let output_alpha = source_alpha + under_alpha * (1.0 - source_alpha);
  let output_rgb = (rgb * source_alpha + under.rgb * under_alpha * (1.0 - source_alpha))
    / max(output_alpha, 0.00001);
  return vec4f(output_rgb, output_alpha);
}
`;

export const CSS_TO_UV_WGSL = String.raw`
fn css_to_uv(offset: vec2f) -> vec2f {
  return offset / max(surface.xy, vec2f(1.0));
}
`;

export const INK_STRUCT_WGSL = String.raw`
// Shade hooks composite layers behind the glyph and may tint or fade the glyph itself.
struct Ink {
  behind: vec4f,
  core_color: vec3f,
  core_alpha: f32,
  glyph_alpha: f32,
}
`;
