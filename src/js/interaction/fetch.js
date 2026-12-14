// Layout supplies the deployment base. Resolve it only when a URL needs it.
const resolve_ix_base_path = () => {
  if (typeof document === "undefined") {
    return "";
  }

  const raw_base = document.documentElement?.dataset?.basePath ?? "";

  return raw_base.replace(/\/+$/, "");
};

const resolve_ix_url = (raw_url) => {
  if (!raw_url.startsWith("/") || raw_url.startsWith("//")) {
    return raw_url;
  }

  const ix_site_base_path = resolve_ix_base_path();

  if (
    !ix_site_base_path ||
    raw_url === ix_site_base_path ||
    raw_url.startsWith(`${ix_site_base_path}/`) ||
    raw_url.startsWith(`${ix_site_base_path}?`) ||
    raw_url.startsWith(`${ix_site_base_path}#`)
  ) {
    return raw_url;
  }

  return `${ix_site_base_path}${raw_url}`;
};

const ix_fetch_cache = new Map();

const fetch_fragment = async (url, selector) => {
  const response = await fetch(url);

  if (!response.ok) throw new Error(`Popup request failed: HTTP ${response.status}`);

  const html = await response.text();

  if (!selector) return html;

  const parsed = new DOMParser().parseFromString(html, "text/html");
  const selected = parsed.querySelector(selector);

  return selected instanceof HTMLElement ? selected.innerHTML : html;
};

const ix_fetch_fragment = (raw_url, selector) => {
  const url = resolve_ix_url(raw_url);
  const key = `${url}\u0000${selector ?? ""}`;
  const cached = ix_fetch_cache.get(key);

  if (cached) return cached;

  // A hover can join an idle prefetch before its response arrives.
  const pending = fetch_fragment(url, selector).catch((error) => {
    ix_fetch_cache.delete(key);
    throw error;
  });
  ix_fetch_cache.set(key, pending);

  return pending;
};

const ix_fetch_prefetch = (url, selector) => {
  ix_fetch_fragment(url, selector).catch(() => {
    // A real hover retries the failed prefetch and can show the error.
  });
};

const load_ix_fetch_content = async (slot, url, selector) => {
  // Each fill replaces the marker, even if the next trigger uses the same URL.
  // A comment leaves the slot empty for the CSS loading indicator.
  const marker = slot.ownerDocument.createComment("pending");
  slot.replaceChildren(marker);
  slot.dataset.ixFetchPending = "true";

  let fragment;

  try {
    fragment = await ix_fetch_fragment(url, selector);
  } catch {
    if (marker.parentNode !== slot) return;

    delete slot.dataset.ixFetchPending;
    slot.textContent = "couldn't load this.";
    return;
  }

  if (marker.parentNode !== slot) return;

  delete slot.dataset.ixFetchPending;
  slot.innerHTML = fragment;
};

export { ix_fetch_prefetch, load_ix_fetch_content, resolve_ix_url };
