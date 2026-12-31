import { TRANSITION_ACTION, TRANSITION_MODE, TRANSITION_PHASE } from "../engine/abi.generated.js";
import { engine } from "../engine/index.js";
import { through_clip } from "./burn_soft.js";
import { burn_surfaces } from "./burn_surfaces.js";

const clamp01 = (value) => Math.min(1, Math.max(0, value));

// The paper burn of one document. The document engine owns the clock, the
// phase and the token of the current navigation. This controller draws what
// the engine asks for and never animates on its own.
//
// A beat is one token: { token, palette, swap, done, frame, released }.
// Only the active beat can draw, hide the canvas or commit the swap.
//
// A direct beat also has `layers`: { begin(), frame(frame), done() }. The
// host keeps the old page over the new one from `begin` to `done`.
export function create_burn({
  document, frames, emit, colors, cover_ms, reveal_ms, through_ms, z_index, open_burn_painter, on_start, burn_chrome,
}) {
  const view = document.defaultView;
  const e = engine(document);
  const { api } = e;

  // A host that burns its chrome can have an open modal dialog in it.
  const top_layer = z_index >= 70 || Boolean(burn_chrome);
  const surfaces = burn_surfaces(document, z_index, open_burn_painter, top_layer);

  const now = () => view.performance.now();
  let active, waiting;

  function frame(palette) {
    return {
      paper: palette.paper, ink: palette.ink,
      ...(palette.ember ? { ember: palette.ember } : null),
      view_width: view.innerWidth, view_height: view.innerHeight,
      mode: api.transition_mode(), progress: api.transition_progress(),
      origin_x: api.transition_origin_x(), origin_y: api.transition_origin_y(),
      seed: api.transition_seed() >>> 0,
    };
  }

  // Settles the waiters of the active beat. The canvas stays as it is.
  function release() {
    if (!active) return;

    const beat = active;
    active = null;

    beat.released = true;
    frames.cancelFrame(beat.frame);

    beat.swap.resolve();
    beat.done.resolve();

    if (beat.layers) settle(beat.layers);
  }

  // The old page of a direct burn leaves the screen exactly once.
  function settle(layers) {
    if (layers.settled) return;
    layers.settled = true;

    try {
      burn_chrome?.(null);
    } finally {
      layers.done();
    }
  }

  function cancel() {
    const layers = waiting?.layers;
    waiting = null;

    if (layers) settle(layers);
    if (!active) return;

    api.transition_cancel(active.token);
    try { release(); }
    finally { surfaces.hide(); }
  }

  // The engine can retire a token without a call from here: device loss,
  // a page hide, an engine stop or a hidden document.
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
      if (action & TRANSITION_ACTION.DRAW) draw(beat);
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

  function draw(beat) {
    const picture = frame(beat.palette);

    surfaces.draw(picture, beat);
    if (!beat.layers || beat.released) return;

    // The canvas and the cut of the old page change in the same frame.
    beat.layers.frame(picture);
    burn_chrome?.({ ...picture, clip: (left, top) => through_clip(picture, left, top) });
  }

  function start(origin = [0.5, 0.35], layers) {
    try {
      // A direct burn has no paper to continue, and one that still waits for
      // its change must not start over this beat.
      if (waiting || active?.layers) cancel();

      const x = clamp01(origin[0]) * view.innerWidth;
      const y = clamp01(origin[1]) * view.innerHeight;
      const palette = (!layers && active?.palette) || colors();

      const token = layers
        ? api.transition_start_reveal(x, y, through_ms, now())
        : api.transition_start(x, y, cover_ms, reveal_ms, now());
      if (!token) return cancel();

      // Release the old waiters, not the canvas. The engine keeps the cover.
      release();
      const beat = { token, palette, layers, swap: Promise.withResolvers(), done: Promise.withResolvers() };

      active = beat;
      on_start?.({ mode: "burn", direct: Boolean(layers), origin: [x, y] });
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
    // Only a paper lead can take the change.
    const beat = active && !active.running && !active.layers ? active : start(origin);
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

  // One beat with no paper. The new page must be live under the old one
  // before the first frame, so `change` runs first, in this call. A change
  // that returns false changed nothing, so there is nothing to burn.
  async function through(change, origin, layers) {
    cancel();

    const turn = waiting = { layers };
    layers.begin();
    let changed;

    try {
      changed = await change();
    } catch (error) {
      if (waiting === turn) cancel();

      throw error;
    }

    // A newer transition already put the old page away.
    if (waiting !== turn) return;
    waiting = null;

    if (changed === false) return settle(layers);

    const beat = start(origin, layers);
    if (!beat) return settle(layers);

    const detail = () => ({ mode: "burn", painter: beat.painter, direct: true });
    emit("folly:transition-started", detail());

    try {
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
    run, through, cancel, dispose,
    lead(origin) { start(origin); },
    warm: () => surfaces.warm(() => ({ ...frame(colors()), mode: TRANSITION_MODE.COVER, progress: 0 })),
  };
}
