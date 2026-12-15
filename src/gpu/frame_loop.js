import { gpu_lifecycle } from "./admission.js";
import { draw_text } from "./text_frame.js";
import { create_visible_clip } from "./visibility.js";

// One clock for the page. Capture requests use the next display tick, even
// when a timer is pacing the GPU or the previous submission is in flight.
export function create_frame_loop({ view, document_value, texts, compositions, budget, lifecycle }) {
  let phase = "idle"; // idle | waiting | queued | drawing
  let tick = null, timer = null, drawing = null;
  let requested = false;
  let text_request = "draw"; // draw | visibility | null
  let previous = null, seconds = 0, probe = null, continuous = false;
  let generation = 0, motion_generation = 0;
  const display_gaps = [];
  const captures = new Set();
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

  function request_tick() {
    if (tick === null) tick = scheduler.requestFrame(on_tick);
  }

  function request_capture(capture) {
    captures.add(capture);

    if (document_value.visibilityState !== "hidden") request_tick();
  }

  function on_tick(now) {
    tick = null;

    if (document_value.visibilityState === "hidden") {
      stop();
      return;
    }

    if (probe !== null) {
      const interval = now - probe;

      if (interval > 2 && interval < 100) display_gaps.push(interval);
      if (display_gaps.length > 60) display_gaps.shift();

      probe = null;
    }

    for (const capture of captures) {
      captures.delete(capture);
      capture();
    }

    if (phase !== "queued") return;

    const fps = current_fps();

    if (fps && previous !== null && now + 1 < previous + 1000 / fps) {
      request_tick();
      return;
    }

    draw_frame(now, fps);
  }

  function stop(release = false) {
    if (tick !== null) scheduler.cancelFrame(tick);
    if (timer !== null) view.clearTimeout(timer);

    tick = timer = null;
    previous = probe = null;
    continuous = requested = false;
    generation++;

    // A lost device may never settle. A hidden page, on the other hand,
    // must finish the old draw before submitting on that device again.
    if (release) drawing = null;
    if (!drawing) phase = "idle";

    budget.settle([], 0);
  }

  function queue() {
    phase = "queued";
    timer = null;
    request_tick();
  }

  function schedule() {
    if (lifecycle.dead || document_value.visibilityState === "hidden") return;
    if (captures.size) request_tick();
    if (!lifecycle.renderer) return;
    if (phase === "drawing") { requested = true; return; }
    if (phase !== "idle") return;

    // Wake one refresh early, then check the actual tick above. Waiting
    // until the deadline *before* requesting rAF misses that refresh.
    const fps = current_fps();
    const delay = fps && previous !== null
      ? previous + 1000 / fps - view.performance.now() - 1000 / 60 : 0;

    if (delay > 1) {
      phase = "waiting";
      timer = view.setTimeout(queue, delay);
    } else queue();
  }

  function reset_clock() {
    previous = null;

    if (phase === "waiting") {
      view.clearTimeout(timer);
      queue();
    }
  }

  function fail_scene(scene, error) {
    if (!scene.requested) console.error("[Folly scene] Automatic frame failed.", error);

    try {
      scene.release(error);
    } catch (cleanup) {
      console.error("[Folly scene] Frame cleanup failed.", cleanup);
    }
  }

  async function draw_frame(now, fps) {
    const renderer = lifecycle.renderer;
    const token = generation;
    const motion_token = motion_generation;
    const live = () => token === generation && renderer === lifecycle.renderer && !lifecycle.dead;
    const text_live = () => live() && motion_token === motion_generation;

    if (!renderer) { stop(); return; }

    phase = "drawing";
    requested = false;
    let again = false;
    const current = drawing = (async () => {
      const still = motion?.matches === true;
      const request = text_request;
      text_request = null;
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
            if (item.presented && (!item.animated || (still && request === "visibility"))) continue;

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

      // Sample the next display tick even if this draw hasn't settled yet.
      // A one-shot draw doesn't need a probe to wake it from rest.
      if (!fps && again) {
        probe = now;
        request_tick();
      }

      const frame_ms = fps ? 1000 / fps : display_gaps.length ? Math.min(...display_gaps) : 1000 / 60;
      const gap = !continuous || previous === null || (still && !scenes.length) ? null : now - previous;

      if (still) seconds = 0;
      else if (continuous && previous !== null) seconds += Math.max(0, now - previous) / 1000;

      previous = now;
      budget.settle(active, frame_ms, gap);

      for (const scene of scenes) {
        if (!compositions.has(scene) || (!scene.requested && !budget.due(scene, now))) continue;

        try {
          await scene.draw(now, frame_ms, budget.level_of(scene));
        } catch (error) {
          // Hiding a page invalidates the frame, not the outstanding request.
          if (renderer === lifecycle.renderer && compositions.has(scene)) fail_scene(scene, error);
        }

        if (!live()) return;
      }

      if (text_items.length && text_live()) {
        await draw_text(text_items, renderer, budget, view, now, frame_ms, seconds, text_live);
      }

      if (!again && live() && budget.source === "timestamps")
        budget.finish_timestamps(view.performance.now() - now);
    })();

    try {
      await current;
    } finally {
      if (drawing === current) {
        drawing = null;
        phase = "idle";
        // Keep the last tick for the FPS cap, but never charge an idle gap.
        continuous = requested || (again && live());

        if (continuous) schedule();
      }
    }
  }

  return {
    schedule, stop, reset_clock, motion, request_capture,
    cancel_capture(capture) { captures.delete(capture); },

    reset_motion() {
      // Revoke the old atlas, not the scenes or the submission still settling.
      motion_generation++;
      seconds = 0;
      reset_clock();
    },

    check_visibility() {
      text_request ??= "visibility";
      schedule();
    },

    invalidate() {
      text_request = "draw";

      if (phase === "drawing") requested = true;
    },

    get drawing() { return drawing; },
    // The text clock of the last frame. A pause holds this time.
    get seconds() { return seconds; },
  };
}
