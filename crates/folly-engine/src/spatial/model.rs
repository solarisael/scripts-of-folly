use super::{Edge, LIMIT, Motion, Node, SPATIAL_FLAG_HIDDEN, Territory, World};
use crate::{math::decay, order::sort_by};
use alloc::vec::Vec;

fn mix(mut x: u32) -> u32 {
    x = (x ^ (x >> 16)).wrapping_mul(0x7feb_352d);
    x = (x ^ (x >> 15)).wrapping_mul(0x846c_a68b);
    x ^ (x >> 16)
}

// IDs are nonzero. Keep the records dense, and probe only (ID, slot) pairs
// so out-of-order hydration never shifts a suffix of nodes or edges.
#[derive(Default)]
pub(super) struct Slots(Vec<(u32, usize)>);

impl Slots {
    fn bucket(&self, id: u32) -> usize {
        let mask = self.0.len() - 1;
        let mut i = mix(id) as usize & mask;
        while self.0[i].0 != 0 && self.0[i].0 != id {
            i = (i + 1) & mask;
        }
        i
    }

    fn get(&self, id: u32) -> Option<usize> {
        if id == 0 || self.0.is_empty() {
            return None;
        }
        let (key, slot) = self.0[self.bucket(id)];
        (key == id).then_some(slot)
    }

    fn put(&mut self, id: u32, slot: usize) {
        let i = self.bucket(id);
        self.0[i] = (id, slot);
    }

    fn append(&mut self, id: u32, slot: usize) {
        // The new dense slot is the current number of live entries.
        if slot * 4 >= self.0.len() * 3 {
            let size = (self.0.len() * 2).max(8);
            let old = core::mem::replace(&mut self.0, alloc::vec![(0, 0); size]);
            for (key, index) in old {
                if key != 0 {
                    self.put(key, index);
                }
            }
        }
        self.put(id, slot);
    }

    fn remove(&mut self, id: u32, moved: Option<u32>) {
        let mut i = self.bucket(id);
        let (_, slot) = core::mem::take(&mut self.0[i]);
        // Repair the probe chain across the hole before remapping the
        // record that swap_remove moved into this dense slot.
        loop {
            i = (i + 1) & (self.0.len() - 1);
            let (key, index) = core::mem::take(&mut self.0[i]);
            if key == 0 {
                break;
            }
            self.put(key, index);
        }
        if let Some(key) = moved {
            self.put(key, slot);
        }
    }
}

fn valid_position(position: [f32; 3]) -> bool {
    position.iter().all(|x| x.abs() <= LIMIT)
}

fn positive(value: f32) -> bool {
    value > 0.0 && value <= LIMIT
}

// Sample a sphere by rejection. The stream belongs to this pair of IDs,
// never to the world or its insertion order.
fn anchor_point(territory: u32, id: u32, t: &Territory) -> [f32; 3] {
    let mut seed = id ^ territory.wrapping_mul(0x85eb_ca6b);
    let mut sample = || {
        seed = seed.wrapping_add(0x9e37_79b9);
        (mix(seed) >> 8) as f32 / 8_388_608.0 - 1.0
    };

    let radius_squared = t.radius as f64 * t.radius as f64;

    loop {
        let point = t.center.map(|center| center + sample() * t.radius);

        // Test the returned coordinates, not the unit offsets. At large
        // centers, rounding to f32 can put the result outside a small sphere.
        let distance_squared = point
            .iter()
            .zip(t.center)
            .map(|(&p, c)| {
                let d = p as f64 - c as f64;
                d * d
            })
            .sum::<f64>();

        if distance_squared <= radius_squared {
            return point;
        }
    }
}

impl Node {
    pub(super) fn visible(&self) -> bool {
        self.flags & SPATIAL_FLAG_HIDDEN == 0 && self.color & 255 != 0
    }
}

impl Motion {
    fn advance(&mut self, dt_ms: f64) -> [f32; 3] {
        self.elapsed_ms += dt_ms;
        let remaining = f64::from(decay(-0.014 * self.elapsed_ms));

        // Evaluate from a fixed start. Repeated f32 additions can otherwise
        // round back to the current coordinate and never reach the target.
        core::array::from_fn(|i| {
            let end = self.destination[i] as f64;
            let delta = (self.start[i] as f64 - end) * remaining;

            if delta.abs() <= 0.0001 {
                end as f32
            } else {
                (end + delta) as f32
            }
        })
    }
}

impl World {
    pub(super) fn territory(&mut self, id: u32, territory: Territory) -> bool {
        if id == 0
            || !positive(territory.radius)
            || !territory
                .center
                .iter()
                .all(|x| x.abs() as f64 + territory.radius as f64 <= LIMIT as f64)
        {
            return false;
        }

        if let Some((_, old)) = self.territories.iter_mut().find(|(key, _)| *key == id) {
            if *old == territory {
                return false;
            }
            *old = territory;
        } else {
            self.territories.push((id, territory));
        }
        true
    }

    pub(super) fn remove_territory(&mut self, id: u32) -> bool {
        let Some(i) = self.territories.iter().position(|(key, _)| *key == id) else {
            return false;
        };
        self.territories.swap_remove(i);
        true
    }

    pub(super) fn anchor(&mut self, territory: u32, id: u32) -> usize {
        let Some((_, t)) = self.territories.iter().find(|(key, _)| *key == territory) else {
            return 0;
        };

        if id == 0 {
            return 0;
        }

        self.anchor = anchor_point(territory, id, t);
        self.anchor.as_ptr() as usize
    }

    pub(super) fn node(&mut self, node: Node) -> bool {
        if node.id == 0
            || !valid_position(node.position)
            || !positive(node.radius)
            || !(0.0..=LIMIT).contains(&node.weight)
        {
            return false;
        }

        match self.node_slots.get(node.id) {
            Some(i) => {
                let old = &self.nodes[i];

                if *old == node {
                    return false;
                }

                self.index_dirty |= old.position != node.position || old.radius != node.radius;
                self.moving -= usize::from(old.target.is_some());
                self.nodes[i] = node;
            }
            None => {
                self.node_slots.append(node.id, self.nodes.len());
                self.nodes.push(node);
                self.index_dirty = true;
            }
        }

        self.dirty = true;
        true
    }

    pub(super) fn remove_node(&mut self, id: u32) -> bool {
        let Some(i) = self.node_slots.get(id) else {
            return false;
        };
        let old = self.nodes.swap_remove(i);
        self.node_slots.remove(id, self.nodes.get(i).map(|n| n.id));

        self.moving -= usize::from(old.target.is_some());
        for j in (0..self.edges.len()).rev() {
            let edge = &self.edges[j];
            if edge.src == id || edge.dst == id {
                self.remove_edge_at(j);
            }
        }
        self.endpoints.clear();

        if self.hover == id {
            self.hover = 0;
        }

        if self.selected == id {
            self.selected = 0;
        }

        self.index_dirty = true;
        self.dirty = true;
        true
    }

    pub(super) fn target(&mut self, id: u32, destination: [f32; 3]) -> bool {
        let Some(i) = self.node_slots.get(id) else {
            return false;
        };
        let node = &mut self.nodes[i];
        let goal = node
            .target
            .as_ref()
            .map_or(node.position, |m| m.destination);

        if !valid_position(destination) || goal == destination {
            return false;
        }

        let start = node.position;
        let next = (start != destination).then_some(Motion {
            start,
            destination,
            elapsed_ms: 0.0,
        });

        self.moving -= usize::from(node.target.is_some());
        node.target = next;
        self.moving += usize::from(node.target.is_some());
        true
    }

    fn move_nodes(&mut self, dt_ms: f64) -> bool {
        let mut changed = false;

        for node in &mut self.nodes {
            let Some(motion) = &mut node.target else {
                continue;
            };
            let position = motion.advance(dt_ms);
            changed |= position != node.position;
            node.position = position;

            if position == motion.destination {
                node.target = None;
                self.moving -= 1;
            }
        }

        self.index_dirty |= changed;
        changed
    }

    pub(super) fn step(&mut self, dt_ms: f64) -> bool {
        if !dt_ms.is_finite() || dt_ms <= 0.0 {
            return false;
        }

        let mut changed = self.camera.step(dt_ms);

        if self.moving != 0 {
            changed |= self.move_nodes(dt_ms);
        }

        self.dirty |= changed;
        changed
    }

    pub(super) fn edge(&mut self, edge: Edge) -> bool {
        if edge.id == 0
            || !positive(edge.weight)
            || self.node_slots.get(edge.src).is_none()
            || self.node_slots.get(edge.dst).is_none()
        {
            return false;
        }

        match self.edge_slots.get(edge.id) {
            Some(i) if self.edges[i] == edge => return false,
            Some(i) => {
                let old = &self.edges[i];
                if (old.src, old.dst) != (edge.src, edge.dst) {
                    self.endpoints.clear();
                }
                self.edges[i] = edge;
            }
            None => {
                self.edge_slots.append(edge.id, self.edges.len());
                self.edges.push(edge);
                self.endpoints.clear();
            }
        }
        self.dirty = true;
        true
    }

    fn remove_edge_at(&mut self, i: usize) {
        let old = self.edges.swap_remove(i);
        self.edge_slots
            .remove(old.id, self.edges.get(i).map(|e| e.id));
    }

    pub(super) fn remove_edge(&mut self, id: u32) -> bool {
        let Some(i) = self.edge_slots.get(id) else {
            return false;
        };

        self.remove_edge_at(i);
        self.endpoints.clear();
        self.dirty = true;

        true
    }

    pub(super) fn resolve_endpoints(&mut self) {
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

    pub(super) fn highlight(&mut self, hover: u32, selected: u32) -> bool {
        if (hover, selected) == (self.hover, self.selected)
            || (hover != 0 && self.node_slots.get(hover).is_none())
            || (selected != 0 && self.node_slots.get(selected).is_none())
        {
            return false;
        }

        self.hover = hover;
        self.selected = selected;
        self.dirty = true;

        true
    }
}
