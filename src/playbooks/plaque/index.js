import { shader_module } from "../../webgl2/shader_module.js";
import { letters } from "../../window/index.js";
import { pointer_light } from "../../window/light.js";
import { cut_plaque } from "./forms.js";
import { FRAG } from "./glsl.generated.js";
import shader from "./wgsl.generated.js";

// Words carved into a slab of worn marble. Open it with open_window().
export const plaque = Object.freeze({
  name: "plaque",
  // Room for the shadow that the slab throws on the page.
  inset: [28, 30],
  pictures: {
    stone: new URL("./stone.webp", import.meta.url).href,
    ink: letters,
  },
  layers: [
    { kind: "plane", shader: shader_module(shader, { frag: FRAG }), blend: "replace" },
  ],
  // The carved letters are the text itself. Do not let them go soft.
  max_pixels: 2 ** 22,
  levels: [0, 1],
  values: cut_plaque,
  still: true,
  motion: pointer_light,
});
