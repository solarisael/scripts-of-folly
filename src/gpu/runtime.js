// The GPU text runtime of one page. This module keeps the list of effect
// items. It decides when an item needs a new capture and prepares it.
//
//   ./targets.js       which elements are targets
//   ./visibility.js    which targets are on screen
//   ./presentation.js  the presenter canvas of an item
//   ./frame_loop.js    when a frame draws, and the frame itself
//   ./lifecycle.js     the renderer: boot, loss and disposal
import { engine } from "../engine/index.js";
import { native_budget } from "./budget.js";
import { held_text, release_frozen, restore_snapshot } from "./snapshot.js";
import { WIDE_CAPTURE_PADDING } from "./blur_levels.js";
import { capture_text, resize_key } from "./text_capture.js";
import { read_effect_parameters } from "./parameters.js";
import { join_gpu_page, zone_id } from "./lifecycle.js";
import { create_visible_clip } from "./visibility.js";
import {
  PANEL_READY_ATTRIBUTE,
  TEXT_READY_ATTRIBUTE,
} from "./markers.js";
import {
  create_presentation,
  dispose_presentation,
  effect_dpr,
  hide_presentation,
  presentation_is_attached,
} from "./presentation.js";
import {
  effect_owner,
  effective_effect_names,
  element_is_in_root,
  find_effect_target,
  find_targets,
  is_element,
  is_internal_node,
  is_panel_target,
  is_sequence_target,
} from "./targets.js";
import { SEQUENCE_REACH_LIMIT } from "./sequence_passes.js";
import { read_sequence, sequence_parameters } from "./sequence_target.js";
import {
  SEQUENCE_ATTRIBUTE,
  SEQUENCE_ORDER_ATTRIBUTE,
  SEQUENCE_TIME_ATTRIBUTE,
} from "../js/text/sequence.js";
import {
  forget_sequence_report,
  publish_sequence_report,
} from "../js/text/sequence_report.js";
import { scene_for } from "../scene/index.js";
import "./gpu.css";

const SOFT_EFFECTS = new Set([
  "glow",
  "neon",
  "shadow",
  "blur",
  "aura",
  "etch",
  "whisper",
  "sigil_pulse",
  "veil",
  "cadence_oracular",
  "drown",
]);
// These shaders never read the clock. A stack moves if any layer moves.
const STATIC_EFFECTS = new Set(["blur", "chroma", "gradient", "rainbow", "skill_popup"]);

function make_panel_capture(element) {
  const document_value = element.ownerDocument;
  const rect = element.getBoundingClientRect();
  const style = (document_value.defaultView ?? globalThis).getComputedStyle(element);
  const canvas = document_value.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  canvas.getContext("2d")?.clearRect(0, 0, 1, 1);
  return {
    canvas,
    width: Math.max(1, rect.width),
    height: Math.max(1, rect.height),
    padding: 0,
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    font_size: Number.parseFloat(style.fontSize) || 16,
    base_color: style.color || "rgb(0, 0, 0)",
  };
}

// `open_gpu(kind, request)` lets a host page open the gpu through its own
// seam. It returns { kind, api, gpu } like open_gpu in ./renderer.js, the
// default. `request.timing` asks for GPU timing; webgpu_init_options turns it
// into vgpu init options.
// `ignore_mutation(record)` lets an editor exclude nonvisual UI mutations.
// `instant` skips the entrance without pausing the effect's own clock.
export { gpu_lifecycle } from "./admission.js";
export { shared_gpu } from "./shared.js";
export { capture_text } from "./text_capture.js";
export { open_gpu, open_webgpu, webgpu_init_options, within as within_gpu_limit } from "./open_gpu.js";

function native_effects(root) {
  let active = true;

  if (root) {
    release_frozen(root);
    restore_snapshot(root);
  }

  return {
    budget: native_budget(),
    async refresh() {
      if (active && root) restore_snapshot(root);
    },
    dispose() { active = false; },
  };
}

export function install_gpu_effects({
  root = globalThis.document,
  zone,
  backend = "auto",
  open_gpu = undefined,
  ignore_mutation = undefined,
  instant = false,
  water,
} = {}) {
  const document_value = root?.nodeType === 9 ? root : root?.ownerDocument;
  if (!document_value) return native_effects(root);

  const view = document_value.defaultView ?? globalThis;
  const e = engine(document_value);
  if (e.stopped || !view.getComputedStyle || !view.requestAnimationFrame)
    return native_effects(root);

  const clock = view.setTimeout ? view : globalThis;
  const scene = scene_for(document_value);
  const query_root =
    root.nodeType === 9 ? document_value.documentElement : root;
  const items = new Map();
  const cleanup = [];
  const dirty_targets = new Set();
  const deferred = new Map();
  const intersections = new Map();
  const Intersection = view.IntersectionObserver ?? globalThis.IntersectionObserver;
  let appearances = null;
  let recheck_deferred = false;
  let styles_changed = false;
  const observed_sizes = new WeakMap();
  let resize_observer = null;
  const resized = new Set();
  let viewport_changed = false;
  let settle_timer = null;
  let warm_task = null;
  let capture_requested = false;
  // Discovery preserves nested-first document order for subsequent local edits.
  let targets = new Set();
  let full_refresh = true;
  // The refresh is idle, running, or running with one more run queued.
  // `schedule_refresh()` owns the refresh for the current device epoch.
  let refresh_promise = null;
  let refresh_epoch = null;
  let queued_again = false;
  let disposed = false;
  const { budget, frame, lifecycle, leave } = join_gpu_page(document_value, { backend, open_gpu, zone: zone_id(zone) }, {
    root, items, restore_target, restore_all_targets,
    release: release_targets, recover: refresh_targets_once,
  }, "text");
  if (lifecycle.dead) return native_effects(root);
  if (lifecycle.failed) release_frozen(root);

  const alive = (token) => !disposed && token.route === e.epoch && lifecycle.is_alive(token.device);

  cleanup.push(e.on("stop", dispose));

  cleanup.push(e.on("swap", () => {
    capture_requested = queued_again = recheck_deferred = false;
    refresh_promise = refresh_epoch = null;

    clock.clearTimeout(settle_timer);
    settle_timer = null;
    cancel_warm();
  }));
  cleanup.push(e.on("swapped", () => {
    if (refresh_epoch?.route !== e.epoch && !lifecycle.failed) {
      full_refresh = true;
      schedule_refresh();
    }
  }));

  // The frame that each pause holds, by the element that carries the pause.
  const held_times = new WeakMap();

  // The time of a paused target, or undefined for the page clock. A preview
  // sets data-folly-time on the target or an ancestor: a number of seconds,
  // or nothing to hold the frame that showed when the pause began.
  function paused_time(target) {
    const owner = target.closest?.(`[${SEQUENCE_TIME_ATTRIBUTE}]`);

    if (!owner) return undefined;

    const value = owner.getAttribute(SEQUENCE_TIME_ATTRIBUTE).trim();
    const seconds = Number(value);

    if (value && Number.isFinite(seconds) && seconds >= 0) return seconds;
    if (!held_times.has(owner)) held_times.set(owner, frame.seconds);

    return held_times.get(owner);
  }

  function report_sequence(target, state, code, message, details) {
    publish_sequence_report(target, {
      state, code, message, group: null, groups: 0, passes: 0, bytes: 0,
      width: 0, height: 0, scale: 1,
      backend: lifecycle.renderer?.backend ?? null,
      ...details,
    });
  }

  function restore_target(target) {
    const item = items.get(target);

    if (item?.bloom) {
      item.bloom.dispose();
      item.bloom = null;
      item.awake = item.painted_awake = 0;
    }
    if (item?.presented === false || held_text.has(target)) return;

    target.removeAttribute(TEXT_READY_ATTRIBUTE);
    target.removeAttribute(PANEL_READY_ATTRIBUTE);
    hide_presentation(item);

    if (!item) return;

    item.presented = false;
    // Native ink shows again. A sequence needs no images until its next draw.
    item.handle.rest?.();
  }

  function restore_all_targets() {
    for (const target of items.keys()) restore_target(target);
  }

  function dispose_item(target, reuse = true) {
    const item = items.get(target);

    if (!item) return;

    restore_target(target);
    items.delete(target);
    mark_owners_above(target);
    if (item.presentation) appearances?.unobserve(item.presentation.canvas);
    dispose_presentation(item);
    try {
      item.handle.dispose(reuse);
    } catch (error) {
      console.error("[Scripts of Folly] GPU item cleanup failed.", error);
    }
  }

  function fail_target(target, error) {
    console.warn("[Scripts of Folly] GPU effect failed; keeping native CSS.", error);
    held_text.get(target)?.release();
    dispose_item(target, false);

    if (is_sequence_target(target)) {
      report_sequence(target, "native", error?.sequence_code ?? "failed",
        String(error?.message ?? error));
    }
  }

  function fail_draw(error) {
    if (items.get(this.target) !== this) return;

    fail_target(this.target, error);

    if (this.kind !== "text") return;

    retire_text_owners(this.target.parentElement);
    request_capture(false);
  }

  // A ready ancestor hides even the runs it left to a child. Revoke its
  // pending copy as well as its current picture when those runs change.
  function retire_text_owners(start) {
    for (let owner = start; owner; owner = owner.parentElement) {
      if (items.get(owner)?.kind === "text") dispose_item(owner);
    }
  }

  // A ready owner hides all of its descendants. It captures every run that a
  // nested text item does not present, so a failed child stays readable.
  function owns_text(target, node) {
    let current = is_element(node) ? node : node.parentElement;
    while (current && current !== target) {
      if (items.get(current)?.kind === "text") return false;
      current = current.parentElement;
    }
    return true;
  }

  function mark_owners_above(target) {
    for (let owner = target.parentElement; owner; owner = owner.parentElement) {
      if (targets.has(owner)) dirty_targets.add(owner);
    }
  }

  const viewport_height = () =>
    Math.max(1, view.innerHeight || document_value.documentElement.clientHeight || 1);

  // Only admission gets the extra viewport. The frame loop still clips to
  // the real viewport, including for a tile prepared before it enters.
  function capture_range() {
    const clip = create_visible_clip(document_value, view, { pre_roll: true });
    const height = viewport_height();

    return (tile) => {
      const shown = clip(tile);

      if (!shown) return null;

      return shown.bottom > 0 && shown.top < height ? "visible" : "near";
    };
  }

  function reset_intersections() {
    for (const observer of intersections.values()) observer.disconnect();
    intersections.clear();
    deferred.clear();
    recheck_deferred = false;
  }

  // A layout shift can bring a prepared tile into view without a scroll.
  // Its canvas already has the padded dimensions.
  function watch_appearance(canvas) {
    if (typeof Intersection !== "function") return;

    appearances ??= new Intersection((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting || !items.has(entry.target.parentNode)) continue;

        appearances.unobserve(entry.target);
        frame.check_visibility();
      }
    });
    appearances.observe(canvas);
  }

  function forget_deferred(target) {
    const tile = deferred.get(target);

    if (!tile) return;

    intersections.get(tile.padding)?.unobserve(target);
    deferred.delete(target);
  }

  // IntersectionObserver also wakes us for layout shifts without scroll.
  // It reports the element, not the halo inside each clipping ancestor.
  function defer(tile) {
    const { target, padding } = tile;

    if (deferred.get(target)?.padding === padding) return;

    forget_deferred(target);
    deferred.set(target, tile);

    if (typeof Intersection !== "function") return;

    let observer = intersections.get(padding);

    if (!observer) {
      observer = new Intersection((entries) => {
        if (entries.some((entry) => entry.isIntersecting && deferred.has(entry.target)))
          frame.request_capture(check_deferred);
      }, { rootMargin: `${viewport_height() + padding}px ${padding}px` });
      intersections.set(padding, observer);
    }

    observer.observe(target);
  }

  function check_deferred() {
    if (refresh_promise || capture_requested) {
      recheck_deferred = true;
      return;
    }

    let range;
    let visible = false, near = false;

    for (const [target, tile] of deferred) {
      if (!element_is_in_root(target, root)) continue;

      try {
        range ??= capture_range();
        const distance = range(tile);

        if (!distance) continue;

        dirty_targets.add(target);
        visible ||= distance === "visible";
        near ||= distance === "near";
      } catch (error) {
        range = null;
        forget_deferred(target);
        fail_target(target, error);
      }
    }

    if (visible || near) schedule_refresh(visible ? "entry" : "near");
  }

  function release_targets() {
    // After device loss there may be no discovery pass to release a departing page.
    release_frozen(query_root);
    clock.clearTimeout(settle_timer);
    settle_timer = null;
    frame.cancel_capture(schedule_refresh);
    frame.cancel_capture(check_deferred);
    capture_requested = false;
    cancel_warm();

    reset_intersections();
    appearances?.disconnect();
    styles_changed = false;
    resize_observer?.disconnect();
    resized.clear();
    viewport_changed = false;
    targets.clear();

    for (const target of items.keys()) dispose_item(target);

    dirty_targets.clear();
    full_refresh = true;
  }

  function mark_dirty(owner) {
    if (dirty_targets.size === targets.size) return;

    // Nested owners share inherited effects and one inline flow.
    for (const target of targets) {
      if (target.contains(owner) || owner.contains(target)) dirty_targets.add(target);
    }
  }

  function mark_all_dirty() {
    for (const target of targets) dirty_targets.add(target);
  }

  function mark_affected(node, style_change = false) {
    const scope = scene.owner(node)?.element;

    if (scope) mark_dirty(scope);
    else if (style_change) styles_changed = targets.size > 0;
    else mark_all_dirty();
  }

  function parameters_for(target, names, captured) {
    return names.map((name) =>
      read_effect_parameters(effect_owner(target, name), name, captured),
    );
  }

  // resize_key describes native runs, not Pretext fragment bounds or the
  // colour a CSS probe resolved. Reuse only a single, self-owned native run
  // and compare its resolved shader inputs as well.
  function plain_text(target, canvas) {
    const text = target.firstChild;

    if (text?.nodeType !== 3 || text.nextSibling !== canvas || canvas.nextSibling ||
        target.matches(".sol__pretext_fragment")) return null;

    return text.nodeValue;
  }

  function same_run(target, names, ink) {
    const range = document_value.createRange();
    range.selectNodeContents(target.firstChild);

    return range.getClientRects().length === 1 &&
      JSON.stringify(parameters_for(target, names, ink)) === ink.parameters;
  }

  function prepare_target(target, range, check_styles, pre_roll) {
    const was_dirty = dirty_targets.delete(target);
    const sequence = read_sequence(target, Boolean(water?.get(target)));
    const existing = items.get(target);

    // A sequence draws whole or not at all. Its words keep their native ink.
    if (sequence?.refusal) {
      held_text.get(target)?.release();
      if (existing) dispose_item(target);
      else restore_target(target);

      forget_deferred(target);
      report_sequence(target, "native", sequence.refusal.code,
        sequence.refusal.message, sequence.refusal);

      return;
    }

    if (!sequence) forget_sequence_report(target);

    const names = sequence ? sequence.names : effective_effect_names(target);
    let layout_key;

    if (!was_dirty && existing && presentation_is_attached(existing) &&
        existing.sequence?.key === sequence?.key &&
        existing.names.length === names.length &&
        names.every((name, index) => existing.names[index] === name)) {
      if (!check_styles) return;

      const { ink } = existing;

      if (ink && plain_text(target, existing.presentation.canvas) === ink.text &&
          names.every((name) => effect_owner(target, name) === target)) {
        layout_key = resize_key(target, effect_dpr(view), names);

        if (layout_key === existing.layout_key && same_run(target, names, ink)) return;
      }
    }

    const panel = is_panel_target(names);
    // Only the first group reads the letters. Later groups add their reach
    // around the capture, not inside it.
    const material = sequence ? sequence.groups[0].names : names;
    const soft = !panel && material.some((name) => SOFT_EFFECTS.has(name));
    const padding = panel ? 0 : soft || material.includes("rift") ? WIDE_CAPTURE_PADDING : 8;
    const tile = { target, padding: padding + (sequence ? SEQUENCE_REACH_LIMIT : 0) };
    const distance = range(tile);

    if (!distance || (!pre_roll && distance === "near")) {
      recheck_deferred ||= distance === "near";
      // Only stale items reach this gate. A clean item keeps its upload
      // across a scroll out of view and back.
      if (existing) dispose_item(target);
      else if (!deferred.has(target)) restore_target(target);

      defer(tile);
      return;
    }

    forget_deferred(target);

    return { names, panel, soft, padding, layout_key, was_dirty, distance, sequence };
  }

  // True when `target` has its final state for this capture: a new item, or
  // no item because it has no ink.
  async function capture_target(target, { names, panel, soft, padding, layout_key, distance, sequence }, token) {
    const previous = items.get(target);

    if (!previous) restore_target(target);

    const dpr = effect_dpr(view);
    layout_key ??= resize_key(target, dpr, names);
    const captured = panel
      ? make_panel_capture(target)
      : capture_text(target, {
          dpr,
          padding,
          soft,
          owns: (node) => owns_text(target, node),
        });

    if (!panel && !captured) {
      held_text.get(target)?.release();
      dispose_item(target);

      return true;
    }

    if (
      !alive(token) ||
      !lifecycle.renderer ||
      !element_is_in_root(target, root)
    )
      return false;

    const parameter_sets = sequence ? null : parameters_for(target, names, captured);

    const kind = panel ? "panel" : "text";
    const time = paused_time(target);
    // A decorative panel has a transparent 1px capture, not native text.
    const progressive = !panel && !instant && time === undefined &&
      !frame.motion?.matches && previous?.awake !== 1 && !held_text.has(target);
    const handle = sequence
      ? await lifecycle.renderer.prepare_sequence(
          captured, sequence_parameters(target, sequence.groups, captured), time, progressive)
      : await lifecycle.renderer.prepare(captured, names, parameter_sets, kind, water?.get(target), time);
    const item = {
      target, names, kind, layout_key, handle, dpr, sequence,
      // The images of a sequence extend beyond its capture.
      width: sequence ? handle.width : captured.width,
      height: sequence ? handle.height : captured.height,
      presentation: null,
      awake: progressive ? 0 : 1,
      painted_awake: progressive ? 0 : 1,
      animated: time === undefined && names.some((name) => !STATIC_EFFECTS.has(name)),
      fail: fail_draw,
    };

    if (sequence) {
      item.shown = () => report_sequence(target, "ready", null, "", {
        groups: sequence.groups.length,
        width: item.width,
        height: item.height,
        ...handle.sequence.stats,
      });
    }

    try {
      if (!alive(token) || dirty_targets.has(target) || items.get(target) !== previous ||
          !element_is_in_root(target, root)) return false;

      // The host can remove the presenter during either upload or draw.
      if (previous?.kind === kind) {
        if (frame.drawing) await frame.drawing;

        if (!alive(token) || dirty_targets.has(target) || items.get(target) !== previous ||
            !element_is_in_root(target, root) || !presentation_is_attached(previous))
          return false;

        previous.handle.dispose();
        // A replacement capture inherits the entrance, even if it finished
        // during the upload. Pausing instead settles it immediately.
        if (progressive) {
          item.bloom = previous.bloom;
          item.awake = previous.awake;
          item.painted_awake = previous.painted_awake;
        } else {
          previous.bloom?.dispose();
        }
        item.presentation = previous.presentation;
        previous.presentation = null;
      } else {
        dispose_item(target);
        item.presentation = create_presentation(target, item.width, item.height);

        if (!item.presentation) {
          held_text.get(target)?.release();
          return false;
        }
      }

      items.set(target, item);

      if (distance === "near") watch_appearance(item.presentation.canvas);
      if (!previous) mark_owners_above(target);

      // A sequence resolves its steps from one attribute, not from the
      // custom properties that this shortcut compares.
      const text = !panel && !sequence && plain_text(target, item.presentation.canvas);

      if (text) {
        item.ink = {
          text, width: item.width, height: item.height,
          font_size: captured.font_size, base_color: captured.base_color,
          parameters: JSON.stringify(parameter_sets),
        };
      }

      return true;
    } finally {
      if (items.get(target) !== item) handle.dispose(alive(token)); // Never pool a superseded route's draw.
    }
  }

  async function refresh_targets(token, pre_roll) {
    if (!alive(token) || lifecycle.failed) return;
    if (document_value.visibilityState === "hidden") {
      request_capture();
      return;
    }

    const discover = full_refresh;
    const check_styles = styles_changed;
    full_refresh = styles_changed = false;

    if (discover) {
      const next = new Set(find_targets(query_root).reverse());
      release_frozen(query_root, next);
      for (const target of targets) {
        if (next.has(target)) continue;

        dispose_item(target);
        forget_deferred(target);
        forget_sequence_report(target);
        dirty_targets.delete(target);
        resized.delete(target);
        observed_sizes.delete(target);
        resize_observer?.unobserve(target);
      }
      if (resize_observer) {
        for (const target of next)
          if (!targets.has(target)) resize_observer.observe(target);
      }

      targets = next;
    }

    let range;

    // Nested items settle before their owners capture the remaining ink.
    for (const target of targets) {
      if (!alive(token)) return;
      if (pre_roll && (queued_again || capture_requested)) break;
      if (!discover && !check_styles && !dirty_targets.has(target)) continue;
      if (!element_is_in_root(target, root)) continue;

      // Re-rank waiting tiles after a scroll, but finish the owners whose
      // ink changed when their nested tile completed.
      if (pre_roll && recheck_deferred && deferred.has(target)) {
        dirty_targets.delete(target);
        continue;
      }

      try {
        range ??= capture_range();
        let inputs = prepare_target(target, range, check_styles, pre_roll);

        if (!inputs) continue;

        range = null;

        if (!lifecycle.renderer) {
          await lifecycle.boot();

          if (!alive(token) || !lifecycle.renderer || full_refresh) return;
          if (!element_is_in_root(target, root)) continue;

          // The viewport and the DOM can both change during device admission.
          inputs = prepare_target(target, capture_range(), false, pre_roll);

          if (!inputs) continue;
        }

        const prepared = await capture_target(target, inputs, token);

        if (!prepared && inputs.was_dirty && alive(token)) dirty_targets.add(target);
      } catch (error) {
        if (!alive(token)) return;

        // A mark made during a rejected upload still belongs to the next pass.
        range = null;
        forget_deferred(target);
        fail_target(target, error);
      }
    }

    if (!alive(token) || !items.size) return;

    frame.invalidate();
    frame.schedule();
  }

  function schedule_refresh(mode = "refresh") {
    if (disposed) return;
    if (capture_requested) {
      frame.cancel_capture(schedule_refresh);
      capture_requested = false;
    }
    if (refresh_promise && alive(refresh_epoch)) {
      queued_again = true;
      return;
    }

    // A lost device's outstanding upload might never settle.
    const token = refresh_epoch = { device: lifecycle.epoch, route: e.epoch };
    refresh_promise = Promise.resolve().then(async () => {
      do {
        if (!alive(token)) break;

        queued_again = false;
        try {
          await refresh_targets(token, mode === "near");
        } catch (error) {
          if (!alive(token)) break;

          release_targets();
          console.error("[Scripts of Folly] GPU text discovery failed.", error);
        }

        if (queued_again) mode = "refresh";
      } while (queued_again);

      if (refresh_epoch !== token) return;

      refresh_promise = null;

      if (!alive(token) || capture_requested) return;

      // The loader waits for visible ink, not speculation or later scrolling.
      const Settled = view.CustomEvent ?? globalThis.CustomEvent;
      if (mode === "refresh" && Settled)
        document_value.dispatchEvent?.(new Settled("folly:gpu-settled"));

      if (recheck_deferred && deferred.size) frame.request_capture(check_deferred);

      recheck_deferred = false;
      warm_when_idle();
    });
  }

  // Mutations and Pretext layouts of one frame share one capture pass, on
  // the next animation frame: a pass makes new capture textures for each
  // target it captures. They do not wait for the settle of a resize: until
  // its next capture, a presenter shows the old text.
  function request_capture(discover = true) {
    full_refresh ||= discover;

    if (capture_requested || disposed || lifecycle.failed) return;
    if (!full_refresh && !styles_changed && !dirty_targets.size) return;

    capture_requested = true;
    frame.request_capture(schedule_refresh);
  }

  function cancel_warm() {
    if (warm_task === null) return;
    if (view.cancelIdleCallback) view.cancelIdleCallback(warm_task);
    else clock.clearTimeout(warm_task);

    warm_task = null;
  }

  // Asks the renderer for a spare draw while the page is idle. The next new
  // capture then does not wait for the shader text.
  function warm_when_idle() {
    if (disposed || warm_task !== null || !items.size) return;

    const warm = async () => {
      warm_task = null;

      if (disposed) return;

      try {
        await lifecycle.renderer?.warm?.();
      } catch (error) {
        // A spare is optional: the next capture makes its own draw.
        console.warn("[Scripts of Folly] No spare GPU draw.", error);
      }
    };
    if (typeof view.requestIdleCallback === "function")
      warm_task = view.requestIdleCallback(warm, { timeout: 2000 });
    else warm_task = clock.setTimeout(warm, 200);
  }

  function handle_mutations(records) {
    let changed = false;
    let discover = false;

    for (const record of records) {
      const attribute = record.attributeName;

      // Our own removals have already left the map. A host removal needs
      // native ink now, even if the only changed node is an internal canvas.
      if (record.type === "childList") {
        const item = items.get(record.target);

        if (item && !presentation_is_attached(item)) {
          if (item.kind === "text") retire_text_owners(item.target);
          else dispose_item(item.target);

          dirty_targets.add(item.target);
          changed = true;
        }
      }

      if (attribute === "open" && record.target.localName === "details") {
        mark_dirty(record.target);
        discover = changed = true;
        continue;
      }

      // A preview control changes what its targets draw, not their ink.
      if (attribute === SEQUENCE_TIME_ATTRIBUTE || attribute === SEQUENCE_ORDER_ATTRIBUTE) {
        if (record.oldValue === record.target.getAttribute(attribute)) continue;
        if (attribute === SEQUENCE_TIME_ATTRIBUTE) held_times.delete(record.target);

        mark_dirty(record.target);
        changed = true;
        continue;
      }

      if (record.type === "attributes" && (
        attribute === "data-text-fx-hydrated" ||
        !(attribute === "class" || attribute === "style" || attribute === "hidden" ||
          attribute === "data-text-fx" ||
          attribute.startsWith("data-text-fx-") || attribute.startsWith("data-block-fx-") ||
          attribute.startsWith("data-site-")) ||
        record.target === lifecycle.canvas || is_internal_node(record.target) ||
        record.oldValue === record.target.getAttribute(attribute)
      )) continue;
      if (ignore_mutation?.(record) || scene.ignores_mutation(record)) continue;

      if (record.type === "attributes") {
        if (attribute === "data-site-fps") {
          frame.reset_clock();

          continue;
        }

        discover ||= attribute === "class" || attribute === "data-text-fx" ||
          attribute === SEQUENCE_ATTRIBUTE;
        const effect_target = find_effect_target(record.target, query_root);

        if (effect_target) {
          if (record.target !== effect_target || attribute === "hidden")
            retire_text_owners(effect_target);

          mark_dirty(effect_target);
        } else mark_affected(record.target, true);

        changed = true;
        continue;
      }

      if (record.type === "childList") {
        const nodes = [...record.addedNodes, ...record.removedNodes];

        if (is_internal_node(record.target) || nodes.every(is_internal_node)) continue;

        // Replacing textContent emits childList, but cannot add an effect.
        for (const node of nodes) {
          if (!is_element(node) || is_internal_node(node)) continue;

          mark_dirty(node);
          discover = changed = true;
        }
      }

      const effect_target = find_effect_target(record.target, query_root);

      if (effect_target) {
        retire_text_owners(effect_target);
        mark_dirty(effect_target);
        changed = true;
      }
    }

    if (changed) request_capture(discover);
  }

  function add_listener(target, name, callback, options) {
    target?.addEventListener?.(name, callback, options);
    cleanup.push(() => target?.removeEventListener?.(name, callback, options));
  }

  function attach_observers() {
    const Mutation = view.MutationObserver ?? globalThis.MutationObserver;
    const Resize = view.ResizeObserver ?? globalThis.ResizeObserver;
    const observer = Mutation && new Mutation(handle_mutations);

    observer?.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeOldValue: true,
    });
    if (observer) cleanup.push(() => observer.disconnect());

    // Presentation follows the drag. Compare capture inputs once it stops.
    const settle = () => {
      settle_timer = null;
      const candidates = viewport_changed ? targets : resized;

      // Rebuild pixel root margins with the new viewport height.
      if (viewport_changed) reset_intersections();

      viewport_changed = false;
      const dpr = effect_dpr(view);
      let changed = false;
      for (const target of candidates) {
        if (!element_is_in_root(target, root)) continue;

        const item = items.get(target);

        try {
          if (item && resize_key(target, dpr, item.names) === item.layout_key)
            continue;
        } catch (error) {
          item.fail(error);
          continue;
        }

        dirty_targets.add(target);
        changed = true;
      }
      resized.clear();

      if (changed) request_capture(false);
    };

    const check_visibility = () => {
      if (items.size) frame.check_visibility();
      if (deferred.size) frame.request_capture(check_deferred);
    };

    const queue_resize = () => {
      if (!targets.size) return;

      clock.clearTimeout(settle_timer);
      settle_timer = clock.setTimeout(settle, 120);

      if (items.size) frame.check_visibility();
    };

    resize_observer =
      typeof Resize === "function"
        ? new Resize((entries) => {
            let changed = false;
            for (const entry of entries) {
              if (!targets.has(entry.target)) continue;

              const width = Number(entry.contentRect?.width) || 0;
              const height = Number(entry.contentRect?.height) || 0;
              const previous = observed_sizes.get(entry.target);
              observed_sizes.set(entry.target, { width, height });
              if (
                !previous ||
                (previous.width === width && previous.height === height)
              )
                continue;
              resized.add(entry.target);
              changed = true;
            }
            if (changed) queue_resize();
          })
        : null;

    add_listener(
      view,
      "resize",
      () => {
        viewport_changed = true;
        queue_resize();
      },
      { passive: true },
    );

    add_listener(view, "scroll", check_visibility, { passive: true, capture: true });
    add_listener(document_value, "visibilitychange", () => {
      if (document_value.visibilityState !== "hidden" && deferred.size)
        frame.request_capture(check_deferred);
    });

    add_listener(document_value, "folly:pretext-before-layout", (event) => {
      const fragment = event.detail?.element || event.target;
      for (const target of items.keys()) {
        if (target === fragment || fragment?.contains?.(target))
          dispose_item(target);
      }
    });

    add_listener(document_value, "folly:pretext-layout", (event) => {
      mark_affected(event.detail?.element || event.target);
      request_capture();
    });

    const fonts_changed = () => {
      mark_all_dirty();
      request_capture(false);
    };
    add_listener(document_value.fonts, "loadingdone", fonts_changed);
    add_listener(document_value.fonts, "loadingerror", fonts_changed);
  }

  async function refresh() {
    if (disposed) return;

    // Rearming dispatches recovery synchronously to every client, including us.
    if (!lifecycle.rearm()) return refresh_targets_once();
    await wait_for_refresh();
  }

  function refresh_targets_once() {
    full_refresh = true;
    mark_all_dirty();
    schedule_refresh();
    return wait_for_refresh();
  }

  async function wait_for_refresh() {
    while (!disposed && refresh_promise) {
      const pending_refresh = refresh_promise;
      await pending_refresh;
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;

    queued_again = false;
    for (const remove_listener of cleanup.splice(0)) remove_listener();
    release_targets();
    leave();
  }

  attach_observers();

  if (document_value.visibilityState === "hidden") request_capture();
  else schedule_refresh();

  // `budget` lets a host show the frame budget and tune it while it runs.
  return {
    refresh,
    dispose,
    budget: { report: budget.report, tune: budget.tune },
  };
}
