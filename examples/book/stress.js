import { mount_reader } from "../../src/book/reader.js";

const by_id = (id) => document.getElementById(id);
const stage = by_id("reader");
const panel = document.querySelector(".panel");
const loads = panel.querySelector("fieldset");
const burst = by_id("burst");
const stop = by_id("stop");
const params = new URLSearchParams(location.search);
const gpu = params.get("gpu") !== "off";
const effect = by_id("effect");
const motion = matchMedia("(prefers-reduced-motion: reduce)");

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

// Keep each word a separate capture, even when adjacent words share a material.
function passage(id, title, offset, count) {
  const paragraphs = [];
  for (let row = 0; row * 8 < count; row++) {
    const line = verses[(row + offset) % verses.length].split(" ");
    const runs = [];
    for (const text of line.slice(0, Math.min(8, count - row * 8))) {
      if (runs.length) runs.push({ text: " ", material: "plain" });
      runs.push({ text, material: effect.value === "drown:general" ? "drown" : effect.value });
    }
    paragraphs.push(runs);
  }

  return { id, title, paragraphs };
}

let reader, view, frame, timer;
let previous, start, frames, peak;

function measure() {
  const now = performance.now();
  peak = Math.max(peak, now - previous);
  previous = now;
  frames++;

  if (now - start >= 500) {
    const words = stage.querySelectorAll("article span");
    const top = panel.getBoundingClientRect().bottom;
    let ready = 0, visible = 0, scaled = 0;
    for (const word of words) {
      if (word.dataset.follyGpuText !== "ready") continue;
      ready++;
      if (Number(word.dataset.follyGpuLevel) > 0) scaled++;
      const box = word.getBoundingClientRect();
      if (box.bottom > top && box.top < innerHeight) visible++;
    }

    const backend = document.querySelector(".folly-gpu-canvas")?.dataset.follyRenderer;
    by_id("backend").textContent = backend ? backend + (motion.matches ? " · still" : "") : "Native";
    by_id("ready").textContent = ready + "/" + words.length;
    by_id("visible").textContent = visible;
    by_id("scaled").textContent = scaled;
    by_id("fps").textContent = Math.round(1000 * frames / (now - start));
    by_id("gap").textContent = Math.round(peak) + " ms";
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
  for (const button of loads.querySelectorAll("button")) button.setAttribute("aria-pressed", "false");
}

function play(Reader, button) {
  release();
  start = previous = performance.now();
  frames = peak = 0;
  const count = Number(button.textContent);
  const passages = [
    passage("ebb", "The undertow", 0, count),
    passage("flood", "The returning tide", 8, count),
  ];
  reader = new Reader(JSON.stringify({ version: 1, passages }));
  stage.replaceChildren();
  stage.style.setProperty("--voice-size", "clamp(1rem, " + (14 / Math.sqrt(count)) + "vw, 4rem)");
  view = mount_reader(stage, reader, { gpu, general_drown: effect.value === "drown:general" });
  by_id("hint").hidden = !gpu || motion.matches || effect.value !== "drown:reactive";
  button.setAttribute("aria-pressed", "true");
  burst.disabled = stop.disabled = false;
  by_id("backend").textContent = "Opening";
  for (const field of panel.querySelectorAll("dd")) field.textContent = "—";
  frame = requestAnimationFrame(measure);
}

burst.onclick = () => {
  let left = 8;
  burst.disabled = true;
  timer = setInterval(() => {
    stage.querySelector("nav button:enabled").click();
    left--;
    burst.textContent = left + " left";
    if (!left) cancel_turns();
  }, 450);
};
stop.onclick = () => {
  release();
  by_id("backend").textContent = "Stopped";
  stage.textContent = "Last sample above. Select a load to start again.";
};
document.addEventListener("visibilitychange", () => {
  if (document.hidden) cancel_turns();
  start = previous = performance.now();
  frames = 0;
});
window.addEventListener("pagehide", (event) => {
  if (!event.persisted) release();
});

try {
  const { default: init, Reader } = await import(new URL("./folly.js", import.meta.url).href);
  await init();
  const buttons = [...loads.querySelectorAll("button")];
  const selected = buttons.find((button) => button.textContent === params.get("voices"));
  const material = [...effect.options].find((option) => option.value === params.get("effect"));

  if (material) effect.value = material.value;
  loads.disabled = effect.disabled = false;
  for (const button of buttons) button.onclick = () => play(Reader, button);
  effect.onchange = () => {
    const active = loads.querySelector('[aria-pressed="true"]');

    if (active) play(Reader, active);
  };
  play(Reader, selected ?? buttons[2]);
} catch (error) {
  by_id("backend").textContent = "Failed";
  stage.textContent = "The stress test could not start.";
  throw error;
}
