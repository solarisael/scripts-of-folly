import { click_url, link_url } from "./doors.js";

function matches_request(response, url) {
  const { type } = response;
  if (response.redirected || (type && type !== "basic" && type !== "default")) return false;

  return !response.url || new URL(response.url, url).href === url;
}

// Fragments are documents, not snapshots of the live presenters. Keep the
// parsed root detached (and its scripts inert) until Rust admits the swap.
export async function read_zone(view, fetch, selector, url, signal) {
  const response = await fetch(url, {
    signal, mode: "same-origin", redirect: "error", headers: { Accept: "text/html" },
  });

  signal.throwIfAborted();

  if (!response.ok || !matches_request(response, url) ||
      !/^text\/html(?:\s*;|$)/i.test(response.headers.get("content-type") ?? ""))
    throw new Error(`Expected HTML from ${url} (HTTP ${response.status})`);

  const data = await response.arrayBuffer();
  signal.throwIfAborted();

  const page = new view.DOMParser().parseFromString(new TextDecoder().decode(data), "text/html");
  const roots = page.querySelectorAll(selector);

  if (roots.length !== 1 || !compatible_base(page, view.document, url))
    throw new Error(`Expected one ${selector} and a compatible base in ${url}`);

  return { url, root: roots[0], document: page, title: page.title, bytes: data.byteLength };
}

function compatible_base(page, current, url) {
  const href = page.querySelector("base[href]")?.getAttribute("href");

  // DOMParser inherits the live URL. Resolve only the incoming base ourselves.
  if (href !== undefined) return new URL(href, url).href === current.baseURI;

  // Without a base in either head, pushState supplies the new document URL.
  return !current.querySelector("base[href]") || current.baseURI === url;
}

// Two frames alone do not prove that a render-blocked document showed ink.
function wait_for_content(view, ready) {
  const Observer = view.PerformanceObserver;
  const name = "first-contentful-paint";

  if (!Observer?.supportedEntryTypes?.includes("paint") ||
      view.performance.getEntriesByName(name, "paint").length) return;

  const observer = new Observer((entries) => {
    if (!entries.getEntriesByName(name).length) return;

    observer.disconnect();
    ready();
  });

  observer.observe({ type: "paint", buffered: true });
  return observer;
}

function idle_turn(doc, root, api, signal, { hint, drain }) {
  if (root) {
    for (const link of root.querySelectorAll("a[href]")) {
      if (signal.aborted) return;

      const url = link_url(doc, link);
      if (url) hint(url);
    }
  }

  // A completion in a busy task cannot start the next speculative request.
  if (signal.aborted) return;

  api.zone_set_idle(true);
  try { drain(); }
  finally { api.zone_set_idle(false); }
}

function paint_gate(doc, api, signal, hooks) {
  const view = doc.defaultView;
  const native_idle = view.requestIdleCallback && view.cancelIdleCallback;
  let frame, idle, scan;

  let observer = wait_for_content(view, () => {
    observer = undefined;
    if (frame === undefined) ready();
  });

  function run() {
    const root = scan;
    scan = null;

    try {
      hooks.warm?.();
      idle_turn(doc, root, api, signal, hooks);
    }
    finally { idle = undefined; }
  }

  function request_idle() {
    if (signal.aborted || frame !== undefined || observer || idle !== undefined) return;
    idle = native_idle ? view.requestIdleCallback(run) : view.setTimeout(run, 0);
  }

  function cancel() {
    if (frame !== undefined) view.cancelAnimationFrame(frame);
    frame = undefined;
    scan = null;

    if (idle === undefined) return;

    if (native_idle) view.cancelIdleCallback(idle);
    else view.clearTimeout(idle);
    idle = undefined;
  }

  function ready() {
    frame = undefined;
    if (signal.aborted || observer) return;

    api.zone_mark_first_paint();
    request_idle();
  }

  function after_paint(root) {
    if (signal.aborted) return;

    cancel();
    scan = root;

    frame = view.requestAnimationFrame(() => {
      frame = view.requestAnimationFrame(ready);
    });
  }

  signal.addEventListener("abort", () => {
    cancel();
    observer?.disconnect();
  }, { once: true });

  return { after_paint, request_idle };
}

export function watch_browser(doc, api, signal, hooks) {
  const view = doc.defaultView;
  const connection = view.navigator.connection;

  const { drain, hint, navigate, pop } = hooks;
  const gate = paint_gate(doc, api, signal, hooks);

  function network() {
    const type = connection.effectiveType;
    api.zone_set_network_policy(Boolean(connection.saveData), type === "2g" || type === "slow-2g");
    drain();
  }

  function approach(event) {
    const link = (event.composedPath?.()[0] ?? event.target)?.closest?.("a[href]");
    const url = link && link_url(doc, link);
    if (url) hint(url, 3);
  }

  doc.addEventListener("click", (event) => {
    const url = click_url(doc, event);
    if (!url) return;

    const origin = event.detail
      ? [event.clientX / Math.max(1, view.innerWidth), event.clientY / Math.max(1, view.innerHeight)]
      : undefined;

    event.preventDefault();
    navigate(url, origin);
  }, { signal });

  doc.addEventListener("pointerover", approach, { signal });
  doc.addEventListener("focusin", approach, { signal });

  view.addEventListener("popstate", pop, { signal });

  // Missing connection data cannot override a policy already set on the engine.
  if (connection) {
    connection.addEventListener("change", network, { signal });
    network();
  }

  return gate;
}
