// The furthest plane: it shows the field.
@group(0) @binding(0) var far: texture_2d<f32>;
@group(0) @binding(1) var far_sampler: sampler;

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  return vec4f(textureSampleLevel(far, far_sampler, uv, 0.0).rgb, 1.0);
}
