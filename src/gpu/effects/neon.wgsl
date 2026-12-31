const neon_slot = 1u;
const neon_padding_css = 64.0;

fn neon_halo(uv: vec2f, radius: vec2f) -> f32 {
  return pow(max(soft_mask(uv, radius), 0.0), 1.45);
}

fn neon_shade(uv: vec2f, time: f32, ink: Ink) -> Ink {
  var out = ink;
  let intensity = settings[neon_slot].x;
  let motion = settings[neon_slot].y;
  let speed = max(settings[neon_slot].z, 0.001);
  let is_dark = dark_page(base.rgb);
  let raw = effect_color(neon_slot);
  let luma = dot(raw, vec3f(0.2126, 0.7152, 0.0722));
  // Hyper-saturate plasma color
  let plasma = clamp(mix(vec3f(luma), raw, 1.55) * mix(1.05, 1.22, is_dark), vec3f(0.0), vec3f(1.0));
  let em_px = max(surface.z, 1.0);
  let em = css_to_uv(vec2f(em_px, em_px));
  let hum = 1.0 + (hash21(vec2f(floor(time * 28.0 * speed), 3.7)) * 2.0 - 1.0) * 0.05 * motion;

  // Wet-street specular reflection below baseline
  let baseline = 1.0 - (neon_padding_css + 0.28 * em_px) / max(surface.y, 1.0);
  let below_css = (uv.y - baseline) * max(surface.y, 1.0);
  let reflection_fade = step(0.0, below_css) * (1.0 - smoothstep(0.0, em_px * 0.9, below_css));
  if (reflection_fade > 0.0) {
    let ripple = ink_simplex(vec3f(uv.y * 38.0, time * 0.7 * speed, 0.0)) * 0.005 * motion;
    let mirrored = vec2f(uv.x + ripple, baseline - (uv.y - baseline) / 1.4);
    let reflection = soft_mask(mirrored, css_to_uv(vec2f(4.5, 4.5))) * 0.22 * intensity * reflection_fade * hum;
    out.behind = over_straight(out.behind, plasma, reflection);
  }

  let reach = em * mix(1.0, intensity, 0.35);
  let gain = hum * clamp(intensity, 0.0, 1.6);

  // Light paper gets a crisp dark glass-tube backing casing so the bright filament pops in daylight
  if (is_dark < 0.5) {
    let casing = soft_mask(uv + css_to_uv(vec2f(0.0, 0.03 * surface.z)), em * 0.09);
    out.behind = over_straight(out.behind, vec3f(0.05, 0.08, 0.16), casing * 0.58 * clamp(intensity, 0.0, 1.2));
  }

  out.behind = over_straight(out.behind, plasma, clamp(neon_halo(uv, reach * 0.42) * mix(0.28, 0.24, is_dark) * gain, 0.0, 1.0));
  out.behind = over_straight(out.behind, plasma, clamp(neon_halo(uv, reach * 0.18) * mix(0.52, 0.62, is_dark) * gain, 0.0, 1.0));
  out.behind = over_straight(out.behind, mix(plasma, vec3f(1.0), 0.35), clamp(neon_halo(uv, reach * 0.07) * 0.95 * gain, 0.0, 1.0));

  // True tube profile: deep saturated plasma rim, blazing white-hot inner gas filament
  let blurred_in = soft_mask(uv, em * 0.055);
  let filament = smoothstep(0.46, 0.86, blurred_in) * ink.glyph_alpha;
  let tube_edge = mix(plasma * 0.72, plasma, is_dark);
  let hot_core = mix(mix(plasma, vec3f(1.0), 0.72), vec3f(1.0, 0.98, 0.95), is_dark);
  out.core_color = mix(tube_edge, hot_core, filament);
  return out;
}
