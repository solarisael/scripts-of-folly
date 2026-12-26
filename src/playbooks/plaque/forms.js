// Every plaque is a recipe, and the same recipe always cuts the same stone. To
// add a form, add a line to PLAQUE_FORMS. `{{fx:plaque:name}}` uses it, and an
// editor can list it.
//
// broken  how far each side is broken away, in CSS pixels. The words move
//         clear of it.
// slant   which end of a broken side lost more, from -1 to 1
// corner  one lost corner: which one (x and y are -1 or 1) and how much of it
// chips   how many flakes left the edges, from 0 to 12
// bed     the piece of marble: where the slab was cut from the baked bed
// seed    where the cracks and chips fall
// lost    how deep the strokes of the passages that wore away still are
// gold    how much leaf is left in the letters, from 0 to 1
const SIDES = Object.freeze(["top", "right", "bottom", "left"]);

const recipe = ({
  broken = {},
  slant = 0,
  corner = [1, -1, 0],
  chips = 6,
  bed = [376, 190],
  seed = 0,
  lost = 1,
  gold = 1,
}) => {
  const reach = SIDES.map((side) => broken[side] ?? 0);

  return Object.freeze({
    broken: Object.freeze(reach),
    corner: Object.freeze([...corner, chips]),
    bed: Object.freeze([...bed, seed, 0]),
    age: Object.freeze([lost, gold, slant, 0]),
  });
};

export const DEFAULT_PLAQUE_FORM = "worn";

export const PLAQUE_FORMS = Object.freeze({
  worn: recipe({ corner: [1, -1, 31] }),
  // Only the last passage is left. The stone above it broke away.
  remnant: recipe({
    broken: { top: 104 },
    slant: 0.9,
    chips: 4,
    seed: 3,
    lost: 1.8,
  }),
  // A piece from the middle of a larger stone.
  shard: recipe({
    broken: { left: 76, bottom: 58 },
    slant: -0.8,
    corner: [1, -1, 24],
    chips: 3,
    bed: [80, 610],
    seed: 8,
    gold: 0.5,
  }),
});

export const PLAQUE_FORM_NAMES = Object.freeze(Object.keys(PLAQUE_FORMS));

// Gives a panel the room its broken sides need, and returns the recipe for the
// shader.
export const cut_plaque = (panel) => {
  const asked = panel.dataset.textFxForm ?? DEFAULT_PLAQUE_FORM;
  const known = PLAQUE_FORM_NAMES.includes(asked);

  if (!known) console.warn(`[Scripts of Folly] No plaque form named "${asked}".`);

  const form = PLAQUE_FORMS[known ? asked : DEFAULT_PLAQUE_FORM];

  SIDES.forEach((side, index) =>
    panel.style.setProperty(`--plaque_room_${side}`, `${form.broken[index]}px`),
  );

  return form;
};
