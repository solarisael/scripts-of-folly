import { BLUR_RADII } from "./blur_levels.js";
import { CAPTURE_ATTRIBUTE, TEXT_READY_ATTRIBUTE } from "./markers.js";

const PRETEXT_FRAGMENT_SELECTOR = ".sol__pretext_fragment";
let graphemes;

function text_nodes(root, view) {
  const walker = root.ownerDocument.createTreeWalker(
    root,
    view.NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        return node.nodeValue && node.nodeValue.trim()
          ? view.NodeFilter.FILTER_ACCEPT
          : view.NodeFilter.FILTER_REJECT;
      },
    },
  );
  const nodes = [];
  let node;
  while ((node = walker.nextNode())) nodes.push(node);
  return nodes;
}

function line_runs(node, doc) {
  const text = node.nodeValue;
  // Most effects cover one unbroken phrase. Its range already gives the
  // exact line, without a Segmenter or a layout read for each grapheme.
  const probe = doc.createRange();
  probe.selectNodeContents(node);
  const rects = probe.getClientRects();

  if (!rects.length) return [];
  if (rects.length === 1)
    return [{ start: 0, end: text.length, rect: rects[0] }];
  if (typeof Intl?.Segmenter === "function")
    graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });

  const boundaries = graphemes
    ? Array.from(graphemes.segment(text), (part) => part.index)
    : Array.from({ length: text.length }, (_, index) => index);
  boundaries.push(text.length);
  const runs = [];
  let start = 0;
  let previous = null;
  for (let index = 1; index < boundaries.length; index += 1) {
    const end = boundaries[index];
    probe.setStart(node, boundaries[index - 1]);
    probe.setEnd(node, end);
    const rect = probe.getClientRects()[0];
    if (!rect) continue;
    if (previous && Math.abs(rect.top - previous.top) > 0.5) {
      const range = doc.createRange();
      range.setStart(node, start);
      range.setEnd(node, boundaries[index - 1]);
      runs.push({
        start,
        end: boundaries[index - 1],
        rect: range.getBoundingClientRect(),
      });
      start = boundaries[index - 1];
    }
    previous = rect;
  }
  if (start < text.length && previous) {
    const range = doc.createRange();
    range.setStart(node, start);
    range.setEnd(node, text.length);
    runs.push({ start, end: text.length, rect: range.getBoundingClientRect() });
  }
  return runs;
}

// The space after a line break collapses to nothing on the page. Drawn, it
// would push the whole line aside. Counts the characters to leave out.
function collapsed_lead(node, run, doc) {
  const lead = node.nodeValue.slice(run.start, run.end).search(/\S/u);

  if (lead <= 0) return 0;

  const range = doc.createRange();
  range.setStart(node, run.start);
  range.setEnd(node, run.start + lead);

  return range.getBoundingClientRect().width > 0 ? 0 : lead;
}

function font_string(style) {
  return (
    style.font ||
    `${style.fontStyle} ${style.fontVariant} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
  );
}

function visible_color(style) {
  const fill = style.webkitTextFillColor || style.color;

  if (!fill || fill === "transparent") return null;
  if (/^rgba\([^)]*,\s*0\s*\)$/u.test(fill)) return null;

  return fill;
}

// A Range can have bounds even when it paints nothing. Visibility is
// inherited, but the canvas bypasses the opacity of intervening wrappers.
function run_style(element, owner, view) {
  const style = view.getComputedStyle(owner);

  if (style.visibility === "hidden" || style.visibility === "collapse") return null;

  for (let current = owner; current !== element; current = current.parentElement) {
    const wrapper = current === owner ? style : view.getComputedStyle(current);

    if (wrapper.display === "none" || wrapper.contentVisibility === "hidden" ||
        Number(wrapper.opacity) === 0) return null;
  }

  return style;
}

// Pretext copies the source colour into each fragment when it lays out. A host
// that hides the source until the GPU is ready makes that copy transparent.
// The nearest visible colour up the tree is the passage ink.
function ink_color(node, view, style) {
  for (let element = node; element; element = element.parentElement) {
    const fill = visible_color(
      element === node && style ? style : view.getComputedStyle(element),
    );

    if (fill) return fill;
  }

  return "rgba(255, 255, 255, 1)";
}

function display_text(value, style) {
  if (style.whiteSpace === "normal" || style.whiteSpace === "nowrap") {
    value = value.replace(/\s+/gu, " ");
  }
  if (style.textTransform === "uppercase") return value.toLocaleUpperCase();
  if (style.textTransform === "lowercase") return value.toLocaleLowerCase();
  if (style.textTransform === "capitalize")
    return value.replace(
      /(^|[\s-])(\p{L})/gu,
      (_, boundary, letter) => `${boundary}${letter.toLocaleUpperCase()}`,
    );
  return value;
}

function text_fragments(element) {
  if (element.matches(PRETEXT_FRAGMENT_SELECTOR)) return [element];

  return element.querySelectorAll(PRETEXT_FRAGMENT_SELECTOR);
}

function draw_pretext_fragments({
  element,
  fragments,
  context,
  bounds,
  inset,
  doc,
  view,
  owns,
}) {
  let first_owner = null;

  for (const fragment of fragments) {
    if (owns && !owns(fragment)) continue;

    const raw_text = fragment.textContent || "";

    if (!raw_text.trim()) continue;

    const style = run_style(element, fragment, view);

    if (!style) continue;

    const range = doc.createRange();
    range.selectNodeContents(fragment);
    const fragment_rect = range.getBoundingClientRect();

    if (!fragment_rect.width && !fragment_rect.height) continue;

    first_owner ??= fragment;
    const text = display_text(raw_text, style);
    context.font = font_string(style);
    context.fillStyle = ink_color(fragment, view, style);

    if ("letterSpacing" in context) {
      const letter_spacing = Number.parseFloat(style.letterSpacing);
      context.letterSpacing = Number.isFinite(letter_spacing)
        ? `${letter_spacing}px`
        : "0px";
    }

    const metrics = context.measureText(text);
    const ascent =
      metrics.fontBoundingBoxAscent || Number.parseFloat(style.fontSize) || 0;
    context.fillText(
      text,
      fragment_rect.left - bounds.left + inset,
      fragment_rect.top - bounds.top + inset + ascent,
    );
  }

  return first_owner;
}

function draw_native_text({
  element,
  context,
  bounds,
  inset,
  doc,
  view,
  owns,
}) {
  let first_owner = null;

  for (const node of text_nodes(element, view)) {
    if (owns && !owns(node)) continue;

    const owner = node.parentElement || element;
    const style = run_style(element, owner, view);
    const fill = style && visible_color(style);

    if (!fill) continue;

    context.font = font_string(style);
    context.fillStyle = fill;

    if ("letterSpacing" in context) {
      const letter_spacing = Number.parseFloat(style.letterSpacing);
      context.letterSpacing = Number.isFinite(letter_spacing)
        ? `${letter_spacing}px`
        : "0px";
    }

    for (const run of line_runs(node, doc)) {
      const value = display_text(
        node.nodeValue.slice(run.start + collapsed_lead(node, run, doc), run.end),
        style,
      );

      if (!value.trim()) continue;

      first_owner ??= owner;
      const metrics = context.measureText(value);
      const ascent =
        metrics.fontBoundingBoxAscent || Number.parseFloat(style.fontSize) || 0;
      context.fillText(
        value,
        run.rect.left - bounds.left + inset,
        run.rect.top - bounds.top + inset + ascent,
      );
    }
  }

  return first_owner;
}

// A viewport change can reflow text inside an unchanged border box.
// Read one range per text node, never the per-grapheme capture path.
export function resize_key(element, dpr, names) {
  return with_native_ink(element, () => {
    const doc = element.ownerDocument;
    const view = doc.defaultView ?? globalThis;
    const bounds = element.getBoundingClientRect();
    const key = [bounds.width, bounds.height, dpr];
    const style = view.getComputedStyle(element);
    for (const name of names) {
      for (const channel of ["intensity", "motion", "speed", "color"]) {
        key.push(style.getPropertyValue(`--text_fx_${name}_${channel}`));
      }
      key.push(style.getPropertyValue(`--site_fx_${name}_max_intensity`));
    }
    for (const channel of ["intensity", "motion", "speed", "color"]) {
      key.push(style.getPropertyValue(`--text_fx_marker_${channel}`),
        style.getPropertyValue(`--block_fx_marker_${channel}`));
    }
    for (const property of ["--site_fx_color", "--site_style_accent", "--site_fx_glow_mult",
      "--site_fx_motion_mult", "--site_fx_max_intensity"]) key.push(style.getPropertyValue(property));
    key.push(style.color, style.fontSize);
    const range = doc.createRange();
    for (const node of text_nodes(element, view)) {
      const owner = node.parentElement;
      const ink = run_style(element, owner, view);

      if (!ink) continue;

      key.push(
        font_string(ink),
        ink.letterSpacing,
        ink.textTransform,
        ink.whiteSpace,
        owner.matches(PRETEXT_FRAGMENT_SELECTOR) ? ink_color(owner, view, ink) : visible_color(ink),
      );
      range.selectNodeContents(node);
      for (const rect of range.getClientRects())
        key.push(rect.x - bounds.x, rect.y - bounds.y, rect.width, rect.height);
    }
    return JSON.stringify(key);
  });
}

/**
 * Capture settled native text ink into a reusable transparent canvas.
 * `owns(node)` limits the capture to the text nodes and Pretext fragments it
 * accepts. With `owns`, a capture that owns no text returns null.
 */
export function capture_text(
  element,
  { dpr = 1, padding = 8, soft = false, owns = undefined } = {},
) {
  if (!element || element.nodeType !== 1) return null;

  const requestedDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const inset = Number.isFinite(padding) && padding >= 0 ? padding : 0;
  const doc = element.ownerDocument;
  const view = doc.defaultView ?? globalThis;
  return with_native_ink(element, () => {
    const bounds = element.getBoundingClientRect();
    const width = Math.max(1, bounds.width + inset * 2);
    const height = Math.max(1, bounds.height + inset * 2);
    const canvas = doc.createElement("canvas");
    canvas.width = Math.ceil(width * requestedDpr);
    canvas.height = Math.ceil(height * requestedDpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    const context = canvas.getContext("2d");

    if (!context) return null;

    context.scale(requestedDpr, requestedDpr);
    context.textBaseline = "alphabetic";

    const fragments = text_fragments(element);
    const first_owner = fragments.length
      ? draw_pretext_fragments({ element, fragments, context, bounds, inset, doc, view, owns })
      : draw_native_text({ element, context, bounds, inset, doc, view, owns });

    if (owns && !first_owner) return null;

    const first_style = first_owner ? view.getComputedStyle(first_owner) : null;
    let soft_canvas = null;

    if (soft) {
      soft_canvas = doc.createElement("canvas");
      // The sharp layer already lives in glyph. The other masks have at
      // least a 2 CSS px blur, so sample them at half the ink density.
      const layer_width = Math.ceil(canvas.width / 2);
      const layer_height = Math.ceil(canvas.height / 2);
      soft_canvas.width = layer_width;
      soft_canvas.height = layer_height * (BLUR_RADII.length - 1);
      const soft_context = soft_canvas.getContext("2d");

      if (!soft_context || !("filter" in soft_context)) return null;

      for (let index = 1; index < BLUR_RADII.length; index += 1) {
        const top = (index - 1) * layer_height;
        soft_context.save();
        soft_context.beginPath();
        soft_context.rect(0, top, layer_width, layer_height);
        soft_context.clip();
        soft_context.filter = `blur(${BLUR_RADII[index] * requestedDpr / 2}px)`;
        soft_context.drawImage(canvas, 0, top, layer_width, layer_height);
        soft_context.restore();
      }
    }

    const font_size = first_style
      ? Number.parseFloat(first_style.fontSize) || 0
      : 0;

    return {
      canvas,
      soft_canvas,
      width,
      height,
      padding: inset,
      rect: {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
      },
      font_size,
      base_color: first_owner
        ? ink_color(first_owner, view, first_style)
        : "rgba(255, 255, 255, 1)",
    };
  });
}

export function with_native_ink(element, read) {
  const ready_values = new Map();

  for (let current = element; current; current = current.parentElement) {
    if (current.hasAttribute(TEXT_READY_ATTRIBUTE))
      ready_values.set(current, current.getAttribute(TEXT_READY_ATTRIBUTE));
  }

  const captureValue = element.getAttribute(CAPTURE_ATTRIBUTE);

  for (const ready of ready_values.keys()) ready.removeAttribute(TEXT_READY_ATTRIBUTE);
  element.setAttribute(CAPTURE_ATTRIBUTE, "");

  try {
    return read();
  } finally {
    for (const [ready, value] of ready_values)
      ready.setAttribute(TEXT_READY_ATTRIBUTE, value);

    if (captureValue !== null) element.setAttribute(CAPTURE_ATTRIBUTE, captureValue);
    else element.removeAttribute(CAPTURE_ATTRIBUTE);
  }
}
