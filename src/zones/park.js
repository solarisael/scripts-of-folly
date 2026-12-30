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

function clear({ canvas, kind }, evicted = false) {
  try {
    // A size reset alone does not discard a transferred ImageBitmap.
    const bitmap = kind !== "text" && canvas.getContext("bitmaprenderer");

    if (bitmap) bitmap.transferFromImageBitmap(null);
    else canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
  } finally {
    // A mounted atlas still owns its intrinsic layout, even on GPU failure.
    if (evicted || kind !== "atlas") canvas.width = canvas.height = 0;
  }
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
    delete host.dataset.follyWindowState;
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

    // A second freeze owns the still-visible frame before its producer wakes.
    if (!replacement && parking.has(canvas)) return;
    canvas.removeAttribute("data-zone-frozen");

    if (kind !== "atlas") {
      surfaces.delete(canvas);
      canvas.remove();
    }

    release_host(frame, replacement);

    if (!parking.has(canvas) && !(kind === "atlas" && replacement)) clear(frame);
  }
}

function unpark(frame, held) {
  const { canvas } = frame;
  parking.delete(canvas);

  // A transferred frame can be evicted before its next restore. A rollback
  // still has a live owner, so it must leave that owner's picture intact.
  if (!held && canvas.hasAttribute("data-zone-frozen")) {
    canvas.removeAttribute("data-zone-frozen");
    if (frame.kind !== "atlas") {
      surfaces.delete(canvas);
      canvas.remove();
    }

    release_host(frame);
    clear(frame, true);
    return;
  }

  // A failed commit rolls back before the live mount has let go.
  if (!surfaces.has(canvas) && !painted.has(canvas) && !held) clear(frame, true);
}

function retire(frames, restored, sweep = false) {
  for (const frame of frames) {
    const { kind, host, owners } = frame;
    const held = owners.get(host);

    // Text discovery has its own subtree-aware release pass.
    if (sweep && (kind === "text" || (kind === "window" ? windows.has(host) : held?.claimed))) continue;

    try {
      if (restored && held?.frame === frame) held.release();
      else unpark(frame, held);
    } catch (error) {
      console.error("[Folly] Zone frame cleanup failed", error);
    }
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
    sweep() {
      // Mount may queue the producers. Check their claims, not draw timing.
      if (frames.size) queueMicrotask(() => retire(frames, restored, true));
    },
    dispose() {
      retire(frames, restored);
      frames.clear();
    },
  };
}
