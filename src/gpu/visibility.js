// Whether a GPU effect is on screen. A reader serves one frame: it reads the
// style and the layout box of each element at most once, so an ancestor that
// many effects share costs one read.

function finite_rect(rect) {
  return (
    rect &&
    [rect.left, rect.top, rect.width, rect.height].every(Number.isFinite)
  );
}

function clipping_overflow(style) {
  return [style.overflow, style.overflowX, style.overflowY].some(
    (value) =>
      value === "hidden" ||
      value === "clip" ||
      value === "scroll" ||
      value === "auto",
  );
}

function is_hidden(style) {
  return (
    style.display === "none" ||
    style.visibility === "hidden" ||
    Number(style.opacity) === 0
  );
}

function viewport_clip(document_value, view) {
  return {
    left: 0,
    top: 0,
    right: Math.max(
      1,
      view.innerWidth || document_value.documentElement.clientWidth || 1,
    ),
    bottom: Math.max(
      1,
      view.innerHeight || document_value.documentElement.clientHeight || 1,
    ),
  };
}

function intersect(clip, rect) {
  return {
    left: Math.max(clip.left, rect.left),
    top: Math.max(clip.top, rect.top),
    right: Math.min(clip.right, rect.right),
    bottom: Math.min(clip.bottom, rect.bottom),
  };
}

function cached(cache, element, read) {
  if (!cache.has(element)) cache.set(element, read(element));
  return cache.get(element);
}

// Returns `visible_clip(item)` for one frame: the part of `item` that the
// viewport and its clipping ancestors show, in viewport pixels. Null when
// nothing shows.
export function create_visible_clip(document_value, view) {
  const styles = new Map();
  const rects = new Map();
  // Element -> the part of the viewport that it and its ancestors let their
  // content show, or null when one of them hides it.
  const content_clips = new Map();
  let viewport = null;

  const style_of = (element) =>
    cached(styles, element, (key) => view.getComputedStyle(key));
  const rect_of = (element) =>
    cached(rects, element, (key) => key.getBoundingClientRect());

  const own_clip = (element, outer) => {
    const style = style_of(element);
    if (is_hidden(style)) return null;
    return clipping_overflow(style)
      ? intersect(outer, rect_of(element))
      : outer;
  };

  const content_clip = (element) => {
    const chain = [];
    let current = element;
    while (
      current &&
      current !== document_value.documentElement &&
      !content_clips.has(current)
    ) {
      chain.push(current);
      current = current.parentElement;
    }
    let clip = content_clips.has(current)
      ? content_clips.get(current)
      : (viewport ??= viewport_clip(document_value, view));
    for (const ancestor of chain.reverse()) {
      clip = clip && own_clip(ancestor, clip);
      content_clips.set(ancestor, clip);
    }
    return clip;
  };

  return (item) => {
    if (document_value.visibilityState === "hidden") return null;

    const target = item.target;
    if (is_hidden(style_of(target))) return null;

    const target_rect = rect_of(target);
    const rect = {
      left: target_rect.left + (target_rect.width - item.width) / 2,
      top: target_rect.top + (target_rect.height - item.height) / 2,
      width: item.width,
      height: item.height,
    };
    if (!finite_rect(rect) || rect.width <= 0 || rect.height <= 0) return null;

    const outer = content_clip(target.parentElement);
    if (!outer) return null;
    const clip = intersect(outer, {
      left: rect.left,
      top: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
    });
    if (clip.right <= clip.left || clip.bottom <= clip.top) return null;

    return clip;
  };
}
