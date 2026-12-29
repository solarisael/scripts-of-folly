import { FRAME_STATE } from "../engine/abi.generated.js";
import { awakening } from "../engine/awakening.js";
import { draw_text } from "./text_frame.js";
import { create_visible_clip } from "./visibility.js";

function fail_scene(scene, error, requested) {
  if (!requested) console.error("[Folly scene] Automatic frame failed.", error);

  try {
    scene.release(error);
  } catch (cleanup) {
    console.error("[Folly scene] Frame cleanup failed.", cleanup);
  }
}

function active_scenes(compositions, now) {
  const scenes = [];

  for (const scene of compositions) {
    try {
      if (scene.wants_frame(now)) scenes.push(scene);
    } catch (error) {
      fail_scene(scene, error, scene.requested);
    }
  }

  return scenes;
}

// Sampling finishes before submission. Only a painted tile settles the entrance.
const finishing = (item) => item.presented && item.painted_awake < 1;

function visible_text(texts, still, request, doc, view, now) {
  const items = [];
  let clip;

  if (still && request === FRAME_STATE.CLEAN) return items;

  for (const client of texts) {
    for (const item of client.items.values()) {
      const waking = item.awake < 1;
      const unsettled = waking || finishing(item);
      if (request === FRAME_STATE.CLEAN && !item.animated && !unsettled) continue;

      clip ??= create_visible_clip(doc, view);

      try {
        const visible = clip(item);
        if (!visible) {
          client.restore_target(item.target);
          continue;
        }

        if (waking) item.bloom ??= awakening(item.target, doc, visible);
      } catch (error) {
        clip = null;
        item.fail(error);
        continue;
      }

      // DOM scrolling moves the presenter, not the pixels in it.
      if (!unsettled && item.presented && (!item.animated || (still && request === FRAME_STATE.VISIBILITY))) continue;

      items.push(item);
    }
  }

  // Register the entire visible batch before sampling: distance controls
  // delay, not draw order, and a nested capture precedes its owner.
  for (const item of items) {
    if (!item.bloom) continue;

    item.awake = item.bloom.sample(now);
    if (item.awake === 1) item.bloom = null;
  }

  return items;
}

async function draw_scenes({ compositions, budget }, scenes, now, frame_ms, live) {
  for (const scene of scenes) {
    if (!live()) return;
    if (!compositions.has(scene)) continue;

    // An explicit request is rejected and cleared by draw() itself.
    const requested = scene.requested;

    if (!requested && !budget.due(scene, now)) continue;

    try {
      await scene.draw(now, frame_ms, budget.level_of(scene));
    } catch (error) {
      if (live() && compositions.has(scene)) fail_scene(scene, error, requested);
    }
  }
}

// A revoked final tile needs another frame. Under reduced motion even a
// ticking composition skips clean text, so mark the retry dirty.
function retry_text(api, items, still, again, live) {
  if ((!still && again) || !items.some(finishing) || !live()) return false;

  if (still) api.frame_invalidate();
  return true;
}

// Only a successful submission can ask the scheduler to continue animating.
export async function draw_frame(page, renderer, now, token, live) {
  const { api, texts, compositions, budget, document_value, view, motion, clock, dispatch } = page;

  const still = motion?.matches === true;
  const items = visible_text(texts, still, api.frame_take_text(), document_value, view, now);
  const scenes = active_scenes(compositions, now);

  if (!live()) return false;

  let active = items;

  if (!items.length) active = scenes;
  else if (scenes.length) active = items.concat(scenes);

  if (!active.length) {
    budget.settle(active, 0);
    return false;
  }

  const again = (!still && items.some((item) => item.animated || item.awake < 1)) ||
    scenes.some((scene) => scene.continues);

  dispatch(api.frame_submit(token, still, again));
  const frame_ms = api.frame_period();

  budget.settle(active, frame_ms, api.frame_gap() || null);
  if (scenes.length) await draw_scenes(page, scenes, now, frame_ms, live);

  const text_live = () => live() && api.frame_text_live(token);

  if (items.length && text_live()) {
    await draw_text(items, renderer, budget, view, now, frame_ms, api.frame_elapsed() / 1000, text_live);
  }

  if (retry_text(api, items, still, again, live)) return true;

  if (!again && live() && budget.source === "timestamps") {
    budget.finish_timestamps(clock.now() - now);
  }

  return again;
}
