// The walk page of scripts/whisper_compare.js. The driver replaces __REPO__
// with the Folly tree under test. The probes go in before Folly loads.
const kind = new URLSearchParams(location.search).get("case");
const phrase = document.getElementById("phrase");
const warm = document.getElementById("warm");

// Only the marker differs between the walks. Native text has none. The ready
// walk also marks the phrase at the top, so its program opens during startup.
if (kind !== "native") phrase.className = "fx-whisper";
if (kind === "ready") warm.className = "fx-whisper";

const bottom = document.documentElement.scrollHeight - innerHeight;
// Times in milliseconds from the start of the navigation.
const marks = {};
const phases = {
  startup: { gap: 0, delay: 0 },
  scroll: { gap: 0, delay: 0 },
  steady: { gap: 0, delay: 0 },
};
let phase = "startup";

// The shader text that Folly compiles, and the context that compiles it.
const shader = { characters: 0, context: null };
function count_shader_text(owner, method, text_of) {
  const original = owner?.prototype[method];

  if (!original) return;

  owner.prototype[method] = function (...args) {
    shader.characters += text_of(...args).length;
    shader.context = this;
    return original.apply(this, args);
  };
}
count_shader_text(globalThis.WebGL2RenderingContext, "shaderSource", (_, text) => text);
count_shader_text(globalThis.GPUDevice, "createShaderModule", (descriptor) => descriptor.code);

// The presentation contract: the ready attribute hides the native ink, and
// the presenter canvas shows.
const presented = (element) =>
  element.getAttribute("data-folly-gpu-text") === "ready" &&
  element.querySelector(":scope > .folly-gpu-presenter")?.style.visibility === "visible";

document.addEventListener("folly:gpu-settled", () => (marks.settled ??= performance.now()));

// The End key starts the scroll. Every key gives one sample of the input delay.
addEventListener("keydown", (event) => {
  const now = performance.now();

  if (event.key === "End" && phase === "startup") {
    phase = "scroll";
    marks.input = event.timeStamp;
    marks.compiled = shader.characters;
  }

  phases[phase].delay = Math.max(phases[phase].delay, now - event.timeStamp);
}, true);

// The first gap runs from the start of the navigation to the first frame.
let last = 0;
function tick() {
  const now = performance.now();

  phases[phase].gap = Math.max(phases[phase].gap, now - last);
  last = now;

  if (kind === "ready" && marks.warm === undefined && presented(warm)) marks.warm = now;

  if (phase === "scroll") {
    if (marks.arrived === undefined && scrollY >= bottom - 1) marks.arrived = now;
    if (marks.presented === undefined && presented(phrase)) marks.presented = now;
    // Native text has no canvas to wait for.
    if (marks.arrived !== undefined && (kind === "native" || marks.presented !== undefined))
      phase = "steady";
  }

  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

window.__whisper = {
  state: () => ({
    phase,
    started: marks.settled !== undefined && (kind !== "ready" || marks.warm !== undefined),
    arrived: marks.arrived !== undefined,
  }),

  // The fixed box that holds the phrase and its halo, in document pixels.
  clip() {
    const box = document.getElementById("stage").getBoundingClientRect();

    return { x: box.x + scrollX, y: box.y + scrollY, width: box.width, height: box.height };
  },

  record() {
    const { context } = shader;
    const info = context?.getExtension?.("WEBGL_debug_renderer_info");
    const adapter = context?.adapterInfo;

    return {
      reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
      viewport: [innerWidth, innerHeight, devicePixelRatio],
      phases,
      marks,
      backend: document.querySelector(".folly-gpu-canvas")?.dataset.follyRenderer ?? null,
      adapter: info
        ? context.getParameter(info.UNMASKED_RENDERER_WEBGL)
        : adapter
          ? [adapter.vendor, adapter.architecture, adapter.device, adapter.description]
              .filter(Boolean).join(" ")
          : null,
      shader: shader.characters,
      presented: presented(phrase),
      level: phrase.getAttribute("data-folly-gpu-level"),
    };
  },

};

await import("__REPO__/src/css/index.css");
await import("__REPO__/src/js/index.js");
