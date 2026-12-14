import { TEXT_FX_INTENSITY_MAX, TEXT_FX_INTENSITY_MIN } from "../contract.js";
import {
  resolve_text_fx_effects_with_stack_rules,
  split_text_fx_tokens,
} from "./normalization.js";

const channels = ["intensity", "motion", "speed"];

const parse_text_fx_intensity_value = (raw_value) => {
  if (raw_value == null) {
    return null;
  }

  const parsed_value = Number.parseFloat(String(raw_value));

  if (!Number.isFinite(parsed_value)) {
    return null;
  }

  return Math.min(
    TEXT_FX_INTENSITY_MAX,
    Math.max(TEXT_FX_INTENSITY_MIN, parsed_value),
  );
};

const collect_text_fx_effects_from_node = (node_value) => {
  if (!(node_value instanceof HTMLElement)) {
    return [];
  }

  return resolve_text_fx_effects_with_stack_rules([
    ...node_value.classList,
    ...split_text_fx_tokens(node_value.dataset.textFx),
  ]);
};

const update_property = (style, name, value) => {
  const next = value === null ? "" : String(value);

  if (style.getPropertyValue(name) === next) return;

  style.setProperty(name, next);
};

const apply_text_fx_intensity_vars = (
  node_value,
  effect_names = collect_text_fx_effects_from_node(node_value),
) => {
  if (!(node_value instanceof HTMLElement)) return;

  const { style } = node_value;

  for (const channel of channels) {
    const value = parse_text_fx_intensity_value(
      node_value.getAttribute(`data-text-fx-${channel}`),
    );
    update_property(style, `--text_fx_marker_${channel}`, value);
    update_property(style, `--block_fx_marker_${channel}`, value);
  }

  for (const name of effect_names) {
    const dashed = name.replaceAll("_", "-");

    for (const channel of channels) {
      const value = parse_text_fx_intensity_value(
        node_value.getAttribute(`data-text-fx-${dashed}-${channel}`),
      );
      update_property(style, `--text_fx_${name}_${channel}`, value);
    }
  }
};

export {
  parse_text_fx_intensity_value,
  collect_text_fx_effects_from_node,
  apply_text_fx_intensity_vars,
};
