import { gpu_lifecycle } from "../gpu/admission.js";
import { page_transition } from "./page.js";

// Page transitions: one ring of ink grows from the link the reader clicked,
// and the new page shows inside the ring. The View Transitions API keeps a
// picture of the old page; the ring clips the live new page over it.
//
//   const transition = create_page_transition({ mode: () => "ink" });
//   await transition.run(() => apply_new_state(), { origin: [0.5, 0.3] });
//
// If the host already started a view transition, use `join` instead:
//   const done = transition.join(view_transition, { origin: [0.5, 0.3] });
//
// The ring is a band of ink with the clip line of the new page at its middle.
// A host can draw the band itself: `open_painter(canvas)` resolves to
// `{ draw(frame), dispose() }`. `draw` must cover the line with opaque ink and
// stay within `width * 2` of it. Until the painter opens, and after it fails,
// the ring draws a soft band on a 2D canvas.
//
// A ring can start before the change exists: `lead(origin)` grows a drop of
// ink at the origin and holds it there. The next `run` or `join` grows the
// ring out of that drop. `end_lead()` removes a drop that no change followed.
export const TRANSITION_MODES = Object.freeze(["burn", "ink", "fade", "off"]);

const STYLE_ID = "folly-transition-style";
const RING_CLASS = "folly-transition-ring";
const ACTIVE_ATTRIBUTE = "data-folly-ring-active";
const CLIP_SELECTOR = "html.folly-transition-ink::view-transition-new(root)";
const MS_PROPERTY = "--folly-transition-ms";
const MAX_PIXEL_RATIO = 2;
const EMPTY_CLIP = "circle(0px at 50% 50%)";
// A lead drop grows to this part of the half band in DROP_MS. Its line stays
// in the dense middle of the band, so the band hides the small circle where
// the new page first shows when the ring grows out of the drop.
const DROP_RADIUS = 0.5;
const DROP_MS = 180;

// One stylesheet for every transition on the page. A class on <html> picks
// the mode. The ring layer has its own view-transition-name, so the live
// ring paints over the two pictures of the page.
const STYLE = `
::view-transition { pointer-events: none; }
.${RING_CLASS} { display: none; }
.${RING_CLASS} > canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: none;
}
.${RING_CLASS} > canvas[${ACTIVE_ATTRIBUTE}] { display: block; }
html.folly-transition-ink::view-transition-old(root),
html.folly-transition-ink::view-transition-new(root) { animation: none; }
${CLIP_SELECTOR} { clip-path: ${EMPTY_CLIP}; }
html.folly-transition-ink::view-transition-group(folly-transition-ring),
html.folly-transition-ink::view-transition-new(folly-transition-ring) {
  animation: none;
}
html.folly-transition-ink::view-transition-old(folly-transition-ring) {
  display: none;
}
html.folly-transition-ink .${RING_CLASS} {
  display: block;
  view-transition-name: folly-transition-ring;
}
html.folly-transition-fade::view-transition-old(root),
html.folly-transition-fade::view-transition-new(root) {
  animation-duration: var(${MS_PROPERTY});
}
`;

const ease_in_out = (value) => 0.5 - Math.cos(Math.PI * value) / 2;
const clamp01 = (value) => Math.min(1, Math.max(0, value));
const clip_at = (x, y, radius) =>
  `circle(${radius.toFixed(1)}px at ${x.toFixed(1)}px ${y.toFixed(1)}px)`;

const read_rgb = (document_value, css_color) => {
  const canvas = document_value.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });

  if (!context) return [0, 0, 0, 1];

  context.fillStyle = css_color;
  context.fillRect(0, 0, 1, 1);
  const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;

  return [red / 255, green / 255, blue / 255, 1];
};

// The paper and ink of `element`: its background and text colour. Pass the
// element that holds the reading text when the body colours differ.
export const colors_of = (element) => {
  const document_value = element.ownerDocument;
  const style = document_value.defaultView.getComputedStyle(element);

  return {
    paper: read_rgb(document_value, style.backgroundColor),
    ink: read_rgb(document_value, style.color),
  };
};

// The 2D ring: a soft band of ink, opaque at the line. It needs no GPU, so
// it draws the first click and the clicks after a painter fails.
const create_soft_painter = (canvas, view) => {
  const context = canvas.getContext("2d");

  return {
    canvas,
    draw({ x, y, radius, width, view_width, view_height }, ink) {
      if (!context) return;

      const ratio = Math.min(MAX_PIXEL_RATIO, view.devicePixelRatio || 1);
      const pixel_width = Math.max(1, Math.round(view_width * ratio));
      const pixel_height = Math.max(1, Math.round(view_height * ratio));

      if (canvas.width !== pixel_width) canvas.width = pixel_width;
      if (canvas.height !== pixel_height) canvas.height = pixel_height;

      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, view_width, view_height);
      context.strokeStyle = ink;
      // The blur softens each side by about a third of the band, so the stroke
      // stays opaque at the line.
      context.filter = `blur(${Math.round(width * 0.35)}px)`;
      context.lineWidth = width * 1.5;
      context.beginPath();
      context.arc(x, y, Math.max(0, radius), 0, Math.PI * 2);
      context.stroke();
    },
  };
};

function create_page_transition({
  document: document_value = globalThis.document,
  mode = () => "ink",
  ring_ms = 1600,
  fade_ms = 600,
  z_index = 50,
  // Half the ink band in CSS pixels, for a viewport of this size.
  ring_width = (view_width, view_height) =>
    Math.max(24, Math.min(view_width, view_height) * 0.06),
  open_painter = null,
  colors = () =>
    colors_of(document_value.body ?? document_value.documentElement),
} = {}) {
  const view = document_value.defaultView;
  const frames = gpu_lifecycle(document_value);
  const visit = frames.signalFor({ persistent: true });
  const root = document_value.documentElement;
  const motion = view.matchMedia("(prefers-reduced-motion: reduce)");

  // The ring layer holds two canvases: the 2D one, and the host painter's.
  let layer = null;
  let owned_style = null;
  let clip_style = null;
  let soft = null;
  let painter = null;
  let opening = null;
  let painter_failed = false;
  let warmed = false;
  let disposed = false;
  // Only the current transition can release the shared canvases and clip.
  let current = null;
  // A lead drop that waits for its change: { ring, started, frame, drawing }.
  let lead = null;

  const resolved_mode = () => {
    if (disposed || visit.aborted || motion.matches) return "off";
    if (typeof document_value.startViewTransition !== "function") return "off";

    const asked = mode();

    return TRANSITION_MODES.includes(asked) ? asked : "ink";
  };

  const emit = (name, detail) =>
    document_value.dispatchEvent(new view.CustomEvent(name, { detail }));

  const ensure_style = () => {
    let style = document_value.getElementById(STYLE_ID);

    if (!style) {
      style = document_value.createElement("style");
      style.id = STYLE_ID;
      style.textContent = STYLE;
      document_value.head.append(style);
      owned_style = style;
    }

    if (!clip_style) {
      for (const rule of style.sheet?.cssRules ?? []) {
        if (rule.selectorText === CLIP_SELECTOR) {
          clip_style = rule.style;
          break;
        }
      }
    }
  };

  // Updating the pseudo-element rule directly avoids a style attribute
  // mutation on <html> and the unrelated hydration work it triggers.
  const set_clip = (clip) => clip_style?.setProperty("clip-path", clip);

  const ensure_layer = () => {
    if (layer?.isConnected) return;

    ensure_style();
    layer = document_value.createElement("div");
    layer.className = RING_CLASS;
    layer.setAttribute("aria-hidden", "true");
    Object.assign(layer.style, {
      position: "fixed",
      inset: "0",
      zIndex: String(z_index),
      pointerEvents: "none",
    });
    const soft_canvas = document_value.createElement("canvas");
    layer.append(soft_canvas);
    soft = create_soft_painter(soft_canvas, view);
    document_value.body.append(layer);
  };

  const drop_painter = (error) => {
    console.warn("[folly] transition ring painter failed", error);
    painter_failed = true;
    painter?.dispose();
    painter?.canvas.remove();
    painter = null;
  };

  // Opens the host painter in the background. A transition never waits for
  // it: until it is open, the ring is the 2D band.
  const ensure_painter = () => {
    if (!open_painter || painter || painter_failed || disposed) return;
    if (opening) return opening;

    ensure_layer();
    const canvas = document_value.createElement("canvas");
    layer.append(canvas);
    opening = (async () => {
      try {
        const opened = await open_painter(canvas);

        if (disposed || !canvas.isConnected) {
          opened.dispose();

          return;
        }

        painter = { ...opened, canvas };
      } catch (error) {
        canvas.remove();

        if (!disposed) drop_painter(error);
      } finally {
        opening = null;
      }
    })();

    return opening;
  };

  const clean_up = () => {
    root.classList.toggle("folly-transition-ink", false);
    root.classList.toggle("folly-transition-fade", false);
    set_clip(EMPTY_CLIP);
    root.style.removeProperty(MS_PROPERTY);
    soft?.canvas.removeAttribute(ACTIVE_ATTRIBUTE);
    painter?.canvas.removeAttribute(ACTIVE_ATTRIBUTE);
  };

  // A new ring at `origin`, the viewport point [0..1, 0..1].
  const ring_from = (origin = [0.5, 0.35]) => {
    const view_width = view.innerWidth;
    const view_height = view.innerHeight;
    const x = clamp01(origin[0]) * view_width;
    const y = clamp01(origin[1]) * view_height;

    return {
      x,
      y,
      view_width,
      view_height,
      reach: Math.max(
        Math.hypot(x, y),
        Math.hypot(view_width - x, y),
        Math.hypot(x, view_height - y),
        Math.hypot(view_width - x, view_height - y),
      ),
      width: ring_width(view_width, view_height),
      // Each run starts the ink at a different place in its motion.
      seconds: Math.random() * 100,
      // The radius of the line when the page changes: 0, or a lead drop's.
      start: 0,
      painter,
    };
  };

  // The ring at `elapsed_ms`. The line starts at `ring.start` and ends past
  // the farthest corner by the whole band, so the ink leaves the screen.
  const ring_at = (ring, elapsed_ms) => {
    const progress = clamp01(elapsed_ms / ring_ms);
    const end = ring.reach + ring.width * 2;

    return {
      x: ring.x,
      y: ring.y,
      radius: ring.start + (end - ring.start) * ease_in_out(progress),
      width: ring.width,
      progress,
      seconds: ring.seconds + elapsed_ms / 1000,
      view_width: ring.view_width,
      view_height: ring.view_height,
    };
  };

  // The lead drop at `elapsed_ms`: it grows out of the origin, then holds.
  const drop_at = (ring, elapsed_ms) => ({
    ...ring_at(ring, 0),
    radius:
      ring.width * DROP_RADIUS * (1 - (1 - clamp01(elapsed_ms / DROP_MS)) ** 2),
    seconds: ring.seconds + elapsed_ms / 1000,
  });

  // Draws with the surface this run started on. A painter that fails mid-run
  // hands the rest of the ring to the 2D band.
  const draw = (ring, frame) => {
    if (ring.painter && ring.painter === painter) {
      try {
        ring.painter.draw(frame);
        warmed = true;

        return;
      } catch (error) {
        drop_painter(error);
        ring.painter = null;
        soft.canvas.setAttribute(ACTIVE_ATTRIBUTE, "");
      }
    }

    if (!ring.ink) {
      const [red, green, blue] = colors().ink;
      ring.ink = `rgb(${Math.round(red * 255)}, ${Math.round(green * 255)}, ${Math.round(blue * 255)})`;
    }

    soft.draw(frame, ring.ink);
  };

  // A soft drop can keep its settled pixels without more frames. A host
  // painter can animate the ink and may lose its GPU canvas contents during
  // the native swap, so keep drawing it until the ring draws its first frame.
  const start_drop = (ring) => {
    const drop = {
      ring,
      started: view.performance.now(),
      frame: 0,
      drawing: true,
    };
    const step = () => {
      if (!drop.drawing) return;

      const elapsed = view.performance.now() - drop.started;
      draw(ring, drop_at(ring, elapsed));

      if (elapsed < DROP_MS || ring.painter) {
        drop.frame = frames.requestFrame(step);
      }
    };
    step();

    return drop;
  };

  const stop_drop = (drop) => {
    if (!drop) return;

    drop.drawing = false;
    frames.cancelFrame(drop.frame);
  };

  const end_lead = () => {
    if (!lead) return;

    stop_drop(lead);
    lead = null;
    clean_up();
  };

  const release = (running) => {
    if (!running || current !== running) return;

    frames.cancelFrame(running.frame);
    stop_drop(running.drop);
    current = null;
    clean_up();
  };

  const interrupt = () => {
    if (!current) return;

    current.view_transition.skipTransition();
    release(current);
  };

  const begin_ring = (origin) => {
    ensure_layer();
    ensure_painter();
    const ring = ring_from(origin);

    (ring.painter ?? soft).canvas.setAttribute(ACTIVE_ATTRIBUTE, "");
    root.classList.add("folly-transition-ink");

    return ring;
  };

  const prepare = (origin) => {
    interrupt();
    const kind = resolved_mode();

    if (kind !== "ink") end_lead();
    if (kind === "off") return null;

    const drop = lead;
    lead = null;
    let ring = null;

    if (kind === "ink") {
      ring = drop?.ring ?? begin_ring(origin);
    } else {
      ensure_style();
      root.style.setProperty(MS_PROPERTY, `${fade_ms}ms`);
      root.classList.add("folly-transition-fade");
    }

    return { kind, ring, drop, frame: 0 };
  };

  const play_ring = (running) => {
    const { ring, drop } = running;

    // The drop can keep growing while the browser waits for the update.
    if (drop) {
      stop_drop(drop);
      running.drop = null;
      const frame = drop_at(ring, view.performance.now() - drop.started);
      ring.start = frame.radius;
      ring.seconds = frame.seconds;
    }

    // The pictures of the page have no animation of their own in this mode.
    // This empty animation keeps the transition open for the ring.
    root.animate([{ opacity: 1 }, { opacity: 1 }], {
      duration: ring_ms,
      pseudoElement: "::view-transition-new(root)",
    });

    const started = view.performance.now();
    const step = () => {
      if (current !== running) return;

      const elapsed = view.performance.now() - started;
      const frame = ring_at(ring, elapsed);
      set_clip(clip_at(frame.x, frame.y, frame.radius));
      draw(ring, frame);

      if (elapsed < ring_ms) running.frame = frames.requestFrame(step);
    };

    step();
  };

  const play = async (view_transition, running) => {
    if (running) {
      running.view_transition = view_transition;
      current = running;
      emit("folly:transition-started", {
        mode: running.kind,
        painter: running.ring?.painter ? "host" : "soft",
      });
    } else {
      view_transition.skipTransition();
    }

    try {
      await view_transition.ready;
    } catch {
      // A skip rejects ready even if the update succeeds. Remove the ink
      // now, but let finished report the outcome of the update.
      release(running);
    }

    try {
      if (running?.ring && current === running) play_ring(running);

      await view_transition.finished;
    } finally {
      if (running) {
        release(running);
        emit("folly:transition-finished", { mode: running.kind });
      }
    }
  };

  const controller = {
    mode: resolved_mode,

    // Opens the host painter before the first transition, and draws one
    // empty frame (width 0) with it. A host that waits for the first frame of
    // each GPU effect then knows the painter is ready.
    async warm() {
      if (resolved_mode() !== "ink") return;

      await ensure_painter();

      if (warmed || !painter || current || lead || resolved_mode() !== "ink")
        return;

      try {
        painter.draw({
          x: 0,
          y: 0,
          radius: 0,
          width: 0,
          progress: 0,
          seconds: 0,
          view_width: view.innerWidth,
          view_height: view.innerHeight,
        });
        warmed = true;
      } catch (error) {
        drop_painter(error);
      }
    },

    // Call before the old snapshot so the browser captures the drop on
    // its own layer, separate from the picture of the old page.
    lead(origin) {
      interrupt();
      end_lead();

      if (resolved_mode() === "ink") lead = start_drop(begin_ring(origin));
    },

    end_lead,

    cancel() {
      interrupt();
      end_lead();
    },

    // Changes the page with `change` (it may return a promise) inside the
    // transition. `origin` is the viewport point, [0..1, 0..1], where the
    // ring starts; a waiting lead drop overrides it. Resolves when the
    // transition has finished.
    async run(change, { origin } = {}) {
      const running = prepare(origin);

      if (!running) {
        await change();

        return;
      }

      let view_transition;
      try {
        view_transition = document_value.startViewTransition(change);
      } catch (error) {
        stop_drop(running.drop);
        clean_up();
        throw error;
      }

      return play(view_transition, running);
    },

    // Join during the host's update, but don't await this promise inside
    // that callback: the transition can't finish until the update returns.
    async join(view_transition, { origin } = {}) {
      return play(view_transition, prepare(origin));
    },

    dispose() {
      if (disposed) return;

      disposed = true;
      visit.removeEventListener("abort", controller.dispose);
      interrupt();
      end_lead();
      painter?.dispose();
      painter = null;
      soft = null;
      layer?.remove();
      layer = null;
      owned_style?.remove();
      owned_style = null;
      clip_style = null;
    },
  };

  if (!visit.aborted) visit.addEventListener("abort", controller.dispose, { once: true });
  return controller;
}

const with_burn = (options) => page_transition(create_page_transition, colors_of, options);
export { with_burn as create_page_transition };
