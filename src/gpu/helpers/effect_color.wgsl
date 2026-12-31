fn effect_color(slot: u32) -> vec3f {
  let candidate = colors[slot].rgb;
  let present = max(candidate.x, max(candidate.y, candidate.z)) > 0.0001;
  return select(base.rgb, candidate, present);
}
