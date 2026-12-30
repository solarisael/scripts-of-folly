import { afterEach, expect, test } from "bun:test";
import { attach_atlas_controls, create_spatial } from "../../src/spatial/index.js";

const cleanup = [];
afterEach(() => {
  for (const dispose of cleanup) dispose();
  cleanup.length = 0;
});

function send(target, type, props, time = 0) {
  const event = Object.assign(new Event(type, { cancelable: true }), props);
  Object.defineProperty(event, "timeStamp", { value: time });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

function surface() {
  const captures = new Set(), timers = new Set();
  const motion = new EventTarget();
  const view = Object.assign(new EventTarget(), {
    matchMedia: () => motion,
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  const canvas = Object.assign(new EventTarget(), {
    ownerDocument: Object.assign(new EventTarget(), { defaultView: view }), style: { touchAction: "pan-y" },
    hasAttribute: () => canvas.tabIndex !== undefined,
    removeAttribute() { delete canvas.tabIndex; },
    focus() { canvas.ownerDocument.activeElement = canvas; },
    getBoundingClientRect: () => ({ left: 70, top: 35, height: 600 }),
    setPointerCapture(id) { captures.add(id); },
    hasPointerCapture: id => captures.has(id),
    releasePointerCapture(id) { captures.delete(id); },
  });

  function dwell() {
    for (const fn of timers) {
      timers.delete(fn);
      fn();
    }
  }

  return { canvas, view, motion, timers, captures, dwell };
}

function scene(options, page = surface()) {
  const { canvas } = page;
  const atlas = create_spatial({ width: 800, height: 600, dpr: 2 });
  const owner = new AbortController();
  atlas.signal = owner.signal;
  const controls = attach_atlas_controls(canvas, atlas, options);
  cleanup.push(controls.dispose, atlas.dispose);

  function pointer(type, dx = 0, dy = 0, time = 0, props) {
    return send(canvas, `pointer${type}`, {
      pointerId: 1, pointerType: "mouse", button: type === "move" ? -1 : 0,
      clientX: 470 + dx, clientY: 335 + dy, ...props,
    }, time);
  }

  const touch = (type, pointerId, x) => pointer(type, x, 0, 0, { pointerId, pointerType: "touch" });
  const key = (key, mods) => send(canvas, "keydown", { key, ...mods });
  const wheel = (deltaY, deltaMode = 0, ctrlKey = false) =>
    send(canvas, "wheel", { deltaY, deltaMode, ctrlKey, clientX: 570, clientY: 335 });

  return { ...page, atlas, controls, owner, pointer, touch, key, wheel };
}

function settle(atlas) {
  for (let i = 0; i < 300 && atlas.awake; i++) atlas.step(16);
  expect(atlas.awake).toBe(false);
}

test("a click picks the release pixel through the deadzone; even a coalesced drag cannot click", () => {
  const clicks = [];
  const { atlas, canvas, captures, pointer } = scene({
    padding: 2, on_select: (id, event) => clicks.push([id, event.type]),
  });
  atlas.node({ id: 7, x: 7, y: 0, radius: 1 });
  atlas.node({ id: 8, x: 50, y: 0 });
  atlas.highlight(8, 8);
  const start = atlas.view_proj;

  expect(pointer("down")).toBe(true);
  expect(canvas.ownerDocument.activeElement).toBe(canvas);
  expect([...captures]).toEqual([1]);
  pointer("move", 3, 4);
  pointer("up", 5);
  expect(captures.size).toBe(0);
  expect(atlas.view_proj).toEqual(start);
  expect([atlas.hovered, atlas.selected]).toEqual([8, 7]);

  pointer("down");
  pointer("up", 6, 0, 20);
  expect(atlas.view_proj).not.toEqual(start);
  expect(atlas.awake).toBe(true);
  const release = atlas.view_proj;
  settle(atlas);
  expect(atlas.view_proj).not.toEqual(release);
  pointer("down", -100);
  pointer("up", -100);
  expect(clicks).toEqual([[7, "pointerup"], [0, "pointerup"]]);
  expect(atlas.selected).toBe(0);
});

test("pan consumes the whole drag, glides from the latest velocity and stops under a new finger", () => {
  const { atlas, pointer } = scene();
  pointer("down", 0, 0, 0, { shiftKey: true });
  pointer("move", 4, 0, 5);
  expect(atlas.origin[0]).toBe(0);
  pointer("move", 12, 0, 10);
  pointer("move", 22, 0, 30);
  expect(atlas.origin[0]).toBe(-22);
  expect(atlas.awake).toBe(false);
  pointer("up", 22, 0, 30);
  expect(atlas.awake).toBe(true);
  settle(atlas);
  expect(atlas.origin[0]).toBe(-72);

  pointer("down", 0, 0, 40, { button: 1 });
  pointer("up", 10, 0, 50);
  atlas.step(16);
  const moving = atlas.origin;
  expect(moving[0]).toBeLessThan(-82);
  pointer("down", 0, 0, 70, { button: 2 });
  expect(atlas.origin).toEqual(moving);
  expect(atlas.awake).toBe(false);
  pointer("move", 0, 20, 80);
  pointer("up", 0, 20, 200);
  expect(atlas.origin[1]).toBe(20);
  expect(atlas.awake).toBe(false);
});

test("same-timestamp flings have bounded travel and capture loss never adds momentum", () => {
  const { atlas, canvas, pointer } = scene();
  pointer("down", 0, 0, 0, { button: 2 });
  pointer("move", 90, 120);
  pointer("up", 90, 120);
  settle(atlas);
  expect([...atlas.origin]).toEqual([-270, 360, 0]);

  pointer("down", 0, 0, 0, { button: 2 });
  pointer("move", 10, 10);
  send(canvas.ownerDocument, "lostpointercapture", { pointerId: 1 });
  pointer("up", 100, 100);
  expect([...atlas.origin]).toEqual([-280, 370, 0]);
  expect(atlas.awake).toBe(false);
});

test("a vanished pointer does not take focus, interrupt a flight or leave a phantom drag", () => {
  const { atlas, canvas, pointer, captures } = scene();
  const capture = canvas.setPointerCapture;
  atlas.pan(40, 0);
  for (const reason of ["NotFoundError", "InvalidStateError"]) {
    canvas.setPointerCapture = () => { throw new DOMException("Capture unavailable", reason); };
    expect(pointer("down")).toBe(false);
    expect(atlas.awake).toBe(true);
    expect(canvas.ownerDocument.activeElement).toBeUndefined();
  }
  canvas.setPointerCapture = capture;
  pointer("down");
  expect([...captures]).toEqual([1]);
  expect(atlas.awake).toBe(false);
});

test("missed release cannot turn bare hover or a reused pointer into a drag", () => {
  const clicks = [];
  const { pointer, atlas, captures } = scene({ on_select: id => clicks.push(id) });
  atlas.node({ id: 7, x: 50, y: 0 });
  const before = atlas.view_proj;
  pointer("down");
  pointer("move", 50, 0, 10, { buttons: 0 });
  expect(captures.size).toBe(0);
  expect(atlas.view_proj).toEqual(before);
  pointer("up", 50);

  pointer("down");
  expect(pointer("down", 50)).toBe(true);
  pointer("up", 50);
  expect(clicks).toEqual([7]);
  expect(atlas.view_proj).toEqual(before);
  expect(atlas.awake).toBe(false);
});

test("chorded buttons and unsupported presses cannot masquerade as primary clicks", () => {
  const clicks = [];
  const { pointer, atlas, captures } = scene({ on_select: id => clicks.push(id) });
  atlas.node({ id: 1, x: 0, y: 0 });
  for (const button of [-1, 3]) {
    expect(pointer("down", 0, 0, 0, { button })).toBe(false);
    expect(captures.size).toBe(0);
  }
  for (const button of [1, 2]) {
    const mask = button === 1 ? 4 : 2;
    pointer("down");
    pointer("move", 0, 0, 1, { button, buttons: mask | 1 });
    pointer("move", 0, 0, 2, { button: 0, buttons: mask });
    pointer("up", 0, 0, 3, { button });

    pointer("down");
    pointer("move", 0, 0, 4, { button, buttons: mask | 1 });
    pointer("move", 0, 0, 5, { button, buttons: 1 });
    pointer("up");

    pointer("down");
    pointer("up", 0, 0, 6, { button });
  }
  expect(clicks).toEqual([]);
  expect(atlas.selected).toBe(0);
  pointer("down");
  pointer("move", 1, 0, 7, { buttons: 1 });
  pointer("up");
  expect(clicks).toEqual([1]);
});

test("a click resolves an owned hover before dwell, including a miss", () => {
  const events = [];
  const { pointer, atlas, timers, dwell } = scene({
    on_hover: id => events.push(["hover", id]),
    on_select: id => events.push(["click", id, atlas.hovered]),
  });
  atlas.node({ id: 1, x: 0, y: 0 });
  atlas.node({ id: 2, x: 40, y: 0 });
  pointer("move");
  dwell();

  for (const dx of [40, 80]) {
    pointer("move", dx, 0, 60);
    expect(timers.size).toBe(1);
    pointer("down", dx, 0, 65);
    pointer("up", dx, 0, 70);
    expect(timers.size).toBe(0);
    dwell();
  }
  expect(events).toEqual([
    ["hover", 1], ["hover", 2], ["click", 2, 2], ["hover", 0], ["click", 0, 0],
  ]);
  expect([atlas.hovered, atlas.selected]).toEqual([0, 0]);
});

test("a release timestamp before the latest sample cannot amplify the fling", () => {
  const { pointer, atlas } = scene();
  pointer("down", 0, 0, 0, { shiftKey: true });
  pointer("move", 20, 0, 20);
  pointer("up", 20, 0, 10);
  settle(atlas);
  expect(atlas.origin[0]).toBe(-120);
});

test("a document without a browsing context still accepts and detaches controls", () => {
  const page = surface();
  page.canvas.ownerDocument.defaultView = null;
  const { controls, key, atlas } = scene({ reduced_motion: true }, page);
  expect(key("w")).toBe(true);
  expect(atlas.origin[1]).toBe(40);
  controls.dispose();
  expect(key("w")).toBe(false);
});

test("hover dwell survives jitter, not replacement, scene changes, drag, or leave", () => {
  const ids = [];
  const { atlas, pointer, dwell, timers } = scene({ on_hover: id => ids.push(id) });
  atlas.node({ id: 1, x: 0, y: 0, radius: 8 });
  atlas.node({ id: 2, x: 40, y: 0 });
  pointer("move", 40);
  pointer("move");
  const [timer] = timers;
  pointer("move", 1);
  expect([...timers]).toEqual([timer]);
  expect(atlas.hovered).toBe(0);
  atlas.highlight(0, 2);
  dwell();
  expect([atlas.hovered, atlas.selected]).toEqual([1, 2]);
  pointer("move", 40);
  atlas.remove_node(2);
  dwell();
  expect(ids).toEqual([1]);
  pointer("down");
  pointer("move", 40);
  pointer("move");
  pointer("up");
  expect(timers.size).toBe(0);
  expect(ids).toEqual([1, 0]);

  pointer("move");
  pointer("leave");
  expect(timers.size).toBe(0);
  pointer("move");
  atlas.node({ id: 3, x: 80, y: 0 });
  atlas.highlight(3, 1);
  dwell();
  pointer("leave");
  expect([atlas.hovered, atlas.selected]).toEqual([3, 1]);
});

test("immediate hover only clears its own highlight; a returning drag is never a tap", () => {
  const clicks = [];
  const { atlas, pointer, timers } = scene({
    hover_ms: 0, deadzone: 1, inertia: false, on_select: id => clicks.push(id),
  });
  atlas.node({ id: 1, x: 0, y: 0 });
  atlas.node({ id: 2, x: 40, y: 0 });
  pointer("move");
  expect(timers.size).toBe(0);
  expect(atlas.hovered).toBe(1);
  atlas.highlight(2, 1);
  pointer("leave");
  expect([atlas.hovered, atlas.selected]).toEqual([2, 1]);
  pointer("move");
  pointer("down");
  pointer("move", 2);
  expect([atlas.hovered, atlas.selected]).toEqual([0, 1]);
  pointer("up");
  expect(clicks).toEqual([]);
  expect(atlas.awake).toBe(false);
});

test("line, pixel, page and ctrl-wheel pinch normalize and pin a CSS pixel", () => {
  const { atlas, wheel } = scene({ reduced_motion: true });
  atlas.node({ id: 1, x: 100, y: 0, radius: 1 });
  expect(wheel(0)).toBe(false);
  for (const args of [[-80], [-5, 1], [-80 / 600, 2], [-16, 0, true]]) {
    atlas.fly_to({ instant: true });
    expect(wheel(...args)).toBe(true);
    expect(atlas.awake).toBe(false);
    expect(atlas.origin[0]).toBeCloseTo(100 * (1 - Math.exp(-0.16)));
    expect(atlas.hit(500, 300)).toBe(1);
  }
  wheel(1e6);
  expect(atlas.origin[0]).toBeCloseTo(100 * (1 - Math.exp(0.34)));
});

test("two fingers scale around the old midpoint then translate it; no stray tap or orbit", () => {
  const ids = [];
  const { atlas, touch, wheel, captures } = scene({ on_select: id => ids.push(id) });
  atlas.node({ id: 1, x: 50, y: 0, radius: 2 });
  touch("down", 1, 0);
  touch("down", 2, 100);
  touch("down", 3, 200);
  touch("move", 3, 300);
  expect([...captures]).toEqual([1, 2]);
  wheel(-80);
  touch("move", 2, 200);
  expect(atlas.hit(500, 300)).toBe(1);
  expect(atlas.hit(450, 300)).toBe(0);
  touch("move", 1, 20);
  touch("move", 2, 220);
  expect(atlas.hit(520, 300)).toBe(1);
  expect(atlas.origin[0]).toBeCloseTo(-10);
  const matrix = atlas.view_proj;
  touch("up", 1, 20);
  touch("move", 2, 270);
  touch("up", 2, 270);
  expect(atlas.view_proj).toEqual(matrix);
  expect(atlas.awake).toBe(false);
  expect(captures.size).toBe(0);
  expect(ids).toEqual([]);
  touch("down", 4, 120);
  touch("up", 4, 120);
  expect(ids).toEqual([1]);
});

test("lost capture, cancellation and window blur unwind both touches without selecting or flinging", () => {
  const ids = [];
  const { canvas, captures, view, touch, atlas } = scene({ on_select: id => ids.push(id) });
  for (const type of ["pointercancel", "lostpointercapture", "blur"]) {
    touch("down", 1, 0);
    touch("down", 2, 0);
    touch("move", 2, 10);
    touch("cancel", 3, 0);
    expect(captures.size).toBe(2);
    if (type === "blur") send(view, type);
    else send(type === "lostpointercapture" ? canvas.ownerDocument : canvas, type, { pointerId: 2 });
    expect(captures.size).toBe(0);
    touch("up", 1, 0);
    expect(atlas.awake).toBe(false);
  }
  expect(ids).toEqual([]);
});

test("keyboard commands respect editing, shortcuts, live motion preference and custom reset", () => {
  const { atlas, canvas, key, motion, pointer, wheel } = scene({ on_reset: () => atlas.fly_to({ x: 23 }) });
  for (const guard of ["ctrlKey", "altKey", "metaKey", "isComposing"]) expect(key("w", { [guard]: true })).toBe(false);
  canvas.isContentEditable = true;
  expect(key("w")).toBe(false);
  canvas.isContentEditable = false;
  expect(key("Tab")).toBe(false);
  expect(key("W")).toBe(true);
  expect(atlas.awake).toBe(true);
  motion.matches = true;
  send(motion, "change");
  expect(atlas.awake).toBe(false);
  expect(atlas.origin[1]).toBe(40);
  key("d");
  expect(atlas.origin[0]).toBe(40);
  const start = atlas.view_proj;
  key("ArrowRight");
  expect(atlas.view_proj).not.toEqual(start);
  key("R");
  expect(atlas.origin[0]).toBe(23);
  const reset = atlas.view_proj;
  key("+");
  expect(atlas.view_proj).not.toEqual(reset);
  key("-");
  expect(atlas.view_proj).toEqual(reset);
  atlas.node({ id: 7, x: 0, y: 0 });
  atlas.highlight(7, 7);
  key("Escape");
  expect([atlas.hovered, atlas.selected]).toEqual([7, 0]);
  wheel(-60);
  pointer("down");
  pointer("up", 25, 0, 10);
  expect(atlas.awake).toBe(false);
});

const bounds = { min: [-10, -10, -10], max: [10, 10, 10] };

test("soft pan bounds spring home on release or cancellation and never clamp unrelated work on disposal", () => {
  const { atlas, controls, pointer } = scene({ bounds, inertia: false });
  for (const end of ["up", "cancel"]) {
    pointer("down", 0, 0, 0, { button: 2 });
    pointer("move", 200);
    expect(atlas.origin[0]).toBeLessThan(-10);
    expect(atlas.origin[0]).toBeGreaterThan(-58);
    pointer(end, 200);
    expect(atlas.awake).toBe(true);
    settle(atlas);
    expect(atlas.origin[0]).toBe(-10);
  }
  atlas.fly_to({ x: 100 });
  controls.dispose();
  settle(atlas);
  expect(atlas.origin[0]).toBe(100);
});

test("a returning second finger pans from the displayed spring position, not its target", () => {
  const { atlas, touch } = scene({ bounds });
  touch("down", 1, -100);
  touch("down", 2, 100);
  touch("move", 2, 300);
  touch("up", 2, 300);
  expect(atlas.awake).toBe(true);
  atlas.step(16);
  const x = atlas.origin[0];
  expect(x).toBeLessThan(-14);

  touch("down", 3, -98);
  expect(atlas.awake).toBe(false);
  expect(atlas.origin[0]).toBe(x);
  // Same separation, midpoint moves -2px. At 2x this pans one world unit.
  touch("move", 3, -102);
  const excess = x + 1 + 10;
  expect(atlas.origin[0]).toBeCloseTo(-10 + excess * 24 / (24 - excess));
  touch("up", 3, -102);
  touch("up", 1, -100);
  settle(atlas);
  expect(atlas.origin[0]).toBe(-10);
});

test("a bounded pinch springs back even when disposed with both fingers down", () => {
  const { atlas, controls, captures, touch } = scene({ bounds });
  touch("down", 1, -100);
  touch("down", 2, 100);
  touch("move", 2, 300);
  expect(atlas.origin[0]).toBeLessThan(-10);
  expect(atlas.awake).toBe(false);
  controls.dispose();
  expect(captures.size).toBe(0);
  expect(atlas.awake).toBe(true);
  settle(atlas);
  expect(atlas.origin[0]).toBe(-10);
});

test("reduced motion clamps pan, wheel and keyboard before returning", () => {
  const { atlas, pointer, key, wheel } = scene({ bounds, reduced_motion: true });
  pointer("down", 0, 0, 0, { button: 1 });
  pointer("move", 100);
  expect(atlas.origin[0]).toBe(-10);
  pointer("up", 100);
  key("d");
  expect(atlas.origin[0]).toBe(10);
  key("0");
  expect(atlas.origin[0]).toBe(0);
  wheel(-800);
  expect(atlas.origin[0]).toBe(10);
  expect(atlas.awake).toBe(false);
});

test("dispose and either signal release captures, cancel dwell and detach canvas and media listeners", () => {
  for (const end of ["dispose", "atlas", "external"]) {
    const external = new AbortController();
    const page = scene({ signal: external.signal });
    const { atlas, canvas, motion, pointer, controls, owner, captures, timers, key, wheel } = page;
    expect(canvas.style.touchAction).toBe("none");
    expect(canvas.tabIndex).toBe(0);
    expect(send(canvas, "contextmenu")).toBe(true);
    atlas.node({ id: 1, x: 0, y: 0 });
    pointer("move");
    expect(timers.size).toBe(1);
    if (end === "dispose") controls.dispose();
    else {
      pointer("down");
      (end === "atlas" ? owner : external).abort();
    }
    expect(timers.size).toBe(0);
    expect(captures.size).toBe(0);
    expect(canvas.style.touchAction).toBe("pan-y");
    expect(canvas.tabIndex).toBeUndefined();
    expect(send(canvas, "contextmenu")).toBe(false);
    expect(key("d")).toBe(false);
    expect(pointer("down")).toBe(false);
    expect(wheel(100)).toBe(false);
    pointer("move");
    expect(timers.size).toBe(0);
    atlas.pan(20, 0);
    motion.matches = true;
    send(motion, "change");
    expect(atlas.awake).toBe(true);
    controls.dispose();
  }
});

test("attachment respects existing focus policy, external edits and an already-aborted owner", () => {
  const page = surface();
  page.canvas.tabIndex = -1;
  const { canvas, controls, atlas, owner } = scene({}, page);
  expect(canvas.tabIndex).toBe(-1);
  canvas.style.touchAction = "auto";
  controls.dispose();
  expect(canvas.style.touchAction).toBe("auto");
  expect(canvas.tabIndex).toBe(-1);
  owner.abort();
  expect(() => attach_atlas_controls(canvas, atlas)).toThrow();
  expect(canvas.style.touchAction).toBe("auto");
});
