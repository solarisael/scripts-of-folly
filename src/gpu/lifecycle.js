import { engine } from "../engine/index.js";
import { create_renderer, dispose_renderer } from "./renderer.js";
import { create_frame_budget } from "./budget.js";
import { create_frame_loop } from "./frame_loop.js";
import { present_batch } from "./text_frame.js";
import { restore_snapshot } from "./snapshot.js";

const pages = new WeakMap();

export function zone_id(zone = 0) {
  if (!Number.isInteger(zone) || zone < 0 || zone >= 16)
    throw new RangeError("Expected GPU zone 0–15.");

  return zone;
}

function attach(doc, canvas) {
  const parent = doc.body || doc.documentElement;

  for (const clone of parent?.querySelectorAll?.(".folly-gpu-canvas") ?? [])
    if (clone !== canvas) clone.remove();

  if (canvas && canvas.parentElement !== parent) parent?.append(canvas);
}

function create_page(document_value, { backend = "auto", open_gpu }) {
  const e = engine(document_value);
  const view = document_value.defaultView;
  const clock = view.setTimeout ? view : globalThis;
  const texts = new Set(), compositions = new Set();
  const budget = create_frame_budget({ doc: document_value, now: () => view.performance.now() });

  let renderer = null, opening = null, timer;
  const lifecycle = {
    get renderer() { return renderer; },
    get canvas() { return renderer?.canvas; },
    get dead() { return Boolean(e.step(65)); },
    get failed() { return Boolean(e.step(64)); },
    get epoch() { return e.step(62); },
    is_alive: (token) => Boolean(e.step(63, token)),
    rearm: () => apply(e.step(60)),
    boot() {
      if (e.step(53) & 16) {
        const job = { ...Promise.withResolvers(), controller: new AbortController() };

        opening = job;
        void open(job, lifecycle.epoch);
        return job.promise;
      }
      return opening?.promise ?? renderer;
    },
  };
  const frame = create_frame_loop({ view, document_value, texts, compositions, budget, lifecycle });

  function drop(reason = new Error("The page GPU was released.")) {
    const job = opening, previous = renderer;

    opening = renderer = null;
    job?.controller.abort(reason);
    job?.resolve(null);
    frame.stop(true);

    for (const group of [texts, compositions]) {
      for (const item of group) {
        try { item.release(reason); }
        catch (error) { console.error("[Scripts of Folly] GPU resource cleanup failed.", error); }
      }
    }

    dispose_renderer(previous);
    previous?.canvas.remove();
  }

  async function open(job, token) {
    const fail = (error) => {
      const action = e.step(55, token);
      if (!action) return;

      job.reject(error);
      apply(action, error);
      console.warn("[Folly] Native CSS:", error);
    };
    try {
      const canvas = document_value.createElement("canvas");
      canvas.className = "folly-gpu-canvas";
      canvas.width = canvas.height = 1;
      canvas.hidden = true;
      canvas.setAttribute("aria-hidden", "true");

      const next = await create_renderer(canvas, {
        backend, budget, open: open_gpu, present: present_batch, signal: job.controller.signal,
        is_alive: () => lifecycle.is_alive(token), on_lost: fail,
      });

      const action = e.step(54, token);
      if (!(action & 32)) {
        dispose_renderer(next);
        canvas.remove();
        return;
      }

      renderer = next;
      renderer.canvas.dataset.follyRenderer = next.backend;
      apply(action);
      opening = null;
      job.resolve(next);
    } catch (error) {
      fail(error);
    }
  }

  function pause() {
    frame.stop();
    for (const text of texts) text.restore_all_targets();
  }
  function resume() {
    if (!e.step(69)) return;
    frame.invalidate();
    frame.schedule();
  }
  const visibility = () => document_value.visibilityState === "hidden" ? pause() : resume();
  const motion_changed = () => {
    frame.reset_motion();
    for (const text of texts) text.restore_all_targets();
    resume();
  };

  function apply(action, reason) {
    if (action & 2) clock.clearTimeout(timer);

    if (action & 1) {
      frame.stop();
      const hold = e.step(68);
      timer = clock.setTimeout(() => apply(e.step(52, hold)), action >>> 16);
    }
    if (action & 256) {
      const token = lifecycle.epoch;
      timer = clock.setTimeout(() => apply(e.step(61, token)), action >>> 16);
    }

    if (action & 4) drop(reason);
    if (action & 8) {
      for (const off of listeners) off();
      document_value.removeEventListener("visibilitychange", visibility);
      frame.motion?.removeEventListener?.("change", motion_changed);
      frame.dispose();
      budget.dispose();
      pages.delete(document_value);
    }

    if (action & 64) attach(document_value, renderer?.canvas);
    if (action & 128) {
      for (const group of [texts, compositions])
        for (const item of group)
          item.recover().catch((error) => console.warn("[Scripts of Folly] Recovery failed.", error));
    }
    if (action & 512) pause();
    if (action & 1024) resume();
  }

  const listeners = [
    e.on("swap", () => apply(e.step(67))),
    e.on("swapped", () => apply(e.step(56))),
    e.on("hide", (persisted) => apply(e.step(57, +persisted))),
    e.on("show", () => apply(e.step(58))),
    e.on("stop", (reason) => apply(e.step(59), reason)),
  ];

  document_value.addEventListener("visibilitychange", visibility);
  frame.motion?.addEventListener?.("change", motion_changed);
  return { texts, compositions, frame, lifecycle, budget, e, apply };
}

export function join_gpu_page(document_value, options, client, kind) {
  const zone = options.zone ?? 0;
  if (kind === "text") restore_snapshot(client.root);

  let page = pages.get(document_value);
  if (!page) {
    page = create_page(document_value, options);
    pages.set(document_value, page);
    if (page.e.step(11)) page.apply(page.e.step(59) || 8);
  }

  const clients = kind === "text" ? page.texts : page.compositions;
  clients.add(client);
  page.apply(page.e.step(50, zone));

  return {
    frame: page.frame, lifecycle: page.lifecycle, budget: page.budget,
    leave() {
      if (clients.delete(client)) page.apply(page.e.step(51, zone));
    },
  };
}
