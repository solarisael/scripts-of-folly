const cadence_oracular_slot = 13u;
const cadence_oracular_padding = 64.0;

fn cadence_oracular_shade(uv: vec2f, time: f32, ink: Ink) -> Ink {
  var out = ink;
  let intensity = settings[cadence_oracular_slot].x;
  let motion = settings[cadence_oracular_slot].y;
  let speed = max(settings[cadence_oracular_slot].z, 0.001);
  let is_dark = dark_page(base.rgb);
  let em_px = max(surface.z, 1.0);
  let em = css_to_uv(vec2f(em_px));
  let css = uv * surface.xy;
  let phrase_w = max(surface.x - 2.0 * cadence_oracular_padding, 1.0);
  let norm_x = clamp((css.x - cadence_oracular_padding) / phrase_w, 0.0, 1.0);

  // Traveling harmonic oracle crest sweeping smoothly across syllables
  let phase = fract(time * speed * 0.22 + 0.32);
  let crest_d = (norm_x - phase) / 0.22;
  let crest = exp(-(crest_d * crest_d));
  let harmonic = 0.5 + 0.5 * sin(norm_x * 10.0 - time * speed * 2.2 * clamp(motion, 0.2, 1.5));
  let resonance = clamp(0.35 + 0.65 * crest + 0.25 * harmonic, 0.0, 1.2);

  let oracle_gold = mix(vec3f(0.80, 0.52, 0.10), vec3f(1.0, 0.82, 0.36), is_dark);
  let oracle_ivory = mix(vec3f(0.62, 0.36, 0.04), vec3f(1.0, 0.96, 0.82), is_dark);

  // Clearly legible ascending prophetic ghost-echoes rising above the active syllables!
  let echo1_uv = uv + vec2f(0.0, (0.20 + 0.06 * harmonic) * em.y);
  let echo2_uv = uv + vec2f(0.0, (0.42 + 0.10 * harmonic) * em.y);
  let echo1 = soft_mask(echo1_uv, em * 0.055);
  let echo2 = soft_mask(echo2_uv, em * 0.12);

  out.behind = over_straight(out.behind, oracle_gold, clamp(echo2 * (0.24 + 0.34 * crest) * intensity, 0.0, 1.0));
  out.behind = over_straight(out.behind, oracle_ivory, clamp(echo1 * (0.34 + 0.38 * crest) * intensity, 0.0, 1.0));

  // Vertical liturgical light shafts rising behind the active oracle syllable
  let shaft_y = (1.0 - smoothstep(0.38, 0.86, uv.y)) * smoothstep(0.12, 0.32, uv.y);
  let shaft_noise = 0.6 + 0.4 * ink_simplex(vec3f(norm_x * 9.0, uv.y * 2.0 - time * 0.4, 1.7));
  let halo = soft_mask(uv, em * 0.55);
  out.behind = over_straight(out.behind, oracle_gold, clamp((halo * 0.45 + crest * shaft_y * shaft_noise * 0.26) * intensity, 0.0, 1.0));

  out.core_color = mix(out.core_color, oracle_ivory, crest * 0.48 * clamp(intensity, 0.0, 1.2));
  return out;
}
