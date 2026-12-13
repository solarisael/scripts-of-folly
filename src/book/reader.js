// The reader of one chapter. It shows the current passage of a ready WASM
// Reader as native HTML with Previous and Next controls. A Whisper run takes
// the existing text effect classes, so the GPU text runtime draws it and the
// text stays native until then. The caller frees the Reader after dispose().
import {
  TEXT_FX_TEXT_BASE_CLASS,
  text_fx_text_class_for,
} from "../js/contract.js";
import { apply_text_fx_classes } from "../js/text_effects.js";
import { install_gpu_effects } from "../gpu/runtime.js";

const WHISPER_CLASS = `${TEXT_FX_TEXT_BASE_CLASS} ${text_fx_text_class_for("whisper")}`;

export function mount_reader(root, reader, { gpu = true } = {}) {
  const document_value = root.ownerDocument;
  const passage = document_value.createElement("article");
  passage.className = "folly-reader-passage";
  const controls = document_value.createElement("nav");
  controls.className = "folly-reader-controls";
  controls.setAttribute("aria-label", "Passages");
  let disposed = false;

  // A turn that throws leaves the passage on the page as it was.
  function make_button(label, turn) {
    const button = document_value.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", () => {
      if (!disposed) show(JSON.parse(turn()), true);
    });
    controls.append(button);
    return button;
  }

  const previous = make_button("Previous", () => reader.previous());
  const next = make_button("Next", () => reader.next());

  // The passage text only ever enters the page as text nodes. Each turn makes
  // new elements, so a late GPU capture of an earlier passage has no target.
  function show(view, focus) {
    const title = document_value.createElement("h2");
    title.tabIndex = -1;
    title.textContent = view.passage.title;

    const paragraphs = view.passage.paragraphs.map((runs) => {
      const paragraph = document_value.createElement("p");

      for (const run of runs) {
        if (run.material !== "whisper") {
          paragraph.append(document_value.createTextNode(run.text));
          continue;
        }

        const whisper = document_value.createElement("span");
        whisper.className = WHISPER_CLASS;
        whisper.textContent = run.text;
        apply_text_fx_classes(whisper);
        paragraph.append(whisper);
      }

      return paragraph;
    });

    passage.replaceChildren(title, ...paragraphs);
    root.dataset.passageId = view.passage.id;
    previous.disabled = !view.has_previous;
    next.disabled = !view.has_next;

    // A turn can disable the button that had focus. The new title takes it.
    if (focus) title.focus();
  }

  show(JSON.parse(reader.current()), false);
  root.append(passage, controls);

  const effects = gpu ? install_gpu_effects({ root }) : null;

  return {
    dispose() {
      if (disposed) return;
      disposed = true;

      effects?.dispose();
      passage.remove();
      controls.remove();
      delete root.dataset.passageId;
    },
  };
}
