import { engine } from "./index.js";

const queues = new WeakMap();

function queue_for(doc, view) {
  const owner = engine(doc);
  const current = queues.get(owner);

  if (current) return current;

  const pending = new Set();
  const motion = view.matchMedia?.("(prefers-reduced-motion: reduce)");
  let epoch, reduced = false;

  function sync_motion() {
    const enabled = motion?.matches === true;
    if (enabled === reduced) return;

    reduced = enabled;
    owner.api?.awakening_set_reduced_motion(enabled);
    sync();
  }

  // A listener may register a replacement during a document transition.
  // Use the committed generation, not the order of the event callbacks.
  function sync() {
    const next = owner.api?.awakening_epoch();

    if (next !== epoch) {
      for (const item of pending) item.target = null;
      pending.clear();
      epoch = next;
    }
    return epoch;
  }

  const queue = { api: owner.api, pending, sync_motion, sync };

  if (!owner.stopped) {
    owner.on("transition", sync);
    motion?.addEventListener?.("change", sync_motion);
    owner.on("stop", () => motion?.removeEventListener?.("change", sync_motion));
  }
  queues.set(owner, queue);
  return queue;
}

function distance_squared(doc, view, box) {
  const width = view.innerWidth || doc.documentElement.clientWidth;
  const height = view.innerHeight || doc.documentElement.clientHeight;

  const x = box.left + (box.right ?? box.left + box.width) - width;
  const y = box.top + (box.bottom ?? box.top + box.height) - height;

  return (x * x + y * y) / 4;
}

// The first draw seals all visible registrations, not just its own renderer's.
// An ancestor waits for its farthest descendant. Breaking equal distances by
// depth makes that a strict child-first order without reordering DOM captures.
function enqueue({ pending, api }) {
  const distances = new Map();

  for (const item of pending) {
    distances.set(item.target, Math.max(distances.get(item.target) ?? 0, item.distance));
  }

  for (const item of pending) {
    for (let node = item.target.parentElement; node; node = node.parentElement) {
      item.depth++;
      if (distances.get(node) < item.distance) distances.set(node, item.distance);
    }
  }

  for (const item of pending) {
    item.id = api.awakening_enqueue(distances.get(item.target), item.depth);
    item.target = null;
  }
  pending.clear();
}

// The existing page clock is the sole driver. A result below one requests
// another sample; one is terminal and no longer crosses the WASM boundary.
export function awakening(target, doc = target.ownerDocument, clip) {
  const view = doc.defaultView ?? globalThis;
  const queue = queue_for(doc, view);

  const { pending, api } = queue;
  let item;

  queue.sync_motion();
  if (queue.sync()) {
    const distance = distance_squared(doc, view, clip ?? target.getBoundingClientRect());

    item = { target, distance, depth: 0, id: 0 };
    pending.add(item);
  }

  function dispose() {
    if (!item) return;

    if (item.id) api.awakening_dispose(item.id);
    else pending.delete(item);
    item = null;
  }

  function sample(now, instant = false) {
    if (!item) return 1;

    queue.sync_motion();
    if (instant) {
      dispose();
      return 1;
    }

    if (!item.id) {
      queue.sync();
      if (pending.has(item)) enqueue(queue);
    }

    const awake = item.id ? api.awakening_sample(item.id, now) : 1;

    if (awake === 1) item = null;
    return awake;
  }

  return { sample, dispose };
}
