fn sample_mask(uv: vec2f) -> f32 {
  return sample_rgba(uv).a;
}
