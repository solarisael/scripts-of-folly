import { FRAME_ACTION } from "../engine/abi.generated.js";
import { engine } from "../engine/index.js";
import { gpu_lifecycle, report } from "./admission.js";
import { draw_frame } from "./draw_frame.js";

function fps_of(source) {
  const value = source?.getAttribute?.("data-site-fps");

  if (/display|refresh/i.test(value)) return 0;

  const number = Number(value);

  return number > 0 && Number.isFinite(number) && Number.isFinite(1000 / number) ? number : null;
}

// One clock for the page. Captures use the next display tick even when a
// timer is pacing the GPU or the previous submission is still in flight.
export function create_frame_loop({ document_value, view = document_value.defaultView ?? globalThis,
  texts, compositions, budget, lifecycle }) {
  const e = engine(document_value);
  const { api } = e;
  const scheduler = gpu_lifecycle(document_value);
  const motion = view.matchMedia?.("(prefers-reduced-motion: reduce)");
  const clock = view.performance ?? globalThis.performance;
  const timers = view.setTimeout ? view : globalThis;
  const page = { api, texts, compositions, budget, document_value, view, motion, clock, dispatch };

  let disposed = e.stopped;
  let tick = null, timer = null, drawing = null;
  let captures = new Set(), batch = null;

  function period() {
    let fps = fps_of(document_value.documentElement) ?? fps_of(document_value.body);

    if (fps === null) {
      for (const { root } of texts) {
        fps = fps_of(root);
        if (fps !== null) break;
      }
    }

    return fps === 0 ? 0 : 1000 / (fps ?? 60);
  }

  function cancel_tick() {
    if (tick === null) return;

    scheduler.cancelFrame(tick);
    tick = null;
  }

  function request_tick() {
    // Re-read demand after the entire capture batch: a draw requested inside
    // a capture can use this very tick, not another orphaned rAF.
    if (batch || tick !== null || disposed || !api.frame_available()) return;

    tick = scheduler.requestFrame(on_tick, { route: true });
  }

  function dispatch(actions) {
    if (actions & FRAME_ACTION.CLEAR_CAPTURES) {
      captures.clear();
      batch?.clear();
    }

    if (actions & FRAME_ACTION.RELEASE) drawing = null;
    if (actions & FRAME_ACTION.CANCEL_TICK) cancel_tick();

    if (actions & FRAME_ACTION.CLEAR_TIMER) {
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
    }

    if (actions & FRAME_ACTION.TIMER) {
      const token = api.frame_timer();

      timer = timers.setTimeout(() => {
        if (disposed) return;

        const next = api.frame_timer_fired(token);

        if (next & FRAME_ACTION.TICK) timer = null;
        dispatch(next);
      }, api.frame_delay());
    }
    if (actions & FRAME_ACTION.TICK) request_tick();
  }

  function transition() {
    if (disposed) return;

    dispatch(api.frame_take_actions());
    if (captures.size) request_tick();
  }

  const unsubscribe = disposed ? null : e.on("transition", transition);

  // A page can be created long after a transition with no page listeners.
  transition();

  function request_capture(capture) {
    if (disposed || e.stopped || batch?.has(capture)) return;

    captures.add(capture);
    request_tick();
  }

  function cancel_capture(capture) {
    if (disposed) return;

    batch?.delete(capture);
    captures.delete(capture);
    if (!captures.size && tick !== null && !api.frame_needs_tick()) cancel_tick();
  }

  function run_captures() {
    batch = captures;
    captures = new Set();

    // Deleting before invocation lets callbacks requeue themselves, cancel
    // siblings or replace the entire route without mutating the next batch.
    for (const capture of batch) {
      if (!api.frame_available()) break;

      batch.delete(capture);
      try {
        capture()?.catch?.(report);
      } catch (error) {
        report(error);
      }
    }

    for (const capture of batch) captures.add(capture);
    batch = null;
  }

  function on_tick(now) {
    tick = null;
    if (disposed || !api.frame_available()) return;

    const route = e.epoch;

    api.frame_sample(now);
    if (captures.size) run_captures();
    if (disposed) return;

    if (captures.size) request_tick();
    if (route !== e.epoch) {
      if (api.frame_needs_tick()) request_tick();
      return;
    }

    const actions = api.frame_begin(now, period());

    dispatch(actions);
    if (actions & FRAME_ACTION.DRAW) submit(now).catch(report);
  }

  function stop(release = false) {
    if (disposed) return;

    dispatch(api.frame_stop(release));
    budget.settle([], 0);
  }

  function dispose() {
    if (disposed) return;

    disposed = true;
    unsubscribe();
    dispatch(api.frame_stop(true));
  }

  function schedule() {
    if (disposed || lifecycle.dead) return;

    if (lifecycle.renderer) dispatch(api.frame_schedule(clock.now(), period()));
    if (captures.size) request_tick();
  }

  async function submit(now) {
    const renderer = lifecycle.renderer;
    const token = api.frame_token();

    if (!renderer) return stop(true);

    const live = () => !disposed && api.frame_live(token) && renderer === lifecycle.renderer && !lifecycle.dead;
    const current = draw_frame(page, renderer, now, token, live);
    let again = false;

    // A synchronous renderer callback can release the device before returning.
    if (!disposed && api.frame_token() === token) drawing = current;

    try {
      again = await current;
    } finally {
      if (!disposed) finish(token, again && live());
    }
  }

  function finish(token, again) {
    const actions = api.frame_finish(token, again);

    if (!(actions & FRAME_ACTION.FINISHED)) return;

    drawing = null;
    dispatch(actions);
    e.emit("drawn");

    if (actions & FRAME_ACTION.AGAIN) schedule();
    else if (captures.size) request_tick();
  }

  return {
    schedule, stop, dispose, motion, request_capture, cancel_capture,
    reset_clock() { if (!disposed) dispatch(api.frame_reset_clock()); },
    reset_motion() { if (!disposed) dispatch(api.frame_reset_motion()); },
    check_visibility() { if (!disposed) api.frame_check_visibility(); schedule(); },
    invalidate() { if (!disposed) api.frame_invalidate(); },
    get drawing() { return drawing; },
    get seconds() { return disposed ? 0 : api.frame_elapsed() / 1000; },
  };
}
