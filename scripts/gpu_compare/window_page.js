// windows.js substitutes the tree under test and writes ./shaders.js.
import "__REPO__/src/window/styles.css";
import { letters, open_window } from "__REPO__/src/window/index.js";
import { open_gpu } from "__REPO__/src/gpu/open_gpu.js";
import { shader_module } from "__REPO__/src/webgl2/shader_module.js";
import { broken, field, veil, view, words } from "./shaders.js";

const params = new URLSearchParams(location.search);
const backend = params.get("backend");
const fault = params.get("fault");
const counts = { opens: 0, leases: 0, frames: 0, captures: 0, steps: 0 };
const warnings = [];
const warn = console.warn;
console.warn = (...parts) => {
  warnings.push(parts.map((part) => `${part?.message ?? part}`).join(" "));
  warn(...parts);
};

const canvas = document.createElement("canvas");
canvas.width = canvas.height = 64;
const context = canvas.getContext("2d");
context.fillStyle = "#c8b48c";
context.fillRect(0, 0, 64, 64);
context.fillStyle = "#b49a70";
context.fillRect(8, 20, 40, 6);
const paper = canvas.toDataURL();

const gate = Promise.withResolvers();
if (fault !== "hold") gate.resolve();

let lease = null;
async function open(kind, request) {
  counts.opens++;

  if (backend === "off") throw new Error("GPU effects are off.");

  await gate.promise;
  const opened = await open_gpu(backend, request);
  const { frame } = opened.api;
  const dispose = opened.gpu.dispose;
  lease = opened.gpu;
  counts.leases++;
  opened.api.frame = (...args) => { counts.frames++; return frame(...args); };
  opened.gpu.dispose = () => {
    if (!opened.gpu.disposed) counts.leases--;

    dispose.call(opened.gpu);
  };

  return opened;
}

const module_of = ({ shader, frag }) => shader_module(shader, { frag });

let pointer = 0;
let failing = false;
let wake = () => {};
const definitions = {
  words: {
    name: "words",
    inset: [20, 12],
    pictures: {
      paper: fault === "picture" ? "/missing.png" : paper,
      ink(host, uniforms) {
        counts.captures++;
        const picture = letters(host, uniforms);

        // After Folly measured the window, before its first picture.
        if (fault === "resize" && counts.captures === 1) host.style.width = "300px";

        return picture;
      },
    },
    layers: [{ kind: "plane", shader: module_of(fault === "shader" ? broken : words), blend: "replace" }],
    still: params.has("still"),
    motion(_canvas, _uniforms, wake_window) {
      wake = wake_window;
      return {
        step() {
          counts.steps++;

          if (failing) throw new Error("A frame failed on purpose.");

          pointer = Math.max(0, pointer - 1);

          return pointer > 0;
        },
        dispose() {},
      };
    },
  },
  layers: {
    name: "layers",
    max_pixels: 2 ** 21,
    levels: [0, 1],
    layers: [
      { kind: "field", name: "far", shader: module_of(field), scale: 0.5 },
      { kind: "plane", shader: module_of(view), reads: { far: "far" }, blend: "replace" },
      { kind: "plane", shader: module_of(veil) },
    ],
  },
};

const windows = {};
for (const name of (params.get("windows") ?? "words").split(",")) {
  const host = document.querySelector(`#${name}`);
  host.hidden = false;
  windows[name] = open_window(host, definitions[name], { open_gpu: open });
}

const host = document.querySelector("#words");
window.window_test = {
  snapshot() {
    return {
      ...counts, warnings,
      states: Object.fromEntries(Object.entries(windows).map(([name, { state }]) => [name, state])),
      attribute: host.dataset.follyWindowState ?? null,
      canvases: document.querySelectorAll(".folly-window-canvas").length,
      ink: getComputedStyle(host).color,
      renderer: document.querySelector(".folly-gpu-canvas")?.dataset.follyRenderer ?? null,
    };
  },
  // A canvas that no longer fits its host stretches its picture.
  fits() {
    const shown = host.querySelector(".folly-window-canvas");
    const box = shown.getBoundingClientRect();

    return Math.abs(shown.width - box.width * devicePixelRatio) < 1 && Math.abs(shown.height - box.height * devicePixelRatio) < 1;
  },
  release: () => gate.resolve(),
  dispose: (name = "words") => windows[name].dispose(),
  words(text) { host.querySelector("p").textContent = text; },
  point(frames) { pointer = frames; wake(); },
  fail_next() { failing = true; },
  async lose() {
    if (lease.gl) lease.gl.getExtension("WEBGL_lose_context").loseContext();
    else lease.gpu.destroy();

    await lease.lost;
  },
  async late_font() {
    const face = new FontFace("Late", "local('DejaVu Serif'), local('Liberation Serif'), local('Noto Serif')");
    document.fonts.add(face);
    await face.load();
  },
};
