import { engine } from "../engine/index.js";
import { gpu_lifecycle, report } from "./admission.js";
import { draw_text } from "./text_frame.js";
import { create_visible_clip } from "./visibility.js";

// One clock for the page. Capture requests use the next display tick, even
// when a timer is pacing the GPU or the previous submission is in flight.
export function create_frame_loop({ view, document_value, texts, compositions, budget, lifecycle }) {
  const e = engine(document_value);
  let tick = null, timer = null, drawing = null;
  const captures = new Set();
  const unsubscribe = e.on("swap", () => {
    captures.clear();
    cancel_work();
    e.step(109);
  });
  const scheduler = gpu_lifecycle(document_value);
  const motion = view.matchMedia?.("(prefers-reduced-motion: reduce)");

  function fps_of(source) {
    const value = source?.getAttribute?.("data-site-fps");

    if (/display|refresh/i.test(value)) return 0;

    const number = Number(value);

    return Number.isFinite(number) && number > 0 ? number : null;
  }

  function current_fps() {
    const page = fps_of(document_value.documentElement) ?? fps_of(document_value.body);

    if (page !== null) return page;

    for (const { root } of texts) {
      const local = fps_of(root);

      if (local !== null) return local;
    }

    return 60;
  }

  function period() {
    const fps = current_fps();

    return fps ? Math.min(0xffffffff, Math.max(1, Math.round(1e6 / fps))) : 0;
  }

  function dispatch(actions) {
    if (actions & 32) view.clearTimeout(timer);
    if (actions & 2) {
      const token = e.step(119);
      timer = view.setTimeout(() => dispatch(e.step(102, token)), e.step(120) / 1000);
    }
    if ((actions & 1) && tick === null) tick = scheduler.requestFrame(on_tick, { route: true });
  }

  function request_capture(capture) {
    captures.add(capture);

    if (document_value.visibilityState !== "hidden") dispatch(e.step(101, 0, 0, 0, 1));
  }

  function on_tick(now) {
    tick = null;
    if (document_value.visibilityState === "hidden") return stop();

    const route = e.epoch;
    e.step(121, now * 1000);

    // A callback can cancel a sibling, enqueue itself or swap the route.
    if (captures.size) {
      for (const capture of [...captures]) {
        if (!captures.delete(capture)) continue;

        try {
          capture()?.catch?.(report);
        } catch (error) {
          report(error);
        }

        if (route !== e.epoch) return;
      }
    }

    const interval = period();
    const actions = e.step(103, now * 1000, interval);

    dispatch(actions);
    if (actions & 4) draw_frame(now, interval).catch(report);
  }

  function cancel_work() {
    if (tick !== null) scheduler.cancelFrame(tick);
    if (timer !== null) view.clearTimeout(timer);
    tick = timer = null;
  }

  function stop(release = false) {
    cancel_work();
    e.step(106, +release);
    if (release) drawing = null;

    budget.settle([], 0);
  }

  function schedule() {
    if (lifecycle.dead || document_value.visibilityState === "hidden") return;

    dispatch(e.step(101, view.performance.now() * 1000, period(), +!!lifecycle.renderer, +!!captures.size));
  }

  function fail_scene(scene, error) {
    if (!scene.requested) console.error("[Folly scene] Automatic frame failed.", error);

    try {
      scene.release(error);
    } catch (cleanup) {
      console.error("[Folly scene] Frame cleanup failed.", cleanup);
    }
  }

  async function draw_frame(now, interval) {
    const renderer = lifecycle.renderer;
    const token = e.step(107);
    const live = () => e.step(117, token) && renderer === lifecycle.renderer && !lifecycle.dead;
    const text_live = () => live() && e.step(118, token);

    if (!renderer) { stop(true); return; }
    let again = false;
    const current = drawing = (async () => {
      const still = motion?.matches === true;
      const request = e.step(114);
      const text_items = [];
      let visible_clip;

      if (!still || request) {
        for (const client of texts) {
          for (const item of client.items.values()) {
            if (!request && !item.animated) continue;

            visible_clip ??= create_visible_clip(document_value, view);

            try {
              if (!visible_clip(item)) {
                client.restore_target(item.target);
                continue;
              }
            } catch (error) {
              visible_clip = null;
              item.fail(error);
              continue;
            }
            // DOM scrolling moves the presenter, not the pixels in it.
            if (item.presented && (!item.animated || (still && request === 1))) continue;

            text_items.push(item);
            again ||= !still && item.animated;
          }
        }
      }

      const scenes = [];
      for (const scene of compositions) {
        try {
          if (!scene.wants_frame(now)) continue;
        } catch (error) {
          fail_scene(scene, error);
          continue;
        }

        scenes.push(scene);
        again ||= scene.continues;
      }

      const active = !text_items.length ? scenes : !scenes.length ? text_items : text_items.concat(scenes);

      if (!active.length) {
        budget.settle(active, 0);
        return;
      }

      if (!live()) return;
      dispatch(e.step(110, now * 1000, interval, +still | (scenes.length ? 2 : 0), +again));
      const frame_ms = e.step(111) / 1000;

      budget.settle(active, frame_ms, e.step(112) / 1000 || null);

      for (const scene of scenes) {
        if (!compositions.has(scene) || (!scene.requested && !budget.due(scene, now))) continue;

        try {
          await scene.draw(now, frame_ms, budget.level_of(scene));
        } catch (error) {
          // Hiding a page invalidates the frame, not the outstanding request.
          if (live() && compositions.has(scene)) fail_scene(scene, error);
        }

        if (!live()) return;
      }

      if (text_items.length && text_live()) {
        await draw_text(text_items, renderer, budget, view, now, frame_ms, e.step(113) / 1000, text_live);
      }

      if (!again && live() && budget.source === "timestamps")
        budget.finish_timestamps(view.performance.now() - now);
    })();

    try {
      await current;
    } finally {
      const actions = e.step(108, token, +(again && live()));
      if (actions & 8) {
        drawing = null;
        e.emit("drawn");
        if (actions & 16) schedule();
      }
    }
  }

  return {
    schedule, stop, motion, request_capture,
    dispose: unsubscribe,
    cancel_capture(capture) { captures.delete(capture); },
    reset_clock() { dispatch(e.step(104)); },
    reset_motion() { dispatch(e.step(116)); },
    check_visibility() { e.step(115); schedule(); },
    invalidate() { e.step(105); },
    get drawing() { return drawing; },
    get seconds() { return e.step(113) / 1000; },
  };
}
