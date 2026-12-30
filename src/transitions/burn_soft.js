// The 2D paper burn. It needs no GPU and no shader, so it draws the first
// click and the clicks after the GPU painter fails. The GPU painter shares
// the canvas fit and the edge sizes below.
export const RENDER_SCALE = 0.5;
export const RIM = 14;
export const RAGGED = 24;

export function canvas_fit(canvas, view) {
  const viewport = [1, 1];
  const size = [1, 1];

  const fit = ({ view_width, view_height }) => {
    const scale = Math.min(2, view.devicePixelRatio || 1) * RENDER_SCALE;

    viewport[0] = Math.max(1, view_width);
    viewport[1] = Math.max(1, view_height);

    size[0] = Math.max(1, Math.round(viewport[0] * scale));
    size[1] = Math.max(1, Math.round(viewport[1] * scale));

    if (canvas.width !== size[0]) canvas.width = size[0];
    if (canvas.height !== size[1]) canvas.height = size[1];

    return size;
  };

  return { fit, viewport };
}

export function output(canvas) {
  const context = canvas.getContext("2d");

  if (!context) throw new Error("The burn canvas needs a 2D context.");

  const clear = () => context.clearRect(0, 0, canvas.width, canvas.height);

  return { context, clear };
}

export const dark = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.5;

const reach = ([width, height], { origin_x, origin_y }) => Math.hypot(
  Math.max(origin_x, width - origin_x), Math.max(origin_y, height - origin_y),
);

function front(context, radius, origin_x, origin_y, seed) {
  let state = seed;

  context.beginPath();

  for (let i = 0; i < 192; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const angle = i * Math.PI / 96;
    const r = Math.max(0, radius + (state >>> 24) * (RAGGED / 255) - RAGGED / 2);
    const x = origin_x + Math.cos(angle) * r;
    const y = origin_y + Math.sin(angle) * r;

    if (i === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  }

  context.closePath();
}

export function create_soft_burn_painter(canvas, view) {
  const { context, clear } = output(canvas);
  const { fit, viewport } = canvas_fit(canvas, view);

  function draw(frame) {
    const [width, height] = fit(frame);
    const { mode, progress, paper, origin_x, origin_y, seed } = frame;

    clear();
    if (mode ? progress >= 1 : progress <= 0) return;

    const color = `rgb(${Math.round(paper[0] * 255)},${Math.round(paper[1] * 255)},${Math.round(paper[2] * 255)})`;
    context.fillStyle = color;

    if (mode ? progress <= 0 : progress >= 1) {
      context.fillRect(0, 0, width, height);
      return;
    }

    // Approximate the local burn at half erosion. Keep the grain fixed.
    const t = mode ? Math.max(0, Math.min(1, (progress - 0.15) / 0.75)) ** 2 : progress;
    const margin = RIM + RAGGED / 2;
    const radius = t * (reach(viewport, frame) + 2 * margin) - margin;

    if (mode) context.fillRect(0, 0, width, height);
    if (radius <= -RAGGED / 2) return;

    context.save();

    try {
      context.scale(width / viewport[0], height / viewport[1]);
      front(context, radius, origin_x, origin_y, seed);

      if (mode) context.globalCompositeOperation = "destination-out";
      context.fill();
      if (mode) context.globalCompositeOperation = "source-over";

      context.lineJoin = "round";
      context.strokeStyle = dark(paper) ? "#c8a96b" : "#a25e2a";
      context.lineWidth = 3;
      context.stroke();
    } finally {
      context.restore();
    }
  }

  return { kind: "2d", draw, clear, dispose() { if (canvas.width) canvas.width = 0; } };
}
