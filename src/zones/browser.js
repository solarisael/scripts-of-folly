import { click_url, link_url } from "./doors.js";

// Fragments are documents, not snapshots of the live presenters. Keep the
// parsed root detached (and its scripts inert) until Rust admits the swap.
export async function read_zone(view, fetch, selector, url, signal) {
  const response = await fetch(url, {
    signal, mode: "same-origin", redirect: "error", headers: { Accept: "text/html" },
  });

  if (!response.ok || !/^text\/html(?:;|$)/i.test(response.headers.get("content-type") ?? ""))
    throw new Error(`Expected HTML from ${url} (HTTP ${response.status})`);

  const data = await response.arrayBuffer();
  signal.throwIfAborted();

  const page = new view.DOMParser().parseFromString(new TextDecoder().decode(data), "text/html");
  const roots = page.querySelectorAll(selector);

  if (roots.length !== 1 || base_at(page, url) !== base_at(view.document, url))
    throw new Error(`Expected one ${selector} and a compatible base in ${url}`);

  return { url, root: roots[0], title: page.title, bytes: data.byteLength };
}

function base_at(doc, url) {
  const href = doc.querySelector("base[href]")?.getAttribute("href");
  return href === undefined ? url : new URL(href, url).href;
}

export function watch_browser(doc, api, signal, { drain, hint, navigate, pop }) {
  const view = doc.defaultView;
  const connection = view.navigator.connection;
  let frame, idle, scan;

  function network() {
    const type = connection?.effectiveType;
    api.zone_set_network_policy(Boolean(connection?.saveData), type === "2g" || type === "slow-2g");
    drain();
  }

  // Open the idle gate for this callback only. A completion in a busy task
  // cannot start the next speculative request until another idle callback.
  function request_idle() {
    if (idle !== undefined || frame !== undefined || signal.aborted || !view.requestIdleCallback) return;

    idle = view.requestIdleCallback(() => {
      try {
        const root = scan;
        scan = null;

        for (const link of root?.querySelectorAll("a[href]") ?? []) {
          const url = link_url(doc, link);
          if (url) hint(url);
        }

        api.zone_set_idle(true);
        drain();
      } finally {
        api.zone_set_idle(false);
        idle = undefined;
      }
    });
  }

  function after_paint(root) {
    scan = root;

    if (idle !== undefined) view.cancelIdleCallback(idle);
    idle = undefined;
    if (frame !== undefined) view.cancelAnimationFrame(frame);

    frame = view.requestAnimationFrame(() => {
      frame = view.requestAnimationFrame(() => {
        frame = undefined;
        api.zone_mark_first_paint();
        request_idle();
      });
    });
  }

  function approach(event) {
    const link = event.target.closest?.("a[href]");
    const url = link && link_url(doc, link);
    if (url) hint(url, 3);
  }

  doc.addEventListener("click", (event) => {
    const url = click_url(doc, event);
    if (!url) return;

    event.preventDefault();
    const origin = event.detail ? [event.clientX / view.innerWidth, event.clientY / view.innerHeight] : undefined;
    navigate(url, origin);
  }, { signal });

  doc.addEventListener("pointerover", approach, { signal });
  doc.addEventListener("focusin", approach, { signal });

  view.addEventListener("popstate", pop, { signal });
  connection?.addEventListener("change", network, { signal });

  network();
  signal.addEventListener("abort", () => {
    if (idle !== undefined) view.cancelIdleCallback(idle);
    if (frame !== undefined) view.cancelAnimationFrame(frame);
    scan = null;
  }, { once: true });

  return { after_paint, request_idle };
}
