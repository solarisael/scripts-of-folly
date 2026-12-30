# Stream static pages as zones

[Manual](README.md) · [Engine](engine.md) · [Lifecycle](lifecycle.md) · [Page transitions](transitions.md)

A zone is the part of a page that changes when the reader follows a link. Serve each page as a complete HTML document.
Keep the scripts and styles common to all pages. The router replaces one root and the title. It does not run incoming scripts.

## Install one router per document

Call `create_zone_router` after the static page paints. Do not also install a document-wide text controller.

```js
import "scripts-of-folly/styles.css";
import { install_gpu_effects } from "scripts-of-folly/gpu";
import { create_zone_router } from "scripts-of-folly/zones";

const router = create_zone_router({
  mount({ root, id }) {
    return install_gpu_effects({ root, zone: id });
  },
});
```

Each page must have exactly one `main`. Set `selector` to use another root.
The call returns `null` if the initial root is missing or ambiguous, the engine is unavailable or the URL has `gpu=off`. Links stay native.
Use `data-zone-off` on a link or its ancestor to bypass the router. Modified clicks, downloads, other origins, same-page fragments and `?gpu=off` also bypass it.

The [JavaScript shell](../src/zones/index.js) handles links, history, requests and DOM changes.
The [Rust engine](../crates/folly-engine/src/zones.rs) selects requests, rejects stale results and decides which pages to keep.

## Read the four rings

Compare `router.ring(url)` with `ZONE_RING` from `scripts-of-folly/zones`. A URL outside the four rings returns `ZONE_RING.COLD` (0).
A hint alone leaves the URL cold. Fragments share a zone. `router.active` gives its absolute URL without the fragment.

| Ring | What the router holds |
| --- | --- |
| `PREFETCHING` | A pending prefetch or navigation to a page not yet in the cache. |
| `WARM` | A prefetched root and any prepared resources. The root has not mounted. |
| `ACTIVE` | The current root and its live effects. |
| `PARKED` | A previous root and its last pictures. Its effects have stopped. |

The cache holds up to `max_warm: 4` warm pages and `max_parked: 3` parked pages by default.
`max_bytes: 0` sets no byte limit. A positive limit covers both rings, not the active page.
It counts HTML, prepared resources, saved canvas pixels and extra retained bytes reported by `mount`. It does not measure browser heap or driver caches.
The engine evicts older entries first and protects the pending destination. Device loss clears cached roots and GPU preparations.

## Prefetch after paint

No prefetch starts before paint. The router waits for two animation callbacks and, where available, First Contentful Paint.
It scans links in the root at idle. Only a visible document can start a prefetch. `max_inflight` defaults to 2.
Set `max_inflight` or `max_warm` to 0 to disable prefetch. `navigator.connection.saveData`, `2g` and `slow-2g` cancel queued and running prefetches.
They do not block navigation. A click during a prefetch uses the same request.

`router.hint(url, priority)` adds a candidate. Higher numbers go first. Links start at 1. Hover and focus raise the priority to 3.
For a [spatial atlas](spatial.md), import `atlas_doors` from `scripts-of-folly/zones`.
Call `atlas_doors(router, atlas, (id, lod) => links.get(id))` with a map of node IDs to URLs.
Use the result's `hover(x, y)` or `proximity(x, y)` with atlas viewport coordinates in CSS pixels. Proximity has priority 2. Use `focus(id)` for keyboard focus.

## Navigate and return

Pass [page transition options](transitions.md) in `transition`, for example `transition: { mode: () => "burn", cover_ms: 220, reveal_ms: 340 }`.
`transition.mode` takes precedence over `mode`. The router warms the burn painter once at idle after paint.
Call `router.warm_transition()` to prepare the selected painter yourself. Navigation does not wait for it.
A second click continues the burn. If device loss cancels a pending burn navigation, the router reports a navigation failure. A page hide cancels it without a report, because the document is leaving.

- `router.navigate(url, origin)` resolves to `true` after the router commits and scrolls, not after the animation. An ineligible, failed or superseded request gives `false`.
  The optional origin uses viewport fractions. Clicks use the [page transition](transitions.md) even on a cache hit. Set `mode: () => "fade"` or `mode: () => "off"` instead of ink.
- On Back or Forward, the router mounts a cached root **before the `popstate` handler returns**. It skips the fetch and animation. A cold destination needs a request.
  A fragment takes precedence over the saved scroll position for that URL. A missing target goes to the top.
- `before_swap({ id, url, previous_root, root, prepared, restored })` runs synchronously after the old mount stops and before the new root replaces the old root.
  If it throws, the router releases any frozen pictures for the incoming root. It still publishes the new root and title, skips the mount and reports the error.
  If you call `router.dispose()` inside `before_swap`, the router leaves the old root and title in place and does not mount the new page. History has already changed.
- `on_change({ id, url, root, prepared, restored })` runs after a root change and scroll. `on_error(error, url)` replaces the default full page load on navigation failure.
  The router removes the burn veil before it calls `on_error`. A failed prefetch does not navigate.
  A custom `fetch(url, init)` must honor `init.signal` and return same-origin HTML without a redirect. Keep the document base compatible.
- `router.visited(url)` checks committed visits, including the initial page. Use `router.set_fact(id, boolean)` and `router.fact(id)` with unsigned 32-bit IDs.
  The router remembers up to 1,024 distinct visits and 1,024 true facts independently of eviction. A prefetch grants neither.

## Prepare and mount

`prepare({ id, url, root, document, signal })` runs on a detached root after a fetch. Read the parsed HTML document here.
After `prepare` succeeds, the router moves the root to an empty, inert document (`about:blank`).
This document is the root's `ownerDocument` during `before_swap` on first entry. A parked root already belongs to the live document.
Do not retain the parsed document in the resource.
You can return a promise for a resource with `bytes` and `dispose()`.
The router owns the resource through parking and recall. The initial page needs no fetch, so `prepared` can be absent.

To compile shaders and upload textures without drawing, import `create_zone_preparer` from `scripts-of-folly/zones` and `open_gpu` from `scripts-of-folly/gpu`.
Pass `prepare: create_zone_preparer({ open: open_gpu, resources })`. Return `{ draws, effects, textures }` from `resources(zone)`.
Supply shader descriptors for draws and effects, and decoded images or canvases for textures. Bind inputs at mount. If the GPU cannot open, keep native ink visible.

`mount({ id, url, root, signal, prepared, restored, router })` runs synchronously on initial entry and each root change. Only a parked return sets `restored` to `true`.
Use `signal` to cancel pending work. Return a handle with `dispose()` to stop effects, listeners and timers on departure.
Call `router?.dispose()` when the host leaves. It cancels requests, removes listeners and releases resources without stopping the shared GPU.
