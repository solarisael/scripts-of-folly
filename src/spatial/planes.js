import { SPATIAL_LAYOUT } from "../engine/abi.generated.js";
import { shader_module } from "../webgl2/shader_module.js";
import atlas from "./wgsl.generated.js";
import { FRAG, VERT } from "./glsl.generated.js";

const shader = shader_module(atlas, { frag: FRAG, vert: VERT });

export function add_atlas_planes(compositor, layer, read_frame, on_upload) {
  function add(key, floats) {
    const plane = { viewport: [0, 0] };
    const set = { plane };
    let records, data;

    return compositor.instanced(layer, {
      shader, label: `atlas-${key}`, vertices: 6,
      stride: floats * Float32Array.BYTES_PER_ELEMENT,
      binding: "data_tex",
      on_upload,
      read({ size, opacity }) {
        // Reacquire the views after Wasm memory growth. The compositor owns
        // the generation check and uploads the current view synchronously.
        const frame = read_frame();

        plane.viewport[0] = frame.width;
        plane.viewport[1] = frame.height;

        plane.view_proj = frame.view_proj;
        plane.origin = frame.origin;
        plane.dpr = frame.dpr;

        plane.slice = frame.slice;
        plane.opacity = opacity;

        plane.ids = frame.ids;
        plane.slots = frame.slots;

        // The budget can reduce the actual target below the requested DPR.
        plane.pixel = Math.max(frame.width / size[0], frame.height / size[1]);

        if (records !== frame[key]) {
          records = frame[key];
          const row = SPATIAL_LAYOUT.ROW_FLOATS;
          const length = records.length > row ? Math.ceil(records.length / row) * row : records.length;
          data = length === records.length ? records
            : new Float32Array(records.buffer, records.byteOffset, length);
        }

        const instances = records.length / floats;
        plane.node_count = key === "nodes" ? instances : 0;
        return { data, instances, generation: frame.generation, set };
      },
    });
  }

  // Edges go under nodes. The vertex shader draws the focused slots last.
  const edges = add("edges", SPATIAL_LAYOUT.EDGE_FLOATS);
  let nodes;

  try {
    nodes = add("nodes", SPATIAL_LAYOUT.NODE_FLOATS);
  } catch (error) {
    edges.dispose();
    throw error;
  }

  return () => {
    try {
      nodes.dispose();
    } finally {
      edges.dispose();
    }
  };
}
