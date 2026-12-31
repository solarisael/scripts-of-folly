// The public GPU entry: the text runtime, the frame pacer and the memory
// governor. Import the two small modules alone from "scripts-of-folly/gpu/frame-pacer"
// and "scripts-of-folly/gpu/vram".
export * from "./runtime.js";
export { create_breath, create_frame_pacer } from "./frame_pacer.js";
export { create_vram_governor, VRAM_PRESSURE, VRAM_TIER } from "./vram.js";
