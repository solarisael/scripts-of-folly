// The caller owns the WASM Reader and frees it after dispose().
import {
  TEXT_FX_TEXT_BASE_CLASS,
  text_fx_text_class_for,
} from "../js/contract.js";
import { apply_text_fx_classes } from "../js/text_effects.js";
import { install_gpu_effects } from "../gpu/runtime.js";
import { bind_water_input, water_variants } from "./water.js";

function opening_json(reader, bookmark, on_restore_error) {
  if (bookmark == null) return reader.current();

  try {
    return reader.restore(bookmark);
  } catch (error) {
    if (!on_restore_error) throw error;

    on_restore_error(error);

    return reader.current();
  }
}

export function mount_reader(root, reader, {
  gpu = true, water_url = "water.bin", general_drown = false,
  bookmark, on_restore_error, on_change,
} = {}) {
  const initial = JSON.parse(opening_json(reader, bookmark, on_restore_error));
  const document_value = root.ownerDocument;
  const passage = document_value.createElement("article");
  passage.className = "folly-reader-passage";

  const controls = document_value.createElement("nav");
  controls.className = "folly-reader-controls";
  controls.setAttribute("aria-label", "Passages");

  const water = new Map();
  let disposed = false;

  function advance(json) {
    const view = JSON.parse(json);
    const title = show(view);

    // Focus handlers can turn again, discover on this same passage, or dispose.
    title.focus();

    if (disposed || title.parentElement !== passage) return;

    on_change?.(view);
  }

  function make_button(label, turn) {
    const button = document_value.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", () => {
      if (!disposed) advance(turn());
    });
    controls.append(button);

    return button;
  }

  const previous = make_button("Previous", () => reader.previous());
  const next = make_button("Next", () => reader.next());

  // The passage text only ever enters the page as text nodes. Each turn makes
  // new elements, so a late GPU capture of an earlier passage has no target.
  function show(view) {
    const title = document_value.createElement("h2");
    title.tabIndex = -1;
    title.textContent = view.passage.title;

    const fields = new Map();
    let variant;
    const paragraphs = view.passage.paragraphs.map((runs) => {
      const paragraph = document_value.createElement("p");

      for (const run of runs) {
        let parent = paragraph;

        if (run.discover) {
          const button = document_value.createElement("button");
          button.className = "folly-reader-discover";
          button.type = "button";
          button.addEventListener("click", () => {
            if (disposed || paragraph.parentElement !== passage) return;
            if (button.parentElement !== paragraph) return;

            advance(reader.discover(run.discover));
          });
          paragraph.append(button);
          parent = button;
        }

        if (run.material === "plain") {
          parent.append(document_value.createTextNode(run.text));
          continue;
        }

        const span = document_value.createElement("span");
        const baked = run.material === "drown:baked" || run.material === "drown:reactive";
        const names = baked ? ["drown"] : run.material.split("+");
        span.className = [TEXT_FX_TEXT_BASE_CLASS, ...names.map(text_fx_text_class_for)].join(" ");

        if (gpu && baked) {
          const reactive = run.material === "drown:reactive" && !run.discover;
          variant ??= water_variants(view.passage.id);
          fields.set(span, { url: water_url, variation: variant(), reactive });

          if (reactive) {
            span.tabIndex = 0;
            span.setAttribute("role", "button");
          }
        } else if (gpu && general_drown && run.material === "drown") {
          fields.set(span, { general: true });
        }

        span.textContent = run.text;
        apply_text_fx_classes(span);
        parent.append(span);
      }

      return paragraph;
    });

    water.clear();
    for (const [word, field] of fields) water.set(word, field);

    passage.replaceChildren(title, ...paragraphs);
    root.dataset.passageId = view.passage.id;
    previous.disabled = !view.has_previous;
    next.disabled = !view.has_next;

    return title;
  }

  let effects;
  const unbind = gpu ? bind_water_input(passage, water) : null;

  function dispose() {
    if (disposed) return;

    disposed = true;
    unbind?.();
    water.clear();
    effects?.dispose();
    passage.remove();
    controls.remove();
    delete root.dataset.passageId;
  }

  try {
    show(initial);
    root.append(passage, controls);

    if (gpu) effects = install_gpu_effects({ root, water });
  } catch (error) {
    dispose();
    throw error;
  }

  return { initial_index: initial.index, dispose };
}
