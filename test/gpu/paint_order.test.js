import { expect, test } from "bun:test";
import { EFFECT_SLOTS } from "../../src/gpu/effect_slots.js";
import general from "../../src/gpu/wgsl.generated.js";

// The order is part of how published stacks look. A change to this list changes
// every page that already uses a stack.
const MOTION = ["wiggle", "float", "shake", "glitch", "sigil_pulse"];
const PAINT = [
  "drown", "(sample)", "shadow", "rift", "glow", "neon", "chroma", "rift",
  "gradient", "rainbow", "blur", "aura", "etch", "whisper", "sigil_pulse",
  "veil", "cadence_oracular", "drown", "glitch", "(alpha)", "flicker",
  "(composite)", "skill_popup",
];

const STEP =
  /effect_active\((?:\w*__)?(\w+?)(?:u|_slot)\)|= (?:\w*__)?(sample)_ink\(|var core_(alpha) =|var output = (?:\w*__)?(over)_straight\(/g;
const slot_names = Object.fromEntries(
  Object.entries(EFFECT_SLOTS).map(([name, slot]) => [slot, name]),
);

// Reads the order from the shader that pages load, not from the table.
const shipped_order = (name) => {
  const start = general.wgsl.search(new RegExp(`fn (?:\\w*__)?${name}\\(`));
  const body = general.wgsl.slice(start, general.wgsl.indexOf("\n}", start));

  return Array.from(body.matchAll(STEP), ([, effect, sample, alpha, over]) => {
    if (sample || alpha) return `(${sample ?? alpha})`;
    if (over) return "(composite)";

    return slot_names[effect] ?? effect;
  });
};

test("a stack paints in the published order", () => {
  expect(shipped_order("text_motion")).toEqual(MOTION);
  expect(shipped_order("fs_main")).toEqual(PAINT);
});

test("every effect slot has a stage in the shipped shader", () => {
  const stages = new Set([...shipped_order("text_motion"), ...shipped_order("fs_main")]);

  expect(Object.keys(EFFECT_SLOTS).filter((name) => !stages.has(name))).toEqual([]);
});
