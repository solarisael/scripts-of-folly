import { PANEL_READY_ATTRIBUTE, TEXT_READY_ATTRIBUTE } from "../gpu/markers.js";
import {
  drop_text, held_outputs, held_text, held_windows, hold_text, painted, parking,
  presenters, surfaces, windows,
} from "../gpu/snapshot.js";

// Keep the final browser-owned 2D or bitmap plane, never the drawing device,
// scene, or mount. A second park can precede even the first draw of a recall.
function picture(canvas) {
  const host = canvas.parentElement;
  const previous = held_outputs.get(canvas) ?? held_text.get(host);
  if (previous?.frame.canvas === canvas) return previous.frame;

  const window = held_windows.get(host);
  if (window?.frame.canvas === canvas) return window.frame;

  if (presenters.get(host) === canvas && canvas.style.visibility === "visible") {
    const attribute = host.getAttribute(TEXT_READY_ATTRIBUTE) === "ready"
      ? TEXT_READY_ATTRIBUTE : PANEL_READY_ATTRIBUTE;
    if (host.getAttribute(attribute) !== "ready") return;

    return {
      kind: "text", canvas, host, attribute, owners: held_text,
      positioned: host.hasAttribute("data-folly-positioned"),
    };
  }

  if (!painted.has(canvas)) return;
  if (!canvas.matches(".folly-window-canvas"))
    return { kind: "atlas", canvas, host: canvas, owners: held_outputs };
  if (host.dataset.follyWindowState !== "live") return;

  return {
    kind: "window", canvas, host, owners: held_windows, name: host.dataset.follyWindow,
    x: host.style.getPropertyValue("--folly_window_inset_x"),
    y: host.style.getPropertyValue("--folly_window_inset_y"),
  };
}

function clear({ canvas, kind }) {
  // A size reset alone does not discard a transferred ImageBitmap.
  const bitmap = kind !== "text" && canvas.getContext("bitmaprenderer");

  if (bitmap) bitmap.transferFromImageBitmap(null);
  else canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
}

function release_host(frame, replacement) {
  const { host, kind, attribute, positioned } = frame;

  if (kind === "text") {
    if (host.getAttribute(attribute) === "frozen") host.removeAttribute(attribute);
    if (!positioned) return;

    if (replacement) replacement.owns_position = true;
    else host.removeAttribute("data-folly-positioned");
  } else if (kind === "window" && !windows.has(host)) {
    delete host.dataset.follyWindow;
    host.style.removeProperty("--folly_window_inset_x");
    host.style.removeProperty("--folly_window_inset_y");
  }
}

function attach(frame, frames) {
  const { kind, canvas, host, owners, attribute, positioned } = frame;

  parking.delete(canvas);
  if (kind === "text") hold_text(host, { frame, release });
  else owners.set(host, { frame, release });

  canvas.setAttribute("data-zone-frozen", kind);

  // Atlas canvases belong to the page. The other two were taken out of the
  // DOM by their old owners and must survive restore_snapshot on remount.
  if (kind === "atlas") return;

  surfaces.add(canvas);
  canvas.style.visibility = "visible";

  if (kind === "text") {
    if (positioned) host.setAttribute("data-folly-positioned", "");
    host.setAttribute(attribute, "frozen");
    host.append(canvas);
  } else {
    host.dataset.follyWindow = frame.name;
    host.style.setProperty("--folly_window_inset_x", frame.x);
    host.style.setProperty("--folly_window_inset_y", frame.y);
    host.prepend(canvas);
  }

  function release(replacement) {
    if (!frames.delete(frame)) return;

    if (kind === "text") drop_text(host);
    else owners.delete(host);

    canvas.removeAttribute("data-zone-frozen");
    if (kind !== "atlas") {
      surfaces.delete(canvas);
      canvas.remove();
    }

    release_host(frame, replacement);

    if (!parking.has(canvas) && !(kind === "atlas" && replacement)) clear(frame);
  }
}

export function freeze_zone(root) {
  const frames = new Set();
  let bytes = 0, restored = false;

  for (const canvas of root.querySelectorAll("canvas")) {
    const frame = picture(canvas);
    if (!frame) continue;

    frames.add(frame);
    parking.add(canvas);
    bytes += canvas.width * canvas.height * 4;
  }

  return {
    bytes,
    restore() {
      if (restored) return;
      restored = true;
      for (const frame of frames) attach(frame, frames);
    },
    dispose() {
      for (const frame of frames) {
        const { canvas, host, owners } = frame;
        if (restored) owners.get(host).release();
        else {
          parking.delete(canvas);
          // A failed commit rolls back before the live mount has let go.
          if (!surfaces.has(canvas) && !painted.has(canvas) && !owners.has(host)) clear(frame);
        }
      }
      frames.clear();
    },
  };
}
