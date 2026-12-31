const veil_slot = 12u;

fn veil_shade(uv: vec2f, time: f32, ink: Ink) -> Ink {
  var out = ink;
  let intensity = settings[veil_slot].x;
  let motion = settings[veil_slot].y;
  let speed = max(settings[veil_slot].z, 0.001);
  let is_dark = dark_page(base.rgb);
  let em_px = max(surface.z, 1.0);
  let em = css_to_uv(vec2f(em_px));
  let place = (uv * surface.xy) / em_px;
  let drift = time * speed * 0.35 * clamp(motion, 0.25, 1.5);

  // Flowing diagonal/vertical silk drapery folds billowing smoothly across the letters
  let billow = ink_fbm(vec3f(place.x * 0.75 - drift * 0.5, place.y * 0.55 + drift * 0.2, drift * 0.22));
  let fold_wave = sin(place.x * 3.8 + place.y * 1.4 + billow * 3.6 - drift * 1.3);
  let ridge = pow(max(0.5 + 0.5 * fold_wave, 0.0), 2.6);
  let trough = 1.0 - ridge;

  // Gently refract glyph sampling along the silk fold slope
  let refract_uv = uv + vec2f(fold_wave * 0.032, billow * 0.025) * em * clamp(intensity, 0.0, 1.2);
  let veiled_soft = soft_mask(refract_uv, em * (0.06 + 0.08 * ridge));

  // Soft bounding envelope so the silk curtain hugs the phrase gracefully
  let envelope = clamp(soft_mask(uv, em * 0.85) * 2.4, 0.0, 1.0);
  let silk_dark = mix(vec3f(0.58, 0.64, 0.78), vec3f(0.92, 0.96, 1.0), ridge);
  let silk_light = mix(vec3f(0.16, 0.22, 0.34), vec3f(0.46, 0.52, 0.66), ridge);
  let silk_col = mix(silk_light, silk_dark, is_dark);

  // Behind: luminous gossamer curtain folds catching moonlight
  out.behind = over_straight(out.behind, silk_col, envelope * (0.16 + 0.46 * ridge) * intensity);
  out.behind = over_straight(out.behind, mix(base.rgb, silk_col, 0.5), veiled_soft * (0.28 + 0.35 * ridge) * intensity);

  // Foreground: peer through the translucent silk fold crests!
  out.core_color = mix(out.core_color, silk_col, (0.18 + 0.44 * ridge) * clamp(intensity, 0.0, 1.2));
  out.core_alpha *= clamp(mix(0.88, 0.54, ridge * clamp(intensity, 0.0, 1.2)), 0.45, 1.0);
  return out;
}
