// One plane: a sheet of paper with the page's own words in it.
struct Window {
  resolution: vec2f,
  pixel_ratio: f32,
  time: f32,
  frame_inset: vec2f,
  scheme: f32,
  ink_box: vec4f,
}

@group(0) @binding(0) var<uniform> win: Window;
@group(0) @binding(1) var ink: texture_2d<f32>;
@group(0) @binding(2) var ink_sampler: sampler;
@group(0) @binding(3) var paper: texture_2d<f32>;
@group(0) @binding(4) var paper_sampler: sampler;

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let size = win.resolution / win.pixel_ratio;
  let point = uv * size;
  let inner = point - win.frame_inset;
  let sheet = size - win.frame_inset * 2.0;
  let inside = step(0.0, inner.x) * step(0.0, inner.y)
    * step(inner.x, sheet.x) * step(inner.y, sheet.y);
  let word = textureSampleLevel(ink, ink_sampler, (inner + win.ink_box.xy) / win.ink_box.zw, 0.0).a;
  let base = textureSampleLevel(paper, paper_sampler, point / 64.0, 0.0).rgb;
  let lit = mix(base, base * 0.3, win.scheme) + 0.05 * sin(win.time * 3.0);
  let words = mix(vec3f(0.0), vec3f(1.0), win.scheme);

  return vec4f(mix(lit, words, word), 1.0) * inside;
}
