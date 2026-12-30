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
  page.controller?.abort();
  release(page.handle);

  page.controller = page.handle = undefined;
}

export function discard(page) {
  if (!page) return;

  unmount(page);
  release(page.frozen);
  release(page.prepared);
}

function cost(bytes = 0) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError("Invalid zone byte cost");

  return bytes;
}

export async function load(view, options, id, url, signal) {
  const fetch = options.fetch ?? view.fetch.bind(view);
  const page = await read_zone(view, fetch, options.selector ?? "main", url, signal);
  page.id = id;

  const prepared = await options.prepare?.({ id, url, root: page.root, signal });

  try {
    signal.throwIfAborted();
    page.bytes += cost(prepared?.bytes);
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
    else page.handle = handle;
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
  const frozen = freeze_zone(root);

  return {
    bytes: bytes + retained + frozen.bytes,
    dispose: () => frozen.dispose(),
    detach() {
      page.title = view.document.title;
      unmount(page);

      release(page.frozen);
      page.frozen = frozen;
    },
  };
}
