import text_effects from "../../crates/folly-core/text_effects.json" with { type: "json" };
import text_conflicts from "../../crates/folly-core/text_conflicts.json" with { type: "json" };

const TEXT_FX_TEXT_BASE_CLASS = "sol__text_fx";
const TEXT_FX_BLOCK_BASE_CLASS = "sol__block_fx";

const TEXT_FX_TEXT_EFFECT_NAMES = [];
const TEXT_FX_COLOR_CAPABLE_EFFECT_NAMES = [];

for (const [name, channels] of text_effects) {
  TEXT_FX_TEXT_EFFECT_NAMES.push(name);

  if (channels.includes("C")) TEXT_FX_COLOR_CAPABLE_EFFECT_NAMES.push(name);
}

Object.freeze(TEXT_FX_TEXT_EFFECT_NAMES);
Object.freeze(TEXT_FX_COLOR_CAPABLE_EFFECT_NAMES);

const TEXT_FX_BLOCK_EFFECT_NAMES = Object.freeze([
  "terminal",
  "stat_screen",
  "game_screen",
  "quest_log",
  "skill_popup",
  "inventory",
  "combat_feed",
  "status_effects",
  "system_warning",
  "memory_fragment",
  "admin_trace",
  "party_roster",
  "map_ping",
  "plaque",
]);

const TEXT_FX_INLINE_BLOCK_EFFECT_NAMES = Object.freeze(["combat_feed"]);

// Blocks that take a named form, as in `plaque:remnant`. The marker carries any
// word; the playbook of the block knows its forms.
const TEXT_FX_FORMED_BLOCK_EFFECT_NAMES = Object.freeze(["plaque"]);

text_conflicts.forEach(Object.freeze);
const TEXT_FX_STACK_BLACKLIST_PAIRS = Object.freeze(text_conflicts);

const TEXT_FX_INTENSITY_MIN = 0.2;
const TEXT_FX_INTENSITY_MAX = 5;

const TEXT_FX_EFFECT_NAMES = Object.freeze([
  ...TEXT_FX_TEXT_EFFECT_NAMES,
  ...TEXT_FX_BLOCK_EFFECT_NAMES,
]);

const text_fx_text_class_for = (name) => `${TEXT_FX_TEXT_BASE_CLASS}_${name}`;
const text_fx_block_class_for = (name) => `${TEXT_FX_BLOCK_BASE_CLASS}_${name}`;

const TEXT_FX_EFFECT_CLASS_MAP = Object.create(null);
const TEXT_FX_EFFECT_KIND_MAP = Object.create(null);
const TEXT_FX_ALIAS_MAP = Object.create(null);

for (const name of TEXT_FX_EFFECT_NAMES) {
  const text = TEXT_FX_TEXT_EFFECT_NAMES.includes(name);
  const class_name = text
    ? text_fx_text_class_for(name)
    : text_fx_block_class_for(name);
  const dashed = name.replaceAll("_", "-");

  TEXT_FX_EFFECT_CLASS_MAP[name] = class_name;
  TEXT_FX_EFFECT_KIND_MAP[name] = text ? "text" : "block";
  TEXT_FX_ALIAS_MAP[name] = name;
  TEXT_FX_ALIAS_MAP[dashed] = name;
  TEXT_FX_ALIAS_MAP[`fx-${dashed}`] = name;
  TEXT_FX_ALIAS_MAP[`fx_${name}`] = name;
  TEXT_FX_ALIAS_MAP[`text_fx_${name}`] = name;
  TEXT_FX_ALIAS_MAP[`block_fx_${name}`] = name;
  TEXT_FX_ALIAS_MAP[class_name] = name;

  if (TEXT_FX_INLINE_BLOCK_EFFECT_NAMES.includes(name)) {
    TEXT_FX_ALIAS_MAP[text_fx_text_class_for(name)] = name;
  }
}

Object.freeze(TEXT_FX_EFFECT_CLASS_MAP);
Object.freeze(TEXT_FX_EFFECT_KIND_MAP);
Object.freeze(TEXT_FX_ALIAS_MAP);

const normalize_text_fx_name = (raw_name) => {
  if (typeof raw_name !== "string") {
    return null;
  }

  return TEXT_FX_ALIAS_MAP[raw_name.trim().toLowerCase()] ?? null;
};

const text_fx_class_for = (effect_name) => {
  return TEXT_FX_EFFECT_CLASS_MAP[effect_name] ?? null;
};

const text_fx_kind_for = (effect_name) => {
  return TEXT_FX_EFFECT_KIND_MAP[effect_name] ?? null;
};

const text_fx_is_text_effect = (effect_name) => {
  return text_fx_kind_for(effect_name) === "text";
};

const text_fx_is_block_effect = (effect_name) => {
  return text_fx_kind_for(effect_name) === "block";
};

const text_fx_is_inline_block_effect = (effect_name) => {
  return TEXT_FX_INLINE_BLOCK_EFFECT_NAMES.includes(effect_name);
};

const IX_BASE_CLASS = "sol__ix";
const IX_TRIGGER_NAMES = Object.freeze(["hover", "click"]);
const IX_ACTION_NAMES = Object.freeze(["preview", "reveal", "fetch"]);

// Payloads may contain more colons, including the scheme in a URL.
const parse_ix_descriptor = (raw_descriptor) => {
  const raw_value = String(raw_descriptor ?? "");
  const first_colon_index = raw_value.indexOf(":");

  if (first_colon_index === -1) {
    return null;
  }

  const trigger_name = raw_value
    .slice(0, first_colon_index)
    .trim()
    .toLowerCase();
  const remainder = raw_value.slice(first_colon_index + 1);
  const second_colon_index = remainder.indexOf(":");

  if (second_colon_index === -1) {
    return null;
  }

  const action_name = remainder
    .slice(0, second_colon_index)
    .trim()
    .toLowerCase();
  const payload_value = remainder.slice(second_colon_index + 1);

  if (
    !IX_TRIGGER_NAMES.includes(trigger_name) ||
    !IX_ACTION_NAMES.includes(action_name)
  ) {
    return null;
  }

  return { trigger: trigger_name, action: action_name, payload: payload_value };
};

const build_ix_attribute_value = ({ trigger, action, payload }) => {
  return `${trigger}:${action}:${payload}`;
};

export {
  IX_ACTION_NAMES,
  IX_BASE_CLASS,
  IX_TRIGGER_NAMES,
  TEXT_FX_ALIAS_MAP,
  TEXT_FX_BLOCK_BASE_CLASS,
  TEXT_FX_BLOCK_EFFECT_NAMES,
  TEXT_FX_COLOR_CAPABLE_EFFECT_NAMES,
  TEXT_FX_EFFECT_CLASS_MAP,
  TEXT_FX_EFFECT_KIND_MAP,
  TEXT_FX_EFFECT_NAMES,
  TEXT_FX_FORMED_BLOCK_EFFECT_NAMES,
  TEXT_FX_INLINE_BLOCK_EFFECT_NAMES,
  TEXT_FX_INTENSITY_MAX,
  TEXT_FX_INTENSITY_MIN,
  TEXT_FX_STACK_BLACKLIST_PAIRS,
  TEXT_FX_TEXT_BASE_CLASS,
  TEXT_FX_TEXT_EFFECT_NAMES,
  normalize_text_fx_name,
  text_fx_class_for,
  text_fx_block_class_for,
  text_fx_is_block_effect,
  text_fx_is_inline_block_effect,
  text_fx_is_text_effect,
  text_fx_kind_for,
  text_fx_text_class_for,
  build_ix_attribute_value,
  parse_ix_descriptor,
};
