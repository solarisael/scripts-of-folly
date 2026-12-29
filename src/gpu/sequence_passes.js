// The image passes of one ordered sequence (docs/ordered-effects.md).
//
// The first group draws the captured letters, as a plain stack does. Each
// later group draws the finished image of the group before it. Every image
// is a transparent texture of premultiplied color in the format of the atlas.
// Two images alternate, so no pass reads the image that it writes. The last
// pass is an ordinary atlas draw: ./backend.js places it with the other tiles.
import { BLUR_RADII } from "./blur_levels.js";

// CSS pixels that the later groups may add around the capture, on each side.
// enough: the reach of all later groups is capped here, so three wide steps
// at intensity 5 lose the outer edge of their halo; raise this cap and
// SEQUENCE_ITEM_BYTES together when an authored sequence shows that cut.
export const SEQUENCE_REACH_LIMIT = 96;
// Bytes of images that the sequences of one page may hold, at full scale.
export const SEQUENCE_PAGE_BYTES = 64 * 2 ** 20;
const SEQUENCE_ITEM_BYTES = 16 * 2 ** 20;
const MAX_DIMENSION = 4096;

// The blur kernel of IMAGE_BLUR (./wgsl.js): TAPS on each side, one step
// apart, with a standard deviation of four steps.
const TAPS = 12;
const STEP = 3 / TAPS;
// enough: three rounds reach a 40 pixel deviation; Blur at intensity 5 and
// 1.5 density asks for 25. A site multiplier above 1.6 on that setting gets
// a weaker blur than it asks; add a half-density round when a site uses one.
const MAX_ROUNDS = 3;

const ZERO = Object.freeze([0, 0, 0, 0]);
const UNIT = Object.freeze([0, 0, 1, 1]);

// The image effects that read soft coverage. Their masks come from the
// image itself, never from the first capture.
const MASK_EFFECTS = new Set(["glow"]);
// Each mask blurs the one before it. Variances add, so this much more blur
// turns the mask of one radius into the mask of the next.
const MASK_SIGMAS = BLUR_RADII.slice(1).map((radius, index) =>
  Math.sqrt(radius ** 2 - BLUR_RADII[index] ** 2),
);

// The glyph rule asks for a mask of this radius. The image rule uses the
// same number as its deviation, so `glow>blur` softens the letters as much
// as `glow+blur` does.
const blur_sigma = (intensity, dpr) => Math.max(1, dpr) * (1 + 2 * intensity);

// How far each image effect can put ink beyond its input, in CSS pixels.
// These follow the travel and radii of the stages in ./wgsl.js.
const REACH = {
  blur: ({ intensity }, dpr) => 3 * blur_sigma(intensity, dpr),
  glow: ({ intensity, motion, font_size }) =>
    2 * Math.min(BLUR_RADII.at(-1), 1.05 * font_size * intensity) + 0.1 * font_size * motion,
  glitch: ({ intensity, motion, font_size }) => font_size * intensity * (0.075 * motion + 0.04),
  chroma: ({ intensity, font_size }) => 0.05 * font_size * intensity,
  float: ({ intensity, motion, font_size }) => 0.4 * font_size * intensity * motion,
  shake: ({ intensity, motion, font_size }) => 0.1 * font_size * intensity * motion,
  wiggle: ({ intensity, motion, font_size }, dpr, { width, height }) =>
    intensity * motion * (0.075 * font_size + 0.0048 * Math.max(width, height)),
  flicker: () => 0,
};

// A refusal is a decision, not a fault: the words keep their native ink and
// the report names `code`.
export function sequence_refusal(code, message) {
  return Object.assign(new Error(message), { sequence_code: code });
}

/**
 * The size of the images of a sequence, before any allocation. `capture` is
 * the padded capture in CSS pixels; the word keeps its place at the center.
 * Throws a "limit" refusal for a sequence that cannot fit.
 */
export function sequence_layout(capture, groups, dpr, max_dimension = MAX_DIMENSION) {
  let reach = 0;

  for (const { names, parameter_sets } of groups.slice(1)) {
    names.forEach((name, index) => {
      reach += REACH[name](parameter_sets[index], dpr, capture);
    });
  }

  const extra = groups.length < 2 ? 0 : Math.min(SEQUENCE_REACH_LIMIT, 2 * Math.ceil(reach / 2));
  const width = capture.width + 2 * extra;
  const height = capture.height + 2 * extra;
  const pixel_width = Math.ceil(width * dpr);
  const pixel_height = Math.ceil(height * dpr);
  const masks = groups.slice(1).some(({ names }) => names.some((name) => MASK_EFFECTS.has(name)));
  const mask_rows = MASK_SIGMAS.length * Math.ceil(pixel_height / 2);
  const bytes = groups.length < 2
    ? 0
    : 8 * pixel_width * pixel_height + (masks ? 8 * Math.ceil(pixel_width / 2) * mask_rows : 0);
  const limit = Math.min(MAX_DIMENSION, max_dimension);

  if (pixel_width > limit || pixel_height > limit || (masks && mask_rows > limit)) {
    throw sequence_refusal("limit",
      `A sequence image of ${pixel_width} by ${pixel_height} pixels exceeds the ${limit} pixel limit.`);
  }
  if (bytes > SEQUENCE_ITEM_BYTES) {
    throw sequence_refusal("limit",
      `A sequence needs ${bytes} bytes of images; one sequence may hold ${SEQUENCE_ITEM_BYTES}.`);
  }

  return { extra, width, height, masks, bytes };
}

// The deviation of each round of a blur of `sigma` pixels. A sparse tap must
// not step over detail: one pixel on a sharp image, then three quarters of
// the blur that the earlier rounds applied.
export function blur_rounds(sigma) {
  const rounds = [];
  const total = sigma * sigma;
  let done = 0;

  while (rounds.length < MAX_ROUNDS && total - done > 0.01) {
    const stride = Math.max(1, 0.75 * Math.sqrt(done));
    const round = Math.min(Math.sqrt(total - done), stride / STEP);
    rounds.push(round);
    done += round * round;
  }

  return rounds;
}

/**
 * What each group asks of the GPU. The first group is one ink draw of the
 * letters. A later group filters its input when it names Blur, then draws
 * its other effects, with soft masks of the input when one of them needs them.
 */
export function sequence_steps(groups, dpr) {
  return groups.map(({ names, parameter_sets }, index) => {
    const at = index ? names.indexOf("blur") : -1;

    if (at < 0) {
      return {
        names, parameter_sets, blur: null,
        masks: index > 0 && names.some((name) => MASK_EFFECTS.has(name)),
      };
    }

    const { intensity } = parameter_sets[at];
    const rest = names.filter((_, position) => position !== at);

    return {
      names: rest,
      parameter_sets: parameter_sets.filter((_, position) => position !== at),
      blur: { intensity, rounds: blur_rounds(blur_sigma(intensity, dpr) * dpr).length },
      masks: rest.some((name) => MASK_EFFECTS.has(name)),
    };
  });
}

export const MASK_DRAWS = 2 * MASK_SIGMAS.length;

// enough: every due frame redraws all groups, even when the first groups
// never move; keep the image of a still prefix when a profile shows its
// passes as the larger part of a sequence frame.
/**
 * The passes of one sequence. `steps[index]` holds the draws that the
 * backend made for `sequence_steps()[index]`: `draw` (the ink draw, or null
 * for a later group that only blurs), `blur` ({ intensity, draws }) and
 * `mask_draws`. Images are allocated at the first draw and whenever the
 * scale changes, and released by `rest()`.
 */
export function create_sequence({ api, gpu, format, span_of }, layout, capture, steps, mix) {
  const inner = new Float32Array(4);
  const quad = { frame: new Float32Array([1, 1, 0, 1]), rect: UNIT, clip: UNIT };
  const last = steps.at(-1);
  const stats = { passes: 1, bytes: 0, scale: 1 };
  let images = null;

  function release(held) {
    for (const target of [...(held?.pair ?? []), ...(held?.masks ?? [])]) target.destroy();
  }

  // A new size gets new textures. A resized target can leave a draw bound
  // to the storage that it replaced.
  function allocate(width, height) {
    const held = { width, height, pair: [], masks: null, bytes: 8 * width * height };
    const make = (list, size, label) => {
      list.push(api.target(gpu, { size, format, label, clearColor: ZERO }));
    };

    try {
      for (const index of [0, 1]) make(held.pair, [width, height], `folly-vgpu.sequence-${index}`);

      if (layout.masks) {
        const size = [Math.ceil(width / 2), MASK_SIGMAS.length * Math.ceil(height / 2)];
        held.masks = [];
        // The first holds the finished masks. The second holds each
        // horizontal pass until its vertical pass reads it.
        for (const label of ["masks", "mask-scratch"]) make(held.masks, size, `folly-vgpu.sequence-${label}`);
        held.bytes += 8 * size[0] * size[1];
      }

      return held;
    } catch (error) {
      release(held);
      throw error;
    }
  }

  function rest() {
    release(images);
    images = null;
    stats.bytes = 0;
  }

  // Every pass but the last. Returns the draw of the last pass; the caller
  // places it in the atlas tile, which has the pixel size of the images.
  function encode(frame, handle, tile, clock, density) {
    if (steps.length === 1) return steps[0].draw;

    const { width, height } = tile;
    const awake = tile.item?.awake ?? 1;
    stats.scale = density / clock[3];

    // The letters land on whole pixels at the center, as in a plain tile.
    const letters_width = Math.min(width, Math.ceil(capture.width * density));
    const letters_height = Math.min(height, Math.ceil(capture.height * density));
    const letters = [
      Math.floor((width - letters_width) / 2) / density,
      Math.floor((height - letters_height) / 2) / density,
      letters_width / density,
      letters_height / density,
    ];

    if (awake === 0) {
      // The mix still needs a valid image binding after a previous rest().
      mix.set({ image: capture.texture, letters, amount: ZERO });
      stats.passes = 1;
      return mix;
    }

    if (images?.width !== width || images.height !== height) {
      const next = allocate(width, height);
      release(images);
      images = next;
    }

    const { pair, masks } = images;
    let passes = 0;
    const pass = (target, draw, options) => {
      // Span 0 belongs to the atlas draw.
      const timer = span_of(handle, ++passes);
      frame.pass(
        { target, clear: ZERO, ...options, ...(timer && { timer }) },
        (open) => open.draw(draw),
      );
    };
    // All groups share the time of this frame, or the time of a paused draw.
    const time = handle.time ?? clock[2];
    inner[0] = width / density;
    inner[1] = height / density;
    inner[2] = quad.frame[2] = time;
    inner[3] = quad.frame[3] = clock[3];
    const full = [0, 0, inner[0], inner[1]];
    steps[0].draw.set({ frame: inner, rect: letters, clip: full });
    pass(pair[0], steps[0].draw);

    // pair[at] holds the finished image of the group before this one.
    let at = 0;
    let final;

    function blur(step) {
      const rounds = blur_rounds(blur_sigma(step.blur.intensity, clock[3]) * density)
        .slice(0, step.blur.draws.length / 2);

      rounds.forEach((sigma, index) => {
        const stride = sigma * STEP;
        const horizontal = step.blur.draws[2 * index];
        const vertical = step.blur.draws[2 * index + 1];
        horizontal.set({ ...quad, image: pair[at].color, source: UNIT, kernel: [stride / width, 0, 0, 0] });
        pass(pair[1 - at], horizontal);
        vertical.set({ image: pair[1 - at].color, source: UNIT, kernel: [0, stride / height, 0, 0] });

        if (awake === 1 && step === last && !step.draw && index === rounds.length - 1) {
          final = vertical;
        } else {
          vertical.set(quad);
          pass(pair[at], vertical);
        }
      });
    }

    // Four rows of coverage, each a wider blur of the row above it, at half
    // the density of the image: the layout that soft_mask() reads.
    function soften(step) {
      const [atlas, scratch] = masks;
      const [mask_width, rows_height] = atlas.size;
      const rows = MASK_SIGMAS.length;

      MASK_SIGMAS.forEach((sigma, level) => {
        const stride = sigma * density / 2 * STEP;
        const row = [0, level / rows, 1, 1 / rows];
        const options = {
          viewport: { x: 0, y: level * rows_height / rows, width: mask_width, height: rows_height / rows },
          clear: level ? false : ZERO,
        };
        const [horizontal, vertical] = step.mask_draws.slice(2 * level);
        horizontal.set({
          ...quad,
          image: level ? atlas.color : pair[at].color,
          source: level ? [0, (level - 1) / rows, 1, 1 / rows] : UNIT,
          kernel: [stride / mask_width, 0, 0, 0],
        });
        pass(scratch, horizontal, options);
        vertical.set({ ...quad, image: scratch.color, source: row, kernel: [0, stride / rows_height, 0, 0] });
        pass(atlas, vertical, options);
      });
    }

    for (const step of steps.slice(1)) {
      if (step.blur) blur(step);
      if (!step.draw) continue;
      if (step.mask_draws) soften(step);

      step.draw.set({
        glyph: pair[at].color,
        soft_glyph: step.mask_draws ? masks[0].color : pair[at].color,
      });

      if (awake === 1 && step === last) {
        final = step.draw;
      } else {
        step.draw.set({ frame: inner, rect: full, clip: full });
        pass(pair[1 - at], step.draw);
        at = 1 - at;
      }
    }

    // A chain of partial effects is not a fade of the finished image.
    // Reuse the pair for the final step until it can draw directly again.
    if (awake < 1) {
      mix.set({ image: pair[at].color, letters, amount: [awake, 0, 0, 0] });
      final = mix;
    }

    stats.passes = passes + 1;
    stats.bytes = images.bytes;

    return final;
  }

  return { stats, encode, rest };
}
