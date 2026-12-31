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
fn sample_ink_hash(p: vec2f) -> f32 {
  var q = fract(p * vec2f(123.34, 456.21));
  q += dot(q, q + 45.32);
  return fract(q.x * q.y);
}

fn sample_ink(uv_in: vec2f) -> Ink {
  var uv = uv_in;
  let em_px = max(surface.z, 1.0);
  let inv_surf = vec2f(1.0) / max(surface.xy, vec2f(1.0));
  var behind = vec4f(0.0);

  if (effect_active(14u) && settings[14].x > 0.0 && settings[14].y > 0.0) {
    let amt = settings[14].x * settings[14].y;
    let spd = max(settings[14].z, 0.001);
    let wave = sin(uv_in.x * 16.0 + frame.z * spd * 4.8);
    uv.y += wave * amt * 0.13 * em_px * inv_surf.y;
  }

  if (effect_active(15u) && settings[15].x > 0.0 && settings[15].y > 0.0) {
    let amt = settings[15].x * settings[15].y;
    let spd = max(settings[15].z, 0.001);
    let lift = 0.55 + 0.45 * sin(frame.z * spd * 2.1 + 0.9);
    let wave = sin(uv_in.x * 5.2 + frame.z * spd * 1.9);
    uv.y += 0.055 * wave * amt * em_px * inv_surf.y;
    let is_dark_f = select(0.0, 1.0, dot(base.rgb, vec3f(0.21, 0.72, 0.07)) > 0.5);
    let shadow_y = 0.5 + 0.62 * em_px * inv_surf.y;
    let p = vec2f((uv_in.x - 0.5) / max(0.33 - 0.05 * lift, 0.16), (uv_in.y - shadow_y) / max(0.095 * em_px * inv_surf.y, 0.01));
    let ell = exp(-dot(p, p) * 1.65);
    let light_shadow = ell * (0.38 - 0.12 * lift);
    let dark_pool = ell * (0.42 - 0.10 * lift);
    let s_col = mix(vec3f(0.08, 0.10, 0.16), vec3f(0.46, 0.64, 0.92), is_dark_f);
    behind = over_straight(behind, s_col, clamp(mix(light_shadow, dark_pool, is_dark_f) * clamp(settings[15].x, 0.0, 1.2), 0.0, 1.0));
  }

  if (effect_active(16u) && settings[16].x > 0.0 && settings[16].y > 0.0) {
    let amt = settings[16].x * settings[16].y;
    let spd = max(settings[16].z, 0.001);
    let tick = floor(frame.z * spd * 24.0) + 5.0;
    let band_x = floor(uv_in.x * 6.0);
    let jx = (sample_ink_hash(vec2f(band_x + 1.1, tick)) * 2.0 - 1.0) * 0.055;
    let jy = (sample_ink_hash(vec2f(band_x + 7.3, tick + 3.7)) * 2.0 - 1.0) * 0.048;
    let j_uv = vec2f(jx, jy) * amt * em_px * inv_surf;
    let g1 = sample_rgba(uv - j_uv * 1.9);
    let g2 = sample_rgba(uv + j_uv * 1.4);
    behind = over_straight(behind, base.rgb, clamp((g1.a * 0.34 + g2.a * 0.22) * clamp(settings[16].x, 0.0, 1.2), 0.0, 1.0));
    uv += j_uv * 0.65;
  }

  let pixel = sample_rgba(uv);
  let color = select(pixel.rgb, pixel.rgb / max(pixel.a, 0.0001), surface.w > 1.5);

  return Ink(behind, color, 1.0, pixel.a);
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
    let is_dark = dark_page(base.rgb);
    let aspect = surface.x / max(surface.y, 1.0);
    let p = (uv - vec2f(0.5)) * vec2f(aspect, 1.0);
    let drift = frame.z * 0.14;

    let half_w = max((surface.x * 0.5 - 26.0) / max(surface.y, 1.0), 0.45);
    let crack_jitter = ink_simplex(vec3f(p.x * 6.5, drift * 0.4, 2.1)) * 0.05
      + ink_simplex(vec3f(p.x * 16.0, drift * 0.7, 7.4)) * 0.02;
    let taper = 1.0 - smoothstep(0.58, 1.04, abs(p.x) / half_w);
    let tear_half_h = (0.19 + 0.10 * abs(ink_fbm(vec3f(p.x * 4.2, 1.3, drift * 0.3)))) * taper * clamp(settings[19].x, 0.6, 1.4);
    let tear_dist = abs(p.y - crack_jitter) - tear_half_h;

    let void_mask = (1.0 - smoothstep(-0.015, 0.018, tear_dist)) * smoothstep(0.0, 0.12, taper);
    let lip_od = max(tear_dist, 0.0) / 0.048;
    let lip_hd = abs(tear_dist) / 0.016;
    let lip_outer = exp(-(lip_od * lip_od)) * smoothstep(0.0, 0.14, taper);
    let lip_hot = exp(-(lip_hd * lip_hd)) * smoothstep(0.0, 0.18, taper);
    rift_pigment = void_mask;

    let star_grid = (uv * surface.xy) / 11.0;
    let star_cell = floor(star_grid);
    let star_local = fract(star_grid);
    let star_rnd = hash21(star_cell + vec2f(11.3, 4.7));
    let star_pos = vec2f(hash21(star_cell + vec2f(3.1, 9.2)), hash21(star_cell + vec2f(7.7, 2.3))) * 0.6 + 0.2;
    let star_dot = 1.0 - smoothstep(0.05, 0.17, length(star_local - star_pos));
    let star_twinkle = 0.55 + 0.45 * sin(frame.z * 3.0 + star_rnd * 40.0);
    let star = step(0.76, star_rnd) * star_dot * star_twinkle;
    let nebula = 0.5 + 0.5 * ink_fbm(vec3f(p * 5.2, drift * 0.5));
    let void_col = clamp(
      vec3f(0.02, 0.015, 0.055)
        + vec3f(0.14, 0.05, 0.28) * nebula
        + vec3f(0.75, 0.88, 1.0) * star,
      vec3f(0.0),
      vec3f(1.0),
    );

    let rim_col = mix(vec3f(0.56, 0.18, 0.96), vec3f(0.24, 0.88, 1.0), 0.5 + 0.5 * sin(p.x * 12.0 - drift * 4.0));
    let hot_col = mix(rim_col, vec3f(1.0, 0.96, 0.88), 0.72);

    if (is_dark < 0.5) {
      let pcut_d = max(tear_dist, 0.0) / 0.065;
      let paper_cut = exp(-(pcut_d * pcut_d)) * smoothstep(0.0, 0.14, taper);
      ink.behind = over_straight(ink.behind, vec3f(0.04, 0.02, 0.08), paper_cut * 0.42);
    }
    ink.behind = over_straight(ink.behind, rim_col, lip_outer * 0.78);
    ink.behind = over_straight(ink.behind, void_col, void_mask * 0.96);
    ink.behind = over_straight(ink.behind, hot_col, lip_hot * 0.95);
  }
`, DARK_PAGE, HASH, SIMPLEX, FBM, EFFECT_COLOR_WGSL),
  glow: shade("glow", ...HALO, HASH, SIMPLEX, FBM, GLOW_WGSL),
  neon: shade("neon", ...HALO, HASH, SIMPLEX, NEON_WGSL),
  chroma: stage(String.raw`
  if (effect_active(3u)) {
    let is_dark = dark_page(base.rgb);
    let strength = settings[3].x;
    let breath = 1.0 + 0.18 * sin(frame.z * 1.8);
    let step_uv = css_to_uv(vec2f(strength * surface.z * 0.085 * breath, strength * surface.z * 0.022 * breath));
    let m_far_l = sample_mask(uv - step_uv * 1.85);
    let m_near_l = sample_mask(uv - step_uv * 0.9);
    let m_near_r = sample_mask(uv + step_uv * 0.9);
    let m_far_r = sample_mask(uv + step_uv * 1.85);

    let c_red = mix(vec3f(0.88, 0.10, 0.28), vec3f(1.0, 0.26, 0.42), is_dark);
    let c_amber = mix(vec3f(0.92, 0.56, 0.04), vec3f(1.0, 0.78, 0.24), is_dark);
    let c_cyan = mix(vec3f(0.02, 0.58, 0.84), vec3f(0.18, 0.90, 1.0), is_dark);
    let c_violet = mix(vec3f(0.42, 0.16, 0.86), vec3f(0.68, 0.44, 1.0), is_dark);

    ink.behind = over_straight(ink.behind, c_red, m_far_l * 0.55);
    ink.behind = over_straight(ink.behind, c_amber, m_near_l * 0.65);
    ink.behind = over_straight(ink.behind, c_cyan, m_near_r * 0.65);
    ink.behind = over_straight(ink.behind, c_violet, m_far_r * 0.55);
  }
`, DARK_PAGE, CSS_TO_UV_WGSL, SAMPLE_MASK_WGSL),
  "rift:core": stage(String.raw`
  if (effect_active(19u)) {
    let is_dark = dark_page(base.rgb);
    // 4-tap sharp outline from glyph texture (no soft_glyph dependency -> zero ghost bleed below rift!)
    if (is_dark < 0.5 && rift_pigment > 0.02) {
      let step_o = css_to_uv(vec2f(max(1.5, surface.z * 0.055)));
      let outline = max(
        max(sample_mask(uv + vec2f(step_o.x, 0.0)), sample_mask(uv - vec2f(step_o.x, 0.0))),
        max(sample_mask(uv + vec2f(0.0, step_o.y)), sample_mask(uv - vec2f(0.0, step_o.y)))
      );
      ink.behind = over_straight(ink.behind, vec3f(0.03, 0.02, 0.09), outline * 0.9);
    }
    ink.core_color = mix(ink.core_color, vec3f(0.97, 0.96, 1.0), smoothstep(0.15, 0.50, rift_pigment));
  }
`, DARK_PAGE, CSS_TO_UV_WGSL, SAMPLE_MASK_WGSL),
  gradient: stage(String.raw`
  if (effect_active(7u)) {
    let gradient = mix(base.rgb, effect_color(7u), clamp(settings[7].x, 0.0, 1.0));
    let white = vec3f(1.0);
    ink.core_color = mix(mix(base.rgb, white, 0.14), gradient, uv.x);
  }
`, EFFECT_COLOR_WGSL),
  rainbow: stage(String.raw`
  if (effect_active(6u)) {
    let is_dark = dark_page(base.rgb);
    let phase = uv.x * 6.2831853 - frame.z * 0.35;
    let raw_rb = 0.5 + 0.5 * cos(phase + vec3f(0.0, 2.094, 4.188));
    let balanced = mix(raw_rb * 0.72 + vec3f(0.04), raw_rb * 0.68 + vec3f(0.30), is_dark);
    ink.core_color = mix(ink.core_color, balanced, clamp(settings[6].x, 0.0, 1.0));
  }
`, DARK_PAGE),
  blur: stage(String.raw`
  if (effect_active(4u)) {
    let em = css_to_uv(vec2f(surface.z));
    let strength = clamp(settings[4].x, 0.2, 2.0);
    ink.core_color = mix(base.rgb, ink.core_color, smoothstep(0.15, 0.9, ink.glyph_alpha));
    let ring_r = em * (0.11 * strength);
    var bokeh = soft_mask(uv, em * (0.08 * strength)) * 0.42;
    for (var i = 0; i < 6; i += 1) {
      let a = f32(i) * 1.0471975 + 0.25;
      bokeh += soft_mask(uv + vec2f(cos(a), sin(a)) * ring_r, em * (0.075 * strength)) * (0.58 / 6.0);
    }
    core_mask = clamp(bokeh * 1.15, 0.0, 1.0);
  }
`, CSS_TO_UV_WGSL, SOFT_MASK_WGSL),
  aura: shade("aura", ...HALO, HASH, SIMPLEX, FBM, AURA_WGSL),
  etch: shade("etch", DARK_PAGE, HASH, SIMPLEX, CSS_TO_UV_WGSL, SAMPLE_MASK_WGSL, SOFT_MASK_WGSL, ETCH_WGSL),
  whisper: shade("whisper", ...HALO, SIMPLEX, FBM, WHISPER_WGSL),
  sigil_pulse: shade("sigil_pulse", ...HALO, SIGIL_PULSE_WGSL),
  veil: shade("veil", ...HALO, FBM, VEIL_WGSL),
  cadence_oracular: shade("cadence_oracular", ...HALO, SIMPLEX, FBM, CADENCE_ORACULAR_WGSL),
  drown: shade("drown", ...HALO, HASH, SIMPLEX, FBM, DROWN_WGSL),
  glitch: stage(String.raw`
  if (effect_active(17u)) {
    let is_dark = dark_page(base.rgb);
    let strength = clamp(settings[17].x, 0.4, 1.8);
    let motion = settings[17].y;
    let speed = max(settings[17].z, 0.001);
    let em = css_to_uv(vec2f(surface.z));
    let tick = floor(frame.z * 7.5 * speed * clamp(motion, 0.25, 1.5)) + 3.0;
    let band = floor(uv.y * 28.0);
    let band_rnd = hash21(vec2f(band * 1.37, tick * 2.13));
    let is_torn = step(0.74, band_rnd);
    let tear_dir = select(-1.0, 1.0, hash21(vec2f(band * 4.1, tick)) > 0.5);
    let tear_px = (0.16 + 0.22 * fract(band_rnd * 13.7)) * strength * tear_dir * is_torn;
    let tear_uv = uv + vec2f(tear_px * em.x, 0.0);

    let torn_sample = sample_rgba(tear_uv);
    let cyan = mix(vec3f(0.0, 0.62, 0.85), vec3f(0.14, 0.96, 1.0), is_dark);
    let magenta = mix(vec3f(0.86, 0.08, 0.46), vec3f(1.0, 0.22, 0.62), is_dark);
    let split = css_to_uv(vec2f(surface.z * 0.095 * strength, 0.0));

    if (is_torn > 0.5) {
      core_mask = torn_sample.a;
      let torn_color = select(torn_sample.rgb, torn_sample.rgb / max(torn_sample.a, 0.0001), surface.w > 1.5);
      ink.core_color = mix(base.rgb, torn_color, smoothstep(0.1, 0.8, torn_sample.a));
      ink.behind = over_straight(ink.behind, magenta, sample_mask(tear_uv - split) * 0.88);
      ink.behind = over_straight(ink.behind, cyan, sample_mask(tear_uv + split) * 0.88);
      let tap = em * 0.22;
      let bar_env = 0.25 * (sample_mask(uv + vec2f(tap.x, 0.0)) + sample_mask(uv - vec2f(tap.x, 0.0))
        + sample_mask(uv + vec2f(0.0, tap.y)) + sample_mask(uv - vec2f(0.0, tap.y)));
      let scan_tick = step(0.55, fract(uv.y * 28.0));
      ink.behind = over_straight(ink.behind, select(cyan, magenta, tear_dir > 0.0), scan_tick * bar_env * 0.42);
    }
  }
`, DARK_PAGE, HASH, CSS_TO_UV_WGSL, SAMPLE_MASK_WGSL),
  alpha: shared(String.raw`
  var core_alpha = core_mask * ink.core_alpha;
`),
  flicker: stage(String.raw`
  if (effect_active(5u)) {
    let is_dark = dark_page(base.rgb);
    let speed = max(settings[5].z, 0.001);
    let motion = clamp(settings[5].y, 0.2, 1.6);
    let cell_x = floor(uv.x * 11.0);
    let step_t = floor(frame.z * speed * 6.5) + 2.0;
    let glyph_rnd = hash21(vec2f(cell_x * 3.1, step_t * 1.7));
    let global_f = flicker_alpha(frame.z * speed / 1.8, motion * 1.25);
    let sag = select(1.0, 0.48 + 0.25 * glyph_rnd, glyph_rnd < 0.26);
    let surge = select(0.0, 1.0, glyph_rnd > 0.78);
    core_alpha *= clamp(global_f * sag, 0.35, 1.0);
    let flare_col = mix(vec3f(0.86, 0.48, 0.08), vec3f(1.0, 0.92, 0.62), is_dark);
    let fl_tap = css_to_uv(vec2f(max(surface.z, 1.0) * 0.14));
    let fl_halo = 0.25 * (sample_mask(uv + vec2f(fl_tap.x, 0.0)) + sample_mask(uv - vec2f(fl_tap.x, 0.0))
      + sample_mask(uv + vec2f(0.0, fl_tap.y)) + sample_mask(uv - vec2f(0.0, fl_tap.y)));
    ink.behind = over_straight(ink.behind, flare_col, fl_halo * surge * 0.68);
    ink.core_color = mix(ink.core_color, flare_col, surge * 0.42 * is_dark);
  }
`, DARK_PAGE, HASH, CSS_TO_UV_WGSL, SAMPLE_MASK_WGSL, FLICKER_ALPHA_WGSL),
  composite: shared(String.raw`
  var output = over_straight(ink.behind, ink.core_color, core_alpha);
`),
  panel: stage(String.raw`
  if (surface.w > 0.5 && effect_active(18u)) {
    let is_dark = dark_page(base.rgb);
    let panel_uv = (input.css - rect.xy) / max(rect.zw, vec2f(1.0));
    let px_pos = input.css - rect.xy;
    let edge_px = min(min(px_pos.x, rect.z - px_pos.x), min(px_pos.y, rect.w - px_pos.y));
    let corner_d = min(px_pos.x, rect.z - px_pos.x) + min(px_pos.y, rect.w - px_pos.y);
    let accent = effect_color(18u);
    let trim = mix(vec3f(0.16, 0.30, 0.62), mix(accent, vec3f(0.98, 0.76, 0.30), 0.5), is_dark);
    let foil = mix(vec3f(0.84, 0.58, 0.12), vec3f(1.0, 0.92, 0.62), is_dark);

    // Translucent ornate border + inner hairline + corner filigree brackets + gentle diagonal sheen (NEVER occludes DOM text!)
    let outer_rule = 1.0 - smoothstep(1.2, 2.6, edge_px);
    let inner_rule = (1.0 - smoothstep(0.6, 1.5, abs(edge_px - 6.0))) * 0.6;
    let bracket = (1.0 - smoothstep(13.0, 17.0, corner_d)) * (1.0 - smoothstep(2.5, 4.5, edge_px));
    let inner_glow = (1.0 - smoothstep(0.0, 26.0, edge_px)) * mix(0.14, 0.22, is_dark);
    let sheen_d = (panel_uv.x * 0.8 + panel_uv.y * 0.4 - fract(frame.z * 0.18 + 0.35)) / 0.11;
    let sheen = exp(-(sheen_d * sheen_d)) * mix(0.10, 0.12, is_dark);
    let p_int = max(settings[18].x, 0.0);

    output = over_straight(output, trim, clamp(inner_glow * p_int, 0.0, 1.0));
    output = over_straight(output, foil, clamp(sheen * p_int, 0.0, 1.0));
    output = over_straight(output, trim, clamp((outer_rule + inner_rule) * 0.92 * p_int, 0.0, 1.0));
    output = over_straight(output, foil, clamp(bracket * 0.95 * p_int, 0.0, 1.0));
  }
`, DARK_PAGE, EFFECT_COLOR_WGSL),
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
