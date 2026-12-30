import assert from "node:assert/strict";

export const round = (value) => Number(value.toFixed(4));

// Count native transfers separately: the final RGBA32F row may be padded.
export function geometry(state, backend, nodes = 10000, edges = 5000) {
  const { stats, planes } = state;

  assert.equal(state.backend, backend);
  assert.equal(state.leases, 1);
  assert.deepEqual([stats.nodes, stats.edges], [nodes, edges]);

  assert.deepEqual(planes.slice(-2).sort((a, b) => a - b), [edges * 32, nodes * 48]);

  assert.equal(stats.bytes, planes.reduce((sum, bytes) => sum + bytes, 0));
  assert.equal(stats.uploads, planes.length);
  assert.equal(state.transfers, planes.length, "Expected one driver transfer per dirty plane");

  assert(state.resources.length > 0 && state.frames > 0 && state.submits > 0 && state.uploads > 0);
  assert(state.bytes >= stats.bytes, `Only ${state.bytes} driver bytes for ${stats.bytes} data bytes`);
}

export function unchanged(before, after, label) {
  for (const key of ["bytes", "transfers"])
    assert.equal(after[key] - before[key], 0, `${label}: driver ${key}`);

  for (const key of ["packs", "pack_ms", "bytes", "uploads", "nodes", "edges"])
    assert.equal(after.stats[key] - before.stats[key], 0, `${label}: atlas ${key}`);
}

export function timings({ dates, submitted, cpu, frames, draws, submits }) {
  assert(frames >= 30 && submits >= frames, `Only ${frames} frames, ${submits} submits`);
  assert.equal(draws, frames * 2);

  assert.equal(frames, dates.length);
  assert.equal(frames, submitted.length);
  assert.equal(frames, cpu.length);

  const elapsed_ms = submitted.at(-1) - submitted[0];
  const gaps = submitted.slice(1).map((time, i) => time - submitted[i]);

  assert(elapsed_ms >= 1500, `Only ${elapsed_ms}ms of sustained orbit`);
  assert(gaps.every(gap => gap > 0));
  assert(dates.every((time, i) => Number.isFinite(time) && (!i || time > dates[i - 1])));

  gaps.sort((a, b) => a - b);
  cpu.sort((a, b) => a - b);
  const percentile = (values, p) => round(values[Math.ceil(values.length * p) - 1]);

  return {
    frames, draws, submits, elapsed_ms: round(elapsed_ms), submitted_fps: round(1000 * (frames - 1) / elapsed_ms),
    median_frame_gap_ms: percentile(gaps, 0.5), p95_frame_gap_ms: percentile(gaps, 0.95),
    p99_frame_gap_ms: percentile(gaps, 0.99), median_encode_submit_ms: percentile(cpu, 0.5),
    p95_encode_submit_ms: percentile(cpu, 0.95),
  };
}

export function difference(a, b) {
  assert.equal(a.length, b.length);
  let changed = 0, visible = 0, sum = 0;

  for (let i = 0; i < a.length; i += 4) {
    const delta = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);

    if (delta || a[i + 3] !== b[i + 3]) changed++;
    if (delta > 60) visible++;
    sum += delta;
  }

  return { changed, visible, mean: round(sum / (3 * a.length / 4)) };
}

export function check_spans(image, name) {
  const stroke = (x, y) => image[(y * 960 + x) * 4 + 2] > 45;

  // Slopes ±0.1 reach the last column. A truncated chord still paints
  // most of the line, but misses one of these two pixels.
  for (const y of [272, 367]) assert(stroke(959, y), `${name}: truncated edge at y=${y}`);
  assert(!stroke(959, 320), `${name}: unexpected horizontal extension`);

  // A 10px round cap survives even when the visible segment is subpixel.
  assert(stroke(480, 323), `${name}: near-plane cap lost`);

  // At depth 1e5 the near plane cuts at 640 * 99 * 100 / 1e5 = 63.36px.
  if (name === "span_10000") assert(stroke(543, 320), "Near-plane stroke cut short");
  assert(!stroke(555, 320), `${name}: stroke crossed the near plane`);
}

// These probes use analytically known screen positions, not the engine's
// projection or its hit results. The oblique stroke crosses the eye plane.
export function precision(plain, selected) {
  const index = (x, y) => (y * 960 + x) * 4;
  const stroke = (x, y) => plain[index(x, y) + 2] > 45;

  for (const x of [2, 480, 957]) assert(stroke(x, 320), `Offscreen endpoints lost at ${x}`);
  for (const x of [640, 720, 792]) assert(stroke(x, x - 160), `Eye crossing lost at ${x}`);
  assert(!stroke(544, 384), "Eye crossing extended behind its visible endpoint");

  for (const x of [352, 480, 608]) {
    const i = index(x, 192);
    assert(plain[i + 1] > 220 && plain[i] < 160 && plain[i + 2] < 130, `Sight missing at ${x}`);

    if (x !== 608) {
      const end = index(x + 18, 192);
      assert(plain.subarray(i, end).equals(selected.subarray(i, end)), `ID alias at ${x}`);
    }
  }

  const ring = index(622, 192);
  assert(selected[ring] > 200 && selected[ring + 1] > 150 && selected[ring + 2] < 130, "No gold selection");
}
