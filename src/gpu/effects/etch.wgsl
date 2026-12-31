const etch_slot = 9u;

fn etch_light_dir(time: f32) -> vec2f {
  let motion = settings[etch_slot].y;
  let speed = max(settings[etch_slot].z, 0.001);
  let drift = smoothstep(0.3, 0.6, motion) * sin(time * speed * 0.32);
  let angle = radians(225.0 + 12.0 * drift);
  return vec2f(cos(angle), sin(angle));
}

fn etch_shade(uv: vec2f, time: f32, ink: Ink) -> Ink {
  var out = ink;
  let intensity = settings[etch_slot].x;
  let em = surface.z;
  let is_dark = dark_page(base.rgb);
  let light_dir = etch_light_dir(time);
  let css = uv * surface.xy;

  // Finite-difference chisel bevel outside AND inside the incised stroke
  let step1 = css_to_uv(light_dir * max(1.3, 0.055 * em * intensity));
  let step2 = step1 * 2.1;
  let center = ink.glyph_alpha;
  let upper_left_cut = clamp(sample_mask(uv - step1) - center, 0.0, 1.0)
    + 0.5 * clamp(sample_mask(uv - step2) - center, 0.0, 1.0);
  let lower_right_lip = clamp(sample_mask(uv + step1) - center, 0.0, 1.0)
    + 0.5 * clamp(sample_mask(uv + step2) - center, 0.0, 1.0);

  let dark_cut = vec3f(0.01, 0.01, 0.012);
  let bright_lip = mix(vec3f(1.0, 0.99, 0.95), vec3f(0.95, 0.84, 0.62), is_dark);

  // Subtle recessed engraving plate halo
  let plate = soft_mask(uv, css_to_uv(vec2f(em * 0.14)));
  out.behind = over_straight(out.behind, mix(vec3f(0.76, 0.72, 0.65), vec3f(0.02, 0.025, 0.03), is_dark), plate * 0.35 * intensity);
  // Deep incised shadow lip (top-left) and crisp gleaming chiseled edge (bottom-right)
  out.behind = over_straight(out.behind, dark_cut, clamp(upper_left_cut * 1.15, 0.0, 0.95));
  out.behind = over_straight(out.behind, bright_lip, clamp(lower_right_lip * mix(0.92, 0.95, is_dark), 0.0, 0.95));

  // Inside the glyph: carved inner bevel gradient + crisp diagonal burin cross-hatching!
  let h_l = soft_mask(uv - step1 * 0.9, css_to_uv(vec2f(em * 0.04)));
  let h_r = soft_mask(uv + step1 * 0.9, css_to_uv(vec2f(em * 0.04)));
  let slope = clamp((h_l - h_r) * 3.2, -1.0, 1.0);

  let hatch1 = sin((css.x + css.y * 0.9) * 2.15 + ink_simplex(vec3f(css * 0.08, 1.3)) * 1.2);
  let hatch2 = sin((css.x - css.y * 0.9) * 2.15);
  let burin = smoothstep(0.15, 0.82, hatch1) * 0.7 + smoothstep(0.45, 0.95, hatch2) * 0.3;
  let grain = (hash21(floor(css)) - 0.5) * 0.12;

  let metal_dark = mix(vec3f(0.18, 0.14, 0.10), vec3f(0.36, 0.34, 0.31), is_dark);
  let metal_bright = mix(vec3f(0.68, 0.58, 0.44), vec3f(0.98, 0.92, 0.78), is_dark);
  var carved = mix(metal_dark, metal_bright, clamp(0.45 + slope * 0.48 + (burin - 0.4) * 0.24 + grain, 0.0, 1.0));
  out.core_color = mix(out.core_color, carved, clamp(0.88 * intensity, 0.0, 1.0));
  return out;
}
