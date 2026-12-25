import {
  TEXT_FX_TEXT_EFFECT_NAMES,
  TEXT_FX_BLOCK_EFFECT_NAMES,
  TEXT_FX_FORMED_BLOCK_EFFECT_NAMES,
  TEXT_FX_INLINE_BLOCK_EFFECT_NAMES,
  TEXT_FX_COLOR_CAPABLE_EFFECT_NAMES,
  normalize_text_fx_name,
  text_fx_is_text_effect,
  text_fx_is_inline_block_effect,
} from "../../js/contract.js";
import { append_text_fx_effect } from "../../js/text/normalization.js";
import {
  format_sequence,
  is_sequence,
  parse_sequence,
} from "../../js/text/sequence.js";
import {
  classify_marker_value_segments,
  normalize_text_fx_color_value,
} from "./values.js";

const marker_effect_token_regex = /^([a-z0-9_-]+)(?:=([a-z0-9_.#/-]+))?$/i;

const is_inline_stack_effect = (name) =>
  text_fx_is_text_effect(name) || text_fx_is_inline_block_effect(name);

const parse_marker_effect_token = (raw_effect_token, warning_reasons) => {
  const token_match = raw_effect_token.match(marker_effect_token_regex);

  if (!token_match) {
    return null;
  }

  const [, raw_effect_name, raw_effect_values] = token_match;
  const effect_name = normalize_text_fx_name(raw_effect_name);

  if (!effect_name) return null;
  if (!raw_effect_values) return { effect_name };

  const { invalid, ...settings } = classify_marker_value_segments(
    raw_effect_values.split("/"),
    warning_reasons,
    ` in '${raw_effect_token}'`,
  );

  if (invalid) return null;

  if (
    settings.color &&
    !TEXT_FX_COLOR_CAPABLE_EFFECT_NAMES.includes(effect_name)
  ) {
    warning_reasons.push(
      `color '${settings.color.token}' dropped: '${effect_name}' has no color channel`,
    );
    settings.color = null;
  }

  return { effect_name, settings };
};

const append_effect_token = (raw_token, token_count, stack) => {
  const { effect_names, effect_settings, warning_reasons } = stack;
  const parsed_token = parse_marker_effect_token(raw_token, warning_reasons);

  if (!parsed_token) {
    warning_reasons.push(`invalid token '${raw_token}'`);
    return;
  }

  const { effect_name, settings } = parsed_token;

  if (token_count > 1 && !is_inline_stack_effect(effect_name)) {
    warning_reasons.push(`block token '${effect_name}' is not allowed in stacks`);
    return;
  }

  const blocked_by = append_text_fx_effect(effect_names, effect_name);

  if (blocked_by === effect_name) {
    warning_reasons.push(`duplicate token '${effect_name}'`);
    return;
  }
  if (blocked_by) {
    warning_reasons.push(
      `'${effect_name}' dropped because '${blocked_by}+${effect_name}' is blacklisted`,
    );
    return;
  }

  // The first numeric segment always fills visual_intensity.
  if (settings?.visual_intensity != null || settings?.color) {
    effect_settings[effect_name] = settings;
  }
};

const normalize_stack_color = (color, effect_names, warning_reasons) => {
  if (!color) return null;
  if (
    effect_names.some((name) => TEXT_FX_COLOR_CAPABLE_EFFECT_NAMES.includes(name))
  ) {
    return color;
  }

  warning_reasons.push(
    `color '${color.token}' dropped: no color-capable effect in stack`,
  );

  return null;
};

// One parsed scope of a sequence, in the fields of a stack descriptor.
const stack_values = ({ intensity, motion, speed, color }) => ({
  visual_intensity: intensity === null ? null : String(intensity),
  motion_intensity: motion === null ? null : String(motion),
  speed_intensity: speed === null ? null : String(speed),
  color: color === null ? null : normalize_text_fx_color_value(color),
});

const warn_invalid_sequence = (raw_descriptor, diagnostics, warn, warning_cache) => {
  if (typeof warn !== "function") return;

  const [first] = diagnostics;
  const cache_key = `${raw_descriptor}|sequence|${first.code}|${first.start}`;

  if (warning_cache?.has(cache_key)) return;

  warning_cache?.add(cache_key);
  warn(
    `[sol__text_fx] sequence marker '${raw_descriptor}' left as text: ${first.message} (characters ${first.start} to ${first.end})`,
  );
};

// A sequence is all or nothing: a repaired one would publish other steps.
// Its span is the stack span of the first group, which sets type before the
// capture, plus the whole sequence for the renderer.
const parse_sequence_descriptor = (raw_descriptor, { warn, warning_cache } = {}) => {
  const parsed = parse_sequence(raw_descriptor);

  if (!parsed.ok) {
    warn_invalid_sequence(raw_descriptor, parsed.diagnostics, warn, warning_cache);

    return null;
  }

  const [first] = parsed.groups;
  const effect_settings = {};

  for (const effect of first.effects) {
    if (effect.intensity !== null || effect.color !== null)
      effect_settings[effect.name] = stack_values(effect);
  }

  return {
    effect_names: first.effects.map(({ name }) => name),
    effect_settings,
    ...stack_values(first),
    warning_reasons: [],
    raw_descriptor,
    sequence: format_sequence(parsed.groups),
  };
};

const block_form_regex = /^[a-z][a-z0-9_-]*$/;

// The word right after the name: `plaque:remnant:1.2` has the form "remnant".
const read_block_form = ([effect_name], segment = "") =>
  TEXT_FX_FORMED_BLOCK_EFFECT_NAMES.includes(effect_name) &&
  block_form_regex.test(segment)
    ? segment
    : null;

// `options.warn` hears why a sequence stays as text. A stack reports its own
// repairs through emit_sanitization_warning.
const parse_marker_effect_descriptor = (raw_descriptor, options) => {
  if (typeof raw_descriptor !== "string") {
    return null;
  }
  if (is_sequence(raw_descriptor))
    return parse_sequence_descriptor(raw_descriptor, options);

  const segments = raw_descriptor
    .trim()
    .toLowerCase()
    .split(":")
    .map((segment) => segment.trim());

  const effect_tokens = segments[0]
    .split("|")
    .map((token) => token.trim())
    .filter(Boolean);

  const stack = {
    warning_reasons: [],
    effect_names: [],
    effect_settings: {},
  };

  for (const effect_token of effect_tokens) {
    append_effect_token(effect_token, effect_tokens.length, stack);
  }

  if (!stack.effect_names.length) {
    return null;
  }

  const form = read_block_form(stack.effect_names, segments[1]);
  const values = classify_marker_value_segments(
    segments.slice(form ? 2 : 1),
    stack.warning_reasons,
    "",
  );

  if (values.invalid) {
    return null;
  }

  return {
    effect_names: stack.effect_names,
    effect_settings: stack.effect_settings,
    form,
    visual_intensity: values.visual_intensity,
    motion_intensity: values.motion_intensity,
    speed_intensity: values.speed_intensity,
    color: normalize_stack_color(
      values.color,
      stack.effect_names,
      stack.warning_reasons,
    ),
    warning_reasons: stack.warning_reasons,
    raw_descriptor,
  };
};

const emit_sanitization_warning = (
  warning_reasons,
  raw_descriptor,
  effect_names,
  warn,
  warning_cache,
) => {
  if (!warning_reasons.length || typeof warn !== "function") {
    return;
  }

  const cache_key = `${raw_descriptor}|${warning_reasons.join("|")}`;

  if (warning_cache?.has(cache_key)) {
    return;
  }

  warning_cache?.add(cache_key);
  warn(
    `[sol__text_fx] auto-sanitized marker '${raw_descriptor}' -> '${effect_names.join("|")}' (${warning_reasons.join("; ")})`,
  );
};

export {
  parse_marker_effect_descriptor,
  emit_sanitization_warning,
  is_inline_stack_effect,
  TEXT_FX_TEXT_EFFECT_NAMES as text_fx_effect_names,
  TEXT_FX_BLOCK_EFFECT_NAMES as text_fx_block_effect_names,
  TEXT_FX_INLINE_BLOCK_EFFECT_NAMES as text_fx_inline_block_effect_names,
};
