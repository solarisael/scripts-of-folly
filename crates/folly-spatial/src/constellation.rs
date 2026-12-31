//! Writing Constellation & Rubedo Astral Map core engine:
//! - Van Wijk & Nuij (2003) smooth zoom+pan camera flight solver (cancellation- & overflow-free)
//! - Depth-share & fade visibility math
//! - Bounded camera coordinate-region clamping (supports partial / +/-inf bounds)
//! - 28-slot mirrored diagonal label placement with obstacle avoidance, BTreeSet dedup & hysteresis

use alloc::collections::BTreeSet;
use alloc::vec::Vec;
use crate::math::{abs_f64, exp_f64, ln_abs_sinh_f64, ln_cosh_f64, ln_f64, sqrt_f64, SQRT_2};

pub const SPATIAL_CONSTELLATION_SLOTS: u32 = 28;
pub const SPATIAL_CONSTELLATION_MAX_LABELS: u32 = 2_048;
pub const SPATIAL_CONSTELLATION_MAX_OBSTACLES: u32 = 4_096;

const EPSILON2: f64 = 1e-12;
const RHO: f64 = SQRT_2;
const RHO2: f64 = 2.0;
const RHO4: f64 = 4.0;

const RISES: [f32; 7] = [11.0, 24.0, 39.0, 60.0, 90.0, 125.0, 165.0];

#[inline]
fn slot_offset(slot: usize) -> (f32, f32) {
    let rise = RISES[slot / 4];
    let up = if (slot / 2) % 2 == 0 { 1.0 } else { -1.0 };
    let side = if slot % 2 == 0 { 1.0 } else { -1.0 };
    (side * (2.0 * rise + 1.0), -up * rise)
}

#[derive(Clone, Copy)]
struct ZoomPlan {
    valid: bool,
    pure_zoom: bool,
    ux0: f64,
    uy0: f64,
    dx: f64,
    dy: f64,
    w0: f64,
    w1: f64,
    span: f64,
    depth: f64,
    d1: f64,
    r0: f64,
    s_total: f64,
}

impl ZoomPlan {
    const fn empty() -> Self {
        Self {
            valid: false,
            pure_zoom: true,
            ux0: 0.0,
            uy0: 0.0,
            dx: 0.0,
            dy: 0.0,
            w0: 1.0,
            w1: 1.0,
            span: 1.0,
            depth: 0.0,
            d1: 0.0,
            r0: 0.0,
            s_total: 0.0,
        }
    }
}

#[derive(Clone, Copy)]
struct Box2 {
    x0: f32,
    y0: f32,
    x1: f32,
    y1: f32,
}

impl Box2 {
    #[inline]
    fn is_finite(&self) -> bool {
        self.x0.is_finite() && self.y0.is_finite() && self.x1.is_finite() && self.y1.is_finite()
    }

    #[inline]
    fn overlaps(&self, other: &Box2, gap: f32) -> bool {
        self.x0 < other.x1 + gap
            && self.x1 + gap > other.x0
            && self.y0 < other.y1 + gap
            && self.y1 + gap > other.y0
    }
}

#[derive(Clone, Copy)]
struct Candidate {
    id: u32,
    anchor_x: f32,
    anchor_y: f32,
    width: f32,
    height: f32,
    priority: f32,
    prev_slot: i32,
    group_id: i32,
}

pub struct ConstellationState {
    plan: ZoomPlan,
    pub zoom_out: [f64; 3],
    stage_w: f32,
    stage_h: f32,
    gap: f32,
    pad: f32,
    obstacles: Vec<Box2>,
    candidates: Vec<Candidate>,
    used_groups: BTreeSet<i32>,
    /// Packed output: 6 words per placed label [f32::from_bits(id), x0, y0, x1, y1, slot]
    pub labels_out: Vec<f32>,
}

impl ConstellationState {
    pub fn new() -> Self {
        Self {
            plan: ZoomPlan::empty(),
            zoom_out: [0.0; 3],
            stage_w: 0.0,
            stage_h: 0.0,
            gap: 6.0,
            pad: 8.0,
            obstacles: Vec::new(),
            candidates: Vec::new(),
            used_groups: BTreeSet::new(),
            labels_out: Vec::new(),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn plan_zoom(
        &mut self,
        x0: f64,
        y0: f64,
        z0: f64,
        x1: f64,
        y1: f64,
        z1: f64,
        span: f64,
        depth: f64,
    ) -> f64 {
        self.plan = ZoomPlan::empty();
        if !(x0.is_finite()
            && y0.is_finite()
            && z0.is_finite()
            && x1.is_finite()
            && y1.is_finite()
            && z1.is_finite()
            && span.is_finite()
            && depth.is_finite()
            && span > 0.0)
        {
            return 0.0;
        }
        let w0 = (depth - z0) * span;
        let w1 = (depth - z1) * span;
        if !(w0 > 1e-9 && w1 > 1e-9 && w0.is_finite() && w1.is_finite()) {
            return 0.0;
        }
        let dx = x1 - x0;
        let dy = y1 - y0;
        let d2 = dx * dx + dy * dy;
        if !d2.is_finite() {
            return 0.0;
        }

        if d2 < EPSILON2 {
            let s_total = (ln_f64(w1) - ln_f64(w0)) / RHO;
            self.plan = ZoomPlan {
                valid: true,
                pure_zoom: true,
                ux0: x0,
                uy0: y0,
                dx,
                dy,
                w0,
                w1,
                span,
                depth,
                d1: 0.0,
                r0: 0.0,
                s_total,
            };
            return abs_f64(s_total) * 1000.0;
        }

        let d1 = sqrt_f64(d2);
        let b0 = (w1 * w1 - w0 * w0 + RHO4 * d2) / (2.0 * w0 * RHO2 * d1);
        let b1 = (w1 * w1 - w0 * w0 - RHO4 * d2) / (2.0 * w1 * RHO2 * d1);
        if !(b0.is_finite() && b1.is_finite()) {
            return 0.0;
        }
        let asinh_neg = |b: f64| -> f64 {
            let ab = abs_f64(b);
            let mag = if ab > 1e8 {
                ln_f64(2.0 * ab)
            } else {
                ln_f64(sqrt_f64(ab * ab + 1.0) + ab)
            };
            if b >= 0.0 { -mag } else { mag }
        };
        let r0 = asinh_neg(b0);
        let r1 = asinh_neg(b1);
        let s_total = (r1 - r0) / RHO;
        if !s_total.is_finite() {
            return 0.0;
        }

        self.plan = ZoomPlan {
            valid: true,
            pure_zoom: false,
            ux0: x0,
            uy0: y0,
            dx,
            dy,
            w0,
            w1,
            span,
            depth,
            d1,
            r0,
            s_total,
        };
        abs_f64(s_total) * 1000.0
    }

    pub fn eval_zoom(&mut self, t_raw: f64) -> u32 {
        if !self.plan.valid || !t_raw.is_finite() {
            return 0;
        }
        let t = t_raw.clamp(0.0, 1.0);
        let p = self.plan;
        if p.pure_zoom {
            let x = p.ux0 + t * p.dx;
            let y = p.uy0 + t * p.dy;
            let w = exp_f64(ln_f64(p.w0) + t * (ln_f64(p.w1) - ln_f64(p.w0)));
            let z = p.depth - w / p.span;
            if !(x.is_finite() && y.is_finite() && z.is_finite()) {
                return 0;
            }
            self.zoom_out = [x, y, z];
            return 1;
        }

        let s = t * p.s_total;
        let rho_s = RHO * s;
        let arg = rho_s + p.r0;
        // Exact identity: cosh(r0)*tanh(rho*s + r0) - sinh(r0) == sinh(rho*s) / cosh(rho*s + r0)
        // Evaluated in log-space so large |r0|, |arg|, or w0 never cancel or overflow!
        let ln_cosh_arg = ln_cosh_f64(arg);
        let ln_cosh_r0 = ln_cosh_f64(p.r0);

        let u = if rho_s == 0.0 {
            0.0
        } else if t == 1.0 {
            1.0
        } else {
            let (sgn, ln_sinh) = ln_abs_sinh_f64(rho_s);
            let ln_ratio = ln_f64(p.w0) - ln_f64(RHO2 * p.d1) + ln_sinh - ln_cosh_arg;
            let val = sgn * exp_f64(ln_ratio);
            if val.is_finite() { val } else { t }
        };

        let w = if t == 0.0 {
            p.w0
        } else if t == 1.0 {
            p.w1
        } else {
            let val = exp_f64(ln_f64(p.w0) + ln_cosh_r0 - ln_cosh_arg);
            if val.is_finite() {
                val
            } else {
                exp_f64(ln_f64(p.w0) + t * (ln_f64(p.w1) - ln_f64(p.w0)))
            }
        };

        let x = p.ux0 + u * p.dx;
        let y = p.uy0 + u * p.dy;
        let z = p.depth - w / p.span;
        if !(x.is_finite() && y.is_finite() && z.is_finite()) {
            return 0;
        }
        self.zoom_out = [x, y, z];
        1
    }

    #[allow(clippy::too_many_arguments)]
    pub fn clamp_camera(
        &mut self,
        x: f64,
        y: f64,
        z: f64,
        min_x: f64,
        max_x: f64,
        min_y: f64,
        max_y: f64,
        min_z: f64,
        max_z: f64,
    ) -> u32 {
        if !(x.is_finite()
            && y.is_finite()
            && z.is_finite()
            && !min_x.is_nan()
            && !max_x.is_nan()
            && !min_y.is_nan()
            && !max_y.is_nan()
            && !min_z.is_nan()
            && !max_z.is_nan())
        {
            return 0;
        }
        let (lx, hx) = if min_x <= max_x { (min_x, max_x) } else { (max_x, min_x) };
        let (ly, hy) = if min_y <= max_y { (min_y, max_y) } else { (max_y, min_y) };
        let (lz, hz) = if min_z <= max_z { (min_z, max_z) } else { (max_z, min_z) };
        let cx = x.clamp(lx, hx);
        let cy = y.clamp(ly, hy);
        let cz = z.clamp(lz, hz);
        if !(cx.is_finite() && cy.is_finite() && cz.is_finite()) {
            return 0;
        }
        self.zoom_out = [cx, cy, cz];
        1
    }

    pub fn depth_share(cam_z: f64, home_z: f64, entry_z: f64, near_mult: f64, far_mult: f64) -> f64 {
        if !(cam_z.is_finite()
            && home_z.is_finite()
            && entry_z.is_finite()
            && near_mult.is_finite()
            && far_mult.is_finite()
            && near_mult > 0.0
            && far_mult > near_mult)
        {
            return 1.0;
        }
        let base = (home_z - entry_z) * near_mult;
        let dist = home_z - cam_z;
        if !(base.is_finite() && dist.is_finite() && base > 1e-9 && dist > 1e-9) {
            return 1.0;
        }
        let t = (ln_f64(dist) - ln_f64(base)) / (ln_f64(far_mult) - ln_f64(near_mult));
        if !t.is_finite() {
            return 0.0;
        }
        if t > 0.0 {
            (1.0 - t).max(0.0)
        } else {
            1.0
        }
    }

    pub fn label_share(fade: f64) -> f64 {
        if !fade.is_finite() {
            return 0.0;
        }
        (2.0 * fade - 1.0).clamp(0.0, 1.0)
    }

    pub fn labels_reset(&mut self, stage_w: f32, stage_h: f32, gap: f32, pad: f32) {
        self.stage_w = if stage_w.is_finite() && stage_w > 0.0 { stage_w } else { 0.0 };
        self.stage_h = if stage_h.is_finite() && stage_h > 0.0 { stage_h } else { 0.0 };
        self.gap = if gap.is_finite() && gap >= 0.0 { gap } else { 6.0 };
        self.pad = if pad.is_finite() && pad >= 0.0 { pad } else { 8.0 };
        self.obstacles.clear();
        self.candidates.clear();
        self.used_groups.clear();
        self.labels_out.clear();
    }

    pub fn labels_add_obstacle(&mut self, x0: f32, y0: f32, x1: f32, y1: f32) -> u32 {
        if self.obstacles.len() >= SPATIAL_CONSTELLATION_MAX_OBSTACLES as usize {
            return 0;
        }
        if !(x0.is_finite() && y0.is_finite() && x1.is_finite() && y1.is_finite()) {
            return 0;
        }
        let (lx, hx) = if x0 <= x1 { (x0, x1) } else { (x1, x0) };
        let (ly, hy) = if y0 <= y1 { (y0, y1) } else { (y1, y0) };
        self.obstacles.push(Box2 { x0: lx, y0: ly, x1: hx, y1: hy });
        self.obstacles.len() as u32
    }

    #[allow(clippy::too_many_arguments)]
    pub fn labels_add_candidate(
        &mut self,
        id: u32,
        anchor_x: f32,
        anchor_y: f32,
        width: f32,
        height: f32,
        priority: f32,
        prev_slot: i32,
        group_id: i32,
    ) -> u32 {
        if self.candidates.len() >= SPATIAL_CONSTELLATION_MAX_LABELS as usize {
            return 0;
        }
        if !(anchor_x.is_finite()
            && anchor_y.is_finite()
            && width.is_finite()
            && height.is_finite()
            && priority.is_finite()
            && width > 0.0
            && height > 0.0)
        {
            return 0;
        }
        self.candidates.push(Candidate {
            id,
            anchor_x,
            anchor_y,
            width,
            height,
            priority,
            prev_slot,
            group_id,
        });
        self.candidates.len() as u32
    }

    fn box_for_slot(&self, c: &Candidate, slot: usize) -> Box2 {
        let (dx, dy) = slot_offset(slot);
        let x0 = if dx >= 0.0 {
            c.anchor_x + dx
        } else {
            c.anchor_x + dx - c.width
        };
        let y0 = c.anchor_y + dy - c.height * 0.5;
        Box2 {
            x0,
            y0,
            x1: x0 + c.width,
            y1: y0 + c.height,
        }
    }

    fn fits(&self, b: &Box2) -> bool {
        if !b.is_finite() {
            return false;
        }
        if self.stage_w > 0.0 && (b.x0 < self.pad || b.x1 > self.stage_w - self.pad) {
            return false;
        }
        if self.stage_h > 0.0 && (b.y0 < self.pad || b.y1 > self.stage_h - self.pad) {
            return false;
        }
        for obs in &self.obstacles {
            if b.overlaps(obs, self.gap) {
                return false;
            }
        }
        true
    }

    pub fn labels_solve(&mut self) -> u32 {
        self.labels_out.clear();
        self.used_groups.clear();
        let base_obstacles = self.obstacles.len();
        self.candidates.sort_by(|a, b| {
            b.priority
                .total_cmp(&a.priority)
                .then_with(|| a.id.cmp(&b.id))
        });

        let mut placed: u32 = 0;
        let count = self.candidates.len();
        for idx in 0..count {
            let c = self.candidates[idx];
            if c.group_id >= 0 && self.used_groups.contains(&c.group_id) {
                continue;
            }
            let mut chosen: Option<(usize, Box2)> = None;
            if c.prev_slot >= 0 && (c.prev_slot as usize) < SPATIAL_CONSTELLATION_SLOTS as usize {
                let s = c.prev_slot as usize;
                let b = self.box_for_slot(&c, s);
                if self.fits(&b) {
                    chosen = Some((s, b));
                }
            }
            if chosen.is_none() {
                for s in 0..(SPATIAL_CONSTELLATION_SLOTS as usize) {
                    if c.prev_slot == s as i32 {
                        continue;
                    }
                    let b = self.box_for_slot(&c, s);
                    if self.fits(&b) {
                        chosen = Some((s, b));
                        break;
                    }
                }
            }
            if let Some((slot, b)) = chosen {
                if c.group_id >= 0 {
                    self.used_groups.insert(c.group_id);
                }
                self.obstacles.push(b);
                // Store exact 32-bit unsigned ID bits losslessly in the 4-byte word!
                self.labels_out.push(f32::from_bits(c.id));
                self.labels_out.push(b.x0);
                self.labels_out.push(b.y0);
                self.labels_out.push(b.x1);
                self.labels_out.push(b.y1);
                self.labels_out.push(slot as f32);
                placed += 1;
            }
        }
        // Restore caller obstacles so repeated solve() calls stay idempotent!
        self.obstacles.truncate(base_obstacles);
        placed
    }
}
