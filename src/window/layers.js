import { draw_count } from "../scene/instanced.js";
import { upload_picture } from "./pictures.js";

const FIELD_FORMAT = "rgba8unorm";

function create_samplers(gpu, api, names, address) {
  const samplers = {};

  for (const name of names) {
    samplers[`${name}_sampler`] = api.sampler(gpu, {
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: address,
      addressModeV: address,
    });
  }

  return samplers;
}

function dispose_all(resources) {
  for (const resource of Object.values(resources)) resource.dispose?.();
}

function upload_all(gpu, names, images) {
  const textures = {};

  try {
    for (const name of names) textures[name] = upload_picture(gpu, name, images[name]);
  } catch (error) {
    dispose_all(textures);
    throw error;
  }

  return textures;
}

// The shader says which bindings it has, and which fields of `win` it uses.
function shader_needs({ reflection }) {
  const bindings = new Map(reflection.bindings.map((binding) => [binding.name, binding]));
  const win = bindings.get("win")?.layout.members.map(({ name }) => name) ?? null;

  return { has: (name) => bindings.has(name), win };
}

// A budget step or the pixel limit can make the target smaller than the
// window. Give the shader the pixels that it really draws.
function window_values(fields, uniforms, size = uniforms.resolution) {
  const values = {};

  for (const field of fields) {
    if (!(field in uniforms)) throw new Error(`A window has no value for win.${field}.`);

    values[field] = uniforms[field];
  }

  if ("resolution" in values) values.resolution = size;
  if ("pixel_ratio" in values) values.pixel_ratio *= size[0] / uniforms.resolution[0];

  return values;
}

function layer_counts(vertices, instances) {
  if (vertices === undefined && instances === undefined) return null;

  return {
    vertices: draw_count("vertices", vertices === undefined ? 3 : vertices),
    instances: draw_count("instances", instances === undefined ? 1 : instances),
  };
}

// Adds the layers of a definition to a compositor, in their order. A shader
// gets what it declares: `win`, the pictures of the window by name, the fields
// that the layer reads, and `<name>_sampler` for each of those.
export function add_layers(compositor, layer, { definition, files, drawn, uniforms, advance }) {
  const fields = new Map();
  const built = new Set();

  for (const { kind, name, shader, reads = {}, format, vertices, instances, ...options } of definition.layers) {
    const counts = layer_counts(vertices, instances);
    const needs = shader_needs(shader);
    const read_names = Object.keys(reads);
    const sources = Object.values(reads).map((field) => {
      if (!fields.has(field)) throw new Error(`A window layer reads an unknown field "${field}".`);

      return fields.get(field);
    });
    const file_names = Object.keys(files).filter(needs.has);
    const drawn_names = Object.keys(drawn()).filter(needs.has);
    const field_format = format ?? FIELD_FORMAT;

    const input = compositor[kind](layer, {
      ...options,
      ...(kind === "field" ? { format: field_format } : { reads: sources }),

      async build(gpu, api) {
        const sampled = (names) => names.filter((picture) => needs.has(`${picture}_sampler`));
        const samplers = {
          ...create_samplers(gpu, api, sampled(drawn_names), "clamp-to-edge"),
          ...create_samplers(gpu, api, sampled([...file_names, ...read_names]), "mirror-repeat"),
        };

        let file_textures = {};
        const state = {
          textures: {},
          effect: null,

          refit() {
            const old = state.textures;
            const next = upload_all(gpu, drawn_names, drawn());

            try {
              state.effect.set(next);
            } catch (error) {
              dispose_all(next);
              throw error;
            }

            state.textures = next;
            dispose_all(old);
          },

          dispose() {
            built.delete(state);
            state.effect?.dispose?.();

            dispose_all(state.textures);
            dispose_all(file_textures);
            dispose_all(samplers);
          },
        };

        try {
          file_textures = upload_all(gpu, file_names, files);
          state.textures = upload_all(gpu, drawn_names, drawn());

          const draw_options = {
            label: `folly-window-${definition.name}-${name ?? kind}`,
            set: {
              ...(needs.win && { win: window_values(needs.win, uniforms) }),
              ...file_textures, ...state.textures, ...samplers,
            },
          };

          state.effect = counts
            ? api.draw(gpu, { shader, ...counts, ...draw_options })
            : api.effect(gpu, shader, draw_options);

          // The replacement device may present to a different canvas format.
          const target = kind === "field" ? field_format : format ?? compositor.format;
          await state.effect.compile({ colors: [target] });
        } catch (error) {
          state.dispose();
          throw error;
        }

        built.add(state);

        return state;
      },

      draw(pass, { state, size, now, reads: textures }) {
        advance(now);

        const values = needs.win ? { win: window_values(needs.win, uniforms, size) } : {};
        read_names.forEach((read, index) => { values[read] = textures[index]; });

        state.effect.set(values);
        pass.draw(state.effect);
      },
    });

    if (kind === "field") fields.set(name, input);
  }

  return {
    refit() {
      for (const state of built) state.refit();
    },
  };
}
