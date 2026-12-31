// Real GPU separable Gaussian blur (#10) using bilinear tap pairing.
// Two passes (horizontal, then vertical) over any field, plane, sky, or text target.
struct GaussianParams {
  // xy: pass direction in UV texel units (1/w, 0) or (0, 1/h), z: tap_count (1..=9), w: reserved
  axis: vec4f,
  // Packed up to 9 paired (offset, weight) entries across 5 vec4f slots:
  // taps[0].xy = (off0, w0), taps[0].zw = (off1, w1), ...
  taps: array<vec4f, 5>,
};
@group(0) @binding(0) var<uniform> params: GaussianParams;
@group(0) @binding(1) var source_tex: texture_2d<f32>;
@group(0) @binding(2) var source_sampler: sampler;

struct Vertex {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};

@vertex fn vs_main(@builtin(vertex_index) index: u32) -> Vertex {
  let x = f32((index << 1u) & 2u);
  let y = f32(index & 2u);
  var out: Vertex;
  out.position = vec4f(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
  out.uv = vec2f(x, y);
  return out;
}

fn tap_at(i: u32) -> vec2f {
  let slot = params.taps[i >> 1u];
  return select(slot.xy, slot.zw, (i & 1u) == 1u);
}

fn read_clamped(uv: vec2f, half_px: vec2f) -> vec4f {
  return textureSampleLevel(source_tex, source_sampler, clamp(uv, half_px, vec2f(1.0) - half_px), 0.0);
}

@fragment fn fs_main(in: Vertex) -> @location(0) vec4f {
  let dims = max(vec2f(textureDimensions(source_tex)), vec2f(1.0));
  let half_px = 0.5 / dims;
  let count = u32(clamp(params.axis.z, 1.0, 9.0));
  let center = tap_at(0u);
  var acc = read_clamped(in.uv, half_px) * center.y;
  var weight_sum = center.y;

  for (var i: u32 = 1u; i < 9u; i += 1u) {
    if (i >= count) { break; }
    let t = tap_at(i);
    let delta = params.axis.xy * t.x;
    acc += (read_clamped(in.uv + delta, half_px) + read_clamped(in.uv - delta, half_px)) * t.y;
    weight_sum += 2.0 * t.y;
  }

  return acc / max(weight_sum, 1e-5);
}
