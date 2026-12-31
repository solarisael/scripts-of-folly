import { intersects_viewport_rect } from "./wasm.js";

const viewport_size = () => ({
  width: globalThis.window?.innerWidth ?? 0,
  height: globalThis.window?.innerHeight ?? 0,
});

export const owner_intersects_viewport = (owner) => {
  if (typeof owner?.getBoundingClientRect !== "function") return true;

  const rect = owner.getBoundingClientRect();
  const { width, height } = viewport_size();

  return intersects_viewport_rect(rect, width, height);
};

export const observe_effect_visibility = (
  owner,
  state,
  listener_cleanups,
  update_activity,
) => {
  if (typeof globalThis.IntersectionObserver === "function") {
    state.intersection_observer = new globalThis.IntersectionObserver(
      (entries) => {
        const owner_entry = entries.find((entry) => entry.target === owner);

        if (!owner_entry) return;

        state.owner_visible = owner_entry.isIntersecting === true;
        update_activity();
      },
    );
    state.intersection_observer.observe(owner);
  }

  if (typeof globalThis.document?.addEventListener === "function") {
    const handle_visibility = () => {
      state.document_visible = document.visibilityState !== "hidden";
      update_activity();
    };
    document.addEventListener("visibilitychange", handle_visibility);
    listener_cleanups.push(() =>
      document.removeEventListener("visibilitychange", handle_visibility),
    );
  }
};

export const observe_effect_size = (
  canvas,
  state,
  listener_cleanups,
  handle_resize,
) => {
  if (typeof globalThis.ResizeObserver === "function") {
    state.resize_observer = new globalThis.ResizeObserver(handle_resize);
    state.resize_observer.observe(canvas);
  }

  if (typeof globalThis.window?.addEventListener === "function") {
    globalThis.window.addEventListener("resize", handle_resize, {
      passive: true,
    });
    listener_cleanups.push(() =>
      globalThis.window.removeEventListener("resize", handle_resize),
    );
  }
};

export const disconnect_effect_observers = (state, listener_cleanups) => {
  state.intersection_observer?.disconnect();
  state.intersection_observer = null;
  state.resize_observer?.disconnect();
  state.resize_observer = null;
  for (const cleanup of listener_cleanups.splice(0)) {
    try { cleanup(); } catch {}
  }
};
