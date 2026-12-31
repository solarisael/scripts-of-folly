const shadow_slot = 2u;

fn shadow_tap(uv: vec2f, offset: vec2f, reach: f32, blur_em: f32, squash: f32, pivot_y: f32) -> f32 {
  let shifted = uv - offset * reach;
  let floor_uv = vec2f(shifted.x, pivot_y + (shifted.y - pivot_y) / squash);
  return soft_mask(floor_uv, css_to_uv(vec2f(surface.z * blur_em)));
}

fn shadow_shade(uv: vec2f, time: f32, ink: Ink) -> Ink {
  var out = ink;
  let intensity = settings[shadow_slot].x;
  let motion = settings[shadow_slot].y;
  let speed = max(settings[shadow_slot].z, 0.001);
  let em = max(surface.z, 1.0);
  let is_dark = dark_page(base.rgb);

  let sway_phase = hash21(vec2f(surface.x, surface.y));
  let sway = sin((time * speed / 8.0 + sway_phase) * 6.2831853) * motion * 0.12;
  let angle = 0.82 + sway;
  // Clear directional throw down-right so shadow separates unmistakably from the glyph
  let offset = css_to_uv(vec2f(cos(angle), sin(angle)) * (em * 0.22 * clamp(intensity, 0.5, 1.5)));

  let block_height = surface.y - 64.0 * 2.0;
  let floor_squash = mix(0.88, 1.0, smoothstep(em * 2.2, em * 2.8, block_height));
  let pivot_y = 1.0 - (64.0 + em * 0.28) / max(surface.y, 1.0);

  let umbra = shadow_tap(uv, offset, 0.55, 0.045, 1.0, pivot_y);
  let mid = shadow_tap(uv, offset, 0.95, 0.12, floor_squash, pivot_y);
  let penumbra = shadow_tap(uv, offset, 1.35, 0.26, floor_squash, pivot_y);

  // Dark mode: subtle ambient floor lift strictly behind the shadow zone so pitch-black shadow reads darker than the card!
  if (is_dark > 0.5) {
    let stage = soft_mask(uv - offset * 0.55, css_to_uv(vec2f(em * 0.48)));
    out.behind = over_straight(out.behind, vec3f(0.32, 0.37, 0.46), stage * 0.60 * intensity);
  }

  let shadow_tint = mix(vec3f(0.06, 0.08, 0.13), vec3f(0.0, 0.0, 0.0), is_dark);
  out.behind = over_straight(out.behind, shadow_tint, penumbra * mix(0.28, 0.55, is_dark) * intensity);
  out.behind = over_straight(out.behind, shadow_tint, mid * mix(0.48, 0.82, is_dark) * intensity);
  out.behind = over_straight(out.behind, shadow_tint, umbra * mix(0.72, 0.96, is_dark) * intensity);

  // Subtle top-left directional highlight rim on elevated glyphs
  let rim_uv = uv + offset * 0.16;
  let top_rim = clamp((ink.glyph_alpha - soft_mask(rim_uv, css_to_uv(vec2f(em * 0.03)))) * 1.8, 0.0, 1.0);
  out.core_color = mix(out.core_color, mix(out.core_color * 1.15, vec3f(1.0, 0.98, 0.94), is_dark), top_rim * 0.32 * is_dark);
  return out;
}
