fn sample_soft_mask(uv: vec2f, layer: f32) -> f32 {
  if (layer == 0.0) {
    return textureSampleLevel(glyph, glyph_sampler, uv, 0.0).a;
  }

  // Blur layers start at radius 2. Keep bilinear taps within their own
  // row even when the half-density atlas is magnified.
  let layers = 4.0;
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
  let level = clamp((requested - 0.0) / 2.0, 0.0, 1.0)
    + clamp((requested - 2.0) / 3.0, 0.0, 1.0)
    + clamp((requested - 5.0) / 7.0, 0.0, 1.0)
    + clamp((requested - 12.0) / 16.0, 0.0, 1.0);
  let lower = floor(level);
  let mask = sample_soft_mask(uv, lower);

  if (level == lower) { return mask; }

  return mix(mask, sample_soft_mask(uv, lower + 1.0), level - lower);
}
