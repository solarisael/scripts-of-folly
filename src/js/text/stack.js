import text_effects from "../../../crates/folly-core/text_effects.json" with { type: "json" };
import { TEXT_FX_INTENSITY_MIN, TEXT_FX_INTENSITY_MAX } from "../contract.js";
import { text_fx_conflicts } from "./normalization.js";
import { build_text_fx_span_html } from "../../markdown/text_markers/rendering.js";
import { escape_html } from "../../markdown/marker_tree_utils.js";

export const TEXT_STACK_EFFECTS = Object.freeze(
  text_effects.map(([name, channels]) =>
    Object.freeze({
      name,
      label: name
        .replaceAll("_", " ")
        .replace(/\b\w/g, (letter) => letter.toUpperCase()),
      intensity: channels.includes("I"),
      motion: channels.includes("M"),
      speed: channels.includes("S"),
      color: channels.includes("C"),
    }),
  ),
);

const catalog = new Map();

for (const effect of TEXT_STACK_EFFECTS) {
  catalog.set(effect.name, effect);
}

function validate_setting(metadata, channel, value) {
  if (channel === "color") {
    if (!metadata.color)
      throw new Error(`${metadata.label} has a fixed color treatment.`);
    if (
      value !== null &&
      (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value))
    )
      throw new TypeError("Choose a six-digit hex color.");

    return;
  }

  if (!["intensity", "motion", "speed"].includes(channel))
    throw new Error("Unknown effect channel.");
  if (!metadata[channel])
    throw new Error(`${metadata.label} has no adjustable ${channel}.`);
  if (
    !Number.isFinite(value) ||
    value < TEXT_FX_INTENSITY_MIN ||
    value > TEXT_FX_INTENSITY_MAX
  )
    throw new RangeError(
      `Effect values must be between ${TEXT_FX_INTENSITY_MIN} and ${TEXT_FX_INTENSITY_MAX}.`,
    );
}

export function create_text_stack() {
  let effects = Object.freeze([]);

  const locate = (name) => {
    const index = effects.findIndex((effect) => effect.name === name);

    if (index < 0) throw new Error("The effect is not in this stack.");

    return index;
  };

  const refusal = (name) => {
    if (!catalog.has(name)) return "Choose a supported text effect.";

    const conflict = effects.find((effect) =>
      text_fx_conflicts(name, effect.name),
    );

    if (!conflict) return null;
    if (conflict.name === name) return "That effect is already in the stack.";

    return `${catalog.get(name).label} cannot be combined with ${catalog.get(conflict.name).label}.`;
  };

  return {
    get effects() {
      return effects;
    },

    refusal,

    add(name) {
      const reason = refusal(name);

      if (reason) throw new Error(reason);

      const effect = Object.freeze({
        name,
        intensity: 1,
        motion: 1,
        speed: 1,
        color: null,
      });
      effects = Object.freeze([...effects, effect]);
    },

    remove(name) {
      const index = locate(name);
      effects = Object.freeze(effects.filter((_, at) => at !== index));
    },

    move(name, offset) {
      const index = locate(name);

      if (!Number.isInteger(offset))
        throw new RangeError("An effect move needs an integer offset.");

      const next = index + offset;

      if (next < 0 || next >= effects.length || offset === 0) return false;

      const reordered = [...effects];
      reordered.splice(index, 1);
      reordered.splice(next, 0, effects[index]);
      effects = Object.freeze(reordered);

      return true;
    },

    set(name, channel, value) {
      const index = locate(name);
      validate_setting(catalog.get(name), channel, value);

      if (effects[index][channel] === value) return;

      const updated = [...effects];
      updated[index] = Object.freeze({ ...effects[index], [channel]: value });
      effects = Object.freeze(updated);
    },

    html(text) {
      if (!effects.length) return `<span>${escape_html(String(text))}</span>`;

      const names = [];
      const effect_settings = {};

      for (const effect of effects) {
        const { name, intensity, motion, speed, color } = effect;
        const metadata = catalog.get(name);

        names.push(name);
        effect_settings[name] = {
          visual_intensity: metadata.intensity ? intensity : null,
          motion_intensity: metadata.motion ? motion : null,
          speed_intensity: metadata.speed ? speed : null,
          color: color === null ? null : { token: color, css: color },
        };
      }

      return build_text_fx_span_html(names, String(text), { effect_settings });
    },
  };
}
