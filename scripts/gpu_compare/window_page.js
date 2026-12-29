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
if (!fault?.startsWith("hold")) gate.resolve();
if (fault === "hold-picture") {
  const { decode } = HTMLImageElement.prototype;
  HTMLImageElement.prototype.decode = async function () {
    await gate.promise;

    return decode.call(this);
  };
}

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
const change_while_opening = {
  resize: (host) => { host.style.width = "300px"; },
  scheme: () => document.documentElement.style.setProperty("--folly_window_scheme", "1"),
  // Folly cannot see a new rule. The page has to say so.
  refresh() {
    document.querySelector("style").sheet.insertRule("#words { --folly_window_scheme: 1 }");
    windows.words.refresh();
  },
};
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
        if (counts.captures === 1) change_while_opening[fault]?.(host);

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
const mount = (name) => {
  const element = document.querySelector(`#${name}`);
  element.hidden = false;
  windows[name] = open_window(element, definitions[name], { open_gpu: open });
};
for (const name of (params.get("windows") ?? "words").split(",")) mount(name);

const host = document.querySelector("#words");
window.window_test = {
  snapshot() {
    const canvases = document.querySelectorAll(".folly-window-canvas");

    return {
      ...counts, warnings,
      states: Object.fromEntries(Object.entries(windows).map(([name, { state }]) => [name, state])),
      attribute: host.dataset.follyWindowState ?? null,
      canvases: canvases.length,
      visible: [...canvases].some((canvas) =>
        canvas.checkVisibility({ visibilityProperty: true, opacityProperty: true })),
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
  // Returns what is left in the same task.
  dispose(name = "words") {
    windows[name].dispose();

    return { canvases: document.querySelectorAll(".folly-window-canvas").length, style: host.style.length };
  },
  mount: (name = "words") => mount(name),
  words(text) { host.querySelector("p").textContent = text; },
  point(frames) { pointer = frames; wake(); },
  fail_next() { failing = true; },
  async lose() {
    const old = document.querySelector(".folly-gpu-canvas");
    const lost = lease.lost;
    const transition = Promise.withResolvers();

    const observer = new MutationObserver(() => {
      if (old.isConnected || host.dataset.follyWindowState === "live") return;

      transition.resolve(window.window_test.snapshot());
    });

    observer.observe(document.body, {
      subtree: true, childList: true, attributeFilter: ["data-folly-window-state"],
    });

    const timeout = Promise.withResolvers();
    const timer = setTimeout(() => timeout.reject(new Error("Device loss left the window live.")), 5000);

    try {
      if (lease.gl) lease.gl.getExtension("WEBGL_lose_context").loseContext();
      else lease.gpu.destroy();

      const released = Promise.all([lost, transition.promise]);
      const [, snapshot] = await Promise.race([released, timeout.promise]);

      return snapshot;
    } finally {
      clearTimeout(timer);
      observer.disconnect();
    }
  },
  async late_font() {
    const face = new FontFace("Late", "local('DejaVu Serif'), local('Liberation Serif'), local('Noto Serif')");
    document.fonts.add(face);
    await face.load();
  },
};
