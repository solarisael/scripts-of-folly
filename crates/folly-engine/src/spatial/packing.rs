use super::{SPATIAL_FLAG_HIDDEN, SPATIAL_LAYOUT_EDGE_FLOATS, SPATIAL_LAYOUT_NODE_FLOATS, World};
use crate::order::sort_by;

const NODE_FLOATS: usize = SPATIAL_LAYOUT_NODE_FLOATS as usize;
const EDGE_FLOATS: usize = SPATIAL_LAYOUT_EDGE_FLOATS as usize;

// A single-row texture can use a narrow write. Complete the last row of
// larger textures, without including that padding in the logical lengths.
fn padded(len: usize) -> usize {
    let row = super::SPATIAL_LAYOUT_ROW_FLOATS as usize;

    if len > row {
        len.next_multiple_of(row)
    } else {
        len
    }
}

impl World {
    pub(super) fn pack(&mut self) -> u32 {
        if !self.data_dirty {
            return self.data_generation;
        }

        // Publish a pickable picture. Rebuild once after a batch of edits,
        // not on the first pointer event or when only the camera moved.
        self.prepare_index();

        self.pack_nodes();
        self.pack_edges();
        self.edge_floats = self.packed_edges.len();

        for data in [&mut self.packed_nodes, &mut self.packed_edges] {
            data.resize(padded(data.len()), 0.0);
        }

        self.data_generation = self.data_generation.wrapping_add(1).max(1);
        self.data_dirty = false;
        self.data_generation
    }

    pub(super) fn packed_slot(&self, id: u32) -> u32 {
        if id == 0 {
            return 0;
        }

        self.order
            .binary_search_by_key(&id, |&(key, _)| key)
            .map_or(0, |i| i as u32 + 1)
    }

    fn resolve_order(&mut self) {
        if !self.order_dirty {
            return;
        }

        self.order.clear();
        self.order.reserve(self.nodes.len());

        for (i, node) in self.nodes.iter().enumerate() {
            if node.visible() {
                self.order.push((node.id, i));
            }
        }

        if !self.order.is_sorted_by_key(|row| row.0) {
            sort_by(&mut self.order, |a, b| a.0.cmp(&b.0));
        }

        self.order_dirty = false;
    }

    fn pack_nodes(&mut self) {
        self.resolve_order();
        self.packed_nodes.clear();
        self.packed_nodes
            .reserve(padded(self.order.len() * NODE_FLOATS));

        for &(id, i) in &self.order {
            let node = &self.nodes[i];
            let [x, y, z] = node.position;
            let [r, g, b, a] = node.color.to_be_bytes().map(|c| c as f32 / 255.0);

            // Keep both halves of the ID exact, including above 2^24.
            let instance: [f32; NODE_FLOATS] = [
                x,
                y,
                z,
                node.radius,
                r,
                g,
                b,
                a,
                node.kind as f32,
                node.weight,
                (id & 0xffff) as f32,
                (id >> 16) as f32,
            ];

            self.packed_nodes.extend_from_slice(&instance);
        }
    }

    fn resolve_endpoints(&mut self) {
        if !self.endpoints.is_empty() {
            return;
        }

        // Both IDs were checked on insertion. Removal always cascades.
        self.endpoints.reserve(self.edges.len());

        for (i, edge) in self.edges.iter().enumerate() {
            let src = self.node_slots.get(edge.src).unwrap();
            let dst = self.node_slots.get(edge.dst).unwrap();
            self.endpoints.push([i, src, dst]);
        }

        if !self.edges.is_sorted_by_key(|e| e.id) {
            sort_by(&mut self.endpoints, |a, b| {
                self.edges[a[0]].id.cmp(&self.edges[b[0]].id)
            });
        }
    }

    fn pack_edges(&mut self) {
        self.resolve_endpoints();
        self.packed_edges.clear();

        for &[i, src, dst] in &self.endpoints {
            let edge = &self.edges[i];
            let a = &self.nodes[src];
            let b = &self.nodes[dst];

            if edge.flags & SPATIAL_FLAG_HIDDEN != 0 || !a.visible() || !b.visible() {
                continue;
            }

            let [x1, y1, z1] = a.position;
            let [x2, y2, z2] = b.position;
            let instance: [f32; EDGE_FLOATS] =
                [x1, y1, z1, edge.weight, x2, y2, z2, edge.kind as f32];

            self.packed_edges.extend_from_slice(&instance);
        }
    }
}
