import { TRANSITION_MODE } from "../engine/abi.generated.js";

// The 2D paper burn. It needs no GPU and no shader, so it draws the first
// click and the clicks after the GPU painter fails. The GPU painter shares
// the canvas fit, the edge sizes and the direct burn front below.
export const RENDER_SCALE = 0.5;

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

// The glowing rim and the ragged edge grow with the short side of the
// viewport, in CSS pixels. A fixed edge is a thin line on a large screen.
export function edge_sizes(view_width, view_height) {
  const short = Math.min(view_width, view_height);

  return { rim: clamp(short * 0.024, 18, 44), ragged: clamp(short * 0.055, 36, 96) };
}

// The front of a direct burn (TRANSITION_MODE.THROUGH) is a closed curve
// around the origin: a circle plus two sine lobes. paper_burn.wgsl draws
// its glowing band on this curve, and `through_clip` cuts the old page
// along it, so the two must use the same numbers.
//
// The shader text ships to the reader, so its notes are here. It gets the
// lobes as sin(n * angle + phase) from powers of the unit direction, with
// products only: z^3 and z^5 for z = cos(angle) + i sin(angle). The band
// has nothing on either side of it. The old page is under its outer part,
// where scorch creeps over it, and the new page is under its inner part,
// where embers flake off. The core of the band is opaque, so it hides the
// cut. Inside the core the hot line wanders with the stains, so the smooth
// cut looks like torn, burning paper.
const LOBES = [[3, 0.6], [5, 0.4]];
const TAU = Math.PI * 2;

// Each lobe turns by one byte of the seed.
export const lobe_phase = (seed, i) => ((seed >>> (8 * i)) & 255) * (TAU / 256);

// Returns the radius of the front at an angle, in CSS pixels. The lobes grow
// with the circle, so the front opens in every direction at once. A radius
// of zero or less means that the burn has not started.
export function through_front(frame) {
  const { seed } = frame;
  const { rim, ragged } = edge_sizes(frame.view_width, frame.view_height);

  const margin = 0.5 * ragged + 3 * rim;
  const radius = frame.progress * (reach(frame) + 2 * margin) - margin;
  const wobble_amp = 0.5 * ragged * clamp(radius / (1.5 * ragged), 0, 1);

  return (angle) => {
    let wobble = 0;
    for (let i = 0; i < LOBES.length; i++) wobble += LOBES[i][1] * Math.sin(angle * LOBES[i][0] + lobe_phase(seed, i));

    return radius + wobble_amp * wobble;
  };
}

const POINTS = 96;

// A clip-path that removes the burned part of an element. `left` and `top`
// are the viewport position of the element. The path keeps the viewport
// and cuts the hole out of it with the even-odd rule.
export function through_clip(frame, left = 0, top = 0) {
  const front = through_front(frame);
  if (front(0) <= 0) return "none";

  const x = frame.origin_x - left, y = frame.origin_y - top;
  let hole = "";

  for (let i = 0; i <= POINTS; i++) {
    const angle = (i % POINTS) * (TAU / POINTS);
    const r = front(angle);

    hole += `,${(x + Math.cos(angle) * r).toFixed(1)}px ${(y + Math.sin(angle) * r).toFixed(1)}px`;
  }

  const l = -left, t = -top, r = frame.view_width - left, b = frame.view_height - top;

  return `polygon(evenodd,${l}px ${t}px,${r}px ${t}px,${r}px ${b}px,${l}px ${b}px,${l}px ${t}px${hole})`;
}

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

// The distance from the origin to the farthest corner of the viewport.
function reach({ view_width, view_height, origin_x, origin_y }) {
  return Math.hypot(
    Math.max(origin_x, Math.max(1, view_width) - origin_x), Math.max(origin_y, Math.max(1, view_height) - origin_y),
  );
}

const GOLD = { true: ["#6b1c08", "#edb54c", "#fff0bd"], false: ["#33190d", "#b86b26", "#f5bd61"] };

const mix_rgb = (a, b, t) => `rgb(${[0, 1, 2].map(i => Math.round(clamp(a[i] + (b[i] - a[i]) * t, 0, 1) * 255)).join(",")})`;

function ember_colors(frame) {
  const night = dark(frame.paper);
  if (frame.ember !== "ink") return GOLD[night];

  const { paper: p, ink: k } = frame;
  return night
    ? [mix_rgb(p, k, 0.54), mix_rgb(k, k, 0), mix_rgb(k, [0.98, 0.96, 0.91], 0.72)]
    : [mix_rgb(k, p, 0.22), mix_rgb(k, k, 0), mix_rgb([0, 0, 0], k, 0.55)];
}

function front(context, radius, origin_x, origin_y, seed, ragged) {
  let state = seed;

  context.beginPath();

  for (let i = 0; i < 192; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const angle = i * Math.PI / 96;
    const r = Math.max(0, radius + (state >>> 24) * (ragged / 255) - ragged / 2);
    const x = origin_x + Math.cos(angle) * r;
    const y = origin_y + Math.sin(angle) * r;

    if (i === 0) context.moveTo(x, y);
    else context.lineTo(x, y);
  }

  context.closePath();
}

function outline(context, { origin_x, origin_y }, front) {
  context.beginPath();

  for (let i = 0; i < POINTS; i++) {
    const angle = i * (TAU / POINTS);
    const r = front(angle);

    context.lineTo(origin_x + Math.cos(angle) * r, origin_y + Math.sin(angle) * r);
  }

  context.closePath();
}

// The band of a direct burn: soot, gold and a hot line on the front.
const BAND = [1.6, 0.7, 0.22];

function through(context, frame, rim, colors) {
  const front = through_front(frame);
  const radius = front(0);

  // Before the front opens, only the outer half of each line is past the
  // origin. It grows from nothing to the round dot of a line at radius 0.
  if (radius <= 0) {
    BAND.forEach((width, i) => {
      const spot = 0.5 * rim * width + radius;
      if (spot <= 0) return;

      outline(context, frame, () => spot);
      context.fillStyle = colors[i];
      context.fill();
    });

    return;
  }

  outline(context, frame, front);
  context.lineJoin = "round";

  BAND.forEach((width, i) => {
    context.strokeStyle = colors[i];
    context.lineWidth = rim * width;
    context.stroke();
  });
}

export function create_soft_burn_painter(canvas, view) {
  const { context, clear } = output(canvas);
  const { fit, viewport } = canvas_fit(canvas, view);

  function draw(frame) {
    const [width, height] = fit(frame);
    const { mode, progress, paper, origin_x, origin_y, seed } = frame;

    const { rim, ragged } = edge_sizes(viewport[0], viewport[1]);
    const colors = ember_colors(frame);

    clear();

    if (mode === TRANSITION_MODE.THROUGH) {
      if (progress <= 0 || progress >= 1) return;

      context.save();

      try {
        context.scale(width / viewport[0], height / viewport[1]);
        through(context, frame, rim, colors);
      } finally {
        context.restore();
      }

      return;
    }

    if (mode ? progress >= 1 : progress <= 0) return;

    const color = `rgb(${Math.round(paper[0] * 255)},${Math.round(paper[1] * 255)},${Math.round(paper[2] * 255)})`;
    context.fillStyle = color;

    if (mode ? progress <= 0 : progress >= 1) {
      context.fillRect(0, 0, width, height);
      return;
    }

    // Approximate the local burn at half erosion. Keep the grain fixed.
    const t = mode ? Math.max(0, Math.min(1, (progress - 0.15) / 0.75)) ** 2 : progress;
    const margin = rim + ragged / 2;
    const radius = t * (reach(frame) + 2 * margin) - margin;

    if (mode) context.fillRect(0, 0, width, height);
    if (radius <= -ragged / 2) return;

    context.save();

    try {
      context.scale(width / viewport[0], height / viewport[1]);
      front(context, radius, origin_x, origin_y, seed, ragged);

      if (mode) context.globalCompositeOperation = "destination-out";
      context.fill();
      if (mode) context.globalCompositeOperation = "source-over";

      context.lineJoin = "round";
      context.strokeStyle = colors[1];
      context.lineWidth = Math.max(3, rim * 0.22);
      context.stroke();
    } finally {
      context.restore();
    }
  }

  return { kind: "2d", draw, clear, dispose() { if (canvas.width) canvas.width = 0; } };
}
