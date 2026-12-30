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

function cost(bytes = 0) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError("Invalid zone byte cost");

  return bytes;
}

export async function load(view, options, id, url, signal) {
  const fetch = options.fetch ?? view.fetch.bind(view);
  const { document, ...page } = await read_zone(view, fetch, options.selector ?? "main", url, signal);
  page.id = id;

  let prepared;

  try {
    try {
      prepared = await options.prepare?.({ id, url, root: page.root, document, signal });
    } finally {
      // Keep the root inert without retaining the parsed head and siblings.
      if (page.root.ownerDocument === document)
        document.implementation.createHTMLDocument().adoptNode(page.root);
    }

    signal.throwIfAborted();
    page.prepared_bytes = cost(prepared?.bytes);
    page.bytes += page.prepared_bytes;
    page.prepared = prepared;

    return page;
  } catch (error) {
    release(prepared);
    throw error;
  }
}

export function mount(page, options, router, restored) {
  const { id, url, root, prepared } = page;
  const controller = new AbortController();
  page.controller = controller;

  try {
    page.frozen?.restore();
    const handle = options.mount?.({ id, url, root, prepared, restored, router, signal: controller.signal });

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
