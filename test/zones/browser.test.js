import { expect, test } from "bun:test";
import { read_zone, watch_browser } from "../../src/zones/browser.js";

const current = "https://book.test/part/one/";
const next = "https://book.test/other/two/";

function head(href) {
  const base = href === undefined ? null : { getAttribute: () => href };
  return {
    baseURI: base ? new URL(href, current).href : current,
    querySelector: () => base,
  };
}

function load({ live, incoming, type = "basic", mime = "text/html", ...response } = {}) {
  const view = {
    document: head(live),
    DOMParser: class {
      parseFromString() {
        return { ...head(incoming), title: "Two", querySelectorAll: () => [{}] };
      }
    },
  };

  const fetch = async () => ({
    ok: true, status: 200, url: next, type, headers: new Headers({ "Content-Type": mime }),
    arrayBuffer: () => new ArrayBuffer(0), ...response,
  });

  return read_zone(view, fetch, "main", next, new AbortController().signal);
}

test("admit direct HTML responses, not redirects, cross-origin replies or other media", async () => {
  expect((await load({ mime: "Text/HTML \t; charset=utf-8" })).title).toBe("Two");
  expect((await load({ type: "default", url: "" })).url).toBe(next);
  expect((await load({ url: "./" })).url).toBe(next);

  for (const response of [
    { redirected: true }, { url: current }, { url: "https://elsewhere.test/other/two/" },
    { type: "opaque" }, { type: "cors" }, { mime: "text/plain" }, { mime: "text/htmlx" },
  ]) {
    await expect(load(response)).rejects.toThrow("Expected HTML");
  }
});

test("bases follow the target path only when both heads omit them", async () => {
  const live = "../assets/";
  expect((await load()).url).toBe(next);
  expect((await load({ live, incoming: "../../part/assets/" })).url).toBe(next);

  for (const bases of [{ live, incoming: live }, { live }, { incoming: "/elsewhere/" }]) {
    await expect(load(bases)).rejects.toThrow("compatible base");
  }
});

function queue() {
  const pending = new Map();
  let serial = 0;

  return {
    request(callback) {
      const id = serial++;
      pending.set(id, callback);
      return id;
    },
    cancel: id => pending.delete(id),
    get size() { return pending.size; },
    tick() {
      const batch = [...pending.values()];
      pending.clear();
      for (const callback of batch) callback();
    },
  };
}

function paint_source() {
  let listener;
  return {
    Observer: class {
      static supportedEntryTypes = ["paint"];
      constructor(callback) { this.callback = callback; }
      observe() { listener = this.callback; }
      disconnect() { listener = undefined; }
    },
    get watching() { return Boolean(listener); },
    present(name) {
      listener?.({ getEntriesByName: key => key === name ? [{ name }] : [] });
    },
  };
}

const link = {
  getAttribute: name => name === "href" ? next : null,
  matches: selector => selector === "a[href]",
  closest: () => null,
};
const root = { querySelectorAll: () => [link] };

function browser({ paint, timer, on_idle, connection, restricted = false } = {}) {
  const frames = queue(), tasks = queue();
  const controller = new AbortController();
  const events = [], listeners = {};

  const view = Object.assign(new EventTarget(), {
    navigator: { connection }, innerWidth: 0, innerHeight: 0, PerformanceObserver: paint?.Observer,
    performance: { getEntriesByName: () => [] },

    requestAnimationFrame: frames.request, cancelAnimationFrame: frames.cancel,
    setTimeout: tasks.request, clearTimeout: tasks.cancel,
  });

  if (!timer) {
    view.requestIdleCallback = tasks.request;
    view.cancelIdleCallback = tasks.cancel;
  }

  const doc = {
    ...head(), defaultView: view, location: new URL(current),
    addEventListener(type, callback) { listeners[type] = callback; },
  };

  let idle = false;
  const api = {
    zone_set_network_policy(saver, slow) { restricted = saver || slow; },
    zone_mark_first_paint() { events.push("paint"); },
    zone_set_idle(value) { idle = value; },
  };

  const gate = watch_browser(doc, api, controller.signal, {
    navigate(url, origin) { events.push([url, origin]); },
    pop() { events.push("pop"); },
    hint(url) { events.push(url); gate.request_idle(); },
    drain() {
      if (!idle || restricted) return;
      events.push("dispatch");
      on_idle?.(controller, gate);
    },
  });

  return { gate, controller, frames, tasks, events, listeners };
}

test("early hints wait for contentful paint and an idle turn, even after two frames", () => {
  const paint = paint_source();
  const { gate, controller, frames, tasks, events } = browser({ paint });

  gate.after_paint(root);
  frames.tick();
  frames.tick();

  paint.present("first-paint");
  gate.request_idle();
  expect(tasks.size).toBe(0);
  expect(events).toEqual([]);

  paint.present("first-contentful-paint");
  expect(paint.watching).toBe(false);
  expect(events).toEqual(["paint"]);

  tasks.tick();
  expect(events).toEqual(["paint", next, "dispatch"]);
  expect(tasks.size).toBe(0);
  controller.abort();
});

test("a missing connection cannot clear an existing engine restriction", () => {
  const { gate, controller, frames, tasks, events } = browser({ restricted: true });
  gate.after_paint(root);

  frames.tick();
  frames.tick();
  tasks.tick();

  expect(events).toEqual(["paint", next]);
  controller.abort();
});

test("a fresh hint can dispatch after the connection leaves Save-Data", () => {
  const connection = Object.assign(new EventTarget(), { saveData: true });
  const { gate, controller, frames, tasks, events, listeners } = browser({ connection });

  gate.after_paint(root);
  frames.tick();
  frames.tick();
  tasks.tick();

  expect(events).not.toContain("dispatch");
  connection.saveData = false;
  connection.dispatchEvent(new Event("change"));

  listeners.pointerover({ composedPath: () => [link] });
  tasks.tick();
  expect(events).toEqual(["paint", next, next, "dispatch"]);
  controller.abort();
});

test("stopping before paint disconnects the observer and cancels the second frame", () => {
  const paint = paint_source();
  const { gate, controller, frames } = browser({ paint });

  gate.after_paint(root);
  frames.tick();
  controller.abort();

  expect(paint.watching).toBe(false);
  expect(frames.size).toBe(0);
});

for (const timer of [false, true]) {
  test(`replacement and stop cancel pending ${timer ? "timers" : "idle callbacks"}`, () => {
    const { gate, controller, frames, tasks, events } = browser({ timer });
    gate.after_paint(root);
    frames.tick();
    frames.tick();

    expect(tasks.size).toBe(1);
    gate.after_paint(root);
    expect(tasks.size).toBe(0);

    frames.tick();
    frames.tick();
    controller.abort();

    expect(tasks.size).toBe(0);
    expect(events).not.toContain(next);
  });
}

test("reentrant stop cannot restart the timer fallback from swap cleanup", () => {
  const { gate, frames, tasks, events } = browser({
    timer: true,
    on_idle(controller, gate) {
      controller.abort();
      gate.after_paint(root);
      gate.request_idle();
    },
  });

  gate.after_paint(root);
  frames.tick();
  expect(tasks.size).toBe(0);

  frames.tick();
  tasks.tick();
  expect(events).toEqual(["paint", next, "dispatch"]);

  expect(frames.size).toBe(0);
  expect(tasks.size).toBe(0);
});

test("ignore detached approach events and keep click origins finite in an empty viewport", () => {
  const { controller, events, listeners } = browser();
  listeners.pointerover({ composedPath: () => [] });
  listeners.focusin({ composedPath: () => [{ nodeType: 3, parentElement: link }] });

  listeners.click({
    composedPath: () => [link], button: 0, detail: 1, clientX: 0, clientY: 1,
    preventDefault() { events.push("prevented"); },
  });

  expect(events).toEqual(["prevented", [next, [0, 1]]]);
  controller.abort();
});

test("hover and focus find the link around a nested shadow root", () => {
  const { controller, events, listeners } = browser();
  const plain = { matches: () => false, closest: () => null };
  const path = [plain, { nodeType: 11 }, plain, { nodeType: 11 }, link, plain];

  listeners.pointerover({ target: plain, composedPath: () => path });
  listeners.focusin({ target: plain, composedPath: () => path });
  expect(events).toEqual([next, next]);

  // The zone that opts out is outside the shadow root of the link.
  const native = { matches: selector => selector.includes("[data-zone-off]") };
  listeners.pointerover({ target: native, composedPath: () => [link, { nodeType: 11 }, native] });
  expect(events).toEqual([next, next]);
  controller.abort();
});
