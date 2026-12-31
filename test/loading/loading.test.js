import { afterEach, expect, spyOn, test } from "bun:test";
import { engine } from "../../src/engine/index.js";
import {
  create_loading, LOADING_KIND as kind, LOADING_STATE as state,
} from "../../src/loading/index.js";

function fake_storage(entries = {}) {
  const data = new Map(Object.entries(entries));

  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
  };
}

function mount(options = {}) {
  const clock = { now: 0 };
  const document = {};
  const loading = create_loading({
    document, storage: fake_storage(), now: () => clock.now, ...options,
  });

  return { clock, document, loading };
}

const debug = spyOn(console, "debug").mockImplementation(() => {});
afterEach(() => debug.mockClear());

test("a watched promise drives the thread through a slow load", async () => {
  const { clock, loading } = mount();
  const { promise, resolve } = Promise.withResolvers();

  expect(loading.watch(kind.PAGE, promise)).toBe(promise);

  const first = loading.tick(500);
  expect(first).toEqual({
    state: state.WAITING, progress: 0, visible: false, label: false,
    bottleneck: kind.PAGE, pending: 1,
  });

  expect(loading.tick(1000)).toBe(first);
  expect(first).toMatchObject({ state: state.ACTIVE, visible: true, label: false });

  loading.tick(2000);
  expect(first.label).toBe(true);
  expect(first.progress).toBeGreaterThan(0.5);
  expect(first.progress).toBeLessThanOrEqual(Math.fround(0.9));

  clock.now = 2200;
  resolve("page");
  expect(await promise).toBe("page");
  loading.tick(2210);
  expect(first).toMatchObject({
    state: state.ACTIVE, visible: true, label: false, bottleneck: null, pending: 0,
  });

  expect(loading.tick(2360).state).toBe(state.FINISHING);
  expect(loading.tick(2740)).toMatchObject({ state: state.FINISHING, progress: 1 });
  expect(loading.tick(2780)).toMatchObject({ state: state.IDLE, progress: 0, visible: false });
  expect(loading.estimate(kind.PAGE)).toBeCloseTo(700 + (2200 - 700) * 0.3, 6);
});

test("a rejected promise releases the load and teaches nothing", async () => {
  const { clock, loading } = mount();
  const failure = new Error("offline");
  const watched = loading.watch(kind.FONTS, Promise.reject(failure));

  clock.now = 300;
  await expect(watched).rejects.toBe(failure);
  expect(loading.tick(300).pending).toBe(0);
  expect(loading.estimate(kind.FONTS)).toBe(500);
});

test("measured estimates reach the next page through storage", () => {
  const storage = fake_storage();
  const first = mount({ storage });
  const task = first.loading.begin(kind.GPU);

  first.clock.now = 1900;
  expect(task.end()).toBe(true);
  expect(task.end()).toBe(false);
  expect(first.loading.persist()).toBe(true);

  const second = mount({ storage });
  for (const id of Object.values(kind)) {
    expect(second.loading.estimate(id)).toBe(first.loading.estimate(id));
  }
  expect(second.loading.estimate(kind.GPU)).toBeCloseTo(1200, 6);

  const other = mount({ storage, storage_key: "other" });
  expect(other.loading.estimate(kind.GPU)).toBe(900);
});

test.each(["{", "null", "7", "[]", '{"PAGE":"900"}', '{"PAGE":null}', '{"PAGE":-5}', '{"PAGE":1e999}'])(
  "corrupt storage %s keeps the default estimates", (text) => {
    const { loading } = mount({ storage: fake_storage({ "folly:loading": text }) });

    expect(loading.estimate(kind.PAGE)).toBe(700);
    expect(loading.begin(kind.PAGE).id).toBeGreaterThan(0);
  },
);

test("one bad stored value does not discard the others", () => {
  const text = JSON.stringify({ PAGE: "x", TEXT: 5, IMAGE: 1e9, FONTS: 640 });
  const { loading } = mount({ storage: fake_storage({ "folly:loading": text }) });

  expect([kind.PAGE, kind.TEXT, kind.IMAGE, kind.FONTS].map(loading.estimate))
    .toEqual([700, 50, 10000, 640]);
});

test("throwing or absent storage is harmless", () => {
  const blocked = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("full"); },
  };

  for (const storage of [blocked, null]) {
    const { loading } = mount({ storage });

    expect(loading.persist()).toBe(false);
    expect(loading.tick(0).state).toBe(state.IDLE);
  }
});

test("dispose abandons only the tasks of its own handle", () => {
  const { clock, document, loading } = mount();
  const other = create_loading({ document, storage: null, now: () => clock.now });

  loading.begin(kind.PAGE);
  other.begin(kind.TEXT);
  clock.now = 100;
  loading.dispose();

  expect(other.tick(100)).toMatchObject({ pending: 1, bottleneck: kind.TEXT });
  expect(other.estimate(kind.PAGE)).toBe(700);
  expect(loading.begin(kind.PAGE).id).toBe(0);
});

test("navigation replaces the load and decorative work only joins one", () => {
  const { document, loading } = mount();

  expect(loading.join(kind.IMAGE).id).toBe(0);
  const old = loading.begin(kind.PAGE);
  expect(loading.join(kind.IMAGE).id).toBeGreaterThan(0);

  const page = loading.navigate(kind.PAGE);
  expect(old.end()).toBe(false);
  expect(loading.tick(0).pending).toBe(1);
  expect(page.report(0.5)).toBe(true);
  expect(engine(document).api.loading_target()).toBe(0.5);
});

test("the ink helpers pass their arguments through in order", () => {
  const { loading } = mount();
  const stain = loading.reveal_threshold(7, 3);

  expect(stain).toBe(loading.reveal_threshold(7, 3));
  expect(stain).not.toBe(loading.reveal_threshold(3, 7));
  expect(loading.reveal_front(0, 400, 0.9, 0.5)).toBe(1);
  expect(loading.reveal_front(400, 400, 0.5, 0.5)).toBe(0);
  expect(loading.ink_coverage(-1, 0, stain)).toBe(1);
  expect(loading.ink_coverage(-1, 1, stain)).toBe(0);

  expect(loading.reveal_progress(0)).toBe(0);
  loading.set_reduced_motion(true);
  expect(loading.reveal_progress(0)).toBe(1);
});
