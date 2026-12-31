// Single-pass camera-focused Bokeh depth-of-field (#11, Dennis Gustafsson golden-angle spiral).
// Pure function of camera (depth, focus_dist, aperture): still camera = still picture,
// identical under prefers-reduced-motion, with exact texel depth reads, zero foreground bleed,
// and premultiplied-alpha partition of unity.
struct BokehParams {
  // xy: 1.0 / size, z: focus_dist, w: aperture
  lens: vec4f,
  // x: max_coc_px, y: sample_count (16..64), z: highlight_gain (>=0), w: near_scale (>=0)
  quality: vec4f,
};
@group(0) @binding(0) var<uniform> params: BokehParams;
@group(0) @binding(1) var color_tex: texture_2d<f32>;
@group(0) @binding(2) var depth_tex: texture_2d<f32>;
@group(0) @binding(3) var tex_sampler: sampler;

const GOLDEN_ANGLE: f32 = 2.39996323;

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

fn coc_of(depth: f32) -> f32 {
  let d = max(depth, 0.001);
  let signed_blur = (d - params.lens.z) * max(params.lens.w, 0.0) / d;
  return clamp(signed_blur, -1.0, 1.0) * max(params.quality.x, 0.0);
}

fn luma(rgb: vec3f) -> f32 {
  return dot(rgb, vec3f(0.2126, 0.7152, 0.0722));
}

// Texel-exact depth load: works with unfilterable float32 depth textures and mismatched scales.
fn load_depth(uv: vec2f, depth_dims: vec2f) -> f32 {
  let max_coord = max(depth_dims - vec2f(1.0), vec2f(0.0));
  let coord = vec2i(clamp(floor(uv * depth_dims), vec2f(0.0), max_coord));
  return textureLoad(depth_tex, coord, 0).r;
}

fn highlight_weight(rgb: vec3f, coc: f32, gain: f32) -> f32 {
  let lum = luma(rgb);
  let hi = smoothstep(0.32, 0.95, lum) * smoothstep(1.2, 5.0, coc);
  return 1.0 + max(gain, 0.0) * 3.5 * hi * hi;
}

@fragment fn fs_main(in: Vertex) -> @location(0) vec4f {
  let dims = max(vec2f(textureDimensions(color_tex)), vec2f(1.0));
  let depth_dims = max(vec2f(textureDimensions(depth_tex)), vec2f(1.0));
  let half_px = 0.5 / dims;
  let uv = clamp(in.uv, half_px, vec2f(1.0) - half_px);

  let center_color = textureSampleLevel(color_tex, tex_sampler, uv, 0.0);
  let center_depth = load_depth(uv, depth_dims);
  let center_coc = coc_of(center_depth);
  let center_abs = abs(center_coc);

  if (params.lens.w <= 1e-5 || params.quality.x <= 0.25) {
    return center_color;
  }

  let samples = u32(clamp(params.quality.y, 16.0, 64.0));
  let inv_samples = 1.0 / f32(samples);
  let max_r = max(params.quality.x, 1.0);
  let feather = max(1.35, max_r * 0.14);
  let gain = max(params.quality.z, 0.0);
  let near_scale = max(params.quality.w, 0.0);

  let center_w = highlight_weight(center_color.rgb, center_abs, gain);
  var acc_rgb = center_color.rgb * center_w;
  var acc_a = center_color.a * center_w;
  var total_w = center_w;

  for (var i: u32 = 1u; i <= 64u; i += 1u) {
    if (i > samples) { break; }
    let frac = sqrt((f32(i) - 0.5) * inv_samples);
    let radius = frac * max_r;
    let angle = f32(i) * GOLDEN_ANGLE;
    let offset = vec2f(cos(angle), sin(angle)) * radius * params.lens.xy;
    let sample_uv = clamp(uv + offset, half_px, vec2f(1.0) - half_px);

    let s_col = textureSampleLevel(color_tex, tex_sampler, sample_uv, 0.0);
    let s_depth = load_depth(sample_uv, depth_dims);
    let s_coc = coc_of(s_depth);
    let s_abs = abs(s_coc);

    // Near/far separation: background never bleeds onto sharp foreground; near out-of-focus softens smoothly.
    var effective_coc = s_abs;
    if (s_depth > center_depth + 0.002) {
      effective_coc = min(s_abs, center_abs);
    } else if (s_depth + 0.002 < center_depth) {
      effective_coc = s_abs * select(1.0, near_scale, s_coc < 0.0);
    }

    if (effective_coc <= 0.05) { continue; }
    let disc = smoothstep(max(radius - feather, 0.0), radius + feather, effective_coc);
    if (disc <= 0.001) { continue; }

    let w = disc * highlight_weight(s_col.rgb, effective_coc, gain);
    acc_rgb += s_col.rgb * w;
    acc_a += s_col.a * w;
    total_w += w;
  }

  let inv_w = 1.0 / max(total_w, 1e-5);
  return vec4f(acc_rgb * inv_w, clamp(acc_a * inv_w, 0.0, 1.0));
}
