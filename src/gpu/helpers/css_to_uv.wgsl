fn css_to_uv(offset: vec2f) -> vec2f {
  return offset / max(surface.xy, vec2f(1.0));
}
