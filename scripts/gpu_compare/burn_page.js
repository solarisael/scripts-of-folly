import { open_gpu } from "__REPO__/src/gpu/open_gpu.js";
import { engine } from "__REPO__/src/engine/index.js";
import { TRANSITION_MODE as mode, TRANSITION_PHASE as phase } from "__REPO__/src/engine/abi.generated.js";
import { create_page_transition } from "__REPO__/src/transitions/index.js";
import { create_zone_router } from "__REPO__/src/zones/index.js";

const canvas = document.querySelector("canvas");
const backend = new URL(location.href).searchParams.get("backend");
const faults = [];
const report = (error) => faults.push(error.message ?? String(error));
const next = () => new Promise(requestAnimationFrame);
const { api } = engine(document);
const paper = [247, 239, 222, 255];
const colors = { paper: paper.map(v => v / 255), ink: [0, 0, 0, 1] };
const origin = [0.32, 0.71];
const transition = create_page_transition({ mode: () => "burn", colors: () => colors });
let started, losing = false, viewTransitions = 0;

document.addEventListener("folly:transition-started", event => { started = event.detail; });
const native = document.startViewTransition;
document.startViewTransition = function (...args) {
  viewTransitions++;
  return native.apply(this, args);
};

function check(ok, message) {
  if (!ok) throw new Error(`${backend}: ${message}`);
}

// Brave perturbs getImageData. Read the presented bitmap, not the GPU drawing buffer.
async function pixels(target) {
  const frame = new VideoFrame(target, { timestamp: 0 });

  try {
    const { width, height } = frame.visibleRect;
    const format = { format: "RGBA" };

    check(width === target.width && height === target.height,
      `bitmap ${width}x${height} differs from backing store ${target.width}x${target.height}`);

    const bytes = new Uint8Array(frame.allocationSize(format));
    await frame.copyTo(bytes, format);
    return bytes;
  } finally {
    frame.close();
  }
}

function visible() {
  const targets = [...document.querySelectorAll("canvas")].filter(c =>
    c.checkVisibility({ opacityProperty: true, visibilityProperty: true }));

  check(targets.length === 1, `expected one visible canvas, found ${targets.length}`);

  const bounds = targets[0].getBoundingClientRect();
  check(bounds.x === 0 && bounds.y === 0 && bounds.width === innerWidth && bounds.height === innerHeight,
    "presenter does not cover the viewport");

  return targets[0];
}

async function solid(target, step) {
  const bytes = await pixels(target);

  check(bytes.length && bytes.every((v, i) => v === paper[i % 4]), `${step} is not solid paper`);
  return bytes.length / 4;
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

function run(painter, change) {
  const changes = [];
  started = null;

  const done = transition.run(() => {
    changes.push(api.transition_phase());
    return change?.();
  });

  check(started?.mode === "burn" && started.painter === painter, `expected ${painter}, got ${JSON.stringify(started)}`);
  return { done, target: visible(), changes, painter: started.painter };
}

async function finish(beat) {
  await beat.done;

  check(beat.changes.length === 1 && beat.changes[0] === phase.SWAP_READY, `swap phases: ${beat.changes}`);
  return { painter: beat.painter, changes: beat.changes.length, ...await cleared(beat.target) };
}

async function handover() {
  let gpu, covered;
  const beat = run("soft", async () => {
    gpu = visible();
    covered = await solid(gpu, "cold swap");
  });

  const result = await finish(beat);
  const targets = new Set([beat.target, gpu]);
  const presenter = backend === "webgpu" ? "bitmaprenderer" : "2d";

  check(targets.size === 2, "cold burn did not switch canvases");
  check(beat.target.getContext("2d") && gpu.getContext(presenter), `expected 2d to ${presenter} handover`);
  return { gpu, cold: { ...result, shown: targets.size, solid: covered, presenter } };
}

async function close_reveal() {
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
  return { samples, from, last, solid: await solid(visible(), "reentry hold") };
}

async function partial(target) {
  while (api.transition_phase() === phase.COVERING && api.transition_progress() < 0.3) await next();

  const bytes = await pixels(target);
  let opaque = 0, clear = 0;

  for (let i = 3; i < bytes.length; i += 4) {
    if (bytes[i] === 255) opaque++;
    if (bytes[i] === 0) clear++;
  }

  check(opaque && clear && target === visible() && api.transition_phase() === phase.COVERING,
    `expected partial cover, found ${opaque} opaque and ${clear} clear pixels`);
  return { opaque, clear };
}

function backing(target) {
  const { width, height } = target;

  check(width === innerWidth / 2 && height === innerHeight / 2,
    `backing store ${width}x${height} for viewport ${innerWidth}x${innerHeight}`);
  return [width, height];
}

async function resize() {
  transition.lead(origin);
  const target = visible();
  const before = backing(target);

  await partial(target);
  await window.resizeViewport();
  await next();

  const after = backing(target);
  check(before[0] !== after[0] && before[1] !== after[1], "viewport did not resize");

  const mid = await partial(target);
  while (api.transition_phase() !== phase.HOLDING) await next();

  check(visible() === target, "presenter changed on resize");
  backing(target);

  const covered = await solid(target, "resized hold");
  const result = await finish(run("gpu"));

  backing(target);
  return { before, after, mid, solid: covered, ...result };
}

async function walk() {
  const { cold, gpu } = await handover();
  await transition.warm();
  transition.lead(origin);

  while (api.transition_phase() !== phase.HOLDING) await next();

  const held = visible();
  check(held === gpu, "cold swap did not use the warm GPU presenter");
  const covered = await solid(held, "hold");

  const swap = run("gpu");
  check(swap.target === held, "presenter changed at swap");
  const warm = { solid: covered, ...await finish(swap) };

  const first = run("gpu");
  const close = await close_reveal();
  await first.done;

  check(first.changes.length === 1, `interrupted changes: ${first.changes.length}`);
  const reentry = { firstChanges: first.changes.length, ...close, ...await finish(run("gpu")) };
  const resized = await resize();

  check(!viewTransitions, "called startViewTransition");
  return { cold, warm, reentry, resized, viewTransitions };
}

async function lose(gpu, pending) {
  const beat = run("gpu");
  const mid = await partial(beat.target);

  losing = true;
  if (gpu.gl) gpu.gl.getExtension("WEBGL_lose_context").loseContext();
  else gpu.gpu.destroy();

  // Inspect the veil when loss reaches this lease, before waiting for the run.
  await gpu.lost;
  const hidden = await cleared(beat.target);

  await beat.done;

  check(beat.changes.length === 1 && beat.changes[0] === phase.IDLE, `lost swap phases: ${beat.changes}`);

  let covered;
  const soft = run("soft", async () => { covered = await solid(visible(), "fallback swap"); });
  const fallback = { ...await finish(soft), solid: covered };

  await Promise.all(pending);

  check(!viewTransitions, "called startViewTransition after loss");
  return { mid, ...hidden, changes: beat.changes.length, fallback, faults };
}

function observe(gpu) {
  const native = gpu.gpu;
  native.addEventListener?.("uncapturederror", (event) => report(event.error));
  gpu.lost.then(error => { if (!losing) report(error); });

  const pop = native.popErrorScope.bind(native);
  const pending = [];
  native.popErrorScope = () => {
    const result = pop();
    pending.push(result.then((error) => { if (error) report(error); }, report));
    return result;
  };

  return pending;
}

function identity(gpu) {
  const info = gpu.device.adapterInfo;
  if (gpu.isFallbackAdapter) throw new Error("The painter used a fallback adapter.");

  const renderer = gpu.gl?.getExtension("WEBGL_debug_renderer_info");
  return gpu.gl ? renderer && gpu.gl.getParameter(renderer.UNMASKED_RENDERER_WEBGL)
    : info && [info.vendor, info.architecture, info.description].join(" ");
}

// Two real pages in shadow zones. Both use #title and the same class names
// with different rules, so a leak between the zones shows in the colours.
const schemes = {
  dark: { paper: "#151213", next: "#101a20", ink: "#efe6d2", menu: "#221b16" },
  light: { paper: "#f7efde", next: "#e3ecea", ink: "#221a12", menu: "#eadfc6" },
};
// Neither title has the colour of an ember: the gate counts ember pixels.
const titles = { first: "rgb(104, 152, 214)", second: "rgb(96, 190, 178)" };

function room_css(title, paper) {
  return `main { display: block; min-height: 2600px; padding: 96px 0 0 300px; background: ${paper}; }
#title { margin: 0 0 32px; font: 64px/1.1 Georgia, serif; color: ${title}; }
.copy { max-width: 300px; margin: 0 0 22px; }`;
}

const copy = (name) => Array.from({ length: 14 }, (_, i) =>
  `<p class="copy">${name} ${i + 1}. The seam holds where the gold was laid, and the room keeps its own light.</p>`).join("");

// Load the painter late, as the controller does: the cold burn needs the
// time before it opens.
const load_painter = () => import("__REPO__/src/transitions/burn_painter.js");

let through;

window.through_open = async (scheme, pigment) => {
  const { open_burn_painter } = await load_painter();
  const { paper, next, ink, menu } = schemes[scheme];
  const hooks = [], starts = [], fetched = [];

  document.documentElement.style.colorScheme = scheme;
  document.body.style.cssText = `margin:0;background:${paper};color:${ink};font:18px/1.6 Georgia,serif`;

  const style = document.createElement("style");
  style.textContent = room_css(titles.first, paper);

  const nav = document.createElement("nav");
  nav.textContent = "Menu";
  nav.style.cssText = `position:fixed;inset:0 auto 0 0;width:220px;padding:24px;box-sizing:border-box;z-index:60;background:${menu}`;

  const main = document.createElement("main");
  main.innerHTML = `<h1 id="title">The Gilded Seam</h1>${copy("First room")}`;

  document.head.append(style);
  document.body.append(nav, main);

  const fetch = (url) => {
    fetched.push(new URL(url).pathname);

    return Promise.resolve(new Response(
      `<!doctype html><title>Second room</title><style>${room_css(titles.second, next)}</style>` +
      `<main><h1 id="title">The Quiet Kiln</h1>${copy("Second room")}</main>`,
      { headers: { "Content-Type": "text/html" } },
    ));
  };

  const hook = name => ({ id }) => hooks.push(`${name} ${id}`);
  const router = create_zone_router({
    isolation: "shadow", mode: () => "burn", fetch,
    transition: {
      through_ms: 4000,
      ...(pigment && { colors: () => ({
        paper: [...[1, 3, 5].map(i => parseInt(paper.slice(i, i + 2), 16) / 255), 1],
        ink: pigment, ember: "ink",
      }) }),
      // The default painter selects its own backend. This run tests one.
      async open_burn_painter(target, { signal }) {
        const painter = await open_burn_painter(target, { document, backend, signal });
        through.backend = painter.kind;

        return painter;
      },
      on_transition_start: detail => starts.push(detail),
      // The menu burns with the page. It is at the origin of the viewport.
      burn_chrome(frame) { nav.style.clipPath = frame ? frame.clip() : ""; },
    },
    // A mark on the root proves that a return made no new nodes.
    mount({ id, root }) { root.mark = `mounted ${id}`; hooks.push(`mount ${id}`); },
    on_enter: hook("enter"), on_occlude: hook("occlude"), on_resume: hook("resume"), on_evict: hook("evict"),
  });

  check(router, "the zone router did not start");
  through = { router, nav, style, hooks, starts, fetched, backend: null };

  // A router warms the GPU painter when the page is idle. Do not wait.
  await router.warm_transition();

  return through_state();
};

function through_state() {
  const { nav, hooks, starts, fetched, backend } = through;
  const shown = [...document.querySelectorAll("canvas")].filter(c => c.style.display === "block");

  const zones = [...document.querySelectorAll("[data-folly-zone]")].map((host) => {
    const style = getComputedStyle(host);
    const root = host.shadowRoot.querySelector("main");
    const title = host.shadowRoot.getElementById("title");

    return {
      state: host.getAttribute("data-folly-zone"), title: title.textContent, color: getComputedStyle(title).color,
      paper: getComputedStyle(root).backgroundColor, mark: root.mark,
      z: style.zIndex, position: style.position, visibility: style.contentVisibility, contain: style.contain,
      inert: host.inert, hidden: host.getAttribute("aria-hidden"), clip: host.style.clipPath.slice(0, 16),
      rendered: root.checkVisibility({ contentVisibilityAuto: true }), sheets: host.shadowRoot.adoptedStyleSheets.length,
    };
  });

  return {
    zones, hooks: [...hooks], starts: [...starts], fetched: [...fetched], painter: started?.painter, backend,
    phase: api.transition_phase(), mode: api.transition_mode(), progress: api.transition_progress(),
    light_titles: document.querySelectorAll("#title").length, mains: document.querySelectorAll("main").length,
    canvas: shown.map(c => getComputedStyle(c).zIndex), menu: nav.style.clipPath.slice(0, 16),
    path: location.pathname, title: document.title, scroll: scrollY,
  };
}

// Resolves in the frame where the burn first passes `progress`.
async function burning(progress) {
  let frames = 0;

  while (api.transition_phase() === phase.REVEALING && api.transition_progress() < progress) {
    frames++;
    await next();
  }

  return { ...through_state(), frames };
}

window.through_go = async (progress) => {
  scrollTo(0, 400);
  check(await through.router.navigate("room-b", [0.75, 0.5]), "the navigation was refused");

  // The burn starts one microtask after the navigation settles.
  await Promise.resolve();
  check(api.transition_phase() === phase.REVEALING, "the navigation started no burn");

  return burning(progress);
};

window.through_back = async (progress) => {
  const popped = new Promise(resolve => addEventListener("popstate", resolve, { once: true }));
  history.back();
  await popped;

  // The listener of the router already ran: the old room is live again.
  const at_pop = through_state();
  await Promise.resolve();

  return { at_pop, ...await burning(progress) };
};

window.through_settle = async () => {
  while (api.transition_phase() !== phase.IDLE) await next();
  await next();

  return through_state();
};

window.through_close = () => {
  const { router, nav, style } = through;

  router.dispose();

  for (const node of [nav, style, ...document.querySelectorAll("main")]) node.remove();

  document.body.style.cssText = "";
  through = null;
};

window.burn = async () => {
  // Observe the same native device as the painter, including scoped errors.
  const { gpu } = await open_gpu(backend, { document, persistent: true });
  const pending = observe(gpu);

  canvas.remove();
  const live = await walk();

  const { open_burn_painter } = await load_painter();
  const painter = await open_burn_painter(canvas, { document, backend });

  window.sample = async ({ progress, ...frame }) => {
    painter.draw({ ...frame, progress: progress === "clear" ? 1 : progress, seed: 0xf3127387 });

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

    return { adapter: identity(gpu), faults, scopes: pending.length };
  };

  window.lose = async () => {
    try { return await lose(gpu, pending); }
    finally {
      transition.dispose();
      gpu.dispose();
      document.startViewTransition = native;
    }
  };

  return { kind: painter.kind, live };
};
