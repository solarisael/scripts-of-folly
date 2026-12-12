import { expect, test } from "bun:test";
import { create_terminal_runtime } from "../src/terminal/runtime.js";

test("offscreen terminals do not load, and a disposed late load cannot render", async () => {
  const backend = Promise.withResolvers();
  const clock = new Map();
  const motion = new EventTarget();
  const document = Object.assign(new EventTarget(), {
    documentElement: { dataset: {} },
    hidden: false,
  });
  let frames = 0;
  let report_visibility;
  let loads = 0;
  let draws = 0;
  let releases = 0;
  class HTMLNode {}
  class Canvas extends HTMLNode {}
  class Observer {
    observe() {}
    disconnect() {}
  }
  class IntersectionObserver extends Observer {
    constructor(callback) {
      super();
      report_visibility = (visible) => callback([{ isIntersecting: visible }]);
    }
  }
  const globals = {
    document,
    HTMLElement: HTMLNode,
    HTMLCanvasElement: Canvas,
    ResizeObserver: Observer,
    MutationObserver: Observer,
    IntersectionObserver,
    matchMedia: () => motion,
    requestAnimationFrame(callback) {
      clock.set(++frames, callback);
      return frames;
    },
    cancelAnimationFrame(frame) {
      clock.delete(frame);
    },
  };
  const descriptors = Object.getOwnPropertyDescriptors(globalThis);
  const panel = Object.assign(new HTMLNode(), { dataset: {} });
  const host = Object.assign(new HTMLNode(), {
    dataset: {},
    ownerDocument: document,
    isConnected: true,
    querySelector: () => panel,
  });
  let runtime;

  try {
    for (const [name, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, name, { value, configurable: true });
    }
    runtime = create_terminal_runtime(host, new Canvas(), {
      load_gpu() {
        loads++;
        return backend.promise;
      },
    });
    report_visibility(false);
    expect(loads).toBe(0);
    expect(host.dataset.follyTerminalRenderer).toBe("static");

    report_visibility(true);
    expect(host.dataset.follyTerminalRenderer).toBe("loading");
    expect(loads).toBe(1);
    runtime.dispose();
    backend.resolve({
      render: () => draws++,
      dispose: () => releases++,
    });
    await backend.promise;
    for (const frame of clock.values()) frame(16);

    expect(host.dataset.follyTerminalRenderer).toBe("static");
    expect(releases).toBe(1);
    expect(draws).toBe(0);
  } finally {
    runtime?.dispose();
    for (const name of Object.keys(globals)) {
      if (descriptors[name]) Object.defineProperty(globalThis, name, descriptors[name]);
      else delete globalThis[name];
    }
  }
});
