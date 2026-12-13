// Whether a GPU effect is on screen. A reader serves one frame: it reads the
// style and the layout box of each element at most once, so an ancestor that
// many effects share costs one read.

function clips(value) {
  return value === "hidden" || value === "clip" || value === "scroll" || value === "auto";
}

function clipping_overflow(style) {
  return clips(style.overflow) || clips(style.overflowX) || clips(style.overflowY);
}

function is_hidden(style) {
  return (
    style.display === "none" ||
    style.visibility === "hidden" ||
    Number(style.opacity) === 0
  );
}

function viewport_clip(document_value, view, pre_roll) {
  const height = Math.max(
    1,
    view.innerHeight || document_value.documentElement.clientHeight || 1,
  );
  // A pre-roll reaches one viewport height above and below the screen.
  const roll = pre_roll ? height : 0;

  return {
    left: 0,
    top: -roll,
    right: Math.max(
      1,
      view.innerWidth || document_value.documentElement.clientWidth || 1,
    ),
    bottom: height + roll,
  };
}

function intersect(clip, rect) {
  const left = Math.max(clip.left, rect.left);
  const top = Math.max(clip.top, rect.top);
  const right = Math.min(clip.right, rect.right);
  const bottom = Math.min(clip.bottom, rect.bottom);

  return right > left && bottom > top ? { left, top, right, bottom } : null;
}

function cached(read) {
  const cache = new Map();
  return (element) => {
    let value = cache.get(element);

    if (!value) {
      value = read(element);
      cache.set(element, value);
    }

    return value;
  };
}

// Returns `visible_clip(tile)` for one frame: the part of `tile` that the
// viewport and its clipping ancestors show, in viewport pixels. Null when
// nothing shows. `tile` is a drawn item, or a target before its capture as
// { target, padding }: its layout box with `padding` CSS pixels on each side.
// `pre_roll` extends the viewport one viewport height above and below, so
// that preparation can start before a scroll arrives. Draw gates omit it.
export function create_visible_clip(document_value, view, { pre_roll = false } = {}) {
  const style_of = cached((element) => view.getComputedStyle(element));
  const rect_of = cached((element) => element.getBoundingClientRect());
  // Null is a cached result: the ancestor hides all its content.
  const content_clips = new Map();
  const chain = [];
  const viewport = viewport_clip(document_value, view, pre_roll);

  const own_clip = (element, outer) => {
    const style = style_of(element);

    if (is_hidden(style)) return null;

    return clipping_overflow(style)
      ? intersect(outer, rect_of(element))
      : outer;
  };

  const content_clip = (element) => {
    let current = element;
    while (
      current &&
      current !== document_value.documentElement &&
      !content_clips.has(current)
    ) {
      chain.push(current);
      current = current.parentElement;
    }
    let clip = content_clips.has(current) ? content_clips.get(current) : viewport;
    while (chain.length) {
      const ancestor = chain.pop();
      clip = clip && own_clip(ancestor, clip);
      content_clips.set(ancestor, clip);
    }

    return clip;
  };

  return (tile) => {
    if (document_value.visibilityState === "hidden") return null;

    const { target, padding = 0 } = tile;
    const box = rect_of(target);
    const width = Number.isFinite(tile.width) ? tile.width : box.width + 2 * padding;
    const height = Number.isFinite(tile.height) ? tile.height : box.height + 2 * padding;
    const left = box.left + (box.width - width) / 2;
    const top = box.top + (box.height - height) / 2;
    const right = left + width, bottom = top + height;

    // Offscreen tiles don't need computed style or an ancestor walk.
    if (!(width > 0 && height > 0 && left < viewport.right && top < viewport.bottom &&
          right > viewport.left && bottom > viewport.top) ||
        !Number.isFinite(right) || !Number.isFinite(bottom))
      return null;
    if (is_hidden(style_of(target))) return null;

    const outer = content_clip(target.parentElement);

    return outer && intersect(outer, { left, top, right, bottom });
  };
}
