import { engine } from "../engine/index.js";
import { ZONE_RING } from "../engine/abi.generated.js";
import { gpu_lifecycle } from "../gpu/admission.js";
import { create_page_transition } from "../transitions/index.js";
import { watch_browser } from "./browser.js";
import { dispatcher } from "./dispatch.js";
import { destination } from "./doors.js";
import { discard, mount, park, release } from "./residency.js";

export { ZONE_RING };
export { atlas_doors } from "./doors.js";
export { create_zone_preparer } from "./warm.js";

function key(url) {
  const hash = url.indexOf("#");
  return hash < 0 ? url : url.slice(0, hash);
}

function uint(value) {
  if (value !== (value >>> 0)) throw new RangeError("Expected an unsigned 32-bit number");
  return value;
}

// Install after the host has painted its static document. No boot, fetch or
// history mutation on import. An unavailable engine leaves all links native.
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

  const urls = [null, active.url];
  const ids = new Map([[active.url, 1]]);
  const pages = new Map([[1, active]]);

  const lifetime = new AbortController();
  const gpu = gpu_lifecycle(doc);
  const transition = create_page_transition({ document: doc, mode: options.mode });

  const commands = dispatcher(view, options, api, pages, urls, transition, {
    change, error, idle: () => browser.request_idle(),
  });

  function id_for(url) {
    const name = key(url);
    if (!ids.has(name)) ids.set(name, urls.push(name) - 1);
    return ids.get(name);
  }

  function lookup(href) {
    return ids.get(key(new URL(href, doc.baseURI).href)) ?? 0;
  }

  function hint(href, priority = 1) {
    const url = destination(doc, href);
    if (!url || lifetime.signal.aborted) return;

    api.zone_hint(id_for(url), uint(priority));
    browser.request_idle();
  }

  function navigate(href, origin) {
    const url = destination(doc, href);
    if (!url || lifetime.signal.aborted) return Promise.resolve(false);

    return commands.navigate(id_for(url), url, origin, false);
  }

  function pop() {
    // location has already changed, including on same-document hash jumps.
    const url = doc.URL;

    return commands.navigate(id_for(url), url, undefined, true);
  }

  function error(reason, url) {
    if (options.on_error) options.on_error(reason, url);
    else view.location.assign(url);
  }

  function swap(page, previous, frozen, restored) {
    active = page;
    pages.set(page.id, page);
    frozen.detach();

    gpu.swap(() => {
      previous.root.replaceWith(page.root);
      doc.title = page.title;
      mount(page, options, router, restored);
    });
    browser.after_paint(page.root);
  }

  function change(job, accept) {
    const { id, token, url } = job;
    const page = job.page ?? pages.get(id);
    const restored = api.zone_ring(id) === ZONE_RING.PARKED;

    const previous = active;
    const frozen = previous !== page ? park(previous, view) : null;

    try {
      if (!job.pop && url !== doc.URL) view.history.pushState(null, "", url);
      if (!api.zone_commit(id, token, frozen?.bytes ?? 0)) throw new Error("Zone commit refused");
    } catch (cause) {
      release(frozen);
      throw cause;
    }

    accept();
    if (frozen) swap(page, previous, frozen, restored);
    if (!job.pop) scroll_to_target(view, url);

    if (frozen) options.on_change?.({ id, url, root: page.root, restored });
  }

  function dispose() {
    if (lifetime.signal.aborted) return;

    lifetime.abort();
    unsubscribe();
    transition.dispose();

    api.zone_stop();
    commands.drain();
    for (const page of pages.values()) discard(page);

    pages.clear();
    ids.clear();
    urls.length = 0;
  }

  const router = {
    navigate, hint, dispose,
    get active() { return active.url; },

    ring: href => api.zone_ring(lookup(href)),
    visited: href => Boolean(api.zone_visited(lookup(href))),

    fact: id => !lifetime.signal.aborted && Boolean(api.zone_fact(uint(id))),
    set_fact: (id, value) => !lifetime.signal.aborted && api.zone_set_fact(uint(id), Boolean(value)),
  };

  const unsubscribe = e.on("transition", (name, persisted) => {
    if (name === "stop") return dispose();

    if (name === "lost" || (name === "hide" && !persisted)) {
      release(active.prepared);
      active.prepared = undefined;
    }

    commands.drain();
    if (name === "show" || (name === "visibility" && !persisted)) browser.after_paint(active.root);
  });

  const browser = watch_browser(doc, api, lifetime.signal, { drain: commands.drain, hint, navigate, pop });

  try {
    browser.after_paint(active.root);
    mount(active, options, router, false);

    return router;
  } catch (cause) {
    dispose();
    throw cause;
  }
}

function scroll_to_target(view, url) {
  const hash = new URL(url).hash;
  if (!hash) return view.scrollTo(0, 0);

  const id = hash.slice(1);
  let target;

  try { target = decodeURIComponent(id); }
  catch { target = id; }

  view.document.getElementById(target)?.scrollIntoView();
}
