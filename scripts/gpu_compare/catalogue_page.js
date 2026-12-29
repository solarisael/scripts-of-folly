// gpu_compare.js substitutes the tree under test. Exercise its own capture,
// atlas, presentation and Pretext playback, not a second copy of the shaders.
import "__REPO__/src/css/index.css";
import { TEXT_FX_TEXT_EFFECT_NAMES, text_fx_class_for } from "__REPO__/src/js/contract.js";
import { collect_effect_names, NATIVE_TEXT_EFFECTS, PANEL_EFFECTS } from "__REPO__/src/gpu/registry.js";
import { read_effect_parameters } from "__REPO__/src/gpu/parameters.js";
import { open_gpu } from "__REPO__/src/gpu/open_gpu.js";
import { gpu_lifecycle, install_gpu_effects } from "__REPO__/src/gpu/runtime.js";
import { create_shader_transition, warm_shader_transitions } from "__REPO__/src/pretext/shader_transition.js";

const params = new URLSearchParams(location.search);
const backend = params.get("backend");
const grid = document.querySelector("main");
const cases = [];
const leases = [];
const clock = gpu_lifecycle(document);
const request = clock.requestFrame;
let time = 0;
let text;
let transition;
let playing;

// At one FPS the page produces exactly one text frame per distinct tick.
// Leave the browser clock alone for compilation, presentation and timeouts.
clock.requestFrame = (callback) => request(() => callback(time));
document.body.className = params.get("theme");

function add(names, zero = false) {
  const cell = document.createElement("section");
  const target = document.createElement("span");
  const panel = PANEL_EFFECTS.includes(names[0]);
  const id = names.join("+") + (zero ? ":zero" : "");
  const effects = names.filter((name) => !NATIVE_TEXT_EFFECTS.includes(name));

  target.classList.add(panel ? "sol__block_fx" : "sol__text_fx", ...names.map(text_fx_class_for));
  target.textContent = "Folly 37g";

  if (zero) target.style.setProperty("--site_fx_max_intensity", "0");
  if (names.length > 1) {
    target.style.setProperty("--text_fx_drown_color", "#149cc4");
    target.style.setProperty("--text_fx_rift_color", "#df6846");
  }

  cell.append(target);
  grid.append(cell);

  if (collect_effect_names(target).join() !== effects.join()) throw Error(`Wrong stack: ${id}`);

  cases.push({ id, cell, target, effects, panel, zero });
}

for (const name of [...TEXT_FX_TEXT_EFFECT_NAMES, ...PANEL_EFFECTS]) {
  add([name]);

  if (!NATIVE_TEXT_EFFECTS.includes(name)) add([name], true);
}

add(["whisper", "glow", "wiggle"]);
add(["wiggle", "glow", "whisper"]);
add(["cadence_soft", "rift", "drown"]);

const stage = document.querySelector("footer");
const fragment = stage.firstElementChild;
const options = {
  backend,
  async open_gpu(_, request) {
    const opened = await open_gpu(backend, request);
    leases.push(opened.gpu);

    return opened;
  },
};

function clip(element) {
  const { x, y, width, height } = element.getBoundingClientRect();

  return { x, y, width, height };
}

window.catalogue = {
  async inputs() {
    await document.fonts.ready;

    return cases.map(({ id, cell, target, effects, zero }) => {
      const style = getComputedStyle(target);
      const values = effects.map((name) => read_effect_parameters(target, name));

      if (values.some(({ intensity }) => (intensity === 0) !== zero)) throw Error(`Wrong intensity: ${id}`);

      return { id, clip: clip(cell), font: style.font, spacing: style.letterSpacing, values };
    });
  },
  install() {
    // Compare the finished shaders, not how far each device got into its bloom.
    text = install_gpu_effects({ root: grid, instant: true, ...options });
  },
  pending() {
    return cases.filter(({ effects, target, panel }) => effects.length &&
      (target.getAttribute(panel ? "data-folly-gpu-panel" : "data-folly-gpu-text") !== "ready" ||
       target.querySelector("canvas")?.style.visibility !== "visible")).map(({ id }) => id);
  },
  inspect() {
    for (const { id, target, effects, panel, zero } of cases) {
      const canvas = target.querySelector("canvas");

      if (!effects.length) {
        if (canvas) throw Error(`Fixed typography acquired a presenter: ${id}`);
        continue;
      }
      if (target.dataset.follyGpuLevel !== "0") throw Error(`Not full scale: ${id}`);

      // A panel decorates native ink. Its zero-strength overlay alone is empty.
      const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
      let ink = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] > 4) ink++;

      if (zero && panel ? ink !== 0 : ink < 10) throw Error(`${id}: ${ink} presenter pixels`);
    }

    return {
      backend: document.querySelector(".folly-gpu-canvas").dataset.follyRenderer,
      fallback: Boolean(leases.at(-1).isFallbackAdapter),
    };
  },
  advance() {
    const { target } = cases.find(({ id }) => id === "float");
    const context = target.querySelector("canvas").getContext("2d");
    const draw = context.drawImage;

    time = 1000;
    context.drawImage = function (...args) {
      delete this.drawImage;
      draw.apply(this, args);
      window.catalogue.advanced = true;
    };
  },
  async play(settings) {
    if (!await warm_shader_transitions(document, options)) throw Error("Pretext shader unavailable");

    const config = { ...options, signal: new AbortController().signal };
    transition = create_shader_transition(stage, config);

    if (!transition || create_shader_transition(stage, config)) throw Error("Expected one Pretext stage");

    // Pretext subtracts performance.now() at phase start from its frame tick.
    // 1000 / 2500 gives an interior frame, not a blank or native endpoint.
    performance.now = () => 0;
    playing = transition.play([fragment], {
      phase: "out", duration: 2500, stagger: 0, multiplier: 1, travel: [0, 0], ...settings,
    });

    return clip(stage);
  },
  visible() {
    const canvas = document.querySelector("[data-folly-transition]");

    return canvas?.dataset.follyTransition === document.querySelector(".folly-gpu-canvas").dataset.follyRenderer &&
      !canvas.hidden && fragment.style.opacity === "0";
  },
  async finish() {
    delete performance.now;
    transition.dispose();
    await playing;

    if (fragment.style.opacity || !document.querySelector("[data-folly-transition]").hidden)
      throw Error("Transition left its native fragment hidden or its canvas visible");
  },
  async lose() {
    const gpu = leases.at(-1);

    if (leases.some((lease) => lease.gpu !== gpu.gpu)) throw Error("More than one page device");
    if (gpu.gl) gpu.gl.getExtension("WEBGL_lose_context").loseContext();
    else gpu.gpu.destroy();

    await gpu.lost;
  },
  clean() {
    return leases.every((gpu) => gpu.disposed) &&
      !document.querySelector(".folly-gpu-canvas, .folly-gpu-presenter, [data-folly-gpu-text], [data-folly-gpu-panel], [data-folly-transition]:not([hidden])");
  },
  dispose() { text.dispose(); },
};
