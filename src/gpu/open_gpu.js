import { shared_gpu } from "./shared.js";

const OPEN_LIMIT_MS = 8000;
const LEGS = {
  webgpu: () => import("vgpu"),
  webgl2: () => import("../webgl2/index.js"),
};

// A native device request cannot be cancelled. Stop waiting, but keep
// ownership of any device that arrives after its caller has moved on.
export function within(promise, limit_ms, what, discard, view = globalThis) {
  let timer;
  let expired = false;

  const clock = view.setTimeout && view.clearTimeout ? view : globalThis;

  const deadline = new Promise((_, reject) => {
    timer = clock.setTimeout(() => {
      expired = true;
      reject(new Error(`${what} did not answer in ${limit_ms} ms`));
    }, limit_ms);
  });

  const result = promise.then((value) => {
    if (expired) discard?.(value);

    return value;
  });

  return Promise.race([result, deadline]).finally(() => clock.clearTimeout(timer));
}

// The vgpu init options for a request. `timing` asks for the
// "timestamp-query" feature, only when the adapter has it: vgpu fails init on
// a required feature the adapter lacks.
export async function webgpu_init_options({ timing = false, document } = {}) {
  if (!timing) return undefined;

  const view = document?.defaultView ?? globalThis;
  const adapter = await (view.navigator ?? globalThis.navigator)?.gpu?.requestAdapter?.();

  return adapter?.features?.has("timestamp-query")
    ? { requiredFeatures: ["timestamp-query"] }
    : undefined;
}

// Probe and request the same adapter, even if the first client needs neither
// timing nor adapter metadata. Neither capability can be added to a live device.
export async function open_webgpu(api, signal, options = {}) {
  const view = options.document?.defaultView ?? globalThis;
  const browser = (view.navigator ?? globalThis.navigator)?.gpu;

  signal.throwIfAborted();
  if (!browser) throw new Error("WebGPU is unavailable");

  const adapter = await within(
    browser.requestAdapter({ powerPreference: options.powerPreference }),
    OPEN_LIMIT_MS, "WebGPU adapter", undefined, view,
  );

  signal.throwIfAborted();
  if (!adapter) throw new Error("No WebGPU adapter is available");

  const features = new Set(options.requiredFeatures);

  if (adapter.features.has("timestamp-query")) features.add("timestamp-query");

  const device = await within(
    adapter.requestDevice({
      label: options.label,
      requiredFeatures: [...features],
      requiredLimits: options.requiredLimits,
    }),
    OPEN_LIMIT_MS, "WebGPU device", (late) => late.destroy(), view,
  );

  let gpu;

  try {
    signal.throwIfAborted();

    gpu = await api.initFromDevice(device);
    signal.throwIfAborted();

    gpu.device.adapterInfo = adapter.info ?? null;
    gpu.isFallbackAdapter = Boolean(adapter.isFallbackAdapter || adapter.info?.isFallbackAdapter);
  } catch (error) {
    try { gpu?.dispose(); }
    finally { device.destroy(); }

    throw error;
  }

  const dispose = gpu.dispose.bind(gpu);
  gpu.dispose = () => {
    if (gpu.disposed) return;

    try { dispose(); }
    finally { device.destroy(); }
  };

  return gpu;
}

async function start_leg(kind, signal, document) {
  const api = await within(
    LEGS[kind](), OPEN_LIMIT_MS, `${kind} module`, undefined, document?.defaultView ?? globalThis,
  );

  signal.throwIfAborted();

  const gpu = kind === "webgpu"
    ? await open_webgpu(api, signal, { document })
    : await api.init({ document });

  return { kind, api, gpu };
}

// Only backend selection may fall back. Once a device is published, a failed
// effect cannot select a different device for the rest of the document.
async function start_backend(kind, signal, document) {
  if (kind !== "auto") return start_leg(kind, signal, document);

  try {
    return await start_leg("webgpu", signal, document);
  } catch (error) {
    signal.throwIfAborted();
    if (error?.code === "VGPU-DEVICE-LOST") throw error;

    try {
      return await start_leg("webgl2", signal, document);
    } catch (fallback) {
      throw new AggregateError([error, fallback], "GPU backend initialization failed");
    }
  }
}

export async function open_gpu(kind, request = {}) {
  if (kind !== "auto" && !Object.hasOwn(LEGS, kind)) {
    throw new RangeError(`Unknown GPU backend "${kind}"`);
  }

  const opened = await shared_gpu(
    request.document, (signal) => start_backend(kind, signal, request.document), request,
  );

  if (kind !== "auto" && kind !== opened.kind) {
    opened.gpu.dispose();
    throw new Error(`The document uses ${opened.kind}, not ${kind}.`);
  }

  return opened;
}
