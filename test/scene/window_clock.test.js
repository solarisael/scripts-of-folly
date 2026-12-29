import { expect, test } from "bun:test";
import { plaque } from "../../src/playbooks/plaque/index.js";
import { create_clock, uses_awakening } from "../../src/window/painting.js";

function open_clock(definition = plaque, reduce = false, visible = () => true) {
  const view = new EventTarget();
  const media = { matches: reduce };
  const box = { left: 100, top: 100, width: 200, height: 100 };

  view.innerWidth = 400;
  view.innerHeight = 300;
  view.matchMedia = (query) => query === "(prefers-reduced-motion: reduce)" ? media : { matches: false };
  view.getComputedStyle = () => ({ color: "rgb(29, 26, 22)", getPropertyValue: () => "" });

  const host = {
    ownerDocument: { defaultView: view },
    getBoundingClientRect: () => box,
    hasAttribute: () => false,
    getAttribute: () => null,
    setAttribute() {},
    removeAttribute() {},
  };
  const uniforms = {};
  let requests = 0;
  const clock = create_clock({
    host, panel: host, definition, uniforms, visible,
    progressive: uses_awakening(definition),
  }, () => requests++);

  clock.attach(host);

  return { clock, uniforms, view, media, requests: () => requests };
}

test("the plaque fits the bloom into its existing uniform block without shifting captured ink", () => {
  const { bindings } = plaque.layers[0].shader.reflection;
  const { layout } = bindings.find(({ name }) => name === "win");
  const offset = (field) => layout.members.find(({ name }) => name === field).offset;

  expect(layout.size).toBe(144);
  expect(offset("awake")).toBe(40);
  expect(offset("ink_box")).toBe(48);
});

test("a motionless plaque blooms from its first actual frame, rests, and wakes without replaying", () => {
  const { clock, uniforms, view, requests } = open_clock();

  clock.advance(8000);
  expect(uniforms.awake).toBe(0);
  expect(clock.wants_frame()).toBe(true);

  clock.advance(8080);
  expect(uniforms.awake).toBeGreaterThan(0);
  expect(uniforms.awake).toBeLessThan(1);
  expect(clock.wants_frame()).toBe(true);

  for (let now = 8096; now < 10_000 && clock.wants_frame(); now += 16) clock.advance(now);
  expect(uniforms.awake).toBe(1);
  expect(clock.wants_frame()).toBe(false);

  view.dispatchEvent(Object.assign(new Event("pointermove"), { clientX: 150, clientY: 150 }));
  expect(requests()).toBe(1);
  clock.advance(12_000);
  expect(clock.wants_frame()).toBe(true);
  clock.advance(12_016);
  expect(uniforms.light[2]).toBeGreaterThan(0);
  expect(uniforms.awake).toBe(1);
  clock.dispose();
});

test("an offscreen draw cannot spend the first visible frame of a bloom", () => {
  let visible = false;
  const { clock, uniforms, requests } = open_clock(plaque, false, () => visible);

  clock.advance(1000);
  expect(clock.wants_frame()).toBe(false);

  visible = true;
  clock.wake();
  expect(requests()).toBe(1);

  clock.advance(4000);
  expect(uniforms.awake).toBe(0);
  expect(clock.wants_frame()).toBe(true);

  clock.advance(4064);
  expect(uniforms.awake).toBeGreaterThan(0);
  clock.dispose();
});

test("a later layer can opt in without advancing twice or restarting on recovery", () => {
  const steps = [];
  const definition = {
    name: "inscription",
    still: true,
    layers: [{ shader: { reflection: { bindings: [] } } }, ...plaque.layers],
    motion(_canvas, uniforms) {
      return {
        step() {
          steps.push(uniforms.awake);
          return false;
        },
        dispose() {},
      };
    },
  };
  const { clock } = open_clock(definition);

  clock.advance(1000);
  clock.advance(1000);
  expect(steps).toEqual([0]);

  clock.advance(1064);
  expect(steps[1]).toBeGreaterThan(0);

  clock.resume();
  clock.advance(1080);
  expect(steps[2]).toBeGreaterThanOrEqual(steps[1]);
  clock.dispose();
});

test("reduced motion opens on the carving, including before the first draw", () => {
  const { clock, uniforms } = open_clock(plaque, true);

  expect(uniforms.awake).toBe(1);
  clock.advance(1000);
  expect(uniforms.awake).toBe(1);
  expect(clock.wants_frame()).toBe(false);
  clock.dispose();
});

test("a new reduced-motion preference finishes an in-flight bloom immediately", () => {
  const { clock, uniforms, media } = open_clock();

  clock.advance(1000);
  media.matches = true;
  clock.restyle();
  clock.advance(1016);
  expect(uniforms.awake).toBe(1);
  expect(clock.wants_frame()).toBe(false);
  clock.dispose();
});

test("a still author window without win.awake rests on its first draw", () => {
  const bindings = [{ name: "win", layout: { members: [{ name: "time" }] } }];
  const layers = [{ shader: { reflection: { bindings } } }];
  const { clock, uniforms } = open_clock({ name: "inscription", layers, still: true });

  clock.advance(1000);
  expect(uniforms.awake).toBeUndefined();
  expect(clock.wants_frame()).toBe(false);
  clock.dispose();
});
