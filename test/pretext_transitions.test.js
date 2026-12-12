import { expect, test } from "bun:test";
import { transition_pretext_content } from "../src/pretext/transitions.js";

// Detached fragments use the native animation path without opening a GPU.
function sentence() {
  const classes = new Set();
  const animations = [];
  const incoming = Promise.withResolvers();
  const fragment = {
    animate() {
      const done = Promise.withResolvers();
      const animation = {
        finished: done.promise,
        finish: done.resolve,
        cancellations: 0,
        cancel() {
          animation.cancellations++;
          done.reject(new DOMException("Cancelled", "AbortError"));
        },
      };
      animations.push(animation);

      if (root.innerHTML !== "old") incoming.resolve(animation);

      return animation;
    },
  };
  const root = Object.assign(new EventTarget(), {
    nodeType: 1,
    isConnected: false,
    innerHTML: "old",
    ownerDocument: {
      defaultView: {
        CustomEvent,
        getComputedStyle: () => ({ getPropertyValue: () => "" }),
      },
    },
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
    },
    matches: () => false,
    querySelectorAll: () => [fragment],
  });

  return { root, classes, animations, incoming: incoming.promise };
}

test("an aborted request cannot interrupt the current sentence; leaving cancels its exit", async () => {
  const { root, animations, classes } = sentence();
  const route = new AbortController();
  const playing = transition_pretext_content(root, "next", {
    signal: route.signal,
  });
  const skipped = await transition_pretext_content(root, "stale", {
    signal: AbortSignal.abort(),
  });

  expect(skipped).toBe(false);
  expect(animations[0].cancellations).toBe(0);
  expect(classes.has("sol__pretext_transitioning")).toBe(true);

  route.abort();
  expect(animations[0].cancellations).toBe(1);
  expect(classes.has("sol__pretext_transitioning")).toBe(false);
  expect(await playing).toBe(false);
  expect(root.innerHTML).toBe("old");
});

test("a superseded owner cannot cancel the replacement, even during its entrance", async () => {
  const { root, animations, classes, incoming } = sentence();
  const old = new AbortController();
  const route = new AbortController();
  const first = transition_pretext_content(root, "stale", {
    signal: old.signal,
  });
  const second = transition_pretext_content(root, "new", {
    signal: route.signal,
  });

  expect(await first).toBe(false);
  expect(animations[0].cancellations).toBe(1);
  animations[1].finish();
  const entrance = await incoming;
  old.abort();

  expect(entrance.cancellations).toBe(0);
  expect(classes.has("sol__pretext_transitioning")).toBe(true);
  route.abort();
  expect(await second).toBe(false);
  expect(entrance.cancellations).toBe(1);
  expect(root.innerHTML).toBe("new");
  expect(classes.has("sol__pretext_transitioning")).toBe(false);
});

test("a standalone sentence still completes both phases without a host signal", async () => {
  const { root, animations, classes, incoming } = sentence();
  const playing = transition_pretext_content(root, "new");
  animations[0].finish();
  const entrance = await incoming;
  entrance.finish();

  expect(await playing).toBe(true);
  expect(root.innerHTML).toBe("new");
  expect(classes.has("sol__pretext_transitioning")).toBe(false);
});

test("a sentence removed while the shader module opens never starts playback", async () => {
  const { root, animations, classes } = sentence();
  root.isConnected = true;
  const playing = transition_pretext_content(root, "late");
  root.isConnected = false;

  expect(await playing).toBe(false);
  expect(animations).toHaveLength(0);
  expect(root.innerHTML).toBe("old");
  expect(classes.has("sol__pretext_transitioning")).toBe(false);
});
