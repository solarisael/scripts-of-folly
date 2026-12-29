use super::{Camera, Node};
use crate::{math::sqrt, order::select_by};
use alloc::vec::Vec;
use core::ops::Range;

const LEAF_SIZE: usize = 8;

// The center bounds drive splitting, clipping and slicing. The union of
// sphere bounds encloses both ray targets and camera-facing discs.
pub(super) struct Index {
    order: Vec<usize>,
    blocks: Vec<Block>,
}

struct Block {
    min: [f32; 3],
    max: [f32; 3],
    spheres: [[f64; 2]; 3],
    range: Range<usize>,
    axis: usize,
    right: usize,
}

fn sphere_bounds(nodes: &[Node], order: &[usize]) -> [[f64; 2]; 3] {
    let mut bounds = [[f64::INFINITY, f64::NEG_INFINITY]; 3];

    for &i in order {
        let node = &nodes[i];
        let r = f64::from(node.radius);

        for (pair, p) in bounds.iter_mut().zip(node.position) {
            pair[0] = pair[0].min(f64::from(p) - r);
            pair[1] = pair[1].max(f64::from(p) + r);
        }
    }

    // Expand before union and round outwards: at LIMIT even f64 can
    // round away a small radius before the camera origin is subtracted.
    bounds.map(|[lo, hi]| [lo.next_down(), hi.next_up()])
}

fn build(blocks: &mut Vec<Block>, nodes: &[Node], order: &mut [usize], start: usize) {
    let mut min = [f32::INFINITY; 3];
    let mut max = [f32::NEG_INFINITY; 3];

    for &i in order.iter() {
        let node = &nodes[i];

        for axis in 0..3 {
            min[axis] = min[axis].min(node.position[axis]);
            max[axis] = max[axis].max(node.position[axis]);
        }
    }

    let index = blocks.len();
    blocks.push(Block {
        min,
        max,
        spheres: [[0.0; 2]; 3],
        range: start..start + order.len(),
        axis: 0,
        right: 0,
    });

    if order.len() <= LEAF_SIZE {
        blocks[index].spheres = sphere_bounds(nodes, order);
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
    select_by(order, mid, |&a, &b| {
        nodes[a].position[axis].total_cmp(&nodes[b].position[axis])
    });

    let (left, right) = order.split_at_mut(mid);
    build(blocks, nodes, left, start);
    let sibling = blocks.len();
    build(blocks, nodes, right, start + mid);
    blocks[index].axis = axis;
    blocks[index].right = sibling;
    blocks[index].spheres = core::array::from_fn(|i| {
        let a = blocks[index + 1].spheres[i];
        let b = blocks[sibling].spheres[i];
        [a[0].min(b[0]), a[1].max(b[1])]
    });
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
        direction: [f32; 3],
        overlaps: impl Fn(&Block, f64) -> bool,
        hit: impl Fn(&Node) -> Option<f64>,
    ) -> u32 {
        let mut best = f64::INFINITY;
        let mut id = 0;
        // Median splits halve the range at each level. Defer the far side
        // of each split until the near side has tightened the hit bound.
        let mut pending = [0; usize::BITS as usize];
        let mut count = 0;
        let mut cursor = 0;
        while let Some(block) = self.blocks.get(cursor) {
            if camera.overlaps_slice(block.min[2], block.max[2]) && overlaps(block, best) {
                if block.right != 0 {
                    let children = [cursor + 1, block.right];
                    let first = usize::from(direction[block.axis] < 0.0);
                    cursor = children[first];
                    pending[count] = children[1 - first];
                    count += 1;
                    continue;
                }

                for &i in &self.order[block.range.clone()] {
                    let node = &nodes[i];
                    if node.visible()
                        && camera.alpha(node.position[2]) > 0.0
                        && let Some(distance) = hit(node)
                        && (distance < best || (distance == best && node.id > id))
                    {
                        best = distance;
                        id = node.id;
                    }
                }
            }
            if count == 0 {
                break;
            }
            count -= 1;
            cursor = pending[count];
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
        let cone = Cone::new(camera, x, y, padding);
        let m = camera.matrix();
        self.nearest(
            nodes,
            camera,
            [m[3], m[7], m[11]],
            |block, best| block.screen(camera, &cone, best),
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
        let dir = direction.map(f64::from);
        let length_sq = dot(dir, dir);

        if length_sq == 0.0 {
            return 0;
        }

        self.nearest(
            nodes,
            camera,
            direction,
            |block, best| block.ray(origin, dir, best),
            |node| sphere(node, origin, dir, length_sq),
        )
    }
}

// Each padded CSS edge gives a homogeneous half-space, e.g.
// width/2 * clip.x + (width/2 - x + padding) * clip.w >= 0.
// No division by the nearest corner, which can be behind the eye.
struct Cone {
    planes: [[f64; 4]; 4],
    scale: f64,
}

impl Cone {
    fn new(camera: &Camera, x: f32, y: f32, padding: f32) -> Self {
        let m = camera.matrix();
        let width = f64::from(camera.width);
        let height = f64::from(camera.height);
        let x = f64::from(x);
        let y = f64::from(y);
        let padding = f64::from(padding);
        let planes = core::array::from_fn(|i| {
            let row = i / 2;
            let sign = if i % 2 == 0 { 1.0 } else { -1.0 };
            let (half, point) = if row == 0 {
                (width * 0.5, x)
            } else {
                (height * 0.5, y)
            };
            let w = sign * (half - point) + padding;
            let axis = if row == 0 { sign * half } else { -sign * half };
            core::array::from_fn(|j| axis * f64::from(m[4 * j + row]) + w * f64::from(m[4 * j + 3]))
        });
        Self {
            planes,
            scale: width + height + x.abs() + y.abs() + padding,
        }
    }
}

impl Block {
    // Bound one homogeneous coordinate by choosing the two extreme corners
    // for its matrix row. Keep the same arithmetic order as Camera::project.
    fn clip(&self, camera: &Camera, row: usize) -> (f32, f32) {
        let matrix = camera.matrix();
        let extent = |axis: usize| {
            let weight = matrix[row + 4 * axis];
            let origin = camera.origin()[axis];
            let a = (self.min[axis] - origin) * weight;
            let b = (self.max[axis] - origin) * weight;
            (a.min(b), a.max(b))
        };

        let (x0, x1) = extent(0);
        let (y0, y1) = extent(1);
        let (z0, z1) = extent(2);
        let offset = matrix[row + 12];
        (x0 + y0 + z0 + offset, x1 + y1 + z1 + offset)
    }

    fn screen(&self, camera: &Camera, cone: &Cone, best: f64) -> bool {
        let (near, far) = self.clip(camera, 3);
        if far <= 0.0 {
            return false;
        }
        let (z_min, z_max) = self.clip(camera, 2);
        if z_max < 0.0 {
            return false;
        }

        let mut extent = f64::from(camera.matrix()[15]);
        let relative: [[f64; 2]; 3] = core::array::from_fn(|i| {
            let pair = self.spheres[i].map(|p| p - f64::from(camera.origin()[i]));
            extent += pair[0].abs().max(pair[1].abs());
            pair
        });
        // z is an affine function of w with slope > 1, so z - depth*w
        // is smallest at the near corner for any drawable depth. Allow
        // for f32 rounding in the separate clip rows and the CSS divide.
        let error = 16.0 * f64::from(f32::EPSILON) * extent;
        if f64::from(z_min) - best.min(1.0) * f64::from(near) > error {
            return false;
        }

        cone.planes.iter().all(|plane| {
            let mut support = plane[3];
            for i in 0..3 {
                support += plane[i] * relative[i][usize::from(plane[i] >= 0.0)];
            }
            support >= -error * cone.scale
        })
    }

    fn ray(&self, origin: [f64; 3], direction: [f64; 3], best: f64) -> bool {
        let mut enter = 0.0_f64;
        let mut exit = best * (1.0 + 16.0 * f64::EPSILON);

        for i in 0..3 {
            let lo = self.spheres[i][0] - origin[i];
            let hi = self.spheres[i][1] - origin[i];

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

    Some(outside / (along + sqrt(discriminant)))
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
    fn tiny_disc_survives_sphere_bounds_at_large_world_offset() {
        let mut camera = Camera::new();
        camera.viewport(1.0 / 64.0, 1.0 / 64.0, 1.0);
        let center = [crate::spatial::LIMIT, 0.0, 0.0];
        camera.fly_to(center, 10_000.0, 0.0, 0.0, true);
        let nodes = [node(1, center, 5.0e-8)];
        let mut index = Index::new();
        index.rebuild(&nodes, &camera);

        let mid = 1.0 / 128.0;
        assert_eq!(index.screen(&nodes, &camera, mid + 0.0004, mid, 0.0), 1);
        assert_eq!(index.screen(&nodes, &camera, mid + 0.0006, mid, 0.0), 0);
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
