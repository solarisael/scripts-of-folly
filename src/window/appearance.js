import { channel_value, color_value, read_visual_intensity } from "../gpu/parameters.js";
import { with_native_ink } from "../gpu/text_capture.js";

const MAX_PIXEL_RATIO = 2;
const MAX_INTENSITY = 3;
const MAX_MOTION = 2;

const clamp = (value, minimum, maximum) =>
  Math.min(maximum, Math.max(minimum, value));

function number_property(style, name, fallback) {
  const value = Number.parseFloat(style.getPropertyValue(name));

  return Number.isFinite(value) ? value : fallback;
}

// The canvas reaches past the host. frame_inset is that reach in CSS pixels.
export function measure_window(host, canvas) {
  const view = host.ownerDocument.defaultView ?? globalThis;
  const ratio = clamp(view.devicePixelRatio || 1, 1, MAX_PIXEL_RATIO);

  const outer = canvas.getBoundingClientRect();
  const inner = host.getBoundingClientRect();

  return {
    resolution: [
      Math.max(1, Math.round(outer.width * ratio)),
      Math.max(1, Math.round(outer.height * ratio)),
    ],
    pixel_ratio: ratio,
    frame_inset: [
      Math.max(0, inner.left - outer.left),
      Math.max(0, inner.top - outer.top),
    ],
  };
}

// A page sets the look with CSS. Without any, the reader's own preferences
// decide. The accent can follow the ink, so read it while the ink is native.
export function read_appearance(host, panel, name) {
  const view = panel.ownerDocument.defaultView ?? globalThis;
  const matches = (query) => view.matchMedia?.(query)?.matches;

  return with_native_ink(host, () => {
    const style = view.getComputedStyle(panel);
    const dark = matches("(prefers-color-scheme: dark)") ? 1 : 0;
    const motion =
      channel_value(style, name, "motion") *
      number_property(style, "--site_fx_motion_mult", 1);
    const accent = style.getPropertyValue("--folly_window_accent").trim();

    return {
      scheme: clamp(number_property(style, "--folly_window_scheme", dark), 0, 1),
      intensity: clamp(read_visual_intensity(style, name), 0, MAX_INTENSITY),
      motion: matches("(prefers-reduced-motion: reduce)") ? 0 : clamp(motion, 0, MAX_MOTION),
      accent: [
        ...color_value(panel, accent || style.color),
        clamp(number_property(style, "--folly_window_accent_strength", 1), 0, 1),
      ],
    };
  });
}
