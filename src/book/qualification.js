export const DEFAULT_HIERARCHY = Object.freeze({
  Rumored: Object.freeze([]),
  Learned: Object.freeze(["Rumored"]),
  Deduced: Object.freeze(["Learned"]),
  Witnessed: Object.freeze(["Learned"]),
  Understood: Object.freeze(["Deduced", "Witnessed"]),
  Revealed: Object.freeze(["Learned"]),
});

// Compile one fact, never a global rank. Events stay in acquisition order.
export function compile_law({ mode, method, hierarchy }) {
  if (mode !== "at-least" && mode !== "specifically") {
    throw new Error("Choose At least or Specifically.");
  }

  const stronger = hierarchy == null ? defaults : reverse_edges(hierarchy);

  if (!stronger.has(method)) throw new Error(`Unknown method: ${method}.`);

  const next = new Map([[method, null]]);

  // Breadth first: retain one shortest explanation even in a diamond.
  if (mode === "at-least") {
    for (const target of next.keys()) {
      for (const source of stronger.get(target)) {
        if (!next.has(source)) next.set(source, target);
      }
    }
  }

  return (history) => {
    for (const event of history) {
      if (!next.has(event.method)) continue;

      const path = [];
      for (let step = event.method; step !== null; step = next.get(step)) {
        path.push(step);
      }

      return { event, path };
    }

    return null;
  };
}

function reverse_edges(hierarchy) {
  if (typeof hierarchy !== "object" || Array.isArray(hierarchy)) {
    throw new Error("Use a method list for each item in the hierarchy.");
  }

  const stronger = new Map();
  const remaining = new Map();
  const ready = [];

  for (const [name, targets] of Object.entries(hierarchy)) {
    if (!name.trim() || name.trim() !== name || !Array.isArray(targets)) {
      throw new Error("Each method needs a name and a list of methods it qualifies for.");
    }

    stronger.set(name, []);
    remaining.set(name, targets.length);
    if (!targets.length) ready.push(name);
  }

  for (const name of stronger.keys()) {
    for (const target of hierarchy[name]) {
      if (!stronger.has(target)) throw new Error(`Unknown method for ${name}: ${target}.`);

      stronger.get(target).push(name);
    }
  }

  // Validate the whole definition, including branches outside this condition.
  for (const target of ready) {
    for (const source of stronger.get(target)) {
      const count = remaining.get(source) - 1;
      remaining.set(source, count);
      if (!count) ready.push(source);
    }
  }

  if (ready.length !== stronger.size) {
    throw new Error("The hierarchy contains a cycle. Remove a relation that leads back to itself.");
  }

  return stronger;
}

const defaults = reverse_edges(DEFAULT_HIERARCHY);
