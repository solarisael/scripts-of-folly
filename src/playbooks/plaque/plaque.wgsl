import { hash2 } from "@vgpu/wgsl-std/hash";
import { simplex3d } from "@vgpu/wgsl-std/noise/simplex";

// Words carved into a slab of worn marble. The veins are a baked picture inside
// the stone, the words are the page's own letters pressed in, and old gold leaf
// survives in some of them. The stone is honed and not polished: only the gold
// glints. The light follows the pointer, then settles into low morning sun.
struct Window {
  resolution: vec2f,
  pixel_ratio: f32,
  time: f32,
  frame_inset: vec2f,
  intensity: f32,
  motion: f32,
  scheme: f32,
  seed: f32,
  awake: f32,
  // The captured letters in CSS pixels: the padding on two axes, then the size.
  ink_box: vec4f,
  // The pointer in canvas CSS pixels, then its presence from 0 to 1.
  light: vec4f,
  // The recipe, from forms.js. How far each side is broken away in CSS
  // pixels: top, right, bottom, left.
  broken: vec4f,
  // Which corner is lost, how much of it, and how many chips left the edges.
  corner: vec4f,
  // Where the slab was cut from the bed, then the seed of its breaks.
  bed: vec4f,
  // How deep the lost passages still are, how much gold is left, and which way
  // the broken sides slant.
  age: vec4f,
}

@group(0) @binding(0) var<uniform> win: Window;
@group(0) @binding(1) var ink: texture_2d<f32>;
@group(0) @binding(2) var ink_sampler: sampler;
@group(0) @binding(3) var stone: texture_2d<f32>;
@group(0) @binding(4) var stone_sampler: sampler;

// All heights are in CSS pixels, so the light sees true slopes.
const relief = 2.2;
const carve = 3.4;
const chamfer = 2.4;
// The stylesheet's padding above and below the words.
const air = 44.0;
// A wound deeper than this goes through the slab.
const through = 11.0;
const sunlight = vec3f(1.0, 0.95, 0.87);

struct Slab {
  half_size: vec2f,
  center: vec2f,
}

// Red is the vein, green the warm ore beside it, blue the height of the polish.
fn marble(point: vec2f) -> vec3f {

  return textureSampleLevel(stone, stone_sampler, (point + win.bed.xy) / 1024.0, 0.0).rgb;
}

fn letters(point: vec2f) -> f32 {
  let uv = (point - win.frame_inset + win.ink_box.xy) / win.ink_box.zw;
  let inside = step(vec2f(0.0), uv) * step(uv, vec2f(1.0));

  return textureSampleLevel(ink, ink_sampler, uv, 0.0).a * inside.x * inside.y;
}

// The flat panel in styles.css, with the same captured strokes as the cut.
// Keep the inset transparent until the shadow arrives with the stone.
fn plain_panel(point: vec2f, slab: Slab) -> vec4f {
  let paper = vec3f(201.0, 196.0, 186.0) / 255.0;
  let words = vec3f(29.0, 26.0, 22.0) / 255.0;
  let radius = 3.2;
  let corner = abs(point - slab.center) - slab.half_size + vec2f(radius);
  let distance = length(max(corner, vec2f(0.0))) - radius;
  let coverage = clamp(0.5 - distance * win.pixel_ratio, 0.0, 1.0);

  return vec4f(mix(paper, words, letters(point)), 1.0) * coverage;
}

// The chisel leaves a sloped wall, and the years round it.
fn groove(point: vec2f) -> f32 {
  let reach = 0.8;

  return letters(point) * 0.4
    + (letters(point + vec2f(reach, 0.0))
    + letters(point - vec2f(reach, 0.0))
    + letters(point + vec2f(0.0, reach))
    + letters(point - vec2f(0.0, reach))) * 0.15;
}

// The middle of the words. A broken side pushes them away from it.
fn words_center(slab: Slab) -> vec2f {
  return slab.center + (win.broken.wx - win.broken.yz) * 0.5;
}

// Only one passage is left. The others are worn so flat that a low light finds
// strokes there, and no eye can read them.
fn worn_away(point: vec2f, slab: Slab) -> f32 {
  // The height of the words that are left: the slab without its padding.
  let block = slab.half_size.y * 2.0 - win.broken.x - win.broken.z - air * 2.0;
  let away = abs(point.y - words_center(slab).y);
  // The strokes slide apart, so they never make a word again.
  let slide = vec2f(simplex3d(vec3f(point / vec2f(9.0, 14.0), 3.0)) * 5.0, simplex3d(vec3f(point / vec2f(12.0, 9.0), 6.0)) * 4.0);
  let turned = vec2f(words_center(slab).x * 2.0 - point.x, point.y) + slide;
  let old = letters(turned + vec2f(-23.0, block)) + letters(turned + vec2f(31.0, -block));
  let left = smoothstep(-0.1, 0.6, simplex3d(vec3f(point / vec2f(34.0, 21.0), 7.0)));

  return old * left * smoothstep(block * 0.5, block * 0.5 + 4.0, away) * win.age.x;
}

// Broken marble is flat faces that meet at sharp ridges. This is a sheet of
// triangles with a random height at each corner, so nothing here is round.
fn facets(point: vec2f) -> f32 {
  let skewed = point + (point.x + point.y) * 0.36602540378;
  let corner = floor(skewed);
  let within = skewed - corner;
  let second = select(vec2f(0.0, 1.0), vec2f(1.0, 0.0), within.x > within.y);
  let high = max(within.x, within.y);
  let low = min(within.x, within.y);
  let seed = corner + vec2f(211.0, 97.0);

  return hash2(seed).x * (1.0 - high)
    + hash2(seed + second).x * (high - low)
    + hash2(seed + vec2f(1.0)).x * low - 0.5;
}

// A height from 0 to 1 that runs in straight lines from point to point.
fn straight(place: f32, line: f32) -> f32 {
  let from_point = floor(place);

  return mix(
    hash2(vec2f(from_point, line)).x,
    hash2(vec2f(from_point + 1.0, line)).x,
    place - from_point,
  );
}

// How far past its new edge the stone is gone on one broken side. A slab
// snaps in one slanted line with a few long runs. Many small bites of one size
// would look like torn paper. `across` goes from -1 to 1 along the side.
fn crack(across: f32, along: f32, inward: f32, side: f32) -> f32 {
  let line = side * 7.0 + win.bed.z * 13.0 + 3.0;
  let slant = 0.5 + across * win.age.z * 0.5;
  let run = slant * 0.5
    + straight(along / 97.0, line) * 0.3
    + straight(along / 29.0, line + 1.0) * 0.17
    + straight(along / 7.0, line + 2.0) * 0.03;

  return win.broken[u32(side)] * (0.12 + run * 0.88) - inward;
}

fn box_distance(point: vec2f, slab: Slab) -> f32 {
  let offset = abs(point - slab.center) - slab.half_size;

  return length(max(offset, vec2f(0.0))) + min(max(offset.x, offset.y), 0.0);
}

// How deep the stone is broken at this point, in CSS pixels. A flake leaves
// from the edge: three straight cuts that meet, deepest where it was struck.
fn wound(point: vec2f, slab: Slab) -> f32 {
  let local = point - slab.center;
  let half_size = slab.half_size;

  // From the slab's first edges: top, right, bottom, left.
  let inward = vec4f(half_size.y + local.y, half_size.x - local.x, half_size.y - local.y, half_size.x + local.x);
  let safe = inward - win.broken;

  // The middle of the slab never broke.
  if (min(min(safe.x, safe.y), min(safe.z, safe.w)) > air) { return 0.0; }

  // One sheet shifts the next, so the triangles lose their order.
  let shift = vec2f(facets(point / 23.0), facets(point / 19.0 + vec2f(31.0))) * 13.0;
  let rough = facets((point + shift) / 11.0) * 8.0 + facets((point - shift) / 3.7) * 1.3;
  var depth = -air;

  // One corner broke off long ago.
  if (win.corner.z > 0.0) {
    let corner = dot(local - half_size * win.corner.xy, normalize(win.corner.xy * vec2f(0.72, 1.0)));
    depth = corner + win.corner.z;
  }

  var snap = 0.0;

  for (var side = 0u; side < 4u; side += 1u) {
    if (win.broken[side] <= 0.0) { continue; }

    let level = side % 2u == 0u;
    let along = select(local.y, local.x, level);
    let across = along / select(half_size.y, half_size.x, level);
    let gone = crack(across, along, inward[side], f32(side));
    // The outline stays clean. The rough faces are on the break behind it.
    let face = smoothstep(-25.0, -15.0, gone) * (1.0 - smoothstep(-7.0, 0.0, gone));
    let faces = facets((point + shift) / 27.0) * 9.0 + rough * 0.55;
    // A face never cuts through the slab in front of the edge.
    snap = max(snap, through + min(gone * 0.5 + faces * face, max(gone * 0.5, -1.0)));
  }

  for (var index = 0u; index < u32(win.corner.w); index += 1u) {
    let random = hash2(vec2f(f32(index) + 3.0, 17.0 + win.bed.z));
    let more = hash2(vec2f(f32(index) + 41.0, 5.0 + win.bed.z));
    let level = index % 4u != 3u;
    let far_side = select(-1.0, 1.0, index % 2u == 0u);
    let run = select(half_size.y, half_size.x, level);
    let along = select(local.y, local.x, level) - (random.x * 1.7 - 0.85) * run;
    let in_from = select(half_size.x, half_size.y, level) - select(local.x, local.y, level) * far_side;
    let width = 13.0 + random.y * 23.0;
    let lean = 0.3 + more.x * 0.7;
    let cut = min(min((width + along) * lean, (width - along) * (1.3 - lean)), (6.0 + more.y * 9.0) - in_from * (0.7 + more.x * 0.5));
    depth = max(depth, cut);
  }

  return max(depth + rough * smoothstep(-5.0, 1.0, depth), snap);
}

// Where the wound goes through, the outline is broken too.
fn slab_distance(point: vec2f, slab: Slab, depth: f32) -> f32 {
  return max(box_distance(point, slab), depth - through);
}

fn surface_height(point: vec2f, slab: Slab) -> f32 {
  let broken = wound(point, slab);
  // The mason's bevel ends where the stone broke.
  let edge = mix(min(-box_distance(point, slab), chamfer), chamfer, smoothstep(0.0, 1.5, broken)) * 0.9;
  // Hands wore the face into slow hollows.
  let wear = simplex3d(vec3f(point / vec2f(190.0, 120.0), 5.0)) * 1.5;

  return marble(point).b * relief + wear + edge - groove(point) * carve
    - worn_away(point, slab) * 0.4 - broken * 0.5;
}

// How much of a light the surface throws back, and how tight it stays.
fn gleam(normal: vec3f, toward: vec3f, tightness: f32) -> f32 {
  let between = normalize(toward + vec3f(0.0, 0.0, 1.0));

  return pow(max(dot(normal, between), 0.0), tightness);
}

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let size = win.resolution / win.pixel_ratio;
  // Interpolated UVs can straddle a grain cell at the same pixel on the
  // two backends. Evaluate the stone at the physical texel center.
  let point = (floor(uv * win.resolution) + 0.5) / win.pixel_ratio;
  var slab: Slab;
  slab.center = size * 0.5;
  slab.half_size = size * 0.5 - win.frame_inset;

  let bloom = smoothstep(0.0, 1.0, win.awake);
  var plain = vec4f(0.0);
  if (bloom < 1.0) {
    plain = plain_panel(point, slab);
    if (bloom <= 0.0) { return plain; }
  }

  let broken = wound(point, slab);
  let distance = slab_distance(point, slab, broken);
  let inside = 1.0 - smoothstep(-0.6, 0.6, distance);

  // The slab is a thing in the room: it stands on the page and shades it.
  let under = point - vec2f(3.0, 9.0);
  let below = slab_distance(under, slab, wound(under, slab));
  let margin = min(min(point.x, size.x - point.x), min(point.y, size.y - point.y));
  let shade = (1.0 - smoothstep(-9.0, 8.0, below))
    * mix(0.34, 0.62, win.scheme)
    * smoothstep(0.0, 12.0, margin);

  if (inside <= 0.0) {
    return mix(plain, vec4f(0.0, 0.0, 0.0, shade), bloom);
  }

  let step_px = 0.8;
  let here = surface_height(point, slab);
  let slope = vec2f(
    surface_height(point + vec2f(step_px, 0.0), slab) - here,
    surface_height(point + vec2f(0.0, step_px), slab) - here
  ) / step_px;
  let normal = normalize(vec3f(-slope, 1.0));

  // The last frame can land a display period past the end of the bloom.
  // Settle the sun at the same angle regardless of the display clock.
  let drift = (bloom - 1.0) * win.motion * 0.035 + win.seed * 6.0;
  let morning = normalize(vec3f(-0.62 + sin(drift) * 0.22, -0.7, 0.62));
  let to_pointer = vec3f(win.light.xy - point, 64.0);
  let reach = length(to_pointer);
  let near = to_pointer / reach;
  let falloff = win.light.z / (1.0 + pow(reach / 150.0, 2.0));

  // The veins are inside the stone. The deep ones slide a little against the
  // surface when the light moves, and they are softer.
  let slide = vec2f(sin(drift) * 2.0, 0.0)
    + win.light.z * (win.light.xy / size - vec2f(0.5)) * vec2f(9.0, 6.0);
  let top = marble(point);
  let deep = (marble(point + slide + vec2f(2.5, 1.0)) + marble(point + slide - vec2f(2.5, 1.0))) * 0.5;
  // The mason wrote on the clearest part of the bed, so the vein is faint there.
  let from_words = max(abs(point - words_center(slab)) - (slab.half_size - (win.broken.wx + win.broken.yz) * 0.5 - vec2f(30.0, 40.0)), vec2f(0.0));
  let written = 1.0 - smoothstep(0.0, 26.0, length(from_words));
  let vein = clamp(max(top.r, deep.r * 0.72), 0.0, 1.0) * (1.0 - written * 0.5);
  let ore = clamp(max(top.g * 0.8, deep.g), 0.0, 1.0);

  let cut = groove(point);
  let lost = worn_away(point, slab);
  var rock = mix(vec3f(0.8, 0.785, 0.75), vec3f(0.13, 0.138, 0.152), smoothstep(0.02, 0.8, vein));
  rock = mix(rock, rock * vec3f(1.02, 0.8, 0.5), ore * 0.62) * (1.0 - lost * 0.16);

  // Light enters marble and comes back soft, so no slope goes quite dark.
  let sun = max(dot(normal, morning) * 0.72 + 0.28, 0.0);
  let hand = max(dot(normal, near) * 0.7 + 0.3, 0.0) * falloff;
  let slant = dot(point - slab.center, vec2f(-0.62, -0.78)) / length(slab.half_size);
  let fall = mix(0.62, 1.0, smoothstep(-0.8, 0.7, slant));
  let ambient = mix(0.4, 0.16, win.scheme);
  let day = mix(0.95, 0.74, win.scheme);

  // The cut is dark with age, which keeps the words readable in flat light.
  let depth = smoothstep(0.12, 0.55, cut);
  // Fresh marble is sugar: pale, dry and full of grain. Age left dust in it.
  let raw = smoothstep(0.2, 1.4, broken);
  let sugar = hash2(floor(point * 1.6) + vec2f(400.0)).x - 0.5;
  rock = mix(rock, mix(rock, vec3f(0.7, 0.68, 0.64), 0.5) * (0.9 + sugar * 0.13), raw);
  let leaf = smoothstep(0.05, 0.5, simplex3d(vec3f(point / vec2f(21.0, 13.0), 2.0))
    + simplex3d(vec3f(point / 4.0, 4.0)) * 0.35);
  let soil = mix(vec3f(0.02, 0.017, 0.014), vec3f(0.085, 0.052, 0.016), leaf);
  rock = mix(rock, soil, depth * 0.97);

  var lit = rock * (ambient + sun * day * fall * sunlight);
  lit += rock * hand * 0.7 * win.intensity * sunlight;

  // Honed stone gives a soft bloom and never a hard spot. A break gives none.
  let face = (1.0 - depth) * (1.0 - raw);
  lit += sunlight * gleam(normal, morning, 9.0) * 0.03 * face;
  lit += sunlight * gleam(normal, near, 12.0) * 0.035 * face * falloff * win.intensity;

  // Gold answers the light and nothing else.
  let gold = vec3f(1.0, 0.66, 0.22) * leaf * depth * win.age.y;
  lit += gold * (gleam(normal, morning, 10.0) * 0.16 + gleam(normal, near, 8.0) * falloff * 0.5 * win.intensity);

  let shown = pow(clamp(lit, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2));
  let alpha = inside + shade * (1.0 - inside);

  return mix(plain, vec4f(shown * inside, alpha), bloom);
}
