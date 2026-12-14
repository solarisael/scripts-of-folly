import { graphics_enabled } from "./graphics.js";
import { mount_reader } from "../../src/book/reader.js";
import { NATIVE_TEXT_EFFECTS } from "../../src/gpu/registry.js";
import { text_fx_text_class_for } from "../../src/js/contract.js";
import { TEXT_STACK_EFFECTS } from "../../src/js/text/stack.js";

const by_id = (id) => document.getElementById(id);
const stage = by_id("reader");
const panel = document.querySelector(".panel");
const loads = panel.querySelector("fieldset");
const burst = by_id("burst");
const stop = by_id("stop");
const params = new URLSearchParams(location.search);
const gpu = graphics_enabled();
const effect = by_id("effect");
const motion = matchMedia("(prefers-reduced-motion: reduce)");
const buttons = [...loads.querySelectorAll("button")];
const native_selector = NATIVE_TEXT_EFFECTS.map((name) => "." + text_fx_text_class_for(name)).join(",");

effect.add(new Option(`Mixed · ${TEXT_STACK_EFFECTS.length} effects`, "mixed"));
for (const { name, label } of TEXT_STACK_EFFECTS) {
  if (name === "drown") {
    effect.add(new Option(`${label} · general`, "drown:general"));
    effect.add(new Option(`${label} · procedural`, name));
    effect.add(new Option(`${label} · baked`, "drown:baked"));
    effect.add(new Option(`${label} · reactive`, "drown:reactive"));
  } else {
    effect.add(new Option(label, name));
  }
}

effect.value = params.get("effect") ?? "whisper";

if (!effect.value) effect.value = "whisper";

const verses = [
  "Stay, said the shell. The tide knows nothing.",
  "It only knows the shape of your leaving.",
  "Listen. Under the stairs, someone else is breathing.",
  "Each little room has borrowed your old name.",
  "Down through the blue, the windows open inward.",
  "A hundred letters stir beneath a sleeping door.",
  "Each carries one small grain of summer sand.",
  "All bear the stamp of an inland sea.",
  "Come, said the sea. The shell knows nothing.",
  "It only knows the weight of your listening.",
  "Here in the dark the boats grow roots.",
  "Each little anchor opens like a white flower.",
  "The floor gives way to fields of stars.",
  "The moon comes down to borrow your shoes.",
  "Somewhere above us a child lifts a shell.",
  "Every voice falls quiet except for your own.",
];

// A voice is one word, not a stack. Spaces keep neighbouring runs separate.
function passage(id, title, offset, count, selection) {
  const paragraphs = [];
  let voice = 0;

  for (let row = 0; voice < count; row++) {
    const runs = [];

    for (const text of verses[(row + offset) % verses.length].split(" ")) {
      const material = selection === "mixed"
        ? TEXT_STACK_EFFECTS[voice % TEXT_STACK_EFFECTS.length].name
        : selection;

      if (runs.length) runs.push({ text: " ", material: "plain" });

      runs.push({ text, material });
      voice++;

      if (voice === count) break;
    }

    paragraphs.push(runs);
  }

  return { id, title, paragraphs };
}

let reader, view, frame, timer;
let previous, start, frames, peak, eligible;

function display(id, value) {
  const field = by_id(id);

  if (field.textContent !== String(value)) field.textContent = value;
}

function measure() {
  const now = performance.now();
  peak = Math.max(peak, now - previous);
  previous = now;
  frames++;

  if (now - start >= 500) {
    const words = stage.querySelectorAll("article p > span");
    const top = Math.max(0, panel.getBoundingClientRect().bottom);
    let ready = 0, visible = 0, scaled = 0;

    for (const word of words) {
      if (word.dataset.follyGpuText === "ready") {
        ready++;

        if (Number(word.dataset.follyGpuLevel) > 0) scaled++;
      }

      const box = word.getBoundingClientRect();

      if (box.bottom > top && box.top < innerHeight && box.right > 0 && box.left < innerWidth) visible++;
    }

    const backend = eligible && document.querySelector(".folly-gpu-canvas")?.dataset.follyRenderer;

    display("backend", backend ? backend + (motion.matches ? " · still" : "") : "Native");
    display("ready", eligible ? ready + "/" + eligible : "—");
    display("native", words.length - ready);
    display("visible", visible);
    display("scaled", scaled);
    display("fps", Math.round(1000 * frames / (now - start)));
    display("gap", Math.round(peak) + " ms");

    frames = 0;
    start = now;
  }

  frame = requestAnimationFrame(measure);
}

function cancel_turns() {
  clearInterval(timer);
  burst.textContent = "Turn 8 times";
  burst.disabled = !view;
}

function release() {
  cancelAnimationFrame(frame);
  view?.dispose();
  reader?.free();
  view = reader = null;
  cancel_turns();
  stop.disabled = true;
  by_id("hint").hidden = true;
  for (const button of buttons) button.setAttribute("aria-pressed", "false");
}

function failed(error) {
  release();
  display("backend", "Failed");
  stage.textContent = "The stress test could not start.";
  throw error;
}

async function load_reader() {
  const { default: init, Reader } = await import(new URL("./folly.js", import.meta.url).href);
  await init();

  return Reader;
}

const Reader = await load_reader().catch(failed);

function play(button) {
  release();
  start = previous = performance.now();
  frames = peak = 0;

  const count = Number(button.textContent);
  const general_drown = effect.value === "drown:general";
  const selection = general_drown ? "drown" : effect.value;
  const passages = [
    passage("ebb", "The undertow", 0, count, selection),
    passage("flood", "The returning tide", 8, count, selection),
  ];

  stage.replaceChildren();
  stage.dataset.effect = effect.value;
  stage.style.setProperty("--voice-size", "clamp(1rem, " + (14 / Math.sqrt(count)) + "vw, 4rem)");

  try {
    reader = new Reader(JSON.stringify({ version: 1, passages }));
    view = mount_reader(stage, reader, { gpu, general_drown });
  } catch (error) {
    failed(error);
  }

  // Both passages use the same sequence of materials, even in Mixed.
  eligible = gpu ? count - stage.querySelectorAll(native_selector).length : 0;
  stage.querySelector("nav").id = "turns";
  by_id("hint").hidden = !gpu || selection !== "drown:reactive";
  button.setAttribute("aria-pressed", "true");
  burst.disabled = stop.disabled = false;
  display("backend", "Opening");
  for (const field of panel.querySelectorAll("dd")) field.textContent = "—";

  if (!document.hidden) frame = requestAnimationFrame(measure);
}

burst.onclick = () => {
  let left = 8;

  if (document.activeElement === burst) stop.focus();

  burst.disabled = true;
  timer = setInterval(() => {
    // Manual turns focus the new heading. Keep the controls usable during a burst.
    const focused = document.activeElement;
    stage.querySelector("nav button:enabled").click();

    if (panel.contains(focused)) focused.focus({ preventScroll: true });

    left--;
    burst.textContent = left + " left";

    if (!left) cancel_turns();
  }, 450);
};

const active_load = () => loads.querySelector('[aria-pressed="true"]');

stop.onclick = () => {
  if (document.activeElement === stop) active_load().focus();

  release();
  display("backend", "Stopped");
  stage.textContent = "Last sample above. Select a load to start again.";
};

document.addEventListener("visibilitychange", () => {
  if (!view) return;

  if (document.hidden) {
    cancelAnimationFrame(frame);
    cancel_turns();
  } else {
    start = previous = performance.now();
    frames = 0;
    frame = requestAnimationFrame(measure);
  }
});

window.addEventListener("pagehide", (event) => {
  if (!event.persisted) release();
});

loads.disabled = effect.disabled = false;
for (const button of buttons) button.onclick = () => play(button);

effect.onchange = () => {
  const active = active_load();

  if (active) play(active);
};

play(buttons.find((button) => button.textContent === params.get("voices")) ?? buttons[2]);
