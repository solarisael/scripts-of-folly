fn awaken_ink(css: vec2f, shaded: vec4f) -> vec4f {
  let awake = base.w;
  if (awake >= 1.0) {
    return shaded;
  }

  let original = sample_rgba((css - rect.xy) / rect.zw);
  if (awake <= 0.0) {
    return original;
  }

  let alpha = mix(original.a, shaded.a, awake);
  let rgb = mix(original.rgb * original.a, shaded.rgb * shaded.a, awake);

  return vec4f(rgb / max(alpha, 0.000001), alpha);
}
