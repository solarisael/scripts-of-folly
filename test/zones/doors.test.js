import { expect, test } from "bun:test";
import { create_spatial, SPATIAL_LOD } from "../../src/spatial/index.js";
import { atlas_doors, click_url, destination, link_url } from "../../src/zones/doors.js";

const here = new URL("https://book.test/part/one?edition=2#top");
const doc = { location: here, querySelector: () => null };

// Only simple tag and presence selectors are needed at this DOM boundary.
function element(tag, attributes = {}, parent = null) {
  return {
    parent,
    getAttribute: (name) => attributes[name] ?? null,
    matches(selectors) {
      return selectors.split(",").some((selector) => {
        const [name, attr] = selector.trim().split(/[\[\]]/);
        return (!name || name === tag) && (!attr || Object.hasOwn(attributes, attr));
      });
    },
    closest(selector) {
      return this.matches(selector) ? this : parent?.closest(selector) ?? null;
    },
  };
}

function click(target, init) {
  const path = [];
  for (let node = target; node; node = node.parent) path.push(node);

  return { button: 0, target, composedPath: () => path, ...init };
}

test("resolve static paths with the document base but leave same-document jumps native", () => {
  const based = { ...doc, baseURI: "https://book.test/appendix/" };
  expect(destination(based, "two#notes")).toBe("https://book.test/appendix/two#notes");
  expect(destination(doc, "?edition=3#notes")).toBe("https://book.test/part/one?edition=3#notes");
  expect(destination(doc, "//BOOK.test:443/two")).toBe("https://book.test/two");
  expect(destination({ location: new URL("http://book.test") }, "/two")).toBe("http://book.test/two");

  for (const href of [null, "", " #top", "#", "?edition=2#", "./one?edition=2#other", here.href]) {
    expect(destination(doc, href)).toBeNull();
  }
});

test("reject escapes from either side of the navigation before a hint or click", () => {
  for (const href of [
    "https://[invalid", "//book.test:8443/", "http://book.test/", "//book.test.evil/",
    "https://user@book.test/", "blob:https://book.test/id", "javascript:void(0)", "mailto:a@book.test",
    "data:text/html,<main>two</main>",
    "/two?gpu=off", "/two?edition=2&gpu=on&g%70u=off#notes",
  ]) {
    expect(destination(doc, href)).toBeNull();
  }
  expect(destination({ location: new URL("https://book.test/?gpu=off") }, "/two")).toBeNull();
  expect(destination({ ...doc, baseURI: "https://other.test/" }, "two")).toBeNull();
  expect(destination(doc, "/two?gpu=on")).toBe("https://book.test/two?gpu=on");
});

test("hints and clicks both honor native link attributes and inherited targets", () => {
  for (const attributes of [
    { target: "_blank" }, { target: "_parent" }, { target: "_top" }, { target: "reader" },
    { download: "" }, { "data-zone-off": "" },
    { rel: "author EXTERNAL" }, { rel: "noreferrer" }, { ping: "/stats" },
    { referrerpolicy: "origin" }, { attributionsrc: "" },
  ]) {
    const anchor = element("a", { href: "/two", ...attributes });
    expect(link_url(doc, anchor)).toBeNull();
    expect(click_url(doc, click(anchor))).toBeNull();
  }

  const based = { ...doc, querySelector: () => element("base", { target: "_blank" }) };
  expect(link_url(based, element("a", { href: "/two" }))).toBeNull();
  expect(link_url(based, element("a", { href: "/two", target: "_SELF" }))).toBe("https://book.test/two");
  const native = element("nav", { "data-zone-off": "" });
  expect(link_url(doc, element("a", { href: "/two" }, native))).toBeNull();
});

test("only uncanceled primary activations outside native controls enter the router", () => {
  const anchor = element("a", { href: "two" });
  const span = element("span", {}, anchor);
  expect(click_url(doc, click(span))).toBe("https://book.test/part/two");

  for (const { target = span, ...init } of [
    { ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true },
    { button: 1 }, { button: 2 }, { defaultPrevented: true }, { cancelable: false },
    { target: null }, { target: { nodeType: 3, parentElement: anchor } },
    { target: element("a") }, { target: element("input", {}, anchor) },
    { target: element("span", {}, element("button", {}, anchor)) },
    { target: { ...span, isContentEditable: true } },
    { target: element("span", { "data-zone-off": "" }, anchor) },
  ]) {
    expect(click_url(doc, click(target, init))).toBeNull();
  }
});

test("a click finds its link across nested shadow roots and through slots", () => {
  const root = { nodeType: 11 };
  const anchor = element("a", { href: "two" });
  const card = element("folly-card", {}, anchor), icon = element("svg"), slot = element("slot");
  const two = "https://book.test/part/two";

  for (const path of [
    // The link is outside the shadow root of the target.
    [icon, root, card, anchor],
    [icon, root, element("folly-icon"), root, card, anchor],
    // The link is in the shadow root that has the slot of the target.
    [element("span"), slot, anchor, root, element("folly-card")],
  ]) expect(click_url(doc, click(path[0], { composedPath: () => path }))).toBe(two);

  for (const path of [
    [icon, root, element("folly-card")],
    [element("button"), root, card, anchor],
    [anchor, root, element("folly-card", { "data-zone-off": "" })],
  ]) expect(click_url(doc, click(path[0], { composedPath: () => path }))).toBeNull();
});

test("atlas doors use CSS picking, approach padding and the live LOD; disposal silences focus", () => {
  const atlas = create_spatial({ width: 800, height: 600, dpr: 2 });
  const hints = [];
  const router = { hint: (url, priority) => hints.push([url, priority]) };
  const doors = atlas_doors(router, atlas, (id, lod) => {
    if (id === 8) return null;
    return lod === SPATIAL_LOD.MICRO ? `/room/${id}` : `/island/${id}`;
  });

  atlas.node({ id: 7, x: 0, y: 0, radius: 5 });
  atlas.fly_to({ zoom: 0.4, instant: true });
  doors.hover(420, 300);
  doors.proximity(420, 300, 24);
  doors.proximity(400, 300);
  doors.hover(400, 300);
  atlas.fly_to({ zoom: 4, instant: true });
  doors.focus(7);
  doors.focus(8);
  doors.proximity(400, 300);
  doors.proximity(400, 300);
  doors.proximity(10, 10);
  doors.proximity(400, 300);
  atlas.dispose();
  doors.proximity(400, 300);
  doors.focus(7);
  doors.hover(400, 300);

  expect(hints).toEqual([
    ["/island/7", 2], ["/island/7", 3], ["/room/7", 3], ["/room/7", 2], ["/room/7", 2],
  ]);
});
