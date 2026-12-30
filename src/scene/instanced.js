import { DATA_ROW_BYTES, instance_texture } from "./data_texture.js";
import { PAIR_FORMAT } from "./passes.js";

// WebGL2 takes signed GLsizei counts. Keep the public range identical on WebGPU.
export function draw_count(name, count) {
  if (!Number.isInteger(count) || count < 0 || count > 0x7fffffff)
    throw new RangeError(`${name} must be a nonnegative draw count.`);

  return count;
}

function upload(state, data, binding, label) {
  const previous = state.map;
  if (previous && previous.size >= data.byteLength) return previous.write_prefix(data);

  const next = instance_texture(state.gpu, data.byteLength, previous?.rows ?? 0, label);

  try {
    next.write_prefix(data);
    state.drawable.set({ [binding]: next.texture });
  } catch (error) {
    next.dispose();
    throw error;
  }

  state.map = next;
  previous?.dispose();
}

function check_records(data, generation, stride, label, instances) {
  if (!(data instanceof Float32Array))
    throw new TypeError(`${label}: expected Float32Array records.`);
  if (!Number.isInteger(generation) || generation < 0 || generation > 0xffffffff)
    throw new RangeError(`${label}: expected a u32 generation.`);

  const count = draw_count("instances", instances ?? data.byteLength / stride);
  const bytes = count * stride;

  if (bytes !== data.byteLength && Math.ceil(bytes / DATA_ROW_BYTES) * DATA_ROW_BYTES !== data.byteLength)
    throw new RangeError(`${label}: expected whole records and at most one partial row of padding.`);

  return count;
}

// An instanced input is a direct plane, with the same ordering, blending,
// field reads and device lifetime. Read the current view only at encode time.
export function instanced_plane(options, format, counts) {
  const {
    shader, label = "scene-instances", vertices = 6, stride, binding = "data_tex",
    read, on_upload, blend, reads,
  } = options;

  if (!shader || typeof read !== "function")
    throw new TypeError("An instanced plane needs a shader and a read function.");
  if (on_upload !== undefined && typeof on_upload !== "function")
    throw new TypeError("on_upload must be a function.");
  if (!Number.isSafeInteger(stride) || stride <= 0 || stride % 16)
    throw new RangeError("Instance stride must be a positive multiple of 16 bytes.");

  draw_count("vertices", vertices);

  return {
    blend, reads,
    async build(gpu, api) {
      const drawable = api.draw(gpu, { shader, label, vertices });

      try {
        // Reordering can move a prepared plane below an image or back to the surface.
        const surface = format();
        const compile = (color) => drawable.compile({ colors: [color] });

        if (surface === PAIR_FORMAT) await compile(surface);
        else await Promise.all([compile(surface), compile(PAIR_FORMAT)]);
      } catch (error) {
        drawable.dispose?.();
        throw error;
      }

      return {
        gpu, drawable, map: null, generation: null, instances: 0,
        dispose() {
          try { drawable.dispose?.(); }
          finally {
            const map = this.map;
            this.map = null;
            map?.dispose();
          }
        },
      };
    },
    draw(pass, frame) {
      const { state } = frame;
      const { data, generation, set, instances: count } = read(frame);

      if (set && Object.hasOwn(set, binding))
        throw new Error(`${label}: ${binding} belongs to the instanced plane.`);

      const instances = check_records(data, generation, stride, label, count);
      if (generation === state.generation && instances !== state.instances)
        throw new Error(`${label}: instance count changed without a new generation.`);

      if (generation !== state.generation) {
        if (instances) upload(state, data, binding, label);

        state.generation = generation;
        state.instances = instances;

        if (instances) {
          counts.uploads++;
          on_upload?.(instances * stride);
        }
      }

      if (!instances) return;

      if (set) state.drawable.set(set);
      pass.draw(state.drawable, { instances });
    },
  };
}
