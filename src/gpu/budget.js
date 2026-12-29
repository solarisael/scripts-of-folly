// Active text effects and compositions share the GPU's frame time. Rust
// owns the adaptive ladder, timing, and item table. The host binds JS object
// identities to the table and exposes the last frame to the reader.
import { BUDGET_ACTION, BUDGET_LEVELS, BUDGET_SOURCE } from "../engine/abi.generated.js";
import { engine } from "../engine/index.js";
import { budget_items } from "./budget_items.js";

export const TEXT_FRAME_SHARE = 0.5;
export const EFFECT_SHARES = Object.freeze({
  aura: 2,
  veil: 2,
  drown: 2,
  cadence_oracular: 1.5,
  whisper: 1.5,
  sigil_pulse: 1.2,
});
const DEFAULT_SHARE = 1;
export const LEVELS = BUDGET_LEVELS;

// A client can skip any step except full quality.
export function accepted_levels(levels) {
  if (levels === undefined) return undefined;
  const accepted = Array.isArray(levels) ? [...levels] : [];

  if (accepted[0] !== 0 || !accepted.every((n, i) =>
    Number.isInteger(n) && n < LEVELS.length && (i === 0 || n > accepted[i - 1])))
    throw new RangeError(`Budget levels must increase from 0 through at most ${LEVELS.length - 1}.`);

  return Object.freeze(accepted);
}

export const effect_share = (names = [], shares = EFFECT_SHARES) =>
  names.length
    ? names.reduce((sum, name) => sum + (shares[name] ?? DEFAULT_SHARE), 0)
    : DEFAULT_SHARE;

const sources = {
  [BUDGET_SOURCE.GAPS]: "frame_gaps",
  [BUDGET_SOURCE.FENCES]: "fences",
  [BUDGET_SOURCE.STAMPS]: "timestamps",
};
const milliseconds = (value) => Number.isFinite(value) ? Math.round(value * 1e6) / 1e6 : null;

function settings({ frame_share = TEXT_FRAME_SHARE, shares = EFFECT_SHARES } = {}) {
  const weights = { ...shares };
  const share_of = (item) => item.share ?? effect_share(item.names, weights);

  function tune({ frame_share: next, shares: updates } = {}) {
    if (Number.isFinite(next) && next > 0) frame_share = Math.min(1, next);

    for (const [name, share] of Object.entries(updates ?? {})) {
      if (Number.isFinite(share) && share > 0) weights[name] = share;
    }
  }

  function report(source = null, fence_ms = null, frame_ms = 0, effects = []) {
    return {
      source, fence_ms, frame_share, shares: { ...weights },
      default_share: DEFAULT_SHARE, levels: LEVELS,
      frame_ms, page_ms: frame_ms * frame_share, effects,
    };
  }

  return { share_of, tune, report, get frame_share() { return frame_share; } };
}

export function native_budget(options) {
  const { tune, report } = settings(options);
  return { tune, report: () => report() };
}

// A blocked WASM module means no presentation, not a second JS policy.
function unavailable_budget(options) {
  const unavailable = () => false;

  return {
    ...native_budget(options), source: null, generation: null,
    level_of: () => LEVELS[0], due: unavailable, drawn: unavailable,

    backend_opened: unavailable, settle: unavailable, dispose: unavailable,
    timestamp_batch: unavailable, timestamp_failed: unavailable,
    finish_timestamps: unavailable, fence_failed: unavailable, fence_sample: unavailable,
  };
}

// Only the page owner may borrow the document's adaptive state. Supplying
// a document to a public budget selects its clock, not its GPU session.
export function create_frame_budget(options = {}) {
  return bind_budget(engine(), options);
}

export function create_page_budget(options) {
  return bind_budget(engine(options.doc), options);
}

function bind_budget(e, options) {
  if (e.stopped) return unavailable_budget(options);

  const { api } = e;
  const view = options.doc?.defaultView ?? globalThis;
  const clock = view.performance ?? globalThis.performance;
  const now = options.now ?? (() => clock.now());

  const tuning = settings(options);
  const table = budget_items(e);

  let items = [];
  let frame_ms = 0;

  let source;
  let generation;
  let disposed = false;

  // One source and generation per submission, even for many timestamp passes.
  function refresh() {
    generation = api.budget_generation() >>> 0;
    source = sources[api.budget_source()];
    table.clear_spans();
  }

  function clear_frame() {
    items = [];
    frame_ms = 0;
    refresh();
  }

  function transition() {
    const actions = api.budget_take_actions();

    if (actions & BUDGET_ACTION.CLEAR_ITEMS) table.clear_items();
    if (actions & BUDGET_ACTION.CLEAR_FRAME) clear_frame();
    if (e.stopped) disposed = true;
  }

  const unsubscribe = e.on("transition", transition);
  transition();
  if (generation === undefined) refresh();

  function timing_failed(kind) {
    if (disposed) return;
    api.budget_failed(kind);
    refresh();
  }

  function timestamp_batch(batch, stamp = generation) {
    if (disposed || source !== "timestamps" || stamp !== generation) return;

    table.samples(items, batch, stamp);
  }

  function settle(active, frame, gap = null) {
    if (disposed) return;

    table.settle(active, now(), frame, gap, tuning);
    frame_ms = frame;
    items = active;
    refresh();
  }

  function report() {
    if (disposed) return tuning.report();
    const result = tuning.report(source, milliseconds(api.budget_fence_cost()), frame_ms);
    let total = 0;

    for (const item of items) {
      const { id, level } = table.get(item);
      const share = tuning.share_of(item);
      total += share;
      result.effects.push({
        target: item.target, names: [...(item.names ?? [])], share, level,
        cost_ms: milliseconds(api.budget_cost(id)),
      });
    }

    for (const effect of result.effects) {
      effect.budget_ms = total > 0 ? result.page_ms * (effect.share / total) : 0;
    }
    return result;
  }

  return {
    get source() { return disposed ? null : source; },
    get generation() { return generation; },
    tune: tuning.tune,
    report, settle, timestamp_batch,
    backend_opened({ timestamps, fences }) {
      if (disposed) return;

      api.budget_open(Boolean(timestamps), Boolean(fences));
      table.clear_items();
      clear_frame();
    },
    timestamp_failed() { timing_failed(BUDGET_SOURCE.STAMPS); },
    fence_failed() { timing_failed(BUDGET_SOURCE.FENCES); },
    fence_sample(ms) {
      if (!disposed) api.budget_fence(ms);
    },
    finish_timestamps(gap) {
      if (disposed) return;
      api.budget_finish(gap);
      refresh();
    },
    level_of(item) {
      return disposed ? LEVELS[0] : LEVELS[table.get(item).level];
    },
    due(item, frame_time) {
      return !disposed && Boolean(api.budget_due(table.get(item).id, frame_time));
    },
    drawn(item, frame_time, frame, pixels, scale) {
      return !disposed && table.drawn(item, frame_time, frame, pixels, scale);
    },
    dispose() {
      unsubscribe();
      if (disposed) return;

      disposed = true;
      api.budget_dispose();
      clear_frame();
    },
  };
}
