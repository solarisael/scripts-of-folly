import { BUDGET_ITEM, BUDGET_LEVELS } from "../engine/abi.generated.js";

const all_levels = BUDGET_LEVELS.reduce((mask, _, index) => mask | (1 << index), 0);

function bindings(api) {
  const items = new WeakMap();
  const text_by_target = new WeakMap();
  const retired = new FinalizationRegistry((id) => api.budget_remove(id));

  function bind(item) {
    const existing = items.get(item);
    if (existing) return existing;

    const names = item.kind === "text" ? item.names : undefined;
    const prior = names && text_by_target.get(item.target);
    const same = prior && names.length === prior.names.length &&
      names.every((name, i) => name === prior.names[i]);

    const mask = item.levels?.reduce((bits, level) => bits | (1 << level), 0) ?? all_levels;
    const id = api.budget_add(mask, same ? prior.id : BUDGET_ITEM.NONE) >>> 0;
    if (id === BUDGET_ITEM.NONE) throw new RangeError("Cannot register this budget item");

    // Keep a text binding alive for inheritance as long as its target lives.
    const binding = { id, names, level: same ? api.budget_level(id) : 0 };

    // The level is an output cache, never a policy input.
    items.set(item, binding);
    if (names) text_by_target.set(item.target, binding);

    retired.register(binding, id);
    return binding;
  }

  return bind;
}

// Each batch uses two columns of scratch memory. Offsets can change with
// either Vec's capacity, and the memory buffer itself may grow independently.
export function budget_items(e) {
  const { api } = e;
  const ids = e.view(Uint32Array);
  const values = e.view(Float32Array);
  const spans = new Map();

  let bind = bindings(api);
  let first;
  let second;

  function prepare(count) {
    first = (api.budget_inputs(count) >>> 0) / Uint32Array.BYTES_PER_ELEMENT;
    second = (api.budget_values() >>> 0) / Float32Array.BYTES_PER_ELEMENT;
  }

  function samples(items, batch, generation) {
    // The backend assigns span names at encoding, after settlement.
    if (!spans.size) {
      for (const item of items) {
        const name = item.handle?.span_name;
        if (name !== undefined) spans.set(name, bind(item).id);
      }
    }

    const names = Object.keys(batch);
    prepare(names.length);

    const index = ids();
    const costs = values();

    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const slash = name.indexOf("/");
      const key = slash < 0 ? name : name.slice(0, slash);

      index[first + i] = spans.get(key) ?? BUDGET_ITEM.NONE;
      costs[second + i] = batch[name];
    }
    api.budget_samples(generation);
  }

  function settle(items, now, frame, gap, tuning) {
    prepare(items.length);

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const { id } = bind(item);
      const share = tuning.share_of(item);

      // Registering a new item can grow WASM memory and detach old views.
      ids()[first + i] = id;
      values()[second + i] = share;
    }

    api.budget_settle(now, frame, gap, tuning.frame_share);
    const levels = ids();
    for (let i = 0; i < items.length; i++) bind(items[i]).level = levels[first + i];
  }

  function drawn(item, time, frame, pixels, scale) {
    const { id } = bind(item);
    if (spans.size && item.handle?.span_name !== undefined) spans.set(item.handle.span_name, id);

    return Boolean(api.budget_drawn(id, time, frame, pixels, scale));
  }

  return {
    samples, settle, drawn,
    get: (item) => bind(item),
    clear_spans() { spans.clear(); },
    clear_items() { bind = bindings(api); },
  };
}
