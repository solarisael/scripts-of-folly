// How far past the canvas a pointer still lights it, in CSS pixels.
const REACH = 260;
const EASE = 7;
const DARK = 0.001;

// One light for a window, as its `motion`. It eases after the pointer and fades
// when the pointer leaves. `win.light` is its place on the canvas in CSS pixels,
// then its presence from 0 to 1.
export function pointer_light(canvas, win, wake) {
  const view = canvas.ownerDocument.defaultView ?? globalThis;
  const root = canvas.ownerDocument.documentElement;
  let pointer = null;
  win.light = [0, 0, 0, 0];

  const move = (event) => {
    pointer = [event.clientX, event.clientY];
    wake();
  };

  const leave = () => {
    pointer = null;
    wake();
  };

  view.addEventListener?.("pointermove", move, { passive: true });
  view.addEventListener?.("pointerdown", move, { passive: true });
  view.addEventListener?.("pointercancel", leave, { passive: true });
  root?.addEventListener?.("pointerleave", leave, { passive: true });

  return {
    step(seconds) {
      const [x, y, presence] = win.light;

      if (!pointer && presence < DARK) return false;

      const box = canvas.getBoundingClientRect();
      const target = pointer
        ? [pointer[0] - box.left, pointer[1] - box.top]
        : [x, y];
      const outside = Math.hypot(
        Math.max(0, -target[0], target[0] - box.width),
        Math.max(0, -target[1], target[1] - box.height),
      );
      const wanted = pointer ? Math.max(0, 1 - outside / REACH) : 0;
      const ease = 1 - Math.exp(-seconds * EASE);
      // A light that was out starts at the pointer, not across the page.
      const follow = presence < 0.02 ? 1 : ease;
      win.light = [
        x + (target[0] - x) * follow,
        y + (target[1] - y) * follow,
        presence + (wanted - presence) * ease,
        0,
      ];

      return Math.abs(wanted - presence) > DARK ||
        Math.hypot(target[0] - x, target[1] - y) > 0.1;
    },

    dispose() {
      view.removeEventListener?.("pointermove", move);
      view.removeEventListener?.("pointerdown", move);
      view.removeEventListener?.("pointercancel", leave);
      root?.removeEventListener?.("pointerleave", leave);
    },
  };
}
