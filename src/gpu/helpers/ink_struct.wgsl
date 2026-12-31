// Shade hooks composite layers behind the glyph and may tint or fade the glyph itself.
struct Ink {
  behind: vec4f,
  core_color: vec3f,
  core_alpha: f32,
  glyph_alpha: f32,
}
