// The passage ID fixes the shuffle across recaptures, page turns and reflow.
export function water_variants(id) {
  let seed = 2166136261;
  for (let i = 0; i < id.length; i++) seed = Math.imul(seed ^ id.charCodeAt(i), 16777619);

  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;

    return seed / 4294967296;
  }

  const bag = [0, 1, 2, 3, 4, 5, 6, 7];
  let remaining = 0;
  let last;

  return () => {
    if (!remaining) remaining = bag.length;
    let slot = Math.floor(random() * remaining);

    // At the start of a new bag the last draw is back in the pool.
    if (bag[slot] === last) slot = (slot + 1) % remaining;

    last = bag[slot];
    remaining--;
    bag[slot] = bag[remaining];
    bag[remaining] = last;

    return [last, random(), 0.9 + 0.2 * random(), random() < 0.5 ? -1 : 1];
  };
}

// The latest drop replaces the previous one within reach. Keep its origin
// relative to each word so scrolling carries the wave with the passage.
export function disturb(water, target, point) {
  const view = target.ownerDocument.defaultView;

  if (view.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const started = view.performance.now();
  for (const [word, field] of water) {
    if (!field.variation) continue;

    const rect = word.getBoundingClientRect();
    const x = point.x - rect.left - rect.width / 2;
    const y = point.y - rect.top - rect.height / 2;

    if (Math.abs(x) > 280 + rect.width / 2 || Math.abs(y) > 280 + rect.height / 2) continue;

    field.drop = { x, y, started };
  }
}

export function bind_water_input(passage, water) {
  const click = (event) => {
    const word = event.target;

    if (!water.get(word)?.reactive) return;

    if (event.detail) {
      disturb(water, word, { x: event.clientX, y: event.clientY });
      return;
    }

    const box = word.getBoundingClientRect();
    disturb(water, word, { x: box.left + box.width / 2, y: box.top + box.height / 2 });
  };
  const key = (event) => {
    if (!water.get(event.target)?.reactive || !["Enter", " "].includes(event.key)) return;

    event.preventDefault();
    if (!event.repeat) event.target.click();
  };
  passage.addEventListener("click", click);
  passage.addEventListener("keydown", key);

  return () => {
    passage.removeEventListener("click", click);
    passage.removeEventListener("keydown", key);
  };
}
