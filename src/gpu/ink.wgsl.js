import { BLUR_RADII } from "./blur_levels.js";

// Parts of the ink that the text programs share. ./wgsl.js sets them into
// each program; the program declares the bindings they read. Shared maths
// that reads no binding is in ../core/.

export const EFFECT_ACTIVE_WGSL = String.raw`
// Composition order is fixed below. Unnamed slots have zero intensity.
fn effect_active(slot: u32) -> bool {
  return settings[slot].x > 0.0;
}
`;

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
