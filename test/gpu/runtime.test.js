import { afterEach, expect, test } from "bun:test";
import { install_gpu_effects } from "../../src/gpu/runtime.js";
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
  const context = {
    clearRect() {},
    drawImage() {},
    fillRect() {},
    getImageData: () => ({ data: [255, 255, 255, 255] }),
  };
  const page = {
    leg: fake_leg(),
    clock: 0,
    frames,
    layout_reads: 0,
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
    }
    hasAttribute(name) {
      return this.attributes.has(name);
    }
    removeAttribute(name) {
      this.attributes.delete(name);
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
      return context;
    }
  }
  globalThis.HTMLElement = FakeElement;
  globalThis.MutationObserver = class {
    constructor(callback) {
      page.mutation_callbacks.push(callback);
    }
    observe() {}
    disconnect() {}
  };

  let next_frame = 0;
  const view = {
    devicePixelRatio: 1,
    innerWidth: 800,
    innerHeight: 600,
    performance: { now: () => page.clock },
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
    matchMedia: () => ({
      matches: reduced_motion,
      addEventListener() {},
      removeEventListener() {},
    }),
    requestAnimationFrame(callback) {
      frames.set((next_frame += 1), callback);
      return next_frame;
    },
    cancelAnimationFrame: (id) => frames.delete(id),
    // The frame pacing and the idle warm-up wait for timers; no test needs them.
    setTimeout: () => 1,
    clearTimeout() {},
    addEventListener: (name, listener) =>
      listen(view_listeners, name, listener),
    removeEventListener() {},
  };
  page.document = {
    nodeType: 9,
    visibilityState: "visible",
    defaultView: view,
    createElement: (tag) => new FakeElement(tag),
    createRange: () => ({ selectNodeContents() {}, getClientRects: () => [] }),
    createTreeWalker: () => ({ nextNode: () => null }),
    addEventListener: (name, listener) =>
      listen(document_listeners, name, listener),
    removeEventListener() {},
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
  panel.dataset.textFx = "skill_popup";
  html.append(body);
  body.append(panel);
  page.document.documentElement = html;
  page.document.body = body;
  page.panel = panel;
  page.text = { nodeType: 3, parentElement: panel, nodeValue: "0" };

  // Runs the animation frame callbacks that are waiting now.
  page.run_frame = () => {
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
  page.install = () =>
    install_gpu_effects({
      root: page.document,
      open_gpu: async () => page.leg.opened,
    });
  return page;
}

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

  // The frame reads the layout to find what is on screen.
  page.run_frame();
  await page.idle();
  expect(page.layout_reads).toBeGreaterThan(0);
  runtime.dispose();
});
