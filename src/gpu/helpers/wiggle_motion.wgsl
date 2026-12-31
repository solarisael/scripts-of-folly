fn wiggle_motion(phase: f32) -> vec3f {
  let p = fract(phase);
  if (p < 0.25) {
    return mix(vec3f(0.0, 0.0, 0.0), vec3f(0.0, -0.075, -0.55), p * 4.0);
  }
  if (p < 0.50) {
    return mix(vec3f(0.0, -0.075, -0.55), vec3f(0.0, 0.075, 0.55), (p - 0.25) * 4.0);
  }
  if (p < 0.75) {
    return mix(vec3f(0.0, 0.075, 0.55), vec3f(0.0, -0.0375, 0.35), (p - 0.50) * 4.0);
  }
  return mix(vec3f(0.0, -0.0375, 0.35), vec3f(0.0, 0.0, 0.0), (p - 0.75) * 4.0);
}
