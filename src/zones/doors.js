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

export function click_url(doc, event) {
  if (event.defaultPrevented || event.cancelable === false || event.button !== 0 ||
      event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return null;

  // The document sees the host of a shadow zone, not the link inside it.
  const target = event.composedPath?.()[0] ?? event.target;
  const anchor = target?.closest?.("a[href]");

  if (!anchor || target.isContentEditable ||
      target.closest("button,input,select,textarea,summary,audio[controls],video[controls],[data-zone-off]")) return null;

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
