use super::{
    Camera, Node, SPATIAL_FLAG_HIDDEN, SPATIAL_LAYOUT_EDGE_FLOATS, SPATIAL_LAYOUT_NODE_FLOATS,
    World,
};
use crate::order::sort_by;

const NODE_FLOATS: usize = SPATIAL_LAYOUT_NODE_FLOATS as usize;
const EDGE_FLOATS: usize = SPATIAL_LAYOUT_EDGE_FLOATS as usize;

pub(super) struct Projection {
    screen: Option<[f32; 4]>,
    slice: f32,
}

impl Projection {
    fn new(camera: &Camera, node: &Node) -> Self {
        let slice = if node.visible() {
            camera.alpha(node.position[2])
        } else {
            0.0
        };

        let screen = if slice > 0.0 {
            camera.project(node.position, node.radius)
        } else {
            None
        };

        Self { screen, slice }
    }

    fn center_in_view([x, y, _, _]: [f32; 4], camera: &Camera) -> bool {
        (0.0..=camera.width).contains(&x) && (0.0..=camera.height).contains(&y)
    }
}

impl World {
    pub(super) fn pack(&mut self) -> u32 {
        if !self.dirty {
            return self.generation;
        }

        // Publish a pickable picture. Rebuild once after a batch of edits,
        // not on the first pointer event or when only the camera moved.
        self.prepare_index();
        self.project_nodes();

        self.pack_nodes();
        self.pack_edges();
        self.edge_floats = self.packed_edges.len();

        // Complete the last texture row in place. A single-row plane can
        // use a narrow write. Logical lengths never include padding.
        for data in [&mut self.packed_nodes, &mut self.packed_edges] {
            let row = super::SPATIAL_LAYOUT_ROW_FLOATS as usize;
            if data.len() > row {
                data.resize(data.len().next_multiple_of(row), 0.0);
            }
        }

        self.generation = self.generation.wrapping_add(1).max(1);
        self.dirty = false;
        self.generation
    }

    fn project_nodes(&mut self) {
        self.projected.clear();
        self.projected.reserve(self.nodes.len());
        self.order.clear();

        for (i, node) in self.nodes.iter().enumerate() {
            let projection = Projection::new(&self.camera, node);

            if let Some([_, _, _, depth]) = projection.screen {
                // Nonnegative depth bits order like floats. Sort once on a
                // contiguous key, far first and larger IDs last on ties.
                let far_first = !depth.abs().to_bits();
                let key = (u64::from(far_first) << 32) | u64::from(node.id);
                self.order.push((key, i));
            }

            self.projected.push(projection);
        }

        if !self.order.is_sorted_by_key(|row| row.0) {
            sort_by(&mut self.order, |a, b| a.0.cmp(&b.0));
        }
    }

    fn pack_nodes(&mut self) {
        self.packed_nodes.clear();
        self.packed_nodes.reserve(self.order.len() * NODE_FLOATS);

        for &(_, i) in &self.order {
            let node = &self.nodes[i];
            let projection = &self.projected[i];
            let [x, y, radius, depth] = projection.screen.unwrap();
            let [r, g, b, a] = node.color.to_be_bytes().map(|c| c as f32 / 255.0);

            // Three RGBA32F texels: CSS geometry, straight RGBA, attributes.
            let instance: [f32; NODE_FLOATS] = [
                x,
                y,
                radius,
                depth,
                r,
                g,
                b,
                a * projection.slice,
                node.kind as f32,
                node.weight,
                (node.id == self.hover) as u8 as f32,
                (node.id == self.selected) as u8 as f32,
            ];

            self.packed_nodes.extend_from_slice(&instance);
        }
    }

    fn pack_edges(&mut self) {
        self.resolve_endpoints();
        self.packed_edges.clear();

        for &[i, src, dst] in &self.endpoints {
            let edge = &self.edges[i];
            let a = &self.projected[src];
            let b = &self.projected[dst];
            let alpha = a.slice.min(b.slice);

            if alpha <= 0.0 || edge.flags & SPATIAL_FLAG_HIDDEN != 0 {
                continue;
            }

            // A segment can cross the viewport even if neither endpoint does.
            let points = match (a.screen, b.screen) {
                (Some(p), Some(q))
                    if Projection::center_in_view(p, &self.camera)
                        && Projection::center_in_view(q, &self.camera) =>
                {
                    Some([p[0], p[1], q[0], q[1]])
                }
                _ => self.camera.project_edge(
                    self.nodes[src].position,
                    self.nodes[dst].position,
                    edge.weight,
                ),
            };
            let Some([x1, y1, x2, y2]) = points else {
                continue;
            };

            // Two RGBA32F texels: CSS endpoints, width/alpha/attributes.
            let instance: [f32; EDGE_FLOATS] = [
                x1,
                y1,
                x2,
                y2,
                edge.weight,
                alpha,
                edge.kind as f32,
                edge.flags as f32,
            ];

            self.packed_edges.extend_from_slice(&instance);
        }
    }
}
