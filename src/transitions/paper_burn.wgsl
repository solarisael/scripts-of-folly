import { pcg3d } from "../core/noise.wgsl";

struct Burn {
  viewport: vec2f,
  origin: vec2f,
  progress: f32,
  mode: u32, // 2 is a direct burn
  seed: u32,
  dark: u32,
  pixel: vec2f, // CSS pixels per sample
  ragged: f32,
  rim: f32,
  paper: vec4f,
  ink: vec4f,
  lobes: vec4f, // cos and sin of two phases
};
@group(0) @binding(0) var<uniform> burn: Burn;

fn grain(cell: vec2u) -> f32 {
  return f32(pcg3d(vec3u(cell, burn.seed)).x >> 8u) * (1.0 / 16777216.0);
}

fn stain_at(point: vec2f) -> f32 {
  let cell = vec2u(floor(point));
  let t = fract(point);
  let s = t * t * (3.0 - 2.0 * t);
  return mix(mix(grain(cell), grain(cell + vec2u(1, 0)), s.x),
             mix(grain(cell + vec2u(0, 1)), grain(cell + vec2u(1)), s.x), s.y);
}

// Soot at 0, gold, then a hot line at 1. Never dark on dark paper.
fn ember(heat: f32) -> vec3f {
  let night = burn.dark != 0u;
  let soot = select(mix(vec3f(0.2, 0.1, 0.05), burn.ink.rgb, 0.12), vec3f(0.42, 0.11, 0.03), night);
  let gold = select(vec3f(0.72, 0.42, 0.15), vec3f(0.93, 0.71, 0.3), night);
  let hot = select(vec3f(0.96, 0.74, 0.38), vec3f(1.0, 0.94, 0.74), night);
  let warm = mix(soot, gold, smoothstep(0.35, 0.78, heat));
  return mix(warm, hot, smoothstep(0.8, 1.0, heat));
}

// A complex product adds angles.
fn turn(a: vec2f, b: vec2f) -> vec2f {
  return vec2f(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x);
}

// Keep equal to through_front in burn_soft.js.
fn through_edge(point: vec2f, reach: f32, rim: f32) -> f32 {
  let offset = point - burn.origin;
  let far = length(offset);
  let z1 = offset / max(far, 1e-4);
  let z2 = turn(z1, z1);
  let z3 = turn(z2, z1);
  let z5 = turn(z3, z2);
  let wobble = 0.6 * dot(z3.yx, burn.lobes.xy) + 0.4 * dot(z5.yx, burn.lobes.zw);
  let margin = 0.5 * burn.ragged + 3.0 * rim;
  let radius = mix(-margin, reach + margin, burn.progress);
  let wobble_amp = 0.5 * burn.ragged * clamp(radius / (1.5 * burn.ragged), 0.0, 1.0);
  return radius + wobble_amp * wobble - far;
}

// A band on the front. Its opaque core hides the cut of the old page.
fn through(point: vec2f, reach: f32, rim: f32, aa: f32) -> vec4f {
  let edge = through_edge(point, reach, rim);
  let stain = stain_at(point * 0.045 + vec2f(9, 3));
  let fine = stain_at(point * 0.21 + vec2f(5, 17));
  let core = max(2.0 * aa, 0.55 * rim);
  let scorch = 1.0 - smoothstep(core, core + rim * (1.0 + 1.4 * stain), -edge);
  let flake = 1.0 - smoothstep(core, core + rim * (0.4 + fine), edge);
  let alpha = select(scorch, flake, edge > 0.0);
  let depth = edge / rim + 0.7 * (stain - 0.5) + 0.3 * (fine - 0.5);
  let heat = select(1.0 - smoothstep(0.0, 1.6, -depth), 1.0 - 0.5 * smoothstep(0.0, 1.2, depth), depth > 0.0);
  return vec4f(ember(heat) * alpha, alpha);
}

@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let through_page = burn.mode == 2u;
  let reveal = burn.mode == 1u;
  let p = burn.progress;
  let paper = vec4f(burn.paper.rgb, 1.0);
  let empty = p <= 0.0 || p >= 1.0;
  if (through_page && empty) { return vec4f(0); }
  if (p <= 0.0) { return select(vec4f(0), paper, reveal); }
  if (p >= 1.0) { return select(paper, vec4f(0), reveal); }

  let point = position.xy * burn.pixel;
  let reach = max(length(max(burn.origin, burn.viewport - burn.origin)), 1e-4);
  let rim = max(burn.rim, 1e-4);
  let aa = max(max(burn.pixel.x, burn.pixel.y), 1e-4);
  if (through_page) { return through(point, reach, rim, aa); }

  let stain = stain_at(point * 0.045 + vec2f(9, 3));
  let distance = length(point - burn.origin) + (stain - 0.5) * burn.ragged;
  let margin = 0.5 * burn.ragged + rim;
  let radius = mix(-margin, reach + margin, p);
  let edge = radius - distance;
  var alpha = smoothstep(-aa, aa, edge);
  var heat = 1.0 - smoothstep(0.0, rim, edge);
  if (reveal) {
    // The last corner gets a quarter beat to break up. Low stains go first.
    let delay = sqrt(clamp(distance / reach, 0.0, 1.0)) * 0.75;
    let front = clamp((p - delay) * 4.0, 0.0, 1.0);
    let retract = 1.0 - smoothstep(0.0, 0.58, front);
    let erosion = 0.65 * stain + 0.35 * stain_at(point * 0.39);
    let dissolve = smoothstep(0.22, 1.0, front) - erosion * 0.72;
    let retained = 1.0 - smoothstep(0.08, 0.28, dissolve);
    alpha = retained;
    heat = (1.0 - retract) * smoothstep(-0.21, 0.12, dissolve);
  }
  let color = mix(burn.paper.rgb, ember(heat), smoothstep(0.0, 0.4, heat));
  // The canvas takes premultiplied samples.
  return vec4f(color * alpha, alpha);
}
