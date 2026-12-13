import { gpu_lifecycle } from "./admission.js";

const OPEN_LIMIT_MS = 8000;
const LEGS = {
  webgpu: () => import("vgpu"),
  webgl2: () => import("../webgl2/index.js"),
};

// A native device request cannot be cancelled. Stop waiting, but keep
// ownership of any device that arrives after its caller has moved on.
export function within(promise, limit_ms, what, discard = () => {}) {
  let timer;
  let expired = false;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error(`${what} did not answer in ${limit_ms} ms`));
    }, limit_ms);
  });

  const result = promise.then((value) => {
    if (expired) discard(value);

    return value;
  });

  return Promise.race([result, deadline]).finally(() => clearTimeout(timer));
}

// The vgpu init options for a request. `timing` asks for the
// "timestamp-query" feature, only when the adapter has it: vgpu fails init on
// a required feature the adapter lacks.
export async function webgpu_init_options({ timing = false } = {}) {
  if (!timing) return undefined;
  const adapter = await globalThis.navigator?.gpu?.requestAdapter?.();
  return adapter?.features?.has("timestamp-query")
    ? { requiredFeatures: ["timestamp-query"] }
    : undefined;
}

// Only the default opener enters admission here. A host opener owns its own
// admission and may return another kind with the same { kind, api, gpu } shape.
export function open_gpu(kind, request = {}) {
  const lifecycle = gpu_lifecycle(request.document);

  return lifecycle.open(async (signal) => {
    const leg = LEGS[kind];

    if (!leg) throw new RangeError(`Unknown GPU backend "${kind}"`);
    if (kind === "webgpu" && !globalThis.navigator?.gpu) {
      throw new Error("WebGPU is unavailable");
    }

    const api = await within(leg(), OPEN_LIMIT_MS, `${kind} module`);

    signal.throwIfAborted();
    if (kind === "webgl2") return { kind, api, gpu: await api.init() };

    let options;

    if (request.timing) {
      options = await within(
        webgpu_init_options(request), OPEN_LIMIT_MS, "WebGPU adapter",
      );
      signal.throwIfAborted();
    }

    const gpu = await within(
      api.init(options), OPEN_LIMIT_MS, "WebGPU device", (late) => late.dispose(),
    );

    return { kind, api, gpu };
  }, { persistent: request.persistent, signal: request.signal });
}
