import { expect, spyOn, test } from "bun:test";
import { gpu_lifecycle } from "../../src/gpu/admission.js";
import { parking } from "../../src/gpu/snapshot.js";
import { composition_gpu } from "../../src/scene/composition_gpu.js";
import { scene_for } from "../../src/scene/index.js";
import { create_atlas } from "../../src/spatial/index.js";
import { open_window } from "../../src/window/index.js";
import { freeze_zone } from "../../src/zones/park.js";
import { fake_leg } from "../gpu/fake_leg.js";

const frozen = "data-zone-frozen";
const root = (...canvases) => ({ querySelectorAll: () => canvases });

function element(doc) {
  const attributes = new Map(), properties = new Map();
  const ink = {
    drawImage(image) { node.pixels = image.pixels; },
    clearRect() { node.pixels = 0; },
  };

  const node = {
    nodeType: 1, ownerDocument: doc, dataset: {}, isConnected: true,
    width: 32, height: 16, pixels: 0,
    getContext: kind => kind === "2d" ? ink : null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 32, height: 16 }),
    style: {
      getPropertyValue: key => properties.get(key) ?? "",
      setProperty: (key, value) => properties.set(key, value),
      removeProperty: key => properties.delete(key),
    },
    setAttribute: (key, value) => attributes.set(key, value),
    hasAttribute: key => attributes.has(key),
    getAttribute: key => attributes.get(key) ?? null,
    removeAttribute: key => attributes.delete(key),
    matches: selector => selector === `.${node.className}`,
    querySelectorAll: () => [],
    prepend(child) { child.parentElement = node; },
    remove() { node.parentElement = null; },
  };

  return node;
}

function page() {
  class Observer {
    observe() {}
    disconnect() {}
  }

  const view = {
    AbortController, MutationObserver: Observer, ResizeObserver: Observer,
    IntersectionObserver: class extends Observer {
      constructor(notify) {
        super();
        view.near = value => notify([{ isIntersecting: value }]);
      }
    },
    getComputedStyle: () => ({ color: "rgb(1, 2, 3)", getPropertyValue: () => "" }),
    clearTimeout() {},
  };
  const doc = { defaultView: view, createElement: () => element(doc) };
  const host = element(doc), plaque = element(doc);

  host.dataset = { follyWindowState: "live", follyWindow: "plaque" };
  plaque.className = "folly-window-canvas";
  host.prepend(plaque);

  return { doc, view, host, plaque };
}

// A WebGL submission can finish independently of the browser-facing copy.
function output(canvas) {
  const { opened } = fake_leg();
  const surface = opened.api.surface;
  let show;

  opened.api.surface = (gpu, drawing, options) => {
    show = options.present;
    return surface(gpu, drawing, options);
  };
  const resources = composition_gpu(canvas, opened);

  return {
    submit: () => resources.present(32, 16, () => 1),
    copy: pixels => show({ pixels }, 0, 0, 32, 16),
    dispose: resources.dispose,
  };
}

function park(...canvases) {
  const outputs = canvases.map(output);
  for (const producer of outputs) {
    producer.submit();
    producer.copy(1);
  }

  const parked = freeze_zone(root(...canvases));
  for (const producer of outputs) producer.dispose();

  for (const canvas of canvases) {
    if (!canvas.parentElement) continue;

    canvas.parentElement.dataset = {};
    canvas.remove();
  }
  return parked;
}

async function reopen() {
  const { doc, view, host, plaque } = page();
  const parked = park(plaque);
  const reported = Promise.withResolvers();

  scene_for(doc).compose = async canvas => {
    const producer = output(canvas);
    return {
      render() {
        producer.submit();
        queueMicrotask(() => reported.resolve({ canvas, producer }));
        return true;
      },
      dispose: producer.dispose,
    };
  };

  parked.restore();
  const handle = open_window(host, { name: "plaque", layers: [] });
  parked.sweep();

  view.near(true);
  const replacement = await reported.promise;

  return { host, plaque, handle, parked, view, ...replacement };
}

test("a render report cannot uncover a blank replacement plaque", async () => {
  const { host, plaque, handle, parked, canvas, producer } = await reopen();
  expect(handle.state).toBe("opening");
  expect(plaque.parentElement).toBe(host);

  expect(plaque.pixels).toBe(1);
  expect(plaque.style.visibility).toBe("visible");
  expect(canvas.pixels).toBe(0);

  producer.copy(2);
  expect(canvas.pixels).toBe(2);
  expect(handle.state).toBe("live");

  expect(plaque.parentElement).toBeNull();
  expect(plaque.width).toBe(0);
  parked.dispose();

  expect(canvas.pixels).toBe(2);
  handle.dispose();
});

test("closing during the first copy returns to native ink and ignores late pixels", async () => {
  const { plaque, handle, view, canvas, producer } = await reopen();
  view.near(false);

  expect(plaque.parentElement).toBeNull();
  expect(canvas.parentElement).toBeNull();
  producer.copy(3);

  expect(handle.state).toBe("waiting");
  expect(canvas.pixels).toBe(0);
  handle.dispose();
});

test("partial mount retires orphans but keeps an atlas claimed in a mount microtask", async () => {
  const { doc, host, plaque } = page();
  const atlas = element(doc), unused = element(doc);
  const parked = park(plaque, atlas, unused);

  const opening = Promise.withResolvers();
  scene_for(doc).compose = () => opening.promise;
  parked.restore();

  const queued = Promise.resolve().then(() => create_atlas(atlas));
  parked.sweep();
  await Promise.resolve();

  expect(host.dataset.follyWindow).toBeUndefined();
  expect(plaque.parentElement).toBeNull();
  expect(unused.pixels).toBe(0);

  expect(unused.hasAttribute(frozen)).toBe(false);
  expect(atlas.getAttribute(frozen)).toBe("atlas");
  expect(atlas.pixels).toBe(1);

  opening.reject(new Error("device unavailable"));
  await expect(queued).rejects.toThrow("device unavailable");

  expect(atlas.hasAttribute(frozen)).toBe(false);
  expect(atlas.pixels).toBe(0);
  gpu_lifecycle(doc).stop();
});

test("A → B → A → C transfers an unwoken plaque to the second park", () => {
  const { host, plaque } = page();
  const first = park(plaque);
  first.restore();

  const second = freeze_zone(root(plaque));
  first.dispose();

  expect(plaque.parentElement).toBe(host);
  expect(plaque.getAttribute(frozen)).toBe("window");
  expect([plaque.width, plaque.height, plaque.pixels]).toEqual([32, 16, 1]);

  second.restore();
  expect(plaque.parentElement).toBe(host);
  expect(plaque.pixels).toBe(1);

  second.dispose();
  expect(plaque.parentElement).toBeNull();
  expect(plaque.width).toBe(0);
});

test("evicting a transferred plaque before recall releases its backing store", () => {
  const { plaque } = page();
  const first = park(plaque);
  first.restore();

  const second = freeze_zone(root(plaque));
  first.dispose();
  second.dispose();

  expect(plaque.parentElement).toBeNull();
  expect(parking.has(plaque)).toBe(false);
  expect([plaque.width, plaque.height, plaque.pixels]).toEqual([0, 0, 0]);
});

test("commit rollback and a second park preserve the original atlas until the new copy", async () => {
  const canvas = element(page().doc);
  const first = output(canvas);
  first.submit();

  first.copy(1);
  freeze_zone(root(canvas)).dispose();
  expect([canvas.width, canvas.height, canvas.pixels]).toEqual([32, 16, 1]);

  const parked = freeze_zone(root(canvas));
  first.dispose();
  parked.restore();

  freeze_zone(root(canvas)).dispose();
  expect(canvas.getAttribute(frozen)).toBe("atlas");
  parked.sweep();

  const pending = output(canvas);
  const again = freeze_zone(root(canvas));
  pending.dispose();

  parked.dispose();
  again.restore();
  await Promise.resolve();

  expect(canvas.pixels).toBe(1);
  const next = output(canvas);
  next.submit();

  next.copy(2);
  again.dispose();
  expect(canvas.hasAttribute(frozen)).toBe(false);

  expect([canvas.width, canvas.height, canvas.pixels]).toEqual([32, 16, 2]);
  next.dispose();
});

test("disposing an unpainted compositor drops its hold but preserves the page canvas layout", () => {
  const canvas = element(page().doc);
  const parked = park(canvas);
  parked.restore();

  output(canvas).dispose();
  expect(canvas.hasAttribute(frozen)).toBe(false);
  expect([canvas.width, canvas.height, canvas.pixels]).toEqual([32, 16, 0]);
});

test("eviction releases all backing stores even if one context throws and another is missing", () => {
  const { doc } = page();
  const broken = element(doc), missing = element(doc), bitmap = element(doc), last = element(doc);
  const parked = park(broken, missing, bitmap, last);

  broken.getContext = () => { throw new Error("lost context"); };
  missing.getContext = () => null;
  bitmap.getContext = () => ({ transferFromImageBitmap(image) { bitmap.pixels = image; } });

  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    parked.dispose();
    expect(log).toHaveBeenCalledTimes(1);
  } finally {
    log.mockRestore();
  }

  expect(bitmap.pixels).toBeNull();
  expect(last.pixels).toBe(0);

  for (const canvas of [broken, missing, bitmap, last]) {
    expect(parking.has(canvas)).toBe(false);
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  }
});
