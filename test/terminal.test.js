import { expect, test } from "bun:test";
import { gpu_lifecycle } from "../src/gpu/admission.js";
import { create_terminal_runtime } from "../src/terminal/runtime.js";

async function with_terminal(run) {
  const clock = new Map();
  const motion = new EventTarget();
  const document = Object.assign(new EventTarget(), {
    documentElement: { dataset: {} },
    hidden: false,
  });
  let frames = 0;
  let report_visibility;
  class HTMLNode {
    getBoundingClientRect() { return { width: 64, height: 24, left: 0, top: 0 }; }
  }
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
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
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
    await run({
      host,
      mount(load_gpu) {
        runtime = create_terminal_runtime(host, new Canvas(), { load_gpu });

        return runtime;
      },
      visible: (value) => report_visibility(value),
      draw() {
        for (const [id, frame] of [...clock]) {
          clock.delete(id);
          frame(16);
        }
      },
    });
  } finally {
    runtime?.dispose();
    for (const name of Object.keys(globals)) {
      if (descriptors[name]) Object.defineProperty(globalThis, name, descriptors[name]);
      else delete globalThis[name];
    }
  }
}

test("offscreen terminals do not load, and a disposed late load cannot render", async () => {
  await with_terminal(async ({ host, mount, visible, draw }) => {
    const backend = Promise.withResolvers();
    let loads = 0;
    let draws = 0;
    let releases = 0;
    const runtime = mount(() => {
      loads++;

      return backend.promise;
    });

    visible(false);
    expect(loads).toBe(0);
    expect(host.dataset.follyTerminalRenderer).toBe("static");

    visible(true);
    expect(host.dataset.follyTerminalRenderer).toBe("loading");
    expect(loads).toBe(1);
    runtime.dispose();
    backend.resolve({
      render: () => draws++,
      dispose: () => releases++,
    });
    await backend.promise;
    draw();

    expect(host.dataset.follyTerminalRenderer).toBe("static");
    expect(releases).toBe(1);
    expect(draws).toBe(0);
  });
});

test("Terminal keeps native styling until first settlement", async () => {
  await with_terminal(async ({ host, mount, visible, draw }) => {
    const first = Promise.withResolvers();
    const runtime = mount(async () => ({
      rune_count: 1,
      render: () => first.promise,
      dispose() {},
    }));
    visible(true);
    await Promise.resolve();
    draw();

    expect(host.dataset.follyTerminalRenderer).toBe("loading");
    first.resolve();
    await first.promise;
    expect(host.dataset.follyTerminalRenderer).toBe("vgpu");
    runtime.dispose();
    expect(host.dataset.follyTerminalRenderer).toBe("static");
  });
});

test("stopping the document releases a terminal with a queued frame", async () => {
  await with_terminal(async ({ host, mount, visible, draw }) => {
    let draws = 0, releases = 0;
    mount(async () => ({
      rune_count: 1,
      render() { draws++; },
      dispose() { releases++; },
    }));
    visible(true);
    await Promise.resolve();
    gpu_lifecycle(host.ownerDocument).stop();
    draw();

    expect(releases).toBe(1);
    expect(draws).toBe(0);
    expect(host.dataset.follyTerminalRenderer).toBe("static");
  });
});

test("a disconnected terminal withdraws a queued device request before acquisition", async () => {
  await with_terminal(async ({ host, mount, visible }) => {
    const lifecycle = gpu_lifecycle(host.ownerDocument);
    let acquired = 0;
    const runtime = mount((_, { signal }) => lifecycle.open(() => {
      acquired++;

      return { dispose() {} };
    }, { signal }));

    visible(true);
    runtime.dispose();
    await lifecycle.open(() => ({}));

    expect(acquired).toBe(0);
    expect(host.dataset.follyTerminalError).toBeUndefined();
  });
});

test("a cancelled terminal returns to static without retrying or reporting device failure", async () => {
  await with_terminal(async ({ host, mount, visible }) => {
    let loads = 0;
    mount(async () => {
      loads++;
      throw new DOMException("Route replaced", "AbortError");
    });
    visible(true);
    await Promise.resolve();
    visible(false);
    visible(true);
    expect(loads).toBe(1);
    expect(host.dataset.follyTerminalRenderer).toBe("static");
    expect(host.dataset.follyTerminalError).toBeUndefined();
  });
});
