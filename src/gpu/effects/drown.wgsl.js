import { WIDE_CAPTURE_PADDING } from "../blur_levels.js";

const DROWN_INK_WGSL = String.raw`
const drown_slot = 20u;
const drown_tau = 6.28318531;

struct DrownState {
  intensity: f32,
  motion: f32,
  speed: f32,
  live: f32,
  sink: f32,
}

fn drown_state(time: f32) -> DrownState {
  let controls = max(settings[drown_slot].xyz, vec3f(0.0, 0.0, 0.001));
  let motion = controls.y;
  let speed = controls.z;
  // Still water at motion 0.2; the river is fully awake by 1.
  let live = clamp((motion - 0.2) / 0.8, 0.0, 1.5);
  // The sink runs from 0 at the surface to 1 at the bottom every 7 s of tempo.
  var sink = 0.0;

  if (motion > 0.4) {
    let gate = smoothstep(0.4, 0.55, motion);
    sink = gate * (0.5 - 0.5 * cos(time * speed * drown_tau / 7.0));
  }

  return DrownState(controls.x, motion, speed, live, sink);
}

// Canvas position from the phrase center; y runs down.
fn drown_css(uv: vec2f) -> vec2f {
  return (uv - vec2f(0.5)) * surface.xy;
}

fn drown_em(uv: vec2f) -> vec2f {
  return drown_css(uv) / max(surface.z, 1.0);
}

fn drown_refract(uv: vec2f, bend: vec2f, state: DrownState) -> vec2f {
  // Past 0.07 em the strokes of body text start to tear.
  let held = bend * min(1.0, 0.07 / max(length(bend), 0.0001));
  let sink = state.sink * 0.05 * min(state.motion, 1.5);

  // Reading from above the pixel draws the glyph lower.
  return uv - css_to_uv((held + vec2f(0.0, sink)) * surface.z);
}

fn drown_dark_page() -> f32 {
  return smoothstep(0.45, 0.75, dot(base.rgb, vec3f(0.21, 0.72, 0.07)));
}

fn drown_near(uv: vec2f) -> f32 {
  return smoothstep(0.02, 0.25, soft_mask(uv, css_to_uv(vec2f(0.4 * surface.z))));
}

fn drown_ink(uv: vec2f, ink: Ink, state: DrownState, near: f32, fleck: f32, crest: f32) -> Ink {
  var out = ink;
  let intensity = state.intensity;
  let motion = state.motion;
  let depth = min(intensity, 1.5);
  let dark_page = drown_dark_page();
  let sink = state.sink;

  // Uncolored water follows the page ink: black on light pages, white on dark pages.
  let accent = effect_color(drown_slot);
  let authored = smoothstep(0.02, 0.08, distance(accent, base.rgb));
  let river = vec3f(dark_page);
  let water = mix(river, accent, authored);
  // Dark pages take a little more tint to keep the submerged ink visible.
  let steep = mix(0.3, 0.4, dark_page) * depth * (1.0 + 0.3 * sink);
  let tinted = mix(out.core_color, water, clamp(steep, 0.0, 0.8));

  // The word has a soft copy beneath the sharp one, softest at the bottom of the sink.
  let blur_em = (0.03 * intensity + 0.01) * (1.0 + 0.35 * sink);
  let haze = soft_mask(uv, css_to_uv(vec2f(blur_em * surface.z)));
  let deep = mix(out.core_color, water, clamp(steep * 1.6, 0.0, 0.9));
  out.behind = over(out.behind, deep, haze * 0.6 * depth);

  // Ring crests catch the light, but only within reach of the words.
  if (near * state.live > 0.0) {
    let glint = mix(water, mix(water, vec3f(1.0), 0.55), dark_page);
    out.behind = over(out.behind, glint, crest * near * 0.15 * state.live);
  }

  let caustic_color = mix(river, vec3f(0.86, 0.97, 1.0), authored);
  var shimmer = 0.0;

  if (ink.glyph_alpha > 0.0) {
    shimmer = fleck * ink.glyph_alpha * mix(0.12, 0.3, dark_page) * min(intensity, 2.0) * (0.5 + 0.5 * min(motion, 1.5));
    out.behind = over(out.behind, caustic_color, shimmer);
  }

  // Light ink barely moves toward pale light, so dark pages lift it harder; paper keeps ink as ink.
  out.core_color = mix(tinted, caustic_color, clamp(shimmer * mix(0.8, 2.0, dark_page), 0.0, 0.7));

  // Deeper is fainter, but the letterform keeps at least 0.6 of its ink. On a dark page a passing
  // caustic brings the faded ink back to full, which is what makes light ink read as lit.
  let clarity = clamp(1.0 - 0.25 * intensity * (1.0 + 0.25 * sink), 0.6, 1.0);
  out.core_alpha *= mix(clarity, 1.0, clamp(shimmer * dark_page * 2.5, 0.0, 1.0));

  return out;
}
`;

export const DROWN_WGSL = DROWN_INK_WGSL + String.raw`
const drown_padding_css = ${WIDE_CAPTURE_PADDING}.0;

// Three drops share a 3.6 s beat, a third apart, and each lands somewhere new on the phrase.
// A ring leaves fast and slows like water. Returns the radial push (xy, unit amplitude, em)
// and the brightest crest under this point (z).
fn drown_rings(em: vec2f, beat: f32) -> vec3f {
  let reach = max((surface.xy - vec2f(2.0 * drown_padding_css)) * 0.5 / max(surface.z, 1.0), vec2f(0.3));
  var push = vec2f(0.0);
  var crest = 0.0;
  for (var index = 0u; index < 3u; index = index + 1u) {
    let lane = f32(index);
    let cycle = beat + lane / 3.0;
    let phase = fract(cycle);
    let seed = lane + (floor(cycle) % 61.0) * 1.618;
    let landing = vec2f(
      hash21(vec2f(surface.x + seed, surface.y)),
      hash21(vec2f(surface.y + seed, surface.x + 7.0)),
    ) * 2.0 - 1.0;
    let center = landing * reach * 0.8;
    let rest = 1.0 - phase;
    let radius = mix(0.12, 2.4, 1.0 - rest * rest);
    let offset = em - center;
    let distance_em = length(offset);
    let band = (distance_em - radius) / 0.25;
    let shape = sin(16.5 * (distance_em - radius)) * exp(-band * band);
    let fade = pow(rest, 1.5) * smoothstep(0.0, 0.06, phase);
    push += offset / max(distance_em, 0.001) * shape * fade;
    crest = max(crest, smoothstep(0.7, 0.98, abs(shape)) * fade);
  }
  return vec3f(push, crest);
}

fn drown_motion(uv: vec2f, time: f32) -> vec2f {
  let state = drown_state(time);

  if (state.live == 0.0) { return uv; }

  let em = drown_em(uv);
  let rings = drown_rings(em, time * state.speed / 3.6).xy * 0.045 * state.live * clamp(state.intensity, 0.5, 1.5);
  let drift = time * 0.2 * state.speed;
  let sway = vec2f(
    ink_fbm(vec3f(em * 0.5 + vec2f(drift, 0.0), drift * 0.5)),
    ink_fbm(vec3f(em * 0.5 + vec2f(13.7, 5.1 - drift * 0.6), drift * 0.5 + 3.0)),
  ) * 0.015 * state.live;

  return drown_refract(uv, rings + sway, state);
}

fn drown_shade(uv: vec2f, time: f32, ink: Ink) -> Ink {
  let state = drown_state(time);
  let em = drown_em(uv);
  var near = 0.0;
  var crest = 0.0;

  if (state.live > 0.0) {
    near = drown_near(uv);

    if (near * state.live > 0.0) {
      crest = drown_rings(em, time * state.speed / 3.6).z;
    }
  }

  // Caustics wander over the strokes; at motion 0.2 they hold still.
  var fleck = 0.0;

  if (ink.glyph_alpha > 0.0) {
    let flow = time * 0.3 * state.speed * state.live;
    let cell = em / 0.35;
    let light = max(
      ink_simplex(vec3f(cell.x + flow * 0.7, cell.y - flow * 0.4, flow)),
      ink_simplex(vec3f(cell * 1.3 + vec2f(7.1 - flow * 0.5, 2.9 + flow * 0.3), flow * 1.2 + 4.0)),
    );
    fleck = smoothstep(0.55, 0.85, light);
  }

  return drown_ink(uv, ink, state, near, fleck, crest);
}
`;

export const WATER_WGSL = DROWN_INK_WGSL + String.raw`
fn water_frame(texel: vec2f, row: f32) -> vec4f {
  let atlas_uv = (texel + vec2f(0.0, row * 64.0)) / vec2f(512.0, 2048.0);

  return textureSampleLevel(water_bank, glyph_sampler, atlas_uv, 0.0);
}

fn water_field(em: vec2f, time: f32, state: DrownState) -> vec4f {
  // Each 5 em tile duplicates its first row and column at the opposite edge.
  let tile = vec2f(0.5) + fract(em * vec2f(variation.w, 1.0) / 5.0) * 63.0;
  let texel = vec2f(variation.x * 64.0, 0.0) + tile;

  let sample_frame = fract(time * state.speed * variation.z * state.live / 3.6 + variation.y) * 32.0;
  let row = floor(sample_frame);

  return mix(water_frame(texel, row), water_frame(texel, (row + 1.0) % 32.0), sample_frame - row);
}

// A compact radial wave in CSS pixels. Returns bend in em and crest strength.
fn water_tap(uv: vec2f) -> vec3f {
  let age = ripple.z / 1.2;
  let offset = drown_css(uv) - ripple.xy;
  let distance_css = length(offset);
  let front = distance_css - 260.0 * age;

  if (abs(front) >= 24.0) { return vec3f(0.0); }

  let fade = smoothstep(0.0, 0.04, age) * (1.0 - smoothstep(0.64, 1.0, age));
  let envelope = (1.0 - smoothstep(0.0, 24.0, abs(front))) * fade * ripple.w;
  let phase = front * 0.24;
  let bend = offset / max(distance_css, 1.0) * (0.075 * envelope * sin(phase));

  return vec3f(bend, (0.5 + 0.5 * cos(phase)) * envelope);
}

fn drown_single(uv: vec2f, time: f32) -> Ink {
  let state = drown_state(time);
  let field = water_field(drown_em(uv), time, state);
  // Reflect both the sampled position and the signed horizontal displacement.
  var bend = (field.rg * 2.0 - vec2f(1.0)) * vec2f(variation.w, 1.0)
    * 0.045 * state.live * clamp(state.intensity, 0.5, 1.5);
  var tap_crest = 0.0;

  if (ripple.w > 0.0 && ripple.z < 1.2) {
    let tap = water_tap(uv) * min(state.intensity, 1.0);
    bend += tap.xy;
    tap_crest = tap.z;
  }

  let moved = drown_refract(uv, bend, state);
  var near = 0.0;

  if (state.live > 0.0 || tap_crest > 0.0) {
    near = drown_near(moved);
  }

  var ink = drown_ink(moved, drown_sample(moved), state, near, field.b, field.a);

  if (tap_crest > 0.0) {
    // Color the strokes too: adding pale light alone reads as nothing on white ink.
    let glint = mix(vec3f(0.02, 0.37, 0.49), vec3f(0.19, 0.72, 0.96), drown_dark_page());

    if (near > 0.0) {
      ink.behind = over(ink.behind, glint, tap_crest * near * 0.38);
    }

    ink.core_color = mix(ink.core_color, glint, tap_crest * 0.72);
  }

  return ink;
}
`;
