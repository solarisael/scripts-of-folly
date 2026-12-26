// How dark the page is, from 0 on paper to 1 at night. No effect can see the
// page, so this reads the ink on it: light ink means a dark page.
export fn dark_page(base_rgb: vec3f) -> f32 {
  return smoothstep(0.45, 0.75, dot(base_rgb, vec3f(0.21, 0.72, 0.07)));
}

// Puts a colour over a layer. Both hold straight colour, not premultiplied.
export fn over_straight(under: vec4f, rgb: vec3f, alpha: f32) -> vec4f {
  let source_alpha = clamp(alpha, 0.0, 1.0);
  let under_alpha = clamp(under.a, 0.0, 1.0);
  let output_alpha = source_alpha + under_alpha * (1.0 - source_alpha);
  let output_rgb = (rgb * source_alpha + under.rgb * under_alpha * (1.0 - source_alpha))
    / max(output_alpha, 0.00001);
  return vec4f(output_rgb, output_alpha);
}
