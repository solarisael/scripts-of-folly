import { through_clip } from "../transitions/burn_soft.js";
import { cost, discard, entered, evicted, light_rooms, mount } from "./residency.js";

// Shadow isolation: each zone lives in the shadow root of its own
// <div data-folly-zone>. The rules and the ids of two zones cannot meet, so
// two zones can be in the document at the same time.
//
// A zone has one of three states:
//   active    in flow, visible and interactive.
//   leaving   on top of the active zone, inert, while a transition burns it.
//   occluded  in the document but hidden, inert and without layout cost.
//
// The static document is not changed until a router starts. Without script
// the reader and a crawler get the plain <main>.
const ZONE = "data-folly-zone";
const STAGE = "data-folly-stage";

const media_of = media => (media ?? "").trim().toLowerCase();

function scoped(text, media) {
  return media && media !== "all" ? `@media ${media}{${text}}` : text;
}

// The stylesheets of one router. There is one CSSStyleSheet for each URL and
// media, and for each inline text in a directory. All the zones that use the
// stylesheet adopt the same object.
function sheet_library(view, options) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  // A stylesheet, or the request for it while it loads.
  const cache = new Map();

  // Relative url() values resolve against `base`, not against the live page.
  function construct(key, text, base, href) {
    const sheet = new view.CSSStyleSheet({ baseURL: base });

    sheet.replaceSync(options.adopt_css?.(text, href) ?? text);
    cache.set(key, sheet);

    return sheet;
  }

  const sheet_of = (key, text, base, href) => cache.get(key) ?? construct(key, text, base, href);

  // The same inline text can name other files from another directory.
  const inline = (text, base) => sheet_of(`${new URL(".", base).href}\n${text}`, text, base);

  // The stylesheets that the browser already applied to the first page.
  function live_sheets(doc) {
    const sheets = [];

    for (const sheet of doc.styleSheets ?? []) {
      if (sheet.disabled) continue;

      const { href } = sheet;
      const media = media_of(sheet.media?.mediaText);
      let text;

      // The rules of a stylesheet from another origin are not readable.
      try { text = Array.from(sheet.cssRules, rule => rule.cssText).join("\n"); }
      catch (error) {
        console.warn("[folly] zone stylesheet is not readable", href, error);
        continue;
      }

      text = scoped(text, media);
      sheets.push(href ? sheet_of(`${href}\n${media}`, text, href, href) : inline(text, doc.baseURI));
    }

    return sheets;
  }

  // A page without one of its stylesheets is still readable. A failure does
  // not stop the navigation.
  async function load(key, href, media) {
    const fetch = options.fetch ?? view.fetch.bind(view);
    let text;

    try {
      const response = await fetch(href, { signal, headers: { Accept: "text/css" } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      text = await response.text();
    } catch (error) {
      if (!signal.aborted) console.warn("[folly] zone stylesheet did not load", href, error);
      return;
    }

    if (!signal.aborted) return construct(key, scoped(text, media), href, href);
  }

  // Pages that load at the same time share one request. It belongs to the
  // router, so a page that is canceled does not stop it for the others. A
  // request that gave no stylesheet stays out of the cache.
  function request(key, href, media) {
    const pending = load(key, href, media).finally(() => {
      if (cache.get(key) === pending) cache.delete(key);
    });

    cache.set(key, pending);

    return pending;
  }

  // The stylesheets in the head of a fetched page, in document order.
  async function fetched_sheets(page, url, cancel) {
    const nodes = page.head?.querySelectorAll("link[rel~=stylesheet][href]:not([disabled]),style") ?? [];

    const sheets = await Promise.all(Array.from(nodes, (node) => {
      const media = media_of(node.getAttribute("media"));

      // DOMParser gives the page the base of the live document, so resolve
      // against the URL of the page.
      if (!node.hasAttribute("href")) return inline(scoped(node.textContent, media), url);

      const name = node.getAttribute("href").trim();
      const href = name && URL.parse(name, url)?.href;
      if (!href) return;

      const key = `${href}\n${media}`;

      return cache.get(key) ?? request(key, href, media);
    }));

    cancel.throwIfAborted();

    return sheets.filter(Boolean);
  }

  function dispose() {
    lifetime.abort();
    cache.clear();
  }

  return { live_sheets, fetched_sheets, dispose };
}

// What the reader sees behind a zone, as one opaque background. The colors
// of the ancestors show through a transparent zone, up to the body and the
// document element. The Canvas color is behind all of them.
function backdrop(view, host) {
  const layers = [];

  for (let node = host; node; node = node.parentElement) {
    const color = view.getComputedStyle(node).backgroundColor;

    // A computed color has an alpha component only when it is not opaque.
    // The stylesheet of the host page can already make the zone opaque.
    if (!/^rgba|\//.test(color)) return node === host ? "" : [...layers, color].join();
    if (!/[,/] *0\)$/.test(color)) layers.push(`linear-gradient(${color},${color})`);
  }

  return [...layers, "Canvas"].join();
}

function set_state(host, state) {
  const active = state === "active";
  const occluded = state === "occluded";

  host.setAttribute(ZONE, state);
  host.inert = !active;

  if (occluded) host.setAttribute("aria-hidden", "true");
  else host.removeAttribute("aria-hidden");

  Object.assign(host.style, {
    contentVisibility: occluded ? "hidden" : "visible",
    contain: occluded ? "strict" : "none",
    zIndex: state === "leaving" ? "2" : active ? "1" : "0",
    pointerEvents: active ? "" : "none",
  });

  // Only a leaving zone is pinned to the screen, opaque and clipped.
  if (state !== "leaving")
    Object.assign(host.style, {
      position: "relative", left: "", top: "", width: "", minHeight: "", background: "", clipPath: "",
    });
}

export function shadow_rooms(doc, options, api) {
  const view = doc.defaultView;
  const now = () => view.performance.now();
  const library = sheet_library(view, options);

  let stage;

  const detail = ({ id, url, root, host, prepared }) => ({ id, url, root, host, prepared });

  function build(page, sheets) {
    const host = doc.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });

    host.style.gridArea = "1 / 1";
    host.style.minWidth = "0";

    shadow.adoptedStyleSheets = sheets;
    page.host = host;
    page.sheets = undefined;

    return shadow;
  }

  // The first page moves from the light DOM into its zone. Its nodes and
  // their listeners stay the same objects.
  function adopt(page) {
    stage = doc.createElement("div");
    stage.setAttribute(STAGE, "");
    Object.assign(stage.style, { display: "grid", isolation: "isolate" });

    const shadow = build(page, library.live_sheets(doc));

    page.root.replaceWith(stage);
    shadow.append(page.root);
    stage.append(page.host);

    page.room = "active";
    set_state(page.host, "active");
  }

  function occlude(page) {
    if (page.room !== "leaving") return;

    page.room = "occluded";
    set_state(page.host, "occluded");

    api.zone_set_occluded(page.id, true);
    api.vram_set_zone_occluded(page.id, true, now());
    options.on_occlude?.(detail(page));
  }

  function enter(page) {
    if (page.host) api.vram_set_zone_occluded(page.id, false, now());
    else build(page, page.sheets ?? []).append(page.root);

    if (page.host.parentNode !== stage) stage.append(page.host);

    page.room = "active";
    set_state(page.host, "active");
  }

  // The old zone keeps its place on the screen while the document scrolls
  // to the place of the new zone. The new zone is under it, so the old zone
  // is opaque and covers the screen down to the bottom.
  function leave(page, direct) {
    const { host } = page;
    page.room = "leaving";

    if (!direct) return;

    const { left, top, width } = host.getBoundingClientRect();
    const background = backdrop(view, host);
    page.offset = [left, top];

    set_state(host, "leaving");
    Object.assign(host.style, {
      position: "fixed", left: `${left}px`, top: `${top}px`, width: `${width}px`,
      minHeight: `calc(100vh - ${top}px)`, background,
    });
  }

  function clip(page, frame) {
    if (page?.room !== "leaving") return;

    page.host.style.clipPath = through_clip(frame, page.offset[0], page.offset[1]);
  }

  function evict(page) {
    discard(page);

    page.host?.remove();
    page.room = undefined;
    evicted(options, page);
  }

  // Leave the active page readable in the light DOM.
  function dispose(active, pages) {
    if (stage?.isConnected && active?.root) stage.replaceWith(active.root);
    else stage?.remove();

    stage = undefined;
    for (const page of pages) discard(page);
    library.dispose();
  }

  // The counterpart of park: the zone keeps its nodes and its mount.
  function hold(page) {
    return {
      scroll: [view.scrollX, view.scrollY],
      bytes: page.bytes + cost(page.handle?.bytes),
      dispose() {},
      detach() { page.title = doc.title; },
    };
  }

  // This runs also when before_swap throws: the active page always has a
  // host. The new zone is in place before a hook of the host page can throw.
  function place(previous, page, job) {
    job.leaving = previous;

    leave(previous, job.direct);
    enter(page);

    if (!job.direct) occlude(previous);
  }

  // A zone that stayed in the document keeps its first mount. A zone whose
  // mount failed, or never ran, mounts on its next entry.
  function first_mount(page, router, restored) {
    mount(page, options, router, restored);
    page.mounted = true;
  }

  // The layers of a direct burn. The old zone stays over the new one from
  // `begin` to `done`, and each frame clips it to the part that still burns.
  // A change inside the active zone has no second zone to burn through.
  function layers(job, active) {
    if (job.id === active.id) return;

    return {
      begin() { job.direct = true; },
      frame(frame) { clip(job.leaving, frame); },
      done() {
        // A burn can end before the swap. The old zone then leaves at once.
        job.direct = false;
        if (job.leaving) occlude(job.leaving);
      },
    };
  }

  // An id in a shadow zone is not an id of the document.
  const find = (page, id) => page.host?.shadowRoot.getElementById(id) ?? doc.getElementById(id);

  return {
    options: { ...options, zone_styles: library.fetched_sheets },
    direct: true,
    start(page, router) {
      adopt(page);
      first_mount(page, router, false);
    },
    hold, layers, find, evict, dispose, place,
    enter(page, job, restored, router) {
      if (page.mounted) options.on_resume?.(detail(page));
      else first_mount(page, router, restored);

      entered(options, page, job.url, restored);
    },
  };
}

// One interface for both isolation modes. The router does not ask which.
export function rooms_for(doc, options, api) {
  return options.isolation === "shadow" ? shadow_rooms(doc, options, api) : light_rooms(doc, options);
}
