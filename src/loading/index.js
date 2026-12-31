import { engine } from "../engine/index.js";
import { LOADING_KIND } from "../engine/abi.generated.js";

export { LOADING_KIND, LOADING_MS, LOADING_STATE } from "../engine/abi.generated.js";

// Page loading: what the page waits for, and the thread that shows it.
//
//   const loading = create_loading();
//   loading.watch(LOADING_KIND.FONTS, document.fonts.ready);
//   const { visible, progress } = loading.tick(frame_time);
//
// The Rust engine makes every decision. Tick once per frame until `state` is
// LOADING_STATE.IDLE. All times share the clock of `now`.
const HELPERS = [
  "reveal_progress", "reveal_radius", "reveal_softness",
  "reveal_threshold", "reveal_front", "reveal_retained", "ink_coverage",
  "ink_step", "ghost_time", "sigil_x", "sigil_y", "sigil_size", "distance_relax",
  "contour_removable",
];

// The engines whose estimates came from storage or from a measurement. The
// handles of a document share them, and stored values are older.
const learned = new WeakSet();

function seed(owner, estimates) {
  for (const [name, kind] of Object.entries(LOADING_KIND)) {
    const ms = estimates?.[name];
    if (typeof ms !== "number") continue;

    owner.api.loading_seed_estimate(kind, ms);
    learned.add(owner);
  }
}

// The engine starts no task on NaN, but it still ends one and learns nothing
// from it. So a broken clock cannot hold a load open.
const safe_clock = (now) => () => {
  try { return now(); }
  catch (error) {
    console.debug("[folly loading] clock unavailable", error);
    return NaN;
  }
};

export function create_loading({
  document: doc = globalThis.document,
  storage,
  storage_key = "folly:loading",
  now,
} = {}) {
  const owner = engine(doc);
  const { api } = owner;
  if (!api) return null;

  const view = doc?.defaultView ?? globalThis;
  const clock = safe_clock(now ?? (() => (view.performance ?? globalThis.performance).now()));

  const live = new Set();
  const snapshot = {
    state: 0, progress: 0, visible: false, label: false, bottleneck: null, pending: 0,
  };
  let disposed = false;

  // The engine abandons every task here.
  const unsubscribe = owner.on("transition", (name) => {
    if (name === "hide" || name === "lost" || name === "stop") live.clear();
  });

  // Storage is a cache of measurements. A blocked, full or corrupt one costs
  // only the first estimates, so its failures are safe to report and ignore.
  function stored(use) {
    try {
      const target = storage === undefined ? view.localStorage : storage;
      if (!target) return false;

      use(target);
      return true;
    } catch (error) {
      console.debug("[folly loading] estimates unavailable", error);
      return false;
    }
  }

  if (!learned.has(owner)) stored((target) => seed(owner, JSON.parse(target.getItem(storage_key))));

  function open(name, kind, start = clock()) {
    const id = disposed ? 0 : api[name](kind, start) >>> 0;

    if (id && name === "loading_navigate") live.clear();
    if (id) live.add(id);

    return {
      id,
      // A real share of the work, from 0 to 1.
      report: (fraction) => Boolean(api.loading_report(id, fraction)),
      end(ok = true) {
        if (!id) return false;

        live.delete(id);
        const ended = Boolean(api.loading_end(id, clock(), Boolean(ok)));
        if (ended && ok) learned.add(owner);

        return ended;
      },
    };
  }

  const begin = open.bind(null, "loading_begin");
  const loading = {
    begin,
    // Only joins a running load. Its id is 0 when there is none.
    join: open.bind(null, "loading_join"),
    // Starts a new load and abandons the running one.
    navigate: open.bind(null, "loading_navigate"),
    // Returns `promise`. A value that is not a promise is ready: it opens no
    // task, and a promise for it returns.
    watch(kind, promise) {
      if (typeof promise?.then !== "function") return Promise.resolve(promise);

      const task = begin(kind);
      // `resolve` also turns a `then` that throws into a rejection.
      if (task.id) Promise.resolve(promise).then(() => task.end(), () => task.end(false));

      return promise;
    },
    adopt: (progress, time = clock()) => !disposed && Boolean(api.loading_adopt(progress, time)),
    set_reduced_motion: (reduced) => api.loading_set_reduced_motion(Boolean(reduced)),
    // Returns the same object every time.
    tick(time = clock()) {
      snapshot.state = api.loading_tick(time);
      snapshot.progress = api.loading_progress();

      snapshot.visible = Boolean(api.loading_visible());
      snapshot.label = Boolean(api.loading_label_visible());

      snapshot.pending = api.loading_pending();
      snapshot.bottleneck = snapshot.pending ? api.loading_bottleneck() : null;

      return snapshot;
    },
    estimate: (kind) => api.loading_estimate(kind),
    persist: () => stored((target) => {
      const estimates = {};

      for (const [name, kind] of Object.entries(LOADING_KIND)) {
        estimates[name] = api.loading_estimate(kind);
      }
      target.setItem(storage_key, JSON.stringify(estimates));
    }),
    // Abandons the tasks this handle opened. Other handles keep theirs.
    dispose() {
      disposed = true;
      unsubscribe();

      for (const id of live) api.loading_end(id, clock(), false);
      live.clear();
    },
  };

  for (const name of HELPERS) loading[name] = api[`loading_${name}`];
  return loading;
}
