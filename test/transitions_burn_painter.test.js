import { expect, test } from "bun:test";
import { create_soft_burn_painter } from "../src/transitions/burn_soft.js";

const frame = {
  origin_x: 0, origin_y: 0, seed: 0x98132eef, view_width: 640, view_height: 480,
  paper: [23 / 255, 20 / 255, 21 / 255, 1], ink: [1, 1, 1, 1],
};

function fixture() {
  const calls = [], points = [];
  const context = {
    clearRect(...args) { calls.push(["clear", ...args]); },
    fillRect(...args) { calls.push(["paper", this.fillStyle, ...args]); },
    save() {}, restore() {}, scale() {}, beginPath() {}, closePath() {},
    moveTo(x, y) { points.push([x, y]); },
    lineTo(x, y) { points.push([x, y]); },
    fill() { calls.push(["fill", this.globalCompositeOperation]); },
    stroke() { calls.push(["stroke", this.strokeStyle]); },
  };
  const canvas = { getContext: (kind) => kind === "2d" && context };
  const view = { devicePixelRatio: 1 };
  const painter = create_soft_burn_painter(canvas, view);
  return { calls, points, canvas, view, painter };
}

test("burn endpoints replace the entire frame with exact paper or transparency", () => {
  const { painter, calls } = fixture();
  const clear = ["clear", 0, 0, 320, 240];
  const paper = ["paper", "rgb(23,20,21)", 0, 0, 320, 240];
  for (const [mode, progress] of [[0, 1], [0, 0], [1, 0], [1, 1]]) {
    painter.draw({ ...frame, mode, progress });
    expect(calls.splice(0)).toEqual(mode === progress ? [clear] : [clear, paper]);
  }
});

test("clear uses the resized backing store, not the current display ratio", () => {
  const { painter, canvas, calls, view } = fixture();
  painter.draw({ ...frame, mode: 0, progress: 1 });
  expect([canvas.width, canvas.height]).toEqual([320, 240]);
  view.devicePixelRatio = 2;
  painter.draw({ ...frame, view_width: 751, mode: 0, progress: 1 });
  expect([canvas.width, canvas.height]).toEqual([751, 480]);
  view.devicePixelRatio = 1;
  painter.clear();
  expect(calls.at(-1)).toEqual(["clear", 0, 0, 751, 480]);
});

test("the ragged front follows the click and cuts a hole only on reveal", () => {
  for (const mode of [0, 1]) {
    const { painter, points, calls } = fixture();
    painter.draw({ ...frame, mode, progress: 0.5 });
    // The opposite corner is 800 px away. Cover travels linearly.
    const radii = points.map(([x, y]) => Math.hypot(x, y));
    expect(Math.min(...radii)).toBeGreaterThan(mode ? 140 : 387);
    expect(Math.max(...radii)).toBeLessThan(mode ? 180 : 413);
    expect(Math.max(...radii) - Math.min(...radii)).toBeGreaterThan(15);
    expect(calls.at(-2)).toEqual(["fill", mode ? "destination-out" : undefined]);
    expect(calls.at(-1)).toEqual(["stroke", "#c8a96b"]);
  }
});
