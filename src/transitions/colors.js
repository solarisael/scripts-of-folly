import { dark } from "./burn_soft.js";

// The paper is what the reader sees behind `element`: its background over
// the root background over the browser canvas. The ink is its text colour.
export function colors_of(element) {
  const doc = element.ownerDocument;
  const { defaultView: view, documentElement: root } = doc;
  const canvas = doc.createElement("canvas");

  canvas.width = 3;
  canvas.height = 1;
  const context = canvas.getContext("2d");

  if (!context) return { paper: [1, 1, 1, 1], ink: [0, 0, 0, 1] };

  const paint = (color, x = 0) => {
    if (!color) return;

    // The canvas ignores an invalid colour and would keep the last one.
    context.fillStyle = "#0000";
    context.fillStyle = color;

    context.fillRect(x, 0, 2, 1);
  };

  let style = view.getComputedStyle(root);
  const scheme = style.colorScheme;

  const night = /dark/.test(scheme) &&
    (!/light/.test(scheme) || view.matchMedia?.("(prefers-color-scheme: dark)")?.matches);

  paint(night ? "#121212" : "#fff");
  paint(style.backgroundColor);

  if (element !== root) {
    style = view.getComputedStyle(element);

    paint(style.backgroundColor);
  }

  // The overlap shows ink on paper. The last pixel preserves ink alpha.
  paint(style.color, 1);

  const data = context.getImageData(0, 0, 3, 1).data;
  const rgb = i => [data[i] / 255, data[i + 1] / 255, data[i + 2] / 255, 1];
  const paper = rgb(0);

  return { paper, ink: data[11] ? rgb(4) : dark(paper) ? [1, 1, 1, 1] : [0, 0, 0, 1] };
}
