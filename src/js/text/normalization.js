import {
  TEXT_FX_STACK_BLACKLIST_PAIRS,
  normalize_text_fx_name,
  text_fx_class_for,
} from "../contract.js";

const resolve_text_fx_class = (raw_token) =>
  text_fx_class_for(normalize_text_fx_name(raw_token));

const text_fx_conflicts = (name, other) =>
  name === other ||
  TEXT_FX_STACK_BLACKLIST_PAIRS.some(
    ([left, right]) =>
      (name === left && other === right) || (name === right && other === left),
  );

// The first accepted name wins. Markdown needs the blocker for its warning.
const append_text_fx_effect = (names, name) => {
  const blocker = names.find((other) => text_fx_conflicts(name, other));

  if (blocker) return blocker;

  if (name === "combat_feed") names.unshift(name);
  else names.push(name);

  return null;
};

const resolve_text_fx_effects_with_stack_rules = (raw_tokens) => {
  const names = [];

  for (const token of raw_tokens) {
    const name = normalize_text_fx_name(token);

    if (name) append_text_fx_effect(names, name);
  }

  return names;
};

const split_text_fx_tokens = (token_string = "") =>
  token_string.split(/[\s,|]+/).filter(Boolean);

export {
  append_text_fx_effect,
  text_fx_conflicts,
  normalize_text_fx_name as normalize_text_fx_token,
  resolve_text_fx_class,
  resolve_text_fx_effects_with_stack_rules,
  split_text_fx_tokens,
};
