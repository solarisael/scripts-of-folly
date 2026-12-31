const whisper_slot = 10u;

fn whisper_shade(uv: vec2f, time: f32, ink: Ink) -> Ink {
  var out = ink;
  let intensity = settings[whisper_slot].x;
  let motion = settings[whisper_slot].y;
  let speed = max(settings[whisper_slot].z, 0.001);
  let em_px = max(surface.z, 1.0);
  let em = css_to_uv(vec2f(em_px));
  let is_dark = dark_page(base.rgb);
  let place = (uv * surface.xy) / em_px;
  let drift = time * speed * 0.42 * clamp(motion, 0.25, 1.5);

  // Wind-sheared breath curls blowing gently right & slightly upward off every stroke
  let shear = ink_fbm(vec3f(place.x * 1.1 - drift * 1.2, place.y * 2.6 + drift * 0.15, drift * 0.25));
  let wisp_uv1 = uv + vec2f(-0.22 - 0.12 * shear, 0.06 + 0.05 * shear) * em * intensity;
  let wisp_uv2 = uv + vec2f(-0.48 - 0.18 * shear, 0.12 - 0.06 * shear) * em * intensity;

  let trail1 = soft_mask(wisp_uv1, em * (0.14 * intensity));
  let trail2 = soft_mask(wisp_uv2, em * (0.32 * intensity));
  let mist_mask = smoothstep(-0.25, 0.65, ink_fbm(vec3f(place.x * 1.6 - drift * 1.5, place.y * 2.2, drift * 0.35 + 4.1)));

  let breath_col = mix(vec3f(0.32, 0.38, 0.46), vec3f(0.76, 0.85, 0.96), is_dark);
  out.behind = over_straight(out.behind, breath_col, trail2 * (0.28 + 0.45 * mist_mask) * intensity);
  out.behind = over_straight(out.behind, mix(base.rgb, breath_col, 0.55), trail1 * (0.38 + 0.32 * mist_mask) * intensity);

  // Spatial breathiness: crisp onset on left, softly evaporating whisper toward the right & top
  let fade_across = mix(0.92, 0.58, smoothstep(0.18, 0.88, uv.x));
  let edge_erode = smoothstep(-0.35, 0.55, shear) * 0.22 * clamp(intensity, 0.0, 1.2);
  out.core_color = mix(out.core_color, breath_col, 0.28 * clamp(intensity, 0.0, 1.2));
  out.core_alpha *= clamp(fade_across - edge_erode, 0.48, 1.0);
  return out;
}
