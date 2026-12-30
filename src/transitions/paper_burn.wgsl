import { pcg3d } from "../core/noise.wgsl";

struct Burn {
  viewport: vec2f,
  origin: vec2f,
  progress: f32,
  mode: u32,
  seed: u32,
  dark: u32,
  pixel: vec2f, // CSS pixels per sample
  ragged: f32,
  rim: f32,
  paper: vec4f,
  ink: vec4f,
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

@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let reveal = burn.mode == 1u;
  let p = burn.progress;
  let paper = vec4f(burn.paper.rgb, 1.0);
  if (p <= 0.0) { return select(vec4f(0), paper, reveal); }
  if (p >= 1.0) { return select(paper, vec4f(0), reveal); }

  let point = position.xy * burn.pixel;
  let stain = stain_at(point * 0.045 + vec2f(9, 3));
  let reach = max(length(max(burn.origin, burn.viewport - burn.origin)), 1e-4);
  let distance = length(point - burn.origin) + (stain - 0.5) * burn.ragged;
  let rim = max(burn.rim, 1e-4);
  let margin = 0.5 * burn.ragged + rim;
  let radius = mix(-margin, reach + margin, p);
  let edge = radius - distance;
  let aa = max(max(burn.pixel.x, burn.pixel.y), 1e-4);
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
  let gilt = select(vec3f(162, 94, 42), vec3f(200, 169, 107), burn.dark != 0u) / 255.0;
  let charred = mix(vec3f(0.24, 0.12, 0.06), burn.ink.rgb, 0.12);
  let scorch = mix(charred, gilt, smoothstep(0.55, 1.0, heat));
  let color = mix(burn.paper.rgb, scorch, heat);
  // The canvas takes premultiplied samples.
  return vec4f(color * alpha, alpha);
}
