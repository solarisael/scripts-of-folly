use core::f64::consts::TAU;
use crate::math;

const MAX_CLOCK_MS: f64 = 9_007_199_254_740_991.0;
const MAX_STEP_MS: f64 = 100.0;
const FOG_REVEAL_MS: f64 = 7000.0;
const MAX_LINEAR_TAPS: usize = 9;

fn valid_clock(now: f64) -> bool {
    now.is_finite() && (0.0..=MAX_CLOCK_MS).contains(&now)
}

fn clamp01(v: f32) -> f32 {
    if v.is_nan() { 0.0 } else { v.clamp(0.0, 1.0) }
}

pub struct State {
    fog_last: Option<f64>,
    fog_elapsed_ms: f64,
    pub effects_buf: [f32; 8],
    pub optics_buf: [f32; 24],
}

impl State {
    pub fn new() -> Self {
        Self {
            fog_last: None,
            fog_elapsed_ms: 0.0,
            effects_buf: [0.0; 8],
            optics_buf: [0.0; 24],
        }
    }

    pub fn fog_reset(&mut self) {
        self.fog_last = None;
        self.fog_elapsed_ms = 0.0;
        self.effects_buf = [0.0; 8];
    }

    pub fn fog_step(&mut self, now_ms: f64, paused: bool, reduced_motion: bool) -> f32 {
        if valid_clock(now_ms) {
            if paused {
                self.fog_last = None;
            } else {
                let dt = self.fog_last.map_or(0.0, |last| {
                    if now_ms > last { (now_ms - last).min(MAX_STEP_MS) } else { 0.0 }
                });
                self.fog_last = Some(now_ms);
                self.fog_elapsed_ms += if reduced_motion { dt * 0.15 } else { dt };
            }
        }

        let time_s = (self.fog_elapsed_ms / 1000.0) as f32;
        let reveal = if reduced_motion {
            1.0
        } else {
            let r = (self.fog_elapsed_ms / FOG_REVEAL_MS).clamp(0.0, 1.0);
            (r * r * (3.0 - 2.0 * r)) as f32
        };
        let drift_angle = ((self.fog_elapsed_ms * 0.00018) % TAU) as f32;
        let breath_angle = ((self.fog_elapsed_ms * 0.00045) % TAU) as f32;
        let (s, c) = math::sin_cos(drift_angle);
        let drift_x = if reduced_motion { 0.0 } else { s * 0.08 };
        let drift_y = if reduced_motion { 0.0 } else { c * 0.05 };
        let density = 0.65 + 0.35 * reveal;
        let breath = if reduced_motion { 0.5 } else { 0.5 + 0.5 * math::sin_cos(breath_angle).0 };

        self.effects_buf = [time_s, reveal, drift_x, drift_y, density, breath, 0.0, 0.0];
        time_s
    }

    pub fn mantle_step(
        &mut self,
        now_ms: f64,
        intensity: f32,
        pointer_x: f32,
        pointer_y: f32,
        reduced_motion: bool,
    ) -> f32 {
        let base_i = if intensity.is_finite() { intensity.clamp(0.0, 2.0) } else { 1.0 };
        let px = if pointer_x.is_finite() { pointer_x.clamp(0.0, 1.0) } else { 0.5 };
        let py = if pointer_y.is_finite() { pointer_y.clamp(0.0, 1.0) } else { 0.5 };
        let angle = if valid_clock(now_ms) { ((now_ms * 0.0007) % TAU) as f32 } else { 0.0 };
        let pulse = if reduced_motion { 0.5 } else { 0.5 + 0.5 * math::sin_cos(angle).0 };
        let glow = base_i * (0.82 + 0.18 * pulse);
        let warmth = 0.5 + 0.25 * pulse;
        self.effects_buf = [glow, px, py, pulse, warmth, base_i, 0.0, 0.0];
        glow
    }

    pub fn depth_project(
        &mut self,
        depth: f32,
        padding: f32,
        inner: f32,
        pointer_x: f32,
        pointer_y: f32,
        reduced_motion: bool,
    ) {
        let d = if depth.is_finite() { depth.clamp(0.0, 512.0) } else { 0.0 };
        let pad = if padding.is_finite() { padding.clamp(0.0, 256.0) } else { 0.0 };
        let inn = clamp01(inner);
        let nx = if pointer_x.is_finite() { (pointer_x.clamp(0.0, 1.0) - 0.5) * 2.0 } else { 0.0 };
        let ny = if pointer_y.is_finite() { (pointer_y.clamp(0.0, 1.0) - 0.5) * 2.0 } else { 0.0 };
        let shift = (d * 0.06).min(pad * 0.5);
        let dx = if reduced_motion { 0.0 } else { nx * shift * (1.0 - 0.5 * inn) };
        let dy = if reduced_motion { 0.0 } else { ny * shift * (1.0 - 0.5 * inn) };
        let shadow_x = if reduced_motion { 0.0 } else { -nx * (d * 0.04) };
        let shadow_y = if reduced_motion { d * 0.03 } else { -ny * (d * 0.04) + d * 0.03 };
        let blur = (d * 0.12).min(48.0);
        self.effects_buf = [dx, dy, 1.0, shadow_x, shadow_y, blur, 0.0, 0.0];
    }

    pub fn optics_gaussian_plan(
        &mut self,
        radius_px: f32,
        width: f32,
        height: f32,
        budget_level: u32,
    ) -> u32 {
        self.optics_buf = [0.0; 24];
        if !radius_px.is_finite() || radius_px <= 0.05 || !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
            self.optics_buf[2] = 1.0;
            self.optics_buf[5] = 1.0;
            return 1;
        }

        let budget_scale = match budget_level {
            0 => 1.0_f32,
            1 => 0.9,
            2 => 0.75,
            3 => 0.6,
            _ => 0.5,
        };
        let clamped_r = (radius_px * budget_scale).clamp(0.25, 64.0);

        let mut downsample: u32 = 0;
        let mut local_r = clamped_r;
        while local_r > 8.5 && downsample < 3 {
            local_r *= 0.5;
            downsample += 1;
        }

        let sigma = (local_r * 0.45).max(0.35);
        let half_taps = ((local_r + 0.9999) as usize).clamp(1, (MAX_LINEAR_TAPS - 1) * 2);

        let mut discrete = [0.0_f64; 17];
        let inv_2s2 = -0.5 / (f64::from(sigma) * f64::from(sigma));
        let mut total = 0.0_f64;
        for i in 0..=half_taps {
            let w = f64::from(math::decay(inv_2s2 * (i * i) as f64));
            discrete[i] = w;
            total += if i == 0 { w } else { 2.0 * w };
        }
        if total <= 0.0 { total = 1.0; }
        for i in 0..=half_taps {
            discrete[i] /= total;
        }

        self.optics_buf[0] = downsample as f32;
        self.optics_buf[1] = clamped_r;
        self.optics_buf[3] = sigma;
        self.optics_buf[4] = 0.0;
        self.optics_buf[5] = discrete[0] as f32;

        let mut tap_count: usize = 1;
        let mut idx = 1usize;
        while idx <= half_taps && tap_count < MAX_LINEAR_TAPS {
            let w1 = discrete[idx];
            let w2 = if idx + 1 <= half_taps { discrete[idx + 1] } else { 0.0 };
            let w = w1 + w2;
            let offset = if w > 0.0 {
                (w1 * idx as f64 + w2 * (idx + 1) as f64) / w
            } else {
                idx as f64
            };
            self.optics_buf[4 + tap_count * 2] = offset as f32;
            self.optics_buf[5 + tap_count * 2] = w as f32;
            tap_count += 1;
            idx += 2;
        }

        self.optics_buf[2] = tap_count as f32;
        tap_count as u32
    }

    pub fn optics_bokeh_plan(
        &mut self,
        focus_dist: f32,
        aperture: f32,
        max_blur_px: f32,
        budget_level: u32,
    ) -> u32 {
        self.optics_buf = [0.0; 24];
        let focus = if focus_dist.is_finite() && focus_dist > 0.0 { focus_dist } else { 10.0 };
        let ap = if aperture.is_finite() && aperture >= 0.0 { aperture.min(2.0) } else { 0.0 };
        let max_coc = if max_blur_px.is_finite() && max_blur_px >= 0.0 { max_blur_px.min(40.0) } else { 14.0 };

        let (samples, res_scale) = match budget_level {
            0 => (64u32, 1.0_f32),
            1 => (48u32, 0.85_f32),
            2 => (32u32, 0.7_f32),
            3 => (20u32, 0.5_f32),
            _ => (16u32, 0.5_f32),
        };

        let effective_coc = max_coc * res_scale;
        self.optics_buf[0] = focus;
        self.optics_buf[1] = ap;
        self.optics_buf[2] = effective_coc;
        self.optics_buf[3] = samples as f32;
        self.optics_buf[4] = res_scale;
        self.optics_buf[5] = 1.6_f32;
        self.optics_buf[6] = 1.15_f32;
        self.optics_buf[7] = 1.0_f32;
        samples
    }
}
