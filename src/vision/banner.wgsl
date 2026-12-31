import { pcg3d } from "../core/noise.wgsl";

struct Params {
  canvas_size: vec2f,
  image_size: vec2f,
  time: f32,
  variant: f32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var image_texture: texture_2d<f32>;
@group(0) @binding(2) var image_sampler: sampler;

fn hash31(cell: vec3f) -> f32 {
  let hashed = pcg3d(bitcast<vec3u>(vec3i(cell)));
  return f32(hashed.x >> 8u) * (1.0 / 16777216.0);
}

fn noise3(point: vec3f) -> f32 {
  let cell = floor(point);
  let local = fract(point);
  let smooth_local = local * local * (3.0 - 2.0 * local);
  let c000 = hash31(cell);
  let c100 = hash31(cell + vec3f(1.0, 0.0, 0.0));
  let c010 = hash31(cell + vec3f(0.0, 1.0, 0.0));
  let c110 = hash31(cell + vec3f(1.0, 1.0, 0.0));
  let c001 = hash31(cell + vec3f(0.0, 0.0, 1.0));
  let c101 = hash31(cell + vec3f(1.0, 0.0, 1.0));
  let c011 = hash31(cell + vec3f(0.0, 1.0, 1.0));
  let c111 = hash31(cell + vec3f(1.0, 1.0, 1.0));
  let x00 = mix(c000, c100, smooth_local.x);
  let x10 = mix(c010, c110, smooth_local.x);
  let x01 = mix(c001, c101, smooth_local.x);
  let x11 = mix(c011, c111, smooth_local.x);
  return mix(mix(x00, x10, smooth_local.y), mix(x01, x11, smooth_local.y), smooth_local.z);
}

fn fractal_noise3(point: vec3f) -> f32 {
  var total = 0.0;
  var amplitude = 0.5;
  var frequency = 1.0;
  for (var octave = 0; octave < 3; octave += 1) {
    total += noise3(point * frequency) * amplitude;
    frequency *= 2.05;
    amplitude *= 0.55;
  }
  return total / 0.85;
}

struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) uv_value: vec2f,
}

@vertex fn vs_main(@builtin(vertex_index) vertex_index: u32) -> VertexOutput {
  var positions = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0)
  );
  var uvs = array<vec2f, 6>(
    vec2f(0.0, 1.0), vec2f(1.0, 1.0), vec2f(0.0, 0.0),
    vec2f(0.0, 0.0), vec2f(1.0, 1.0), vec2f(1.0, 0.0)
  );
  var out: VertexOutput;
  out.position = vec4f(positions[vertex_index], 0.0, 1.0);
  out.uv_value = uvs[vertex_index];
  return out;
}

fn linear_to_srgb_channel(channel: f32) -> f32 {
  let clamped = clamp(channel, 0.0, 1.0);
  if (clamped <= 0.0031308) {
    return clamped * 12.92;
  }
  return 1.055 * pow(clamped, 1.0 / 2.4) - 0.055;
}

fn linear_to_srgb(color: vec3f) -> vec3f {
  return vec3f(
    linear_to_srgb_channel(color.r),
    linear_to_srgb_channel(color.g),
    linear_to_srgb_channel(color.b)
  );
}

// Exact signed distance (in CSS pixels, negative inside) for a sanctuary arch / inverted-bowl:
// semicircular dome of radius R crowning above y = base_y, sitting cleanly on a flat pedestal base.
fn arch_sdf(p: vec2f, r: f32, half_h: f32) -> f32 {
  // Arch center is at y = half_h - r; flat base is at y = -half_h
  let arch_y = half_h - r;
  let d_circle = length(vec2f(p.x, p.y - arch_y)) - r;
  let d_top = max(d_circle, -half_h - p.y);
  let q = abs(p) - vec2f(r, half_h);
  let d_box = length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0);
  // Above arch_y use the circle clipped by the flat pedestal base; below arch_y use the box
  return select(d_box, d_top, p.y > arch_y);
}

@fragment fn fs_main(input: VertexOutput) -> @location(0) vec4f {
  let effect_uv = vec2f(input.uv_value.x, 1.0 - input.uv_value.y);
  let canvas_aspect = max(params.canvas_size.x, 1.0) / max(params.canvas_size.y, 1.0);
  let image_aspect = max(params.image_size.x, 1.0) / max(params.image_size.y, 1.0);

  var image_uv = input.uv_value;
  if (image_aspect > canvas_aspect) {
    let scale = canvas_aspect / image_aspect;
    image_uv.x = (image_uv.x - 0.5) * scale + 0.5;
  } else {
    let scale = image_aspect / canvas_aspect;
    image_uv.y = (image_uv.y - 0.5) * scale + 0.5;
  }
  let source_color = textureSample(image_texture, image_sampler, clamp(image_uv, vec2f(0.0), vec2f(1.0)));

  // Exact pixel-space centered coordinates (true 1:1 aspect ratio!)
  let size = max(params.canvas_size, vec2f(1.0));
  let p = (effect_uv - vec2f(0.5)) * size;
  let min_side = min(size.x, size.y);

  // Mode 0: True 1:1 circular medallion aperture
  let circle_r = min_side * 0.43;
  let sd_round = length(p) - circle_r;

  // Mode 1: Poised sanctuary arch / inverted-bowl (wide dome + clean flat pedestal)
  let arch_half_h = min_side * 0.42;
  let arch_r = min(size.x * 0.34, arch_half_h * 1.45);
  let sd_bowl = arch_sdf(p, arch_r, arch_half_h);

  let sd = mix(sd_round, sd_bowl, clamp(params.variant, 0.0, 1.0));

  // Crisp 1.5px anti-aliased outer clip: ZERO scene pixels ever bleed outside sd > 0!
  let outer_alpha = 1.0 - smoothstep(-0.75, 0.75, sd);
  if (outer_alpha <= 0.001) {
    return vec4f(0.0);
  }

  // Subtle living atmospheric shimmer strictly inside the aperture interior
  let t = params.time * 0.14;
  let veil_noise = fractal_noise3(vec3f(effect_uv * vec2f(4.0, 3.6) + vec2f(t * 0.25, -t * 0.15), t * 0.2));
  let inner_vignette = smoothstep(-28.0, -3.0, sd);
  let interior_rgb = source_color.rgb + source_color.rgb * (inner_vignette * (veil_noise - 0.35) * 0.18);

  // Uniform opaque champagne-gold machined bezel ring composited cleanly OVER the clipped interior
  // spanning sd in [-2.6, +0.75], with an ultra-subtle inner dark hairline at sd in [-3.8, -2.4]
  let ring_mask = smoothstep(-3.0, -1.8, sd);
  let inner_groove = smoothstep(-4.4, -3.2, sd) * (1.0 - ring_mask);
  let p_len = length(p);
  let p_dir = select(vec2f(0.0, 1.0), p / p_len, p_len > 1e-4);
  let bevel_angle = dot(p_dir, vec2f(-0.6, 0.8));
  let rim_gold = mix(vec3f(0.68, 0.56, 0.36), vec3f(0.95, 0.85, 0.62), 0.5 + 0.5 * bevel_angle);

  var composed = mix(interior_rgb, interior_rgb * 0.55, inner_groove * 0.55);
  composed = mix(composed, rim_gold, ring_mask);

  let final_alpha = clamp(outer_alpha * mix(source_color.a, 1.0, ring_mask), 0.0, 1.0);
  return vec4f(linear_to_srgb(composed), final_alpha);
}
