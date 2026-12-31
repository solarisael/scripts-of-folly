const glow_slot = 0u;

fn glow_shade(uv: vec2f, time: f32, ink: Ink) -> Ink {
  var out = ink;
  let intensity = settings[glow_slot].x;
  let motion = settings[glow_slot].y;
  let tempo = time * max(settings[glow_slot].z, 0.001);
  let em = css_to_uv(vec2f(surface.z, surface.z));
  let is_dark = dark_page(base.rgb);

  let seed = hash21(vec2f(surface.x, surface.y));
  let breath = 1.0 + 0.14 * motion * sin(tempo * 1.6 + seed * 6.2831853);
  let shimmer = ink_simplex(vec3f(uv.x * 3.5, uv.y * 2.2 + tempo * 0.55, tempo * 0.25 + seed * 5.0));
  let heat_offset = vec2f(shimmer * 0.03 * motion, 0.065 * motion) * em;

  let raw_accent = effect_color(glow_slot);
  let warm_sun = vec3f(0.98, 0.68, 0.18);
  let dark_gold = vec3f(1.0, 0.86, 0.56);
  let accent = mix(mix(warm_sun, raw_accent, 0.28), mix(raw_accent, dark_gold, 0.42), is_dark);
  let core_color = mix(vec3f(1.0, 0.82, 0.36), vec3f(1.0, 0.96, 0.84), is_dark);
  let outer_color = mix(vec3f(0.96, 0.72, 0.28), accent, is_dark);

  let outer = soft_mask(uv + heat_offset, em * (mix(0.65, 1.05, is_dark) * intensity));
  let middle = soft_mask(uv, em * (0.38 * intensity));
  let tight = soft_mask(uv, em * (0.14 * intensity));

  if (outer + middle + tight == 0.0) { return ink; }

  let flame = clamp(1.0 + 0.32 * motion * ink_fbm(vec3f(uv.x * 2.8 - tempo * 0.08, uv.y * 0.7, tempo * 0.12 + seed * 11.0)), 0.55, 1.45);
  out.behind = over_straight(out.behind, outer_color, outer * mix(0.42, 0.36, is_dark) * intensity * breath * flame);
  out.behind = over_straight(out.behind, accent, middle * mix(0.55, 0.52, is_dark) * intensity * mix(1.0, flame, 0.6));
  out.behind = over_straight(out.behind, core_color, tight * mix(0.75, 0.72, is_dark) * intensity);

  // Warm backlit rim along stroke edges so light paper radiates instead of staining
  let inner_edge = clamp((ink.glyph_alpha - soft_mask(uv, em * 0.06)) * 2.4, 0.0, 1.0);
  out.core_color = mix(out.core_color, mix(vec3f(0.55, 0.26, 0.02), vec3f(1.0, 0.97, 0.88), is_dark), inner_edge * 0.38 * clamp(intensity, 0.0, 1.2));
  return out;
}
