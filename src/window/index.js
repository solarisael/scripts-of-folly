import { engine } from "../engine/index.js";
import { watch_display } from "../gpu/display_watch.js";
import { effect_seed } from "../gpu/parameters.js";
import { restore_snapshot, windows } from "../gpu/snapshot.js";
import { is_internal_node } from "../gpu/targets.js";
import { scene_for } from "../scene/index.js";
import { open_painting } from "./painting.js";

export { pointer_light } from "./light.js";
export { letters } from "./pictures.js";

const STATES = ["waiting", "opening", "live", "native", "disposed"];
const LEFT = Symbol();

const is_look = (name) =>
  ["class", "style", "hidden"].includes(name) ||
  name.startsWith("data-text-fx") || name.startsWith("data-block-fx");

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

function observe(host, ignore, send, resize) {
  const doc = host.ownerDocument;
  const scene = scene_for(doc);
  const changed = () => send(208);
  const words = new MutationObserver((records) => {
    if (records.some((r) => changes_words(r) && !scene.ignores_mutation(r) && !ignore(r))) changed();
  });
  const size = new ResizeObserver(resize);
  const screen = new IntersectionObserver((entries) => {
    send(entries.at(-1).isIntersecting ? 201 : 202);
  }, { rootMargin: "240px" });

  words.observe(host, {
    attributes: true, attributeOldValue: true, characterData: true, childList: true, subtree: true,
  });
  size.observe(host);
  screen.observe(host);
  doc.defaultView.addEventListener("resize", resize);
  doc.fonts.addEventListener("loadingdone", changed);
  const leave = watch_display(doc, () => send(218));

  return () => {
    words.disconnect();
    size.disconnect();
    screen.disconnect();
    doc.defaultView.removeEventListener("resize", resize);
    doc.fonts.removeEventListener("loadingdone", changed);
    leave();
  };
}

// The DOM always shows native ink until a current painting has drawn.
export function open_window(host, definition, options = {}) {
  if (windows.has(host)) throw new Error("This element already has a window.");

  restore_snapshot(host);
  const { panel = host, open_gpu, ignore_mutation = () => false } = options;
  const doc = host.ownerDocument;
  const view = doc.defaultView;
  const forced = view.matchMedia("(forced-colors: active)");
  const pictures = { ...definition.pictures, ...options.pictures };
  const [x, y] = definition.inset ?? [0, 0];
  const uniforms = {
    seed: effect_seed(host.dataset.follyWindowSeed ?? definition.name),
    frame_radius: definition.radius ?? 0,
    ...definition.values?.(panel),
  };
  const e = engine(doc);
  const id = e.step(200);
  if (!id) throw new RangeError("Window limit: 256.");

  const state = () => STATES[e.step(214, id)];
  const env = () => +host.isConnected | (forced.matches << 1) | (e.step(100) << 2);
  const attachment = new MutationObserver(() => {
    if (!host.isConnected) send(203);
  });
  let painting, controller, leave, settle, drawn;

  windows.add(host);
  host.dataset.follyWindow = definition.name;
  host.dataset.follyWindowState = state();
  host.style.setProperty("--folly_window_inset_x", `${x}px`);
  host.style.setProperty("--folly_window_inset_y", `${y}px`);

  function close() {
    attachment.disconnect();
    host.dataset.follyWindowState = state();
    const old = painting;
    painting = null;
    controller?.abort();
    old?.dispose();
  }

  function fail(error, token) {
    if (send(206, token) && error !== LEFT)
      console.warn("[Folly] Native window:", definition.name, error);
  }

  async function open(token) {
    host.dataset.follyWindowState = state();
    controller = new AbortController();
    attachment.observe(doc, { subtree: true, childList: true });
    const stay = () => {
      if (!e.step(204, id, env(), token)) throw LEFT;
    };
    let opened;

    try {
      opened = await open_painting({
        host, panel, definition, pictures, open_gpu, stay, signal: controller.signal,
        uniforms: { time: 0, ...uniforms },
        fail: (error) => fail(error, token),
        visible: () => Boolean(e.step(207, id, env(), token)),
      });
      stay();
      const misfit = !opened.fits();
      attachment.disconnect();
      painting = opened;
      send(205, token, misfit);
    } catch (error) {
      opened?.dispose();
      fail(error, token);
    }
  }

  function timers(actions) {
    if (actions & (2 | 32)) view.clearTimeout(leave);
    if (actions & (2 | 8 | 64 | 256)) view.clearTimeout(settle);
    if (actions & 16) leave = view.setTimeout(() => send(211), e.step(220));
    if (actions & 64) settle = view.setTimeout(() => send(209), e.step(221));

    if (actions & (2 | 8)) {
      drawn?.();
      drawn = null;
    }
    if (actions & 256) drawn ??= e.on("drawn", () => send(210));
  }

  function send(op, token, misfit) {
    const actions = e.step(op, id, env(), token, misfit);
    if (op === 205) host.dataset.follyWindowState = state();
    if (!actions) return 0;

    timers(actions);
    if (actions & 1) void open(e.step(215, id));
    if (actions & 2) close();
    if (actions & 4) painting.wake();
    if (actions & 512) painting.restyle();
    if (actions & 8) {
      try {
        painting.refit();
      } catch (error) {
        fail(error, e.step(215, id));
      }
    }

    return actions;
  }

  const unsubscribe = [
    observe(host, ignore_mutation, send, () => {
      if (painting && !painting.fits()) send(208);
    }),
    e.on("swap", () => send(212)), e.on("swapped", () => send(219)),
    e.on("hide", () => send(216)), e.on("show", () => send(217)),
    e.on("stop", dispose),
  ];

  function dispose() {
    if (!send(213)) return;

    for (const off of unsubscribe) off();
    windows.delete(host);
    delete host.dataset.follyWindow;
    delete host.dataset.follyWindowState;
    host.style.removeProperty("--folly_window_inset_x");
    host.style.removeProperty("--folly_window_inset_y");
  }

  return {
    get state() { return state(); },
    refresh() { send(209); },
    dispose,
  };
}
