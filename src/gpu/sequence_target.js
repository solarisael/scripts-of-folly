// What the sequence of a target asks the renderer to draw. These functions
// read the DOM and keep no state.
import {
  SEQUENCE_ATTRIBUTE,
  SEQUENCE_ORDER_ATTRIBUTE,
  format_sequence,
  parse_sequence,
} from "../js/text/sequence.js";
import { normalize_text_fx_color_value } from "../markdown/text_markers/values.js";
import { read_effect_parameters } from "./parameters.js";
import { TEXT_EFFECTS } from "./registry.js";
import {
  effective_effect_names,
  element_names,
  is_sequence_target,
} from "./targets.js";

function names_effects_inside(target) {
  const marked = target.querySelectorAll(`[class], [data-text-fx], [${SEQUENCE_ATTRIBUTE}]`);

  for (const element of marked) {
    if (is_sequence_target(element) || element_names(element).length) return true;
  }

  return false;
}

// A step setting replaces the group setting. It does not multiply it.
function controls_of(effect, group) {
  const color = effect.color ?? group.color;

  return {
    intensity: effect.intensity ?? group.intensity,
    motion: effect.motion ?? group.motion,
    speed: effect.speed ?? group.speed,
    color: color === null ? null : normalize_text_fx_color_value(color).css,
  };
}

/**
 * Null for a target without a sequence. Otherwise the groups to draw, GPU
 * names only, with the authored controls of each step; or `refusal`, the
 * reason this sequence keeps its native ink.
 *
 * The attribute alone is the sequence. The classes of the element still set
 * the type of the first group, but they name no effect here.
 */
export function read_sequence(target, has_water) {
  if (!is_sequence_target(target)) return null;

  const source = target.getAttribute(SEQUENCE_ATTRIBUTE);
  const reversed = target
    .closest(`[${SEQUENCE_ORDER_ATTRIBUTE}]`)
    ?.getAttribute(SEQUENCE_ORDER_ATTRIBUTE) === "reverse";
  const count = source.split(">").length;
  const refuse = (code, message, group = null) => ({
    refusal: { code, message, group, groups: count },
  });
  let parsed = parse_sequence(source);

  // A preview of the reverse order must pass the same rules as a manuscript.
  if (parsed.ok && reversed)
    parsed = parse_sequence(format_sequence(parsed.groups.toReversed()));

  if (!parsed.ok) {
    const [first] = parsed.diagnostics;

    return refuse("invalid", first.message, first.group);
  }

  // One finished image per phrase: a sequence neither shares an ancestor's
  // stack nor splits around a marked child.
  if (
    effective_effect_names(target).length ||
    target.parentElement?.closest(`[${SEQUENCE_ATTRIBUTE}]`) ||
    names_effects_inside(target)
  )
    return refuse("nested", "A sequence cannot sit inside or around another effect marker.");

  if (has_water)
    return refuse("unsupported", "Banked water stands alone; it cannot join a sequence.");

  const groups = parsed.groups.map((group) => {
    // Fixed type has no shader. It applied in CSS before the capture.
    const effects = group.effects.filter(({ name }) => TEXT_EFFECTS.includes(name));

    return {
      names: effects.map(({ name }) => name),
      controls: effects.map((effect) => controls_of(effect, group)),
    };
  });

  return {
    key: `${reversed ? "reverse" : "forward"}:${source}`,
    groups,
    names: groups.flatMap(({ names }) => names),
  };
}

// The resolved shader inputs of each step, in the shape the backend takes.
export function sequence_parameters(target, groups, captured) {
  return groups.map(({ names, controls }) => ({
    names,
    parameter_sets: names.map((name, index) =>
      read_effect_parameters(target, name, captured, controls[index])),
  }));
}
