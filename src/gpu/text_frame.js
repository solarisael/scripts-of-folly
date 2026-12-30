import { LEVELS } from "./budget.js";
import { held_text } from "./snapshot.js";
import { PANEL_READY_ATTRIBUTE, TEXT_READY_ATTRIBUTE } from "./markers.js";
import { effect_dpr, presentation_is_attached, present_tile } from "./presentation.js";

// One atlas per scale. Keep rows inside the WebGL2 texture limit; an
// oversized tile gets its own batch, just as a single capture did.
const MAX_ATLAS_PIXELS = 4096;
const ATLAS_GAP = 2;
function pack_atlas(items, density) {
  const batches = [];
  let batch, x = 0, y = 0, row_height = 0;
  for (const item of items) {
    const width = Math.max(1, Math.ceil(item.width * density));
    const height = Math.max(1, Math.ceil(item.height * density));
    if (x && x + width > MAX_ATLAS_PIXELS) {
      x = 0;
      y += row_height + ATLAS_GAP;
      row_height = 0;
    }
    if (!batch || (y && y + height > MAX_ATLAS_PIXELS)) {
      batch = { tiles: [], width: 1, height: 1 };
      batches.push(batch);
      x = y = row_height = 0;
    }
    // Cover the whole rounded tile, including the last fractional CSS pixel.
    const left = x / density, top = y / density;
    batch.tiles.push({
      item, x, y, width, height,
      handle: item.handle,
      rect: { left, top, width: width / density, height: height / density },
      clip: { left, top, right: (x + width) / density, bottom: (y + height) / density },
    });
    batch.width = Math.max(batch.width, x + width);
    batch.height = Math.max(batch.height, y + height);
    x += width + ATLAS_GAP;
    row_height = Math.max(row_height, height);
  }
  return batches;
}

const ready_attribute = (item) =>
  item.kind === "panel" ? PANEL_READY_ATTRIBUTE : TEXT_READY_ATTRIBUTE;

export function present_batch(tiles, image) {
  for (const tile of tiles) {
    const { item } = tile;

    if (!presentation_is_attached(item)) continue;

    try {
      present_tile(item, image, tile);
    } catch (error) {
      item.fail(error);
    }
  }
}

export async function draw_text(items, renderer, budget, view, now, frame_ms, seconds, live) {
  const dpr = effect_dpr(view);
  const by_scale = new Map();

  for (const item of items) {
    if (!item.presentation) continue;

    // Even a zero-rate effect needs a replacement after native ink returns
    // or the last visible ripple expires.
    const settle = item.handle.settle_at !== undefined && now >= item.handle.settle_at;

    if (item.presented && !settle) {
      if (item.awake === 0 && item.painted_awake === 0) continue;
      // Deliver the final picture even when the budget has frozen a tile.
      const finishing = item.awake === 1 && item.painted_awake < 1;
      if (!finishing && !budget.due(item, now)) continue;
    }

    const level = budget.level_of(item);
    const marker = String(LEVELS.indexOf(level));

    if (item.target.getAttribute("data-folly-gpu-level") !== marker)
      item.target.setAttribute("data-folly-gpu-level", marker);

    if (!by_scale.has(level.scale)) by_scale.set(level.scale, []);

    by_scale.get(level.scale).push(item);
  }

  async function draw_group(group, scale) {
    const density = dpr * scale;

    for (const batch of pack_atlas(group, density)) {
      if (!live()) return;

      let copied;
      try {
        renderer.fit(batch.width / density, batch.height / density, dpr, scale);
        copied = await renderer.render(batch.tiles, seconds, now);
      } catch (error) {
        if (!live()) return;

        // A rejected submission cannot name the offending tile. Only split
        // that batch, never retry a failed individual effect.
        if (batch.tiles.length === 1) batch.tiles[0].item.fail(error);
        else {
          console.warn("[Scripts of Folly] Isolating a failed text atlas.", error);
          for (const { item } of batch.tiles) {
            if (item.presentation) await draw_group([item], scale);
          }
        }
        continue;
      }

      if (!live()) return;
      if (!copied) present_batch(batch.tiles, renderer.canvas);

      // WebGL2 copies its short-lived bitmap during submission. In either
      // backend, native ink stays visible until the submission has settled.
      for (const { item } of batch.tiles) {
        // A still picture needs its presenter, not the images behind it.
        item.painted_awake = item.awake;
        if (!item.animated && item.awake === 1) item.handle.rest?.();
        if (item.presented || !presentation_is_attached(item)) continue;

        item.presentation.canvas.style.visibility = "visible";
        item.target.setAttribute(ready_attribute(item), "ready");
        held_text.get(item.target)?.release(item.presentation);
        item.presented = true;
        item.shown?.();
      }
    }
  }

  for (const [scale, group] of by_scale) {
    if (!live()) return;

    // A timestamp can come back before render resolves.
    for (const item of group)
      budget.drawn(item, now, frame_ms, item.width * item.height * dpr * dpr, scale);

    await draw_group(group, scale);
  }
}
