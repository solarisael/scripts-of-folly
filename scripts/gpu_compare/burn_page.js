import { open_gpu } from "__REPO__/src/gpu/open_gpu.js";
import { engine } from "__REPO__/src/engine/index.js";
import { TRANSITION_MODE as mode, TRANSITION_PHASE as phase } from "__REPO__/src/engine/abi.generated.js";
import { create_page_transition } from "__REPO__/src/transitions/index.js";

const canvas = document.querySelector("canvas");
const backend = new URL(location.href).searchParams.get("backend");
const faults = [];
const report = (error) => faults.push(error.message ?? String(error));

// Brave perturbs getImageData. Copy the actual presenter through WebCodecs.
async function pixels(target) {
  const frame = new VideoFrame(target, { timestamp: 0 });
  const bytes = new Uint8Array(target.width * target.height * 4);

  try { await frame.copyTo(bytes, { format: "RGBA" }); } finally { frame.close(); }
  return bytes;
}

function check(ok, message) {
  if (!ok) throw new Error(`${backend}: ${message}`);
}

const next = () => new Promise(requestAnimationFrame);

async function close_reveal(api, transition, origin) {
  while (api.transition_phase() !== phase.REVEALING || api.transition_progress() < 0.45) await next();

  const from = api.transition_progress();
  let last = from, samples = 0;
  transition.lead(origin);

  while (api.transition_phase() !== phase.HOLDING) {
    const progress = api.transition_progress();

    check(api.transition_mode() === mode.REVEAL && progress >= 0 && progress <= last,
      `close reversed: ${last} -> ${progress}`);

    samples++;
    last = progress;
    await next();
  }

  check(samples && last < from && api.transition_mode() === mode.COVER && api.transition_progress() === 1,
    "missing close or incomplete cover");
  return { samples, from, last };
}

async function walk() {
  const { api } = engine(document);
  const paper = [247, 239, 222, 255];
  const colors = { paper: paper.map(v => v / 255), ink: [0, 0, 0, 1] };

  const started = [];
  const record = event => started.push(event.detail);
  document.addEventListener("folly:transition-started", record);

  const native = document.startViewTransition;
  let viewTransitions = 0;
  document.startViewTransition = function (...args) {
    viewTransitions++;
    return native.apply(this, args);
  };

  const origin = [0.32, 0.71];
  const transition = create_page_transition({ mode: () => "burn", colors: () => colors });

  function visible() {
    const targets = [...document.querySelectorAll("canvas")].filter(c => getComputedStyle(c).display === "block");
    check(targets.length === 1, `expected one visible canvas, found ${targets.length}`);
    return targets[0];
  }

  async function cleared(previous) {
    check(api.transition_phase() === phase.IDLE, "run did not reach IDLE");

    const targets = new Set(document.querySelectorAll("canvas"));
    check(targets.size, "missing hidden presenter");
    targets.add(previous); // The cold soft presenter can detach when the GPU takes over.

    let count = 0;
    for (const target of targets) {
      check(target.style.display === "none", "presenter not hidden");

      const bytes = await pixels(target);
      check(bytes.length && !bytes.some(v => v !== 0), "presenter not transparent black");
      count += bytes.length / 4;
    }

    return { hidden: targets.size, clear: count };
  }

  function run(painter) {
    const changes = [];
    const before = started.length;

    const done = transition.run(() => changes.push(api.transition_phase()));
    const detail = started[before];

    check(detail?.mode === "burn" && detail.painter === painter, `expected ${painter}, got ${JSON.stringify(detail)}`);
    const target = visible();
    return { done, target, changes, painter: detail.painter };
  }

  async function finish(beat) {
    await beat.done;
    check(beat.changes.length === 1 && beat.changes[0] === phase.SWAP_READY, `swap phases: ${beat.changes}`);
    return { painter: beat.painter, changes: beat.changes.length, ...await cleared(beat.target) };
  }

  try {
    const cold = await finish(run("soft"));
    await transition.warm();
    transition.lead(origin);
    while (api.transition_phase() !== phase.HOLDING) await next();
    const held = visible();
    const bytes = await pixels(held);
    check(bytes.length && bytes.every((v, i) => v === paper[i % 4]), "hold is not solid paper");
    const swap = run("gpu");
    check(swap.target === held, "presenter changed at swap");
    const warm = { solid: bytes.length / 4, ...await finish(swap) };

    const first = run("gpu");
    const close = await close_reveal(api, transition, origin);
    await first.done;

    check(first.changes.length === 1, `interrupted changes: ${first.changes.length}`);
    const reentry = { firstChanges: first.changes.length, ...close, ...await finish(run("gpu")) };
    check(!viewTransitions, "called startViewTransition");
    return { cold, warm, reentry, viewTransitions };
  } finally {
    transition.dispose();
    document.removeEventListener("folly:transition-started", record);
    document.startViewTransition = native;
  }
}

function observe(gpu) {
  const native = gpu.gpu;
  native.addEventListener?.("uncapturederror", (event) => report(event.error));
  gpu.lost.then(report);

  const pop = native.popErrorScope.bind(native);
  const pending = [];
  native.popErrorScope = () => {
    const result = pop();
    pending.push(result.then((error) => { if (error) report(error); }, report));
    return result;
  };

  return pending;
}

window.burn = async () => {
  // Observe the same native device as the painter, including scoped errors.
  const { gpu } = await open_gpu(backend, { document, persistent: true });
  const pending = observe(gpu);

  canvas.remove();
  const live = await walk();

  const { open_burn_painter } = await import("__REPO__/src/transitions/burn_painter.js");
  const painter = await open_burn_painter(canvas, { document, backend });

  window.sample = async ({ mode, progress, paper, ink }) => {
    painter.draw({
      mode, progress: progress === "clear" ? 1 : progress, paper, ink,
      origin_x: 203, origin_y: 141, view_width: 640, view_height: 400, seed: 0xf3127387,
    });

    if (progress === "clear") painter.clear();

    const { width, height } = canvas;
    const bytes = await pixels(canvas);
    return { width, height, pixels: bytes.toBase64(), png: progress === 0.5 ? canvas.toDataURL() : null };
  };

  window.finish = async () => {
    painter.dispose();

    await gpu.gpu.queue.onSubmittedWorkDone?.();
    await Promise.all(pending);
    await gpu.settled();

    const info = gpu.device.adapterInfo;
    if (gpu.isFallbackAdapter) throw new Error("The painter used a fallback adapter.");

    const renderer = gpu.gl?.getExtension("WEBGL_debug_renderer_info");
    const adapter = gpu.gl ? renderer && gpu.gl.getParameter(renderer.UNMASKED_RENDERER_WEBGL)
      : info && [info.vendor, info.architecture, info.description].join(" ");

    gpu.dispose();
    return { adapter, faults, scopes: pending.length };
  };

  return { kind: painter.kind, live };
};
