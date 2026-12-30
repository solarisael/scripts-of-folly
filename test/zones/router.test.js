import { expect, test } from "bun:test";
import { create_zone_router, ZONE_RING } from "../../src/zones/index.js";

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
  let idle, next;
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
      for (const frame of [...frames]) if (frames.delete(frame)) frame();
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
        return {
          title,
          querySelector: () => null,
          querySelectorAll: selector => (selector === "main" ? [root] : []),
        };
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
