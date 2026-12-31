// Build-time only composer that assembles the 26 text shader programs from the
// real .wgsl modules under src/gpu/ so zero .wgsl.js string wrappers exist in src/.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WIDE_CAPTURE_PADDING } from "../src/gpu/blur_levels.js";
import { EFFECT_SLOT_COUNT } from "../src/gpu/effect_slots.js";
import { TEXT_PROGRAMS } from "../src/gpu/shader_manifest.js";
import { MOTION_ORDER, PAINT_ORDER } from "../src/gpu/paint_order.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const read_wgsl = (rel) => "\n" + readFileSync(join(root, rel), "utf8");

const EFFECT_ACTIVE_WGSL = read_wgsl("src/gpu/helpers/effect_active.wgsl");
const EFFECT_COLOR_WGSL = read_wgsl("src/gpu/helpers/effect_color.wgsl");
const INK_STRUCT_WGSL = read_wgsl("src/gpu/helpers/ink_struct.wgsl");
const SAMPLE_RGBA_WGSL = read_wgsl("src/gpu/helpers/sample_rgba.wgsl");
const SOFT_MASK_WGSL = read_wgsl("src/gpu/helpers/soft_mask.wgsl");
const CSS_TO_UV_WGSL = read_wgsl("src/gpu/helpers/css_to_uv.wgsl");
const MENU_SDR_WGSL = read_wgsl("src/gpu/helpers/menu_sdr.wgsl");
const SAMPLE_MASK_WGSL = read_wgsl("src/gpu/helpers/sample_mask.wgsl");
const WIGGLE_MOTION_WGSL = read_wgsl("src/gpu/helpers/wiggle_motion.wgsl");
const FLICKER_ALPHA_WGSL = read_wgsl("src/gpu/helpers/flicker_alpha.wgsl");
const SHAKE_MOTION_WGSL = read_wgsl("src/gpu/helpers/shake_motion.wgsl");
const GLITCH_MOTION_WGSL = read_wgsl("src/gpu/helpers/glitch_motion.wgsl");
const AWAKEN_INK = read_wgsl("src/gpu/helpers/awaken_ink.wgsl");

const TRANSITION_WGSL = read_wgsl("src/gpu/transition.wgsl");
const GLOW_WGSL = read_wgsl("src/gpu/effects/glow.wgsl");
const NEON_WGSL = read_wgsl("src/gpu/effects/neon.wgsl");
const SHADOW_WGSL = read_wgsl("src/gpu/effects/shadow.wgsl");
const AURA_WGSL = read_wgsl("src/gpu/effects/aura.wgsl");
const ETCH_WGSL = read_wgsl("src/gpu/effects/etch.wgsl");
const WHISPER_WGSL = read_wgsl("src/gpu/effects/whisper.wgsl");
const SIGIL_PULSE_WGSL = read_wgsl("src/gpu/effects/sigil_pulse.wgsl");
const VEIL_WGSL = read_wgsl("src/gpu/effects/veil.wgsl");
const CADENCE_ORACULAR_WGSL = read_wgsl("src/gpu/effects/cadence_oracular.wgsl");
const DROWN_WGSL = read_wgsl("src/gpu/effects/drown.wgsl");
const WATER_WGSL = read_wgsl("src/gpu/effects/water.wgsl");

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
@group(0) @binding(11) var<uniform> travel: vec4f;
`;

const WATER_BINDINGS = String.raw`
@group(0) @binding(12) var water_bank: texture_2d<f32>;
@group(0) @binding(13) var<uniform> variation: vec4f;
@group(0) @binding(14) var<uniform> ripple: vec4f;
`;

const core = (file, name) => `import { ${name} } from "../core/${file}.wgsl";\n`;
const DARK_PAGE = core("ink", "dark_page");
const HASH = core("noise", "hash21");
const SIMPLEX = core("noise", "ink_simplex");
const FBM = core("noise", "ink_fbm");

function join_program(parts) {
  const unique = [...new Set(parts)];
  const is_import = (part) => part.startsWith("import ");

  return [
    ...unique.filter(is_import),
    ...unique.filter((part) => !is_import(part)),
  ].join("");
}

const COMMON = [
  core("ink", "over_straight"),
  VERTEX_OUT,
  COMMON_BINDINGS,
  SAMPLE_RGBA_WGSL,
];

const INK = [
  EFFECT_ACTIVE_WGSL,
  INK_STRUCT_WGSL,
  String.raw`
fn sample_ink(uv: vec2f) -> Ink {
  let pixel = sample_rgba(uv);
  let color = select(pixel.rgb, pixel.rgb / max(pixel.a, 0.0001), surface.w > 1.5);

  return Ink(vec4f(0.0), color, 1.0, pixel.a);
}
`,
];

const HALO = [DARK_PAGE, EFFECT_COLOR_WGSL, SOFT_MASK_WGSL, CSS_TO_UV_WGSL];
const stage = (code, ...parts) => ({ code, parts });
const shared = (code) => ({ code, parts: [], shared: true });
const shade = (key, ...parts) => stage(String.raw`
  if (effect_active(${key}_slot)) {
    ink = ${key}_shade(uv, frame.z, ink);
  }
`, ...parts);

const MOTION = {
  wiggle: stage(String.raw`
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
  float: stage(String.raw`
  if (effect_active(15u)) {
    let speed = max(settings[15].z, 0.001);
    let amount = settings[15].x * settings[15].y;
    let phase = fract(time * speed / 2.8);
    uv.y -= sin(phase * 3.14159265) * amount * 0.4 * max(surface.z, 1.0) / max(surface.y, 1.0);
  }
`),
  shake: stage(String.raw`
  if (effect_active(16u)) {
    let speed = max(settings[16].z, 0.001);
    let amount = settings[16].x * settings[16].y * max(surface.z, 1.0) / max(surface.xy, vec2f(1.0));
    uv += shake_motion(time * speed / 0.7) * amount;
  }
`, SHAKE_MOTION_WGSL),
  glitch: stage(String.raw`
  if (effect_active(17u)) {
    let speed = max(settings[17].z, 0.001);
    let amount = settings[17].x * settings[17].y * max(surface.z, 1.0) / max(surface.xy, vec2f(1.0));
    uv += glitch_motion(time * speed / 1.05) * amount;
  }
`, GLITCH_MOTION_WGSL),
  sigil_pulse: stage(String.raw`
  if (effect_active(11u)) {
    let phase = fract(time * max(settings[11].z, 0.001) / 2.4);
    let pulse = sin(phase * 3.14159265);
    uv.y -= pulse * settings[11].x * settings[11].y * 0.075 * max(surface.z, 1.0) / max(surface.y, 1.0);
  }
`),
};

const CRUMBLE_RECT = String.raw`
  var box = vec4f(0.0, 0.0, rect.zw);

  if (transition.x > 2.5) {
    box = crumble_box();
  }

  let css = rect.xy + box.xy + uv * (box.zw - box.xy);`;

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

const PAINT = {
  "drown:motion": stage(String.raw`
  if (effect_active(drown_slot)) {
    uv = drown_motion(uv, frame.z);
  }
`),
  sample: shared(String.raw`
  var ink = sample_ink(uv);
  var core_mask = ink.glyph_alpha;
`),
  shadow: shade("shadow", ...HALO, HASH, SHADOW_WGSL),
  "rift:plume": stage(String.raw`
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

    let shadow = vec3f(0.001, 0.0015, 0.0025)
      + vec3f(0.45, 0.55, 0.65) * wet_edge
      + vec3f(0.002, 0.003, 0.004) * clamp(body_signal + 0.5, 0.0, 1.0);
    let radiance = mix(vec3f(0.72, 0.70, 0.63), vec3f(1.0, 0.98, 0.91),
      clamp(body_signal + 0.5 + wet_edge * 12.0, 0.0, 1.0));
    let dark_scheme = dark_page(base.rgb);
    let palette = menu_sdr(mix(shadow, radiance, dark_scheme));
    let color = select(palette, effect_color(19u), colors[19].a > 0.5);
    ink.behind = over_straight(ink.behind, color, pigment);
  }
`, DARK_PAGE, SIMPLEX, FBM, MENU_SDR_WGSL, EFFECT_COLOR_WGSL),
  glow: shade("glow", ...HALO, HASH, SIMPLEX, FBM, GLOW_WGSL),
  neon: shade("neon", ...HALO, HASH, SIMPLEX, NEON_WGSL),
  chroma: stage(String.raw`
  if (effect_active(3u)) {
    let strength = settings[3].x;
    let shift = css_to_uv(vec2f(strength * surface.z * 0.05, 0.0));
    ink.behind = over_straight(ink.behind, vec3f(1.0, 0.32, 0.52), sample_mask(uv - shift) * 0.66);
    ink.behind = over_straight(ink.behind, vec3f(0.31, 0.78, 1.0), sample_mask(uv + shift) * 0.66);
  }
`, CSS_TO_UV_WGSL, SAMPLE_MASK_WGSL),
  "rift:core": stage(String.raw`
  if (effect_active(19u)) {
    let dark_scheme = dark_page(base.rgb);
    ink.core_color = select(ink.core_color,
      mix(vec3f(1.0, 0.98, 0.91), vec3f(0.002, 0.0025, 0.003), dark_scheme),
      rift_pigment >= 0.5);
  }
`, DARK_PAGE),
  gradient: stage(String.raw`
  if (effect_active(7u)) {
    let gradient = mix(base.rgb, effect_color(7u), clamp(settings[7].x, 0.0, 1.0));
    let white = vec3f(1.0);
    ink.core_color = mix(mix(base.rgb, white, 0.14), gradient, uv.x);
  }
`, EFFECT_COLOR_WGSL),
  rainbow: stage(String.raw`
  if (effect_active(6u)) {
    let phase = uv.x * 6.2831853;
    let rainbow = 0.5 + 0.5 * cos(phase + vec3f(0.0, 2.094, 4.188));
    ink.core_color = mix(ink.core_color, rainbow, clamp(settings[6].x, 0.0, 1.0));
  }
`),
  blur: stage(String.raw`
  if (effect_active(4u)) {
    let dpr = max(frame.w, 1.0);
    let px = vec2f(dpr / max(surface.x, 1.0), dpr / max(surface.y, 1.0));
    let strength = settings[4].x;
    core_mask = soft_mask(uv, px * (1.0 + 2.0 * strength));
  }
`, SOFT_MASK_WGSL),
  aura: shade("aura", ...HALO, HASH, SIMPLEX, FBM, AURA_WGSL),
  etch: shade("etch", DARK_PAGE, HASH, SIMPLEX, CSS_TO_UV_WGSL, SAMPLE_MASK_WGSL, SOFT_MASK_WGSL, ETCH_WGSL),
  whisper: shade("whisper", ...HALO, SIMPLEX, FBM, WHISPER_WGSL),
  sigil_pulse: shade("sigil_pulse", ...HALO, SIGIL_PULSE_WGSL),
  veil: shade("veil", ...HALO, FBM, VEIL_WGSL),
  cadence_oracular: shade("cadence_oracular", ...HALO, SIMPLEX, FBM, CADENCE_ORACULAR_WGSL),
  drown: shade("drown", ...HALO, HASH, SIMPLEX, FBM, DROWN_WGSL),
  glitch: stage(String.raw`
  if (effect_active(17u)) {
    let strength = settings[17].x;
    let shift = css_to_uv(vec2f(strength * surface.z * 0.04, 0.0));
    ink.behind = over_straight(ink.behind, vec3f(1.0, 0.32, 0.52), sample_mask(uv - shift) * 0.64);
    ink.behind = over_straight(ink.behind, vec3f(0.31, 0.78, 1.0), sample_mask(uv + shift) * 0.64);
  }
`, CSS_TO_UV_WGSL, SAMPLE_MASK_WGSL),
  alpha: shared(String.raw`
  var core_alpha = core_mask * ink.core_alpha;
`),
  flicker: stage(String.raw`
  if (effect_active(5u)) {
    let speed = max(settings[5].z, 0.001);
    core_alpha *= flicker_alpha(frame.z * speed / 1.8, settings[5].y * 1.25);
  }
`, FLICKER_ALPHA_WGSL),
  composite: shared(String.raw`
  var output = over_straight(ink.behind, ink.core_color, core_alpha);
`),
  panel: stage(String.raw`
  if (surface.w > 0.5 && effect_active(18u)) {
    let panel_uv = (input.css - rect.xy) / rect.zw;
    let edge = min(min(panel_uv.x, 1.0 - panel_uv.x), min(panel_uv.y, 1.0 - panel_uv.y));
    let border = 1.0 - smoothstep(0.0, 0.025 + settings[18].x * 0.025, edge);
    output = over_straight(output, effect_color(18u), border * settings[18].x * 0.34);
    let glow = 1.0 - smoothstep(0.0, 0.48, distance(panel_uv, vec2f(0.5)));
    output = over_straight(output, effect_color(18u), glow * settings[18].x * 0.05);
  }
`, EFFECT_COLOR_WGSL),
};

const FRAGMENT_END = String.raw`
  return awaken_ink(input.css, output);
}
`;

function in_order(order, stages) {
  const unlisted = Object.keys(stages).filter((name) => !order.includes(name));
  if (unlisted.length || new Set(order).size !== order.length)
    throw new Error(`paint_order.js must list each stage once: ${unlisted.join(", ")}`);
  return order.map((name) => {
    if (!stages[name]) throw new Error(`paint_order.js names no stage: ${name}`);
    return { ...stages[name], effect: name.split(":")[0] };
  });
}

const MOTION_STAGES = in_order(MOTION_ORDER, MOTION);
const PAINT_STAGES = in_order(PAINT_ORDER, PAINT);

function ink_program(key) {
  const parts = [];
  let matched = false;
  function assemble(stages) {
    let body = "";
    for (const { code, effect, parts: needs, shared: always } of stages) {
      const chosen = key === "general" || effect === key;
      if (!chosen && !always) continue;
      matched ||= chosen;
      parts.push(...needs);
      body += code;
    }
    return body;
  }
  const motion = assemble(MOTION_STAGES);
  const paint = assemble(PAINT_STAGES);
  if (!matched) throw new Error(`No ink stages for ${key}.`);
  return join_program([
    ...COMMON,
    ...INK,
    ...parts,
    AWAKEN_INK,
    vertex(motion),
    FRAGMENT_START,
    "\n  var uv = input.uv;\n",
    paint,
    FRAGMENT_END,
  ]);
}

const TRANSITION_SOURCE = join_program([
  ...COMMON,
  TRANSITION_BINDINGS,
  HASH,
  TRANSITION_WGSL,
  vertex("", CRUMBLE_RECT),
  FRAGMENT_START,
  String.raw`
  if (transition.x > 0.5) {
    return transition_ink(input.uv);
  }

  let pixel = sample_rgba(input.uv);

  return over_straight(vec4f(0.0), pixel.rgb, pixel.a);
}
`,
]);

export const WATER_WGSL_SOURCE = join_program([
  ...COMMON,
  WATER_BINDINGS,
  ...INK,
  ...HALO,
  WATER_WGSL,
  AWAKEN_INK,
  vertex(),
  FRAGMENT_START,
  String.raw`
  var ink: Ink;

  if (effect_active(drown_slot)) {
    ink = drown_single(input.uv, frame.z);
  } else {
    ink = sample_ink(input.uv);
  }

  let shaded = over_straight(ink.behind, ink.core_color, ink.glyph_alpha * ink.core_alpha);
  return awaken_ink(input.css, shaded);
}
`,
]);

const IMAGE_BLUR_SOURCE = readFileSync(join(root, "src/gpu/image_blur.wgsl"), "utf8");
const IMAGE_MIX_SOURCE = readFileSync(join(root, "src/gpu/image_mix.wgsl"), "utf8");

export const TEXT_WGSL = Object.fromEntries(TEXT_PROGRAMS.map((key) => {
  if (key === "transition") return [key, TRANSITION_SOURCE];
  if (key === "water") return [key, WATER_WGSL_SOURCE];
  if (key === "image_blur") return [key, IMAGE_BLUR_SOURCE];
  if (key === "image_mix") return [key, IMAGE_MIX_SOURCE];
  return [key, ink_program(key)];
}));
