use super::MAX_CLOCK_MS;
use crate::math::{sin_cos, sqrt};

// NaN and negative values are 0.
pub(super) fn unit(value: f32) -> f32 {
    if value > 0.0 { value.min(1.0) } else { 0.0 }
}

fn positive(value: f32) -> bool {
    value > 0.0 && value < f32::INFINITY
}

pub(super) fn smoothstep(low: f32, high: f32, value: f32) -> f32 {
    let t = unit((value - low) / (high - low));
    t * t * (3.0 - 2.0 * t)
}

fn threshold(seed: u32, index: u32) -> f32 {
    let state = (seed ^ index.wrapping_mul(0x9e37_79b9))
        .wrapping_mul(747_796_405)
        .wrapping_add(2_891_336_453);

    let word = ((state >> ((state >> 28) + 4)) ^ state).wrapping_mul(277_803_737);
    (((word >> 22) ^ word) >> 8) as f32 / 16_777_216.0
}

// The edge starts outward slowly at first, so the opening is small.
const REVEAL_DELAY: f32 = 0.75;
const REVEAL_BAND: f32 = 1.0 - REVEAL_DELAY;
const REVEAL_MS: f64 = 224.0 / 0.15;
const RAGGED_PX: f32 = 24.0;

fn reveal_reach(progress: f32, reach: f32) -> f32 {
    if !positive(reach) {
        return 0.0;
    }

    let travel = unit(progress / REVEAL_DELAY);
    travel * travel * reach
}

fn retained(front: f32, threshold: f32) -> f32 {
    let edge = unit(threshold) * 0.72;
    1.0 - smoothstep(edge + 0.08, edge + 0.28, smoothstep(0.22, 1.0, unit(front)))
}

// The pen line is 0.65 px wide with a 0.3 px soft edge. Wet ink reaches 3 px
// past it and draws back before the line breaks apart.
const LINE_HALF_PX: f32 = 0.325;
const LINE_SOFT_PX: f32 = 0.3;
const BLEED_PX: f32 = 3.0;
const BLEED_ALPHA: f32 = 0.54;

fn coverage(distance: f32, front: f32, threshold: f32) -> f32 {
    if distance.is_nan() {
        return 0.0;
    }

    let line = 1.0 - smoothstep(LINE_HALF_PX - LINE_SOFT_PX, LINE_HALF_PX + LINE_SOFT_PX, distance);
    let retract = 1.0 - smoothstep(0.0, 0.58, unit(front));

    let reach = 1.0 - smoothstep(0.0, BLEED_PX * retract, distance - LINE_HALF_PX);
    let bleed = reach * BLEED_ALPHA * retract;

    (line + bleed * (1.0 - line)) * retained(front, threshold)
}

const GOLDEN_ANGLE: f64 = 2.399_963_229_73;
const TILE: f32 = 64.0;

// A sigil is born at the center of its block and travels to the edge.
fn sigil_travel(seed: u32, index: u32, clock: f64) -> f32 {
    let clock = if (0.0..=MAX_CLOCK_MS).contains(&clock) { clock } else { 0.0 };
    ((f64::from(threshold(seed, index)) + clock * 0.18) % 1.0) as f32
}

fn sigil_offset(seed: u32, index: u32, clock: f64) -> (f32, f32) {
    let turn = f64::from(threshold(seed, u32::MAX)) * core::f64::consts::TAU;
    let (sin, cos) = sin_cos((turn + f64::from(index) * GOLDEN_ANGLE) as f32);

    let travel = sigil_travel(seed, index, clock) * 0.44;
    (cos * travel, sin * travel)
}

engine_api! {
    // Progress of the ink reveal. Reduced motion skips straight to the page.
    fn loading_reveal_progress(&mut self, elapsed_ms: f64) -> f32 {
        if self.loading.reduced_motion { return 1.0; }
        unit((elapsed_ms / REVEAL_MS) as f32)
    }
    // How far the ink clock moves in one frame. Reduced motion holds it still.
    fn loading_ink_step(&mut self, elapsed_ms: f64) -> f32 {
        if self.loading.reduced_motion || !(elapsed_ms > 0.0) { return 0.0; }
        (elapsed_ms.min(80.0) * 0.000_15) as f32
    }
    fn loading_ghost_time(&mut self, now_ms: f64) -> f32 {
        if self.loading.reduced_motion || !(0.0..=MAX_CLOCK_MS).contains(&now_ms) { return 0.0; }
        (now_ms * 0.000_35) as f32
    }
}

pure_api! {
    // The outer edge of the sweep, in the units of `reach`.
    fn loading_reveal_radius(progress: f32, reach: f32) -> f32 {
        reveal_reach(progress, reach)
    }
    // The width of the band between untouched and cleared ink.
    fn loading_reveal_softness(progress: f32, reach: f32) -> f32 {
        reveal_reach(progress, reach) - reveal_reach(progress - REVEAL_BAND, reach)
    }
    // A fixed stain in [0, 1) for one cell, glyph or sigil.
    fn loading_reveal_threshold(seed: u32, index: u32) -> f32 {
        threshold(seed, index)
    }
    // Local progress at `distance` pixels from the origin of the sweep.
    fn loading_reveal_front(distance: f32, reach: f32, progress: f32, threshold: f32) -> f32 {
        if distance.is_nan() || !positive(reach) { return 0.0; }
        let ragged = distance + (unit(threshold) - 0.5) * RAGGED_PX;
        let delay = sqrt(f64::from(unit(ragged / reach))) as f32 * REVEAL_DELAY;
        unit((unit(progress) - delay) / REVEAL_BAND)
    }
    // The share of the cover that still stands at a front.
    fn loading_reveal_retained(front: f32, threshold: f32) -> f32 {
        retained(front, threshold)
    }
    // The ink alpha at a signed distance, in CSS pixels, from a contour.
    fn loading_ink_coverage(distance: f32, front: f32, threshold: f32) -> f32 {
        coverage(distance, front, threshold)
    }

    // Offsets from the block center, as a share of the block's own size.
    fn loading_sigil_x(seed: u32, index: u32, clock: f64) -> f32 {
        sigil_offset(seed, index, clock).0
    }
    fn loading_sigil_y(seed: u32, index: u32, clock: f64) -> f32 {
        sigil_offset(seed, index, clock).1
    }
    // Zero when the sigil is too small to draw.
    fn loading_sigil_size(seed: u32, index: u32, clock: f64) -> f32 {
        let travel = sigil_travel(seed, index, clock);
        let square = travel * travel;
        let size = (18 + index % 4) as f32 * unit(travel / 0.08) * (1.0 - square * square);
        if size < 1.0 { 0.0 } else { size }
    }

    // One chamfer step. Pass the nearest straight and the nearest diagonal
    // neighbor already swept. Distances stop at the 64 px tile.
    fn loading_distance_relax(current: f32, straight: f32, diagonal: f32) -> f32 {
        let known = |value: f32| if value >= 0.0 { value } else { TILE };
        known(current)
            .min(known(straight) + 1.0)
            .min(known(diagonal) + core::f32::consts::SQRT_2)
            .min(TILE)
    }
    // One Zhang-Suen thinning test. Bits 0 to 7 are the neighbors clockwise
    // from north. Pass 0 peels the south east, pass 1 the north west.
    fn loading_contour_removable(neighbors: u32, pass: u32) -> bool {
        if neighbors > 0xff || pass > 1 { return false; }
        let next = (neighbors >> 1) | ((neighbors & 1) << 7);
        let (first, second) = if pass == 0 { (0x15, 0x54) } else { (0x45, 0x51) };
        (2..=6).contains(&neighbors.count_ones())
            && (!neighbors & next).count_ones() == 1
            && neighbors & first != first
            && neighbors & second != second
    }
}
