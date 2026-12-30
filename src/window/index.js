import { WINDOW_ACTION as ACTION, WINDOW_STATE as STATE } from "../engine/abi.generated.js";
import { engine } from "../engine/index.js";
import { effect_seed } from "../gpu/parameters.js";
import { held_windows, restore_snapshot, windows } from "../gpu/snapshot.js";
import { observe_window } from "./observe.js";
import { open_painting, uses_awakening } from "./painting.js";

export { pointer_light } from "./light.js";
export { letters } from "./pictures.js";

const STATES = {
  [STATE.WAITING]: "waiting",
  [STATE.OPENING]: "opening",
  [STATE.LIVE]: "live",
  [STATE.NATIVE]: "native",
  [STATE.DISPOSED]: "disposed",
};

function timers(e, id, view, apply) {
  const { api } = e;
  let leave, settle, drawn;

  return (actions) => {
    if (actions & (ACTION.CLOSE | ACTION.CANCEL_LEAVE)) view.clearTimeout(leave);
    if (actions & (ACTION.CLOSE | ACTION.REFIT | ACTION.SETTLE | ACTION.DEFER))
      view.clearTimeout(settle);

    if (actions & ACTION.LEAVE)
      leave = view.setTimeout(() => apply(api.window_leave(id)), api.window_leave_ms());
    if (actions & ACTION.SETTLE)
      settle = view.setTimeout(() => apply(api.window_refresh(id)), api.window_settle_ms());

    if (actions & (ACTION.CLOSE | ACTION.REFIT | ACTION.RECOVER)) {
      drawn?.();
      drawn = null;
    }
    if (actions & ACTION.DEFER) drawn ??= e.on("drawn", () => apply(api.window_drawn(id)));
  };
}

function supports_windows(view) {
  return view.AbortController && view.MutationObserver && view.ResizeObserver && view.IntersectionObserver;
}

// The DOM always shows native ink until a current painting has drawn.
export function open_window(host, definition, options = {}) {
  if (windows.has(host)) throw new Error("This element already has a window.");

  const doc = host.ownerDocument;
  const view = doc.defaultView ?? globalThis;
  const e = engine(doc);

  restore_snapshot(host);

  const [x, y] = definition.inset ?? [0, 0];
  let handle, disposed = false;

  function dispose() {
    if (disposed) return;

    disposed = true;

    try {
      handle?.dispose();
    } finally {
      windows.delete(host);
      held_windows.get(host)?.release();

      delete host.dataset.follyWindow;
      delete host.dataset.follyWindowState;

      host.style.removeProperty("--folly_window_inset_x");
      host.style.removeProperty("--folly_window_inset_y");
    }
  }

  try {
    if (!e.stopped && supports_windows(view)) handle = mount(host, definition, options, e, view);

    windows.add(host);
    host.dataset.follyWindow = definition.name;
    host.dataset.follyWindowState = handle?.state() ?? "native";

    host.style.setProperty("--folly_window_inset_x", `${x}px`);
    host.style.setProperty("--folly_window_inset_y", `${y}px`);

    if (handle) handle.connect();
    else held_windows.get(host)?.release();
  } catch (error) {
    dispose();
    throw error;
  }

  return {
    get state() { return disposed ? "disposed" : handle?.state() ?? "native"; },
    refresh() { if (!disposed) handle?.refresh(); },
    dispose,
  };
}

function mount(host, definition, options, e, view) {
  const { panel = host, open_gpu, ignore_mutation = () => false } = options;
  const doc = host.ownerDocument;
  const forced = view.matchMedia?.("(forced-colors: active)");

  const connected = () => host.isConnected && host.ownerDocument === doc;

  const restored = held_windows.has(host);
  const progressive = uses_awakening(definition) && !restored;
  const pictures = { ...definition.pictures, ...options.pictures };

  const uniforms = {
    seed: effect_seed(host.dataset.follyWindowSeed ?? definition.name),
    frame_radius: definition.radius ?? 0,
    ...definition.values?.(panel),
  };

  if (restored) uniforms.awake = 1;

  const { api } = e;
  const id = api.window_create();

  if (!id) throw new RangeError("No window handle available.");

  const state = () => STATES[api.window_state(id)];
  const schedule = timers(e, id, view, apply);
  const display = () => apply(api.window_display(id, connected(), Boolean(forced?.matches)));

  let painting, opening, unobserve, unsubscribe;

  function commit(opened, token) {
    const actions = api.window_commit(id, token, !opened.fits());

    if (actions & ACTION.DISCARD) {
      opened.dispose();
      return;
    }

    painting = opened;
    host.dataset.follyWindowState = state();

    // The replacement has both a render report and a browser-facing copy.
    held_windows.get(host)?.release();
    apply(actions);
  }

  function fail(error, token) {
    const actions = api.window_fail(id, token);

    apply(actions);
    if (actions & ACTION.NATIVE) console.warn("[Folly] Native window:", definition.name, error);
  }

  function open() {
    const controller = new view.AbortController();
    const job = { controller, token: api.window_token(id) };

    opening = job;

    const stay = () => {
      if (controller.signal.aborted) return false;
      if (!connected() || forced?.matches) display();

      return Boolean(api.window_opening(id, job.token));
    };

    if (!stay()) return;

    const reject = (error) => fail(error, job.token);

    void open_painting({
      host, panel, definition, pictures, open_gpu, zone: options.zone, signal: controller.signal,
      uniforms: { time: 0, ...uniforms }, progressive, stay, fail: reject,

      token: () => job.token,
      visible: () => Boolean(api.window_visible(id, job.token)),
      present: commit,
    }).catch(reject);
  }

  function close() {
    const old = opening;

    opening = painting = null;
    old?.controller.abort();
  }

  function update_host(actions) {
    if (actions & (ACTION.OPEN | ACTION.CLOSE | ACTION.NATIVE | ACTION.RECOVER))
      host.dataset.follyWindowState = state();

    if (actions & (ACTION.CLOSE | ACTION.NATIVE | ACTION.RECOVER))
      held_windows.get(host)?.release();
  }

  function apply(actions) {
    if (!actions || actions & ACTION.INVALID) return;

    schedule(actions);
    update_host(actions);

    if (actions & ACTION.NATIVE) disconnect();
    if (actions & ACTION.CLOSE) close();
    if (actions & ACTION.RECOVER) opening.token = api.window_token(id);

    if (actions & ACTION.OPEN) open();
    if (actions & ACTION.WAKE) painting.wake();
    if (actions & ACTION.RESTYLE) painting.restyle();

    if (actions & ACTION.REFIT) refit();
  }

  function refit() {
    const token = opening.token;

    try {
      painting.refit();
    } catch (error) {
      fail(error, token);
    }
  }

  function connect() {
    unsubscribe = e.on("transition", () => apply(api.window_take_actions(id)));

    unobserve = observe_window(host, ignore_mutation, {
      connected, display, progressive,
      changed: () => apply(api.window_changed(id)),
      near: (near) => apply(api.window_update(id, near, connected(), Boolean(forced?.matches))),

      resize() {
        if (painting && !painting.fits()) apply(api.window_changed(id));
      },
    });
  }

  function disconnect() {
    unobserve?.();
    unsubscribe?.();
    unobserve = unsubscribe = null;
  }

  return {
    state, connect,
    refresh: () => apply(api.window_refresh(id)),
    dispose() {
      disconnect();
      apply(api.window_dispose(id));
    },
  };
}
