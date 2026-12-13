import { afterEach, expect, test } from "bun:test";
import { mount_reader } from "../../src/book/reader.js";

// Bun has no DOM. Hydration finds effect names on HTMLElement instances; each
// test lends that class. Every test mounts with the GPU off: the GPU text
// runtime has its own tests and needs a browser for the picture.
const own_html_element = globalThis.HTMLElement;
afterEach(() => {
  if (own_html_element === undefined) delete globalThis.HTMLElement;
  else globalThis.HTMLElement = own_html_element;
});

class ClassList extends Set {
  contains(name) {
    return this.has(name);
  }
}

function detach(node) {
  const siblings = node.parentElement?.childNodes;
  siblings?.splice(siblings.indexOf(node), 1);
  node.parentElement = null;
}

// The fake has no innerHTML: text reaches the tree only as a text node.
class FakeElement {
  constructor(document_value, tag) {
    this.nodeType = 1;
    this.localName = tag;
    this.ownerDocument = document_value;
    this.parentElement = null;
    this.childNodes = [];
    this.attributes = new Map();
    this.classList = new ClassList();
    this.dataset = {};
    this.listeners = [];
    const properties = new Map();
    this.style = {
      getPropertyValue: (name) => properties.get(name) ?? "",
      setProperty: (name, value) => properties.set(name, value),
      removeProperty: (name) => properties.delete(name),
    };
  }
  set className(value) {
    this.classList = new ClassList(value.split(" "));
  }
  set textContent(value) {
    this.replaceChildren(this.ownerDocument.createTextNode(value));
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  append(...nodes) {
    for (const node of nodes) {
      detach(node);
      node.parentElement = this;
      this.childNodes.push(node);
    }
  }
  replaceChildren(...nodes) {
    for (const node of [...this.childNodes]) detach(node);
    this.append(...nodes);
  }
  remove() {
    detach(this);
  }
  addEventListener(name, listener) {
    if (name === "click") this.listeners.push(listener);
  }
  // A disabled button receives no click, attached or not.
  click() {
    if (this.disabled) return;
    for (const listener of this.listeners) listener();
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
}

// A root with one neighbour that the page put there before the reader.
function make_root() {
  const document_value = {
    activeElement: null,
    createElement: (tag) => new FakeElement(document_value, tag),
    createTextNode: (value) => ({ nodeType: 3, nodeValue: value, parentElement: null }),
  };
  globalThis.HTMLElement = FakeElement;
  const root = document_value.createElement("main");
  root.append(document_value.createElement("aside"));
  return root;
}

// An element is [tag, ...children]; a text node is its string.
function outline(node) {
  return node.nodeType === 3
    ? node.nodeValue
    : [node.localName, ...node.childNodes.map(outline)];
}

const SHORE = {
  id: "shore",
  title: "Shore",
  paragraphs: [
    [
      { text: "She said ", material: "plain" },
      { text: "stay.", material: "whisper" },
    ],
  ],
};
const HOME = {
  id: "home",
  title: "Home",
  paragraphs: [[{ text: "At last.", material: "plain" }]],
};
const CONTROLS = ["nav", ["button", "Previous"], ["button", "Next"]];

// The views of the WASM Reader, with a record of each call.
function make_reader(passages) {
  let index = 0;
  const calls = [];
  const view = () =>
    JSON.stringify({
      index,
      passage: passages[index],
      has_previous: index > 0,
      has_next: index + 1 < passages.length,
    });
  return {
    calls,
    current() {
      calls.push("current");
      return view();
    },
    next() {
      calls.push("next");
      index = Math.min(index + 1, passages.length - 1);
      return view();
    },
    previous() {
      calls.push("previous");
      index = Math.max(index - 1, 0);
      return view();
    },
  };
}

function parts(root) {
  const [, passage, controls] = root.childNodes;
  const [previous, next] = controls.childNodes;
  return { passage, controls, previous, next };
}

test("shows the current passage beside the page's own content", () => {
  const root = make_root();
  mount_reader(root, make_reader([SHORE, HOME]), { gpu: false });
  const { passage, controls, previous, next } = parts(root);

  expect(outline(root)).toEqual([
    "main",
    ["aside"],
    ["article", ["h2", "Shore"], ["p", "She said ", ["span", "stay."]]],
    CONTROLS,
  ]);
  expect(root.dataset.passageId).toBe("shore");
  expect(controls.getAttribute("aria-label")).toBe("Passages");
  expect([previous.disabled, next.disabled]).toEqual([true, false]);
  expect([previous.type, next.type]).toEqual(["button", "button"]);
  // Mounting leaves the reader's focus where it was.
  expect(root.ownerDocument.activeElement).toBe(null);

  const whisper = passage.childNodes[1].childNodes[1];
  expect([...whisper.classList]).toEqual(["sol__text_fx", "sol__text_fx_whisper"]);
  expect(whisper.dataset.textFxHydrated).toBe("true");
});

test("keeps markup in a passage as text", () => {
  const root = make_root();
  const markup = "<img src=x onerror=alert(1)>";
  mount_reader(
    root,
    make_reader([
      {
        id: "shore",
        title: "<b>Shore</b>",
        paragraphs: [
          [
            { text: markup, material: "plain" },
            { text: "<i>stay</i> &amp; go", material: "whisper" },
          ],
        ],
      },
    ]),
    { gpu: false },
  );

  expect(outline(parts(root).passage)).toEqual([
    "article",
    ["h2", "<b>Shore</b>"],
    ["p", markup, ["span", "<i>stay</i> &amp; go"]],
  ]);
});

test("a turn shows the next passage and moves focus to its title", () => {
  const root = make_root();
  mount_reader(root, make_reader([SHORE, HOME]), { gpu: false });
  const { passage, previous, next } = parts(root);
  const whisper = passage.childNodes[1].childNodes[1];

  next.click();

  expect(outline(passage)).toEqual(["article", ["h2", "Home"], ["p", "At last."]]);
  expect(root.dataset.passageId).toBe("home");
  expect([previous.disabled, next.disabled]).toEqual([false, true]);
  expect(root.ownerDocument.activeElement).toBe(passage.childNodes[0]);
  expect(passage.childNodes[0].tabIndex).toBe(-1);

  previous.click();

  // The return makes a new Whisper element. The first one stays detached.
  expect(outline(passage)[2]).toEqual(["p", "She said ", ["span", "stay."]]);
  expect(passage.childNodes[1].childNodes[1]).not.toBe(whisper);
  expect([previous.disabled, next.disabled]).toEqual([true, false]);
});

test("a failed turn keeps the passage and its controls", () => {
  const root = make_root();
  const reader = make_reader([SHORE, HOME]);
  mount_reader(root, reader, { gpu: false });
  const { passage, previous, next } = parts(root);
  const before = outline(root);
  const title = passage.childNodes[0];

  reader.next = () => '{"index":1,"passage":{"id":"home","title":"Home"}}';
  expect(() => next.click()).toThrow();

  expect(outline(root)).toEqual(before);
  expect(passage.childNodes[0]).toBe(title);
  expect(root.dataset.passageId).toBe("shore");
  expect([previous.disabled, next.disabled]).toEqual([true, false]);
});

test("dispose removes only the reader and stops its controls", () => {
  const root = make_root();
  const reader = make_reader([SHORE, HOME]);
  const mounted = mount_reader(root, reader, { gpu: false });
  const { next } = parts(root);

  mounted.dispose();
  mounted.dispose();

  expect(outline(root)).toEqual(["main", ["aside"]]);
  expect("passageId" in root.dataset).toBe(false);

  // The caller may free the Reader now. A late click must not reach it.
  next.click();
  expect(reader.calls).toEqual(["current"]);
});
