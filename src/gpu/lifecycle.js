import { PAGE_ACTION } from "../engine/abi.generated.js";
import { engine } from "../engine/index.js";
import { create_renderer, dispose_renderer } from "./renderer.js";
import { create_page_budget } from "./budget.js";
import { create_frame_loop } from "./frame_loop.js";
import { present_batch } from "./text_frame.js";
import { restore_snapshot, surfaces } from "./snapshot.js";

const pages = new WeakMap();
const DEAD_PAGE = Object.freeze({
  lifecycle: Object.freeze({
    dead: true, failed: true, retrying: false, renderer: null,
    is_alive: () => false, boot: () => null,
  }),
  leave() {},
});

export function zone_id(zone = 0) {
  if (!Number.isInteger(zone) || zone < 0 || zone > 0xffffffff)
    throw new RangeError("Expected an unsigned 32-bit GPU zone.");

  return zone;
}

function attach(doc, canvas) {
  const parent = doc.body ?? doc.documentElement;

  for (const clone of parent?.querySelectorAll?.(".folly-gpu-canvas") ?? [])
    if (!surfaces.has(clone)) clone.remove();

  if (canvas && canvas.parentElement !== parent) parent?.append(canvas);
}

async function recover(client) {
  try {
    await client.recover();
  } catch (error) {
    console.warn("[Scripts of Folly] Recovery failed.", error);
  }
}

function create_page(e, document_value, { backend = "auto", open_gpu }) {
  const { api } = e;
  const view = document_value.defaultView ?? globalThis;
  const clock = view.setTimeout ? view : globalThis;
  const performance = view.performance ?? globalThis.performance;

  const texts = new Set(), compositions = new Set();
  const groups = [texts, compositions];
  const budget = create_page_budget({ doc: document_value, now: () => performance.now() });

  let renderer = null, opening = null;
  let hold_timer = null, retry_timer = null;
  let detached = false;

  const lifecycle = {
    get renderer() { return renderer; },
    get canvas() { return renderer?.canvas; },
    get dead() { return detached || e.stopped; },
    get failed() { return detached || Boolean(api.page_failed()); },
    get retrying() { return retry_timer !== null; },
    get epoch() { return api.page_epoch() >>> 0; },
    is_alive: (token) => !detached && Boolean(api.page_alive(token)),
    rearm() {
      if (detached) return false;

      const actions = api.page_rearm();
      apply(actions);
      return Boolean(actions & PAGE_ACTION.RECOVER);
    },

    boot() {
      if (detached || !api.page_active()) return null;
      if (!(api.page_begin() & PAGE_ACTION.OPEN)) return opening?.promise ?? renderer;

      const job = { ...Promise.withResolvers(), controller: new AbortController() };
      opening = job;
      void open(job, lifecycle.epoch);

      return job.promise;
    },
  };

  const frame = create_frame_loop({ view, document_value, texts, compositions, budget, lifecycle });

  function drop(recoverable, reason = new Error("The page GPU was released.")) {
    const job = opening, previous = renderer;

    opening = renderer = null;
    job?.controller.abort(reason);
    job?.resolve(null);

    for (const group of groups) {
      for (const item of group) {
        try { item.release(reason, recoverable); }
        catch (error) { console.error("[Scripts of Folly] GPU resource cleanup failed.", error); }
      }
    }

    if (previous) {
      surfaces.delete(previous.canvas);
      dispose_renderer(previous);
      previous.canvas.remove();
    }
  }

  async function open(job, token) {
    const alive = () => lifecycle.is_alive(token);
    const on_lost = (error) => {
      // A shared lease reports loss after its session has already retired
      // this epoch. Only an independent host renderer needs to announce it.
      if (alive()) e.lost(error);
    };

    try {
      const canvas = document_value.createElement("canvas");
      canvas.className = "folly-gpu-canvas";
      canvas.width = canvas.height = 1;
      canvas.hidden = true;
      canvas.setAttribute("aria-hidden", "true");

      const next = await create_renderer(canvas, {
        backend, budget, open: open_gpu, present: present_batch,
        signal: job.controller.signal, is_alive: alive, on_lost,
      });

      if (!next && alive()) throw new Error("GPU startup returned no renderer.");

      const action = next && api.page_accept(token);
      if (!next || !(action & PAGE_ACTION.ACCEPT)) {
        dispose_renderer(next);
        canvas.remove();
        return;
      }

      renderer = next;
      surfaces.add(canvas);
      canvas.dataset.follyRenderer = next.backend;
      apply(action);
      opening = null;
      job.resolve(next);
    } catch (error) {
      const action = api.page_fail(token);
      if (action & PAGE_ACTION.INVALID) return;

      job.reject(error);
      apply(action, error);
      console.warn("[Folly] Native CSS:", error);
    }
  }

  function resume() {
    if (!api.page_active()) return;

    frame.invalidate();
    frame.schedule();
  }

  function motion_changed() {
    frame.reset_motion();
    for (const text of texts) text.restore_all_targets();
    resume();
  }

  function timers(action) {
    if (action & PAGE_ACTION.CLEAR_HOLD) {
      clock.clearTimeout(hold_timer);
      hold_timer = null;
    }
    if (action & PAGE_ACTION.CLEAR_RETRY) {
      clock.clearTimeout(retry_timer);
      retry_timer = null;
    }

    if (action & PAGE_ACTION.HOLD) {
      frame.stop();
      const hold = api.page_hold();
      hold_timer = clock.setTimeout(() => apply(api.page_expire(hold)), api.page_hold_ms());
    }
    if (action & PAGE_ACTION.RETRY) {
      const retry = api.page_retry_token();
      retry_timer = clock.setTimeout(() => apply(api.page_retry(retry)), api.page_retry_ms());
    }
  }

  function detach() {
    detached = true;
    pages.delete(document_value);

    unsubscribe();
    frame.motion?.removeEventListener?.("change", motion_changed);

    frame.dispose();
    budget.dispose();
  }

  function apply(action, reason, transition = false) {
    if (!action) return;
    timers(action);

    // Document transitions have already updated the frame in Rust.
    if (!transition && (action & PAGE_ACTION.DROP)) frame.stop(true);
    if (action & PAGE_ACTION.DETACH) detach();
    if (action & PAGE_ACTION.DROP) drop(Boolean(action & PAGE_ACTION.TRANSIENT), reason);

    if (action & PAGE_ACTION.ATTACH) attach(document_value, renderer?.canvas);

    if (action & PAGE_ACTION.RECOVER) {
      for (const group of groups)
        for (const item of group) void recover(item);
    }

    if (action & PAGE_ACTION.PAUSE)
      for (const text of texts) text.restore_all_targets();
    if (action & PAGE_ACTION.RESUME) resume();
  }

  const unsubscribe = e.on("transition", (name, value) => {
    const reason = name === "lost" || name === "stop" ? value : undefined;
    apply(api.page_take_actions(), reason, true);
  });

  frame.motion?.addEventListener?.("change", motion_changed);

  return { texts, compositions, frame, lifecycle, budget, apply };
}

export function join_gpu_page(document_value, options, client, kind) {
  const e = engine(document_value);
  if (kind === "text") restore_snapshot(client.root);
  if (e.stopped) return DEAD_PAGE;

  let page = pages.get(document_value);
  if (!page) {
    page = create_page(e, document_value, options);
    pages.set(document_value, page);
  }

  const { zone = 0 } = options;
  const clients = kind === "text" ? page.texts : page.compositions;
  if (clients.has(client)) throw new Error("GPU client already joined this page.");

  const actions = e.api.page_join(zone);
  if (actions & PAGE_ACTION.INVALID) throw new RangeError("Too many GPU clients.");

  // A visible join may recover the old clients. The new client cannot use
  // its membership until the caller receives it below.
  page.apply(actions);
  clients.add(client);

  return {
    frame: page.frame, lifecycle: page.lifecycle, budget: page.budget,
    leave() {
      if (clients.delete(client) && !page.lifecycle.dead)
        page.apply(e.api.page_leave(zone));
    },
  };
}
