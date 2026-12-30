export function key(url) {
  const hash = url.indexOf("#");
  return hash < 0 ? url : url.slice(0, hash);
}

export function uint(value) {
  if (value !== (value >>> 0)) throw new RangeError("Expected an unsigned 32-bit number");
  return value;
}

// JS holds URLs and scroll positions, not residency policy. A refused hint
// never acquires an identity. Amortize reclamation of displaced names across
// admissions rather than crossing the WASM boundary per URL on every frame.
export function names(api, initial) {
  const ids = new Map([[initial, 1]]);
  const urls = new Map([[1, { url: initial }]]);
  let next = 2;

  function sweep() {
    for (const [id, { url }] of urls) {
      if (api.zone_known(id)) continue;

      ids.delete(url);
      urls.delete(id);
    }
  }

  function identify(href, priority) {
    const url = key(href);
    const id = ids.get(url) ?? next;

    if (priority !== undefined && !api.zone_hint(id, uint(priority))) return 0;
    if (id !== next) return id;
    if (id % 64 === 0) sweep();

    ids.set(url, id);
    urls.set(id, { url });
    next++;

    return id;
  }

  return {
    urls, identify,
    lookup(href, base) {
      const url = URL.parse(href, base);
      return url ? ids.get(key(url.href)) ?? 0 : 0;
    },
    clear() {
      ids.clear();
      urls.clear();
    },
  };
}
