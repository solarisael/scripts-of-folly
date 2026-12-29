// Coordinates and widths are in CSS pixels. Only the antialias band tracks
// the resolution of the current render target.
struct Plane {
  viewport: vec2f,
  pixel: f32,
  edges: f32,
  tint: vec4f, // edge RGB, layer opacity
};
@group(0) @binding(0) var<uniform> plane: Plane;
@group(0) @binding(1) var data_tex: texture_2d<f32>;

fn texel(index: u32) -> vec4f {
  return textureLoad(data_tex, vec2i(vec2u(index & 1023u, index >> 10u)), 0);
}

const QUAD = array<vec2f, 6>(
  vec2f(-1, -1), vec2f(1, -1), vec2f(-1, 1),
  vec2f(-1, 1), vec2f(1, -1), vec2f(1, 1),
);

struct Vertex {
  @builtin(position) position: vec4f,
  @location(0) local: vec2f,
  @location(1) @interpolate(flat) shape: vec4f, // radius, half length, glow reach, focus
  @location(2) @interpolate(flat) color: vec4f,
};

@vertex fn vs_main(
  @builtin(vertex_index) vertex: u32,
  @builtin(instance_index) instance: u32,
) -> Vertex {
  let corner = QUAD[vertex];
  var out: Vertex;
  var point: vec2f;
  if (plane.edges > 0.0) {
    let ends = texel(instance * 2u);
    let stroke = texel(instance * 2u + 1u);
    let delta = ends.zw - ends.xy;
    let span = length(delta);
    // A projected segment can collapse to a point. Keep its round cap.
    var axis = vec2f(1.0, 0.0);
    if (span > 0.0) { axis = delta / span; }
    let normal = vec2f(-axis.y, axis.x);
    let radius = 0.5 * stroke.x;
    let extent = vec2f(0.5 * span, 0.0) + radius + plane.pixel;
    out.local = corner * extent;
    point = 0.5 * (ends.xy + ends.zw) + axis * out.local.x + normal * out.local.y;
    out.shape = vec4f(radius, 0.5 * span, 0.0, 0.0);
    out.color = vec4f(1.0, 1.0, 1.0, 0.34 * stroke.y);
  } else {
    let center = texel(instance * 3u);
    out.color = texel(instance * 3u + 1u);
    let traits = texel(instance * 3u + 2u);
    let focus = max(traits.z, 2.0 * traits.w);
    let reach = clamp(center.z + traits.y, 1.5, 8.0) + 4.0 * min(focus, 1.0);
    out.local = corner * (center.z + reach + plane.pixel);
    point = center.xy + out.local;
    out.shape = vec4f(center.z, 0.0, reach, focus);
  }
  let clip = point / plane.viewport * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  out.position = vec4f(clip, 0.0, 1.0);
  return out;
}

@fragment fn fs_main(in: Vertex) -> @location(0) vec4f {
  // A node is the zero-length case of the same capsule SDF as an edge.
  let radius = in.shape.x;
  let end = max(abs(in.local.x) - in.shape.y, 0.0);
  let distance = length(vec2f(end, in.local.y)) - radius;
  let pixel = plane.pixel;
  let core = clamp(min(2.0 * radius, 0.5 * pixel - distance) / pixel, 0.0, 1.0);
  var coverage = core;
  var rgb = plane.tint.rgb;
  if (plane.edges == 0.0) {
    let focus = in.shape.w;
    let halo = 1.0 - smoothstep(0.0, in.shape.z, distance);
    let glow = (0.26 + 0.18 * min(1.0, focus)) * halo * halo;
    coverage += (1.0 - coverage) * glow;
    rgb = in.color.rgb;
    if (focus > 0.0) {
      let accent = select(vec3f(0.58, 0.95, 1.0), vec3f(1.0, 0.79, 0.38), focus > 1.0);
      let ring = clamp(0.5 + (0.75 - abs(distance - 2.5)) / pixel, 0.0, 1.0);
      coverage += (1.0 - coverage) * ring;
      rgb = mix(rgb, accent, 0.22 + 0.78 * ring);
    }
  }
  // Packed alpha already contains the slice feather. Premultiply once for
  // the compositor's over blend, including halos and selection rings.
  let alpha = coverage * in.color.a * plane.tint.a;
  return vec4f(rgb * alpha, alpha);
}
