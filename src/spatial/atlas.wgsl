// Coordinates and widths are in CSS pixels. Only the antialias band tracks
// the resolution of the current render target.
struct Plane {
  view_proj: mat4x4f,
  origin: vec3f,
  dpr: f32,
  viewport: vec2f,
  pixel: f32,
  node_count: u32, // zero on the edge plane
  slice: vec3f,
  opacity: f32,
  ids: vec2u, // hover, selection
  slots: vec2u, // one-based indices in the packed node plane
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

fn clip_point(p: vec3f) -> vec4f {
  return plane.view_proj * vec4f(p - plane.origin, 1.0);
}

fn screen(p: vec4f) -> vec2f {
  return (vec2f(1.0) + p.xy / p.w * vec2f(1.0, -1.0)) * 0.5 * plane.viewport;
}

fn fade(z: f32) -> f32 {
  let outside = max(plane.slice.x - z, z - plane.slice.y);
  if (outside <= 0.0) { return 1.0; }
  if (outside >= plane.slice.z) { return 0.0; }
  let t = 1.0 - outside / plane.slice.z;
  return t * t * (3.0 - 2.0 * t);
}

struct Segment {
  a: vec4f,
  b: vec4f,
}

// Keep the inside endpoint exact. On long chords the intersection fraction
// can round to 1 in f32, so measure it from the end nearer the cutting plane.
fn cut(line: Segment, normal: vec4f) -> Segment {
  let da = dot(line.a, normal);
  let db = dot(line.b, normal);
  if (da >= 0.0 && db >= 0.0) { return line; }
  if (da < 0.0 && db < 0.0) { return Segment(); }

  var point: vec4f;
  if (abs(da) <= abs(db)) {
    point = line.a + (line.b - line.a) * (da / (da - db));
  } else {
    point = line.b + (line.a - line.b) * (db / (db - da));
  }
  if (da < 0.0) { return Segment(point, line.b); }
  return Segment(line.a, point);
}

// Clip in homogeneous space. The empty segment stays at w = 0 through
// every remaining half-space and is rejected before perspective division.
fn segment(a: vec4f, b: vec4f, width: f32) -> Segment {
  let margin = 1.0 + width / plane.viewport;
  var line = cut(Segment(a, b), vec4f(0, 0, 1, 0));
  line = cut(line, vec4f(0, 0, -1, 1));
  line = cut(line, vec4f(1, 0, 0, margin.x));
  line = cut(line, vec4f(-1, 0, 0, margin.x));
  line = cut(line, vec4f(0, 1, 0, margin.y));
  return cut(line, vec4f(0, -1, 0, margin.y));
}

// Keep ordinary stars in stable ID order. Move the two focused records
// to the end of the same draw without rewriting a texel or blending twice.
fn node_index(i: u32) -> u32 {
  let h = plane.slots.x;
  let s = plane.slots.y;
  let last = plane.node_count - 1u;
  if (s != 0u && i == last) { return s - 1u; }
  if (h != 0u && h != s && i == last - u32(s != 0u)) { return h - 1u; }
  var slot = i + 1u;
  if (min(h, s) != 0u && h != s && slot >= min(h, s)) { slot++; }
  if (max(h, s) != 0u && slot >= max(h, s)) { slot++; }
  return slot - 1u;
}

@vertex fn vs_main(
  @builtin(vertex_index) vertex: u32,
  @builtin(instance_index) instance: u32,
) -> Vertex {
  let corner = QUAD[vertex];
  var out: Vertex;
  var point: vec2f;
  // Six identical, clipped vertices produce no fragments.
  out.position = vec4f(0.0, 0.0, 2.0, 1.0);
  if (plane.node_count == 0u) {
    let src = texel(instance * 2u);
    let dst = texel(instance * 2u + 1u);
    let alpha = min(fade(src.z), fade(dst.z));
    if (alpha == 0.0) { return out; }
    let line = segment(clip_point(src.xyz), clip_point(dst.xyz), src.w);
    if (min(line.a.w, line.b.w) <= 0.0) { return out; }
    let start = screen(line.a);
    let finish = screen(line.b);
    let delta = finish - start;
    let span = length(delta);
    // A projected segment can collapse to a point. Keep its round cap.
    var axis = vec2f(1.0, 0.0);
    if (span > 0.0) { axis = delta / span; }
    let normal = vec2f(-axis.y, axis.x);
    let radius = 0.5 * src.w;
    let extent = vec2f(0.5 * span, 0.0) + radius + plane.pixel;
    out.local = corner * extent;
    point = 0.5 * (start + finish) + axis * out.local.x + normal * out.local.y;
    out.shape = vec4f(radius, 0.5 * span, 0.0, 0.0);
    out.color = vec4f(0.47, 0.66, 0.85, 0.34 * alpha);
  } else {
    let base = node_index(instance) * 3u;
    let node = texel(base);
    let alpha = fade(node.z);
    let p = clip_point(node.xyz);
    if (alpha == 0.0 || p.w <= 0.0 || p.z < 0.0 || p.z > p.w) { return out; }
    let center = screen(p);
    let radius = node.w * plane.viewport.y / p.w;
    if (any(center + radius < vec2f(0.0)) || any(center - radius > plane.viewport)) { return out; }
    let traits = texel(base + 2u);
    let id = u32(traits.z) | (u32(traits.w) << 16u);
    let focus = max(f32(id == plane.ids.x), 2.0 * f32(id == plane.ids.y));
    let reach = clamp(radius + traits.y, 1.5, 8.0) + 4.0 * min(focus, 1.0);
    out.local = corner * (radius + reach + plane.pixel);
    point = center + out.local;
    out.shape = vec4f(radius, 0.0, reach, focus);
    out.color = texel(base + 1u);
    out.color.a *= alpha;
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
  var rgb = in.color.rgb;
  if (plane.node_count != 0u) {
    let focus = in.shape.w;
    let halo = 1.0 - smoothstep(0.0, in.shape.z, distance);
    let glow = (0.26 + 0.18 * min(1.0, focus)) * halo * halo;
    coverage += (1.0 - coverage) * glow;
    if (focus > 0.0) {
      let accent = select(vec3f(0.58, 0.95, 1.0), vec3f(1.0, 0.79, 0.38), focus > 1.0);
      let ring = clamp(0.5 + (0.75 - abs(distance - 2.5)) / pixel, 0.0, 1.0);
      coverage += (1.0 - coverage) * ring;
      rgb = mix(rgb, accent, 0.22 + 0.78 * ring);
    }
  }
  // Premultiply once, including slice coverage, halos and selection rings.
  // Use the same 8-bit coverage for the RGB product and the blend factor.
  let alpha = round(coverage * in.color.a * plane.opacity * 255.0) / 255.0;
  return vec4f(rgb * alpha, alpha);
}
