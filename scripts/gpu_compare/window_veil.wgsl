// A premultiplied plane over the view: half black in its left half.
struct Window {
  resolution: vec2f,
}

@group(0) @binding(0) var<uniform> win: Window;

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let middle = floor(win.resolution.x * 0.5);

  return vec4f(0.0, 0.0, 0.0, 0.5 * step(uv.x * win.resolution.x, middle));
}
