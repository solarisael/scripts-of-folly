// Ordered text effects: `glow|float>blur>glitch`. A `>` starts a new group.
// Each group draws the finished image of the group before it. This module
// reads and writes that notation and never touches a GPU, so a server, an
// editor and the renderer share one grammar.
//
// Unlike the stack parser (../../markdown/text_markers/descriptor.js), this
// one never repairs. A dropped step would publish a different sequence.
import {
  TEXT_FX_COLOR_CAPABLE_EFFECT_NAMES,
  TEXT_FX_INTENSITY_MAX,
  TEXT_FX_INTENSITY_MIN,
  TEXT_FX_TEXT_EFFECT_NAMES,
  normalize_text_fx_name,
  text_fx_is_text_effect,
} from "../contract.js";
import { text_fx_conflicts } from "./normalization.js";
import { classify_marker_value_segments } from "../../markdown/text_markers/values.js";

export { sequence_report } from "./sequence_report.js";

// Raise this when a reader must tell an older sequence grammar from a newer one.
export const SEQUENCE_VERSION = 1;
export const SEQUENCE_ATTRIBUTE = "data-text-fx-sequence";
export const SEQUENCE_CLASS = "sol__text_fx_sequence";
// Preview controls. A host sets them on preview markup; Markdown never does.
export const SEQUENCE_TIME_ATTRIBUTE = "data-folly-time";
export const SEQUENCE_ORDER_ATTRIBUTE = "data-folly-sequence-order";

// Each group after the first costs at least one more image pass per frame.
export const SEQUENCE_MAX_GROUPS = 4;

// The effects with an image rule: they can draw from the picture of an
// earlier group. Every other effect needs letters and stays in the first group.
export const SEQUENCE_IMAGE_EFFECTS = Object.freeze([
  "blur",
  "glow",
  "glitch",
  "chroma",
  "flicker",
  "wiggle",
  "float",
  "shake",
]);

// These set type in CSS. Type exists only before the capture.
const NATIVE_EFFECTS = TEXT_FX_TEXT_EFFECT_NAMES.filter((name) =>
  ["cadence", "cadence_soft", "cadence_childlike"].includes(name),
);

const GROUP_SEPARATORS = Object.freeze({ web: "|", book: "+" });
const WATER_FORMS = ["baked", "reactive"];
const CHANNELS = ["intensity", "motion", "speed"];
const FIELDS = ["visual_intensity", "motion_intensity", "speed_intensity"];

export const is_sequence = (descriptor) =>
  typeof descriptor === "string" && descriptor.includes(">");

// Offsets stay those of the author's text; only the edges lose their spaces.
function part_of(source, start, end) {
  while (start < end && /\s/u.test(source[start])) start += 1;
  while (end > start && /\s/u.test(source[end - 1])) end -= 1;

  return { start, end, text: source.slice(start, end) };
}

function split_parts(source, start, end, separator) {
  const parts = [];
  let from = start;

  for (let at = start; at <= end; at += 1) {
    if (at !== end && source[at] !== separator) continue;

    parts.push(part_of(source, from, at));
    from = at + 1;
  }

  return parts;
}

// An empty part has no characters to mark. Point at the separator before it.
function marked(source, { start, end }) {
  if (end > start) return { start, end };
  if (start > 0) return { start: start - 1, end: start };

  return { start: 0, end: Math.min(1, source.length) };
}

// The value grammar is the stack grammar. One more segment at a time shows
// which segment it refuses.
function read_values(segments, refuse) {
  let values = { visual_intensity: null, motion_intensity: null, speed_intensity: null, color: null };

  for (let count = 1; count <= segments.length; count += 1) {
    const last = segments[count - 1];

    if (!last.text) return refuse(last, "holds no value");

    const reasons = [];
    const next = classify_marker_value_segments(
      segments.slice(0, count).map(({ text }) => text.toLowerCase()),
      reasons,
      "",
    );

    if (next.invalid) return refuse(last, `is refused: ${reasons.at(-1)}`);

    values = next;
  }

  return values;
}

function controls_of(values) {
  const controls = { color: values.color?.token ?? null };

  CHANNELS.forEach((channel, index) => {
    const value = values[FIELDS[index]] ?? null;
    controls[channel] = value === null ? null : Number(value);
  });

  return controls;
}

function read_effect(source, token, group, dialect, taken, report) {
  const equals = token.text.indexOf("=");
  const name_part = equals < 0
    ? token
    : part_of(source, token.start, token.start + equals);
  const raw_name = name_part.text;
  const name = dialect === "book"
    ? (TEXT_FX_TEXT_EFFECT_NAMES.includes(raw_name) ? raw_name : null)
    : normalize_text_fx_name(raw_name);

  if (!raw_name) return report("invalid_token", "names no effect", token);
  if (!name) return report("unknown_effect", `has no effect named '${raw_name}'`, name_part);
  if (!text_fx_is_text_effect(name))
    return report("block_effect", `cannot hold the block effect '${name}'`, name_part);
  if (group > 0 && NATIVE_EFFECTS.includes(name))
    return report("native_effect", `cannot set type with '${name}': type exists only before the first image`, name_part);
  if (group > 0 && !SEQUENCE_IMAGE_EFFECTS.includes(name))
    return report("no_image_rule", `cannot use '${name}': it needs letters, so it belongs in the first group`, name_part);

  const blocker = taken.find((other) => text_fx_conflicts(name, other));

  if (blocker === name) return report("duplicate_effect", `names '${name}' twice`, name_part);
  if (blocker)
    return report("conflicting_effects", `cannot combine '${name}' with '${blocker}'`, name_part);

  taken.push(name);

  if (equals < 0)
    return { name, start: token.start, end: token.end, ...controls_of({}) };

  const refuse = (part, why) => report("invalid_value", `has a value that ${why}`, part);

  if (dialect === "book")
    return refuse(part_of(source, token.start + equals, token.end), "is a website control; a book marker takes none");

  const values = read_values(
    split_parts(source, token.start + equals + 1, token.end, "/"),
    refuse,
  );

  if (!values) return null;
  if (values.color && !TEXT_FX_COLOR_CAPABLE_EFFECT_NAMES.includes(name))
    return refuse(part_of(source, token.start + equals + 1, token.end), `is a color; '${name}' has no color`);

  return { name, start: token.start, end: token.end, ...controls_of(values) };
}

function read_group(source, part, index, dialect, diagnostics) {
  const report = (code, problem, at) => {
    diagnostics.push({
      code,
      message: `Group ${index + 1} ${problem}.`,
      group: index,
      ...marked(source, at),
    });

    return null;
  };

  if (!part.text) return report("empty_group", "is empty", part);

  const colon = part.text.indexOf(":");
  const head = colon < 0 ? part : part_of(source, part.start, part.start + colon);
  const tail = colon < 0 ? [] : split_parts(source, part.start + colon + 1, part.end, ":");
  const separator = GROUP_SEPARATORS[dialect];
  const foreign = dialect === "web" ? "+" : "|";
  const mixed = head.text.indexOf(foreign);

  if (mixed >= 0) {
    return report(
      "mixed_separators",
      `uses '${foreign}'; join the effects of a ${dialect} group with '${separator}'`,
      { start: head.start + mixed, end: head.start + mixed + 1 },
    );
  }
  if (head.text.toLowerCase() === "drown" && tail.length === 1 &&
      WATER_FORMS.includes(tail[0].text.toLowerCase())) {
    return report(
      "special_input",
      `is banked water; '${part.text}' stands alone and joins no stack or sequence`,
      part,
    );
  }

  const taken = [];
  const effects = [];
  let complete = true;

  for (const token of split_parts(source, head.start, head.end, separator)) {
    const effect = read_effect(source, token, index, dialect, taken, report);

    if (effect) effects.push(effect);
    else complete = false;
  }

  const refuse = (at, why) => report("invalid_value", `has a value that ${why}`, at);
  let values = {};

  if (tail.length && dialect === "book") {
    refuse(part_of(source, part.start + colon, part.end), "is a website control; a book marker takes none");
    complete = false;
  } else if (tail.length) {
    values = read_values(tail, refuse);

    if (!values) complete = false;
    else if (values.color && complete &&
        !taken.some((name) => TEXT_FX_COLOR_CAPABLE_EFFECT_NAMES.includes(name))) {
      refuse(part_of(source, part.start + colon + 1, part.end), "is a color; no effect in this group has one");
      complete = false;
    }
  }

  if (!complete) return null;

  return { index, start: part.start, end: part.end, effects, ...controls_of(values) };
}

/**
 * Reads `descriptor` (the text between `{{fx:` and `}}`) as one stack or as a
 * sequence of groups. Never repairs: any fault gives `ok: false` and one
 * diagnostic per fault, each with the zero-based `group` and the `start` and
 * `end` offsets into `descriptor`. `groups` then holds only the sound groups.
 *
 * `dialect` selects the separator inside a group: `|` for "web", `+` for
 * "book". The book dialect checks names and separators of the expression
 * alone; a condition or discovery belongs to the book compiler.
 */
export function parse_sequence(descriptor, { dialect = "web" } = {}) {
  if (typeof descriptor !== "string") throw new TypeError("A sequence descriptor is a string.");
  if (!Object.hasOwn(GROUP_SEPARATORS, dialect)) throw new RangeError(`Unknown dialect: ${dialect}`);

  const diagnostics = [];
  const groups = [];
  const parts = split_parts(descriptor, 0, descriptor.length, ">");

  for (const [index, part] of parts.slice(0, SEQUENCE_MAX_GROUPS).entries()) {
    const group = read_group(descriptor, part, index, dialect, diagnostics);

    if (group) groups.push(group);
  }

  if (parts.length > SEQUENCE_MAX_GROUPS) {
    diagnostics.push({
      code: "too_many_groups",
      message: `A sequence holds at most ${SEQUENCE_MAX_GROUPS} groups; this one has ${parts.length}.`,
      group: SEQUENCE_MAX_GROUPS,
      start: parts[SEQUENCE_MAX_GROUPS].start,
      end: descriptor.length,
    });
  }

  return { ok: !diagnostics.length, source: descriptor, dialect, groups, diagnostics };
}

/**
 * `parse_sequence` for a caller that cannot go on with a fault: returns the
 * sound result or throws. The error names the first fault and its place, and
 * carries `code`, `group`, `start`, `end` and every fault in `diagnostics`.
 */
export function validate_sequence(descriptor, options) {
  const result = parse_sequence(descriptor, options);

  if (result.ok) return result;

  const [first] = result.diagnostics;
  const error = new Error(
    `${first.message} (characters ${first.start} to ${first.end} of '${descriptor}')`,
  );

  throw Object.assign(error, {
    code: first.code,
    group: first.group,
    start: first.start,
    end: first.end,
    diagnostics: result.diagnostics,
  });
}

const clamp_channel = (value) =>
  Math.min(TEXT_FX_INTENSITY_MAX, Math.max(TEXT_FX_INTENSITY_MIN, value));

// Numbers are read by position. A later one needs the earlier ones written.
function value_segments(scope, dialect) {
  const numbers = CHANNELS.map((channel) => scope[channel] ?? null);
  const last = numbers.findLastIndex((value) => value !== null);
  const color = scope.color ?? null;

  if ((last >= 0 || color !== null) && dialect === "book")
    throw new TypeError("A book marker takes no website controls.");

  const segments = numbers
    .slice(0, last + 1)
    .map((value) => String(clamp_channel(value ?? 1)));

  return color === null ? segments : [...segments, color];
}

/**
 * Writes groups back as one descriptor. It reads only `effects`, the names
 * and the controls, so a slice or a reversal of parsed groups is valid input.
 * One group gives a plain stack descriptor. The result is not checked: pass
 * it to `parse_sequence` before use, since a reversal can break the rules.
 */
export function format_sequence(groups, { dialect = "web" } = {}) {
  if (!Object.hasOwn(GROUP_SEPARATORS, dialect)) throw new RangeError(`Unknown dialect: ${dialect}`);

  return groups.map((group) => {
    const tokens = group.effects.map((effect) => {
      const values = value_segments(effect, dialect);

      return values.length ? `${effect.name}=${values.join("/")}` : effect.name;
    });

    return [tokens.join(GROUP_SEPARATORS[dialect]), ...value_segments(group, dialect)].join(":");
  }).join(">");
}

function mark(element, name, value) {
  if (value === null) element.removeAttribute(name);
  else element.setAttribute(name, value);
}

/**
 * Preview controls for the sequences at or under `root`. They change what
 * the page renderer draws, never the manuscript markup.
 *
 * `paused: true` holds the frame that shows now; a number freezes the clock
 * at that many seconds, so calling again steps through time. Plain stacks
 * under `root` pause too. `reverse: true` draws each sequence with its groups
 * in reverse order. Returns a function that restores `root`.
 *
 * Drawing itself belongs to `install_gpu_effects`: this only marks `root`.
 */
export function hydrate_sequences(root, { paused = false, reverse = false } = {}) {
  const element = root?.nodeType === 9 ? root.documentElement : root;

  if (element?.nodeType !== 1) throw new TypeError("hydrate_sequences needs an element or a document.");

  const names = [SEQUENCE_TIME_ATTRIBUTE, SEQUENCE_ORDER_ATTRIBUTE];
  const before = names.map((name) => element.getAttribute(name));
  const seconds = Number.isFinite(paused) && paused >= 0 ? String(paused) : null;

  mark(element, SEQUENCE_TIME_ATTRIBUTE, paused === true ? "" : seconds);
  mark(element, SEQUENCE_ORDER_ATTRIBUTE, reverse ? "reverse" : null);

  let restored = false;

  return () => {
    if (restored) return;

    restored = true;
    names.forEach((name, index) => mark(element, name, before[index]));
  };
}
