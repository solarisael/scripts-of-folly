import { EFFECT_SLOTS } from "./effect_slots.js";

// A key names a program, not an instance or a stack permutation. The only
// block slot, skill_popup, draws a panel. Fixed typography has no GPU slot.
export const TEXT_PROGRAMS = Object.freeze([
  "general",
  ...Object.keys(EFFECT_SLOTS).filter((name) => name !== "skill_popup"),
  "panel",
  "transition",
  "water",
]);
