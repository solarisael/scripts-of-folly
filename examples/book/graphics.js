// A standalone book uses the URL. A host can share its per-tab opt-out
// with both the book and the stress page through data-gpu-off-key.
export function graphics_enabled() {
  const request = new URLSearchParams(location.search).get("gpu");
  const key = document.documentElement.dataset.gpuOffKey;

  if (key) {
    try {
      if (request === "off") sessionStorage.setItem(key, "1");
      else if (request === "auto") sessionStorage.removeItem(key);
      else return sessionStorage.getItem(key) !== "1";
    } catch {
      // A blocked storage area still permits a choice in the URL.
    }
  }

  return request !== "off";
}
