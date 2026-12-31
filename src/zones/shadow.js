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
const caches = new WeakMap();

// One CSSStyleSheet for each stylesheet URL or inline text. All the zones
// of a document that use the stylesheet adopt the same object.
function sheet_cache(view) {
  if (!caches.has(view)) caches.set(view, new Map());

  return caches.get(view);
}

function scoped(text, media) {
  return media && media !== "all" ? `@media ${media}{${text}}` : text;
}

function construct(view, options, key, text, href) {
  const cache = sheet_cache(view);
  const cached = cache.get(key);
  if (cached) return cached;

  // Relative url() values resolve against the stylesheet, not the page.
  const sheet = new view.CSSStyleSheet(href ? { baseURL: href } : undefined);

  sheet.replaceSync(options.adopt_css?.(text, href) ?? text);
  cache.set(key, sheet);

  return sheet;
}

// The stylesheets that the browser already applied to the first page.
function live_sheets(doc, options) {
  const view = doc.defaultView;
  const sheets = [];

  for (const sheet of doc.styleSheets ?? []) {
    if (sheet.disabled) continue;

    const media = sheet.media?.mediaText;
    const key = sheet.href ? `${sheet.href}\n${media}` : null;
    const cached = key && sheet_cache(view).get(key);

    if (cached) {
      sheets.push(cached);
      continue;
    }

    let text;

    // The rules of a stylesheet from another origin are not readable.
    try { text = Array.from(sheet.cssRules, rule => rule.cssText).join("\n"); }
    catch (error) {
      console.warn("[folly] zone stylesheet is not readable", sheet.href, error);
      continue;
    }

    text = scoped(text, media);
    sheets.push(construct(view, options, key ?? text, text, sheet.href));
  }

  return sheets;
}

// The stylesheets in the head of a fetched page, in document order.
async function fetched_sheets(view, options, page, url, signal) {
  const cache = sheet_cache(view);
  const fetch = options.fetch ?? view.fetch.bind(view);
  const nodes = page.querySelectorAll("link[rel~=stylesheet][href],style");

  const loads = Array.from(nodes, async (node) => {
    const media = node.getAttribute("media") ?? "";

    if (!node.hasAttribute("href")) {
      const text = scoped(node.textContent, media);

      return construct(view, options, text, text);
    }

    const href = new URL(node.getAttribute("href"), url).href;
    const key = `${href}\n${media}`;
    if (cache.has(key)) return cache.get(key);

    const response = await fetch(href, { signal, headers: { Accept: "text/css" } });
    if (!response.ok) throw new Error(`Expected CSS from ${href} (HTTP ${response.status})`);

    const text = scoped(await response.text(), media);
    signal.throwIfAborted();

    return construct(view, options, key, text, href);
  });

  return Promise.all(loads);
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

  // Only a leaving zone is pinned to the screen and clipped.
  if (state !== "leaving")
    Object.assign(host.style, { position: "relative", left: "", top: "", width: "", clipPath: "" });
}

export function shadow_rooms(doc, options, api) {
  const view = doc.defaultView;
  const now = () => view.performance.now();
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

    const shadow = build(page, live_sheets(doc, options));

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

  // Returns true when the zone was in the document before this entry.
  function enter(page) {
    const resumed = Boolean(page.host);

    if (!resumed) build(page, page.sheets ?? []).append(page.root);
    if (page.host.parentNode !== stage) stage.append(page.host);

    if (resumed) api.vram_set_zone_occluded(page.id, false, now());

    page.room = "active";
    set_state(page.host, "active");

    return resumed;
  }

  // The old zone keeps its place on the screen while the document scrolls
  // to the place of the new zone.
  function leave(page, direct) {
    const { host } = page;
    page.room = "leaving";

    if (!direct) return occlude(page);

    const { left, top, width } = host.getBoundingClientRect();
    page.offset = [left, top];

    set_state(host, "leaving");
    Object.assign(host.style, { position: "fixed", left: `${left}px`, top: `${top}px`, width: `${width}px` });
  }

  function clip(page, frame) {
    if (page?.room !== "leaving") return;

    page.host.style.clipPath = through_clip(frame, page.offset[0], page.offset[1]);
  }

  function evict(page) {
    if (!page) return;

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

  // A zone that stayed in the document keeps its first mount.
  function exchange(previous, page, job, restored, router) {
    job.leaving = previous;
    leave(previous, job.direct);

    if (enter(page)) options.on_resume?.(detail(page));
    else mount(page, options, router, restored);

    entered(options, page, job.url, restored);
  }

  // The layers of a direct burn. The old zone stays over the new one from
  // `begin` to `done`, and each frame clips it to the part that still burns.
  // A change inside the active zone has no second zone to burn through.
  function layers(job, active) {
    if (job.id === active.id) return;

    return {
      begin() { job.direct = true; },
      frame(frame) { clip(job.leaving, frame); },
      done() { if (job.leaving) occlude(job.leaving); },
    };
  }

  // An id in a shadow zone is not an id of the document.
  const find = (page, id) => page.host?.shadowRoot.getElementById(id) ?? doc.getElementById(id);
  const styles = (page, url, signal) => fetched_sheets(view, options, page, url, signal);

  return {
    options: { ...options, zone_styles: styles },
    direct: true,
    start(page, router) {
      adopt(page);
      mount(page, options, router, false);
    },
    hold, layers, find, evict, dispose,
    place() {},
    enter: exchange,
  };
}

// One interface for both isolation modes. The router does not ask which.
export function rooms_for(doc, options, api) {
  return options.isolation === "shadow" ? shadow_rooms(doc, options, api) : light_rooms(doc, options);
}
