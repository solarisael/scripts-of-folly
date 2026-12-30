import { expect, test } from "bun:test";
import { create_zone_router, ZONE_RING } from "../../src/zones/index.js";
import { engine } from "../../src/engine/index.js";
import { TRANSITION_PHASE } from "../../src/engine/abi.generated.js";
import { load } from "../../src/zones/residency.js";
import { painted } from "../../src/gpu/snapshot.js";

const absolute = path => new URL(path, "https://book.test/a").href;

function html(url) {
  return new Response(`<main>${new URL(url).pathname}</main>`, { headers: { "Content-Type": "text/html" } });
}

function main(doc, textContent) {
  return {
    textContent,
    links: [],
    querySelectorAll(selector) {
      return selector === "a[href]" ? this.links : [];
    },
    replaceWith(next) {
      if (doc.root === this) doc.root = next;
    },
  };
}

class Book extends EventTarget {
  location = new URL(absolute("/a"));
  title = "/a";
  root = main(this, this.title);
  elements = new Map();

  get URL() {
    return this.location.href;
  }
  get baseURI() {
    return this.URL;
  }
  getElementById(id) {
    return this.elements.get(id) ?? null;
  }
  querySelector() {
    return null;
  }
  querySelectorAll(selector) {
    return selector === "main" ? [this.root] : [];
  }
}

// Run the browser's paint and idle callbacks, not a timer. The next idle
// opportunity is requested after the in-memory speculative load settles.
function paint_clock(view) {
  const frames = new Set();
  let idle, next, now = 0;
  view.performance.now = () => now;
  view.tick = time => {
    now = time;
    for (const frame of [...frames]) if (frames.delete(frame)) frame(now);
  };
  view.requestAnimationFrame = callback => {
    frames.add(callback);
    return callback;
  };
  view.cancelAnimationFrame = callback => frames.delete(callback);

  view.requestIdleCallback = callback => {
    idle = callback;
    next?.resolve();
    return callback;
  };
  view.cancelIdleCallback = callback => {
    if (idle === callback) idle = undefined;
  };

  return () => {
    for (let i = 0; i < 2; i++) {
      view.tick(now + 16);
    }

    const run = idle;
    idle = undefined;
    next = Promise.withResolvers();

    run();
    return next.promise;
  };
}

function browser(doc) {
  return Object.assign(new EventTarget(), {
    document: doc,
    location: doc.location,
    navigator: {},
    CustomEvent,
    performance: { getEntriesByType: () => [] },
    matchMedia: () => ({ matches: false }),
    scrollX: 0,
    scrollY: 0,
    scrollTo(x, y) {
      this.scrollX = x;
      this.scrollY = y;
    },
    DOMParser: class {
      parseFromString(source) {
        const [, title] = /^<main>(.*)<\/main>$/.exec(source);
        const root = main(doc, title);
        const parsed = {
          title,
          querySelector: () => null,
          querySelectorAll: selector => (selector === "main" ? [root] : []),
          implementation: {
            createHTMLDocument: () => ({ adoptNode(node) { node.ownerDocument = this; } }),
          },
        };
        root.ownerDocument = parsed;
        return parsed;
      }
    },
  });
}

function open_book({ fetch = html, fade = false, ...options } = {}) {
  const doc = new Book();
  const view = (doc.defaultView = browser(doc));
  const requests = [],
    pushes = [];

  const native = Promise.withResolvers();
  doc.location.assign = url => native.resolve(["assign", url]);
  doc.location.reload = () => native.resolve(["reload", doc.URL]);

  view.fetch = (url, init) => {
    requests.push(url);
    return fetch(url, init);
  };
  view.history = {
    pushState(_state, _title, url) {
      pushes.push([url, router.ring(url), router.visited(url)]);
      doc.location.href = url;
    },
  };

  const idle = paint_clock(view);
  const transition = fade ? hold_transitions(doc) : null;
  const router = create_zone_router({ document: doc, mode: () => "fade", ...options });

  function pop(path) {
    doc.location.href = absolute(path);
    view.dispatchEvent(new Event("popstate"));
  }

  return { doc, view, router, requests, pushes, native: native.promise, pop, idle, transition };
}

// Hold the native update callback. Even a skipped transition can deliver it.
function hold_transitions(doc) {
  const classes = new Set(),
    properties = new Map();
  const updates = [],
    modes = [];
  const started = Promise.withResolvers();

  doc.documentElement = {
    classList: {
      add: name => classes.add(name),
      toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)),
    },
    style: {
      setProperty: (name, value) => properties.set(name, value),
      removeProperty: name => properties.delete(name),
    },
  };
  doc.head = { append: style => doc.elements.set(style.id, style) };
  doc.createElement = () => ({
    remove() {
      doc.elements.delete(this.id);
    },
  });

  doc.addEventListener("folly:transition-started", ({ detail }) => {
    modes.push(detail.mode);
    started.resolve();
  });
  doc.startViewTransition = update => {
    const gate = Promise.withResolvers(),
      ready = Promise.withResolvers();
    const finished = gate.promise.then(update);
    finished.then(ready.resolve, ready.reject);

    updates.push(() => {
      gate.resolve();
      return finished;
    });
    return { ready: ready.promise, finished, skipTransition: () => ready.reject(new Error("Skipped")) };
  };

  return { started: started.promise, modes, apply: () => updates.shift()() };
}

test("malformed lookups stay cold and cannot start navigation", async () => {
  const { router, requests, pushes } = open_book();
  const bad = "https://[invalid";

  expect(router.ring(bad)).toBe(ZONE_RING.COLD);
  expect(router.visited(bad)).toBe(false);
  expect(await router.navigate(bad)).toBe(false);

  expect(requests).toEqual([]);
  expect(pushes).toEqual([]);
  router.dispose();
});

test("a completed prefetch retires as a resident, not an outstanding request", async () => {
  let signal, releases = 0;
  const { router, idle } = open_book({
    prepare(zone) {
      signal = zone.signal;
      return { dispose() { releases++; } };
    },
  });

  router.hint("/b");
  await idle();
  expect(router.ring("/b")).toBe(ZONE_RING.WARM);

  router.dispose();
  expect(signal.aborted).toBe(false);
  expect(releases).toBe(1);
});

test("a click promotes the hover request through prepare and keeps the click fragment", async () => {
  const entered = Promise.withResolvers(),
    prepared = Promise.withResolvers();
  let mounted,
    releases = 0;
  const { router, requests, doc, idle } = open_book({
    prepare(zone) {
      entered.resolve(zone);
      return prepared.promise;
    },
    mount(zone) {
      mounted = zone;
    },
  });

  router.hint("/b", 3);
  idle();
  const { signal, root } = await entered.promise;

  expect(router.ring("/b")).toBe(ZONE_RING.PREFETCHING);
  const move = router.navigate("/b#notes");
  expect(signal.aborted).toBe(false);

  const resource = {
    dispose() {
      releases++;
    },
  };
  prepared.resolve(resource);
  expect(await move).toBe(true);

  expect(requests).toEqual([absolute("/b")]);
  expect(doc.URL).toBe(absolute("/b#notes"));
  expect(mounted.root).toBe(root);
  expect(mounted.prepared).toBe(resource);

  expect(releases).toBe(0);
  router.dispose();
  expect(releases).toBe(1);
});

test("forward warm and parked visits wait for the transition; cached popstate is synchronous", async () => {
  const { router, doc, requests, pushes, idle, pop, transition } = open_book({ fade: true });
  const first = doc.root;

  router.hint("/b");
  await idle();
  expect(router.ring("/b")).toBe(ZONE_RING.WARM);

  const warm = router.navigate("/b");
  expect(transition.modes).toEqual(["fade"]);
  expect(doc.root).toBe(first);
  expect(pushes).toEqual([]);

  await transition.apply();
  expect(await warm).toBe(true);
  const second = doc.root;
  expect(second.textContent).toBe("/b");

  expect(router.ring("/a")).toBe(ZONE_RING.PARKED);
  const parked = router.navigate("/a");
  expect(transition.modes).toEqual(["fade", "fade"]);
  expect(doc.root).toBe(second);

  await transition.apply();
  expect(await parked).toBe(true);
  expect(doc.root).toBe(first);

  pop("/b");
  expect(doc.root).toBe(second);
  expect(transition.modes).toEqual(["fade", "fade"]);

  expect(requests).toEqual([absolute("/b")]);
  router.dispose();
});

test("dispose inside mount retires both the committing job and a queued navigation", async () => {
  const errors = [],
    changes = [];
  const hovering = Promise.withResolvers();
  let queued,
    signal,
    handles = 0,
    preparations = 0;

  const { router, view, requests, idle } = open_book({
    fetch(url, { signal }) {
      if (url !== absolute("/hover")) return html(url);
      hovering.resolve(signal);
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    },
    prepare: () => ({
      dispose() {
        preparations++;
      },
    }),
    mount(zone) {
      if (zone.url !== absolute("/b")) return;
      signal = zone.signal;
      queued = zone.router.navigate("/queued");
      zone.router.dispose();

      return {
        dispose() {
          handles++;
        },
      };
    },
    on_error: error => errors.push(error),
    on_change: change => changes.push(change),
  });

  router.hint("/hover");
  idle();
  const speculative = await hovering.promise;
  expect(speculative.aborted).toBe(false);

  view.scrollTo(3, 91);
  expect(await router.navigate("/b")).toBe(false);
  expect(await queued).toBe(false);

  expect(signal.aborted).toBe(true);
  expect(speculative.aborted).toBe(true);
  expect(requests).toEqual([absolute("/hover"), absolute("/b")]);

  expect([view.scrollX, view.scrollY]).toEqual([3, 91]);
  expect(changes).toEqual([]);
  expect(errors).toEqual([]);

  router.dispose();
  expect([handles, preparations]).toEqual([1, 1]);
});

test("dispose before a queued transition update prevents a late push or swap", async () => {
  const mounts = [],
    errors = [];
  let signal,
    releases = 0;
  const { router, transition, pushes } = open_book({
    fade: true,
    prepare(zone) {
      signal = zone.signal;
      return {
        dispose() {
          releases++;
        },
      };
    },
    mount({ url }) {
      mounts.push(url);
    },
    on_error: error => errors.push(error),
  });

  const move = router.navigate("/b");
  await transition.started;

  router.dispose();
  expect(await move).toBe(false);
  expect(signal.aborted).toBe(true);

  await transition.apply();
  expect(mounts).toEqual([absolute("/a")]);
  expect(pushes).toEqual([]);
  expect(errors).toEqual([]);
  expect(releases).toBe(1);
});

test("dispose during prepare settles before the late resource arrives and releases it once", async () => {
  const late = Promise.withResolvers(),
    released = Promise.withResolvers();
  const errors = [];
  let signal,
    count = 0;
  const { router, doc, pushes } = open_book({
    prepare(zone) {
      signal = zone.signal;
      router.dispose();
      return late.promise;
    },
    on_error: error => errors.push(error),
  });

  expect(await router.navigate("/b")).toBe(false);
  expect(signal.aborted).toBe(true);

  late.resolve({
    dispose() {
      count++;
      released.resolve();
    },
  });
  await released.promise;
  expect(count).toBe(1);
  expect(errors).toEqual([]);
  expect(pushes).toEqual([]);
  expect(doc.root.textContent).toBe("/a");
});

test("mid-mount supersession retires the unissued job; pushes see only committed Rust state", async () => {
  let superseded, winner;
  const { router, doc, requests, pushes } = open_book({
    mount(zone) {
      if (zone.url !== absolute("/b")) return;
      superseded = zone.router.navigate("/c");
      winner = zone.router.navigate("/d");
    },
  });

  expect(await router.navigate("/b")).toBe(true);
  expect(await superseded).toBe(false);
  expect(await winner).toBe(true);

  expect(requests).toEqual([absolute("/b"), absolute("/d")]);
  expect(pushes).toEqual([
    [absolute("/b"), ZONE_RING.ACTIVE, true],
    [absolute("/d"), ZONE_RING.ACTIVE, true],
  ]);

  expect(doc.root.textContent).toBe("/d");
  expect(router.visited("/c")).toBe(false);
  router.dispose();
});

test("a thrown mount reports failure but leaves readable HTML and reopens link discovery", async () => {
  const failure = new Error("mount failed"),
    errors = [],
    changes = [];
  let signal;
  const { router, doc, idle } = open_book({
    mount(zone) {
      if (zone.root.textContent !== "/b") return;
      signal = zone.signal;
      zone.root.links.push({
        closest: () => null,
        matches: () => false,
        getAttribute: name => (name === "href" ? "/c" : null),
      });
      throw failure;
    },
    on_error: (error, url) => errors.push([error, url]),
    on_change: change => changes.push(change),
  });

  expect(await router.navigate("/b#notes")).toBe(false);
  expect(errors).toEqual([[failure, absolute("/b#notes")]]);
  expect(changes).toEqual([]);

  expect(signal.aborted).toBe(true);
  expect(doc.root.textContent).toBe("/b");

  await idle();
  expect(router.ring("/c")).toBe(ZONE_RING.WARM);
  router.dispose();
});

test("parked popstate restores both axes, a decoded fragment wins, and a missing target goes to top", async () => {
  const { router, doc, view, pop } = open_book();
  doc.elements.set("note one", { scrollIntoView: () => view.scrollTo(0, 614) });

  view.scrollTo(12, 314);
  expect(await router.navigate("/b#note%20one")).toBe(true);
  expect([view.scrollX, view.scrollY]).toEqual([0, 614]);

  view.scrollTo(21, 82);
  pop("/a");
  expect([view.scrollX, view.scrollY]).toEqual([12, 314]);

  pop("/b#note%20one");
  expect([view.scrollX, view.scrollY]).toEqual([0, 614]);

  expect(await router.navigate("/c#missing")).toBe(true);
  expect([view.scrollX, view.scrollY]).toEqual([0, 0]);
  router.dispose();
});

test("cold Back refetches the evicted page without losing its scroll or adding history", async () => {
  const returned = Promise.withResolvers();
  const { router, view, requests, pushes, pop } = open_book({
    max_parked: 0,
    on_change({ url }) {
      if (url === absolute("/a")) returned.resolve();
    },
  });

  view.scrollTo(9, 510);
  expect(await router.navigate("/b")).toBe(true);
  expect(router.ring("/a")).toBe(ZONE_RING.COLD);

  view.scrollTo(3, 48);
  pop("/a");
  await returned.promise;

  expect([view.scrollX, view.scrollY]).toEqual([9, 510]);
  expect(requests).toEqual([absolute("/b"), absolute("/a")]);
  expect(pushes).toEqual([[absolute("/b"), ZONE_RING.ACTIVE, true]]);
  router.dispose();
});

test("a failed forward mount reloads the already-pushed fragment URL without an error handler", async () => {
  const { router, native } = open_book({
    mount({ root }) {
      if (root.textContent === "/b") throw new Error("mount failed");
    },
  });

  expect(await router.navigate("/b#notes")).toBe(false);
  expect(await native).toEqual(["reload", absolute("/b#notes")]);
  router.dispose();
});

for (const path of ["/a", "/a#notes"]) {
  test(`cold popstate failure reloads ${path} rather than assigning the current URL`, async () => {
    const { router, native, pop, requests, doc } = open_book({
      max_parked: 0,
      fetch: url => (url === absolute("/a") ? new Response(null, { status: 503 }) : html(url)),
    });

    expect(await router.navigate("/b")).toBe(true);
    expect(router.ring(path)).toBe(ZONE_RING.COLD);
    pop(path);

    expect(await native).toEqual(["reload", absolute(path)]);
    expect(requests).toEqual([absolute("/b"), absolute("/a")]);
    expect(doc.root.textContent).toBe("/b");
    router.dispose();
  });
}

test("prepare can read the incoming document but a resident retains only its root", async () => {
  const view = browser(new Book());
  let parsed, owner;
  const page = await load(view, {
    fetch: html,
    prepare({ document, root }) {
      parsed = document;
      owner = root.ownerDocument;
    },
  }, 2, absolute("/b"), new AbortController().signal);

  expect(parsed.title).toBe("/b");
  expect(owner).toBe(parsed);
  expect(page.root.ownerDocument).not.toBe(parsed);
  expect(page).not.toHaveProperty("document");
  expect(page.title).toBe("/b");
});

for (const outcome of ["aborted", "rejected"]) {
  test(`${outcome} preparation leaves the root in the parsed document`, async () => {
    const controller = new AbortController();
    const failure = new Error(outcome);
    let incoming;

    const page = load(browser(new Book()), {
      fetch: html,
      async prepare(zone) {
        incoming = zone;
        if (outcome === "rejected") throw failure;

        controller.abort(failure);
      },
    }, 2, absolute("/b"), controller.signal);

    await expect(page).rejects.toBe(failure);
    expect(incoming.root.ownerDocument).toBe(incoming.document);
  });
}

test("the old mount stops, then before_swap, replacement and mount run in order", async () => {
  const order = [];
  let parsed, owner;
  const { router, doc } = open_book({
    prepare({ document }) { parsed = document; },
    before_swap({ root }) {
      owner = root.ownerDocument;
      order.push("before_swap");
    },
    mount({ id }) {
      if (id === 1) return { dispose: () => order.push("dispose") };

      order.push("mount");
    },
  });
  const previous = doc.root;
  const replace = previous.replaceWith;
  previous.replaceWith = next => {
    replace.call(previous, next);
    order.push("swap");
  };

  expect(await router.navigate("/b")).toBe(true);
  expect(order).toEqual(["dispose", "before_swap", "swap", "mount"]);
  expect(owner).not.toBe(parsed);
  expect(owner).not.toBe(doc);
  router.dispose();
});

test("dispose inside before_swap leaves the old root and title in place", async () => {
  const mounts = [];
  const { router, doc } = open_book({
    before_swap: () => router.dispose(),
    mount({ url }) { mounts.push(url); },
  });
  const first = doc.root;

  expect(await router.navigate("/b")).toBe(false);
  expect(doc.root).toBe(first);
  expect(doc.title).toBe("/a");
  expect(mounts).toEqual([absolute("/a")]);
});

test("before_swap sees the live previous root; on_change sees the same prepared resource after recall", async () => {
  const calls = [];
  const prepared = { bytes: 42 };
  const { router, doc, pop } = open_book({
    prepare: () => prepared,
    before_swap: zone => calls.push(["before", doc.root, zone]),
    on_change: zone => calls.push(["after", doc.root, zone]),
  });
  const first = doc.root;
  expect(await router.navigate("/b#notes")).toBe(true);
  const second = doc.root;
  pop("/a");
  pop("/b#notes");
  const entry = { id: 2, url: absolute("/b#notes"), root: second, prepared, restored: false };
  expect(calls.slice(0, 2)).toEqual([
    ["before", first, { ...entry, previous_root: first }], ["after", second, entry],
  ]);
  expect(calls.slice(4)).toEqual([
    ["before", first, { ...entry, previous_root: first, restored: true }],
    ["after", second, { ...entry, restored: true }],
  ]);
  expect(calls[5][2].prepared).toBe(prepared);
  router.dispose();
});

test("a throwing before_swap publishes readable HTML and reports the failure", async () => {
  const failure = new Error("host failure"), errors = [], mounts = [];
  const { router, doc } = open_book({
    before_swap() { throw failure; }, on_error: error => errors.push(error),
    mount: ({ url }) => mounts.push(url),
  });
  expect(await router.navigate("/b")).toBe(false);
  expect(doc.root.textContent).toBe("/b");
  expect(doc.title).toBe("/b");
  expect(errors).toEqual([failure]);
  expect(mounts).toEqual([absolute("/a")]);
  router.dispose();
});

function burn_book(options) {
  const draws = [], clears = [], errors = [];
  const started = Promise.withResolvers(), warmed = Promise.withResolvers();
  const book = open_book({
    ...options,
    on_error(error, url) {
      expect(doc.canvas.style.display).toBe("none");
      expect(engine(doc).api.transition_phase()).toBe(TRANSITION_PHASE.IDLE);
      options?.on_error?.(error, url);
      errors.push([error, url]);
    },
    transition: {
      mode: () => "burn", cover_ms: 80, reveal_ms: 60, z_index: 91,
      colors: () => ({ ink: [0, 0, 0, 1], paper: [1, 1, 1, 1] }),
      async open_burn_painter(canvas) {
        return {
          draw: frame => draws.push(frame),
          clear() {
            clears.push(canvas.style.display);
            warmed.resolve();
          },
          dispose() {},
        };
      },
    },
  });
  const { doc, view } = book;
  view.innerWidth = 800;
  view.innerHeight = 600;
  doc.createElement = () => ({ style: {}, setAttribute() {}, remove() { this.isConnected = false; } });
  doc.body = { append(canvas) { doc.canvas = canvas; canvas.isConnected = true; } };
  doc.addEventListener("folly:transition-started", started.resolve);
  return { ...book, draws, clears, errors, warmed: warmed.promise, started: started.promise, api: engine(doc).api };
}

function click_link(doc, href) {
  const anchor = { closest: () => null, matches: () => false, getAttribute: key => key === "href" ? href : null };
  const click = Object.assign(new Event("click", { cancelable: true }), {
    button: 0, detail: 1, clientX: 200, clientY: 300,
  });
  doc.closest = selector => selector === "a[href]" ? anchor : null;
  doc.dispatchEvent(click);
  expect(click.defaultPrevented).toBe(true);
}

test("idle warms burn, a click covers during fetch and cached Back clears the reveal synchronously", async () => {
  const response = Promise.withResolvers();
  const b = burn_book({ fetch: () => response.promise });
  const { router, doc, view, api } = b;
  expect(b.draws).toEqual([]);
  b.idle();
  await b.warmed;
  expect(b.draws.map(draw => draw.progress)).toEqual([0]);
  const first = doc.root;
  click_link(doc, "/b");
  expect(b.requests).toEqual([absolute("/b")]);
  expect(doc.canvas.style.zIndex).toBe("91");
  expect(b.draws.at(-1)).toMatchObject({ origin_x: 200, origin_y: 300, progress: 0 });
  view.tick(112);
  expect(api.transition_phase()).toBe(TRANSITION_PHASE.HOLDING);
  expect(doc.root).toBe(first);
  response.resolve(html(absolute("/b")));
  await b.started;
  await Promise.resolve();
  expect(doc.root.textContent).toBe("/b");
  expect(api.transition_phase()).toBe(TRANSITION_PHASE.REVEALING);
  view.tick(142);
  expect(b.draws.at(-1).progress).toBe(0.5);
  b.pop("/a");
  expect(doc.root).toBe(first);
  expect(doc.canvas.style.display).toBe("none");
  expect(b.clears).toEqual(["none", "block"]);
  router.dispose();
});

test("a replacing navigation inherits the partially drawn veil", async () => {
  const b = burn_book();
  await b.router.warm_transition();
  const first = b.router.navigate("/b");
  b.view.tick(40);
  const second = b.router.navigate("/c");
  expect(await first).toBe(false);
  await b.started;
  expect(b.draws.at(-1).progress).toBe(0.5);
  expect(b.clears).toEqual(["none"]);
  b.view.tick(80);
  expect(await second).toBe(true);
  expect(b.doc.root.textContent).toBe("/c");
  expect(b.pushes.map(([url]) => url)).toEqual([absolute("/c")]);
  b.router.dispose();
});

for (const event of ["lost", "hide-unloaded", "hide-persisted"]) {
  test(`${event} retires a burn awaiting swap; only device loss reports a navigation failure`, async () => {
    const b = burn_book();
    await b.router.warm_transition();
    const move = b.router.navigate("/b");
    await b.started;
    if (event === "lost") engine(b.doc).lost();
    else engine(b.doc).page({ type: "pagehide", persisted: event === "hide-persisted" });

    expect(b.api.transition_phase()).toBe(TRANSITION_PHASE.IDLE);
    expect(await move).toBe(false);
    // A leaving document must not start a native navigation of its own.
    expect(b.errors.map(([, url]) => url)).toEqual(event === "lost" ? [absolute("/b")] : []);
    expect(b.doc.canvas.style.display).toBe("none");
    expect(b.clears).toEqual(["none", "block"]);
    expect(b.pushes).toEqual([]);
    b.router.dispose();
  });
}

for (const stage of ["fetch", "reject prepare", "abort prepare", "start", "before_swap", "mount"]) {
  test(`${stage} failure hides the burn before on_error`, async () => {
    const failure = stage === "abort prepare" ? new DOMException("Stopped", "AbortError") : new Error(stage);
    const fail = () => { throw failure; };
    const b = burn_book({
      fetch: stage === "fetch" ? () => Promise.reject(failure) : html,
      prepare: () => {
        if (stage === "reject prepare") return Promise.reject(failure);
        if (stage === "abort prepare") AbortSignal.abort(failure).throwIfAborted();
      },
      before_swap: stage === "before_swap" ? fail : undefined,
      mount({ id }) { if (id !== 1 && stage === "mount") fail(); },
    });
    await b.router.warm_transition();
    if (stage === "start") b.view.CustomEvent = class { constructor() { fail(); } };

    const move = b.router.navigate("/broken");
    b.view.tick(80);
    expect(b.doc.canvas.style.display).toBe("block");
    expect(b.api.transition_phase()).toBe(TRANSITION_PHASE.HOLDING);

    expect(await move).toBe(false);
    expect(b.errors).toEqual([[failure, absolute("/broken")]]);
    expect(b.doc.canvas.style.display).toBe("none");
    expect(b.api.transition_phase()).toBe(TRANSITION_PHASE.IDLE);
    b.router.dispose();
  });
}

async function revealing(options) {
  const b = burn_book(options);
  await b.router.warm_transition();
  const move = b.router.navigate("/b");
  b.view.tick(80);
  expect(await move).toBe(true);
  await Promise.resolve();
  expect(b.api.transition_phase()).toBe(TRANSITION_PHASE.REVEALING);
  return b;
}

test("a failed before_swap on cached Back releases frozen pixels before reporting", async () => {
  const failure = new Error("cannot restore");
  let clears = 0;
  const canvas = {
    width: 20, height: 10, matches: () => false, hasAttribute: () => false,
    getContext: kind => kind === "2d" ? { clearRect() { clears++; } } : null,
  };
  const b = await revealing({
    mount({ id, root }) {
      if (id !== 1) return;

      painted.add(canvas);
      root.querySelectorAll = selector => selector === "canvas" ? [canvas] : [];
      return { dispose: () => painted.delete(canvas) };
    },
    before_swap({ restored }) { if (restored) throw failure; },
    on_error() { expect(clears).toBe(1); },
  });
  expect(clears).toBe(0);

  b.pop("/a");
  expect(b.errors).toEqual([[failure, absolute("/a")]]);
  expect(b.doc.title).toBe("/a");
  expect(clears).toBe(1);
  expect([canvas.width, canvas.height]).toEqual([0, 0]);
  b.router.dispose();
  expect(clears).toBe(1);
});

test("an abort handler can promote a prefetch without covering the failure report", async () => {
  const response = Promise.withResolvers();
  let successor;
  const b = burn_book({
    fetch(url, { signal }) {
      if (url === absolute("/next")) return response.promise;

      signal.addEventListener("abort", () => { successor = b.router.navigate("/next"); });
      return new Response(null, { status: 503 });
    },
  });
  b.router.hint("/next");
  b.idle();
  await b.warmed;
  expect(b.router.ring("/next")).toBe(ZONE_RING.PREFETCHING);

  expect(await b.router.navigate("/broken")).toBe(false);
  expect(b.errors.map(([, url]) => url)).toEqual([absolute("/broken")]);
  expect(b.doc.canvas.style.display).toBe("block");
  expect(b.api.transition_phase()).toBe(TRANSITION_PHASE.COVERING);

  b.view.tick(112);
  response.resolve(html(absolute("/next")));
  expect(await successor).toBe(true);
  expect(b.doc.root.textContent).toBe("/next");
  b.router.dispose();
});

test("device loss during fetch reports once even if the request finishes late", async () => {
  const response = Promise.withResolvers();
  let signal;
  const b = burn_book({ fetch(_, init) { signal = init.signal; return response.promise; } });
  await b.router.warm_transition();
  const move = b.router.navigate("/b");
  b.view.tick(40);
  expect(b.doc.canvas.style.display).toBe("block");

  engine(b.doc).lost();
  expect(signal.aborted).toBe(true);
  expect(b.errors.map(([, url]) => url)).toEqual([absolute("/b")]);
  response.reject(signal.reason);
  expect(await move).toBe(false);
  await Promise.resolve();
  expect(b.errors).toHaveLength(1);
  expect(b.pushes).toEqual([]);
  b.router.dispose();
});

test("device loss reports a queued navigation that has not taken the veil", async () => {
  let queued;
  const b = burn_book({
    mount({ id, router }) {
      if (id !== 2) return;

      queued = router.navigate("/queued");
      engine(b.doc).lost();
    },
  });
  await b.router.warm_transition();
  const move = b.router.navigate("/b");
  b.view.tick(80);

  expect(await move).toBe(true);
  expect(await queued).toBe(false);
  expect(b.requests).toEqual([absolute("/b")]);
  expect(b.errors.map(([, url]) => url)).toEqual([absolute("/queued")]);
  b.router.dispose();
});

test("device loss reports only the latest navigation queued during mount", async () => {
  let stale, latest;
  const b = burn_book({
    mount({ id, router }) {
      if (id !== 2) return;

      stale = router.navigate("/stale");
      latest = router.navigate("/latest#notes");
      engine(b.doc).lost();
    },
  });
  await b.router.warm_transition();
  const move = b.router.navigate("/b");
  b.view.tick(80);

  expect(await move).toBe(true);
  expect(await stale).toBe(false);
  expect(await latest).toBe(false);
  expect(b.requests).toEqual([absolute("/b")]);
  expect(b.errors.map(([, url]) => url)).toEqual([absolute("/latest#notes")]);
  b.router.dispose();
});

test("device loss during prefetch promotion reports the promoted URL, not the old burn", async () => {
  const response = Promise.withResolvers();
  let promoted;
  const b = burn_book({
    fetch(url) {
      if (url === absolute("/hint")) return response.promise;

      promoted = b.router.navigate("/hint#notes");
      engine(b.doc).lost();
      return html(url);
    },
  });
  b.router.hint("/hint");
  b.idle();
  await b.warmed;
  expect(b.router.ring("/hint")).toBe(ZONE_RING.PREFETCHING);

  const stale = b.router.navigate("/stale");
  response.resolve(html(absolute("/hint")));
  expect(await stale).toBe(false);
  expect(await promoted).toBe(false);
  expect(b.requests).toEqual([absolute("/hint"), absolute("/stale")]);
  expect(b.errors.map(([, url]) => url)).toEqual([absolute("/hint#notes")]);
  b.router.dispose();
});

for (const entry of ["forward", "cached Back"]) {
  test(`device loss inside mount preserves the host error on ${entry}`, async () => {
    const failure = new Error("host mount failed");
    const back = entry === "cached Back";
    const b = burn_book({
      mount({ id, restored }) {
        if (back ? !restored : id !== 2) return;

        engine(b.doc).lost();
        throw failure;
      },
    });
    await b.router.warm_transition();
    const move = b.router.navigate("/b");
    b.view.tick(80);

    expect(await move).toBe(back);
    if (back) b.pop("/a");

    expect(b.errors).toHaveLength(1);
    expect(b.errors[0][0]).toBe(failure);
    expect(b.errors[0][1]).toBe(absolute(back ? "/a" : "/b"));
    b.router.dispose();
  });
}

test("device loss during reveal keeps the commit without reporting an error", async () => {
  const b = await revealing();
  engine(b.doc).lost();
  expect(b.doc.canvas.style.display).toBe("none");
  expect(b.api.transition_phase()).toBe(TRANSITION_PHASE.IDLE);
  expect(b.doc.root.textContent).toBe("/b");
  expect(b.errors).toEqual([]);
  b.router.dispose();
});

test("a click during reveal closes the same hole and commits the next page", async () => {
  const changed = Promise.withResolvers();
  const b = await revealing({ on_change({ id }) { if (id === 3) changed.resolve(); } });
  b.view.tick(110);
  const frame = b.draws.at(-1);
  expect(frame.progress).toBe(0.5);

  click_link(b.doc, "/c");
  expect(b.api.transition_phase()).toBe(TRANSITION_PHASE.COVERING);
  expect(b.draws.at(-1)).toMatchObject(frame);
  b.view.tick(130);
  expect(b.draws.at(-1).progress).toBe(0.25);
  b.view.tick(150);
  await changed.promise;

  expect(b.clears).toEqual(["none"]);
  expect(b.doc.root.textContent).toBe("/c");
  expect(b.pushes.map(([url]) => url)).toEqual([absolute("/b"), absolute("/c")]);
  expect(b.errors).toEqual([]);
  b.router.dispose();
});

test("a promoted prefetch takes the cover from a burning navigation without a flash", async () => {
  const response = Promise.withResolvers();
  const b = burn_book({ fetch: url => url === absolute("/c") ? response.promise : html(url) });
  b.router.hint("/c");
  b.idle();
  await b.warmed;
  expect(b.router.ring("/c")).toBe(ZONE_RING.PREFETCHING);

  const first = b.router.navigate("/b");
  b.view.tick(72);
  const second = b.router.navigate("/c");
  expect(await first).toBe(false);
  expect(b.doc.canvas.style.display).toBe("block");
  expect(b.draws.at(-1).progress).toBe(0.5);
  expect(b.clears).toEqual(["none"]);

  b.view.tick(112);
  response.resolve(html(absolute("/c")));
  expect(await second).toBe(true);
  expect(b.requests).toEqual([absolute("/c"), absolute("/b")]);
  expect(b.doc.root.textContent).toBe("/c");
  expect(b.errors).toEqual([]);
  b.router.dispose();
});

test("hiding the document during fetch removes the burn but still commits", async () => {
  const response = Promise.withResolvers();
  const b = burn_book({ fetch: () => response.promise });
  await b.router.warm_transition();
  const move = b.router.navigate("/b");
  b.view.tick(40);
  expect(b.doc.canvas.style.display).toBe("block");

  b.doc.visibilityState = "hidden";
  b.doc.dispatchEvent(new Event("visibilitychange"));
  expect(b.doc.canvas.style.display).toBe("none");
  expect(b.api.transition_phase()).toBe(TRANSITION_PHASE.IDLE);

  response.resolve(html(absolute("/b")));
  expect(await move).toBe(true);
  expect(b.doc.root.textContent).toBe("/b");
  expect(b.doc.canvas.style.display).toBe("none");
  expect(b.api.transition_phase()).toBe(TRANSITION_PHASE.IDLE);
  expect(b.errors).toEqual([]);
  b.router.dispose();
});

test("pagehide before lost during mount does not blame the queued navigation on lost", async () => {
  let queued;
  const b = burn_book({
    mount({ id, router }) {
      if (id !== 2) return;

      queued = router.navigate("/queued");
      b.view.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
      engine(b.doc).lost();
    },
  });
  await b.router.warm_transition();
  const move = b.router.navigate("/b");
  b.view.tick(80);

  expect(await move).toBe(true);
  expect(await queued).toBe(false);
  expect(b.errors).toEqual([]);
  b.router.dispose();
});

test("unmount cleanup navigate cancelled by swap is not blamed on a later mount loss", async () => {
  let from_cleanup;
  const b = burn_book({
    mount({ id, router }) {
      if (id === 1) {
        return { dispose() { from_cleanup = router.navigate("/from-cleanup"); } };
      }
      if (id === 2) engine(b.doc).lost();
    },
  });
  await b.router.warm_transition();
  const move = b.router.navigate("/b");
  b.view.tick(80);

  expect(await move).toBe(true);
  expect(await from_cleanup).toBe(false);
  expect(b.errors).toEqual([]);
  b.router.dispose();
});

test("navigating to a fallback inside on_error for an unissued lost navigation still runs", async () => {
  let queued, fallback;
  const b = burn_book({
    mount({ id, router }) {
      if (id !== 2) return;

      queued = router.navigate("/queued");
      engine(b.doc).lost();
    },
    on_error(_reason, url) {
      if (url === absolute("/queued")) fallback = b.router.navigate("/fallback");
    },
  });
  await b.router.warm_transition();
  const move = b.router.navigate("/b");
  b.view.tick(80);

  expect(await move).toBe(true);
  expect(await queued).toBe(false);
  b.view.tick(160);
  expect(await fallback).toBe(true);
  expect(b.doc.root.textContent).toBe("/fallback");
  expect(b.errors.map(([reason, url]) => [reason.message, url])).toEqual([
    ["Zone transition interrupted: lost", absolute("/queued")],
  ]);
  b.router.dispose();
});
