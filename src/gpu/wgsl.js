import { WIDE_CAPTURE_PADDING } from "./blur_levels.js";
import { EFFECT_SLOT_COUNT } from "./effect_slots.js";
import { TEXT_PROGRAMS } from "./shader_manifest.js";
import {
  CSS_TO_UV_WGSL,
  EFFECT_ACTIVE_WGSL,
  EFFECT_COLOR_WGSL,
  INK_FBM_WGSL,
  INK_PCG3_WGSL,
  INK_SIMPLEX_WGSL,
  INK_STRUCT_WGSL,
  OVER_WGSL,
  SAMPLE_RGBA_WGSL,
  SOFT_MASK_WGSL,
} from "./ink.wgsl.js";
import { TRANSITION_WGSL } from "./transition_wgsl.js";
import { GLOW_WGSL } from "./effects/glow.wgsl.js";
import { NEON_WGSL } from "./effects/neon.wgsl.js";
import { SHADOW_WGSL } from "./effects/shadow.wgsl.js";
import { AURA_WGSL } from "./effects/aura.wgsl.js";
import { ETCH_WGSL } from "./effects/etch.wgsl.js";
import { WHISPER_WGSL } from "./effects/whisper.wgsl.js";
import { SIGIL_PULSE_WGSL } from "./effects/sigil_pulse.wgsl.js";
import { VEIL_WGSL } from "./effects/veil.wgsl.js";
import { CADENCE_ORACULAR_WGSL } from "./effects/cadence_oracular.wgsl.js";
import { DROWN_WGSL, WATER_WGSL } from "./effects/drown.wgsl.js";

// Build-time only. Every draw accepts the same capture and instance data.
// Only transitions need the travel controls, and only baked water uses a bank.

const VERTEX_OUT = String.raw`
struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) css: vec2f,
};
`;

const COMMON_BINDINGS = String.raw`
@group(0) @binding(0) var<uniform> frame: vec4f;
@group(0) @binding(1) var<uniform> rect: vec4f;
@group(0) @binding(2) var<uniform> clip: vec4f;
@group(0) @binding(3) var<uniform> surface: vec4f;
@group(0) @binding(4) var<uniform> base: vec4f;
@group(0) @binding(5) var<uniform> settings: array<vec4f, ${EFFECT_SLOT_COUNT}>;
@group(0) @binding(6) var<uniform> colors: array<vec4f, ${EFFECT_SLOT_COUNT}>;
@group(0) @binding(7) var glyph: texture_2d<f32>;
@group(0) @binding(8) var glyph_sampler: sampler;
@group(0) @binding(10) var soft_glyph: texture_2d<f32>;
`;

const TRANSITION_BINDINGS = String.raw`
@group(0) @binding(9) var<uniform> transition: vec4f;
// Crumble only. A travel: the CSS pixels the crumbs travel. A well: its place
// in CSS pixels of the capture. The quad grows to hold it.
@group(0) @binding(11) var<uniform> travel: vec4f;
`;

const WATER_BINDINGS = String.raw`
@group(0) @binding(12) var water_bank: texture_2d<f32>;
// Column, offset in cycles, speed multiplier, horizontal mirror sign.
@group(0) @binding(13) var<uniform> variation: vec4f;
// Origin from the capture center in CSS px, elapsed seconds, strength.
@group(0) @binding(14) var<uniform> ripple: vec4f;
`;

const HASH21_WGSL = String.raw`
// A value in [0, 1) for a point. The point is rounded to 1/64 and hashed as
// integers, so WebGPU and the WebGL2 leg give the same value. The old
// fract(sin(dot(p, k)) * 43758.5) form diverged: at p = an effect size the dot
// is ~84 000, one fp32 rounding step apart between shader compilers, and the
// sin amplifies that into a different phase.
fn hash21(point: vec2f) -> f32 {
  let cell = vec2i(floor(point * 64.0 + vec2f(0.5)));
  let hashed = ink_pcg3(vec3u(bitcast<vec2u>(cell), 2654435769u));
  return f32(hashed.x >> 8u) * (1.0 / 16777216.0);
}
`;

const MENU_SDR_WGSL = String.raw`
fn menu_sdr(color: vec3f) -> vec3f {
  let encoded = select(
    pow(color, vec3f(1.0 / 2.4)) * 1.055 - vec3f(0.055),
    color * 12.92,
    color <= vec3f(0.0031308)
  );
  return mix(color, encoded, 0.42);
}
`;

const SAMPLE_MASK_WGSL = String.raw`
fn sample_mask(uv: vec2f) -> f32 {
  return sample_rgba(uv).a;
}
`;

const WIGGLE_MOTION_WGSL = String.raw`
fn wiggle_motion(phase: f32) -> vec3f {
  let p = fract(phase);
  if (p < 0.25) {
    return mix(vec3f(0.0, 0.0, 0.0), vec3f(0.0, -0.075, -0.55), p * 4.0);
  }
  if (p < 0.50) {
    return mix(vec3f(0.0, -0.075, -0.55), vec3f(0.0, 0.075, 0.55), (p - 0.25) * 4.0);
  }
  if (p < 0.75) {
    return mix(vec3f(0.0, 0.075, 0.55), vec3f(0.0, -0.0375, 0.35), (p - 0.50) * 4.0);
  }
  return mix(vec3f(0.0, -0.0375, 0.35), vec3f(0.0, 0.0, 0.0), (p - 0.75) * 4.0);
}
`;

const FLICKER_ALPHA_WGSL = String.raw`
fn flicker_alpha(phase: f32, motion: f32) -> f32 {
  let p = fract(phase);
  if (p < 0.04) {
    return mix(1.0, 1.0 - 0.45 * motion, p / 0.04);
  }
  if (p < 0.06) {
    return mix(1.0 - 0.45 * motion, 1.0 - 0.05 * motion, (p - 0.04) / 0.02);
  }
  if (p < 0.08) {
    return mix(1.0 - 0.05 * motion, 1.0 - 0.30 * motion, (p - 0.06) / 0.02);
  }
  if (p < 0.10) {
    return mix(1.0 - 0.30 * motion, 1.0, (p - 0.08) / 0.02);
  }
  if (p < 0.46) {
    return mix(1.0, 1.0 - 0.38 * motion, (p - 0.10) / 0.36);
  }
  if (p < 0.49) {
    return mix(1.0 - 0.38 * motion, 1.0, (p - 0.46) / 0.03);
  }
  if (p < 0.52) {
    return mix(1.0, 1.0 - 0.62 * motion, (p - 0.49) / 0.03);
  }
  if (p < 0.54) {
    return mix(1.0 - 0.62 * motion, 1.0 - 0.08 * motion, (p - 0.52) / 0.02);
  }
  if (p < 0.86) {
    return mix(1.0 - 0.08 * motion, 1.0 - 0.42 * motion, (p - 0.54) / 0.32);
  }
  if (p < 0.90) {
    return mix(1.0 - 0.42 * motion, 1.0, (p - 0.86) / 0.04);
  }
  return 1.0;
}
`;

const SHAKE_MOTION_WGSL = String.raw`
fn shake_motion(phase: f32) -> vec2f {
  let step_phase = floor(fract(phase) * 4.0);
  if (step_phase < 1.0) {
    return vec2f(0.0, 0.0);
  }
  if (step_phase < 2.0) {
    return vec2f(0.1, -0.075);
  }
  if (step_phase < 3.0) {
    return vec2f(-0.1, 0.075);
  }
  return vec2f(0.075, 0.1);
}
`;

const GLITCH_MOTION_WGSL = String.raw`
fn glitch_motion(phase: f32) -> vec2f {
  let step_phase = floor(fract(phase) * 5.0);
  if (step_phase < 1.0) {
    return vec2f(0.0, 0.0);
  }
  if (step_phase < 2.0) {
    return vec2f(-0.075, 0.04);
  }
  if (step_phase < 3.0) {
    return vec2f(0.075, -0.04);
  }
  if (step_phase < 4.0) {
    return vec2f(-0.04, -0.06);
  }
  return vec2f(0.06, 0.04);
}
`;

const COMMON = [VERTEX_OUT, COMMON_BINDINGS, SAMPLE_RGBA_WGSL, OVER_WGSL];
const INK = [
  EFFECT_ACTIVE_WGSL,
  INK_STRUCT_WGSL,
  String.raw`
fn sample_ink(uv: vec2f) -> Ink {
  let pixel = sample_rgba(uv);
  // surface.w is 2 when the glyph is the finished image of an earlier group
  // of a sequence. That image holds premultiplied color; a capture does not.
  let color = select(pixel.rgb, pixel.rgb / max(pixel.a, 0.0001), surface.w > 1.5);

  return Ink(vec4f(0.0), color, 1.0, pixel.a);
}
`,
];

const HASH = [INK_PCG3_WGSL, HASH21_WGSL];
const SIMPLEX = [INK_PCG3_WGSL, INK_SIMPLEX_WGSL];
const FBM = [...SIMPLEX, INK_FBM_WGSL];
const HALO = [EFFECT_COLOR_WGSL, SOFT_MASK_WGSL, CSS_TO_UV_WGSL];

// The order here is the composition order, not slot order or author order.
// Each stage carries its own dependencies. A single effect selects all of
// its stages (for example Glitch moves the quad and later splits the ink).
const stage = (key, code, ...parts) => ({ key, code, parts });

const shade = (key, ...parts) => stage(key, String.raw`
  if (effect_active(${key}_slot)) {
    ink = ${key}_shade(uv, frame.z, ink);
  }
`, ...parts);

const MOTION = [
  stage("wiggle", String.raw`
  if (effect_active(14u)) {
    let speed = max(settings[14].z, 0.001);
    let motion = wiggle_motion(time * speed / 1.3);
    let amount = settings[14].x * settings[14].y;
    let angle = motion.z * 0.0174532925 * amount;
    let centered = uv - vec2f(0.5);
    let rotated = vec2f(
      centered.x * cos(angle) - centered.y * sin(angle),
      centered.x * sin(angle) + centered.y * cos(angle)
    );
    uv = vec2f(0.5) + rotated;
    uv.y += motion.y * amount * max(surface.z, 1.0) / max(surface.y, 1.0);
  }
`, WIGGLE_MOTION_WGSL),
  stage("float", String.raw`
  if (effect_active(15u)) {
    let speed = max(settings[15].z, 0.001);
    let amount = settings[15].x * settings[15].y;
    let phase = fract(time * speed / 2.8);
    uv.y -= sin(phase * 3.14159265) * amount * 0.4 * max(surface.z, 1.0) / max(surface.y, 1.0);
  }
`),
  stage("shake", String.raw`
  if (effect_active(16u)) {
    let speed = max(settings[16].z, 0.001);
    let amount = settings[16].x * settings[16].y * max(surface.z, 1.0) / max(surface.xy, vec2f(1.0));
    uv += shake_motion(time * speed / 0.7) * amount;
  }
`, SHAKE_MOTION_WGSL),
  stage("glitch", String.raw`
  if (effect_active(17u)) {
    let speed = max(settings[17].z, 0.001);
    let amount = settings[17].x * settings[17].y * max(surface.z, 1.0) / max(surface.xy, vec2f(1.0));
    uv += glitch_motion(time * speed / 1.05) * amount;
  }
`, GLITCH_MOTION_WGSL),
  stage("sigil_pulse", String.raw`
  if (effect_active(11u)) {
    let phase = fract(time * max(settings[11].z, 0.001) / 2.4);
    let pulse = sin(phase * 3.14159265);
    uv.y -= pulse * settings[11].x * settings[11].y * 0.075 * max(surface.z, 1.0) / max(surface.y, 1.0);
  }
`),
];

const CRUMBLE_RECT = String.raw`
  // Only crumbs expand beyond the draw rectangle.
  var box = vec4f(0.0, 0.0, rect.zw);

  if (transition.x > 2.5) {
    box = crumble_box();
  }

  let css = rect.xy + box.xy + uv * (box.zw - box.xy);`;

// Interpolate affine motion from the corners rather than evaluating the
// curves at every pixel. An unmoving quad needs no motion function.
function vertex(motion = "", rectangle = "  let css = rect.xy + uv * rect.zw;") {
  const move = motion && String.raw`
fn text_motion(point: vec2f, time: f32) -> vec2f {
  var uv = point;
${motion}
  return uv;
}
`;

  return move + String.raw`
@vertex
fn vs_main(@builtin(vertex_index) vertex_index: u32) -> VertexOut {
  var points = array<vec2f, 6>(
    vec2f(0.0, 0.0), vec2f(1.0, 0.0), vec2f(0.0, 1.0),
    vec2f(0.0, 1.0), vec2f(1.0, 0.0), vec2f(1.0, 1.0)
  );
  let uv = points[vertex_index];
${rectangle}
  let ndc = vec2f(css.x / max(frame.x, 1.0) * 2.0 - 1.0,
    1.0 - css.y / max(frame.y, 1.0) * 2.0);
  var output: VertexOut;
  output.position = vec4f(ndc, 0.0, 1.0);
  output.uv = ${motion ? "text_motion(uv, frame.z)" : "uv"};
  output.css = css;

  return output;
}
`;
}

const FRAGMENT_START = String.raw`
@fragment
fn fs_main(input: VertexOut) -> @location(0) vec4f {
  if (input.css.x < clip.x || input.css.y < clip.y
      || input.css.x > clip.z || input.css.y > clip.w) {
    return vec4f(0.0);
  }
`;

// Plain strings are shared by all ink programs, including at zero intensity.
const FRAGMENT = [
  FRAGMENT_START,
  String.raw`
  var uv = input.uv;
`,
  stage("drown", String.raw`
  if (effect_active(drown_slot)) {
    uv = drown_motion(uv, frame.z);
  }
`),
  String.raw`
  var ink = sample_ink(uv);
  var core_mask = ink.glyph_alpha;
`,
  shade("shadow", ...HALO, ...HASH, SHADOW_WGSL),
  stage("rift", String.raw`
  var rift_pigment = 0.0;

  if (effect_active(19u)) {
    let aspect = surface.x / surface.y;
    let p = (uv - vec2f(0.5)) * vec2f(aspect, 1.0);
    let drift = frame.z * 0.07;
    let current = vec2f(
      ink_fbm(vec3f(p * 1.65, drift)),
      ink_fbm(vec3f(p * 1.65 + vec2f(13.7, 8.2), drift + 4.3))
    );
    let warped = p + current * 0.12 * min(aspect, 1.0);
    let body_signal = ink_fbm(vec3f(warped * 3.4 + current * 0.8, drift * 0.6));
    let eddies = ink_simplex(vec3f(warped * 8.0 + current * 2.2, drift * 0.45));

    let margin = vec2f(0.4, 0.9) * surface.z * settings[19].x;
    let extent = max(
      surface.xy * 0.5 - vec2f(${WIDE_CAPTURE_PADDING}.0) + margin,
      vec2f(surface.z * 0.55)
    ) / surface.y;
    let normalized = abs(warped / extent);
    let radius = pow(pow(normalized.x, 3.0) + pow(normalized.y, 3.0), 1.0 / 3.0);
    let edge = radius - 1.0 + body_signal * 0.18 + eddies * 0.035;
    let dense = 1.0 - smoothstep(-0.035, 0.035, edge);
    let wash = 1.0 - smoothstep(-0.015, 0.20, edge + body_signal * 0.05);
    let mist = (1.0 - smoothstep(-0.015, 0.55, edge + body_signal * 0.05))
      * (0.08 + 0.12 * smoothstep(0.34, 0.67, body_signal * 0.5 + 0.5));
    let pigment = max(clamp(dense * 0.98 + wash * 0.22, 0.0, 0.995), mist);
    rift_pigment = pigment;
    let wet_edge = max(wash - dense, 0.0) * 0.012;

    // The plume field and palette follow Solarisael's portal ink shaders.
    let shadow = vec3f(0.001, 0.0015, 0.0025)
      + vec3f(0.45, 0.55, 0.65) * wet_edge
      + vec3f(0.002, 0.003, 0.004) * clamp(body_signal + 0.5, 0.0, 1.0);
    let radiance = mix(vec3f(0.72, 0.70, 0.63), vec3f(1.0, 0.98, 0.91),
      clamp(body_signal + 0.5 + wet_edge * 12.0, 0.0, 1.0));
    let dark_scheme = smoothstep(0.45, 0.75, dot(base.rgb, vec3f(0.21, 0.72, 0.07)));
    let palette = menu_sdr(mix(shadow, radiance, dark_scheme));
    let color = select(palette, effect_color(19u), colors[19].a > 0.5);
    ink.behind = over(ink.behind, color, pigment);
  }
`, ...FBM, MENU_SDR_WGSL, EFFECT_COLOR_WGSL),
  shade("glow", ...HALO, ...HASH, ...FBM, GLOW_WGSL),
  shade("neon", ...HALO, ...HASH, ...SIMPLEX, NEON_WGSL),
  stage("chroma", String.raw`
  if (effect_active(3u)) {
    let strength = settings[3].x;
    let shift = css_to_uv(vec2f(strength * surface.z * 0.05, 0.0));
    ink.behind = over(ink.behind, vec3f(1.0, 0.32, 0.52), sample_mask(uv - shift) * 0.66);
    ink.behind = over(ink.behind, vec3f(0.31, 0.78, 1.0), sample_mask(uv + shift) * 0.66);
  }
`, CSS_TO_UV_WGSL, SAMPLE_MASK_WGSL),
  stage("rift", String.raw`
  if (effect_active(19u)) {
    let dark_scheme = smoothstep(0.45, 0.75, dot(base.rgb, vec3f(0.21, 0.72, 0.07)));
    ink.core_color = select(ink.core_color,
      mix(vec3f(1.0, 0.98, 0.91), vec3f(0.002, 0.0025, 0.003), dark_scheme),
      rift_pigment >= 0.5);
  }
`),
  stage("gradient", String.raw`
  if (effect_active(7u)) {
    let gradient = mix(base.rgb, effect_color(7u), clamp(settings[7].x, 0.0, 1.0));
    let white = vec3f(1.0);
    ink.core_color = mix(mix(base.rgb, white, 0.14), gradient, uv.x);
  }
`, EFFECT_COLOR_WGSL),
  stage("rainbow", String.raw`
  if (effect_active(6u)) {
    let phase = uv.x * 6.2831853;
    let rainbow = 0.5 + 0.5 * cos(phase + vec3f(0.0, 2.094, 4.188));
    ink.core_color = mix(ink.core_color, rainbow, clamp(settings[6].x, 0.0, 1.0));
  }
`),
  stage("blur", String.raw`
  if (effect_active(4u)) {
    let dpr = max(frame.w, 1.0);
    let px = vec2f(dpr / max(surface.x, 1.0), dpr / max(surface.y, 1.0));
    let strength = settings[4].x;
    core_mask = soft_mask(uv, px * (1.0 + 2.0 * strength));
  }
`, SOFT_MASK_WGSL),
  shade("aura", ...HALO, ...HASH, ...FBM, AURA_WGSL),
  shade("etch", ...HASH, ...SIMPLEX, CSS_TO_UV_WGSL, SAMPLE_MASK_WGSL, SOFT_MASK_WGSL, ETCH_WGSL),
  shade("whisper", ...HALO, ...FBM, WHISPER_WGSL),
  shade("sigil_pulse", ...HALO, SIGIL_PULSE_WGSL),
  shade("veil", ...HALO, ...FBM, VEIL_WGSL),
  shade("cadence_oracular", ...HALO, ...FBM, CADENCE_ORACULAR_WGSL),
  shade("drown", ...HALO, ...HASH, ...FBM, DROWN_WGSL),
  stage("glitch", String.raw`
  if (effect_active(17u)) {
    let strength = settings[17].x;
    let shift = css_to_uv(vec2f(strength * surface.z * 0.04, 0.0));
    ink.behind = over(ink.behind, vec3f(1.0, 0.32, 0.52), sample_mask(uv - shift) * 0.64);
    ink.behind = over(ink.behind, vec3f(0.31, 0.78, 1.0), sample_mask(uv + shift) * 0.64);
  }
`, CSS_TO_UV_WGSL, SAMPLE_MASK_WGSL),
  String.raw`
  var core_alpha = core_mask * ink.core_alpha;
`,
  stage("flicker", String.raw`
  if (effect_active(5u)) {
    let speed = max(settings[5].z, 0.001);
    core_alpha *= flicker_alpha(frame.z * speed / 1.8, settings[5].y * 1.25);
  }
`, FLICKER_ALPHA_WGSL),
  String.raw`
  var output = over(ink.behind, ink.core_color, core_alpha);
`,
  stage("panel", String.raw`
  if (surface.w > 0.5 && effect_active(18u)) {
    let panel_uv = (input.css - rect.xy) / rect.zw;
    let edge = min(min(panel_uv.x, 1.0 - panel_uv.x), min(panel_uv.y, 1.0 - panel_uv.y));
    let border = 1.0 - smoothstep(0.0, 0.025 + settings[18].x * 0.025, edge);
    output = over(output, effect_color(18u), border * settings[18].x * 0.34);
    let glow = 1.0 - smoothstep(0.0, 0.48, distance(panel_uv, vec2f(0.5)));
    output = over(output, effect_color(18u), glow * settings[18].x * 0.05);
  }
`, EFFECT_COLOR_WGSL),
  String.raw`
  return output;
}
`,
];

function ink_program(key) {
  const parts = new Set();
  let matched = false;

  function assemble(stages) {
    let body = "";

    for (const item of stages) {
      if (typeof item === "string") {
        body += item;
      } else if (key === "general" || item.key === key) {
        matched = true;
        for (const part of item.parts) parts.add(part);
        body += item.code;
      }
    }

    return body;
  }

  const motion = assemble(MOTION);
  const fragment = assemble(FRAGMENT);

  if (!matched) throw new Error(`No ink stages for ${key}.`);

  return [...COMMON, ...INK, ...parts, vertex(motion), fragment].join("");
}

// Pretext owns the expanded quad. It has no text motion or shading hooks.
const TRANSITION_SOURCE = [
  ...COMMON,
  TRANSITION_BINDINGS,
  ...HASH,
  TRANSITION_WGSL,
  vertex("", CRUMBLE_RECT),
  FRAGMENT_START,
  String.raw`
  if (transition.x > 0.5) {
    return transition_ink(input.uv);
  }

  let pixel = sample_rgba(input.uv);

  return over(vec4f(0.0), pixel.rgb, pixel.a);
}
`,
].join("");

// The bank replaces only the procedural field; the ink and sink stay live.
export const WATER_WGSL_SOURCE = [
  ...COMMON,
  WATER_BINDINGS,
  ...INK,
  ...HALO,
  WATER_WGSL,
  vertex(),
  FRAGMENT_START,
  String.raw`
  var ink: Ink;

  if (effect_active(drown_slot)) {
    ink = drown_single(input.uv, frame.z);
  } else {
    ink = sample_ink(input.uv);
  }

  return over(ink.behind, ink.core_color, ink.glyph_alpha * ink.core_alpha);
}
`,
].join("");

const IMAGE_BLUR_BINDINGS = String.raw`
@group(0) @binding(0) var<uniform> frame: vec4f;
@group(0) @binding(1) var<uniform> rect: vec4f;
@group(0) @binding(2) var<uniform> clip: vec4f;
// The part of the image to read, in texture coordinates: left, top, width, height.
@group(0) @binding(3) var<uniform> source: vec4f;
// One tap step in texture coordinates, along one axis.
@group(0) @binding(4) var<uniform> kernel: vec4f;
@group(0) @binding(7) var image: texture_2d<f32>;
@group(0) @binding(8) var image_sampler: sampler;
`;

// One axis of a Gaussian blur over a whole image of a sequence. It filters
// premultiplied color and alpha together, so a halo keeps its color as it
// spreads. The kernel has one shape; ./sequence_passes.js sets the step and
// runs more rounds for a wider blur.
const IMAGE_BLUR_SOURCE = [
  VERTEX_OUT,
  IMAGE_BLUR_BINDINGS,
  vertex(),
  FRAGMENT_START,
  String.raw`
  let half_texel = 0.5 / vec2f(textureDimensions(image));
  let low = source.xy + half_texel;
  let high = source.xy + source.zw - half_texel;
  let center = source.xy + input.uv * source.zw;
  var sum = vec4f(0.0);
  var total = 0.0;

  // Twelve taps on each side reach three standard deviations of four steps.
  for (var index = -12; index <= 12; index += 1) {
    let offset = f32(index);
    let weight = exp(-offset * offset / 32.0);
    let point = center + kernel.xy * offset;
    total += weight;

    // A tap beyond the image adds transparent black, never a neighbor.
    if (point.x >= source.x && point.y >= source.y
        && point.x <= source.x + source.z && point.y <= source.y + source.w) {
      sum += weight * textureSampleLevel(image, image_sampler, clamp(point, low, high), 0.0);
    }
  }

  return sum / total;
}
`,
].join("");

export const TEXT_WGSL = Object.fromEntries(TEXT_PROGRAMS.map((key) => {
  if (key === "transition") return [key, TRANSITION_SOURCE];
  if (key === "water") return [key, WATER_WGSL_SOURCE];
  if (key === "image_blur") return [key, IMAGE_BLUR_SOURCE];

  return [key, ink_program(key)];
}));

export const WGSL_SOURCE = TEXT_WGSL.general;
export const WHISPER_WGSL_SOURCE = TEXT_WGSL.whisper;
export const DROWN_WGSL_SOURCE = TEXT_WGSL.drown;
