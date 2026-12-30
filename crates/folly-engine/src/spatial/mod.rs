use alloc::vec::Vec;

use crate::Event;

mod camera;
mod model;
mod packing;
mod pick;

#[cfg(test)]
mod model_tests;
#[cfg(test)]
mod tests;

use camera::Camera;
use model::Slots;
use pick::Index;

pub const SPATIAL_FLAG_HIDDEN: u32 = 1;
pub const SPATIAL_LOD_MACRO: u32 = 0;
pub const SPATIAL_LOD_MESO: u32 = 1;
pub const SPATIAL_LOD_MICRO: u32 = 2;
pub const SPATIAL_LAYOUT_NODE_FLOATS: u32 = 12;
pub const SPATIAL_LAYOUT_EDGE_FLOATS: u32 = 8;
pub const SPATIAL_LAYOUT_ROW_FLOATS: u32 = 4096;

const LIMIT: f32 = 1.0e9;

#[derive(PartialEq)]
struct Territory {
    center: [f32; 3],
    radius: f32,
    flags: u32,
}

#[derive(PartialEq)]
struct Motion {
    start: [f32; 3],
    destination: [f32; 3],
    elapsed_ms: f64,
}

#[derive(PartialEq)]
struct Node {
    id: u32,
    position: [f32; 3],
    radius: f32,
    color: u32,
    kind: u32,
    weight: f32,
    flags: u32,
    target: Option<Motion>,
}

#[derive(PartialEq)]
struct Edge {
    id: u32,
    src: u32,
    dst: u32,
    weight: f32,
    kind: u32,
    flags: u32,
}

struct World {
    camera: Camera,
    territories: Vec<(u32, Territory)>,
    anchor: [f32; 3],
    nodes: Vec<Node>,
    node_slots: Slots,
    edges: Vec<Edge>,
    edge_slots: Slots,
    moving: usize,
    hover: u32,
    selected: u32,
    index: Index,
    index_dirty: bool,
    // [edge, source, destination] slots in draw order, cached across frames.
    endpoints: Vec<[usize; 3]>,
    // (ID, dense slot) for each visible node in the published buffers.
    order: Vec<(u32, usize)>,
    order_dirty: bool,
    packed_nodes: Vec<f32>,
    packed_edges: Vec<f32>,
    edge_floats: usize,
    data_dirty: bool,
    data_generation: u32,
}

impl World {
    fn new() -> Self {
        Self {
            camera: Camera::new(),
            territories: Vec::new(),
            anchor: [0.0; 3],
            nodes: Vec::new(),
            node_slots: Slots::default(),
            edges: Vec::new(),
            edge_slots: Slots::default(),
            moving: 0,
            hover: 0,
            selected: 0,
            index: Index::new(),
            index_dirty: false,
            endpoints: Vec::new(),
            order: Vec::new(),
            order_dirty: false,
            packed_nodes: Vec::new(),
            packed_edges: Vec::new(),
            edge_floats: 0,
            data_dirty: true,
            data_generation: 0,
        }
    }

    fn prepare_index(&mut self) {
        if self.index_dirty {
            self.index.rebuild(&self.nodes, &self.camera);
            self.index_dirty = false;
        }
    }
}

pub struct State {
    worlds: Vec<(u32, World)>,
    last_id: u32,
}

impl State {
    pub fn new() -> Self {
        Self {
            worlds: Vec::new(),
            last_id: 0,
        }
    }

    pub fn transition(&mut self, event: Event) {
        // Route-scoped owners dispose their own worlds. Standalone worlds
        // also survive device replacement: no GPU resources live here.
        if event == Event::Stop {
            self.worlds.clear();
        }
    }

    fn create(&mut self) -> u32 {
        let Some(h) = self.last_id.checked_add(1) else {
            return 0;
        };

        self.last_id = h;
        self.worlds.push((h, World::new()));
        h
    }

    fn slot(&self, h: u32) -> Option<usize> {
        self.worlds.iter().position(|(id, _)| *id == h)
    }

    fn get(&self, h: u32) -> Option<&World> {
        Some(&self.worlds[self.slot(h)?].1)
    }

    fn get_mut(&mut self, h: u32) -> Option<&mut World> {
        let i = self.slot(h)?;
        Some(&mut self.worlds[i].1)
    }

    fn camera(&mut self, h: u32, edit: impl FnOnce(&mut Camera) -> bool) -> bool {
        self.get_mut(h).is_some_and(|w| edit(&mut w.camera))
    }
}

engine_api! {
    fn spatial_create(&mut self) -> u32 {
        if self.stopped { 0 } else { self.spatial.create() }
    }
    fn spatial_dispose(&mut self, h: u32) -> bool {
        let Some(i) = self.spatial.slot(h) else { return false };
        self.spatial.worlds.swap_remove(i);
        true
    }
    fn spatial_territory(&mut self, h: u32, id: u32, x: f32, y: f32, z: f32, radius: f32, flags: u32) -> bool {
        self.spatial.get_mut(h).is_some_and(|w| w.territory(id, Territory {
            center: [x, y, z], radius, flags,
        }))
    }
    fn spatial_anchor(&mut self, h: u32, territory: u32, id: u32) -> usize {
        self.spatial.get_mut(h).map_or(0, |w| w.anchor(territory, id))
    }
    fn spatial_remove_territory(&mut self, h: u32, id: u32) -> bool {
        self.spatial.get_mut(h).is_some_and(|w| w.remove_territory(id))
    }
    fn spatial_node(&mut self, h: u32, id: u32, x: f32, y: f32, z: f32, radius: f32,
                    color: u32, kind: u32, weight: f32, flags: u32) -> bool {
        self.spatial.get_mut(h).is_some_and(|w| w.node(Node {
            id, position: [x, y, z], radius, color, kind, weight, flags, target: None,
        }))
    }
    fn spatial_target(&mut self, h: u32, id: u32, x: f32, y: f32, z: f32) -> bool {
        self.spatial.get_mut(h).is_some_and(|w| w.target(id, [x, y, z]))
    }
    fn spatial_remove_node(&mut self, h: u32, id: u32) -> bool {
        self.spatial.get_mut(h).is_some_and(|w| w.remove_node(id))
    }
    fn spatial_edge(&mut self, h: u32, id: u32, src: u32, dst: u32, weight: f32, kind: u32, flags: u32) -> bool {
        self.spatial.get_mut(h).is_some_and(|w| w.edge(Edge { id, src, dst, weight, kind, flags }))
    }
    fn spatial_remove_edge(&mut self, h: u32, id: u32) -> bool {
        self.spatial.get_mut(h).is_some_and(|w| w.remove_edge(id))
    }
    fn spatial_highlight(&mut self, h: u32, hover: u32, selected: u32) -> bool {
        self.spatial.get_mut(h).is_some_and(|w| w.highlight(hover, selected))
    }
    fn spatial_hovered(&mut self, h: u32) -> u32 {
        self.spatial.get(h).map_or(0, |w| w.hover)
    }
    fn spatial_selected(&mut self, h: u32) -> u32 {
        self.spatial.get(h).map_or(0, |w| w.selected)
    }
    fn spatial_hover_slot(&mut self, h: u32) -> u32 {
        self.spatial.get(h).map_or(0, |w| w.packed_slot(w.hover))
    }
    fn spatial_selected_slot(&mut self, h: u32) -> u32 {
        self.spatial.get(h).map_or(0, |w| w.packed_slot(w.selected))
    }
    fn spatial_viewport(&mut self, h: u32, width: f32, height: f32, dpr: f32) -> bool {
        self.spatial.camera(h, |c| c.viewport(width, height, dpr))
    }
    fn spatial_fly_to(&mut self, h: u32, x: f32, y: f32, z: f32, zoom: f32,
                      yaw: f32, pitch: f32, instant: bool) -> bool {
        self.spatial.camera(h, |c| c.fly_to([x, y, z], zoom, yaw, pitch, instant))
    }
    fn spatial_pan(&mut self, h: u32, dx: f32, dy: f32) -> bool {
        self.spatial.camera(h, |c| c.pan(dx, dy))
    }
    fn spatial_orbit(&mut self, h: u32, yaw: f32, pitch: f32) -> bool {
        self.spatial.camera(h, |c| c.orbit(yaw, pitch))
    }
    fn spatial_zoom(&mut self, h: u32, factor: f32) -> bool {
        self.spatial.camera(h, |c| c.zoom(factor))
    }
    fn spatial_zoom_at(&mut self, h: u32, x: f32, y: f32, factor: f32, instant: bool) -> bool {
        self.spatial.camera(h, |c| c.zoom_at(x, y, factor, instant))
    }
    fn spatial_halt(&mut self, h: u32) -> bool {
        self.spatial.camera(h, Camera::halt)
    }
    fn spatial_constrain(&mut self, h: u32, x0: f32, y0: f32, z0: f32, x1: f32, y1: f32, z1: f32, softness: f32) -> bool {
        self.spatial.camera(h, |c| c.constrain([x0, y0, z0], [x1, y1, z1], softness))
    }
    fn spatial_snap(&mut self, h: u32) -> bool {
        self.spatial.camera(h, |c| c.snap())
    }
    fn spatial_slice(&mut self, h: u32, min: f32, max: f32, feather: f32) -> bool {
        self.spatial.camera(h, |c| c.slice(min, max, feather))
    }
    fn spatial_step(&mut self, h: u32, dt_ms: f64) -> bool {
        self.spatial.get_mut(h).is_some_and(|w| w.step(dt_ms))
    }
    fn spatial_is_awake(&mut self, h: u32) -> bool {
        self.spatial.get(h).is_some_and(|w| w.moving != 0 || w.camera.awake())
    }
    fn spatial_lod(&mut self, h: u32) -> u32 {
        self.spatial.get(h).map_or(0, |w| w.camera.lod())
    }
    fn spatial_hit(&mut self, h: u32, x: f32, y: f32, padding: f32) -> u32 {
        let Some(w) = self.spatial.get_mut(h) else { return 0 };
        w.prepare_index();
        w.index.screen(&w.nodes, &w.camera, x, y, padding)
    }
    fn spatial_ray(&mut self, h: u32, ox: f32, oy: f32, oz: f32, dx: f32, dy: f32, dz: f32) -> u32 {
        let Some(w) = self.spatial.get_mut(h) else { return 0 };
        w.prepare_index();
        w.index.ray(&w.nodes, &w.camera, [ox, oy, oz], [dx, dy, dz])
    }
    fn spatial_pack(&mut self, h: u32) -> u32 {
        self.spatial.get_mut(h).map_or(0, World::pack)
    }
    fn spatial_generation(&mut self, h: u32) -> u32 {
        self.spatial.get(h).filter(|w| !w.data_dirty).map_or(0, |w| w.data_generation)
    }
    fn spatial_nodes_ptr(&mut self, h: u32) -> usize {
        self.spatial.get(h).filter(|w| !w.order.is_empty()).map_or(0, |w| w.packed_nodes.as_ptr() as usize)
    }
    fn spatial_nodes_len(&mut self, h: u32) -> u32 {
        self.spatial.get(h).map_or(0, |w| w.order.len() as u32 * SPATIAL_LAYOUT_NODE_FLOATS)
    }
    fn spatial_edges_ptr(&mut self, h: u32) -> usize {
        self.spatial.get(h).filter(|w| w.edge_floats != 0).map_or(0, |w| w.packed_edges.as_ptr() as usize)
    }
    fn spatial_edges_len(&mut self, h: u32) -> u32 {
        self.spatial.get(h).map_or(0, |w| w.edge_floats as u32)
    }
    fn spatial_matrix_ptr(&mut self, h: u32) -> usize {
        self.spatial.get(h).map_or(0, |w| w.camera.matrix().as_ptr() as usize)
    }
    fn spatial_origin_ptr(&mut self, h: u32) -> usize {
        self.spatial.get(h).map_or(0, |w| w.camera.origin().as_ptr() as usize)
    }
    fn spatial_slice_ptr(&mut self, h: u32) -> usize {
        self.spatial.get(h).map_or(0, |w| w.camera.slice_params().as_ptr() as usize)
    }
}
