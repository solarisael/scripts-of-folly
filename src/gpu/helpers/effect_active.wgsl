// Composition order is fixed below. Unnamed slots have zero intensity.
fn effect_active(slot: u32) -> bool {
  return settings[slot].x > 0.0;
}
