const aura_slot = 8u;

fn aura_motes(place_em: vec2f, clock: f32, em_px: f32) -> f32 {
  let cell_em = 0.28;
  let rise_em = 0.52;
  let home = floor(place_em / cell_em);
  let radius_px = max(1.7, 0.078 * em_px);
  var light = 0.0;
  for (var below = 0; below < 3; below += 1) {
    let cell = home + vec2f(0.0, f32(below));
    let life_clock = clock + hash21(cell + vec2f(17.3, 5.1)) * 7.0;
    let cycle = floor(life_clock);
    if (hash21(cell + vec2f(cycle * 3.17, cycle * 1.61)) > 0.22) {
      continue;
    }
    let life = fract(life_clock);
    let jitter = vec2f(hash21(cell + vec2f(cycle * 2.3, 9.4)), hash21(cell + vec2f(4.7, cycle * 5.9)));
    let drift_x = sin(life * 6.2831853 + jitter.x * 6.2831853) * 0.10;
    let pos = (cell + jitter) * cell_em + vec2f(drift_x, -rise_em * life);
    let dist_px = length(place_em - pos) * em_px;
    let spark = exp(-dist_px * dist_px / (radius_px * radius_px));
    let fade = smoothstep(0.0, 0.18, life) * (1.0 - smoothstep(0.55, 1.0, life));
    light = max(light, spark * fade);
  }
  return light;
}

fn aura_shade(uv: vec2f, time: f32, ink: Ink) -> Ink {
  var out = ink;
  let intensity = settings[aura_slot].x;
  let motion = settings[aura_slot].y;
  let speed = max(settings[aura_slot].z, 0.001);
  let em_px = max(surface.z, 1.0);
  let em = css_to_uv(vec2f(em_px));
  let is_dark = dark_page(base.rgb);

  let css = uv * surface.xy;
  let place_em = css / em_px;
  let drift = time * speed * 0.55 * clamp(motion, 0.25, 1.5);

  // Domain-warped upward rising flame tongues licking directly off the glyph distance field
  let swirl_x = ink_fbm(vec3f(place_em * 1.35 + vec2f(0.0, drift * 0.9), drift * 0.35));
  let swirl_y = ink_fbm(vec3f(place_em * 1.15 + vec2f(9.2, drift * 1.25), drift * 0.4 + 2.7));
  let flame_uv = uv + vec2f(swirl_x * 0.14, 0.18 + swirl_y * 0.16) * em * clamp(intensity, 0.6, 1.4);

  let base_field = soft_mask(uv, em * 0.34);
  let rising_field = soft_mask(flame_uv, em * 0.42);
  let inner_field = soft_mask(uv + vec2f(swirl_x * 0.06, 0.07) * em, em * 0.16);

  let wisps = smoothstep(-0.18, 0.58, ink_fbm(vec3f(place_em * 2.1 + vec2f(swirl_x * 0.6, drift * 1.6), drift * 0.5)));
  let tongue = rising_field * (0.45 + 0.95 * wisps);
  let corona = base_field * 0.5 + inner_field * 0.85;

  let raw = effect_color(aura_slot);
  let dark_inner = mix(vec3f(1.0, 0.88, 0.48), raw, 0.35);
  let dark_outer = mix(vec3f(0.95, 0.42, 0.12), vec3f(0.68, 0.32, 0.95), smoothstep(0.15, 0.85, wisps));
  let light_inner = mix(vec3f(0.36, 0.18, 0.78), raw, 0.45);
  let light_outer = mix(vec3f(0.18, 0.44, 0.88), vec3f(0.76, 0.28, 0.62), smoothstep(0.15, 0.85, wisps));

  let inner_col = mix(light_inner, dark_inner, is_dark);
  let outer_col = mix(light_outer, dark_outer, is_dark);

  out.behind = over_straight(out.behind, outer_col, clamp(tongue * mix(0.62, 0.78, is_dark) * intensity, 0.0, 0.88));
  out.behind = over_straight(out.behind, inner_col, clamp(corona * mix(0.55, 0.72, is_dark) * intensity, 0.0, 0.92));

  // Rising luminous mana motes clustered in the aura field
  let mote_zone = clamp(soft_mask(uv + vec2f(0.0, 0.15) * em, em * 0.95) * 2.4, 0.0, 1.0);
  let motes = aura_motes(place_em, drift * 0.45, em_px) * mote_zone;
  let mote_col = mix(vec3f(0.58, 0.14, 0.74), vec3f(1.0, 0.94, 0.70), is_dark);
  out.behind = over_straight(out.behind, mote_col, clamp(motes * 0.95 * intensity, 0.0, 1.0));

  // Subtle iridescent rim glow on the glyphs themselves
  let rim = clamp((ink.glyph_alpha - soft_mask(uv, em * 0.045)) * 2.2, 0.0, 1.0);
  out.core_color = mix(out.core_color, inner_col, rim * 0.35 * clamp(intensity, 0.0, 1.2));
  return out;
}
