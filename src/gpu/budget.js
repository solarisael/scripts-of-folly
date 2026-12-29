// Frame budget for one page. Active text effects and compositions share
// each frame on the GPU. Each item gets a part of that time in
// proportion to its share. An effect that costs more than its part steps
// down: first a lower render scale, then a lower frame rate, then a still.
// It steps up again when the next level up fits well inside its part.
//
// Timestamps measure individual passes. A fence measures the submission as
// a whole. Neither a fence nor a missed frame identifies an individual pass.

import { engine } from "../engine/index.js";

// The part of each frame that all text effects together may use.
export const TEXT_FRAME_SHARE = 0.5;

// The share of each effect, relative to 1. Expensive effects (many noise
// octaves or blur taps) get a larger share. A stacked effect adds the shares
// of its layers.
export const EFFECT_SHARES = Object.freeze({
  aura: 2,
  veil: 2,
  drown: 2,
  cadence_oracular: 1.5,
  whisper: 1.5,
  sigil_pulse: 1.2,
});
const DEFAULT_SHARE = 1;

// The levels, cheapest last: render scale, and the fraction of frames drawn.
// A rate of 0 is a still: the effect draws once and keeps that picture.
export const LEVELS = Object.freeze([
  { scale: 1, rate: 1 },
  { scale: 0.75, rate: 1 },
  { scale: 0.5, rate: 1 },
  { scale: 0.5, rate: 1 / 2 },
  { scale: 0.5, rate: 1 / 4 },
  { scale: 0.5, rate: 0 },
]);

// Numbers are indices into the public ladder; a client can skip any step
// except full quality. Copy the declaration once, outside the frame loop.
export function accepted_levels(levels) {
  if (levels === undefined) return undefined;
  const accepted = Array.isArray(levels) ? [...levels] : [];
  if (accepted[0] !== 0 || !accepted.every((n, i) =>
    Number.isInteger(n) && n < LEVELS.length && (i === 0 || n > accepted[i - 1])))
    throw new RangeError("Budget levels must increase from 0 through at most 5.");
  return Object.freeze(accepted);
}

export const effect_share = (names = [], shares = EFFECT_SHARES) =>
  names.length
    ? names.reduce((sum, name) => sum + (shares[name] ?? DEFAULT_SHARE), 0)
    : DEFAULT_SHARE;

const floats = new Float32Array(1);
const words = new Uint32Array(floats.buffer);
function bits(value) {
  floats[0] = value;
  return words[0];
}

function milliseconds(word) {
  words[0] = word;
  return Number.isFinite(floats[0]) ? Math.round(floats[0] * 1e6) / 1e6 : null;
}

const sources = ["frame_gaps", "fences", "timestamps"];

export function create_frame_budget({
  doc,
  now = () => performance.now(),
  frame_share = TEXT_FRAME_SHARE,
  shares = EFFECT_SHARES,
} = {}) {
  let states = new WeakMap();
  let text_by_target = new WeakMap();
  const tuning = { frame_share, shares: { ...shares } };
  let last = { items: [], frame_ms: 0 };
  const e = engine(doc);
  if (doc) e.step(168);
  const spans = new Map();
  const share_of = (item) => item.share ?? effect_share(item.names, tuning.shares);

  function state_of(item) {
    let state = states.get(item);
    if (state) return state;

    const names = item.kind === "text" ? item.names : undefined;
    const prior = names && text_by_target.get(item.target);
    const same = prior && names.length === prior.names.length &&
      names.every((name, i) => name === prior.names[i]);

    state = {
      names, flags: same ? prior.flags & 7 : 0, since: 0, cost: bits(NaN),
      mask: item.levels?.reduce((mask, level) => mask | (1 << level), 0) ?? 63,
      pixels: 1, scale: NaN, time: 0, frame: 0,
    };

    states.set(item, state);
    if (names) text_by_target.set(item.target, state);
    return state;
  }

  function clear_holds() {
    for (const item of last.items) state_of(item).flags &= 15;
  }

  function timing_failed(source) {
    if (!e.step(156, source)) return;
    spans.clear();
    clear_holds();
  }

  function finish_timestamps(gap) {
    const action = e.step(154, bits(gap));
    if (action === 2) clear_holds();

    if (action === 1) {
      for (const item of last.items) {
        const ms = spans.get(item.handle?.span_name);
        if (ms === undefined) continue;
        const state = state_of(item);
        state.cost = e.step(158, bits(ms), bits(state.scale), state.cost);
      }
    }
    spans.clear();
  }

  function load(item) {
    const state = state_of(item);
    e.step(160, state.flags, state.mask, bits(share_of(item)), state.cost);
    return state;
  }

  return {
    finish_timestamps,
    dispose() {
      spans.clear();
      last = { items: [], frame_ms: 0 };
      e.step(168);
    },
    get source() { return sources[e.step(151)]; },
    get generation() { return e.step(152); },

    backend_opened({ timestamps, fences }) {
      states = new WeakMap();
      text_by_target = new WeakMap();
      last = { items: [], frame_ms: 0 };

      spans.clear();
      e.step(150, +timestamps, +fences);
    },

    timestamp_failed() { timing_failed(2); },
    fence_failed() { timing_failed(1); },

    fence_sample(ms) { e.step(155, bits(ms)); },

    timestamp_batch(batch, generation = e.step(152)) {
      for (const [name, ms] of Object.entries(batch)) {
        if (!e.step(153, generation, bits(ms))) continue;
        const slash = name.indexOf("/");
        const key = slash < 0 ? name : name.slice(0, slash);
        spans.set(key, (spans.get(key) ?? 0) + ms);
      }
    },

    level_of: (item) => LEVELS[state_of(item).flags & 7],

    // Sets the part of each frame for all text effects (0 to 1), and the
    // share of named effects. A share of an unnamed effect stays as it is.
    tune({ frame_share: next_frame_share, shares: next_shares } = {}) {
      if (Number.isFinite(next_frame_share) && next_frame_share > 0)
        tuning.frame_share = Math.min(1, next_frame_share);
      for (const [name, share] of Object.entries(next_shares ?? {})) {
        if (Number.isFinite(share) && share > 0) tuning.shares[name] = share;
      }
    },

    // The tuning in use, and each effect of the last settle: its names,
    // level, checked per-pass cost (if available), and share of the frame.
    report() {
      const page_ms = last.frame_ms * tuning.frame_share;
      let total_share = 0;
      for (const item of last.items) total_share += share_of(item);
      return {
        source: sources[e.step(151)],
        fence_ms: milliseconds(e.step(157)),
        frame_share: tuning.frame_share,
        shares: { ...tuning.shares },
        default_share: DEFAULT_SHARE,
        levels: LEVELS,
        frame_ms: last.frame_ms,
        page_ms,
        effects: last.items.map((item) => {
          const state = state_of(item);
          const share = share_of(item);
          return {
            target: item.target,
            names: [...(item.names ?? [])],
            share,
            budget_ms: total_share ? (page_ms * share) / total_share : 0,
            level: state.flags & 7,
            cost_ms: milliseconds(e.step(164, state.flags, state.cost)),
          };
        }),
      };
    },

    // True when the effect should draw on this frame. At full rate the
    // runtime's own frame pacing decides, so the budget never gates it.
    due(item, frame_time) {
      const state = state_of(item);
      return Boolean(e.step(165, state.flags, bits(frame_time - state.time), bits(state.frame)));
    },

    drawn(item, frame_time, frame_ms, pixels, scale) {
      const state = state_of(item);
      state.flags = e.step(166, state.flags);
      if (pixels !== state.pixels) state.cost = e.step(167, state.cost, bits(pixels), bits(state.pixels));

      state.pixels = pixels;
      state.scale = scale;
      state.time = frame_time;
      state.frame = frame_ms;
    },

    settle(items, frame_ms, gap = null) {
      finish_timestamps(gap);
      last = { items, frame_ms };

      if (!e.step(159, bits(gap), bits(frame_ms), bits(frame_ms * tuning.frame_share), now())) return;

      let id = 0;
      for (const item of items) e.step(161, ++id, bits(load(item).pixels));

      id = 0;
      for (const item of items) {
        const state = load(item);
        state.flags = e.step(162, ++id, state.since);
        state.since = e.step(163);
      }
    },
  };
}
