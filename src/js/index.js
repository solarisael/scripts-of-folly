// Auto entry: hydrate text and interaction effects, then install the optional
// GPU controller once for this page.

import { TEXT_FX_EFFECT_CLASS_MAP } from "./contract.js";
import { hydrate_text_effects } from "./text_effects.js";
import { hydrate_interactions } from "./interactions.js";
import { install_pretext } from "../pretext/index.js";
import { install_gpu_effects } from "../gpu/runtime.js";
import { hydrate_terminal_effects } from "../terminal/runtime.js";

const hydrate_all = (root_node) => {
  hydrate_text_effects(root_node);

  hydrate_interactions(root_node);
  hydrate_terminal_effects(root_node);
};

const window_any = /** @type {any} */ (globalThis);

const fx_hydration_selector =
  "[data-text-fx], [class*='fx-'], [class*='sol__text_fx'], [class*='sol__block_fx'], [data-ix]";

const marker_attributes = ["class", "data-ix", "data-text-fx"];
const marker_effects = Object.keys(TEXT_FX_EFFECT_CLASS_MAP);

for (const channel of ["intensity", "motion", "speed"]) {
  marker_attributes.push(`data-text-fx-${channel}`);

  for (const effect of marker_effects) {
    marker_attributes.push(
      `data-text-fx-${effect.replaceAll("_", "-")}-${channel}`,
    );
  }
}

const should_hydrate_attribute_mutation = (mutation_record) => {
  const target_node = mutation_record.target;

  return (
    target_node instanceof HTMLElement &&
    mutation_record.oldValue !==
      target_node.getAttribute(mutation_record.attributeName) &&
    target_node.matches(fx_hydration_selector)
  );
};

const node_contains_hydration_target = (node_value) => {
  if (!(node_value instanceof HTMLElement)) {
    return false;
  }

  return (
    node_value.matches(fx_hydration_selector) ||
    node_value.querySelector(fx_hydration_selector) !== null
  );
};

const queued_hydration_roots = new Set();
let queued_hydration_frame = 0;

const schedule_hydrate_all = (root_node) => {
  if (!(root_node instanceof HTMLElement)) {
    return;
  }

  queued_hydration_roots.add(root_node);

  if (queued_hydration_frame) {
    return;
  }

  queued_hydration_frame = window.requestAnimationFrame(() => {
    queued_hydration_frame = 0;

    for (const root of queued_hydration_roots) {
      if (!root.isConnected) continue;

      let ancestor = root.parentElement;
      while (ancestor && !queued_hydration_roots.has(ancestor)) {
        ancestor = ancestor.parentElement;
      }

      if (!ancestor) hydrate_all(root);
    }

    queued_hydration_roots.clear();
  });
};

if (
  typeof window !== "undefined" &&
  typeof document !== "undefined" &&
  !window_any.__text_fx_dom_ready_bound
) {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => hydrate_all(), {
      once: true,
    });
  } else {
    hydrate_all();
  }

  window_any.__text_fx_dom_ready_bound = true;
}

if (
  typeof window !== "undefined" &&
  typeof document !== "undefined" &&
  !window_any.__text_fx_after_swap_bound
) {
  document.addEventListener("htmx:afterSwap", (event) => {
    const swap_target = event?.detail?.target;

    if (swap_target instanceof HTMLElement && swap_target.isConnected) {
      hydrate_all(swap_target);
    } else if (event.target instanceof HTMLElement && event.target.isConnected) {
      hydrate_all(event.target);
    } else {
      hydrate_all();
    }
  });

  window_any.__text_fx_after_swap_bound = true;
}

if (
  typeof window !== "undefined" &&
  typeof document !== "undefined" &&
  typeof MutationObserver !== "undefined" &&
  !window_any.__text_fx_mutation_observer_bound
) {
  const text_fx_mutation_observer = new MutationObserver((mutation_records) => {
    for (const mutation_record of mutation_records) {
      if (
        mutation_record.type === "attributes" &&
        should_hydrate_attribute_mutation(mutation_record)
      ) {
        schedule_hydrate_all(mutation_record.target);
        continue;
      }

      if (mutation_record.type !== "childList") {
        continue;
      }

      for (const added_node of mutation_record.addedNodes) {
        if (node_contains_hydration_target(added_node)) {
          schedule_hydrate_all(added_node);
        }
      }
    }
  });

  text_fx_mutation_observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: marker_attributes,
    attributeOldValue: true,
    childList: true,
    subtree: true,
  });

  window_any.__text_fx_mutation_observer = text_fx_mutation_observer;
  window_any.__text_fx_mutation_observer_bound = true;
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  const pretext_key = Symbol.for("scripts-of-folly.pretext");
  globalThis[pretext_key] ??= install_pretext();
  const gpu_key = Symbol.for("scripts-of-folly.gpu");
  globalThis[gpu_key] ??= install_gpu_effects();
}

export * from "./contract.js";
export * from "./text_effects.js";
export * from "./interactions.js";
