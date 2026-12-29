use super::{Camera, Node};
use alloc::vec::Vec;
use core::ops::Range;

const LEAF_SIZE: usize = 8;

// A preorder BVH over world-space centers. Each subtree records its largest
// radius separately: screen padding is in pixels, not world units. Orbiting,
// changing the slice, and changing visibility all reuse the same tree.
pub(super) struct Index {
    order: Vec<usize>,
    blocks: Vec<Block>,
}

struct Block {
    min: [f32; 3],
    max: [f32; 3],
    radius: f32,
    range: Range<usize>,
    after: usize,
}

fn build(blocks: &mut Vec<Block>, nodes: &[Node], order: &mut [usize], start: usize) {
    let mut min = [f32::INFINITY; 3];
    let mut max = [f32::NEG_INFINITY; 3];
    let mut radius = 0.0_f32;

    for &i in order.iter() {
        let node = &nodes[i];
        radius = radius.max(node.radius);

        for axis in 0..3 {
            min[axis] = min[axis].min(node.position[axis]);
            max[axis] = max[axis].max(node.position[axis]);
        }
    }

    let index = blocks.len();
    blocks.push(Block {
        min,
        max,
        radius,
        range: start..start + order.len(),
        after: index + 1,
    });

    if order.len() <= LEAF_SIZE {
        return;
    }

    // Split the longest axis at the median, even for coincident centers.
    let mut axis = 0;

    for i in 1..3 {
        if max[i] - min[i] > max[axis] - min[axis] {
            axis = i;
        }
    }

    let mid = order.len() / 2;
    order.select_nth_unstable_by(mid, |&a, &b| {
        nodes[a].position[axis].total_cmp(&nodes[b].position[axis])
    });

    let (left, right) = order.split_at_mut(mid);
    build(blocks, nodes, left, start);
    build(blocks, nodes, right, start + mid);
    blocks[index].after = blocks.len();
}

impl Index {
    pub(super) fn new() -> Self {
        Self {
            order: Vec::new(),
            blocks: Vec::new(),
        }
    }

    pub(super) fn rebuild(&mut self, nodes: &[Node], _camera: &Camera) {
        self.order.clear();
        self.blocks.clear();

        if !nodes.is_empty() {
            self.order.extend(0..nodes.len());
            build(&mut self.blocks, nodes, &mut self.order, 0);
        }
    }

    fn nearest(
        &self,
        nodes: &[Node],
        camera: &Camera,
        overlaps: impl Fn(&Block) -> bool,
        hit: impl Fn(&Node) -> Option<f64>,
    ) -> u32 {
        let mut best = f64::INFINITY;
        let mut id = 0;
        let mut cursor = 0;

        while let Some(block) = self.blocks.get(cursor) {
            if !overlaps(block) {
                cursor = block.after;
                continue;
            }

            cursor += 1;
            if cursor != block.after {
                continue; // The next block is the left child.
            }

            for &i in &self.order[block.range.clone()] {
                let node = &nodes[i];

                if !node.visible() || camera.alpha(node.position[2]) <= 0.0 {
                    continue;
                }

                if let Some(distance) = hit(node)
                    && (distance < best || (distance == best && node.id > id))
                {
                    best = distance;
                    id = node.id;
                }
            }
        }
        id
    }

    pub(super) fn screen(
        &self,
        nodes: &[Node],
        camera: &Camera,
        x: f32,
        y: f32,
        padding: f32,
    ) -> u32 {
        if !x.is_finite() || !y.is_finite() || !padding.is_finite() {
            return 0;
        }

        let padding = padding.max(0.0);
        self.nearest(
            nodes,
            camera,
            |block| block.screen(camera, x, y, padding),
            |node| {
                let [cx, cy, radius, depth] = camera.project(node.position, node.radius)?;

                let dx = f64::from(x) - f64::from(cx);
                let dy = f64::from(y) - f64::from(cy);
                let r = f64::from(radius + padding);
                (dx * dx + dy * dy <= r * r).then_some(f64::from(depth))
            },
        )
    }

    pub(super) fn ray(
        &self,
        nodes: &[Node],
        camera: &Camera,
        origin: [f32; 3],
        direction: [f32; 3],
    ) -> u32 {
        if !origin.into_iter().all(f32::is_finite) || !direction.into_iter().all(f32::is_finite) {
            return 0;
        }

        let origin = origin.map(f64::from);
        let direction = direction.map(f64::from);
        let length_sq = dot(direction, direction);

        if length_sq == 0.0 {
            return 0;
        }

        self.nearest(
            nodes,
            camera,
            |block| block.ray(origin, direction),
            |node| sphere(node, origin, direction, length_sq),
        )
    }
}

impl Block {
    // Bound one homogeneous coordinate by choosing the two extreme corners
    // for its matrix row. Keep the same arithmetic order as Camera::project.
    fn clip(&self, matrix: &[f32; 16], row: usize) -> (f32, f32) {
        let extent = |axis: usize| {
            let weight = matrix[row + 4 * axis];
            let a = self.min[axis] * weight;
            let b = self.max[axis] * weight;
            (a.min(b), a.max(b))
        };

        let (x0, x1) = extent(0);
        let (y0, y1) = extent(1);
        let (z0, z1) = extent(2);
        let offset = matrix[row + 12];
        (x0 + y0 + z0 + offset, x1 + y1 + z1 + offset)
    }

    fn screen(&self, camera: &Camera, x: f32, y: f32, padding: f32) -> bool {
        let matrix = camera.matrix();
        let (near, far) = self.clip(matrix, 3);

        if near <= 0.0 {
            // A box straddling the eye plane has no finite projection bound.
            return far > 0.0;
        }

        let radius = f64::from(self.radius * camera.height / near + padding);
        let overlaps = |row, point: f32, size: f32| {
            let (lo, hi) = self.clip(matrix, row);
            let (lo, hi) = if row == 1 { (-hi, -lo) } else { (lo, hi) };

            let lo = lo / if lo < 0.0 { near } else { far };
            let hi = hi / if hi > 0.0 { near } else { far };
            let min = (1.0 + lo) * 0.5 * size;
            let max = (1.0 + hi) * 0.5 * size;

            f64::from(min) - f64::from(point) <= radius
                && f64::from(point) - f64::from(max) <= radius
        };

        overlaps(0, x, camera.width) && overlaps(1, y, camera.height)
    }

    fn ray(&self, origin: [f64; 3], direction: [f64; 3]) -> bool {
        let mut enter = 0.0_f64;
        let mut exit = f64::INFINITY;

        for i in 0..3 {
            let lo = f64::from(self.min[i]) - f64::from(self.radius) - origin[i];
            let hi = f64::from(self.max[i]) + f64::from(self.radius) - origin[i];

            if direction[i] == 0.0 {
                if lo > 0.0 || hi < 0.0 {
                    return false;
                }
                continue;
            }

            let a = lo / direction[i];
            let b = hi / direction[i];
            enter = enter.max(a.min(b));
            exit = exit.min(a.max(b));

            if enter > exit {
                return false;
            }
        }

        true
    }
}

fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn sphere(node: &Node, origin: [f64; 3], dir: [f64; 3], length_sq: f64) -> Option<f64> {
    let delta = core::array::from_fn(|i| f64::from(node.position[i]) - origin[i]);
    let r = f64::from(node.radius);
    let outside = dot(delta, delta) - r * r;
    let along = dot(delta, dir);

    if outside <= 0.0 {
        return Some(0.0);
    }

    if along <= 0.0 {
        return None;
    }

    // The cross product keeps small perpendicular offsets at large distances.
    // Rationalize the smaller quadratic root for origins near the surface.
    let cross = [
        delta[1] * dir[2] - delta[2] * dir[1],
        delta[2] * dir[0] - delta[0] * dir[2],
        delta[0] * dir[1] - delta[1] * dir[0],
    ];
    let discriminant = r * r * length_sq - dot(cross, cross);

    if discriminant < 0.0 {
        return None;
    }

    Some(outside / (along + libm::sqrt(discriminant)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::spatial::SPATIAL_FLAG_HIDDEN;

    fn node(id: u32, position: [f32; 3], radius: f32) -> Node {
        Node {
            id,
            position,
            radius,
            flags: 0,
            color: u32::MAX,
            kind: 0,
            weight: 1.0,
            target: None,
        }
    }

    #[test]
    fn ray_uses_forward_surface_entry_not_center_distance() {
        let camera = Camera::new();
        let nodes = [node(1, [5.0, 0.0, 0.0], 4.0), node(2, [2.0, 0.0, 0.0], 0.5)];
        let mut index = Index::new();
        index.rebuild(&nodes, &camera);
        let pick = |x, dx| index.ray(&nodes, &camera, [x, 0.0, 0.0], [dx, 0.0, 0.0]);
        assert_eq!(pick(0.0, 7.0), 1);
        assert_eq!(pick(0.0, -7.0), 0);
        assert_eq!(pick(2.0, -1.0), 2); // Both contain the origin.
        assert_eq!(pick(1.0, -1.0), 1); // Starts exactly on the sphere.
        assert_eq!(pick(2.0, 0.0), 0);
        assert_eq!(pick(2.0, f32::NAN), 0);
    }

    #[test]
    fn distant_tangent_is_not_confused_with_a_near_miss() {
        let camera = Camera::new();
        let nodes = [
            node(1, [1.0, 0.0, -1.0e8], 1.0),
            node(2, [1.125, 0.0, -1.0e8], 1.0),
        ];
        let mut index = Index::new();
        index.rebuild(&nodes, &camera);
        for dz in [-1.0, -1.0e-30, -1.0e30] {
            assert_eq!(index.ray(&nodes, &camera, [0.0; 3], [0.0, -0.0, dz]), 1);
        }
    }

    #[test]
    fn screen_uses_css_circles_and_reprojects_after_motion() {
        let mut camera = Camera::new();
        camera.viewport(1024.0, 512.0, 2.0);
        let mut nodes = vec![node(1, [0.0; 3], 8.0)];
        for id in 2..66 {
            nodes.push(node(id, [id as f32 * 100.0, 0.0, 0.0], 4.0));
        }
        let mut index = Index::new();
        index.rebuild(&nodes, &camera);
        assert_eq!(index.screen(&nodes, &camera, 523.0, 256.0, 3.0), 1);
        assert_eq!(index.screen(&nodes, &camera, 520.0, 264.0, 0.0), 0);
        assert_eq!(index.screen(&nodes, &camera, 523.0, 256.0, -3.0), 0);
        camera.fly_to([6010.0, 4.0, 2.0], 2.0, 0.5, -0.3, true);
        let [x, y, r, _] = camera.project([6000.0, 0.0, 0.0], 4.0).unwrap();
        assert_eq!(index.screen(&nodes, &camera, x, y - r - 2.0, 3.0), 60);
    }

    #[test]
    fn live_slice_and_visibility_filter_both_queries_without_rebuilding() {
        let mut camera = Camera::new();
        camera.viewport(1024.0, 512.0, 1.0);
        let mut nodes = [
            node(1, [0.0; 3], 1.0),
            node(2, [0.0, 0.0, 5.0], 1.0),
            node(3, [0.0, 0.0, 5.0], 1.0),
        ];
        let mut index = Index::new();
        index.rebuild(&nodes, &camera);
        let check = |nodes: &[Node], camera: &Camera, id| {
            assert_eq!(index.screen(nodes, camera, 512.0, 256.0, 0.0), id);
            assert_eq!(
                index.ray(nodes, camera, [0.0, 0.0, 9.0], [0.0, 0.0, -1.0]),
                id
            );
        };
        check(&nodes, &camera, 3);
        camera.slice(-1.0, 4.0, 2.0);
        check(&nodes, &camera, 3);
        camera.slice(-1.0, 4.0, 0.0);
        check(&nodes, &camera, 1);
        camera.slice(0.0, 0.0, 0.0);
        nodes[2].flags = SPATIAL_FLAG_HIDDEN;
        check(&nodes, &camera, 2);
        nodes[1].color &= !255;
        check(&nodes, &camera, 1);
    }
}
