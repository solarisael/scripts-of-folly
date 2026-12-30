import { afterEach, expect, test } from "bun:test";
import { ZONE_STATE } from "../../src/engine/abi.generated.js";
import { engine } from "../../src/engine/index.js";
import { install_gpu_effects } from "../../src/gpu/runtime.js";
import { create_zone_preparer, create_zone_router, ZONE_RING } from "../../src/zones/index.js";
import { freeze_zone } from "../../src/zones/park.js";
import { scene_for } from "../../src/scene/index.js";
import { gpu_lifecycle } from "../../src/gpu/admission.js";
import { shared_gpu } from "../../src/gpu/shared.js";
import {
  create_shader_transition,
  warm_shader_transitions,
} from "../../src/pretext/shader_transition.js";
import { fake_leg } from "./fake_leg.js";

// Bun has no DOM. The runtime finds effect names on HTMLElement instances and
// observes the page through MutationObserver; each test lends both.
const LENT_GLOBALS = ["HTMLElement", "MutationObserver"];
const own_globals = new Map(
  LENT_GLOBALS.map((name) => [name, globalThis[name]]),
);
afterEach(() => {
  for (const [name, value] of own_globals) {
    if (value === undefined) delete globalThis[name];
    else globalThis[name] = value;
  }
});

const STYLE = {
  display: "block",
  visibility: "visible",
  opacity: "1",
  overflow: "visible",
  overflowX: "visible",
  overflowY: "visible",
  position: "relative",
  color: "rgb(255, 255, 255)",
  fontSize: "16px",
  getPropertyValue: () => "",
};
const SIMPLE_SELECTOR =
  /^([a-z0-9]*)(?:\.([\w-]+))?(?:\[([\w-]+)\])?(?::not\(\.([\w-]+)\))?$/u;

function matches_one(element, selector) {
  if (selector === "*") return true;

  const [, tag, class_name, attribute, not_class] =
    SIMPLE_SELECTOR.exec(selector);

  return (
    (!tag || element.localName === tag) &&
    (!class_name || element.classList.includes(class_name)) &&
    (!attribute || element.hasAttribute(attribute)) &&
    (!not_class || !element.classList.includes(not_class))
  );
}

// A page with one panel effect, which captures no text. `layout_reads`
// counts each read of style or layout.
function make_page({ reduced_motion = false } = {}) {
  const frames = new Map();
  const view_listeners = new Map();
  const document_listeners = new Map();
  const listen = (listeners, name, listener) =>
    listeners.set(name, [...(listeners.get(name) ?? []), listener]);
  const unlisten = (listeners, name, listener) =>
    listeners.set(name, listeners.get(name).filter((value) => value !== listener));
  const timers = new Map();
  const data_key = (name) =>
    name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
  const context = {
    clearRect() {},
    drawImage() {},
    fillRect() {},
    fillText(text) {
      page.paints++;
      (this.runs ??= []).push(text);
    },
    measureText: () => ({ fontBoundingBoxAscent: 10 }),
    scale() {},
    getImageData: () => ({ data: page.accent ?? [255, 255, 255, 255] }),
  };
  const page = {
    leg: fake_leg(),
    clock: 0,
    frames,
    layout_reads: 0,
    paints: 0,
    scans: 0,
    opened: 0,
    timers,
    settled: 0,
    mutation_callbacks: [],
  };

  class FakeElement {
    constructor(tag) {
      this.nodeType = 1;
      this.localName = tag;
      this.ownerDocument = page.document;
      this.parentElement = null;
      this.children = [];
      this.attributes = new Map();
      this.classList = [];
      this.dataset = {};
      this.style = {};
      this.rect = { left: 20, top: 40, width: 300, height: 60 };

      if (tag === "canvas") {
        this.width = 300;
        this.height = 150;
      }
    }
    get parentNode() {
      return this.parentElement;
    }
    get className() {
      return this.classList.join(" ");
    }
    set className(value) {
      this.setAttribute("class", value);
      this.classList = String(value).split(/\s+/u).filter(Boolean);
    }
    get clientWidth() {
      page.layout_reads += 1;

      return this.rect.width;
    }
    get clientHeight() {
      page.layout_reads += 1;

      return this.rect.height;
    }
    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));

      if (name.startsWith("data-")) this.dataset[data_key(name)] = String(value);
    }
    hasAttribute(name) {
      return this.attributes.has(name);
    }
    removeAttribute(name) {
      this.attributes.delete(name);

      if (name.startsWith("data-")) delete this.dataset[data_key(name)];
    }
    append(...nodes) {
      for (const node of nodes) {
        node.remove();
        node.parentElement = this;
        this.children.push(node);
      }
    }
    remove() {
      const siblings = this.parentElement?.children;
      siblings?.splice(siblings.indexOf(this), 1);
      this.parentElement = null;
    }
    contains(node) {
      for (let current = node; current; current = current.parentElement)
        if (current === this) return true;

      return false;
    }
    querySelectorAll(selector) {
      if (this === page.document.documentElement) page.scans++;

      return this.children.flatMap((child) => [
        ...(child.matches(selector) ? [child] : []),
        ...child.querySelectorAll(selector),
      ]);
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
    matches(selector) {
      return selector.split(",").some((part) => matches_one(this, part.trim()));
    }
    closest(selector) {
      for (let current = this; current; current = current.parentElement)
        if (current.matches(selector)) return current;

      return null;
    }
    compareDocumentPosition(other) {
      const order = page.document.documentElement.querySelectorAll("*");

      return order.indexOf(this) < order.indexOf(other) ? 4 : 2;
    }
    getBoundingClientRect() {
      page.layout_reads += 1;
      const { left, top, width, height } = this.rect;

      return {
        left,
        top,
        width,
        height,
        x: left,
        y: top,
        right: left + width,
        bottom: top + height,
      };
    }
    getContext() {
      return this.context ??= Object.create(context);
    }
  }
  globalThis.HTMLElement = FakeElement;
  globalThis.MutationObserver = class {
    constructor(callback) {
      this.callback = callback;
      page.mutation_callbacks.push(callback);
    }
    observe() {}
    disconnect() {
      page.mutation_callbacks.splice(page.mutation_callbacks.indexOf(this.callback), 1);
    }
  };

  let next_frame = 0;
  let dispatching_resize = false;
  const motion = new EventTarget();
  motion.matches = reduced_motion;
  page.change_motion = (matches) => {
    motion.matches = matches;
    motion.dispatchEvent(new Event("change"));
  };
  const view = {
    devicePixelRatio: 1,
    innerWidth: 800,
    innerHeight: 600,
    performance: { now: () => page.clock },
    // Admission tasks are independent of the manual hold and retry clock.
    scheduler: { postTask: (task) => new Promise((resolve) => setTimeout(resolve, 0)).then(task) },
    NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    CustomEvent: class {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    getComputedStyle() {
      page.layout_reads += 1;

      return STYLE;
    },
    matchMedia: () => motion,
    requestAnimationFrame(callback) {
      frames.set((next_frame += 1), callback);

      return next_frame;
    },
    cancelAnimationFrame: (id) => frames.delete(id),
    setTimeout(callback, delay) {
      timers.set(++next_frame, { callback, delay, resize: dispatching_resize });

      return next_frame;
    },
    clearTimeout: (id) => timers.delete(id),
    addEventListener: (name, listener) =>
      listen(view_listeners, name, listener),
    removeEventListener: (name, listener) =>
      unlisten(view_listeners, name, listener),
  };
  page.document = {
    nodeType: 9,
    visibilityState: "visible",
    defaultView: view,
    createElement: (tag) => new FakeElement(tag),
    querySelectorAll: (selector) => page.document.body.querySelectorAll(selector),
    createRange: () => ({
      selectNodeContents(node) { this.node = node; },
      getClientRects: () => [],
      getBoundingClientRect() { return this.node.getBoundingClientRect(); },
    }),
    createTreeWalker: () => ({ nextNode: () => null }),
    addEventListener: (name, listener) =>
      listen(document_listeners, name, listener),
    removeEventListener: (name, listener) =>
      unlisten(document_listeners, name, listener),
    dispatchEvent(event) {
      if (event.type === "folly:gpu-settled") page.settled += 1;

      for (const listener of document_listeners.get(event.type) ?? [])
        listener(event);

      return true;
    },
  };
  const html = new FakeElement("html");
  const body = new FakeElement("body");
  const panel = new FakeElement("div");
  panel.setAttribute("data-text-fx", "skill_popup");
  html.append(body);
  body.append(panel);
  page.document.documentElement = html;
  page.document.body = body;
  page.panel = panel;
  page.text = { nodeType: 3, parentElement: panel, nodeValue: "0" };

  page.run_frame = () => {
    page.clock += 1000 / 60;
    const waiting = [...frames.values()];
    frames.clear();
    for (const callback of waiting) callback(page.clock);
  };
  // Lets the work of the runtime finish: the fake gpu answers in microtasks.
  page.idle = async () => {
    for (let turn = 0; turn < 5; turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  };
  page.change_text = () => {
    page.text.nodeValue = String(Number(page.text.nodeValue) + 1);
    for (const callback of page.mutation_callbacks)
      callback([{ type: "characterData", target: page.text }]);
  };
  page.scroll = () => {
    for (const listener of view_listeners.get("scroll") ?? []) listener();
  };
  page.resize = () => {
    dispatching_resize = true;
    for (const listener of view_listeners.get("resize") ?? []) listener();
    dispatching_resize = false;
  };
  page.advance = (delay) => {
    for (const [id, timer] of [...timers]) {
      if (timer.delay !== delay) continue;

      timers.delete(id);
      timer.callback();
    }
  };
  page.settle_resize = () => {
    for (const [id, timer] of timers) {
      if (!timer.resize) continue;

      timers.delete(id);
      timer.callback();
    }
  };
  page.visibility = (visibilityState) => {
    page.document.visibilityState = visibilityState;
    page.document.dispatchEvent({ type: "visibilitychange" });
  };
  page.install = (root = page.document) =>
    install_gpu_effects({
      root,
      open_gpu: async () => {
        page.opened++;
        return page.leg.opened;
      },
    });

  return page;
}

test("a rapid second park retains the last presented panel until replacement", async () => {
  const page = make_page({ reduced_motion: true });
  const { panel, document: { body } } = page;
  const first = page.install();
  await page.idle();
  page.run_frame();
  await page.idle();

  const canvas = panel.querySelector(".folly-gpu-presenter");
  const reads = page.layout_reads;
  const cancelled = freeze_zone(body);
  cancelled.dispose();
  expect(canvas.parentElement).toBe(panel);
  expect(panel.getAttribute("data-folly-gpu-panel")).toBe("ready");

  const parked = freeze_zone(body);
  expect(parked.bytes).toBe(canvas.width * canvas.height * 4);
  expect(page.layout_reads).toBe(reads);
  first.dispose();
  parked.restore();
  const interrupted = page.install();
  expect(canvas.getAttribute("data-zone-frozen")).toBe("text");
  expect(panel.getAttribute("data-folly-gpu-panel")).toBe("frozen");

  const again = freeze_zone(body);
  interrupted.dispose();
  parked.dispose();
  again.restore();
  expect(panel.querySelector(".folly-gpu-presenter")).toBe(canvas);

  const resumed = page.install();
  await page.idle();
  page.run_frame();
  await page.idle();

  expect(panel.getAttribute("data-folly-gpu-panel")).toBe("ready");
  expect(panel.querySelectorAll(".folly-gpu-presenter")).toHaveLength(1);
  expect(canvas.parentElement).toBeNull();
  again.dispose();
  resumed.dispose();
  expect(panel.hasAttribute("data-folly-gpu-panel")).toBe(false);
});

test("a recalled panel with no effect falls back to native ink", async () => {
  const page = make_page({ reduced_motion: true });
  const first = page.install();
  await page.idle();
  page.run_frame();
  await page.idle();

  const parked = freeze_zone(page.document.body);
  first.dispose();
  parked.restore();
  page.panel.removeAttribute("data-text-fx");
  const resumed = page.install();
  await page.idle();

  expect(page.panel.hasAttribute("data-folly-gpu-panel")).toBe(false);
  expect(page.panel.querySelector(".folly-gpu-presenter")).toBeNull();
  resumed.dispose();
  parked.dispose();
});

test("history remount restores native ink before asynchronous GPU boot", () => {
  const page = make_page();
  const host = page.panel;
  host.setAttribute("data-folly-window-state", "live");
  host.setAttribute("data-folly-window", "poem");
  const style = new Map([["--folly_window_inset_x", "4px"], ["--folly_window_inset_y", "3px"], ["color", "red"]]);
  host.style.removeProperty = (key) => style.delete(key);
  host.setAttribute("data-folly-gpu-text", "ready");
  host.setAttribute("data-folly-gpu-panel", "ready");
  for (const name of ["folly-window-canvas", "folly-gpu-presenter", "folly-gpu-canvas"]) {
    const canvas = page.document.createElement("canvas");
    canvas.className = name;
    host.append(canvas);
  }

  const runtime = page.install();
  expect(host.hasAttribute("data-folly-window-state")).toBe(false);
  expect(host.hasAttribute("data-folly-window")).toBe(false);
  expect([...style]).toEqual([["color", "red"]]);
  expect(host.querySelector(".folly-gpu-canvas")).toBeNull();
  expect(host.hasAttribute("data-folly-gpu-text")).toBe(false);
  expect(host.hasAttribute("data-folly-gpu-panel")).toBe(false);
  expect(host.querySelector(".folly-window-canvas, .folly-gpu-presenter")).toBeNull();
  runtime.dispose();
});

test("closed details retain summary ink and wait to capture the body until open", async () => {
  const page = make_page({ reduced_motion: true });
  const details = page.document.createElement("details");
  const summary = page.document.createElement("summary");
  summary.setAttribute("data-text-fx", "skill_popup");
  details.append(summary, page.panel);
  page.document.body.append(details);
  const runtime = page.install();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(summary.getAttribute("data-folly-gpu-panel")).toBe("ready");
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBeNull();
  expect(page.leg.record.textures).toHaveLength(1);

  details.setAttribute("open", "");
  for (const notify of page.mutation_callbacks)
    notify([{ type: "attributes", target: details, attributeName: "open", oldValue: null }]);
  page.clock = 1000;
  page.run_frame();
  await page.idle();
  page.clock = 1100;
  page.run_frame();
  await page.idle();
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBe("ready");
  runtime.dispose();
});

test("a burst of 10 mutations in one frame gives 1 capture pass", async () => {
  const page = make_page();
  const runtime = page.install();
  await page.idle();
  expect(page.leg.record.textures).toHaveLength(1);
  expect(page.settled).toBe(1);

  // Ten changes of the text, each in its own task, and a Pretext layout,
  // all before the next animation frame.
  for (let index = 0; index < 10; index += 1) {
    page.change_text();

    if (index === 4) {
      page.document.dispatchEvent(
        new page.document.defaultView.CustomEvent("folly:pretext-layout", {
          detail: { element: page.panel },
        }),
      );
    }
    await page.idle();
  }
  expect(page.leg.record.textures).toHaveLength(1);

  page.run_frame();
  await page.idle();
  expect(page.leg.record.textures).toHaveLength(2);
  expect(page.settled).toBe(2);
  runtime.dispose();
});

test("a scroll reads no layout and asks for one frame", async () => {
  const page = make_page({ reduced_motion: true });
  const runtime = page.install();
  await page.idle();
  // The first frame draws the panel. With reduced motion the loop then stops.
  page.run_frame();
  await page.idle();
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBe("ready");
  expect(page.frames.size).toBe(0);

  page.clock = 1000;
  page.layout_reads = 0;
  page.scroll();
  page.scroll();
  expect(page.layout_reads).toBe(0);
  expect(page.frames.size).toBe(1);

  page.run_frame();
  await page.idle();
  expect(page.layout_reads).toBeGreaterThan(0);
  expect(page.leg.record.passes).toHaveLength(1);
  runtime.dispose();
});

test("local edits coalesce without discovery; a structural edit upgrades the same pass", async () => {
  const page = make_page();
  const runtime = page.install();
  await page.idle();
  expect(page.scans).toBe(1);
  page.change_text();
  page.change_text();
  expect(page.frames.size).toBe(1);
  page.run_frame();
  await page.idle();
  expect(page.scans).toBe(1);
  expect(page.leg.record.textures).toHaveLength(2);

  const added = page.document.createElement("div");
  added.setAttribute("data-text-fx", "skill_popup");
  page.document.body.append(added);
  page.change_text();
  for (const callback of page.mutation_callbacks) callback([{
    type: "childList", target: page.document.body, addedNodes: [added], removedNodes: [],
  }]);
  expect(page.frames.size).toBe(1);
  page.run_frame();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(page.scans).toBe(2);
  expect(page.leg.record.textures).toHaveLength(4);
  expect(added.getAttribute("data-folly-gpu-panel")).toBe("ready");
  expect(page.frames.size).toBe(0);
  runtime.dispose();
});

test("a page replacement releases the old panel without recapturing the surviving one", async () => {
  const page = make_page({ reduced_motion: true });
  const body = page.document.body;
  const shell = page.document.createElement("main");
  const old_panel = page.document.createElement("div");
  old_panel.setAttribute("data-text-fx", "skill_popup");
  shell.append(old_panel);
  body.append(shell);
  const runtime = page.install();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(old_panel.getAttribute("data-folly-gpu-panel")).toBe("ready");

  const next = page.document.createElement("main");
  const new_panel = page.document.createElement("div");
  new_panel.setAttribute("data-text-fx", "skill_popup");
  next.append(new_panel);
  shell.remove();
  body.append(next);
  for (const notify of page.mutation_callbacks) notify([{
    type: "childList", target: body, addedNodes: [next], removedNodes: [shell],
  }]);
  page.document.dispatchEvent(new Event("astro:after-swap"));
  page.run_frame();
  await page.idle();
  page.run_frame();
  await page.idle();

  expect(old_panel.children).toHaveLength(0);
  expect(old_panel.getAttribute("data-folly-gpu-panel")).toBeNull();
  expect(new_panel.getAttribute("data-folly-gpu-panel")).toBe("ready");
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBe("ready");
  expect(page.leg.record.textures).toHaveLength(3);
  expect(page.opened).toBe(1);
  runtime.dispose();
});

test("leaving a sentence during upload releases the late shader texture", async () => {
  const { document, panel, leg } = make_page();
  const warmed = await warm_shader_transitions(document, {
    open_gpu: async () => leg.opened,
  });
  expect(warmed).toBe(true);

  const gpu = leg.opened.gpu;
  const entered = Promise.withResolvers();
  const upload = Promise.withResolvers();
  gpu.settled = () => {
    entered.resolve();

    return upload.promise;
  };

  let releases = 0;
  const create_texture = gpu.device.createTexture;
  gpu.device.createTexture = (descriptor) => {
    const texture = create_texture(descriptor);
    texture.dispose = () => releases++;

    return texture;
  };

  const route = new AbortController();
  const fragment = document.createElement("span");
  fragment.style = {
    getPropertyValue: () => "",
    getPropertyPriority: () => "",
    removeProperty() {},
  };
  panel.append(fragment);
  panel.isConnected = true;
  const shader = create_shader_transition(panel, { signal: route.signal });
  const playing = shader.play([fragment], {
    phase: "out", effect: "dust", duration: 520, stagger: 0, multiplier: 1,
  });
  await entered.promise;
  route.abort();
  upload.resolve();

  expect(await playing).toBe(false);
  expect(releases).toBe(1);
});

function add_text(page, ink, parent = page.document.body) {
  const target = page.document.createElement("p");
  const fragment = page.document.createElement("span");
  fragment.className = "sol__pretext_fragment";
  fragment.textContent = ink;
  target.setAttribute("data-text-fx", "chroma");
  target.append(fragment);
  parent.append(target);

  return target;
}

const ready = (target) => target.getAttribute("data-folly-gpu-text");
const presenter = (target) => target.querySelector(".folly-gpu-presenter");

for (const [effect, padding] of [["chroma", 8], ["rift", 64]]) {
  test(`${effect} pre-rolls one viewport plus its halo but only presents on screen`, async () => {
    const page = make_page({ reduced_motion: true });
    page.panel.remove();
    const target = add_text(page, "below");
    target.setAttribute("data-text-fx", effect);
    target.rect.top = 1200 + padding;
    const runtime = page.install();
    await page.idle();
    expect(page.settled).toBe(1);
    expect(page.opened).toBe(0);
    expect(page.paints).toBe(0);
    expect(presenter(target)).toBeNull();
    expect(page.frames.size).toBe(0);

    page.scroll();
    page.run_frame();
    await page.idle();
    expect(page.opened).toBe(0);
    expect(page.settled).toBe(1);

    target.rect.top -= 0.5;
    page.layout_reads = 0;
    page.scroll();
    page.scroll();
    expect(page.layout_reads).toBe(0);
    expect(page.frames.size).toBe(1);
    page.run_frame();
    await page.idle();
    expect(page.opened).toBe(1);
    expect(page.paints).toBe(1);
    page.run_frame();
    await page.idle();
    expect(ready(target)).toBeNull();
    expect(page.leg.record.passes).toHaveLength(0);
    expect(page.settled).toBe(1);

    target.rect.top = 600 + padding - 0.5;
    page.scroll();
    page.run_frame();
    await page.idle();
    expect(ready(target)).toBe("ready");
    const canvas = presenter(target);

    target.rect.top += 1;
    page.scroll();
    page.run_frame();
    await page.idle();
    expect(ready(target)).toBeNull();
    target.rect.top -= 1;
    page.scroll();
    page.run_frame();
    await page.idle();
    expect(ready(target)).toBe("ready");
    expect(presenter(target)).toBe(canvas);
    expect(page.paints).toBe(1);
    expect(page.leg.record.textures).toHaveLength(1);
    runtime.dispose();
  });
}

test("near-only installs settle native ink before admission without a second notification", async () => {
  const page = make_page({ reduced_motion: true });
  page.panel.remove();
  const target = add_text(page, "soon");
  target.rect.top = 800;
  const opening = Promise.withResolvers();
  const runtime = install_gpu_effects({
    root: page.document,
    open_gpu() {
      page.opened++;

      return opening.promise;
    },
  });
  await page.idle();
  expect(page.settled).toBe(1);
  expect(page.opened).toBe(0);
  page.run_frame();
  await page.idle();
  expect(page.opened).toBe(1);
  expect(ready(target)).toBeNull();

  opening.resolve(page.leg.opened);
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(page.settled).toBe(1);
  expect(presenter(target).style.visibility).toBe("hidden");
  expect(page.leg.record.passes).toHaveLength(0);
  runtime.dispose();
});

test("visible ink goes first; pre-roll extends vertically but not sideways", async () => {
  const page = make_page({ reduced_motion: true });
  page.panel.remove();
  const visible = add_text(page, "visible");
  const above = add_text(page, "above");
  const below = add_text(page, "below");
  const side = add_text(page, "side");
  above.rect.top = -650;
  below.rect.top = 850;
  side.rect.left = 808;
  const uploads = [];
  page.leg.opened.gpu.gpu.queue.copyExternalImageToTexture = ({ source }) => {
    uploads.push(...source.getContext("2d").runs);
  };

  const runtime = page.install();
  await page.idle();
  expect(uploads).toEqual(["visible"]);
  expect(page.settled).toBe(1);
  page.run_frame();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(ready(visible)).toBe("ready");
  expect(ready(above)).toBeNull();
  expect(ready(below)).toBeNull();
  expect(presenter(side)).toBeNull();
  expect(uploads.slice(1).sort()).toEqual(["above", "below"]);
  expect(page.settled).toBe(1);
  runtime.dispose();
});

test("scroll during a speculative upload prioritizes new visible ink over the remaining queue", async () => {
  const page = make_page({ reduced_motion: true });
  page.panel.remove();
  add_text(page, "waiting").rect.top = 800;
  add_text(page, "preparing").rect.top = 850;
  const entrant = add_text(page, "enters");
  entrant.rect.top = 1600;
  const uploads = [];
  const upload = Promise.withResolvers();
  const gpu = page.leg.opened.gpu;
  gpu.gpu.queue.copyExternalImageToTexture = ({ source }) => {
    uploads.push(...source.getContext("2d").runs);
  };
  gpu.settled = () => upload.promise;

  const runtime = page.install();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(uploads).toEqual(["preparing"]);

  entrant.rect.top = 40;
  page.scroll();
  page.run_frame();
  upload.resolve();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(uploads).toEqual(["preparing", "enters"]);

  page.run_frame();
  await page.idle();
  expect(ready(entrant)).toBe("ready");
  expect(uploads).toEqual(["preparing", "enters", "waiting"]);
  expect(page.settled).toBe(1);
  runtime.dispose();
});

test("an intersection is only a wake-up: clipping, page visibility and disposal still apply", async () => {
  const page = make_page({ reduced_motion: true });
  page.panel.remove();
  const container = page.document.createElement("div");
  page.document.body.append(container);
  const target = add_text(page, "clipped", container);
  target.rect.top = 110;
  const view = page.document.defaultView;
  view.getComputedStyle = (node) => node === container ? { ...STYLE, overflow: "hidden" } : STYLE;
  let notify;
  view.IntersectionObserver = class {
    constructor(callback) {
      notify = () => callback([{ target, isIntersecting: true }]);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };

  const runtime = page.install();
  await page.idle();
  notify();
  page.run_frame();
  await page.idle();
  expect(page.opened).toBe(0);
  page.visibility("hidden");
  container.rect.height = 100;
  notify();
  await runtime.refresh();
  expect(page.frames.size).toBe(0);
  expect(page.opened).toBe(0);

  container.rect.height = 60;
  page.visibility("visible");
  page.run_frame();
  await page.idle();
  expect(page.opened).toBe(0);

  container.rect.height = 100;
  notify();
  page.run_frame();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(ready(target)).toBe("ready");
  runtime.dispose();
  notify();
  expect(page.frames.size).toBe(0);
});

function ink_page() {
  const page = make_page();
  page.panel.remove();
  page.document.documentElement.setAttribute("data-site-fps", "display");
  return page;
}

async function ink_tick(page) {
  page.clock += 80;
  page.run_frame();
  await page.idle();
}

async function finish_ink(page) {
  for (let tick = 0; tick < 10 && page.frames.size; tick++) await ink_tick(page);
  expect(page.frames.size).toBe(0);
}

function add_sequence(page) {
  const target = add_text(page, "ordered");
  target.removeAttribute("data-text-fx");
  target.setAttribute("data-text-fx-sequence", "rainbow>chroma");
  target.dispatchEvent = (event) => page.document.dispatchEvent(event);
  return target;
}

test("nested static text wakes from its own native ink and stops at full color", async () => {
  const page = ink_page();
  const owner = add_text(page, "outer");
  const child = add_text(page, "inner", owner);
  owner.rect.top = 270;
  child.rect.width = 120;
  const uploads = [];
  page.leg.opened.gpu.gpu.queue.copyExternalImageToTexture = ({ source }) => {
    uploads.push(source.getContext("2d").runs);
  };

  const runtime = page.install();
  await page.idle();
  expect(uploads).toEqual([["inner"], ["outer"]]);
  expect(ready(child)).toBeNull();
  expect(ready(owner)).toBeNull();

  const { passes } = page.leg.record;
  await finish_ink(page);

  expect(ready(child)).toBe("ready");
  expect(ready(owner)).toBe("ready");
  expect(passes[0].draws.map((draw) => draw.awake)).toEqual([0, 0]);
  // Identify the narrow child by its pixels, independently of atlas order.
  const [inner, outer] = passes[1].draws.toSorted((a, b) => a.rect[2] - b.rect[2]);
  expect(inner.rect[2]).toBeLessThan(outer.rect[2]);
  expect(inner.awake).toBeGreaterThan(outer.awake);
  const amounts = passes.flatMap((pass) => pass.draws.map((draw) => draw.awake));
  expect(amounts.some((amount) => amount > 0 && amount < 1)).toBe(true);
  expect(amounts.filter((amount) => amount === 1)).toHaveLength(2);
  runtime.dispose();
});

test("a sequence draws only native ink at zero, then mixes its finished image and releases both targets", async () => {
  const page = ink_page();
  const target = add_sequence(page);
  const { passes, targets } = page.leg.record;
  const runtime = page.install();
  await page.idle();
  await ink_tick(page);
  expect(ready(target)).toBe("ready");
  expect(targets).toHaveLength(0);
  expect(passes).toHaveLength(1);
  const first = passes[0].draws[0];
  expect(first.awake).toBe(0);
  expect(first.image).toBe(first.glyph);
  expect(first.letters[0]).toBeGreaterThan(0);
  expect(first.letters[2] + 2 * first.letters[0]).toBe(first.rect[2]);

  await ink_tick(page);
  expect(targets).toHaveLength(2);
  const mix = passes.at(-1).draws[0];
  expect(mix.awake).toBeGreaterThan(0);
  expect(mix.awake).toBeLessThan(1);
  expect(mix.glyph).toBe(first.glyph);
  expect(mix.image).toBe(targets[1].color);
  expect(mix.letters).toEqual(first.letters);
  expect(targets.map((image) => image.releases)).toEqual([0, 0]);

  await finish_ink(page);
  expect(passes.at(-1).draws[0].awake).toBe(1);
  expect(targets.map((image) => image.releases)).toEqual([1, 1]);
  runtime.dispose();
  expect(targets.map((image) => image.releases)).toEqual([1, 1]);
});

test("revoking a terminal submission retries the unpainted static tile without restarting its bloom", async () => {
  const page = ink_page();
  const target = add_sequence(page);
  const { passes, targets } = page.leg.record;
  const runtime = page.install();
  await page.idle();
  const copies = [];
  const amount = () => passes.at(-1).draws[0].awake;
  presenter(target).getContext("2d").drawImage = () => copies.push(amount());

  // Revoke just the in-flight text token after encoding the terminal tick.
  // Keep the presenter and issue no dirty request to help the retry.
  const { api } = engine(page.document);
  let interrupted = false;
  page.leg.opened.gpu.settled = async () => {
    if (!interrupted && amount() === 1) {
      interrupted = true;
      api.frame_reset_motion();
    }
  };
  for (let tick = 0; tick < 10 && !interrupted; tick++) await ink_tick(page);
  expect(interrupted).toBe(true);
  expect(ready(target)).toBe("ready");
  expect(copies.at(-1)).toBeGreaterThan(0);
  expect(copies.at(-1)).toBeLessThan(1);
  expect(targets.map((image) => image.releases)).toEqual([0, 0]);
  expect(page.frames.size).toBe(1);

  await ink_tick(page);
  expect(copies.at(-1)).toBe(1);
  expect(targets.map((image) => image.releases)).toEqual([1, 1]);
  expect(page.frames.size).toBe(0);
  runtime.dispose();
});

test("scrolling away mid-bloom restores native text and re-entry starts again at zero", async () => {
  const page = ink_page();
  const target = add_sequence(page);
  target.rect.top = 850;
  const { passes, targets } = page.leg.record;
  const runtime = page.install();
  await page.idle();
  await finish_ink(page);
  expect(passes).toHaveLength(0);
  const canvas = presenter(target);
  expect(canvas.style.visibility).toBe("hidden");

  target.rect.top = 120;
  page.scroll();
  await ink_tick(page);
  expect(passes.at(-1).draws[0].awake).toBe(0);
  await ink_tick(page);
  expect(passes.at(-1).draws[0].awake).toBeGreaterThan(0);

  target.rect.top = 850;
  page.scroll();
  await ink_tick(page);
  expect(ready(target)).toBeNull();
  expect(canvas.style.visibility).toBe("hidden");
  expect(targets.map((image) => image.releases)).toEqual([1, 1]);
  expect(page.frames.size).toBe(0);

  target.rect.top = 120;
  page.scroll();
  await ink_tick(page);
  const first = passes.at(-1).draws[0];
  expect(first.awake).toBe(0);
  expect(first.image).toBe(first.glyph);
  expect(targets).toHaveLength(2);
  expect(presenter(target)).toBe(canvas);
  expect(ready(target)).toBe("ready");
  await finish_ink(page);
  expect(passes.at(-1).draws[0].awake).toBe(1);
  expect(targets.map((image) => image.releases)).toEqual([1, 1, 1, 1]);
  runtime.dispose();
});

test("enabling reduced motion mid-bloom paints one still and leaves no animation tick", async () => {
  const page = ink_page();
  const target = add_text(page, "still");
  const runtime = page.install();
  await page.idle();
  await ink_tick(page);
  await ink_tick(page);
  const { passes } = page.leg.record;
  const partial = passes.at(-1).draws[0].awake;
  expect(partial).toBeGreaterThan(0);
  expect(partial).toBeLessThan(1);
  const before = passes.length;
  page.change_motion(true);
  await ink_tick(page);
  expect(ready(target)).toBe("ready");
  expect(passes).toHaveLength(before + 1);
  expect(passes.at(-1).draws[0].awake).toBe(1);
  expect(page.frames.size).toBe(0);
  runtime.dispose();
});

test("swapping mid-bloom retires the outgoing sequence and gives the new route its own entrance", async () => {
  const page = ink_page();
  const outgoing = add_sequence(page);
  const runtime = page.install();
  await page.idle();
  await ink_tick(page);
  await ink_tick(page);
  const { passes, targets } = page.leg.record;
  expect(passes.at(-1).draws[0].awake).toBeGreaterThan(0);
  const incoming = gpu_lifecycle(page.document).swap(() => {
    outgoing.remove();
    return add_text(page, "arrival");
  });
  await page.idle();
  expect(ready(outgoing)).toBeNull();
  expect(presenter(outgoing)).toBeNull();
  expect(targets.map((image) => image.releases)).toEqual([1, 1]);
  await ink_tick(page);
  expect(ready(incoming)).toBe("ready");
  expect(passes.at(-1).draws.map((draw) => draw.awake)).toEqual([0]);
  await finish_ink(page);
  expect(passes.at(-1).draws[0].awake).toBe(1);
  expect(ready(outgoing)).toBeNull();
  runtime.dispose();
});

test("entry of a nested effect transfers its runs from the visible owner", async () => {
  const page = make_page({ reduced_motion: true });
  page.panel.remove();
  const owner = add_text(page, "outer");
  const child = add_text(page, "inner", owner);
  child.rect.top = 1400;
  const uploads = [];
  page.leg.opened.gpu.gpu.queue.copyExternalImageToTexture = ({ source }) => {
    uploads.push(source.getContext("2d").runs);
  };

  const runtime = page.install();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(ready(owner)).toBe("ready");
  expect(presenter(child)).toBeNull();
  expect(uploads).toEqual([["outer", "inner"]]);
  expect(page.leg.record.passes[0].draws[0].awake).toBe(1);

  child.rect.top = 40;
  page.scroll();
  page.run_frame();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(uploads.slice(1)).toEqual([["inner"], ["outer"]]);
  expect(ready(owner)).toBe("ready");
  expect(ready(child)).toBe("ready");
  runtime.dispose();
});

test("a dirty offscreen item returns with fresh text when the viewport grows", async () => {
  const page = make_page({ reduced_motion: true });
  page.panel.remove();
  const target = add_text(page, "old");
  const uploads = [];
  page.leg.opened.gpu.gpu.queue.copyExternalImageToTexture = ({ source }) => {
    uploads.push(source.getContext("2d").runs);
  };
  const runtime = page.install();
  await page.idle();
  page.run_frame();
  await page.idle();
  target.rect.top = 1400;
  target.children[0].textContent = "new";
  for (const notify of page.mutation_callbacks)
    notify([{ type: "characterData", target: { parentElement: target } }]);
  page.run_frame();
  await page.idle();
  expect(presenter(target)).toBeNull();
  expect(uploads).toEqual([["old"]]);

  page.document.defaultView.innerHeight = 1600;
  page.resize();
  page.run_frame();
  await page.idle();
  expect(page.paints).toBe(1);
  page.settle_resize();
  page.run_frame();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(uploads).toEqual([["old"], ["new"]]);
  expect(ready(target)).toBe("ready");
  runtime.dispose();
});

test("a target scrolled away during device admission waits for re-entry", async () => {
  const page = make_page();
  page.panel.remove();
  const target = add_text(page, "late");
  const opening = Promise.withResolvers();
  const runtime = install_gpu_effects({ root: page.document, open_gpu: () => opening.promise });
  await page.idle();
  target.rect.top = 1450;
  page.scroll();
  opening.resolve(page.leg.opened);
  await page.idle();
  expect(page.settled).toBe(1);
  expect(page.paints).toBe(0);
  expect(page.leg.record.textures).toHaveLength(0);
  target.rect.top = 40;
  page.scroll();
  page.run_frame();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(ready(target)).toBe("ready");
  runtime.dispose();
});

test("an ambient change reuses a native run only if its resolved shader colour still matches", async () => {
  const page = make_page();
  page.panel.remove();
  const target = page.document.createElement("span");
  target.setAttribute("data-text-fx", "chroma");
  page.document.body.append(target);
  const text = {
    nodeType: 3, parentElement: target, nodeValue: "same",
    get nextSibling() { return presenter(target); },
  };
  target.firstChild = text;
  page.document.createTreeWalker = () => {
    let next = text;

    return { nextNode() { const current = next; next = null; return current; } };
  };
  page.document.createRange = () => ({
    selectNodeContents() {},
    getClientRects: () => [target.getBoundingClientRect()],
  });

  const upload = Promise.withResolvers();
  const started = Promise.withResolvers();
  page.leg.opened.gpu.settled = () => {
    started.resolve();

    return upload.promise;
  };
  const runtime = page.install();
  await started.promise;
  const root = page.document.documentElement;
  const change_theme = (value) => {
    const oldValue = root.getAttribute("data-site-theme");
    root.setAttribute("data-site-theme", value);
    for (const notify of page.mutation_callbacks)
      notify([{ type: "attributes", target: root, attributeName: "data-site-theme", oldValue }]);
    page.run_frame();
  };

  change_theme("same");
  upload.resolve();
  await page.idle();
  expect(page.paints).toBe(1);
  expect(page.leg.record.textures).toHaveLength(1);
  page.accent = [0, 0, 0, 255];
  change_theme("changed");
  await page.idle();
  expect(page.paints).toBe(2);
  page.run_frame();
  await page.idle();
  expect(ready(target)).toBe("ready");
  runtime.dispose();
});

test("one rejected upload keeps native ink while the next target draws and a later edit recovers", async () => {
  const page = make_page();
  const good = add_text(page, "sibling");
  const bad = add_text(page, "unsupported");
  const queue = page.leg.opened.gpu.gpu.queue;
  queue.copyExternalImageToTexture = ({ source }) => {
    if (source.getContext("2d").runs?.includes("unsupported")) throw new Error("Invalid glyph upload");
  };

  const runtime = page.install();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(ready(bad)).toBeNull();
  expect(presenter(bad)).toBeNull();
  expect(ready(good)).toBe("ready");
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBe("ready");

  bad.children[0].textContent = "supported";
  await runtime.refresh();
  page.run_frame();
  await page.idle();
  expect(ready(bad)).toBe("ready");

  bad.children[0].textContent = "unsupported";
  await runtime.refresh();
  expect(ready(bad)).toBeNull();
  expect(presenter(bad)).toBeNull();
  expect(ready(good)).toBe("ready");
  expect(page.opened).toBe(1);
  runtime.dispose();
});

function defer_validation(page) {
  const native = page.leg.opened.gpu.gpu;
  const scopes = [];
  const entered = Promise.withResolvers();
  const validation = Promise.withResolvers();
  native.pushErrorScope = () => scopes.push(null);
  native.popErrorScope = () => Promise.resolve(scopes.pop());

  return {
    entered: entered.promise,
    hold() {
      scopes[scopes.length - 1] = validation.promise;
      entered.resolve();
    },
    finish(error) {
      expect(scopes).toEqual([]);
      validation.resolve(error);
    },
    install(root) {
      return install_gpu_effects({
        root, open_gpu: () => shared_gpu(page.document, () => page.leg.opened),
      });
    },
  };
}

test("a concurrent text install can publish before an unrelated texture validation returns", async () => {
  const page = make_page({ reduced_motion: true });
  const bad = add_text(page, "bad");
  const good = add_text(page, "good");
  bad.rect.width = 600;
  const validation = defer_validation(page);
  const { device } = page.leg.opened.gpu;
  const allocate = device.createTexture;
  device.createTexture = (descriptor) => {
    if (descriptor.size[0] >= bad.rect.width) validation.hold();

    return allocate(descriptor);
  };
  const first = validation.install(bad);
  const second = validation.install(good);
  await validation.entered;
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(ready(good)).toBe("ready");
  expect(ready(bad)).toBeNull();

  validation.finish(new Error("Texture validation failed"));
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(presenter(bad)).toBeNull();
  expect(ready(good)).toBe("ready");
  first.dispose();
  second.dispose();
  gpu_lifecycle(page.document).stop();
});

test("a late composition error does not reject a text upload on the same page lease", async () => {
  const page = make_page({ reduced_motion: true });
  const validation = defer_validation(page);
  const first = validation.install(page.panel);
  await first.refresh();
  const scene = scene_for(page.document);
  const output = await scene.compose(page.document.createElement("canvas"));
  output.plane(scene.layer(page.document.createElement("div")), {
    build: () => ({}),
    draw: validation.hold,
  });
  const rendering = output.render();
  page.run_frame();
  await validation.entered;

  const target = add_text(page, "concurrent");
  const second = validation.install(target);
  await page.idle();
  expect(presenter(target)).not.toBeNull();
  const error = new Error("Invalid scene command");
  validation.finish(error);
  await expect(rendering).rejects.toBe(error);
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(ready(target)).toBe("ready");
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBe("ready");
  output.dispose();
  first.dispose();
  second.dispose();
  gpu_lifecycle(page.document).stop();
});

test("direct WebGL copies wait for settlement and discard only the broken drawable", async () => {
  const page = make_page();
  const good = add_text(page, "sibling");
  const bad = add_text(page, "broken");
  bad.rect.width = 600;
  const { api, gpu } = page.leg.opened;
  const { frame, surface, draw } = api;
  let copy;
  let discarded = 0;
  api.surface = (gpu, canvas, options) => {
    copy = options.present;

    return surface(gpu, canvas, options);
  };
  api.frame = (gpu, encode) => {
    frame(gpu, encode);
    copy({});
  };
  api.draw = () => {
    const drawable = draw();
    const set = drawable.set;
    drawable.set = (values) => {
      if (values.frame && drawable.values.surface[0] >= bad.rect.width) throw new Error("Invalid draw");

      set(values);
    };
    drawable.dispose = () => discarded++;

    return drawable;
  };

  const runtime = page.install();
  await page.idle();
  const submitted = Promise.withResolvers();
  gpu.settled = () => submitted.promise;
  page.run_frame();
  expect(ready(good)).toBeNull();
  expect(presenter(good).style.visibility).toBe("hidden");
  submitted.resolve();
  await page.idle();
  expect(ready(bad)).toBeNull();
  expect(presenter(bad)).toBeNull();
  expect(discarded).toBe(1);
  expect(ready(good)).toBe("ready");
  expect(presenter(good).style.visibility).toBe("visible");
  expect(page.opened).toBe(1);
  runtime.dispose();
});

test("a failed nested copy cannot publish an owner tile that omitted the child", async () => {
  const page = make_page({ reduced_motion: true });
  const good = add_text(page, "unrelated");
  const owner = add_text(page, "outer");
  const child = add_text(page, "inner", owner);
  const uploads = [];
  page.leg.opened.gpu.gpu.queue.copyExternalImageToTexture = ({ source }) => {
    uploads.push(source.getContext("2d").runs);
  };
  const runtime = page.install();
  await page.idle();
  presenter(child).getContext("2d").drawImage = () => { throw new Error("Canvas copy failed"); };
  page.run_frame();
  await page.idle();
  expect(ready(child)).toBeNull();
  expect(ready(owner)).toBeNull();
  expect(ready(good)).toBe("ready");

  page.run_frame();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(uploads.at(-1)).toEqual(["outer", "inner"]);
  expect(ready(owner)).toBe("ready");
  expect(ready(child)).toBeNull();
  expect(page.frames.size).toBe(0);
  runtime.dispose();
});

test("an unattributed validation failure isolates the faulty tile without losing a static sibling", async () => {
  const page = make_page({ reduced_motion: true });
  const bad = add_text(page, "invalid");
  const good = add_text(page, "valid");
  bad.rect.width = 600;
  const { api, gpu } = page.leg.opened;
  const { draw } = api;
  let invalid = false;
  api.draw = () => {
    const drawable = draw();
    const set = drawable.set;
    drawable.set = (values) => {
      set(values);
      invalid ||= Boolean(values.frame && drawable.values.surface[0] >= bad.rect.width);
    };

    return drawable;
  };
  gpu.settled = async () => {
    if (!invalid) return;

    invalid = false;
    throw new Error("Invalid submission");
  };

  const runtime = page.install();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(ready(bad)).toBeNull();
  expect(ready(good)).toBe("ready");
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBe("ready");
  expect(page.opened).toBe(1);
  expect(page.frames.size).toBe(0);
  runtime.dispose();
});

test("a rejected atlas enlargement does not force its size on individually valid tiles", async () => {
  const page = make_page({ reduced_motion: true });
  const a = add_text(page, "first");
  const b = add_text(page, "second");
  page.leg.opened.gpu.settled = async () => {
    if (page.leg.record.surface.size[0] > 500) throw new Error("Atlas too wide");
  };

  const runtime = page.install();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(ready(a)).toBe("ready");
  expect(ready(b)).toBe("ready");
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBe("ready");
  expect(page.opened).toBe(1);
  runtime.dispose();
});

for (const failure of ["request", "build", "draw", "validation"]) {
  test(`a composition ${failure} failure rejects only that request and clears only its output`, async () => {
    const page = make_page({ reduced_motion: true });
    const runtime = page.install();
    await page.idle();
    const scene = scene_for(page.document);
    const canvas = () => page.document.createElement("canvas");
    const output = canvas();
    let cleared = 0;
    output.getContext("2d").clearRect = () => cleared++;
    const error = new Error(`Bad ${failure}`);
    let broken = true;
    const check = (stage) => {
      if (broken && stage === failure) throw error;
    };
    const bad = await scene.compose(output, {
      wants_frame() {
        check("request");

        return broken;
      },
    });
    const good = await scene.compose(canvas());
    const layer = scene.layer(page.document.createElement("div"));
    let retired = 0;
    bad.plane(layer, {
      build() {
        check("build");

        return { dispose() { retired++; } };
      },
      draw() { check("draw"); },
    });
    const gpu = page.leg.opened.gpu;
    let submission = 0;
    gpu.settled = async () => {
      if (++submission === 1) check("validation");
    };

    const requests = Promise.allSettled([bad.render(), good.render()]);
    page.run_frame();
    expect(await requests).toEqual([
      { status: "rejected", reason: error },
      { status: "fulfilled", value: true },
    ]);
    await page.idle();
    expect(cleared).toBe(1);
    expect(retired).toBe(["draw", "validation"].includes(failure) ? 1 : 0);
    expect(good.stats.frames).toBe(1);
    expect(page.panel.getAttribute("data-folly-gpu-panel")).toBe("ready");

    // A failed animation cannot monopolize subsequent display ticks.
    page.run_frame();
    await page.idle();
    expect(page.frames.size).toBe(0);
    broken = false;
    const retry = bad.render();
    page.run_frame();
    expect(await retry).toBe(true);
    expect(page.opened).toBe(1);
    bad.dispose();
    good.dispose();
    runtime.dispose();
  });
}

test("lease loss restores all native ink and retires a host build that finishes later", async () => {
  const page = make_page();
  const loss = Promise.withResolvers();
  page.leg.opened.gpu.lost = loss.promise;
  const runtime = page.install();
  await page.idle();
  page.run_frame();
  await page.idle();
  const scene = scene_for(page.document);
  const output = await scene.compose(page.document.createElement("canvas"));
  const building = Promise.withResolvers();
  const built = Promise.withResolvers();
  let retired = 0;
  output.plane(scene.layer(page.document.createElement("div")), {
    build() {
      building.resolve();

      return built.promise;
    },
    draw() { throw new Error("The lost device drew a late build"); },
  });
  const request = output.render();
  page.run_frame();
  await building.promise;
  const error = new Error("Device lost");
  loss.resolve(error);
  await expect(request).rejects.toBe(error);
  built.resolve({ dispose() { retired++; } });
  await page.idle();
  expect(output.backend).toBeNull();
  expect(retired).toBe(1);
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBeNull();
  expect(page.panel.children).toHaveLength(0);
  expect(page.frames.size).toBe(0);
  expect(page.opened).toBe(1);
  output.dispose();
  runtime.dispose();
});

test("an expired page aborts admission and discards a late renderer after replacement", async () => {
  const page = make_page();
  const delayed = Promise.withResolvers();
  const old = fake_leg();
  let signal, releases = 0;
  old.opened.gpu.dispose = () => releases++;
  const runtime = install_gpu_effects({
    root: page.document,
    open_gpu(_, request) {
      signal = request.signal;

      return delayed.promise;
    },
  });
  await page.idle();
  runtime.dispose();
  expect(signal.aborted).toBe(false);
  page.advance(1500);
  expect(signal.aborted).toBe(true);

  const clone = page.document.createElement("canvas");
  clone.className = "folly-gpu-canvas";
  page.document.body.append(clone);
  const next = page.install();
  await page.idle();
  page.run_frame();
  await page.idle();
  const canvas = page.document.body.querySelector(".folly-gpu-canvas");
  expect(canvas).toBeTruthy();
  expect(clone.parentElement).toBeNull();

  delayed.resolve(old.opened);
  await page.idle();
  expect(releases).toBe(1);
  expect(page.document.body.querySelectorAll(".folly-gpu-canvas")).toEqual([canvas]);
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBe("ready");
  next.dispose();
});

test("device loss restores native ink and retries after backoff", async () => {
  const page = make_page();
  const loss = Promise.withResolvers();
  page.leg.opened.gpu.gpu.lost = loss.promise;
  const runtime = page.install();
  await page.idle();
  page.run_frame();
  await page.idle();

  page.resize();
  page.change_text();
  loss.resolve(new Error("lost device"));
  await page.idle();
  page.resize();
  expect(page.frames.size).toBe(0);
  expect([...page.timers.values()].map(({ delay }) => delay).sort()).toEqual([100, 250]);
  expect(page.panel.children).toHaveLength(0);
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBeNull();

  page.leg = fake_leg();
  page.advance(100);
  page.advance(250);
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBe("ready");
  expect(page.leg.record.textures).toHaveLength(1);
  runtime.dispose();
});

function zone_browser(page) {
  const doc = page.document;
  const view = doc.defaultView;
  const requests = new Map();
  function main(ink) {
    const root = doc.createElement("main");
    root.textContent = ink;
    add_text(page, ink, root);
    root.replaceWith = (next) => {
      root.remove();
      doc.body.append(next);
    };
    return root;
  }
  page.panel.remove();
  doc.body.append(main("start"));
  doc.querySelector = (selector) => doc.body.querySelector(selector);
  view.document = doc;
  view.navigator = { gpu: { getPreferredCanvasFormat: () => "bgra8unorm" } };
  view.performance.getEntriesByType = () => [];
  view.requestIdleCallback = (run) => view.setTimeout(run, 0);
  view.cancelIdleCallback = view.clearTimeout;
  view.scrollTo = (x, y) => { view.scrollX = x; view.scrollY = y; };
  view.scrollTo(0, 0);
  view.history = {
    pushState(state, title, url) {
      this.state = state;
      view.location = new URL(url, doc.URL);
      doc.URL = doc.baseURI = view.location.href;
    },
    replaceState(state, title, url = doc.URL) { this.pushState(state, title, url); },
  };
  view.history.pushState(null, "", "https://zones.test/start");
  view.fetch = (url) => {
    const path = new URL(url).pathname;
    requests.set(path, (requests.get(path) ?? 0) + 1);
    return new Response(`${path}:${requests.get(path)}`, { headers: { "Content-Type": "text/html" } });
  };
  view.DOMParser = class {
    parseFromString(ink) {
      const body = doc.createElement("body");
      body.append(main(ink));
      return body;
    }
  };
}

function zone_device(leg, kind) {
  const { gpu } = leg.opened;
  leg.opened.kind = kind;
  leg.uploads = [];
  leg.leases = [];
  leg.closes = 0;
  gpu.dispose = () => leg.closes++;
  gpu.gpu.queue.copyExternalImageToTexture = ({ source }) => {
    leg.uploads.push(...source.getContext("2d").runs);
  };
  gpu.settled = () => leg.stall?.();
  if (kind === "webgpu") {
    const loss = Promise.withResolvers();
    gpu.gpu.lost = loss.promise;
    leg.lose = () => loss.resolve(new Error("device lost"));
  } else {
    gpu.canvas = new EventTarget();
    leg.lose = () => gpu.canvas.dispatchEvent(new Event("webglcontextlost"));
  }
  return leg;
}

function zone_runtime(kind) {
  const page = make_page({ reduced_motion: true });
  zone_browser(page);
  zone_device(page.leg, kind);
  const { document } = page;
  const retained = new Set();
  async function open(backend, request) {
    const leg = page.leg;
    const opened = await shared_gpu(document, () => {
      page.opened++;
      return leg.opened;
    }, request);
    leg.leases.push(opened.gpu);
    return opened;
  }
  const prepare = create_zone_preparer({ document, open, resources: () => ({ draws: [{}] }) });
  const router = create_zone_router({
    document, max_parked: 1,
    async prepare(zone) {
      const prepared = await prepare(zone);
      // Track router ownership separately: session loss also closes leases.
      retained.add(prepared);
      const { dispose } = prepared;
      prepared.dispose = () => {
        retained.delete(prepared);
        dispose();
      };
      return prepared;
    },
    mount({ id, root, prepared, restored }) {
      const runtime = install_gpu_effects({ zone: id, root, open_gpu: open });
      page.active = { id, target: root.querySelector("p"), runtime, prepared, restored };
      return runtime;
    },
  });
  return { page, router, retained, api: engine(document).api };
}

async function paint_zone(page) {
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(ready(page.active.target)).toBe("ready");
  expect(presenter(page.active.target).style.visibility).toBe("visible");
}

async function lose_during_refresh(page, kind, api) {
  const old = page.leg;
  const { target, runtime } = page.active;
  const started = Promise.withResolvers();
  const upload = Promise.withResolvers();
  old.stall = () => {
    started.resolve();
    return upload.promise;
  };
  target.children[0].textContent = "interrupted";
  const pending = runtime.refresh();
  await started.promise;
  expect(old.uploads.at(-1)).toBe("interrupted");
  old.lose();
  await Promise.all(old.leases.map((lease) => lease.lost));
  expect(old.closes).toBe(1);
  for (const lease of old.leases) expect(lease.disposed).toBe(true);
  expect(ready(target)).toBeNull();
  expect(presenter(target)).toBeNull();

  target.children[0].textContent = "recovered";
  page.leg = zone_device(fake_leg(), kind);
  page.advance(api.route_recovery_ms());
  page.advance(api.page_retry_ms());
  await paint_zone(page);
  expect(page.leg.uploads).toEqual(["recovered"]);
  const current = presenter(target);
  const settled = page.settled;
  upload.resolve();
  await pending;
  expect(page.settled).toBe(settled);
  expect(presenter(target)).toBe(current);
  expect(ready(target)).toBe("ready");
}

for (const kind of ["webgpu", "webgl2"]) {
  test(`${kind} loss evicts parked and warm zones before remounting fresh ink`, async () => {
    const { page, router, retained, api } = zone_runtime(kind);
    await paint_zone(page);
    expect(await router.navigate("/parked")).toBe(true);
    await paint_zone(page);
    const parked = page.active;
    const canvas = presenter(parked.target);
    expect(await router.navigate("/active")).toBe(true);
    await paint_zone(page);
    router.hint("/near");
    router.hint("/far");
    page.run_frame();
    page.advance(0);
    await page.idle();

    const paths = ["/parked", "/near", "/far"];
    expect(paths.map(router.ring)).toEqual([ZONE_RING.PARKED, ZONE_RING.WARM, ZONE_RING.WARM]);
    expect(api.page_zone(parked.id)).toBe(ZONE_STATE.PARKED);
    expect(canvas.width * canvas.height).toBeGreaterThan(0);
    expect(retained.size).toBe(4);
    expect(page.opened).toBe(1);
    await lose_during_refresh(page, kind, api);
    expect(paths.map(router.ring)).toEqual(paths.map(() => ZONE_RING.COLD));
    expect(api.page_zone(parked.id)).toBe(ZONE_STATE.EMPTY);
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
    expect(retained.size).toBe(0);

    for (const path of paths) {
      expect(await router.navigate(path)).toBe(true);
      expect(page.active.restored).toBe(false);
      expect(page.active.prepared.opened.gpu.gpu).toBe(page.leg.opened.gpu.gpu);
      await paint_zone(page);
      expect(page.leg.uploads.at(-1)).toBe(`${path}:2`);
      expect(api.page_zone(page.active.id)).toBe(ZONE_STATE.ACTIVE);
    }
    expect(page.opened).toBe(2);
    router.dispose();
    expect(retained.size).toBe(0);
    expect(api.page_clients()).toBe(0);
    gpu_lifecycle(page.document).stop();
    expect(page.leg.closes).toBe(1);
    for (const lease of page.leg.leases) expect(lease.disposed).toBe(true);
    expect(page.document.querySelectorAll("canvas")).toHaveLength(0);
    expect(page.mutation_callbacks).toHaveLength(0);
    expect(page.frames.size).toBe(0);
    expect(page.timers.size).toBe(0);
  });
}

test("a new device can publish before a lost device's upload completes", async () => {
  const page = make_page({ reduced_motion: true });
  page.panel.remove();
  const target = add_text(page, "first");
  const loss = Promise.withResolvers();
  const upload = Promise.withResolvers();
  const started = Promise.withResolvers();
  page.leg.opened.gpu.gpu.lost = loss.promise;
  page.leg.opened.gpu.settled = () => {
    started.resolve();

    return upload.promise;
  };
  const runtime = page.install();
  await started.promise;
  loss.resolve(new Error("device lost"));
  await page.idle();
  page.leg = fake_leg();
  target.children[0].textContent = "second";
  const scans = page.scans;
  const recovered = runtime.refresh();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(ready(target)).toBe("ready");
  const canvas = presenter(target);
  const settled = page.settled;
  upload.resolve();
  await recovered;
  await page.idle();
  expect(page.scans - scans).toBe(1);
  expect(page.settled).toBe(settled);
  expect(presenter(target)).toBe(canvas);
  expect(ready(target)).toBe("ready");
  expect(page.leg.record.textures).toHaveLength(1);
  runtime.dispose();
});

test("a stopped document stays native when another text controller arrives", async () => {
  const page = make_page();
  const runtime = page.install();
  await page.idle();
  gpu_lifecycle(page.document).stop();

  const next = page.install();
  await next.refresh();
  page.change_text();
  page.visibility("visible");
  await page.idle();

  expect(page.opened).toBe(1);
  expect(page.panel.children).toHaveLength(0);
  expect(page.frames.size).toBe(0);
  expect(page.timers.size).toBe(0);
  expect(next.budget.report().effects).toEqual([]);
  runtime.dispose();
  next.dispose();
});

test("a hold expiring in a background tab cannot start a replacement renderer", async () => {
  const page = make_page({ reduced_motion: true });
  const first = page.install();
  await page.idle();
  first.dispose();
  page.visibility("hidden");
  page.advance(1500);

  page.leg = fake_leg();
  const next = page.install();
  await page.idle();
  expect(page.opened).toBe(1);
  expect(page.frames.size).toBe(0);

  page.visibility("visible");
  page.run_frame();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(page.opened).toBe(2);
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBe("ready");
  next.dispose();
});

test("hidden installs wait for visibility, then reuse the capture on a second wake", async () => {
  const page = make_page({ reduced_motion: true });
  page.visibility("hidden");
  const runtime = page.install();
  await page.idle();
  expect(page.opened).toBe(0);
  expect(page.frames.size).toBe(0);

  page.visibility("visible");
  page.run_frame();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBe("ready");
  page.visibility("hidden");
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBeNull();
  page.visibility("visible");
  page.run_frame();
  await page.idle();
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBe("ready");
  expect(page.leg.record.textures).toHaveLength(1);
  expect(page.scans).toBe(1);
  expect(page.frames.size).toBe(0);
  runtime.dispose();
});

test("a leaving client releases only its own capture; the last one cancels all work", async () => {
  const page = make_page();
  let releases = 0;
  page.leg.opened.gpu.dispose = () => releases++;
  const other = page.document.createElement("div");
  other.setAttribute("data-text-fx", "skill_popup");
  page.document.body.append(other);
  const first = page.install(page.panel);
  const second = page.install(other);
  await page.idle();
  expect(page.opened).toBe(1);
  expect(page.frames.size).toBe(1);

  first.dispose();
  page.run_frame();
  await page.idle();
  expect(releases).toBe(0);
  expect(page.panel.children).toHaveLength(0);
  expect(other.getAttribute("data-folly-gpu-panel")).toBe("ready");
  page.scroll();
  second.dispose();
  second.dispose();
  page.scroll();
  page.visibility("visible");
  expect(releases).toBe(0);
  expect(page.frames.size).toBe(0);

  const replacement = page.install(other);
  await page.idle();
  page.advance(1500);
  expect(page.opened).toBe(1);
  expect(releases).toBe(0);

  replacement.dispose();
  page.advance(1500);
  expect(releases).toBe(1);
  expect(page.frames.size).toBe(0);
  expect(page.timers.size).toBe(0);
  expect(other.children).toHaveLength(0);
  expect(other.getAttribute("data-folly-gpu-panel")).toBeNull();
});

test("a swapped route captures without waiting for the old upload or publishing it later", async () => {
  const page = make_page({ reduced_motion: true });
  const entered = Promise.withResolvers();
  const upload = Promise.withResolvers();
  const gpu = page.leg.opened.gpu;
  const settle = gpu.settled;
  gpu.settled = () => {
    gpu.settled = settle;
    entered.resolve();

    return upload.promise;
  };

  const runtime = page.install();
  await entered.promise;
  gpu_lifecycle(page.document).swap(() => {});
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBe("ready");
  expect(page.settled).toBe(1);
  const presenter = page.panel.children[0];

  upload.resolve();
  await page.idle();
  expect(page.panel.children[0]).toBe(presenter);
  expect(page.settled).toBe(1);
  runtime.dispose();
});

test("an edit during upload survives the capture; disposal abandons a later upload", async () => {
  const page = make_page();
  const entered = Promise.withResolvers();
  const upload = Promise.withResolvers();
  page.leg.opened.gpu.settled = () => {
    entered.resolve();

    return upload.promise;
  };
  const runtime = page.install();
  await entered.promise;

  page.change_text();
  page.run_frame();
  upload.resolve();
  await page.idle();
  expect(page.leg.record.textures).toHaveLength(2);
  expect(page.settled).toBe(1);
  page.run_frame();
  await page.idle();
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBe("ready");

  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  page.leg.opened.gpu.settled = () => {
    started.resolve();

    return pending.promise;
  };
  page.change_text();
  page.run_frame();
  await started.promise;
  runtime.dispose();
  pending.resolve();
  await page.idle();
  expect(page.settled).toBe(1);
  expect(page.frames.size).toBe(0);
  expect(page.panel.children).toHaveLength(0);
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBeNull();
});

test("a resize drag follows the existing presenter, then captures only a changed layout", async () => {
  const page = make_page();
  const runtime = page.install();
  await page.idle();
  page.run_frame();
  await page.idle();

  page.resize();
  page.resize();
  expect(page.frames.size).toBe(1);
  page.run_frame();
  await page.idle();
  page.settle_resize();
  expect(page.frames.size).toBe(0);
  expect(page.leg.record.textures).toHaveLength(1);

  page.panel.rect.width += 30;
  page.resize();
  page.panel.rect.width += 10;
  page.resize();
  page.run_frame();
  await page.idle();
  expect(page.leg.record.textures).toHaveLength(1);
  page.settle_resize();
  page.run_frame();
  await page.idle();
  page.run_frame();
  await page.idle();
  expect(page.leg.record.textures).toHaveLength(2);
  expect(page.scans).toBe(1);
  expect(page.panel.children[0].width).toBe(340);
  runtime.dispose();
});

test("changing the FPS setting neither recaptures nor wakes a static shader", async () => {
  const page = make_page();
  const runtime = page.install();
  await page.idle();
  page.run_frame();
  await page.idle();

  const root = page.document.documentElement;
  root.setAttribute("data-site-fps", "display");
  for (const callback of page.mutation_callbacks) callback([{
    type: "attributes", target: root, attributeName: "data-site-fps", oldValue: null,
  }]);

  expect(page.frames.size).toBe(0);
  expect(page.leg.record.textures).toHaveLength(1);
  expect(page.panel.getAttribute("data-folly-gpu-panel")).toBe("ready");
  runtime.dispose();
});
