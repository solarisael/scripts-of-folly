const drown_slot = 20u;
const drown_padding_css = 64.0;

fn drown_wave_y(uv: vec2f, time: f32) -> f32 {
  let motion = settings[drown_slot].y;
  let speed = max(settings[drown_slot].z, 0.001);
  let t = time * speed * clamp(motion, 0.2, 1.5);
  let css_x = uv.x * surface.x;
  let ripple = sin(css_x * 0.065 + t * 2.8) * 3.2
    + sin(css_x * 0.14 - t * 1.9) * 1.6
    + ink_simplex(vec3f(css_x * 0.03, t * 0.6, 2.3)) * 2.4;
  // Undulating waterline sits right across the middle (~52%) of the glyph box
  return 0.52 + ripple / max(surface.y, 1.0);
}

fn drown_motion(uv: vec2f, time: f32) -> vec2f {
  let intensity = settings[drown_slot].x;
  let motion = settings[drown_slot].y;
  let speed = max(settings[drown_slot].z, 0.001);
  if (intensity <= 0.0) { return uv; }

  let wave_y = drown_wave_y(uv, time);
  let sub = smoothstep(wave_y - 0.015, wave_y + 0.035, uv.y);
  if (sub <= 0.0) { return uv; }

  let em = css_to_uv(vec2f(surface.z));
  let t = time * speed * clamp(motion, 0.2, 1.5);
  let css = uv * surface.xy;
  let refract_x = sin(css.y * 0.28 + t * 3.4 + css.x * 0.04) * 0.095
    + ink_simplex(vec3f(css * 0.05, t * 0.9)) * 0.055;
  let refract_y = cos(css.x * 0.12 - t * 2.2) * 0.04;
  return uv + vec2f(refract_x, refract_y) * em * sub * clamp(intensity, 0.5, 1.5);
}

fn drown_shade(uv: vec2f, time: f32, ink: Ink) -> Ink {
  var out = ink;
  let intensity = settings[drown_slot].x;
  let motion = settings[drown_slot].y;
  let speed = max(settings[drown_slot].z, 0.001);
  let is_dark = dark_page(base.rgb);
  let em_px = max(surface.z, 1.0);
  let em = css_to_uv(vec2f(em_px));
  let css = uv * surface.xy;
  let t = time * speed * clamp(motion, 0.2, 1.5);

  let wave_y = drown_wave_y(uv, time);
  let sub = smoothstep(wave_y - 0.012, wave_y + 0.028, uv.y);
  let men_d = (uv.y - wave_y) * max(surface.y, 1.0) / 2.2;
  let meniscus = exp(-(men_d * men_d));

  // Deep abyssal teal-aqua water tint (unmistakably aquatic in BOTH dark and light!)
  let deep_water = mix(vec3f(0.05, 0.34, 0.52), vec3f(0.06, 0.48, 0.64), is_dark);
  let bright_caustic = mix(vec3f(0.18, 0.68, 0.84), vec3f(0.56, 0.96, 1.0), is_dark);
  let foam = mix(vec3f(0.24, 0.66, 0.82), vec3f(0.84, 0.98, 1.0), is_dark);

  // Translucent submerged depth pool strictly below the waterline around the letters
  let pool_env = clamp(soft_mask(uv, em * 0.72) * 2.2, 0.0, 1.0) * sub;
  let caustic_field = 1.0 - abs(ink_simplex(vec3f(css.x * 0.075 + t * 0.7, css.y * 0.095 - t * 0.45, t * 0.5)));
  let caustics = pow(clamp(caustic_field, 0.0, 1.0), 3.2);

  out.behind = over_straight(out.behind, deep_water, clamp(pool_env * mix(0.26, 0.46, is_dark) * intensity, 0.0, 1.0));
  out.behind = over_straight(out.behind, bright_caustic, clamp(pool_env * caustics * mix(0.32, 0.58, is_dark) * intensity, 0.0, 1.0));

  // Tiny rising bubbles below the waterline
  let b_cell = floor((css + vec2f(0.0, t * 18.0)) / 14.0);
  let b_local = fract((css + vec2f(0.0, t * 18.0)) / 14.0) - vec2f(0.5);
  let b_seed = hash21(b_cell);
  let bubble = step(0.84, b_seed) * (1.0 - smoothstep(0.08, 0.22, length(b_local - (vec2f(b_seed, fract(b_seed * 17.3)) - 0.5) * 0.4)));
  out.behind = over_straight(out.behind, foam, clamp(bubble * pool_env * 0.78 * intensity, 0.0, 1.0));

  // Glistening meniscus line where the water surface meets the word
  let near_word = clamp(soft_mask(uv, em * 0.45) * 2.6, 0.0, 1.0);
  out.behind = over_straight(out.behind, foam, clamp(meniscus * near_word * mix(0.68, 0.85, is_dark) * intensity, 0.0, 1.0));

  // Submerged lower letter halves take deep aquatic tint + dancing caustic highlights
  let submerged_ink = mix(deep_water, bright_caustic, caustics * 0.72 + meniscus * 0.5);
  out.core_color = mix(out.core_color, submerged_ink, sub * mix(0.76, 0.82, is_dark) * clamp(intensity, 0.0, 1.2));
  out.core_color = mix(out.core_color, foam, meniscus * ink.glyph_alpha * 0.75);
  out.core_alpha *= mix(1.0, 0.86, sub * 0.5);
  return out;
}
