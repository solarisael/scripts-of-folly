const MIN_CHANNEL = 0.2;
const MAX_CHANNEL = 5;
const color_contexts = new WeakMap();

// The same name always starts an effect from the same place.
export function effect_seed(name) {
  let hash = 2166136261;

  for (const character of name) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }

  return (hash >>> 0) / 4294967295;
}

function clamp_channel(value) {
  const numeric_value = Number(value);

  if (!Number.isFinite(numeric_value)) return 1;

  return Math.min(MAX_CHANNEL, Math.max(MIN_CHANNEL, numeric_value));
}

export function channel_value(style, effect_name, channel_name) {
  return clamp_channel(
    style.getPropertyValue(`--text_fx_${effect_name}_${channel_name}`).trim() ||
      style.getPropertyValue(`--text_fx_marker_${channel_name}`).trim() ||
      style.getPropertyValue(`--block_fx_marker_${channel_name}`).trim() ||
      1,
  );
}

function css_multiplier(style, property_name) {
  const value = Number.parseFloat(style.getPropertyValue(property_name));

  return Number.isFinite(value) ? value : 1;
}


export function read_visual_intensity(
  style,
  effect_name,
  authored = channel_value(style, effect_name, "intensity"),
) {
  const ceiling = Number.parseFloat(
    style.getPropertyValue(`--site_fx_${effect_name}_max_intensity`) ||
      style.getPropertyValue("--site_fx_max_intensity"),
  );
  const intensity = authored * css_multiplier(style, "--site_fx_glow_mult");

  return Number.isFinite(ceiling)
    ? Math.min(intensity, Math.max(0, ceiling))
    : intensity;
}
function color_probe(element, value) {
  const document_value = element.ownerDocument;
  const probe = document_value.createElement("span");
  probe.dataset.follyProbe = "";
  probe.style.cssText = [
    "position:absolute",
    "visibility:hidden",
    "width:1px",
    "height:1px",
    // Ready effects hide descendant ink with !important.
    `color:${value} !important`,
  ].join(";");
  element.append(probe);
  try {
    return (document_value.defaultView ?? globalThis).getComputedStyle(probe).color;
  } finally {
    probe.remove();
  }
}

export function color_value(element, value, fallback_value = null) {
  const document_value = element.ownerDocument;
  // Computed sRGB ink already has the three channels. Custom properties
  // may still depend on the owner's currentColor, variables or color scheme.
  const rgb = /^rgb\((\d{1,3}),\s*(\d{1,3}),\s*(\d{1,3})\)$/u.exec(value);

  if (rgb) {
    return [
      Math.min(255, Number(rgb[1])) / 255,
      Math.min(255, Number(rgb[2])) / 255,
      Math.min(255, Number(rgb[3])) / 255,
    ];
  }

  let context = color_contexts.get(document_value);

  if (!context) {
    const canvas = document_value.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    context = canvas.getContext("2d", { willReadFrequently: true });

    if (!context) return [0, 0, 0];

    // A translucent probe must not blend with the previous effect.
    context.globalCompositeOperation = "copy";
    color_contexts.set(document_value, context);
  }

  context.fillStyle = /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/iu.test(value)
    ? value
    : color_probe(element, value);
  context.fillRect(0, 0, 1, 1);
  const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;

  if (alpha === 0 && fallback_value && fallback_value !== value) {
    return color_value(element, fallback_value);
  }

  return [red / 255, green / 255, blue / 255];
}

// `controls` holds the authored { intensity, motion, speed, color } of one
// step of a sequence. A name can occur in several steps, so a step cannot
// keep its settings in the custom properties of that name. The site's
// multipliers, ceilings and default color still apply.
export function read_effect_parameters(element, effect_name, captured, controls) {
  const style = (element.ownerDocument.defaultView ?? globalThis).getComputedStyle(element);
  const channel = (name) => controls
    ? clamp_channel(controls[name] ?? 1)
    : channel_value(style, effect_name, name);
  const intensity = read_visual_intensity(style, effect_name, channel("intensity"));
  const motion_multiplier = css_multiplier(style, "--site_fx_motion_mult");
  const motion = channel("motion") * motion_multiplier;
  const speed = channel("speed") * motion_multiplier;
  const effect_color = controls
    ? (controls.color ?? "")
    : style.getPropertyValue(`--text_fx_${effect_name}_color`).trim();
  const marker_color = controls
    ? ""
    : style.getPropertyValue("--text_fx_marker_color").trim();
  const default_color = style.getPropertyValue("--site_fx_color").trim();
  const accent = color_value(
    element,
    effect_color || marker_color || default_color ||
      "var(--site_style_accent, currentColor)",
  );
  const base_css = captured?.base_color || style.color || "currentColor";
  const base_color = color_value(
    element,
    base_css,
    style.color || "currentColor",
  );
  const rect = captured?.width == null || captured?.height == null
    ? element.getBoundingClientRect()
    : captured;
  const size = [captured?.width ?? rect.width, captured?.height ?? rect.height];
  const font_size =
    captured?.font_size ?? (Number.parseFloat(style.fontSize) || 16);

  return {
    intensity,
    motion,
    speed,
    accent,
    color_override: Boolean(effect_color || marker_color || default_color),
    base_color,
    size,
    font_size,
  };
}
