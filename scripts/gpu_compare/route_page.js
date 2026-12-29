import "__REPO__/src/css/index.css";
import "__REPO__/src/window/styles.css";
import { gpu_lifecycle, install_gpu_effects } from "__REPO__/src/gpu/runtime.js";
import { open_gpu } from "__REPO__/src/gpu/open_gpu.js";
import { letters, open_window } from "__REPO__/src/window/index.js";
import { shader_module } from "__REPO__/src/webgl2/shader_module.js";
import { words } from "./shaders.js";

const backend = new URLSearchParams(location.search).get("backend");
const [prototype, method] = backend === "webgpu"
  ? [GPUQueue.prototype, "submit"]
  : [WebGL2RenderingContext.prototype, "drawArraysInstanced"];
const draw = prototype[method];
let submissions = 0;
prototype[method] = function (...args) {
  submissions++;
  return draw.apply(this, args);
};

const clock = gpu_lifecycle(document);
const options = { backend, open_gpu: (_, request) => open_gpu(backend, request) };
const definition = {
  name: "words", still: true, pictures: { ink: letters, paper: letters },
  layers: [{ kind: "plane", shader: shader_module(words.shader, { frag: words.frag }), blend: "replace" }],
};
const one = (selector) => document.querySelector(selector);
const count = (selector) => document.querySelectorAll(selector).length;
let text, painting, renderer;
let restores = 0;
const failures = [];

function mount(id, snapshot) {
  const main = document.createElement("main");
  main.dataset.route = id;
  main.innerHTML = snapshot ?? `<section id="words"><p>Window ${id}</p></section>
    <p><span id="ink" class="fx-glow">Route ${id}</span></p>`;
  document.body.append(main);
  const stale = main.querySelectorAll(".folly-window-canvas, .folly-gpu-presenter");

  text = install_gpu_effects({ root: main, ...options });
  painting = open_window(one("#words"), definition, options);

  if (snapshot && (stale.length !== 2 || [...stale].some((node) => node.isConnected) ||
      one('[data-folly-gpu-text="ready"], [data-folly-window-state="live"]') ||
      getComputedStyle(one("#words")).color === "rgba(0, 0, 0, 0)"))
    failures.push(`Stale presentation before first draw on ${id}`);
}

function leave() {
  painting.dispose();
  text.dispose();
  one("main").remove();
}

function swap(id, snapshot) {
  const old = clock.signalFor();

  clock.swap(() => {
    if (!old.aborted || clock.signalFor().aborted) failures.push(`Wrong route signal on ${id}`);

    leave();
    document.body.replaceWith(document.createElement("body"));
    mount(id, snapshot);
  });
}

function save() {
  // History stores the hydrated DOM, including canvases without their pixels.
  history.replaceState({ id: one("main").dataset.route, snapshot: one("main").innerHTML }, "");
}

addEventListener("popstate", ({ state }) => {
  restores++;
  swap(state.id, state.snapshot);
});

document.body.replaceChildren();
mount("start");
window.routes = {
  status() {
    const canvas = one(".folly-gpu-canvas");

    return {
      id: one("main")?.dataset.route, restores, failures,
      backend: canvas?.dataset.follyRenderer, same: canvas === renderer,
      renderers: count(".folly-gpu-canvas"), windows: count(".folly-window-canvas"),
      presenters: count(".folly-gpu-presenter"), state: painting.state,
      live: Boolean(one('#words[data-folly-window-state="live"] .folly-window-canvas')),
      ready: Boolean(one('#ink[data-folly-gpu-text="ready"] .folly-gpu-presenter')),
    };
  },
  async gap() {
    renderer = one(".folly-gpu-canvas");
    leave();
    await new Promise((done) => setTimeout(done, 80));

    mount("gap");
  },
  push(id) {
    save();
    history.pushState({ id }, "", `#${id}`);

    swap(`interrupted-${id}`);
    swap(id);
  },
  back() { save(); history.back(); },
  forward() { history.forward(); },
  async rest() {
    const frame = () => new Promise(requestAnimationFrame);

    for (let i = 0; i < 8; i++) await frame();
    const before = submissions;

    for (let i = 0; i < 30; i++) await frame();
    return { before, idle: submissions - before };
  },
  stop() { leave(); clock.stop(); },
};
