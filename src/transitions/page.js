import { engine } from "../engine/index.js";
import { gpu_lifecycle } from "../gpu/admission.js";
import { create_burn } from "./burn.js";
import { colors_of } from "./colors.js";

// One controller for every mode. "burn" covers the live page with paper and
// burns through it to the new page: the document engine drives it, and it
// needs no View Transition. The ring controller keeps "ink", "fade" and
// "off". Reduced motion always means "off". So does a burn without an engine:
// the change then runs at once.
export function page_transition(create_ring, options = {}) {
  const { open_burn_painter, ...ring_options } = options;
  const { document: doc = globalThis.document, mode = () => "ink" } = ring_options;
  const view = doc.defaultView;

  const visit = gpu_lifecycle(doc).signalFor({ persistent: true });
  const motion = view.matchMedia("(prefers-reduced-motion: reduce)");
  let burn, disposed = false;

  // The ring never sees "burn". It stays idle while the paper burns.
  ring_options.mode = () => {
    const asked = mode();

    return asked === "burn" ? "off" : asked;
  };
  const ring = create_ring(ring_options);

  const burns = () => !disposed && !visit.aborted && !motion.matches && mode() === "burn";

  const resolved = () => {
    if (!burns()) return ring.mode();

    return engine(doc).stopped ? "off" : "burn";
  };

  const emit = (name, detail) => doc.dispatchEvent(new view.CustomEvent(name, { detail }));

  const burner = () => burn ??= create_burn({
    document: doc, frames: gpu_lifecycle(doc), emit,
    colors: options.colors ?? (() => colors_of(doc.body ?? doc.documentElement)),
    cover_ms: options.cover_ms ?? 220, reveal_ms: options.reveal_ms ?? 340,
    z_index: options.z_index ?? 50, open_burn_painter,
  });

  function dispose() {
    if (disposed) return;

    disposed = true;
    visit.removeEventListener("abort", dispose);

    burn?.dispose();
    ring.dispose();
  }

  if (!visit.aborted) visit.addEventListener("abort", dispose, { once: true });

  return {
    mode: resolved,
    dispose,

    async warm() {
      return resolved() === "burn" ? burner().warm() : ring.warm();
    },

    // A change of mode removes the animation of the other mode.
    lead(origin) {
      if (resolved() !== "burn") {
        burn?.cancel();

        return ring.lead(origin);
      }

      ring.cancel();
      burner().lead(origin);
    },

    end_lead() {
      ring.end_lead();
      burn?.cancel();
    },

    cancel() {
      ring.cancel();
      burn?.cancel();
    },

    async run(change, at = {}) {
      if (resolved() !== "burn") {
        burn?.cancel();

        return ring.run(change, at);
      }

      ring.cancel();
      return burner().run(change, at.origin);
    },

    // A burn has no native animation to join. The ring skips it.
    async join(view_transition, at) {
      burn?.cancel();

      return ring.join(view_transition, at);
    },
  };
}
