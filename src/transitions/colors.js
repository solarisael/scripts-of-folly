import { dark } from "./burn_soft.js";

function sampler(doc) {
  const canvas = doc.createElement("canvas");

  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });

  if (!context) return () => undefined;

  // A transparent sample must replace the previous pixel, not blend over it.
  context.globalCompositeOperation = "copy";

  return (color) => {
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);

    const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data;

    if (alpha) return [r / 255, g / 255, b / 255, 1];
  };
}

const gray = (v) => [v, v, v, 1];

function canvas_paper(view, scheme) {
  const night = scheme?.includes("dark") &&
    (!scheme.includes("light") || view.matchMedia("(prefers-color-scheme: dark)").matches);

  return gray(night ? 18 / 255 : 1);
}

export function colors_of(element) {
  const { ownerDocument: doc } = element;
  const { defaultView: view, documentElement: root } = doc;

  const style = view.getComputedStyle(element);
  const root_style = view.getComputedStyle(root);
  const sample = sampler(doc);

  const paper = sample(style.backgroundColor) ?? sample(root_style.backgroundColor) ??
    canvas_paper(view, root_style.colorScheme);
  const ink = sample(style.color) ?? gray(dark(paper) ? 1 : 0);

  return { paper, ink };
}
