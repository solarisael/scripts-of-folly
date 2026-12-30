import { TRANSITION_ACTION, TRANSITION_MODE, TRANSITION_PHASE } from "../engine/abi.generated.js";
import { engine } from "../engine/index.js";
import { burn_surfaces } from "./burn_surfaces.js";

const clamp01 = (value) => Math.min(1, Math.max(0, value));

// The paper burn of one document. The document engine owns the clock, the
// phase and the token of the current navigation. This controller draws what
// the engine asks for and never animates on its own.
//
// A beat is one token: { token, palette, swap, done, frame, released }.
// Only the active beat can draw, hide the canvas or commit the swap.
export function create_burn({ document, frames, emit, colors, cover_ms, reveal_ms, z_index, open_painter }) {
  const view = document.defaultView;
  const e = engine(document);
  const { api } = e;

  const surfaces = burn_surfaces(document, z_index, open_painter);
  const now = () => view.performance.now();
  let active;

  function frame(palette) {
    return {
      paper: palette.paper, ink: palette.ink,
      view_width: view.innerWidth, view_height: view.innerHeight,
      mode: api.transition_mode(), progress: api.transition_progress(),
      origin_x: api.transition_origin_x(), origin_y: api.transition_origin_y(),
      seed: api.transition_seed() >>> 0,
    };
  }

  // Settles the waiters of the active beat. The canvas stays as it is.
  function release() {
    if (!active) return;

    active.released = true;
    frames.cancelFrame(active.frame);

    active.swap.resolve();
    active.done.resolve();
    active = null;
  }

  function cancel() {
    if (!active) return;

    api.transition_cancel(active.token);
    release();
    surfaces.hide();
  }

  // The engine can retire a token without a call from here: device loss,
  // a page hide, an engine stop, or a document hidden during the reveal.
  function owns(beat) {
    if (beat !== active) return false;
    if (api.transition_phase() !== TRANSITION_PHASE.IDLE && api.transition_token() === beat.token) return true;

    cancel();
    return false;
  }

  const unsubscribe = e.on("transition", (name) => {
    if (name === "hide") cancel();
    else if (active) owns(active);
  });

  function tick(beat, time) {
    if (owns(beat)) advance(beat, api.transition_tick(beat.token, time));
  }

  function advance(beat, action) {
    if (action & TRANSITION_ACTION.HIDE) return cancel();
    if (!owns(beat)) return;

    try {
      if (action & TRANSITION_ACTION.DRAW) surfaces.draw(frame(beat.palette), beat);
      if (!owns(beat)) return;

      beat.painter = surfaces.name;

      if (action & TRANSITION_ACTION.SWAP) return beat.swap.resolve();
      // A held cover needs no frames. The swap commit starts them again.
      if (api.transition_phase() === TRANSITION_PHASE.HOLDING) return;

      beat.frame = frames.requestFrame((time) => tick(beat, time));
    } catch (error) {
      if (active === beat) cancel();

      console.warn("[folly] burn frame failed", error);
    }
  }

  function start(origin = [0.5, 0.35]) {
    try {
      const x = clamp01(origin[0]) * view.innerWidth;
      const y = clamp01(origin[1]) * view.innerHeight;
      const palette = active?.palette ?? colors();

      const token = api.transition_start(x, y, cover_ms, reveal_ms, now());
      if (!token) return cancel();

      // Release the old waiters, not the canvas. The engine keeps the cover.
      release();
      const beat = { token, palette, swap: Promise.withResolvers(), done: Promise.withResolvers() };

      active = beat;
      advance(beat, TRANSITION_ACTION.DRAW);

      if (beat === active) return beat;
    } catch (error) {
      cancel();

      console.warn("[folly] burn start failed", error);
    }
  }

  // `change` runs once in every outcome. A beat that lost the cover to a
  // newer one, or to the engine, runs it at once and draws nothing more.
  async function run(change, origin) {
    const beat = active && !active.running ? active : start(origin);
    if (!beat) return change();

    beat.running = true;
    const detail = () => ({ mode: "burn", painter: beat.painter });

    const action = api.transition_mark_ready(beat.token);
    emit("folly:transition-started", detail());

    try {
      if (!(action & TRANSITION_ACTION.SWAP)) await beat.swap.promise;

      await change();
      if (!owns(beat)) return;

      advance(beat, api.transition_commit_swap(beat.token, now()));
      await beat.done.promise;
    } finally {
      if (active === beat) cancel();

      emit("folly:transition-finished", detail());
    }
  }

  function dispose() {
    unsubscribe();
    cancel();
    surfaces.dispose();
  }

  return {
    run, cancel, dispose,
    lead(origin) { start(origin); },
    warm: () => surfaces.warm(() => ({ ...frame(colors()), mode: TRANSITION_MODE.COVER, progress: 0 })),
  };
}
