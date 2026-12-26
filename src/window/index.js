import { watch_display } from "../gpu/display_watch.js";
import { effect_seed } from "../gpu/parameters.js";
import { is_internal_node } from "../gpu/targets.js";
import { scene_for } from "../scene/index.js";
import { open_painting } from "./painting.js";

export { pointer_light } from "./light.js";
export { letters } from "./pictures.js";

// How long a window keeps its GPU resources after it leaves the screen.
const LEAVE_MS = 450;
// How long the words must hold still before Folly reads them again.
const SETTLE_MS = 120;
const NEAR_SCREEN = "240px";
const LEFT = Symbol("The window no longer needs its painting.");
const windows = new WeakSet();

// The attributes that can change what the words look like.
const is_look = (name) =>
  ["class", "style", "hidden"].includes(name) ||
  name.startsWith("data-text-fx") ||
  name.startsWith("data-block-fx");

function changes_words(record) {
  if (record.type === "attributes") {
    return is_look(record.attributeName) &&
      record.oldValue !== record.target.getAttribute(record.attributeName) &&
      !is_internal_node(record.target);
  }

  if (record.type === "childList") {
    return !is_internal_node(record.target) &&
      ![...record.addedNodes, ...record.removedNodes].every(is_internal_node);
  }

  return true;
}

// A window draws a scene behind the words of `host`. The words stay in the
// page and show whenever the scene does not.
//
//   waiting   far from the screen, or in forced colours; no GPU resources
//   opening   the native words show
//   live      the scene shows
//   native    the scene failed; the words stay native
//   disposed
export function open_window(host, definition, options = {}) {
  if (windows.has(host)) throw new Error("This element already has a window.");

  const { panel = host, open_gpu, ignore_mutation = () => false } = options;
  const doc = host.ownerDocument;
  const view = doc.defaultView;
  const scene = scene_for(doc);
  const forced_colors = view.matchMedia("(forced-colors: active)");
  const pictures = { ...definition.pictures, ...options.pictures };
  const [inset_x, inset_y] = definition.inset ?? [0, 0];
  const uniforms = {
    time: 0,
    seed: effect_seed(host.dataset.follyWindowSeed ?? definition.name),
    frame_radius: definition.radius ?? 0,
    ...definition.values?.(panel),
  };
  let state = "waiting";
  let near = false;
  let painting = null, opening = null;
  // Something changed that the painting has not read yet.
  let changed = false;
  let leave_timer = null, settle_timer = null;

  windows.add(host);
  host.dataset.follyWindow = definition.name;
  host.style.setProperty("--folly_window_inset_x", `${inset_x}px`);
  host.style.setProperty("--folly_window_inset_y", `${inset_y}px`);

  const enter = (next) => {
    state = next;
    host.dataset.follyWindowState = next;
  };

  const wanted = () => near && !forced_colors.matches && host.isConnected;

  const close = (next) => {
    view.clearTimeout(leave_timer);
    view.clearTimeout(settle_timer);
    leave_timer = settle_timer = null;
    // Show the words before the scene leaves.
    enter(next);
    opening?.abort();
    const old = painting;
    painting = null;
    old?.dispose();
  };

  const fail = (error) => {
    if (state !== "opening" && state !== "live") return;

    console.warn(`[Scripts of Folly] The ${definition.name} window keeps its native words.`, error);
    stop_watching();
    close("native");
  };

  const stay = () => {
    if (state !== "opening" || !wanted()) throw LEFT;
  };

  async function open() {
    enter("opening");
    changed = false;
    opening = new AbortController();
    let opened;

    try {
      opened = await open_painting({
        host, panel, definition, pictures, uniforms, open_gpu, stay, fail,
        signal: opening.signal,
        visible: () => near,
      });
    } catch (error) {
      if (error !== LEFT) fail(error);
      else if (state === "opening") {
        enter("waiting");
        sync();
      }

      return;
    }

    // It can fail or leave between its first picture and this line.
    if (state !== "opening") return opened.dispose();

    painting = opened;
    enter("live");

    if (changed || !painting.fits()) refit();

    sync();
  }

  function sync() {
    if (state === "waiting" && wanted()) void open();
    if (state !== "live") return;

    if (forced_colors.matches) close("waiting");
    else if (!wanted()) leave_timer ??= view.setTimeout(close, LEAVE_MS, "waiting");
    else {
      view.clearTimeout(leave_timer);
      leave_timer = null;
      painting.wake();
    }
  }

  function refit() {
    settle_timer = null;

    // An opening window reads every change when it becomes live.
    if (state !== "live") return;

    changed = false;

    try {
      painting.refit();
    } catch (error) {
      fail(error);
    }
  }

  const refit_soon = () => {
    changed = true;

    if (state !== "live") return;

    view.clearTimeout(settle_timer);
    settle_timer = view.setTimeout(refit, SETTLE_MS);
  };

  const on_resize = () => {
    if (state === "live" && !painting.fits()) refit_soon();
  };

  const on_display = () => {
    if (painting) painting.restyle();
    else changed = true;

    sync();
  };

  const is_change = (record) =>
    changes_words(record) && !scene.ignores_mutation(record) && !ignore_mutation(record);

  const words = new MutationObserver((records) => {
    if (records.some(is_change)) refit_soon();
  });
  const size = new ResizeObserver(on_resize);
  const screen = new IntersectionObserver((entries) => {
    near = entries.at(-1).isIntersecting;
    sync();
  }, { rootMargin: NEAR_SCREEN });

  words.observe(host, {
    attributes: true, attributeOldValue: true, characterData: true, childList: true, subtree: true,
  });
  size.observe(host);
  screen.observe(host);
  view.addEventListener("resize", on_resize);
  doc.fonts.addEventListener("loadingdone", refit_soon);
  const leave_display = watch_display(doc, on_display);

  function stop_watching() {
    words.disconnect();
    size.disconnect();
    screen.disconnect();
    view.removeEventListener("resize", on_resize);
    doc.fonts.removeEventListener("loadingdone", refit_soon);
    leave_display();
  }

  enter("waiting");

  return {
    get state() { return state; },

    // For a change that Folly cannot see, such as a new rule in a stylesheet.
    refresh() {
      changed = true;
      refit();
    },

    dispose() {
      if (state === "disposed") return;

      stop_watching();
      close("disposed");
      windows.delete(host);
      delete host.dataset.follyWindow;
      delete host.dataset.follyWindowState;
      host.style.removeProperty("--folly_window_inset_x");
      host.style.removeProperty("--folly_window_inset_y");
    },
  };
}
