use super::{Edge, LIMIT, Motion, Node, SPATIAL_FLAG_HIDDEN, Territory, World};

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
        let mut x = seed;
        x = (x ^ (x >> 16)).wrapping_mul(0x7feb_352d);
        x = (x ^ (x >> 15)).wrapping_mul(0x846c_a68b);

        ((x ^ (x >> 16)) >> 8) as f32 / 8_388_608.0 - 1.0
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
    fn advance(&mut self, decay: f32) -> [f32; 3] {
        self.remaining *= decay;

        // Evaluate from a fixed start. Repeated f32 additions can otherwise
        // round back to the current coordinate and never reach the target.
        core::array::from_fn(|i| {
            let end = self.destination[i] as f64;
            let delta = (self.start[i] as f64 - end) * self.remaining as f64;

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
            || self.territories.get(&id) == Some(&territory)
        {
            return false;
        }

        self.territories.insert(id, territory);
        true
    }

    pub(super) fn anchor(&mut self, territory: u32, id: u32) -> usize {
        let Some(t) = self.territories.get(&territory) else {
            return 0;
        };

        if id == 0 {
            return 0;
        }

        self.anchor = anchor_point(territory, id, t);
        self.anchor.as_ptr() as usize
    }

    fn node_index(&self, id: u32) -> Result<usize, usize> {
        self.nodes.binary_search_by_key(&id, |node| node.id)
    }

    pub(super) fn node(&mut self, node: Node) -> bool {
        if node.id == 0
            || !valid_position(node.position)
            || !positive(node.radius)
            || !(0.0..=LIMIT).contains(&node.weight)
        {
            return false;
        }

        match self.node_index(node.id) {
            Ok(i) => {
                let old = &self.nodes[i];

                if *old == node {
                    return false;
                }

                self.index_dirty |= old.position != node.position || old.radius != node.radius;
                self.moving -= usize::from(old.target.is_some());
                self.nodes[i] = node;
            }
            Err(i) => {
                if i != self.nodes.len() {
                    self.endpoints.clear();
                }

                self.nodes.insert(i, node);
                self.index_dirty = true;
            }
        }

        self.dirty = true;
        true
    }

    pub(super) fn remove_node(&mut self, id: u32) -> bool {
        let Ok(i) = self.node_index(id) else {
            return false;
        };
        let old = self.nodes.remove(i);

        self.moving -= usize::from(old.target.is_some());
        self.edges.retain(|e| e.src != id && e.dst != id);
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
        let Ok(i) = self.node_index(id) else {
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
            remaining: 1.0,
        });

        self.moving -= usize::from(node.target.is_some());
        node.target = next;
        self.moving += usize::from(node.target.is_some());
        true
    }

    fn move_nodes(&mut self, dt_ms: f64) -> bool {
        let decay = libm::expf(-0.014 * dt_ms as f32);
        let mut changed = false;

        for node in &mut self.nodes {
            let Some(motion) = &mut node.target else {
                continue;
            };
            let position = motion.advance(decay);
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
            || self.node_index(edge.src).is_err()
            || self.node_index(edge.dst).is_err()
        {
            return false;
        }

        match self.edges.binary_search_by_key(&edge.id, |e| e.id) {
            Ok(i) if self.edges[i] == edge => return false,
            Ok(i) => self.edges[i] = edge,
            Err(i) => self.edges.insert(i, edge),
        }

        self.endpoints.clear();
        self.dirty = true;
        true
    }

    pub(super) fn remove_edge(&mut self, id: u32) -> bool {
        let Ok(i) = self.edges.binary_search_by_key(&id, |e| e.id) else {
            return false;
        };

        self.edges.remove(i);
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
        for edge in &self.edges {
            let src = self.node_index(edge.src).unwrap();
            let dst = self.node_index(edge.dst).unwrap();
            self.endpoints.push([src, dst]);
        }
    }

    pub(super) fn highlight(&mut self, hover: u32, selected: u32) -> bool {
        if (hover, selected) == (self.hover, self.selected)
            || (hover != 0 && self.node_index(hover).is_err())
            || (selected != 0 && self.node_index(selected).is_err())
        {
            return false;
        }

        self.hover = hover;
        self.selected = selected;
        self.dirty = true;

        true
    }
}
