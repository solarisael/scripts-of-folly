// The GPU text runtime of one page. This module keeps the list of effect
// items. It decides when an item needs a new capture and prepares it.
//
//   ./targets.js       which elements are targets
//   ./visibility.js    which targets are on screen
//   ./presentation.js  the presenter canvas of an item
//   ./frame_loop.js    when a frame draws, and the frame itself
//   ./lifecycle.js     the renderer: boot, loss, fallback, failure
import { WIDE_CAPTURE_PADDING } from "./blur_levels.js";
import { capture_text, resize_key } from "./text_capture.js";
import { read_effect_parameters } from "./parameters.js";
import { join_gpu_page } from "./lifecycle.js";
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
} from "./targets.js";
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
  const style = document_value.defaultView.getComputedStyle(element);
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
    base_color: "rgb(0, 0, 0)",
  };
}

// `open_gpu(kind, request)` lets a host page open the gpu through its own
// seam. It returns { kind, api, gpu } like open_gpu in ./renderer.js, the
// default. `request.timing` asks for GPU timing; webgpu_init_options turns it
// into vgpu init options.
// `ignore_mutation(record)` lets an editor exclude nonvisual UI mutations.
export { webgpu_init_options } from "./open_gpu.js";
export function install_gpu_effects({
  root = document,
  backend = "auto",
  open_gpu = undefined,
  ignore_mutation = undefined,
} = {}) {
  const document_value = root.nodeType === 9 ? root : root.ownerDocument;
  const view = document_value.defaultView || globalThis;
  const scene = scene_for(document_value);
  const query_root =
    root.nodeType === 9 ? document_value.documentElement : root;
  const items = new Map();
  const cleanup = [];
  const dirty_targets = new Set();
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
  // `schedule_refresh()` owns both values.
  let refresh_promise = null;
  let queued_again = false;
  let disposed = false;
  const { budget, frame, lifecycle, leave } = join_gpu_page(document_value, { backend, open_gpu }, {
    root, items, restore_target, restore_all_targets,
    release() {
      cancel_warm();
      dispose_items();
      full_refresh = true;
    },
    restart: refresh_targets,
  }, "text");
  const alive = (token) => !disposed && lifecycle.is_alive(token);

  function restore_target(target) {
    const item = items.get(target);

    if (item?.presented === false) return;

    target.removeAttribute(TEXT_READY_ATTRIBUTE);
    target.removeAttribute(PANEL_READY_ATTRIBUTE);
    hide_presentation(item);

    if (item) item.presented = false;
  }

  function restore_all_targets() {
    for (const target of items.keys()) restore_target(target);
  }

  function dispose_item(target) {
    const item = items.get(target);

    if (!item) return;

    restore_target(target);
    items.delete(target);
    dirty_targets.delete(target);
    mark_owners_above(target);
    dispose_presentation(item);
    try {
      item.handle?.dispose?.();
    } catch (error) {
      return error;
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

  function dispose_items() {
    for (const target of items.keys()) dispose_item(target);
    dirty_targets.clear();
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

  function mark_affected(node) {
    const scope = scene.owner(node)?.element;
    if (scope) mark_dirty(scope);
    else mark_all_dirty();
  }

  // Prepares `target` again. The capture reads the DOM when this call starts.
  // A mark that comes during the GPU work is newer than the capture, so it
  // stays for the next refresh. A target that got no new item stays marked.
  async function prepare_target(target, names, token) {
    const was_dirty = dirty_targets.delete(target);
    let prepared = false;
    try {
      prepared = await capture_target(target, names, token);
    } finally {
      if (!prepared && was_dirty && alive(token)) dirty_targets.add(target);
    }
  }

  // True when `target` has its final state for this capture: a new item, or
  // no item because it has no ink.
  async function capture_target(target, names, token) {
    const panel = is_panel_target(names);
    const previous = items.get(target);
    if (!previous) restore_target(target);

    const dpr = effect_dpr(view);
    const layout_key = resize_key(target, dpr, names);
    const soft = !panel && names.some((name) => SOFT_EFFECTS.has(name));
    const captured = panel
      ? make_panel_capture(target)
      : capture_text(target, {
          dpr,
          padding: soft || names.includes("rift") ? WIDE_CAPTURE_PADDING : 8,
          soft,
          owns: (node) => owns_text(target, node),
        });

    if (!panel && !captured) {
      dispose_item(target);
      restore_target(target);
      return true;
    }
    if (
      !alive(token) ||
      !lifecycle.renderer ||
      !element_is_in_root(target, root)
    )
      return false;

    const parameter_sets = names.map((name) =>
      read_effect_parameters(effect_owner(target, name), name, captured),
    );

    let handle;
    try {
      handle = await lifecycle.renderer.prepare(
        captured,
        names,
        parameter_sets,
        panel ? "panel" : "text",
      );
    } catch (error) {
      if (!alive(token)) return false;
      const backend_error =
        error instanceof Error
          ? error
          : new Error(String(error), { cause: error });
      backend_error.folly_backend_failure = true;
      throw backend_error;
    }

    if (!handle || !alive(token) || !element_is_in_root(target, root)) {
      handle?.dispose?.();
      return false;
    }

    const item = {
      target,
      names,
      kind: panel ? "panel" : "text",
      layout_key,
      handle,
      width: captured.width,
      height: captured.height,
      dpr,
      presentation: null,
      animated: names.some((name) => !STATIC_EFFECTS.has(name)),
    };
    // A DOM morph can keep a target and remove its presenter. That presenter
    // shows nothing, so the item gets a new one.
    if (previous?.kind === item.kind && presentation_is_attached(previous)) {
      if (frame.drawing) await frame.drawing;

      if (!alive(token) || items.get(target) !== previous || !element_is_in_root(target, root)) {
        handle.dispose?.();
        return false;
      }

      item.presentation = previous.presentation;
      previous.presentation = null;
      previous.handle?.dispose?.();
    } else {
      // The old item goes, and the mark of a newer change stays.
      const marked = dirty_targets.has(target);
      dispose_item(target);
      if (marked) dirty_targets.add(target);
      item.presentation = create_presentation(target, item.width, item.height);
    }
    if (!item.presentation) {
      handle.dispose?.();
      return false;
    }
    items.set(target, item);

    if (!previous) mark_owners_above(target);

    return true;
  }

  async function refresh_targets() {
    if (disposed || lifecycle.failed) return;

    const discover = full_refresh;
    full_refresh = false;

    if (discover) {
      const next = new Set(find_targets(query_root).reverse());
      for (const target of targets) {
        if (next.has(target)) continue;

        dispose_item(target);
        dirty_targets.delete(target);
        resized.delete(target);
        resize_observer?.unobserve(target);
      }
      if (resize_observer) {
        for (const target of next)
          if (!targets.has(target)) resize_observer.observe(target);
      }

      targets = next;
    }

    const token = lifecycle.epoch;

    if (targets.size && !lifecycle.renderer) await lifecycle.boot();

    // Nested items settle before their owners capture the remaining ink.
    for (const target of targets) {
      if (!alive(token) || !lifecycle.renderer) return;
      if (!discover && !dirty_targets.has(target)) continue;
      if (!element_is_in_root(target, root)) continue;

      const names = effective_effect_names(target);
      const existing = items.get(target);

      if (dirty_targets.has(target) || !existing ||
          existing.names.length !== names.length ||
          names.some((name, index) => existing.names[index] !== name))
        await prepare_target(target, names, token);
    }

    if (!alive(token)) return;

    frame.invalidate();
    frame.schedule();
  }

  function schedule_refresh() {
    if (disposed) return;
    if (capture_requested) {
      frame.cancel_capture(schedule_refresh);
      capture_requested = false;
    }
    if (refresh_promise) {
      queued_again = true;
      return;
    }

    refresh_promise = Promise.resolve().then(async () => {
      do {
        queued_again = false;
        const refresh_epoch = lifecycle.epoch;
        try {
          await refresh_targets();
        } catch (error) {
          if (!alive(refresh_epoch)) continue;
          if (error?.folly_backend_failure && lifecycle.can_fall_back)
            await lifecycle.recover(error);
          else lifecycle.fail(error);
        }
      } while (queued_again && !disposed);

      refresh_promise = null;

      if (disposed || capture_requested) return;

      // A host page can now reveal the prepared effects or the native ink.
      document_value.dispatchEvent(new view.CustomEvent("folly:gpu-settled"));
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
    if (!full_refresh && !dirty_targets.size) return;

    capture_requested = true;
    frame.request_capture(schedule_refresh);
  }

  function cancel_warm() {
    if (warm_task === null) return;
    if (view.cancelIdleCallback) view.cancelIdleCallback(warm_task);
    else view.clearTimeout(warm_task);

    warm_task = null;
  }

  // Asks the renderer for a spare draw while the page is idle. The next new
  // capture then does not wait for the shader text.
  function warm_when_idle() {
    if (disposed || warm_task !== null || !items.size) return;

    const warm = () => {
      warm_task = null;

      if (disposed) return;

      try {
        lifecycle.renderer?.warm?.();
      } catch (error) {
        // A spare is optional: the next capture makes its own draw, and a
        // broken renderer fails there with the full recovery.
        console.warn("[Scripts of Folly] No spare GPU draw.", error);
      }
    };
    if (typeof view.requestIdleCallback === "function")
      warm_task = view.requestIdleCallback(warm, { timeout: 2000 });
    else warm_task = view.setTimeout(warm, 200);
  }

  function handle_mutations(records) {
    let changed = false;
    let discover = false;
    for (const record of records) {
      const attribute = record.attributeName;

      if (attribute === "open" && record.target.localName === "details") {
        mark_dirty(record.target);
        discover = changed = true;
        continue;
      }

      if (record.type === "attributes" && (
        attribute === "data-text-fx-hydrated" ||
        !(attribute === "class" || attribute === "style" || attribute === "data-text-fx" ||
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

        discover ||= attribute === "class" || attribute === "data-text-fx";
        const effect_target = find_effect_target(record.target, query_root);

        if (effect_target) mark_dirty(effect_target);
        else mark_affected(record.target);

        changed = true;
      } else if (record.type === "characterData") {
        const effect_target = find_effect_target(record.target, query_root);

        if (effect_target) {
          mark_dirty(effect_target);
          changed = true;
        }
      } else if (record.type === "childList") {
        const nodes = [...record.addedNodes, ...record.removedNodes];

        if (is_internal_node(record.target) || nodes.every(is_internal_node)) continue;

        const effect_target = find_effect_target(record.target, query_root);

        if (effect_target) {
          mark_dirty(effect_target);
          changed = true;
        }

        // Replacing textContent emits childList, but cannot add an effect.
        for (const node of nodes) {
          if (!is_element(node) || is_internal_node(node)) continue;

          mark_dirty(node);
          discover = changed = true;
        }
      }
    }

    if (changed) request_capture(discover);
  }

  function add_listener(target, name, callback, options) {
    target?.addEventListener?.(name, callback, options);
    cleanup.push(() => target?.removeEventListener?.(name, callback, options));
  }

  function attach_observers() {
    const observer = new MutationObserver(handle_mutations);
    observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeOldValue: true,
    });
    cleanup.push(() => observer.disconnect());

    // Presentation follows the drag. Compare capture inputs once it stops.
    const settle = () => {
      settle_timer = null;
      const candidates = viewport_changed ? targets : resized;
      viewport_changed = false;
      const dpr = effect_dpr(view);
      let changed = false;
      for (const target of candidates) {
        if (!element_is_in_root(target, root)) continue;

        const item = items.get(target);

        if (item && resize_key(target, dpr, item.names) === item.layout_key)
          continue;

        dirty_targets.add(target);
        changed = true;
      }
      resized.clear();

      if (changed) request_capture(false);
    };

    const check_visibility = () => {
      if (items.size) frame.check_visibility();
    };

    const queue_resize = () => {
      if (!targets.size) return;

      view.clearTimeout(settle_timer);
      settle_timer = view.setTimeout(settle, 120);
      check_visibility();
    };
    cleanup.push(() => {
      view.clearTimeout(settle_timer);
      frame.cancel_capture(schedule_refresh);
      cancel_warm();
      resized.clear();
    });

    resize_observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver((entries) => {
            let changed = false;
            for (const entry of entries) {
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
    if (resize_observer) cleanup.push(() => resize_observer.disconnect());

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

    const swapped = () => {
      mark_all_dirty();
      request_capture();
    };
    add_listener(document_value, "htmx:afterSwap", swapped);
    add_listener(document_value, "htmx:historyRestore", swapped);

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

    lifecycle.rearm();
    full_refresh = true;
    mark_all_dirty();
    schedule_refresh();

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
    dispose_items();
    targets.clear();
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
