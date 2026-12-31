import { engine } from "../engine/index.js";
import { ZONE_RING } from "../engine/abi.generated.js";
import { gpu_lifecycle } from "../gpu/admission.js";
import { create_page_transition } from "../transitions/index.js";
import { watch_browser } from "./browser.js";
import { dispatcher } from "./dispatch.js";
import { destination } from "./doors.js";
import { key, names, uint } from "./names.js";
import { release } from "./residency.js";
import { rooms_for } from "./shadow.js";

export { ZONE_RING };
export { atlas_doors } from "./doors.js";
export { create_zone_preparer } from "./warm.js";

// Install after the host has painted its static document. No boot, fetch or
// history mutation on import. An unavailable engine leaves all links native.
//
// `isolation: "shadow"` gives each zone its own shadow root and keeps the
// zones that the reader left in the document, occluded. With the burn
// transition the old zone then burns away over the live new zone, also on
// Back and Forward. Hooks: on_enter, on_occlude, on_resume, on_evict.
export function create_zone_router(options = {}) {
  const { document: doc = globalThis.document, selector = "main", max_bytes = 0 } = options;
  const view = doc?.defaultView;
  if (!view || new URL(doc.URL).searchParams.has("gpu", "off")) return null;

  const roots = doc.querySelectorAll(selector);
  if (roots.length !== 1) return null;
  const root = roots[0];

  const e = engine(doc);
  const { api } = e;
  if (e.stopped) return null;

  const bytes = view.performance.getEntriesByType("navigation")[0]?.decodedBodySize || root.textContent.length * 2;

  if (!Number.isSafeInteger(max_bytes) || max_bytes < 0) throw new RangeError("Invalid zone budget");
  if (!api.zone_start(1, uint(options.max_parked ?? 3), uint(options.max_warm ?? 4),
    uint(options.max_inflight ?? 2), max_bytes)) throw new Error("Document already has a zone router");

  return connect(options, e, doc, { id: 1, url: key(doc.URL), root, bytes });
}

function connect(options, e, doc, active) {
  const { api } = e;
  const view = doc.defaultView;

  const { urls, identify, lookup, clear } = names(api, active.url);
  const pages = new Map([[1, active]]);
  const restoration = view.history.scrollRestoration;

  const lifetime = new AbortController();
  const transition = create_page_transition({ mode: options.mode, ...options.transition, document: doc });
  const rooms = rooms_for(doc, options, api);

  let warmed = false;

  async function warm() {
    if (warmed) return;
    warmed = true;

    try {
      if (transition.mode() === "burn") await transition.warm();
    } catch (error) {
      console.warn("[folly] zone transition warm failed", error);
    }
  }

  const commands = dispatcher(view, rooms.options, api, pages, urls, transition, {
    change, error, rooms, active: () => active, idle: () => browser.request_idle(),
  });

  function hint(href, priority = 1) {
    const url = destination(doc, href);
    if (!url || lifetime.signal.aborted) return;

    if (identify(url, priority)) browser.request_idle();
  }

  function navigate(href, origin) {
    const url = destination(doc, href);
    if (!url || lifetime.signal.aborted) return Promise.resolve(false);

    return commands.navigate(identify(url), url, origin, false);
  }

  function pop() {
    // location has already changed, including on same-document hash jumps.
    const url = doc.URL;

    return commands.navigate(identify(url), url, undefined, true);
  }

  function error(reason, url, pop) {
    if (options.on_error) options.on_error(reason, url);
    else if (pop || url === doc.URL) view.location.reload();
    else view.location.assign(url);
  }

  function swap(page, previous, frozen, restored, job) {
    function publish() {
      try {
        options.before_swap?.({
          id: page.id, url: job.url, previous_root: previous.root, root: page.root, prepared: page.prepared, restored,
        });
      } catch (error) {
        const pictures = page.frozen;
        page.frozen = undefined;
        release(pictures);
        throw error;
      } finally {
        // History already changed. Leave readable HTML unless the host left.
        if (!lifetime.signal.aborted) {
          rooms.place(previous, page);
          doc.title = page.title;
        }
      }
    }

    urls.get(previous.id).scroll = frozen.scroll;
    active = page;
    pages.set(page.id, page);

    frozen.detach();
    if (lifetime.signal.aborted) return;

    // One lifecycle for each document: the transition above uses it too.
    gpu_lifecycle(doc).swap(() => {
      if (lifetime.signal.aborted) return;

      try {
        publish();
        if (!lifetime.signal.aborted) rooms.enter(previous, page, job, restored, router);
      } finally {
        if (!lifetime.signal.aborted) browser.after_paint(page.root);
      }
    });
  }

  function change(job) {
    const { id, token, url } = job;
    const page = job.page ?? pages.get(id);
    // Parked or occluded.
    const restored = api.zone_ring(id) >= ZONE_RING.PARKED;

    const previous = active;
    const frozen = previous !== page ? rooms.hold(previous) : null;

    if (!api.zone_commit(id, token, frozen?.bytes ?? 0)) {
      release(frozen);
      throw new Error("Zone commit refused");
    }

    try {
      if (!job.pop && url !== doc.URL) view.history.pushState(null, "", url);
    } catch (cause) {
      // The engine advanced but the browser refused publication. Retire
      // this owner rather than keep accepting commands against the old DOM.
      release(frozen);
      dispose();
      error(cause, url, job.pop);
      return false;
    }

    if (lifetime.signal.aborted) {
      release(frozen);
      return false;
    }

    job.page = undefined;
    if (frozen) swap(page, previous, frozen, restored, job);
    if (lifetime.signal.aborted) return false;

    const scroll = job.pop && urls.get(id).scroll;
    scroll_to_target(view, url, scroll, target => rooms.find(page, target));
    if (frozen) options.on_change?.({ id, url, root: page.root, prepared: page.prepared, restored });

    return true;
  }

  function dispose() {
    if (lifetime.signal.aborted) return;

    lifetime.abort();
    unsubscribe();
    transition.dispose();

    if (restoration) view.history.scrollRestoration = restoration;
    commands.stop();
    rooms.dispose(active, pages.values());

    pages.clear();
    clear();
  }

  const router = {
    navigate, hint, dispose, warm_transition: transition.warm,
    get active() { return active.url; },

    ring: href => api.zone_ring(lookup(href, doc.baseURI)),
    visited: href => Boolean(api.zone_visited(lookup(href, doc.baseURI))),

    fact: id => !lifetime.signal.aborted && Boolean(api.zone_fact(uint(id))),
    set_fact: (id, value) => !lifetime.signal.aborted && api.zone_set_fact(uint(id), Boolean(value)),
  };

  const unsubscribe = e.on("transition", (name, persisted) => {
    if (name === "stop") return dispose();

    if (name === "lost" || (name === "hide" && !persisted)) {
      const { prepared } = active;
      active.prepared = undefined;
      // Debit exactly the validated charge, even if the host mutated its handle.
      active.bytes = Math.max(0, active.bytes - (active.prepared_bytes ?? 0));
      active.prepared_bytes = 0;

      release(prepared);
    }

    if (name === "lost" || name === "hide" || name === "swap") commands.interrupt(name);
    commands.drain();
    if (name === "show" || (name === "visibility" && !persisted)) browser.after_paint(active.root);
  });

  const browser = watch_browser(doc, api, lifetime.signal, { drain: commands.drain, hint, navigate, pop, warm });

  try {
    if (restoration) view.history.scrollRestoration = "manual";
    browser.after_paint(active.root);
    rooms.start(active, router);

    return router;
  } catch (cause) {
    dispose();
    throw cause;
  }
}

function scroll_to_target(view, url, saved, find) {
  const hash = new URL(url).hash;
  if (!hash) return saved ? view.scrollTo(...saved) : view.scrollTo(0, 0);

  const id = hash.slice(1);
  let target;

  try { target = decodeURIComponent(id); }
  catch { target = id; }

  const element = find(target);
  if (element) element.scrollIntoView();
  else view.scrollTo(0, 0);
}
