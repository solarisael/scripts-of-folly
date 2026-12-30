import { observe } from "./atlas_probe.js";
import { pending_work } from "./zones_dom.js";

// Count physical creations, not just successful publications to a client.
function device_count(backend) {
  const devices = new WeakSet();
  let count = 0;

  function seen(device) {
    if (devices.has(device)) return;

    devices.add(device);
    count++;
  }

  if (backend === "webgpu") {
    const { requestDevice } = GPUAdapter.prototype;
    GPUAdapter.prototype.requestDevice = async function (...args) {
      const device = await requestDevice.apply(this, args);

      seen(device);
      return device;
    };
  } else {
    for (const type of [HTMLCanvasElement, OffscreenCanvas]) {
      const { getContext } = type.prototype;
      type.prototype.getContext = function (...args) {
        const context = getContext.apply(this, args);

        if (args[0] === "webgl2" && context) seen(context);
        return context;
      };
    }
  }

  return () => count;
}

function preparations(probe) {
  const stages = new WeakMap();
  const prepared = [], used = [], retired = [];
  let warm_frames = 0, warm_uploads = 0;

  // The active page can render while a neighbour is compiling. Attribute
  // speculative work to its own lease, never to a wall-clock interval.
  async function open(kind, request) {
    const opened = await probe.open(kind, request);
    const { gpu, api } = opened;
    const stage = { active: false, uploads: 0 };

    stages.set(gpu, stage);
    const { frame } = api, { dispose } = gpu;

    api.frame = (...args) => {
      if (!stage.active) warm_frames++;
      return frame(...args);
    };

    for (const name of ["copyExternalImageToTexture", "writeTexture"]) {
      const upload = gpu.queue[name];
      gpu.queue[name] = (...args) => {
        const result = upload(...args);

        if (!stage.active) {
          warm_uploads++;
          stage.uploads++;
        }

        return result;
      };
    }

    gpu.dispose = () => {
      dispose.call(gpu);
      if (stages.delete(gpu) && stage.zone) retired.push(stage.zone);
    };

    return opened;
  }

  function track(zone, lease) {
    const stage = lease && stages.get(lease.opened.gpu);

    if (!stage?.uploads || !lease.bytes || !lease.textures.length || !lease.draws.length)
      throw new Error(`Incomplete preparation for ${zone}`);

    stage.zone = zone;
    prepared.push(zone);
  }

  function activate(zone, lease, draw) {
    const stage = stages.get(lease.opened.gpu);

    if (stage?.zone !== zone) throw new Error(`Wrong GPU preparation for ${zone}`);

    stage.active = true;

    try {
      draw();
      used.push(zone);

    } finally {
      stage.active = false;
    }
  }

  return { open, track, activate, snapshot: () => ({ prepared, used, retired, warm_frames, warm_uploads }) };
}

export function observe_zones(backend, open_gpu, sample) {
  const pending = pending_work();
  const devices = device_count(backend);

  const probe = observe(backend, open_gpu, sample);
  const stages = preparations(probe);

  function snapshot() {
    const state = probe.snapshot();

    return {
      ...state, ...pending(), ...stages.snapshot(), backend, devices: devices(), resources: state.resources.length,
    };
  }

  return { ...stages, page: probe.open, lose: probe.lose, snapshot };
}

// Sample the visible surfaces (including bitmaprenderer) without consuming
// their bitmaps. Require ink, a two-tone carved slab and coloured star cores;
// an opaque clear, a CSS fallback or a hidden old canvas cannot pass.
const sample = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
sample.canvas.width = 128;
sample.canvas.height = 64;
sample.globalCompositeOperation = "copy";

// All fixture names have separate codes. Keep green high so the chroma
// effect's pink and blue fringes cannot be mistaken for solid glyph ink.
const names = Array.from({ length: 26 }, (_, index) => String(index + 1)).concat("a", "b", "c", "d", "adjacent");

export function signature(zone) {
  const code = names.indexOf(zone);
  if (code < 0) throw new Error(`Unknown visual zone ${zone}`);

  const rgb = [48 + (code % 6) * 39, 242, 55 + Math.floor(code / 6) * 40];
  const hex = `#${rgb.map(channel => channel.toString(16).padStart(2, "0")).join("")}`;

  return { rgb, hex, color: Number.parseInt(`${hex.slice(1)}ff`, 16), width: 416 + 4 * code };
}

function visible(canvas, kind) {
  if (!canvas?.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
    throw new Error(`Missing or hidden ${kind} canvas`);

  const rect = canvas.getBoundingClientRect();

  if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth)
    throw new Error(`Offscreen ${kind} canvas`);

  return rect;
}

function matches(data, i, rgb) {
  return data[i + 3] >= 245 && Math.abs(data[i] - rgb[0]) <= 5 &&
    Math.abs(data[i + 1] - rgb[1]) <= 5 && Math.abs(data[i + 2] - rgb[2]) <= 5;
}

function check_coverage(kind, lit, dark, signed, hex) {
  if (lit < 24 || kind === "window" && (dark < 3 || lit < 500))
    throw new Error(`Blank ${kind} canvas: ${lit} lit, ${dark} dark`);

  if (kind !== "window" && signed < (kind === "seal" ? 24 : 6))
    throw new Error(`Stale ${kind} canvas: ${signed} pixels of ${hex}`);
}

function readback(canvas, kind, { rgb, hex }) {
  sample.drawImage(canvas, 0, 0, 128, 64);
  const { data } = sample.getImageData(0, 0, 128, 64);

  let lit = 0, dark = 0, signed = 0;

  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];

    if (kind === "window") {
      if (Math.max(r, g, b) < 125) dark++;
      if (Math.min(r, g, b) > 125) lit++;
      continue;
    }

    if (kind === "atlas" ? Math.abs(r - b) > 75 : Math.max(r, g, b) > 120) lit++;
    if (matches(data, i, rgb)) signed++;
  }

  check_coverage(kind, lit, dark, signed, hex);
  return lit;
}

export function seal_pixels(output, zone) {
  const lit = readback(output, "seal", signature(zone));
  if (lit > 128 * 32) throw new Error(`Solid seal instead of lettering for ${zone}`);
}

export function pixels(root, frozen) {
  const selectors = { text: "#ink .folly-gpu-presenter", window: "#plaque .folly-window-canvas", atlas: "#atlas" };
  const expected = signature(root.dataset.zone);
  const counts = { signature: expected.hex };

  for (const [kind, selector] of Object.entries(selectors)) {
    const match = frozen ? `canvas[data-zone-frozen="${kind}"]` : `${selector}:not([data-zone-frozen])`;
    const canvas = root.querySelector(match);
    const rect = visible(canvas, kind);

    // The stone has no tint uniform. Give each carving a different extent
    // and require the actual backing, not just a CSS-stretched old picture.
    if (kind === "window") {
      const width = Math.min(root.clientWidth, expected.width) + (innerWidth <= 768 ? 24 : 56);
      if (canvas.width !== width || rect.width !== width)
        throw new Error(`Stale plaque: ${canvas.width}/${rect.width} instead of ${width}`);
    }

    counts[kind] = readback(canvas, kind, expected);
  }

  return counts;
}
