// The order in which a text program runs its stages. This is the only place
// that decides it: ./wgsl.js holds the code of each stage and builds every
// program from these lists. A stack keeps this order, whatever order the author
// wrote. Slot order (./effect_slots.js) is something else.
//
// The name before a colon is the effect. An effect with several stages lists
// each one, because other effects paint between them.

// Moves the letters, before any ink is read.
export const MOTION_ORDER = Object.freeze([
  "wiggle",
  "float",
  "shake",
  "glitch",
  "sigil_pulse",
]);

// Paints. "sample", "alpha" and "composite" belong to no effect: they run in
// every program.
export const PAINT_ORDER = Object.freeze([
  "drown:motion",
  "sample",
  "shadow",
  "rift:plume",
  "glow",
  "neon",
  "chroma",
  "rift:core",
  "gradient",
  "rainbow",
  "blur",
  "aura",
  "etch",
  "whisper",
  "sigil_pulse",
  "veil",
  "cadence_oracular",
  "drown",
  "glitch",
  "alpha",
  "flicker",
  "composite",
  "panel",
]);
