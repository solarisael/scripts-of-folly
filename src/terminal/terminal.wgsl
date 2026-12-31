import { linearToSrgb3 } from "@vgpu/wgsl-std/color";
import { fbmSimplex3d } from "@vgpu/wgsl-std/noise/simplex";

struct TerminalWindow {
  resolution: vec2f,
  time: f32,
  intensity: f32,
  motion: f32,
  scheme: f32,
  seed: f32,
  rune_count: f32,
  frame_inset: vec2f,
  halo_radius: f32,
  frame_radius: f32,
}

struct AtlasEntry {
  uv: vec4f,
  bounds: vec4f,
  metrics: vec4f,
}

@group(0) @binding(0) var<uniform> window: TerminalWindow;
@group(0) @binding(1) var<storage, read> entries: array<AtlasEntry>;
@group(0) @binding(2) var glyph_texture: texture_2d<f32>;
@group(0) @binding(3) var glyph_sampler: sampler;

fn rounded_box_distance(point: vec2f, half_size: vec2f, radius: f32) -> f32 {
  let corner = clamp(radius, 0.0, min(half_size.x, half_size.y));
  let offset = abs(point) - half_size + vec2f(corner);
  return length(max(offset, vec2f(0.0)))
    + min(max(offset.x, offset.y), 0.0)
    - corner;
}

// Keep ambient runes strictly in the outer bottom/right perimeter margins so they never collide with foreground text.
fn terminal_runes(pixels: vec2f, size: vec2f) -> f32 {
  let placements = array<vec4f, 8>(
    vec4f(0.84, 0.16, 0.0, 0.05),
    vec4f(0.92, 0.16, 7.0, 0.24),
    vec4f(0.84, 0.84, 15.0, 0.43),
    vec4f(0.92, 0.84, 24.0, 0.62),
    vec4f(0.68, 0.86, 33.0, 0.79),
    vec4f(0.54, 0.86, 41.0, 0.91),
    vec4f(0.36, 0.86, 18.0, 0.35),
    vec4f(0.16, 0.86, 9.0, 0.55)
  );
  let rune_count = max(u32(window.rune_count), 1u);
  let scale = clamp(size.x / 760.0, 0.65, 0.9);
  var coverage = 0.0;

  for (var index = 0u; index < 8u; index += 1u) {
    let placement = placements[index];
    let clock = window.time * 0.14 + placement.w;
    let cycle = u32(max(0.0, floor(clock)));
    let glyph_index = (u32(placement.z) + cycle) % rune_count;
    let entry = entries[glyph_index];
    let extent = max(entry.bounds.zw * scale, vec2f(1.0));
    let center = placement.xy * size;
    let local = (pixels - (center - extent * 0.5)) / extent;
    let inside = step(vec2f(0.0), local) * step(local, vec2f(1.0));
    let inside_mask = inside.x * inside.y;
    let atlas_uv = mix(entry.uv.xy, entry.uv.zw, clamp(local, vec2f(0.0), vec2f(1.0)));
    let masks = textureSampleLevel(glyph_texture, glyph_sampler, atlas_uv, 0.0);
    let lifetime = fract(clock);
    let pulse = smoothstep(0.0, 0.18, lifetime) * (1.0 - smoothstep(0.74, 1.0, lifetime));
    let glyph = max(masks.r, masks.g * 0.35);
    coverage = max(coverage, glyph * inside_mask * pulse);
  }

  return clamp(coverage, 0.0, 1.0);
}

@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let pixels = uv * window.resolution;
  let frame_min = window.frame_inset;
  let frame_max = window.resolution - frame_min;
  let frame_size = max(frame_max - frame_min, vec2f(1.0));
  let frame_center = (frame_min + frame_max) * 0.5;
  let frame_half_size = frame_size * 0.5;
  let box_distance = rounded_box_distance(
    pixels - frame_center,
    frame_half_size,
    window.frame_radius
  );
  let inside = 1.0 - smoothstep(-0.6, 0.6, box_distance);
  let inside_edge = max(-box_distance, 0.0);
  let outside_edge = max(box_distance, 0.0);

  let content_pixels = pixels - frame_min;
  let content_uv = content_pixels / frame_size;
  let drift = window.time * window.motion;

  // Calm interior reading zone: attenuate grid & telemetry in the central copy region
  let edge_dist_norm = min(min(content_uv.x, 1.0 - content_uv.x), min(content_uv.y, 1.0 - content_uv.y));
  let margin_zone = 1.0 - smoothstep(0.05, 0.24, edge_dist_norm);
  let interior_calm = mix(0.28, 1.0, margin_zone);

  // Crisp 1px hairline oscilloscope grid (no muddy thick bars)
  let gx = abs(fract(content_pixels.x / 40.0 + 0.5) - 0.5) * 40.0;
  let gy = abs(fract(content_pixels.y / 28.0 + 0.5) - 0.5) * 28.0;
  let hairline_grid = max(1.0 - smoothstep(0.0, 1.15, gx), 1.0 - smoothstep(0.0, 1.15, gy));

  // Subtle 3% micro-scanlines + gentle phosphor scan sweep
  let scan = pow(abs(sin(content_pixels.y * 1.5707963)), 8.0);
  let sweep_pos = fract(drift * 0.08 + window.seed);
  let sweep_d = min(abs(content_uv.y - sweep_pos), 1.0 - abs(content_uv.y - sweep_pos));
  let sweep = (1.0 - smoothstep(0.0, 0.022, sweep_d)) * 0.45;

  // Fine machined double-bevel border + corner L-brackets
  let outer_bevel = (1.0 - smoothstep(0.0, 1.4, inside_edge)) * inside;
  let inner_groove = (1.0 - smoothstep(0.0, 1.1, abs(inside_edge - 4.5))) * inside * 0.45;
  let corner_px = min(content_pixels.x, frame_size.x - content_pixels.x)
    + min(content_pixels.y, frame_size.y - content_pixels.y);
  let brackets = (1.0 - smoothstep(14.0, 18.0, corner_px))
    * (1.0 - smoothstep(1.2, 3.0, inside_edge)) * inside;

  // Subtle diagonal glass specular reflection
  let sheen_d = (content_uv.x * 0.7 + content_uv.y * 0.45 - 0.35) / 0.24;
  let sheen = exp(-(sheen_d * sheen_d)) * 0.045;
  let grain = fbmSimplex3d(vec3f(content_uv * 4.2, drift * 0.03), 2, 2.0, 0.5) * 0.008;

  // Theme-adapted materials (matching styles.css / runtime.js / plaque.wgsl contract):
  // scheme == 0 (light): luminous warm drafting vellum plate with crisp slate-bronze signals (>11:1 contrast!)
  // scheme == 1 (dark): obsidian instrument glass with warm amber-gold hairline signals
  let is_light = 1.0 - clamp(window.scheme, 0.0, 1.0);
  let intensity = max(window.intensity, 0.0);
  let dark_base = vec3f(0.008, 0.011, 0.015) + vec3f(0.008, 0.012, 0.018) * (1.0 - content_uv.y);
  let light_base = vec3f(0.84, 0.80, 0.71) + vec3f(0.05, 0.045, 0.035) * (1.0 - content_uv.y);
  let dark_sig = vec3f(0.86, 0.62, 0.24);
  let light_sig = vec3f(0.24, 0.19, 0.13);
  let dark_hi = vec3f(0.98, 0.84, 0.48);
  let light_hi = vec3f(0.56, 0.38, 0.14);

  let base_surface = mix(dark_base, light_base, is_light);
  let sig = mix(dark_sig, light_sig, is_light);
  let hi = mix(dark_hi, light_hi, is_light);
  let runes = terminal_runes(content_pixels, frame_size);

  let detail = clamp(
    hairline_grid * mix(0.12, 0.09, is_light) * interior_calm
      + scan * mix(0.032, 0.006, is_light)
      + sweep * mix(0.11, 0.015, is_light) * interior_calm
      + runes * mix(0.32, 0.10, is_light),
    0.0,
    0.38
  ) * intensity;

  var inside_col = mix(base_surface, sig, detail) + vec3f(sheen + grain) * mix(1.0, 0.4, is_light);
  inside_col = mix(inside_col, sig, (outer_bevel * 0.75 + inner_groove * 0.45));
  inside_col = mix(inside_col, hi, brackets * 0.92);

  // Tight clean optical contact shadow / subtle ambient rim (ZERO muddy outer soot bleed!)
  let shadow_d = rounded_box_distance(pixels - (frame_center + vec2f(0.0, 3.0)), frame_half_size, window.frame_radius);
  let contact_shadow = exp(-max(shadow_d, 0.0) / 8.0) * (1.0 - inside) * mix(0.28, 0.16, is_light);
  let rim_glow = exp(-outside_edge / 6.0) * (1.0 - inside) * mix(0.18, 0.0, is_light) * intensity;

  let inside_alpha = inside * 0.985;
  let outside_alpha = clamp(contact_shadow + rim_glow, 0.0, 0.65);
  let alpha = inside_alpha + outside_alpha * (1.0 - inside_alpha);

  let inside_disp = linearToSrgb3(clamp(inside_col, vec3f(0.0), vec3f(1.0)));
  let outside_disp = mix(vec3f(0.02, 0.025, 0.03), linearToSrgb3(dark_sig), clamp(rim_glow / max(contact_shadow + rim_glow, 0.001), 0.0, 1.0));
  let premul = inside_disp * inside_alpha + outside_disp * outside_alpha * (1.0 - inside_alpha);
  return vec4f(premul, alpha);
}
