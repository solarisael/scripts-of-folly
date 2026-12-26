// An intermediate picture that the next layer reads.
struct Window {
  resolution: vec2f,
  time: f32,
}

@group(0) @binding(0) var<uniform> win: Window;

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let wave = 0.5 + 0.5 * sin(uv.x * 20.0 + win.time);

  return vec4f(uv.x, uv.y, wave, 1.0);
}
