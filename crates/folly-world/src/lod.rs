use alloc::vec::Vec;
use crate::math;

pub const WORLD_LOD_ACTIVE: u32 = 0;
pub const WORLD_LOD_ADJACENT: u32 = 1;
pub const WORLD_LOD_LANDMARK: u32 = 2;
pub const WORLD_LOD_CULLED: u32 = 3;

pub const WORLD_TRAVEL_FLIGHT: u32 = 0;
pub const WORLD_TRAVEL_PORTAL: u32 = 1;
pub const WORLD_TRAVEL_BURN: u32 = 2;
pub const WORLD_TRAVEL_BOUNDED: u32 = 3;

pub const WORLD_PRESSURE_NONE: u32 = 0;
pub const WORLD_PRESSURE_MODERATE: u32 = 1;
pub const WORLD_PRESSURE_CRITICAL: u32 = 2;

const MAX_CLOCK_MS: f64 = 9_007_199_254_740_991.0;
const MAX_REGIONS: usize = 256;
const LOD_HYSTERESIS: f32 = 0.08;
const MAX_STEP_MS: f64 = 100.0;

#[derive(Clone, Copy, Debug)]
pub struct Region {
    pub id: u32,
    pub center: [f32; 3],
    pub radius: f32,
    pub lod0_dist: f32,
    pub lod1_dist: f32,
    pub lod2_dist: f32,
    pub priority: u32,
    pub lod: u32,
    pub distance: f32,
    pub in_frustum: bool,
}

#[derive(Clone, Copy, Debug)]
struct Flight {
    from_pos: [f32; 3],
    to_pos: [f32; 3],
    from_target: [f32; 3],
    to_target: [f32; 3],
    duration_ms: f64,
    elapsed_ms: f64,
    last_ms: Option<f64>,
    kind: u32,
    active: bool,
}

impl Default for Flight {
    fn default() -> Self {
        Self {
            from_pos: [0.0; 3],
            to_pos: [0.0; 3],
            from_target: [0.0, 0.0, -1.0],
            to_target: [0.0, 0.0, -1.0],
            duration_ms: 0.0,
            elapsed_ms: 0.0,
            last_ms: None,
            kind: WORLD_TRAVEL_FLIGHT,
            active: false,
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Transition {
    pub id: u32,
    pub prev_lod: u32,
    pub next_lod: u32,
}

pub struct State {
    pub regions: Vec<Region>,
    pub active_region: u32,
    pub pressure: u32,
    pub pos: [f32; 3],
    pub target: [f32; 3],
    pub right: [f32; 3],
    pub up: [f32; 3],
    pub forward: [f32; 3],
    pub fov_rad: f32,
    pub aspect: f32,
    pub near: f32,
    pub far: f32,
    pub focus_dist: f32,
    pub aperture: f32,
    flight: Flight,
    transitions: Vec<Transition>,
    head: usize,
    last_transition: Transition,
    pub camera_buf: [f32; 16],
}

fn finite3(v: [f32; 3]) -> bool {
    v[0].is_finite() && v[1].is_finite() && v[2].is_finite()
}

fn valid_clock(now: f64) -> bool {
    now.is_finite() && (0.0..=MAX_CLOCK_MS).contains(&now)
}

fn sub3_f64(a: [f32; 3], b: [f32; 3]) -> [f64; 3] {
    [
        f64::from(a[0]) - f64::from(b[0]),
        f64::from(a[1]) - f64::from(b[1]),
        f64::from(a[2]) - f64::from(b[2]),
    ]
}

fn dot3_f64(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn cross3_f64(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

fn len3_f64(v: [f64; 3]) -> f64 {
    math::sqrt(dot3_f64(v, v))
}

fn normalize3_f64(v: [f64; 3], fallback: [f32; 3]) -> [f32; 3] {
    let l = len3_f64(v);
    if !l.is_finite() || l <= 1e-9 {
        fallback
    } else {
        [(v[0] / l) as f32, (v[1] / l) as f32, (v[2] / l) as f32]
    }
}

fn to_f64(v: [f32; 3]) -> [f64; 3] {
    [f64::from(v[0]), f64::from(v[1]), f64::from(v[2])]
}

fn lerp3(a: [f32; 3], b: [f32; 3], t: f64) -> [f32; 3] {
    let s = 1.0 - t;
    [
        (f64::from(a[0]) * s + f64::from(b[0]) * t) as f32,
        (f64::from(a[1]) * s + f64::from(b[1]) * t) as f32,
        (f64::from(a[2]) * s + f64::from(b[2]) * t) as f32,
    ]
}

fn smootherstep(t: f64) -> f64 {
    let x = t.clamp(0.0, 1.0);
    x * x * x * (x * (x * 6.0 - 15.0) + 10.0)
}

impl State {
    pub fn new() -> Self {
        let mut s = Self {
            regions: Vec::new(),
            active_region: 0,
            pressure: WORLD_PRESSURE_NONE,
            pos: [0.0, 0.0, 10.0],
            target: [0.0, 0.0, 0.0],
            right: [1.0, 0.0, 0.0],
            up: [0.0, 1.0, 0.0],
            forward: [0.0, 0.0, -1.0],
            fov_rad: 1.0471976,
            aspect: 16.0 / 9.0,
            near: 0.1,
            far: 4000.0,
            focus_dist: 10.0,
            aperture: 0.35,
            flight: Flight::default(),
            transitions: Vec::new(),
            head: 0,
            last_transition: Transition::default(),
            camera_buf: [0.0; 16],
        };
        s.rebuild_basis();
        s
    }

    fn rebuild_basis(&mut self) {
        let fwd = normalize3_f64(sub3_f64(self.target, self.pos), [0.0, 0.0, -1.0]);
        let world_up = if fwd[1].abs() > 0.995 { [0.0, 0.0, 1.0] } else { [0.0, 1.0, 0.0] };
        let right = normalize3_f64(cross3_f64(to_f64(fwd), world_up), [1.0, 0.0, 0.0]);
        let up = normalize3_f64(cross3_f64(to_f64(right), to_f64(fwd)), [0.0, 1.0, 0.0]);
        self.forward = fwd;
        self.right = right;
        self.up = up;
        self.camera_buf = [
            self.pos[0], self.pos[1], self.pos[2],
            self.target[0], self.target[1], self.target[2],
            self.right[0], self.right[1], self.right[2],
            self.forward[0], self.forward[1], self.forward[2],
            self.fov_rad, self.aspect, self.focus_dist, self.aperture,
        ];
    }

    pub fn register_region(
        &mut self,
        id: u32,
        center: [f32; 3],
        radius: f32,
        lod0: f32,
        lod1: f32,
        lod2: f32,
        priority: u32,
    ) -> bool {
        if id == 0
            || !finite3(center)
            || !radius.is_finite() || radius < 0.0
            || !lod0.is_finite() || !lod1.is_finite() || !lod2.is_finite()
            || lod0 <= 0.0 || lod1 < lod0 || lod2 < lod1
        {
            return false;
        }

        if let Some(existing) = self.regions.iter_mut().find(|r| r.id == id) {
            existing.center = center;
            existing.radius = radius;
            existing.lod0_dist = lod0;
            existing.lod1_dist = lod1;
            existing.lod2_dist = lod2;
            existing.priority = priority;
            return true;
        }

        if self.regions.len() >= MAX_REGIONS {
            return false;
        }

        self.regions.push(Region {
            id,
            center,
            radius,
            lod0_dist: lod0,
            lod1_dist: lod1,
            lod2_dist: lod2,
            priority,
            lod: WORLD_LOD_CULLED,
            distance: f32::INFINITY,
            in_frustum: false,
        });
        true
    }

    pub fn remove_region(&mut self, id: u32) -> bool {
        let Some(idx) = self.regions.iter().position(|r| r.id == id) else { return false };
        self.regions.swap_remove(idx);
        if self.active_region == id { self.active_region = 0; }
        true
    }

    pub fn set_active_region(&mut self, id: u32) -> bool {
        if id != 0 && !self.regions.iter().any(|r| r.id == id) {
            return false;
        }
        self.active_region = id;
        true
    }

    pub fn set_camera(
        &mut self,
        pos: [f32; 3],
        target: [f32; 3],
        fov_rad: f32,
        aspect: f32,
        near: f32,
        far: f32,
    ) -> bool {
        if !finite3(pos) || !finite3(target)
            || !fov_rad.is_finite() || fov_rad <= 0.05 || fov_rad >= 3.05
            || !aspect.is_finite() || aspect <= 0.05 || aspect > 32.0
            || !near.is_finite() || !far.is_finite() || near <= 0.0 || far <= near
        {
            return false;
        }
        self.flight.active = false;
        self.pos = pos;
        self.target = target;
        self.fov_rad = fov_rad;
        self.aspect = aspect;
        self.near = near;
        self.far = far;
        self.rebuild_basis();
        true
    }

    pub fn set_optics(&mut self, focus_dist: f32, aperture: f32) -> bool {
        if !focus_dist.is_finite() || focus_dist <= 0.0 || !aperture.is_finite() || aperture < 0.0 {
            return false;
        }
        self.focus_dist = focus_dist;
        self.aperture = aperture.min(2.0);
        self.camera_buf[14] = self.focus_dist;
        self.camera_buf[15] = self.aperture;
        true
    }

    pub fn fly_to(
        &mut self,
        to_pos: [f32; 3],
        to_target: [f32; 3],
        duration_ms: f64,
        kind: u32,
        now_ms: f64,
        reduced_motion: bool,
    ) -> bool {
        if !finite3(to_pos)
            || !finite3(to_target)
            || !valid_clock(now_ms)
            || !duration_ms.is_finite()
            || duration_ms < 0.0
        {
            return false;
        }
        let travel_kind = if kind <= WORLD_TRAVEL_BOUNDED { kind } else { WORLD_TRAVEL_FLIGHT };
        if reduced_motion || duration_ms == 0.0 || travel_kind == WORLD_TRAVEL_PORTAL {
            self.pos = to_pos;
            self.target = to_target;
            self.flight = Flight {
                from_pos: to_pos,
                to_pos,
                from_target: to_target,
                to_target,
                duration_ms: 0.0,
                elapsed_ms: 0.0,
                last_ms: Some(now_ms),
                kind: travel_kind,
                active: false,
            };
            self.rebuild_basis();
            return true;
        }

        self.flight = Flight {
            from_pos: self.pos,
            to_pos,
            from_target: self.target,
            to_target,
            duration_ms,
            elapsed_ms: 0.0,
            last_ms: Some(now_ms),
            kind: travel_kind,
            active: true,
        };
        true
    }

    pub fn set_pressure(&mut self, level: u32) {
        self.pressure = level.min(WORLD_PRESSURE_CRITICAL);
    }

    pub fn travel_progress(&self) -> f32 {
        if !self.flight.active || self.flight.duration_ms <= 0.0 {
            return 1.0;
        }
        smootherstep(self.flight.elapsed_ms / self.flight.duration_ms) as f32
    }

    pub fn travel_kind(&self) -> u32 {
        self.flight.kind
    }

    fn sphere_in_frustum(&self, center: [f32; 3], radius: f32) -> bool {
        let rel = sub3_f64(center, self.pos);
        let r = f64::from(radius);
        let z = dot3_f64(rel, to_f64(self.forward));
        if z + r < f64::from(self.near) || z - r > f64::from(self.far) {
            return false;
        }
        let (s, c) = math::sin_cos(self.fov_rad * 0.5);
        if !s.is_finite() || !c.is_finite() || c <= 1e-4 {
            return true;
        }
        let tan_v = f64::from(s) / f64::from(c);
        let tan_h = tan_v * f64::from(self.aspect);
        let depth = z.max(f64::from(self.near));
        let y = dot3_f64(rel, to_f64(self.up)).abs();
        let x = dot3_f64(rel, to_f64(self.right)).abs();
        let sec_v = math::sqrt(1.0 + tan_v * tan_v);
        let sec_h = math::sqrt(1.0 + tan_h * tan_h);
        y <= depth * tan_v + r * sec_v && x <= depth * tan_h + r * sec_h
    }

    fn classify(&self, region: &Region, dist: f32, in_frustum: bool) -> u32 {
        if region.id == self.active_region {
            return WORLD_LOD_ACTIVE;
        }

        let grow = 1.0 + LOD_HYSTERESIS;
        let shrink = 1.0 - LOD_HYSTERESIS;
        let t0 = if region.lod == WORLD_LOD_ACTIVE { region.lod0_dist * grow } else { region.lod0_dist * shrink };
        let t1 = if region.lod <= WORLD_LOD_ADJACENT { region.lod1_dist * grow } else { region.lod1_dist * shrink };
        let t2 = if region.lod <= WORLD_LOD_LANDMARK { region.lod2_dist * grow } else { region.lod2_dist * shrink };

        let mut lod = if dist <= t0 {
            WORLD_LOD_ACTIVE
        } else if dist <= t1 {
            WORLD_LOD_ADJACENT
        } else if dist <= t2 {
            WORLD_LOD_LANDMARK
        } else {
            WORLD_LOD_CULLED
        };

        if !in_frustum && lod >= WORLD_LOD_LANDMARK {
            lod = WORLD_LOD_CULLED;
        }

        match self.pressure {
            WORLD_PRESSURE_MODERATE if lod == WORLD_LOD_LANDMARK => lod = WORLD_LOD_CULLED,
            WORLD_PRESSURE_CRITICAL if lod >= WORLD_LOD_ADJACENT && !in_frustum => lod = WORLD_LOD_CULLED,
            WORLD_PRESSURE_CRITICAL if lod == WORLD_LOD_LANDMARK => lod = WORLD_LOD_CULLED,
            _ => {}
        }

        lod
    }

    pub fn tick(&mut self, now_ms: f64, reduced_motion: bool) -> u32 {
        self.transitions.clear();
        self.head = 0;
        self.last_transition = Transition::default();

        if !valid_clock(now_ms) {
            return 0;
        }

        if self.flight.active {
            if reduced_motion {
                self.pos = self.flight.to_pos;
                self.target = self.flight.to_target;
                self.flight.active = false;
            } else {
                let dt = self.flight.last_ms.map_or(0.0, |last| {
                    if now_ms > last { (now_ms - last).min(MAX_STEP_MS) } else { 0.0 }
                });
                self.flight.last_ms = Some(now_ms);
                self.flight.elapsed_ms += dt;
                if self.flight.elapsed_ms >= self.flight.duration_ms {
                    self.pos = self.flight.to_pos;
                    self.target = self.flight.to_target;
                    self.flight.active = false;
                } else {
                    let t = smootherstep(self.flight.elapsed_ms / self.flight.duration_ms);
                    self.pos = lerp3(self.flight.from_pos, self.flight.to_pos, t);
                    self.target = lerp3(self.flight.from_target, self.flight.to_target, t);
                }
            }
            self.rebuild_basis();
        }

        let len = self.regions.len();
        for i in 0..len {
            let region = self.regions[i];
            let raw_dist = len3_f64(sub3_f64(region.center, self.pos));
            let surface_dist = if raw_dist.is_finite() {
                (raw_dist - f64::from(region.radius)).max(0.0).min(f64::from(f32::MAX)) as f32
            } else {
                f32::INFINITY
            };
            let in_frustum = self.sphere_in_frustum(region.center, region.radius);
            let next_lod = self.classify(&region, surface_dist, in_frustum);
            let prev_lod = region.lod;

            let r = &mut self.regions[i];
            r.distance = surface_dist;
            r.in_frustum = in_frustum;
            r.lod = next_lod;

            if next_lod != prev_lod {
                self.transitions.push(Transition { id: r.id, prev_lod, next_lod });
            }
        }

        self.transitions.len() as u32
    }

    pub fn next_transition(&mut self) -> u32 {
        if self.head >= self.transitions.len() {
            self.last_transition = Transition::default();
            return 0;
        }
        let item = self.transitions[self.head];
        self.head += 1;
        self.last_transition = item;
        item.id
    }

    pub fn transition_prev(&self) -> u32 { self.last_transition.prev_lod }
    pub fn transition_next(&self) -> u32 { self.last_transition.next_lod }

    pub fn region_lod(&self, id: u32) -> u32 {
        self.regions.iter().find(|r| r.id == id).map_or(WORLD_LOD_CULLED, |r| r.lod)
    }

    pub fn region_distance(&self, id: u32) -> f32 {
        self.regions.iter().find(|r| r.id == id).map_or(f32::INFINITY, |r| r.distance)
    }

    pub fn region_in_frustum(&self, id: u32) -> bool {
        self.regions.iter().find(|r| r.id == id).is_some_and(|r| r.in_frustum)
    }
}
