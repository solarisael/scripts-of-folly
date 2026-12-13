import { expect, test } from "bun:test";
import { create_visible_clip } from "../../src/gpu/visibility.js";

const VISIBLE = {
  display: "block",
  visibility: "visible",
  opacity: "1",
  overflow: "visible",
  overflowX: "visible",
  overflowY: "visible",
};

// An 800 x 600 viewport. An element reports `rect` as its layout box and
// `style` as its computed style.
function make_page() {
  const root = { clientWidth: 800, clientHeight: 600 };
  const document_value = { visibilityState: "visible", documentElement: root };
  const view = {
    innerWidth: 800,
    innerHeight: 600,
    getComputedStyle: (element) => element.style ?? VISIBLE,
  };

  return {
    element: (rect, parentElement = null, style) => ({
      style,
      parentElement,
      getBoundingClientRect: () => rect,
    }),
    reader: (options) => create_visible_clip(document_value, view, options),
  };
}

test("a target before its capture clips the tile of its box and padding, as its drawn item will", () => {
  const page = make_page();
  const target = page.element({ left: 100, top: 590, width: 200, height: 40 });
  const visible_clip = page.reader();
  const clip = { left: 92, top: 582, right: 308, bottom: 600 };

  expect(visible_clip({ target, padding: 8 })).toEqual(clip);
  expect(visible_clip({ target, width: 216, height: 56 })).toEqual(clip);
});

test("a halo that reaches the screen admits a target whose box is still below it", () => {
  const page = make_page();
  const target = page.element({ left: 100, top: 604, width: 200, height: 40 });
  const visible_clip = page.reader();

  expect(visible_clip({ target })).toBeNull();
  expect(visible_clip({ target, padding: 8 })).toEqual({ left: 92, top: 596, right: 308, bottom: 600 });
});

test("a pre-roll admits a target up to one viewport height off screen, vertically only", () => {
  const page = make_page();
  const below = page.element({ left: 100, top: 1100, width: 200, height: 40 });
  const above = page.element({ left: 100, top: -580, width: 200, height: 40 });
  const beyond = page.element({ left: 100, top: 1250, width: 200, height: 40 });
  const aside = page.element({ left: 900, top: 100, width: 200, height: 40 });
  const draw_gate = page.reader();
  const pre_roll = page.reader({ pre_roll: true });

  expect(draw_gate({ target: below, padding: 8 })).toBeNull();
  expect(pre_roll({ target: below, padding: 8 })).toEqual({ left: 92, top: 1092, right: 308, bottom: 1148 });
  expect(pre_roll({ target: above, padding: 8 })).toEqual({ left: 92, top: -588, right: 308, bottom: -532 });
  expect(pre_roll({ target: beyond, padding: 8 })).toBeNull();
  expect(pre_roll({ target: aside, padding: 8 })).toBeNull();
});

test("a pre-roll still stops at the edge of a clipping ancestor", () => {
  const page = make_page();
  const box = page.element(
    { left: 0, top: 0, right: 800, bottom: 500 },
    null,
    { ...VISIBLE, overflow: "hidden" },
  );
  const inside = page.element({ left: 100, top: 480, width: 200, height: 40 }, box);
  const cut_off = page.element({ left: 100, top: 1100, width: 200, height: 40 }, box);
  const pre_roll = page.reader({ pre_roll: true });

  expect(pre_roll({ target: cut_off, padding: 8 })).toBeNull();
  expect(pre_roll({ target: inside, padding: 8 })).toEqual({ left: 92, top: 472, right: 308, bottom: 500 });
});
