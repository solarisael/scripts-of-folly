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
  "set_reduced_motion", "reveal_progress", "reveal_radius", "reveal_softness",
  "reveal_threshold", "reveal_front", "reveal_retained", "ink_coverage",
  "ink_step", "ghost_time", "sigil_x", "sigil_y", "sigil_size", "distance_relax",
  "contour_removable",
];

export function create_loading({
  document: doc = globalThis.document,
  storage,
  storage_key = "folly:loading",
  now = () => performance.now(),
} = {}) {
  const { api } = engine(doc);
  if (!api) return null;

  const live = new Set();
  const snapshot = {
    state: 0, progress: 0, visible: false, label: false, bottleneck: null, pending: 0,
  };
  let disposed = false;

  // Storage is a cache of measurements. A blocked, full or corrupt one costs
  // only the first estimates, so its failures are safe to report and ignore.
  function stored(use) {
    try {
      const target = storage === undefined ? globalThis.localStorage : storage;
      if (!target) return false;

      use(target);
      return true;
    } catch (error) {
      console.debug("[folly loading] estimates unavailable", error);
      return false;
    }
  }

  stored((target) => {
    const estimates = JSON.parse(target.getItem(storage_key));

    for (const [name, kind] of Object.entries(LOADING_KIND)) {
      const ms = estimates?.[name];
      if (typeof ms === "number") api.loading_seed_estimate(kind, ms);
    }
  });

  function open(name, kind, start = now()) {
    const id = disposed ? 0 : api[name](kind, start);
    if (id) live.add(id);

    return {
      id,
      // A real share of the work, from 0 to 1.
      report: (fraction) => Boolean(api.loading_report(id, fraction)),
      end(ok = true) {
        live.delete(id);
        return Boolean(api.loading_end(id, now(), ok));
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
    watch(kind, promise) {
      const task = begin(kind);

      promise.then(() => task.end(), () => task.end(false));
      return promise;
    },
    adopt: (progress, time = now()) => Boolean(api.loading_adopt(progress, time)),
    // Returns the same object every time.
    tick(time = now()) {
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
      for (const id of live) api.loading_end(id, now(), false);
      live.clear();
    },
  };

  for (const name of HELPERS) loading[name] = api[`loading_${name}`];
  return loading;
}
