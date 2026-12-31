const sigil_pulse_slot = 11u;

fn sigil_pulse_shade(uv: vec2f, time: f32, ink: Ink) -> Ink {
  var out = ink;
  let intensity = settings[sigil_pulse_slot].x;
  let motion = settings[sigil_pulse_slot].y;
  let speed = max(settings[sigil_pulse_slot].z, 0.001);
  let is_dark = dark_page(base.rgb);
  let em_px = max(surface.z, 1.0);
  let em = css_to_uv(vec2f(em_px));

  // Aspect-correct coordinates in em centered on the word
  let rel = (uv - vec2f(0.5)) * (surface.xy / em_px);
  let dist = length(rel);
  let angle = select(0.0, atan2(rel.y, rel.x), dist > 1e-4);
  let rot = time * speed * 0.35 * clamp(motion, 0.2, 1.5);

  // Sacred double concentric alchemical ring + 12 radial compass ticks + rotating diamond points
  let r_inner = 0.82;
  let r_outer = 1.08;
  let ring_in = 1.0 - smoothstep(0.018, 0.048, abs(dist - r_inner));
  let ring_out = 1.0 - smoothstep(0.016, 0.042, abs(dist - r_outer));

  let tick_band = smoothstep(r_inner - 0.03, r_inner + 0.02, dist) * (1.0 - smoothstep(r_outer - 0.02, r_outer + 0.04, dist));
  let spoke = pow(abs(cos((angle + rot) * 6.0)), 22.0) * tick_band;
  // Counter-rotating inscribed diamond (L1 norm)
  let c = cos(-rot * 0.8);
  let s = sin(-rot * 0.8);
  let rot_rel = vec2f(rel.x * c - rel.y * s, rel.x * s + rel.y * c);
  let diamond_d = abs(rot_rel.x) + abs(rot_rel.y);
  let diamond = 1.0 - smoothstep(0.02, 0.055, abs(diamond_d - 1.15));

  // Expanding shockwave pulse ring sweeping outward
  let cycle = fract(time * speed * 0.55 + 0.38);
  let wave_r = mix(0.18, 2.35, cycle);
  let wave_fade = smoothstep(0.0, 0.12, cycle) * (1.0 - smoothstep(0.55, 1.0, cycle));
  let wave_d = (dist - wave_r) / 0.14;
  let wave_ring = exp(-(wave_d * wave_d)) * wave_fade;

  let geom = clamp(ring_in * 0.85 + ring_out * 0.72 + spoke * 0.9 + diamond * 0.65, 0.0, 1.0);
  let gold = mix(vec3f(0.14, 0.28, 0.64), vec3f(0.98, 0.76, 0.30), is_dark);
  let vermilion = mix(vec3f(0.76, 0.16, 0.14), vec3f(1.0, 0.44, 0.22), is_dark);

  out.behind = over_straight(out.behind, gold, clamp(geom * mix(0.52, 0.68, is_dark) * intensity, 0.0, 1.0));
  out.behind = over_straight(out.behind, vermilion, clamp(wave_ring * mix(0.58, 0.82, is_dark) * intensity, 0.0, 1.0));

  // Subtle glyph rim ignition when the shockwave crest passes through the letters
  let glyph_glow = soft_mask(uv, em * 0.18) * (0.25 + 0.75 * wave_ring);
  out.behind = over_straight(out.behind, mix(gold, vermilion, 0.45), clamp(glyph_glow * 0.55 * intensity, 0.0, 1.0));
  out.core_color = mix(out.core_color, mix(vermilion, vec3f(1.0, 0.95, 0.78), is_dark), clamp(wave_ring * 0.42 * intensity, 0.0, 1.0));
  return out;
}
