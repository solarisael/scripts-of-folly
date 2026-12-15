// Which elements are GPU effect targets. These functions read the DOM and
// keep no state.
import { collect_effect_names, PANEL_EFFECTS } from "./registry.js";
import { CAPTURE_ATTRIBUTE } from "./markers.js";
import { SEQUENCE_ATTRIBUTE } from "../js/text/sequence.js";

export function is_element(value) {
  return value?.nodeType === 1;
}

// A node that the runtime made: a canvas, a capture in progress, or a probe.
export function is_internal_node(value) {
  return (
    is_element(value) &&
    (value.matches?.(
      ".folly-gpu-canvas, .folly-gpu-presenter, [data-folly-transition]",
    ) ||
      value.hasAttribute(CAPTURE_ATTRIBUTE) ||
      value.hasAttribute("data-folly-probe"))
  );
}

export function element_is_in_root(element, root) {
  return root.nodeType === 9
    ? root.documentElement.contains(element)
    : root.contains(element);
}

// An ordered sequence (docs/ordered-effects.md) keeps its groups in one
// attribute. ./sequence_target.js reads them.
export function is_sequence_target(element) {
  return is_element(element) && element.hasAttribute(SEQUENCE_ATTRIBUTE);
}

// The effects that `element` names itself. A sequence names none here: its
// classes only set the type of its first group, and no descendant inherits
// a part of it.
export function element_names(element) {
  return is_sequence_target(element) ? [] : collect_effect_names(element);
}

export function is_panel_target(names) {
  return names.some((name) => PANEL_EFFECTS.includes(name));
}

function target_is_transitioning(element) {
  return element.closest?.(".sol__pretext_transitioning") != null;
}

// The effects of `element`: its own, and the text effects of its ancestors.
// A panel effect decorates its own box, so descendants do not inherit it.
export function effective_effect_names(element) {
  const lineage = [];
  let current = element;
  while (current && current.nodeType === 1) {
    lineage.push(current);
    current = current.parentElement;
  }
  const names = [];
  for (let i = lineage.length - 1; i >= 0; i -= 1) {
    const owner = lineage[i];
    for (const name of element_names(owner)) {
      if (owner !== element && PANEL_EFFECTS.includes(name)) continue;
      if (!names.includes(name)) names.push(name);
    }
  }
  return names;
}

// Inherited effects keep the parameters and colour of their naming element.
export function effect_owner(element, name) {
  for (
    let current = element;
    is_element(current);
    current = current.parentElement
  ) {
    if (element_names(current).includes(name)) return current;
  }
  return element;
}

function capture_representable(element) {
  const unsupported =
    "button,input,select,textarea,audio,video,canvas:not(.folly-gpu-presenter),svg,iframe,object,embed";
  return (
    !element.matches?.(unsupported) && !element.querySelector?.(unsupported)
  );
}

// A closed disclosure can report a layout box for content that cannot
// paint. Only the first summary remains visible through each closed level.
function folded(element) {
  for (let child = element; child.parentElement; child = child.parentElement) {
    const parent = child.parentElement;

    if (parent.localName !== "details" || parent.hasAttribute("open")) continue;
    if (child.localName !== "summary") return true;

    for (const sibling of parent.children) {
      if (sibling === child) break;
      if (sibling.localName === "summary") return true;
    }
  }
  return false;
}

function is_target(element, names) {
  return (
    (names.length > 0 || is_sequence_target(element)) &&
    !target_is_transitioning(element) &&
    !folded(element) &&
    (is_panel_target(names) || capture_representable(element))
  );
}

// All targets in `query_root`, in document order.
export function find_targets(query_root) {
  const targets = [];

  if (
    is_element(query_root) &&
    is_target(query_root, effective_effect_names(query_root))
  )
    targets.push(query_root);

  // Only classes, data-text-fx and a sequence name effects. A panel never
  // inherits, so deciding whether a descendant is representable needs no
  // ancestor walk.
  const candidates = query_root.querySelectorAll?.(
    `[class], [data-text-fx], [${SEQUENCE_ATTRIBUTE}]`,
  );

  for (const element of candidates || []) {
    if (!is_internal_node(element) && is_target(element, element_names(element)))
      targets.push(element);
  }

  return targets;
}

// The nearest element at or above `node` that names an effect.
export function find_effect_target(node, query_root) {
  const names_effect = (element) =>
    element_names(element).length > 0 || is_sequence_target(element);
  let current = is_element(node) ? node : node?.parentElement;
  while (current && current !== query_root) {
    if (names_effect(current)) return current;
    current = current.parentElement;
  }
  return is_element(query_root) && names_effect(query_root) ? query_root : null;
}
