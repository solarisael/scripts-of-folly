import { expect, test } from "bun:test";
import { engine } from "../../src/engine/index.js";
import { TRANSITION_MODE, TRANSITION_PHASE } from "../../src/engine/abi.generated.js";
import { create_zone_router, ZONE_RING } from "../../src/zones/index.js";

const absolute = path => new URL(path, "https://book.test/a").href;
const MiB = 1024 * 1024;

// Enough of a DOM for the router: a tree, attributes, inline style, shadow
// roots and a 2D canvas. Layout is the `rect` that a test gives a node.
class Node {
  children = [];
  style = {};
  attributes = new Map();
  parentNode = null;
  links = [];
  ids = new Map();
  inert = false;

  constructor(doc, tag) {
    this.ownerDocument = doc;
    this.tag = tag;
  }

  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  hasAttribute(name) { return this.attributes.has(name); }

  append(...nodes) {
    for (const node of nodes) {
      node.remove();
      node.parentNode = this;
      this.children.push(node);
    }
  }

  remove() {
    const parent = this.parentNode;
    if (!parent) return;

    parent.children.splice(parent.children.indexOf(this), 1);
    this.parentNode = null;
  }

  replaceWith(next) {
    const parent = this.parentNode;
    const index = parent.children.indexOf(this);

    next.remove();
    parent.children[index] = next;
    next.parentNode = parent;
    this.parentNode = null;
  }

  get isConnected() {
    for (let node = this; node; node = node.parentNode ?? node.host) if (node === this.ownerDocument.body) return true;

    return false;
  }

  attachShadow({ mode }) {
    const shadow = new Node(this.ownerDocument, "#shadow");

    shadow.mode = mode;
    shadow.host = this;
    shadow.adoptedStyleSheets = [];
    shadow.getElementById = id => shadow.children[0]?.ids.get(id) ?? null;

    return this.shadowRoot = shadow;
  }

  getBoundingClientRect() { return this.rect ?? { left: 0, top: 0, width: 800, height: 600 }; }
  querySelectorAll(selector) { return selector === "a[href]" ? this.links : []; }
  closest(selector) { return selector === "a[href]" && this.tag === "a" ? this : null; }
  matches() { return false; }

  getContext(kind) {
    if (kind !== "2d") return null;

    this.context ??= {
      clearRect: () => { this.strokes = 0; },
      fillRect: () => { this.paper = true; },
      stroke: () => { this.strokes = (this.strokes ?? 0) + 1; },
      save() {}, restore() {}, scale() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, fill() {},
    };

    return this.context;
  }
}

class Sheet {
  static made = [];

  constructor(options) {
    this.baseURL = options?.baseURL;
    Sheet.made.push(this);
  }

  replaceSync(text) { this.text = text; }
}

// A page is JSON in an HTML response: { title, sheets: [href], style, ids }.
function parse(doc, source) {
  const { title, sheets = [], style, ids = [] } = JSON.parse(source);
  const root = new Node(doc, "main");

  root.textContent = title;
  for (const id of ids) root.ids.set(id, Object.assign(new Node(doc, "h2"), { scrollIntoView() { root.jumped = id; } }));

  const head = sheets.map(href => ({
    hasAttribute: name => name === "href", getAttribute: name => (name === "href" ? href : null),
  }));
  if (style) head.push({ hasAttribute: () => false, getAttribute: () => null, textContent: style });

  const page = {
    title,
    querySelector: () => null,
    querySelectorAll: selector => (selector === "main" ? [root] : selector.startsWith("link") ? head : []),
    implementation: { createHTMLDocument: () => ({ adoptNode(node) { node.ownerDocument = this; } }) },
  };

  root.ownerDocument = page;
  return page;
}

const site = {
  "/b": { title: "/b", sheets: ["/shared.css", "/b.css"], style: "#title { color: red }", ids: ["notes"] },
  "/c": { title: "/c", sheets: ["/shared.css", "/b.css"], style: "#title { color: blue }" },
  "/d": { title: "/d" },
};

function open_book({ mode = "burn", reduced = false, ...options } = {}) {
  Sheet.made.length = 0;

  const frames = new Map(), requests = [], hooks = [], mounts = [];
  let clock = 0, next = 0, idle;

  const doc = Object.assign(new EventTarget(), {
    location: new URL(absolute("/a")), title: "/a", visibilityState: "visible",
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: selector => (selector === "main" ? doc.body.children.filter(node => node.tag === "main") : []),
    createElement: tag => new Node(doc, tag),
    styleSheets: [
      { href: absolute("/shared.css"), media: { mediaText: "" }, cssRules: [{ cssText: "#title { color: gold }" }] },
      { href: null, media: { mediaText: "print" }, cssRules: [{ cssText: "main { color: black }" }] },
      { href: "https://cdn.test/font.css", media: { mediaText: "" }, get cssRules() { throw new Error("SecurityError"); } },
    ],
  });

  for (const name of ["URL", "baseURI"]) Object.defineProperty(doc, name, { get: () => doc.location.href });

  doc.body = new Node(doc, "body");
  const first = new Node(doc, "main");
  first.textContent = "/a";
  doc.body.append(new Node(doc, "header"), first);

  const view = doc.defaultView = Object.assign(new EventTarget(), {
    document: doc, location: doc.location, navigator: {}, CustomEvent, CSSStyleSheet: Sheet,
    innerWidth: 800, innerHeight: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1,
    performance: { now: () => clock, getEntriesByType: () => [] },
    matchMedia: () => ({ matches: reduced }),
    scrollTo(x, y) { this.scrollX = x; this.scrollY = y; },
    requestAnimationFrame(callback) { frames.set(++next, callback); return next; },
    cancelAnimationFrame: id => frames.delete(id),
    requestIdleCallback(callback) { idle = callback; return callback; },
    cancelIdleCallback() { idle = undefined; },
    DOMParser: class { parseFromString(source) { return parse(doc, source); } },
    history: { pushState(_state, _title, url) { doc.location.href = url; } },
    fetch(url) {
      const { pathname } = new URL(url);
      requests.push(pathname);

      if (pathname.endsWith(".css")) return Promise.resolve(new Response(`/* ${pathname} */`));

      return Promise.resolve(new Response(JSON.stringify(site[pathname]), { headers: { "Content-Type": "text/html" } }));
    },
  });

  async function tick(time) {
    clock = time;
    for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(time);

    await Promise.resolve();
  }

  // The burn of one navigation: 200 ms from `from`.
  async function burn(from, until = 200) {
    for (let time = 50; time <= until; time += 50) await tick(from + time);
  }

  const hook = name => detail => hooks.push([name, detail.id]);
  const router = create_zone_router({
    document: doc, isolation: "shadow", mode: () => mode,
    transition: { through_ms: 200, colors: () => ({ paper: [0, 0, 0, 1], ink: [1, 1, 1, 1] }), open_burn_painter: () => Promise.reject(new Error("no GPU")) },
    mount(zone) {
      mounts.push(zone);
      return { bytes: 0, dispose: () => hooks.push(["unmount", zone.id]) };
    },
    on_enter: hook("enter"), on_occlude: hook("occlude"), on_resume: hook("resume"), on_evict: hook("evict"),
    ...options,
  });

  // The burn starts one microtask after the navigation settles.
  async function visit(path) {
    expect(await router.navigate(path)).toBe(true);
    await Promise.resolve();
  }

  function pop(path) {
    doc.location.href = absolute(path);
    view.dispatchEvent(new Event("popstate"));
  }

  const stage = () => doc.body.children.find(node => node.hasAttribute("data-folly-stage"));
  const zone = title => stage().children.find(host => host.shadowRoot.children[0].textContent === title);
  const state = () => Object.fromEntries(stage().children.map(host =>
    [host.shadowRoot.children[0].textContent, host.getAttribute("data-folly-zone")]));

  return {
    doc, view, router, first, requests, hooks, mounts, tick, burn, pop, visit, stage, zone, state, api: engine(doc).api,
    get clock() { return clock; },
    canvas: () => doc.body.children.find(node => node.tag === "canvas" && node.style.display === "block"),
  };
}

const occluded = {
  contentVisibility: "hidden", contain: "strict", zIndex: "0", pointerEvents: "none",
  position: "relative", left: "", top: "", width: "", clipPath: "",
};

test("the first page moves into its own shadow zone and light isolation leaves it alone", () => {
  const { doc, first, stage, mounts, router } = open_book();
  const [header, wrapper] = doc.body.children;

  expect(header.tag).toBe("header");
  expect(wrapper).toBe(stage());
  expect(wrapper.style).toMatchObject({ display: "grid", isolation: "isolate" });

  const [host] = wrapper.children;
  expect(host.getAttribute("data-folly-zone")).toBe("active");
  expect(host.shadowRoot.mode).toBe("open");
  expect(host.shadowRoot.children).toEqual([first]);
  expect(host.inert).toBe(false);
  expect(host.style).toMatchObject({ gridArea: "1 / 1", zIndex: "1", contentVisibility: "visible", contain: "none" });
  expect(mounts).toHaveLength(1);
  expect(mounts[0]).toMatchObject({ id: 1, root: first, host });

  // The readable rules of the document, with their media. The unreadable
  // stylesheet of another origin is left out.
  expect(host.shadowRoot.adoptedStyleSheets.map(sheet => [sheet.text, sheet.baseURL])).toEqual([
    ["#title { color: gold }", absolute("/shared.css")],
    ["@media print{main { color: black }}", undefined],
  ]);

  // Dispose leaves the page readable in the light DOM.
  router.dispose();
  expect(doc.body.children).toEqual([header, first]);

  const light = open_book({ isolation: "light" });
  expect(light.doc.body.children[1]).toBe(light.first);
  expect(light.stage()).toBeUndefined();
  expect(light.mounts[0].host).toBeUndefined();
  light.router.dispose();
});

test("two zones are alive during a direct burn and the old one is occluded only after it", async () => {
  const b = open_book();
  const { api, router, zone, state, hooks, burn, requests } = b;
  const old = zone("/a");

  old.rect = { left: 120, top: -340, width: 660, height: 2000 };
  const lease = api.vram_reserve(8 * MiB, 1, 0, true, 0);

  expect(await router.navigate("/b#notes", [0.25, 0.5])).toBe(true);
  await Promise.resolve();

  // Both rooms are in the document. No paper covers either of them.
  expect(state()).toEqual({ "/a": "leaving", "/b": "active" });
  expect([api.transition_phase(), api.transition_mode()]).toEqual([TRANSITION_PHASE.REVEALING, TRANSITION_MODE.THROUGH]);
  expect(b.canvas().paper).toBeUndefined();

  // The old room keeps its place on the screen, on top, and takes no input.
  expect(old.style).toMatchObject({
    zIndex: "2", pointerEvents: "none", contentVisibility: "visible", contain: "none",
    position: "fixed", left: "120px", top: "-340px", width: "660px", clipPath: "none",
  });
  expect(old.inert).toBe(true);
  expect(old.hasAttribute("aria-hidden")).toBe(false);

  const room = zone("/b");
  expect(room.style).toMatchObject({ zIndex: "1", pointerEvents: "", contentVisibility: "visible", position: "relative" });
  expect(room.inert).toBe(false);
  expect(room.shadowRoot.children[0].jumped).toBe("notes");
  expect(hooks).toEqual([["enter", 2]]);
  expect(router.ring("/a")).toBe(ZONE_RING.PARKED);
  expect(api.vram_reclaim(510 * MiB, 0)).toBe(0);

  // Each frame cuts the old room on the front, in its own coordinates.
  await burn(0, 100);
  expect(old.style.clipPath).toStartWith("polygon(evenodd,-120px 340px,680px 340px,680px 940px,-120px 940px,-120px 340px,");
  expect(b.canvas().strokes).toBe(3);
  expect(state()).toEqual({ "/a": "leaving", "/b": "active" });

  await burn(100);
  expect(state()).toEqual({ "/a": "occluded", "/b": "active" });
  expect(old.style).toMatchObject(occluded);
  expect(old.inert).toBe(true);
  expect(old.getAttribute("aria-hidden")).toBe("true");
  expect(old.shadowRoot.children[0]).toBe(b.first);
  expect(hooks).toEqual([["enter", 2], ["occlude", 1]]);
  expect(router.ring("/a")).toBe(ZONE_RING.OCCLUDED);
  expect(b.canvas()).toBeUndefined();

  // The governor may now reclaim what the occluded room holds.
  expect(api.vram_reclaim(510 * MiB, b.clock)).toBe(1);
  expect(api.vram_next_evict()).toBe(lease);

  expect(requests).toEqual(["/b", "/b.css"]);
  router.dispose();
});

test("each zone adopts the stylesheets of its own page from one shared cache", async () => {
  const { router, zone, requests, burn, visit } = open_book();

  await visit("/b");
  await burn(0);
  await visit("/c");
  await burn(200);

  const sheets = title => zone(title).shadowRoot.adoptedStyleSheets;
  const [shared] = sheets("/a");

  // One fetch and one CSSStyleSheet for each URL, in the order of the head.
  expect(requests).toEqual(["/b", "/b.css", "/c"]);
  expect(sheets("/b").map(sheet => sheet.text)).toEqual(["#title { color: gold }", "/* /b.css */", "#title { color: red }"]);
  expect(sheets("/c").map(sheet => sheet.text)).toEqual(["#title { color: gold }", "/* /b.css */", "#title { color: blue }"]);
  expect(sheets("/b")[0]).toBe(shared);
  expect(sheets("/c")[0]).toBe(shared);
  expect(sheets("/c")[1]).toBe(sheets("/b")[1]);
  expect(sheets("/b")[1].baseURL).toBe(absolute("/b.css"));

  // The same #title rule of two rooms never meets in one scope.
  expect(sheets("/c")[2]).not.toBe(sheets("/b")[2]);
  expect(Sheet.made).toHaveLength(5);
  router.dispose();
});

test("Back and Forward wake an occluded zone with a burn and no teardown", async () => {
  const b = open_book();
  const { api, router, zone, state, hooks, mounts, requests, burn, pop } = b;

  await b.visit("/b");
  await burn(0);
  const [first, second] = [zone("/a"), zone("/b")];
  hooks.length = 0;

  for (const [path, from, awake, asleep, id] of [["/a", 200, first, second, 1], ["/b", 400, second, first, 2]]) {
    pop(path);

    // The room is live before the popstate listener returns.
    expect(state()).toEqual({ [awake === first ? "/a" : "/b"]: "active", [asleep === first ? "/a" : "/b"]: "leaving" });
    expect(awake.style).toMatchObject({ contentVisibility: "visible", contain: "none", zIndex: "1", pointerEvents: "" });
    expect(awake.inert).toBe(false);
    expect(awake.hasAttribute("aria-hidden")).toBe(false);
    expect(router.active).toBe(absolute(path));

    await Promise.resolve();
    expect([api.transition_phase(), api.transition_mode()]).toEqual([TRANSITION_PHASE.REVEALING, TRANSITION_MODE.THROUGH]);

    await burn(from, 100);
    expect(asleep.style.clipPath).toStartWith("polygon(evenodd,");
    await burn(from + 100);

    expect(asleep.getAttribute("data-folly-zone")).toBe("occluded");
    expect(api.transition_phase()).toBe(TRANSITION_PHASE.IDLE);
    expect(hooks.splice(0)).toEqual([["resume", id], ["enter", id], ["occlude", 3 - id]]);
  }

  // The same hosts and roots, one mount each, no second request.
  expect([zone("/a"), zone("/b")]).toEqual([first, second]);
  expect(first.shadowRoot.children[0]).toBe(b.first);
  expect(mounts.map(zone => zone.id)).toEqual([1, 2]);
  expect(requests).toEqual(["/b", "/b.css"]);
  router.dispose();
});

test("a return during the burn keeps the returning zone awake and occludes the other", async () => {
  const { router, state, hooks, burn, pop, api, visit } = open_book();

  await visit("/b");
  await burn(0, 100);
  expect(state()).toEqual({ "/a": "leaving", "/b": "active" });

  pop("/a");
  expect(state()).toEqual({ "/a": "active", "/b": "leaving" });

  await burn(100);
  await burn(300);
  expect(state()).toEqual({ "/a": "active", "/b": "occluded" });
  // The interrupted burn puts /a away for a moment. Then /a resumes.
  expect(hooks).toEqual([["enter", 2], ["occlude", 1], ["resume", 1], ["enter", 1], ["occlude", 2]]);
  expect([router.ring("/a"), router.ring("/b")]).toEqual([ZONE_RING.ACTIVE, ZONE_RING.OCCLUDED]);
  expect(api.transition_phase()).toBe(TRANSITION_PHASE.IDLE);
  router.dispose();
});

test("an evicted zone leaves the document and reports it", async () => {
  const { router, state, hooks, burn, zone, visit } = open_book({ max_parked: 1 });

  await visit("/b");
  await burn(0);
  const first = zone("/a");

  await visit("/d");
  await burn(200);

  expect(state()).toEqual({ "/b": "occluded", "/d": "active" });
  expect(first.parentNode).toBeNull();
  expect(hooks).toEqual([["enter", 2], ["occlude", 1], ["enter", 3], ["evict", 1], ["unmount", 1], ["occlude", 2]]);
  expect(router.ring("/a")).toBe(ZONE_RING.COLD);
  router.dispose();
});

test("without a burn the old zone is occluded at once", async () => {
  for (const options of [{ reduced: true }, { mode: "off" }]) {
    const { router, state, hooks, zone, pop, api, doc } = open_book(options);

    expect(await router.navigate("/b")).toBe(true);
    expect(state()).toEqual({ "/a": "occluded", "/b": "active" });
    expect(zone("/a").style).toMatchObject(occluded);
    expect(hooks).toEqual([["occlude", 1], ["enter", 2]]);
    expect(api.transition_phase()).toBe(TRANSITION_PHASE.IDLE);
    expect(doc.body.children.some(node => node.tag === "canvas")).toBe(false);

    pop("/a");
    expect(state()).toEqual({ "/a": "active", "/b": "occluded" });
    router.dispose();
  }
});

test("a click on a link inside a shadow zone enters the router", async () => {
  const { doc, router, state, burn } = open_book();
  const link = Object.assign(doc.createElement("a"), { isContentEditable: false });
  link.setAttribute("href", "/d");

  // The document sees the host as the target of the event.
  const click = Object.assign(new Event("click", { cancelable: true }), {
    button: 0, detail: 1, clientX: 400, clientY: 300, composedPath: () => [link],
  });
  doc.dispatchEvent(click);

  expect(click.defaultPrevented).toBe(true);
  await burn(0);
  await burn(200);
  expect(state()).toEqual({ "/a": "occluded", "/d": "active" });
  expect(router.active).toBe(absolute("/d"));
  router.dispose();
});

test("?gpu=off starts no router and leaves the static page as it is", () => {
  const doc = {
    URL: absolute("/a?gpu=off"), defaultView: {},
    querySelectorAll() { throw new Error("the page was read"); },
  };

  expect(create_zone_router({ document: doc, isolation: "shadow" })).toBeNull();
});
