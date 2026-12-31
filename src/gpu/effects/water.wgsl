const drown_slot = 20u;

fn water_frame(texel: vec2f, row: f32) -> vec4f {
  let atlas_uv = (texel + vec2f(0.0, row * 64.0)) / vec2f(512.0, 2048.0);
  return textureSampleLevel(water_bank, glyph_sampler, atlas_uv, 0.0);
}

fn water_field(em: vec2f, time: f32, speed: f32, live: f32) -> vec4f {
  let tile = vec2f(0.5) + fract(em * vec2f(variation.w, 1.0) / 5.0) * 63.0;
  let texel = vec2f(variation.x * 64.0, 0.0) + tile;
  let sample_frame = fract(time * speed * variation.z * live / 3.6 + variation.y) * 32.0;
  let row = floor(sample_frame);
  return mix(water_frame(texel, row), water_frame(texel, (row + 1.0) % 32.0), sample_frame - row);
}

fn water_tap(uv: vec2f) -> vec3f {
  if (ripple.w <= 0.0) { return vec3f(0.0); }
  let age = ripple.z / 1.2;
  let offset = (uv - vec2f(0.5)) * surface.xy - ripple.xy;
  let distance_css = length(offset);
  let front = distance_css - 260.0 * age;
  if (abs(front) >= 24.0) { return vec3f(0.0); }
  let window_w = 0.5 + 0.5 * cos(front * 3.14159265 / 24.0);
  let strength = ripple.w * (1.0 - smoothstep(0.55, 1.0, age)) * window_w;
  let dir = offset / max(distance_css, 1.0);
  let bend = dir * (sin(front * 0.24) * 0.06 * strength);
  return vec3f(bend, max(0.0, cos(front * 0.24)) * strength);
}

fn drown_motion(uv: vec2f, time: f32) -> vec2f {
  let controls = max(settings[drown_slot].xyz, vec3f(0.0, 0.0, 0.001));
  let intensity = controls.x;
  let motion = controls.y;
  let speed = controls.z;
  let live = clamp((motion - 0.15) / 0.85, 0.0, 1.5);
  let em_px = max(surface.z, 1.0);
  let em = (uv - vec2f(0.5)) * surface.xy / em_px;
  let field = water_field(em, time, speed, live);
  let tap = water_tap(uv);
  let wave_y = 0.52 + 0.045 * sin(uv.x * 11.0 + time * speed * 1.45 * max(motion, 0.2))
    + 0.025 * cos(uv.x * 21.0 - time * speed * 0.9 * max(motion, 0.2));
  let submerged = smoothstep(wave_y - 0.04, wave_y + 0.05, uv.y);
  let bank_bend = (field.rg * 2.0 - 1.0) * 0.045 * clamp(intensity, 0.0, 1.5) * submerged;
  let wave_bend = vec2f(sin(uv.y * 28.0 + time * speed * 2.2), cos(uv.x * 18.0 - time * speed * 1.7))
    * 0.04 * clamp(intensity, 0.0, 1.5) * max(motion, 0.25) * submerged;
  let total_bend = bank_bend + wave_bend + tap.xy;
  let held = total_bend * min(1.0, 0.075 / max(length(total_bend), 0.0001));
  return uv - css_to_uv(held * em_px);
}

fn drown_shade(uv: vec2f, time: f32, ink: Ink) -> Ink {
  var out = ink;
  let controls = max(settings[drown_slot].xyz, vec3f(0.0, 0.0, 0.001));
  let intensity = clamp(controls.x, 0.0, 1.8);
  let motion = controls.y;
  let speed = controls.z;
  let live = clamp((motion - 0.15) / 0.85, 0.0, 1.5);
  let is_dark = dark_page(base.rgb);
  let em_px = max(surface.z, 1.0);
  let em = (uv - vec2f(0.5)) * surface.xy / em_px;
  let field = water_field(em, time, speed, live);
  let tap = water_tap(uv);

  let wave_y = 0.52 + 0.045 * sin(uv.x * 11.0 + time * speed * 1.45 * max(motion, 0.2))
    + 0.025 * cos(uv.x * 21.0 - time * speed * 0.9 * max(motion, 0.2));
  let submerged = smoothstep(wave_y - 0.03, wave_y + 0.035, uv.y);
  let men_d = (uv.y - wave_y) * max(surface.y, 1.0) / 2.2;
  let meniscus = exp(-(men_d * men_d));

  let water_col = mix(vec3f(0.0, 0.44, 0.62), vec3f(0.10, 0.72, 0.92), is_dark);
  let caustic_col = mix(vec3f(0.76, 0.95, 1.0), vec3f(0.84, 0.98, 1.0), is_dark);
  let crest_col = mix(vec3f(0.05, 0.62, 0.80), vec3f(0.78, 0.98, 1.0), is_dark);

  let depth_halo = soft_mask(uv, css_to_uv(vec2f(em_px * 0.24))) * submerged;
  let near_glyph = smoothstep(0.05, 0.4, soft_mask(uv, css_to_uv(vec2f(em_px * 0.28))));
  let caustic_strength = clamp(field.b * 1.35 + tap.z * 0.9, 0.0, 1.0) * submerged;

  out.behind = over_straight(out.behind, water_col, clamp(depth_halo * 0.82 * intensity, 0.0, 1.0));
  out.behind = over_straight(out.behind, crest_col, clamp(meniscus * near_glyph * mix(0.70, 0.86, is_dark) * intensity, 0.0, 1.0));
  out.behind = over_straight(out.behind, caustic_col, clamp(caustic_strength * near_glyph * 0.45 * intensity, 0.0, 1.0));

  let tinted = mix(out.core_color, water_col, clamp(submerged * mix(0.55, 0.65, is_dark) * intensity, 0.0, 0.88));
  let lit_core = mix(tinted, caustic_col, clamp(caustic_strength * 0.55 * intensity, 0.0, 0.7));
  out.core_color = mix(lit_core, crest_col, clamp(meniscus * 0.82 * intensity, 0.0, 0.9));
  out.core_alpha *= mix(1.0, 0.86, clamp(submerged * 0.6 * intensity, 0.0, 0.7));
  return out;
}

fn drown_single(uv: vec2f, time: f32) -> Ink {
  let warped = drown_motion(uv, time);
  return drown_shade(warped, time, sample_ink(warped));
}
