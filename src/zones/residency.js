import { freeze_zone } from "./park.js";
import { read_zone } from "./browser.js";

export function release(resource) {
  try {
    resource?.dispose?.();
  } catch (error) {
    console.error("[Folly] Zone cleanup failed", error);
  }
}

export function unmount(page) {
  const { controller, handle } = page;
  page.controller = page.handle = undefined;

  controller?.abort();
  release(handle);
}

export function discard(page) {
  if (!page) return;

  const { frozen, prepared } = page;
  page.frozen = page.prepared = undefined;

  unmount(page);
  release(frozen);
  release(prepared);
}

export function cost(bytes = 0) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError("Invalid zone byte cost");

  return bytes;
}

export async function load(view, options, id, url, signal) {
  const fetch = options.fetch ?? view.fetch.bind(view);
  const { document, ...page } = await read_zone(view, fetch, options.selector ?? "main", url, signal);
  page.id = id;

  let prepared;

  try {
    // A shadow zone adopts the stylesheets of its own page.
    page.sheets = await options.zone_styles?.(document, url, signal);
    prepared = await options.prepare?.({ id, url, root: page.root, document, signal });
    signal.throwIfAborted();

    page.prepared_bytes = cost(prepared?.bytes);

    // Keep the root inert without retaining the parsed head and siblings.
    if (page.root.ownerDocument === document)
      document.implementation.createHTMLDocument().adoptNode(page.root);

    page.bytes += page.prepared_bytes;
    page.prepared = prepared;

    return page;
  } catch (error) {
    release(prepared);
    throw error;
  }
}

export function mount(page, options, router, restored) {
  const { id, url, root, host, prepared } = page;
  const controller = new AbortController();
  page.controller = controller;

  try {
    page.frozen?.restore();
    const handle = options.mount?.({ id, url, root, host, prepared, restored, router, signal: controller.signal });

    if (controller.signal.aborted) release(handle);
    else {
      page.handle = handle;
      page.frozen?.sweep();
    }
  } catch (error) {
    unmount(page);
    release(page.frozen);
    page.frozen = undefined;
    throw error;
  }
}

// The hooks that both isolation modes report in the same way.
export function entered(options, page, url, restored) {
  options.on_enter?.({ id: page.id, url, root: page.root, host: page.host, restored });
}

// The page is already released. A hook that throws must not stop the drain or
// the disposal that evicts it.
export function evicted(options, page) {
  try {
    options.on_evict?.({ id: page.id, url: page.url, root: page.root });
  } catch (error) {
    console.error("[Folly] Zone eviction hook failed", error);
  }
}

// Light isolation: one root in the document. The router parks a zone that
// the reader leaves: it detaches the root and keeps its last pictures.
export function light_rooms(doc, options) {
  const view = doc.defaultView;

  return {
    options,
    direct: false,
    start(page, router) { mount(page, options, router, false); },
    hold: page => park(page, view),
    place(previous, page) { previous.root.replaceWith(page.root); },
    enter(page, job, restored, router) {
      mount(page, options, router, restored);
      entered(options, page, job.url, restored);
    },
    layers() {},
    find: (page, id) => doc.getElementById(id),
    evict(page) {
      discard(page);
      evicted(options, page);
    },
    dispose(active, pages) { for (const page of pages) discard(page); },
  };
}

export function park(page, view) {
  const { root, handle, bytes } = page;
  const retained = cost(handle?.bytes);

  const scroll = [view.scrollX, view.scrollY];
  const frozen = freeze_zone(root);

  return {
    scroll,
    bytes: bytes + retained + frozen.bytes,
    dispose: () => frozen.dispose(),
    detach() {
      const previous = page.frozen;
      page.title = view.document.title;
      page.frozen = frozen;

      try { unmount(page); }
      finally { release(previous); }
    },
  };
}
