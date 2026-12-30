import { observe } from "./atlas_probe.js";

// Count pending work without retaining observed nodes. The atlas probe already
// watches timers, rAF, driver submissions, uploads and native resource disposal.
function pending_work() {
  const idle = new Set();
  const request = window.requestIdleCallback, cancel = window.cancelIdleCallback;

  window.requestIdleCallback = (callback, options) => {
    const id = request.call(window, (deadline) => {
      idle.delete(id);
      callback(deadline);
    }, options);

    idle.add(id);
    return id;
  };
  window.cancelIdleCallback = (id) => {
    idle.delete(id);
    cancel.call(window, id);
  };

  let observers = 0;
  const targets = new WeakMap();

  for (const type of [MutationObserver, ResizeObserver, IntersectionObserver]) {
    const proto = type.prototype;
    const { observe, unobserve, disconnect } = proto;

    proto.observe = function (node, options) {
      observe.call(this, node, options);
      let entry = targets.get(this);

      if (!entry) {
        targets.set(this, entry = { nodes: new WeakSet(), count: 0 });
        observers++;
      }

      if (!entry.nodes.has(node)) {
        entry.nodes.add(node);
        entry.count++;
      }
    };
    if (unobserve) proto.unobserve = function (node) {
      unobserve.call(this, node);
      const entry = targets.get(this);

      if (entry?.nodes.delete(node) && !--entry.count) {
        targets.delete(this);
        observers--;
      }
    };

    proto.disconnect = function () {
      disconnect.call(this);
      if (targets.delete(this)) observers--;
    };
  }

  return () => ({ observers, idle_tasks: idle.size });
}

// Count physical creations, not just successful publications to a client.
function device_count(backend) {
  const devices = new Set();

  if (backend === "webgpu") {
    const { requestDevice } = GPUAdapter.prototype;
    GPUAdapter.prototype.requestDevice = async function (...args) {
      const device = await requestDevice.apply(this, args);

      devices.add(device);
      return device;
    };
  } else {
    for (const type of [HTMLCanvasElement, OffscreenCanvas]) {
      const { getContext } = type.prototype;
      type.prototype.getContext = function (...args) {
        const context = getContext.apply(this, args);

        if (args[0] === "webgl2" && context) devices.add(context);
        return context;
      };
    }
  }

  return () => devices.size;
}

export function observe_zones(backend, open_gpu, sample) {
  const pending = pending_work();
  const devices = device_count(backend);
  const probe = observe(backend, open_gpu, sample);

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
    const stage = stages.get(lease.opened.gpu);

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

  function snapshot() {
    const state = probe.snapshot();

    return {
      ...state, ...pending(), backend, devices: devices(), resources: state.resources.length,
      prepared, used, retired, warm_frames, warm_uploads,
    };
  }

  return { page: probe.open, open, track, activate, snapshot };
}

// Sample the visible surfaces (including bitmaprenderer) without consuming
// their bitmaps. Require ink, a two-tone carved slab and coloured star cores;
// an opaque clear, a CSS fallback or a hidden old canvas cannot pass.
const sample = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
sample.canvas.width = 128;
sample.canvas.height = 64;
sample.globalCompositeOperation = "copy";

function coverage(canvas, kind) {
  if (!canvas?.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
    throw new Error(`Missing or hidden ${kind} canvas`);

  const rect = canvas.getBoundingClientRect();

  if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth)
    throw new Error(`Offscreen ${kind} canvas`);

  sample.drawImage(canvas, 0, 0, 128, 64);
  const { data } = sample.getImageData(0, 0, 128, 64);
  let lit = 0, dark = 0;

  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];

    if (kind === "window") {
      if (Math.max(r, g, b) < 125) dark++;
      if (Math.min(r, g, b) > 125) lit++;
    } else if (kind === "atlas" ? Math.abs(r - b) > 75 : Math.max(r, g, b) > 120) lit++;
  }

  if (lit < 24 || kind === "window" && (dark < 3 || lit < 500))
    throw new Error(`Blank ${kind} canvas: ${lit} lit, ${dark} dark`);

  return lit;
}

export function pixels(root, frozen) {
  const selectors = { text: "#ink .folly-gpu-presenter", window: "#plaque .folly-window-canvas", atlas: "#atlas" };
  const counts = {};

  for (const [kind, selector] of Object.entries(selectors)) {
    const match = frozen ? `canvas[data-zone-frozen="${kind}"]` : `${selector}:not([data-zone-frozen])`;
    counts[kind] = coverage(root.querySelector(match), kind);
  }

  return counts;
}
