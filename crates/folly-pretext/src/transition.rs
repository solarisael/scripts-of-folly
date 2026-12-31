use alloc::vec::Vec;

const MAX_FRAGMENTS: usize = 2048;
const MAX_TIMING_MS: f64 = 1e12;

fn hypot_scaled(dx: f64, dy: f64) -> f64 {
    let ax = dx.abs();
    let ay = dy.abs();
    let m = ax.max(ay);
    if m == 0.0 || !m.is_finite() {
        return m;
    }
    let rx = ax / m;
    let ry = ay / m;
    let s = rx * rx + ry * ry; // in [1.0, 2.0]
    let mut r = 0.5 * (1.0 + s);
    for _ in 0..5 {
        r = 0.5 * (r + s / r);
    }
    (m * 0.5) * r
}

pub struct TransitionState {
    duration_ms: f64,
    stagger_ms: f64,
    phase_out: bool,
    has_well: bool,
    well_x: f64,
    well_y: f64,
    centers: Vec<(f64, f64)>,
    turns: Vec<u32>,
    turns_dirty: bool,
    pub progress_buf: Vec<f32>,
}

impl TransitionState {
    pub fn new() -> Self {
        Self {
            duration_ms: 0.0,
            stagger_ms: 0.0,
            phase_out: true,
            has_well: false,
            well_x: 0.0,
            well_y: 0.0,
            centers: Vec::new(),
            turns: Vec::new(),
            turns_dirty: false,
            progress_buf: Vec::new(),
        }
    }

    pub fn reset(
        &mut self,
        duration_ms: f64,
        stagger_ms: f64,
        phase_out: bool,
        has_well: bool,
        well_x: f64,
        well_y: f64,
    ) {
        self.duration_ms = if duration_ms.is_finite() && duration_ms > 0.0 {
            duration_ms.min(MAX_TIMING_MS)
        } else {
            0.0
        };
        self.stagger_ms = if stagger_ms.is_finite() && stagger_ms > 0.0 {
            stagger_ms.min(MAX_TIMING_MS)
        } else {
            0.0
        };
        self.phase_out = phase_out;
        self.has_well = has_well && well_x.is_finite() && well_y.is_finite();
        self.well_x = if self.has_well { well_x } else { 0.0 };
        self.well_y = if self.has_well { well_y } else { 0.0 };
        self.centers.clear();
        self.turns.clear();
        self.progress_buf.clear();
        self.turns_dirty = false;
    }

    pub fn add_fragment(&mut self, cx: f64, cy: f64) -> u32 {
        if self.centers.len() >= MAX_FRAGMENTS || !cx.is_finite() || !cy.is_finite() {
            return u32::MAX;
        }
        let idx = self.centers.len();
        self.centers.push((cx, cy));
        self.progress_buf.push(if self.phase_out { 0.0 } else { 1.0 });
        self.turns_dirty = true;
        idx as u32
    }

    fn ensure_turns(&mut self) {
        if !self.turns_dirty {
            return;
        }
        let n = self.centers.len();
        self.turns.resize(n, 0);
        if !self.has_well {
            for (i, slot) in self.turns.iter_mut().enumerate() {
                *slot = i as u32;
            }
        } else {
            let mut order: Vec<(usize, f64)> = self
                .centers
                .iter()
                .enumerate()
                .map(|(i, &(cx, cy))| {
                    let dx = cx * 0.5 - self.well_x * 0.5;
                    let dy = cy * 0.5 - self.well_y * 0.5;
                    (i, hypot_scaled(dx, dy))
                })
                .collect();
            order.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
            for (turn, (orig_idx, _)) in order.into_iter().enumerate() {
                self.turns[orig_idx] = turn as u32;
            }
        }
        self.progress_buf.resize(n, if self.phase_out { 0.0 } else { 1.0 });
        self.turns_dirty = false;
    }

    pub fn total_ms(&self) -> f64 {
        let n = self.centers.len();
        if n == 0 {
            return 0.0;
        }
        self.duration_ms + self.stagger_ms * ((n - 1) as f64)
    }

    pub fn step(&mut self, elapsed_ms: f64) -> bool {
        self.ensure_turns();
        let n = self.centers.len();
        if n == 0 {
            return false;
        }
        if elapsed_ms.is_nan() {
            let initial = if self.phase_out { 0.0 } else { 1.0 };
            for slot in &mut self.progress_buf {
                *slot = initial;
            }
            return false;
        }
        if elapsed_ms == f64::INFINITY {
            let final_v = if self.phase_out { 1.0 } else { 0.0 };
            for slot in &mut self.progress_buf {
                *slot = final_v;
            }
            return false;
        }
        for i in 0..n {
            let wait = (self.turns[i] as f64) * self.stagger_ms;
            let local = if self.duration_ms > 0.0 {
                ((elapsed_ms - wait) / self.duration_ms).clamp(0.0, 1.0)
            } else if elapsed_ms >= wait {
                1.0
            } else {
                0.0
            };
            let eased = local * local * (3.0 - 2.0 * local);
            self.progress_buf[i] = (if self.phase_out { eased } else { 1.0 - eased }) as f32;
        }
        elapsed_ms < self.total_ms()
    }
}
