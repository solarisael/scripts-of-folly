struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) css: vec2f,
};

@group(0) @binding(0) var<uniform> frame: vec4f;
@group(0) @binding(1) var<uniform> rect: vec4f;
@group(0) @binding(2) var<uniform> clip: vec4f;
// The part of the image to read, in texture coordinates: left, top, width, height.
@group(0) @binding(3) var<uniform> source: vec4f;
// One tap step in texture coordinates, along one axis.
@group(0) @binding(4) var<uniform> kernel: vec4f;
@group(0) @binding(7) var image: texture_2d<f32>;
@group(0) @binding(8) var image_sampler: sampler;

@vertex
fn vs_main(@builtin(vertex_index) vertex_index: u32) -> VertexOut {
  var points = array<vec2f, 6>(
    vec2f(0.0, 0.0), vec2f(1.0, 0.0), vec2f(0.0, 1.0),
    vec2f(0.0, 1.0), vec2f(1.0, 0.0), vec2f(1.0, 1.0)
  );
  let uv = points[vertex_index];
  let css = rect.xy + uv * rect.zw;
  let ndc = vec2f(css.x / max(frame.x, 1.0) * 2.0 - 1.0,
    1.0 - css.y / max(frame.y, 1.0) * 2.0);
  var output: VertexOut;
  output.position = vec4f(ndc, 0.0, 1.0);
  output.uv = uv;
  output.css = css;

  return output;
}

@fragment
fn fs_main(input: VertexOut) -> @location(0) vec4f {
  if (input.css.x < clip.x || input.css.y < clip.y
      || input.css.x > clip.z || input.css.y > clip.w) {
    return vec4f(0.0);
  }

  let half_texel = 0.5 / vec2f(textureDimensions(image));
  let low = source.xy + half_texel;
  let high = source.xy + source.zw - half_texel;
  let center = source.xy + input.uv * source.zw;
  var sum = vec4f(0.0);
  var total = 0.0;

  // Twelve taps on each side reach three standard deviations of four steps.
  for (var index = -12; index <= 12; index += 1) {
    let offset = f32(index);
    let weight = exp(-offset * offset / 32.0);
    let point = center + kernel.xy * offset;
    total += weight;

    // A tap beyond the image adds transparent black, never a neighbor.
    if (point.x >= source.x && point.y >= source.y
        && point.x <= source.x + source.z && point.y <= source.y + source.w) {
      sum += weight * textureSampleLevel(image, image_sampler, clamp(point, low, high), 0.0);
    }
  }

  return sum / total;
}
