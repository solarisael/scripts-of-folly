import "__REPO__/src/css/index.css";
import "__REPO__/src/window/styles.css";
import { gpu_lifecycle, install_gpu_effects } from "__REPO__/src/gpu/runtime.js";
import { open_gpu } from "__REPO__/src/gpu/open_gpu.js";
import { letters, open_window } from "__REPO__/src/window/index.js";
import { shader_module } from "__REPO__/src/webgl2/shader_module.js";
import { words } from "./shaders.js";
import { engine } from "__REPO__/src/engine/index.js";
import { ZONE_STATE } from "__REPO__/src/engine/abi.generated.js";

const window_zone = 70001;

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

let wasm_blocked = false;
document.addEventListener("securitypolicyviolation", (event) => {
  if (event.isTrusted && event.blockedURI === "wasm-eval") wasm_blocked = true;
});

const clock = gpu_lifecycle(document);
const leases = new Set();
let opens = 0;
const options = {
  backend,
  async open_gpu(_, request) {
    opens++;

    const opened = await open_gpu(backend, request);
    const { gpu } = opened;
    const dispose = gpu.dispose.bind(gpu);

    gpu.dispose = () => {
      dispose();
      leases.delete(gpu);
    };

    leases.add(gpu);
    return opened;
  },
};

const one = (selector) => document.querySelector(selector);
const count = (selector) => document.querySelectorAll(selector).length;
const frame = () => new Promise(requestAnimationFrame);
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const renderer = () => one(".folly-gpu-canvas");
const failures = [];
const history_events = [];
const shader = shader_module(words.shader, { frag: words.frag });
let text, painting, previous;
let restores = 0;

// Use the same dominant channel for paper, ink and glow. Animate the paper
// with the real window shader, not a CSS animation over a static picture.
function color(channel, high) {
  const rgb = [24, 24, 24];
  rgb[channel] = high;
  return `rgb(${rgb.join(", ")})`;
}

function paper(channel) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 8;
  const context = canvas.getContext("2d");

  context.fillStyle = color(channel, 208);
  context.fillRect(0, 0, canvas.width, canvas.height);
  return canvas.toDataURL();
}

function native_ink() {
  return [one("#words"), one("#ink")].every((node) => {
    const style = getComputedStyle(node);
    return node.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
      style.color !== "rgba(0, 0, 0, 0)" && style.webkitTextFillColor !== "rgba(0, 0, 0, 0)";
  });
}

function restore_body({ id, channel, snapshot }) {
  if (snapshot) {
    document.body.innerHTML = snapshot;
    return;
  }

  const main = document.createElement("main");
  main.dataset.route = id;
  main.dataset.channel = channel;

  main.innerHTML = `<section id="words"><p>Window ${id}</p></section>
    <p style="margin: 60px; font: 26px/1.3 monospace"><span id="ink" class="fx-glow"
      style="color: ${color(channel, 160)}; --text_fx_glow_color: ${color(channel, 252)}">Route ${id}</span></p>`;

  document.body.replaceChildren(main);
}

function check_cleanup(id, stale, host) {
  const connected = [...stale].filter((node) => node.isConnected);
  const node = one("[data-folly-gpu-text], [data-folly-window], [data-folly-window-state], [data-folly-positioned]");
  const { style } = host;

  if (stale.length !== 3) failures.push(`${id}: snapshot contains ${stale.length} of three canvases`);
  for (const clone of connected) failures.push(`${id}: retained cloned ${clone.className}`);
  if (node) failures.push(`${id}: retained presentation markers on ${node.id}`);

  if (style.getPropertyValue("--folly_window_inset_x") || style.getPropertyValue("--folly_window_inset_y"))
    failures.push(`${id}: retained window insets`);
}

function mount(route) {
  restore_body(route);
  const stale = document.querySelectorAll(".folly-window-canvas, .folly-gpu-presenter, .folly-gpu-canvas");
  const host = one("#words");

  // Check the entire restored body before open_window can overwrite
  // attributes from the previous owner.
  text = install_gpu_effects({ root: document.body, ...options });
  if (route.snapshot) check_cleanup(route.id, stale, host);

  const pictures = { ink: letters, paper: paper(route.channel) };
  const layers = [{ kind: "plane", shader, blend: "replace" }];

  painting = open_window(host, { name: "words", pictures, layers }, { ...options, zone: window_zone });
  if (!native_ink()) failures.push(`Invisible native ink before first draw on ${route.id}`);
}

function leave() {
  painting.dispose();
  text.dispose();
  one("main").remove();
}

function swap(route) {
  const old = clock.signalFor();

  clock.swap(() => {
    if (!old.aborted || clock.signalFor().aborted) failures.push(`Wrong route signal on ${route.id}`);

    leave();
    document.body.replaceWith(document.createElement("body"));
    mount(route);
  });
}

function save() {
  const { route: id, channel } = one("main").dataset;
  history.replaceState({ id, channel: Number(channel), snapshot: document.body.innerHTML }, "");
}

addEventListener("popstate", ({ state }) => {
  restores++;
  swap(state);
});

async function deadline(work, what) {
  const timeout = Promise.withResolvers();
  const timer = setTimeout(() => timeout.reject(new Error(`Timed out waiting for ${what}`)), 5000);

  try { return await Promise.race([work, timeout.promise]); }
  finally { clearTimeout(timer); }
}

// Let real picture work start. Deliver its result only after the next route
// has mounted, so an obsolete opener has an opportunity to commit late.
async function push(route) {
  save();

  const decoding = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { decode } = HTMLImageElement.prototype;

  HTMLImageElement.prototype.decode = async function () {
    await decode.call(this);
    decoding.resolve();
    await resume.promise;
  };

  try {
    swap({ id: "interrupted", channel: 2 });
    await deadline(decoding.promise, "interrupted picture");
    await frame();
    if (painting.state !== "opening") throw new Error("Navigation did not interrupt an opening window.");

    HTMLImageElement.prototype.decode = decode;
    history.pushState(route, "", `#${route.id}`);
    swap(route);
    await frame();
  } finally {
    HTMLImageElement.prototype.decode = decode;
    resume.resolve();
  }
}

async function gap({ route, delay }) {
  const held = renderer();
  leave();

  const before = submissions;
  const start = performance.now();

  await pause(delay);
  const elapsed = performance.now() - start;
  const renderers = count(".folly-gpu-canvas");

  const result = { elapsed, idle: submissions - before, held: held.isConnected, renderers, leases: leases.size };

  mount(route);
  return result;
}

async function lose(route) {
  const [lease] = leases;
  const old = renderer();

  if (lease.gl) lease.gl.getExtension("WEBGL_lose_context").loseContext();
  else lease.gpu.destroy();

  await deadline(lease.lost, "native device loss");
  if (leases.has(lease) || old.isConnected) throw new Error("Lost renderer was retained.");
  swap(route);
}

function status() {
  if (painting.state === "live" && engine(document).api.page_zone(window_zone) !== ZONE_STATE.ACTIVE)
    throw new Error("Live window did not join its requested zone.");

  return {
    id: one("main")?.dataset.route, restores, opens, leases: leases.size,
    backend: renderer()?.dataset.follyRenderer, same: renderer() === previous,
    renderers: count(".folly-gpu-canvas"), windows: count(".folly-window-canvas"),
    presenters: count(".folly-gpu-presenter"), state: painting.state,
    live: Boolean(one('#words[data-folly-window-state="live"] .folly-window-canvas')),
    ready: Boolean(one('#ink[data-folly-gpu-text="ready"] .folly-gpu-presenter')),
  };
}

// Read the two visible surfaces, never the shared WebGL drawing buffer.
// The window can be a bitmaprenderer; copy it without taking its bitmap.
const sample = document.createElement("canvas").getContext("2d", { willReadFrequently: true });

function surface_pixels(source, channel) {
  const { width, height } = source;

  sample.canvas.width = width;
  sample.canvas.height = height;
  sample.drawImage(source, 0, 0);

  const { data } = sample.getImageData(0, 0, width, height);
  const other = (channel + 1) % 3, last = (channel + 2) % 3;
  let opaque = 0, stale = 0;

  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3];
    const rest = Math.max(data[i + other], data[i + last]);

    if (alpha > 192) opaque++;
    // Compare premultiplied channels to tolerate rounding at transparent edges.
    if ((rest - data[i + channel]) * alpha > 8 * 255) stale++;
  }

  return { opaque, stale };
}

async function pixels(channel) {
  // Wait for a paint after observing ready markers, even on a BFCache hit.
  await frame();
  await frame();
  previous = renderer();

  return {
    ink: surface_pixels(one("#ink .folly-gpu-presenter"), channel),
    paper: surface_pixels(one("#words .folly-window-canvas"), channel),
    bottom: one("#words").getBoundingClientRect().bottom,
  };
}

async function rest() {
  for (let i = 0; i < 8; i++) await frame();
  const before = submissions;

  for (let i = 0; i < 30; i++) await frame();
  return { before, idle: submissions - before };
}

mount({ id: "start", channel: 0 });
addEventListener("pagehide", (event) => {
  if (event.persisted && event.isTrusted) history_events.push([event.type, native_ink()]);
});
addEventListener("pageshow", (event) => {
  if (event.persisted && event.isTrusted) history_events.push([event.type]);
});

window.routes = {
  status, gap, push, lose, pixels, rest,
  back() { save(); history.back(); },
  forward() { save(); history.forward(); },
  history_events: () => history_events,
  failures: () => failures,
  wasm_blocked: () => wasm_blocked,
  native_ink,
  stop() { leave(); clock.stop(); },
};
