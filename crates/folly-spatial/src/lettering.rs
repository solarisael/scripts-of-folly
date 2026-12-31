//! Side-menu lettering & 36-moth / 6-mote GPU buffer generator.
//! Mirrors `struct Moth` (16-float stride) in portal_moths.wgsl.

use crate::math::{ceil_f64, floor_f64, Rng, PI};

pub const SPATIAL_MOTH_COUNT: u32 = 36;
pub const SPATIAL_MOTH_NARROW: u32 = 24;
pub const SPATIAL_MOTH_MOTES: u32 = 6;
pub const SPATIAL_MOTH_STRIDE: u32 = 16;

const TOTAL_ACTORS: usize = (SPATIAL_MOTH_COUNT + SPATIAL_MOTH_MOTES) as usize;
const BUF_LEN: usize = TOTAL_ACTORS * (SPATIAL_MOTH_STRIDE as usize);
const KIND_MOTH: f32 = 0.0;
const KIND_MOTE: f32 = 1.0;

#[inline]
fn is_near(rank: u32) -> bool {
    rank % 3 == 0
}

pub struct LetteringState {
    pub moth_data: [f32; BUF_LEN],
    seeded: bool,
    pub u32_out: [u32; 4],
}

impl LetteringState {
    pub const fn new() -> Self {
        Self {
            moth_data: [0.0; BUF_LEN],
            seeded: false,
            u32_out: [0; 4],
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn seed_moths(
        &mut self,
        seed: u32,
        near_water: f32,
        far_water: f32,
        near_idx: u32,
        near_cnt: u32,
        far_idx: u32,
        far_cnt: u32,
        mote_idx: u32,
        mote_cnt: u32,
    ) -> u32 {
        let nw = if near_water.is_finite() { near_water } else { 0.0 };
        let fw = if far_water.is_finite() { far_water } else { 0.0 };
        let mut rng = Rng::new(seed);
        let mut slot = 0usize;

        for pass in 0..2 {
            for rank in 0..SPATIAL_MOTH_COUNT {
                let near = is_near(rank);
                if (pass == 0 && near) || (pass == 1 && !near) {
                    continue;
                }
                let side: f64 = if rank % 2 == 0 { -1.0 } else { 1.0 };
                let x = (50.0 + side * (24.0 + rng.next_f64() * 21.0)) / 100.0;
                let y = (5.0 + rng.next_f64() * 90.0) / 100.0;
                let glyph_seed = floor_f64(rng.next_f64() * 1_000_000.0);
                let phase = rng.next_f64();
                let duration = 17.0 + rng.next_f64() * 19.0;
                let drift_x = (rng.next_f64() - 0.5) * 3.0;
                let drift_y = (rng.next_f64() - 0.5) * 5.0;
                let tilt = (rng.next_f64() - 0.5) * 22.0 * (PI / 180.0);
                let (water, light, softness, entry_idx, entry_cnt) = if near {
                    (nw, 0.66_f32, 0.15_f32, near_idx, near_cnt)
                } else {
                    (fw, 0.285_f32, 0.65_f32, far_idx, far_cnt)
                };

                let off = slot * (SPATIAL_MOTH_STRIDE as usize);
                self.moth_data[off] = x as f32;
                self.moth_data[off + 1] = y as f32;
                self.moth_data[off + 2] = rank as f32;
                self.moth_data[off + 3] = water;
                self.moth_data[off + 4] = entry_idx as f32;
                self.moth_data[off + 5] = entry_cnt as f32;
                self.moth_data[off + 6] = glyph_seed as f32;
                self.moth_data[off + 7] = phase as f32;
                self.moth_data[off + 8] = duration as f32;
                self.moth_data[off + 9] = drift_x as f32;
                self.moth_data[off + 10] = drift_y as f32;
                self.moth_data[off + 11] = tilt as f32;
                self.moth_data[off + 12] = light;
                self.moth_data[off + 13] = softness;
                self.moth_data[off + 14] = KIND_MOTH;
                self.moth_data[off + 15] = 0.0;
                slot += 1;
            }
        }

        for pair in 0..(SPATIAL_MOTH_MOTES / 2) {
            let duration = 6.2 + rng.next_f64() * 2.8;
            let base_phase = rng.next_f64();
            for half in 0..2 {
                let off = ((SPATIAL_MOTH_COUNT + pair * 2 + half) as usize)
                    * (SPATIAL_MOTH_STRIDE as usize);
                let glyph_seed = floor_f64(rng.next_f64() * 1_000_000.0);
                let phase = if half == 0 { base_phase } else { base_phase + 0.5 };
                self.moth_data[off] = 0.0;
                self.moth_data[off + 1] = 0.0;
                self.moth_data[off + 2] = -1.0;
                self.moth_data[off + 3] = nw;
                self.moth_data[off + 4] = mote_idx as f32;
                self.moth_data[off + 5] = mote_cnt as f32;
                self.moth_data[off + 6] = glyph_seed as f32;
                self.moth_data[off + 7] = phase as f32;
                self.moth_data[off + 8] = duration as f32;
                self.moth_data[off + 9] = 0.0;
                self.moth_data[off + 10] = 0.0;
                self.moth_data[off + 11] = 0.0;
                self.moth_data[off + 12] = 1.0;
                self.moth_data[off + 13] = 0.0;
                self.moth_data[off + 14] = KIND_MOTE;
                self.moth_data[off + 15] = 0.0;
            }
        }

        self.seeded = true;
        TOTAL_ACTORS as u32
    }

    pub fn rebind_moths(
        &mut self,
        near_idx: u32,
        near_cnt: u32,
        far_idx: u32,
        far_cnt: u32,
        mote_idx: u32,
        mote_cnt: u32,
    ) -> u32 {
        if !self.seeded {
            return 0;
        }
        for i in 0..TOTAL_ACTORS {
            let off = i * (SPATIAL_MOTH_STRIDE as usize);
            let kind = self.moth_data[off + 14];
            let rank = self.moth_data[off + 2];
            let (idx, cnt) = if kind == KIND_MOTE {
                (mote_idx, mote_cnt)
            } else if rank >= 0.0 && is_near(rank as u32) {
                (near_idx, near_cnt)
            } else {
                (far_idx, far_cnt)
            };
            self.moth_data[off + 4] = idx as f32;
            self.moth_data[off + 5] = cnt as f32;
        }
        TOTAL_ACTORS as u32
    }

    pub fn visible_moths(viewport_w: f64) -> u32 {
        if viewport_w.is_finite() && viewport_w <= 700.0 {
            SPATIAL_MOTH_NARROW
        } else {
            SPATIAL_MOTH_COUNT
        }
    }

    pub fn assembly_duration(group_index: u32, segment_count: u32) -> f64 {
        0.76 + (group_index as f64) * 0.035 + (segment_count as f64) * 0.009
    }

    pub fn canvas_span(
        &mut self,
        first_top: f64,
        last_bottom: f64,
        reach: f64,
        content_end: f64,
    ) -> u32 {
        let max_u32 = u32::MAX as f64;
        if !(first_top.is_finite()
            && last_bottom.is_finite()
            && reach.is_finite()
            && content_end.is_finite()
            && content_end > 0.0
            && content_end <= max_u32
            && first_top <= last_bottom)
        {
            self.u32_out[0] = 0;
            self.u32_out[1] = 0;
            return 0;
        }
        let margin = reach.max(0.0);
        let limit = ceil_f64(content_end).min(max_u32);
        let top_u = floor_f64(first_top - margin).clamp(0.0, limit) as u32;
        let bot_u = ceil_f64(last_bottom + margin).clamp(top_u as f64, limit) as u32;
        let height = bot_u - top_u;
        self.u32_out[0] = top_u;
        self.u32_out[1] = height;
        if height == 0 { 0 } else { 1 }
    }
}
