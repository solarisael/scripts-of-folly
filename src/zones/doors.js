function routable(current, url) {
  return /^https?:$/.test(url.protocol) && url.protocol === current.protocol &&
    url.origin === current.origin && !url.username && !url.password &&
    !current.searchParams.has("gpu", "off") && !url.searchParams.has("gpu", "off");
}

// Resolve relative links against <base>, but compare origin and fragments
// against the document itself. A trailing '#' is a jump even with empty .hash.
export function destination(doc, href) {
  const raw = String(href ?? "").trim();
  if (!raw || raw.startsWith("#")) return null;

  const current = new URL((doc.location ?? doc.defaultView.location).href);
  const url = URL.parse(raw, doc.baseURI ?? current);

  if (!url || !routable(current, url)) return null;
  if (url.pathname === current.pathname && url.search === current.search && url.href.includes("#")) return null;
  return url.href;
}

export function link_url(doc, anchor) {
  if (!anchor || anchor.isContentEditable || anchor.closest("[data-zone-off]") ||
      anchor.matches("[download],[ping],[attributionsrc],[referrerpolicy]") ||
      /(?:^|\s)(?:external|noreferrer)(?:\s|$)/i.test(anchor.getAttribute("rel") ?? "")) return null;

  const target = anchor.getAttribute("target") || doc.querySelector("base[target]")?.getAttribute("target");
  if (target && target.toLowerCase() !== "_self") return null;

  return destination(doc, anchor.getAttribute("href"));
}

// The nearest link on the path of an event. The document sees the host of a
// shadow root, not the link inside it, and closest() stops at the root. So
// walk the composed path. An element that matches `native` keeps the event.
export function event_link(event, native = "[data-zone-off]") {
  const path = event.composedPath().filter(node => typeof node?.matches === "function");
  if (path.some(node => node.matches(native))) return;

  return path.find(node => node.matches("a[href]"));
}

export function click_url(doc, event) {
  if (event.defaultPrevented || event.cancelable === false || event.button !== 0 ||
      event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return null;

  const anchor = event_link(event,
    "button,input,select,textarea,summary,audio[controls],video[controls],[data-zone-off]");

  if (!anchor || event.composedPath()[0].isContentEditable) return null;

  return link_url(doc, anchor);
}

// Pass atlas viewport CSS pixels from pointer events or on_frame. The atlas
// owns picking and LOD; href_for can map the same hit to a different door at
// each scale. No second frame loop or listeners survive an atlas disposal.
export function atlas_doors(router, atlas, href_for) {
  let near_id, near_lod;

  function hint(id, priority, lod = atlas.lod) {
    if (!id) return;
    const href = href_for(id, lod);
    if (href) router.hint(href, priority);
  }

  return {
    hover(x, y, padding = 0) { if (!atlas.disposed) hint(atlas.hit(x, y, padding), 3); },
    focus(id) { if (!atlas.disposed) hint(id, 3); },
    proximity(x, y, padding = 0) {
      if (atlas.disposed) return;

      const id = atlas.hit(x, y, padding);
      const lod = atlas.lod;
      if (id === near_id && lod === near_lod) return;

      near_id = id;
      near_lod = lod;
      hint(id, 2, lod);
    },
  };
}
