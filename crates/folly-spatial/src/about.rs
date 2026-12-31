//! About page portrait hull, irregular engraving breath clock, and rift-crumbs physics.

use alloc::vec::Vec;
use crate::math::{abs_f64, ceil_f64, floor_f64, round_f64, sin_f64, Rng};

pub const SPATIAL_CRUMB_MAX: u32 = 32_768;
pub const SPATIAL_CRUMB_SIZE: u32 = 2;
pub const SPATIAL_CRUMB_MAX_RGBA: u32 = 16_777_216;

const BREATH_SECONDS: f64 = 20.0;
const BURST_SHARE: f64 = 0.6;
const BURST_WIDTH: f64 = 0.15;

const LEAST_INK: f32 = 0.1;
const LOOSEN_MS: f32 = 90.0;
const FLIGHT_BASE_MS: f32 = 360.0;
const FLIGHT_PER_PX_MS: f32 = 0.75;
const FLIGHT_SPREAD_MS: f32 = 140.0;

#[derive(Clone, Copy)]
struct Crumb {
    rgb: u32,
    alpha: f32,
    x: f32,
    y: f32,
    break_at: f32,
    flight: f32,
    end_x: f32,
    end_y: f32,
    strand: f32,
    lane: f32,
}

pub struct AboutState {
    pub rgba_buf: Vec<u8>,
    hull_w: u32,
    hull_h: u32,
    hull_rows: Vec<(i32, i32)>,
    pub f64_out: [f64; 4],
    crumbs: Vec<Crumb>,
    pub crumbs_pos: Vec<f32>,
    pub crumbs_col: Vec<u32>,
}

impl AboutState {
    pub fn new() -> Self {
        Self {
            rgba_buf: Vec::new(),
            hull_w: 0,
            hull_h: 0,
            hull_rows: Vec::new(),
            f64_out: [0.0; 4],
            crumbs: Vec::new(),
            crumbs_pos: Vec::new(),
            crumbs_col: Vec::new(),
        }
    }

    pub fn alloc_rgba(&mut self, byte_len: u32) -> u32 {
        self.rgba_buf.clear();
        if byte_len == 0 || byte_len > SPATIAL_CRUMB_MAX_RGBA {
            self.rgba_buf.shrink_to_fit();
            return 0;
        }
        let target = byte_len as usize;
        if self.rgba_buf.try_reserve_exact(target).is_err() {
            self.rgba_buf.shrink_to_fit();
            return 0;
        }
        self.rgba_buf.resize(target, 0);
        self.rgba_buf.as_mut_ptr() as usize as u32
    }

    pub fn hull_build(&mut self, width: u32, height: u32, alpha_threshold: u32) -> u32 {
        self.hull_rows.clear();
        self.hull_w = 0;
        self.hull_h = 0;
        let pixels = (width as u64).saturating_mul(height as u64);
        let needed = pixels.saturating_mul(4);
        if width == 0 || height == 0 || needed != self.rgba_buf.len() as u64 {
            return 0;
        }
        if self.hull_rows.try_reserve(height as usize).is_err() {
            return 0;
        }
        self.hull_w = width;
        self.hull_h = height;
        let mut non_empty = 0u32;
        for row in 0..height {
            let mut min_x = width as i32;
            let mut max_x = -1_i32;
            let row_base = (row as usize) * (width as usize) * 4;
            for col in 0..width {
                let a = self.rgba_buf[row_base + (col as usize) * 4 + 3] as u32;
                if a >= alpha_threshold {
                    let c = col as i32;
                    if c < min_x {
                        min_x = c;
                    }
                    if c > max_x {
                        max_x = c;
                    }
                }
            }
            if max_x >= min_x {
                non_empty += 1;
            }
            self.hull_rows.push((min_x, max_x));
        }
        non_empty
    }

    #[allow(clippy::too_many_arguments)]
    pub fn hull_slot(
        &mut self,
        side: u32,
        root_w: f64,
        img_left: f64,
        img_top: f64,
        img_w: f64,
        img_h: f64,
        y: f64,
        line_h: f64,
        pad_px: f64,
        center_gap: f64,
    ) -> u32 {
        if !(side <= 1
            && root_w.is_finite()
            && root_w > 0.0
            && img_left.is_finite()
            && img_top.is_finite()
            && img_w.is_finite()
            && img_h.is_finite()
            && y.is_finite()
            && line_h.is_finite()
            && pad_px.is_finite()
            && center_gap.is_finite())
        {
            self.f64_out[0] = 0.0;
            self.f64_out[1] = 0.0;
            return 0;
        }
        let gap = center_gap.max(0.0);
        let fallback = |s: u32| -> (f64, f64) {
            let center = root_w * 0.5;
            if s == 0 {
                (0.0, (center - gap * 0.5).max(0.0))
            } else {
                ((center + gap * 0.5).min(root_w), root_w)
            }
        };

        if self.hull_w == 0 || self.hull_h == 0 || img_w <= 0.0 || img_h <= 0.0 || line_h <= 0.0 {
            let (l, r) = fallback(side);
            self.f64_out[0] = l;
            self.f64_out[1] = r;
            return 0;
        }

        let top_rel = (y - img_top) / img_h;
        let bot_rel = (y + line_h - img_top) / img_h;
        if bot_rel <= 0.0 || top_rel >= 1.0 {
            let (l, r) = fallback(side);
            self.f64_out[0] = l;
            self.f64_out[1] = r;
            return 0;
        }

        let r0 = floor_f64(top_rel.clamp(0.0, 1.0) * (self.hull_h as f64)) as i32;
        let r1 = (ceil_f64(bot_rel.clamp(0.0, 1.0) * (self.hull_h as f64)) as i32) - 1;
        let max_row = (self.hull_h as i32) - 1;
        let start = r0.clamp(0, max_row) as usize;
        let end = r1.clamp(start as i32, max_row) as usize;

        let mut min_x = self.hull_w as i32;
        let mut max_x = -1_i32;
        for row in start..=end {
            let (lo, hi) = self.hull_rows[row];
            if hi >= lo {
                if lo < min_x {
                    min_x = lo;
                }
                if hi > max_x {
                    max_x = hi;
                }
            }
        }
        if max_x < min_x {
            let (l, r) = fallback(side);
            self.f64_out[0] = l;
            self.f64_out[1] = r;
            return 0;
        }

        let pad = pad_px.max(0.0);
        let blk_left = img_left + ((min_x as f64) / (self.hull_w as f64)) * img_w - pad;
        let blk_right = img_left + (((max_x + 1) as f64) / (self.hull_w as f64)) * img_w + pad;
        if side == 0 {
            self.f64_out[0] = 0.0;
            self.f64_out[1] = blk_left.clamp(0.0, root_w);
        } else {
            self.f64_out[0] = blk_right.clamp(0.0, root_w);
            self.f64_out[1] = root_w;
        }
        1
    }

    pub fn breath_at(now_ms: f64, poke_offset_sec: f64) -> f64 {
        if !now_ms.is_finite() {
            return 0.0;
        }
        let extra = if poke_offset_sec.is_finite() && poke_offset_sec > 0.0 {
            poke_offset_sec
        } else {
            0.0
        };
        let real = (now_ms.max(0.0) / 1000.0 + extra) / BREATH_SECONDS;
        if !real.is_finite() {
            return 0.0;
        }
        let cycle = floor_f64(real);
        let progress = (real - cycle).clamp(0.0, 1.0);
        let mut h = cycle.to_bits().wrapping_mul(0x9e37_79b9_7f4a_7c15);
        h ^= h >> 30;
        h = h.wrapping_mul(0xbf58_476d_1ce4_e5b9);
        h ^= h >> 27;
        let noise = ((h >> 11) as f64) * (1.0 / 9_007_199_254_740_992.0);
        let burst_start = noise * (1.0 - BURST_WIDTH);

        let calm = (1.0 - BURST_SHARE) / (1.0 - BURST_WIDTH);
        let rush = BURST_SHARE / BURST_WIDTH;
        let before = progress.min(burst_start);
        let during = (progress - burst_start).max(0.0).min(BURST_WIDTH);
        let after = (progress - burst_start - BURST_WIDTH).max(0.0);

        let warped = ((before + after) * calm + during * rush).clamp(0.0, 1.0);
        let phase = if warped >= 1.0 { 0.0 } else { warped * BREATH_SECONDS };
        let inhale = phase < 8.0;
        let p = if inhale { phase / 8.0 } else { (phase - 8.0) / 12.0 };
        let eased = p * p * (3.0 - 2.0 * p);
        let val = if inhale { eased } else { 1.0 - eased };
        round_f64(val * 3.0) / 3.0
    }

    pub fn gather_at(from: f64, to: f64, start_ms: f64, duration_ms: f64, now_ms: f64) -> f64 {
        if !(from.is_finite()
            && to.is_finite()
            && start_ms.is_finite()
            && duration_ms.is_finite()
            && now_ms.is_finite())
        {
            return -1.0;
        }
        let progress = if duration_ms > 0.0 {
            ((now_ms - start_ms) / duration_ms).clamp(0.0, 1.0)
        } else {
            1.0
        };
        if progress >= 1.0 && to >= 1.0 {
            return -1.0;
        }
        from * (1.0 - progress) + to * progress
    }

    #[allow(clippy::too_many_arguments)]
    pub fn crumbs_cut(
        &mut self,
        width: u32,
        height: u32,
        ink_detail: u32,
        seam_x: f32,
        seam_half: f32,
        sheet_h: f32,
        speed: f32,
        seed: u32,
    ) -> u32 {
        self.crumbs.clear();
        self.crumbs_pos.clear();
        self.crumbs_col.clear();

        let pixels = (width as u64).saturating_mul(height as u64);
        let needed = pixels.saturating_mul(4);
        if width == 0
            || height == 0
            || ink_detail == 0
            || needed != self.rgba_buf.len() as u64
            || !(seam_x.is_finite()
                && seam_half.is_finite()
                && sheet_h.is_finite()
                && sheet_h > 0.0
                && speed.is_finite()
                && speed > 1e-4)
        {
            return 0;
        }

        let samples = match SPATIAL_CRUMB_SIZE.checked_mul(ink_detail) {
            Some(s) if s > 0 => s,
            _ => return 0,
        };
        let cols = width / samples;
        let rows = height / samples;
        let denom = (samples as f32) * (samples as f32) * 255.0;
        let mut rng = Rng::new(seed);
        let half_w = seam_half.max(0.0);
        let min_y = sheet_h * 0.12;
        let max_y = sheet_h * 0.88;

        'rows: for row in 0..rows {
            for col in 0..cols {
                if self.crumbs.len() >= SPATIAL_CRUMB_MAX as usize {
                    break 'rows;
                }
                let mut r_sum: u64 = 0;
                let mut g_sum: u64 = 0;
                let mut b_sum: u64 = 0;
                let mut a_sum: u64 = 0;

                let y0 = (row * samples) as usize;
                let x0 = (col * samples) as usize;
                for sy in 0..(samples as usize) {
                    let row_off = (y0 + sy) * (width as usize) * 4;
                    for sx in 0..(samples as usize) {
                        let at = row_off + (x0 + sx) * 4;
                        let a = self.rgba_buf[at + 3] as u64;
                        if a == 0 {
                            continue;
                        }
                        r_sum += (self.rgba_buf[at] as u64) * a;
                        g_sum += (self.rgba_buf[at + 1] as u64) * a;
                        b_sum += (self.rgba_buf[at + 2] as u64) * a;
                        a_sum += a;
                    }
                }
                if a_sum == 0 {
                    continue;
                }
                let alpha = (a_sum as f32) / denom;
                if alpha < LEAST_INK {
                    continue;
                }
                let r = ((r_sum + a_sum / 2) / a_sum).min(255) as u32;
                let g = ((g_sum + a_sum / 2) / a_sum).min(255) as u32;
                let b = ((b_sum + a_sum / 2) / a_sum).min(255) as u32;
                let rgb = (r << 16) | (g << 8) | b;

                let x = (col * SPATIAL_CRUMB_SIZE) as f32;
                let y = (row * SPATIAL_CRUMB_SIZE) as f32;
                let across = x + (SPATIAL_CRUMB_SIZE as f32) * 0.5 - seam_x;
                let side: f32 = if across < 0.0 { -1.0 } else { 1.0 };
                let dist = abs_f64(across as f64) as f32;

                let break_at = dist / speed + (rng.next_f64() as f32) * LOOSEN_MS;
                let flight = FLIGHT_BASE_MS
                    + dist * FLIGHT_PER_PX_MS
                    + (rng.next_f64() as f32) * FLIGHT_SPREAD_MS;
                let end_x = seam_x + side * half_w * 0.2;
                let raw_end_y =
                    y + (sheet_h * 0.5 - y) * 0.25 + ((rng.next_f64() as f32) - 0.5) * 16.0;
                let end_y = raw_end_y.clamp(min_y, max_y);
                let strand = ((rng.next_f64() as f32) - 0.5) * 22.0;
                let lane = y / 45.0 + side * 2.0;

                if !(break_at.is_finite()
                    && flight.is_finite()
                    && flight > 0.0
                    && end_x.is_finite()
                    && end_y.is_finite())
                {
                    continue;
                }

                self.crumbs.push(Crumb {
                    rgb,
                    alpha,
                    x,
                    y,
                    break_at,
                    flight,
                    end_x,
                    end_y,
                    strand,
                    lane,
                });
            }
        }

        self.crumbs.sort_unstable_by_key(|c| c.rgb);
        self.crumbs.len() as u32
    }

    pub fn crumbs_step(&mut self, elapsed_ms: f32) -> u32 {
        self.crumbs_pos.clear();
        self.crumbs_col.clear();
        if !elapsed_ms.is_finite() || elapsed_ms < 0.0 || self.crumbs.is_empty() {
            return 0;
        }
        let mut active = 0u32;
        for c in &self.crumbs {
            if elapsed_ms < c.break_at {
                continue;
            }
            let raw_t = (elapsed_ms - c.break_at) / c.flight;
            if raw_t >= 1.0 {
                continue;
            }
            let t = raw_t.clamp(0.0, 1.0);
            let ease = t * t * (3.0 - 2.0 * t);
            let cx = c.x * (1.0 - ease) + c.end_x * ease;
            let wave_env = 4.0 * t * (1.0 - t);
            let bend = (9.0 * sin_f64((cx as f64) / 70.0 + (elapsed_ms as f64) / 210.0 + (c.lane as f64))) as f32;
            let cy = c.y * (1.0 - ease) + c.end_y * ease + (bend + c.strand) * wave_env;
            if !(cx.is_finite() && cy.is_finite()) {
                continue;
            }
            let fade = if t > 0.72 {
                (1.0 - (t - 0.72) / 0.28).max(0.0)
            } else {
                1.0
            };
            let a = c.alpha * fade;
            if a <= 0.005 {
                continue;
            }
            self.crumbs_pos.push(cx);
            self.crumbs_pos.push(cy);
            self.crumbs_pos.push(a);
            self.crumbs_col.push(c.rgb);
            active += 1;
        }
        active
    }

    pub fn crumbs_total(&self) -> u32 {
        self.crumbs.len() as u32
    }
}
