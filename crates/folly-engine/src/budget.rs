// Per-item words travel with the host's weak item handles. Times and costs
// cross the ABI as f32 bits, except the wrapping millisecond hold clock.
const GAPS: u32 = 0;
const FENCES: u32 = 1;
const STAMPS: u32 = 2;
const DRAWN: u32 = 8;
const DOWN: u32 = 16;
const UP: u32 = 32;
const HEADROOM: f32 = 0.7;

fn weight(level: u32) -> f32 {
    match level {
        0 => 1.,
        1 => 0.5625,
        2 => 0.25,
        3 => 0.125,
        4 => 0.0625,
        _ => 0.,
    }
}

fn neighbor(level: u32, mask: u32, direction: u32) -> Option<u32> {
    let mask = mask & 63;
    let choices = match direction {
        DOWN => mask & (!1u32 << level),
        UP => mask & ((1 << level) - 1),
        _ => 0,
    };

    if choices == 0 {
        None
    } else if direction == DOWN {
        Some(choices.trailing_zeros())
    } else {
        Some(31 - choices.leading_zeros())
    }
}

pub struct State {
    generation: u32,
    source: u32,
    rejected: bool,
    fences: bool,
    fresh: bool,
    fence: f32,
    drew: bool,
    sum: f64,
    direction: u32,
    largest: f32,
    selected: u32,
    checked: bool,
    page: f32,
    total: f32,
    now: u32,
    since: u32,
    item: u32,
    mask: u32,
    cost: f32,
    share: f32,
}

impl State {
    pub const fn new() -> Self {
        Self {
            generation: 1,
            source: GAPS,
            rejected: false,
            fences: false,
            fresh: false,
            fence: f32::NAN,
            drew: false,
            sum: 0.,
            direction: 0,
            largest: -1.,
            selected: 0,
            checked: false,
            page: 0.,
            total: 0.,
            now: 0,
            since: 0,
            item: 0,
            mask: 0,
            cost: 0.,
            share: 0.,
        }
    }

    fn reset(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.sum = 0.;
        self.fence = f32::NAN;
        self.fresh = false;
        self.drew = false;

        self.source = if self.fences { FENCES } else { GAPS };
    }

    fn adjust(&mut self, id: u32, since: u32) -> u32 {
        let level = self.item & 7;
        let mut demand = if id == self.selected {
            self.direction
        } else {
            0
        };
        if self.checked && self.cost.is_finite() {
            let part = self.page * self.share / self.total;
            if self.cost * weight(level) > part && neighbor(level, self.mask, DOWN).is_some() {
                demand = DOWN;
            } else if let Some(up) = neighbor(level, self.mask, UP) {
                if self.cost * weight(up) < part * HEADROOM {
                    demand = UP;
                }
            }
        }

        self.since = since;
        if self.item & (UP | DOWN) != demand {
            self.since = self.now;
        } else if self.now.wrapping_sub(since) >= if demand == DOWN { 500 } else { 3000 } {
            if let Some(next) = neighbor(level, self.mask, demand) {
                return next;
            }
        }
        (self.item & 15) | demand
    }

    fn due(item: u32, elapsed: f32, frame: f32) -> bool {
        item & DRAWN == 0
            || match item & 7 {
                3 => elapsed >= frame * 1.5,
                4 => elapsed >= frame * 3.5,
                5 => false,
                _ => true,
            }
    }

    fn accept(&mut self, generation: u32, ms: f32) -> u32 {
        if self.source != STAMPS || generation != self.generation || !ms.is_finite() || ms < 0. {
            return 0;
        }

        self.sum += ms as f64;
        1
    }

    fn finish(&mut self, gap: f32) -> u32 {
        self.checked = self.source == STAMPS && gap > 0.;
        if self.checked && self.sum as f32 > gap {
            self.rejected = true;
            self.checked = false;
            self.reset();
            return 2; // Clear pending holds on source change.
        }

        self.sum = 0.;
        self.generation = self.generation.wrapping_add(1);
        self.checked as u32
    }

    fn measurement(&mut self, op: u32, a: u32, b: u32) -> u32 {
        let f = f32::from_bits;

        match op {
            150 => {
                self.fences = b != 0;
                self.reset();
                if a != 0 && !self.rejected {
                    self.source = STAMPS;
                }
            }
            151 => return self.source,
            152 => return self.generation,
            153 => return self.accept(a, f(b)),
            154 => return self.finish(f(a)),

            155 if self.source == FENCES => {
                self.fresh = true;
                self.fence = f(a);
            }
            156 if self.source == a.max(FENCES) && self.source <= STAMPS => {
                if self.source == FENCES {
                    self.fences = false;
                }
                self.reset();
                return 1;
            }
            157 => return self.fence.to_bits(),
            _ => {}
        }
        0
    }

    // Normalize to a full-resolution draw, then smooth checked samples.
    fn smooth(ms: f32, scale: f32, prior: f32) -> f32 {
        if scale <= 0. || !scale.is_finite() {
            return prior;
        }

        let sample = ms / (scale * scale);
        let estimate = if prior.is_finite() {
            prior + (sample - prior) * 0.2
        } else {
            sample
        };

        if estimate.is_finite() {
            estimate
        } else {
            prior
        }
    }

    fn begin(&mut self, gap: f32, frame: f32, page: f32, now: u32) -> u32 {
        self.now = now;
        self.page = page;
        self.total = 0.;
        self.largest = -1.;
        self.selected = 0;

        // A pending fence must not interrupt an existing hold.
        let waiting = self.source == FENCES && self.drew && !self.fresh && gap > 0.;
        self.drew = false;
        self.direction = match self.source {
            GAPS if gap > 0. => {
                if gap > frame * 1.25 {
                    DOWN
                } else {
                    UP
                }
            }
            FENCES if gap > 0. && self.fresh && self.fence > page => DOWN,
            FENCES if gap > 0. && self.fresh && self.fence < page * HEADROOM => UP,
            _ => 0,
        };
        self.fresh = false;
        (!waiting) as u32
    }

    pub fn step(&mut self, op: u32, a: u32, b: u32, c: u32, d: u32) -> u32 {
        let f = f32::from_bits;

        match op {
            150..=157 => return self.measurement(op, a, b),
            158 => return Self::smooth(f(a), f(b), f(c)).to_bits(),
            159 => return self.begin(f(a), f(b), f(c), d),
            // Load one weakly held item for ranking or adjustment.
            160 => {
                self.item = a;
                self.mask = b;
                self.share = f(c);
                self.cost = f(d);
            }
            161 => {
                self.total += self.share;
                let level = self.item & 7;
                if let Some(next) = neighbor(level, self.mask, self.direction) {
                    let score = self.share * f(b) * weight(level.min(next));
                    if score > self.largest {
                        self.largest = score;
                        self.selected = a;
                    }
                }
            }
            162 => return self.adjust(a, b),
            163 => return self.since,
            164 => {
                return (if self.source == STAMPS {
                    f(b) * weight(a & 7)
                } else {
                    f32::NAN
                })
                .to_bits();
            }
            168 => {
                let next = self.generation.wrapping_add(1);
                *self = Self::new();
                self.generation = next;
            }
            165 => return Self::due(a, f(b), f(c)) as u32,
            166 => {
                self.drew = true;
                return a | DRAWN;
            }
            167 => return (f(a) * f(b) / f(c)).to_bits(),
            _ => {}
        }
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_reset_forgets_rejection_but_not_readback_identity() {
        let mut s = State::new();
        s.step(150, 1, 0, 0, 0);
        let old = s.generation;
        s.step(153, old, 20f32.to_bits(), 0, 0);
        assert_eq!(s.step(154, 10f32.to_bits(), 0, 0, 0), 2);
        s.step(168, 0, 0, 0, 0);
        s.step(150, 1, 0, 0, 0);
        assert_eq!(s.source, STAMPS);
        assert_eq!(s.step(153, old, 20f32.to_bits(), 0, 0), 0);
    }

    #[test]
    fn stale_batches_cannot_poison_a_later_gap() {
        let mut s = State::new();
        s.step(150, 1, 1, 0, 0);
        let old = s.generation;
        s.step(154, 0, 0, 0, 0);
        assert_eq!(s.step(153, old, 50f32.to_bits(), 0, 0), 0);
        assert_eq!(s.step(154, 1f32.to_bits(), 0, 0, 0), 1);
        for _ in 0..2 {
            s.step(153, s.generation, 9f32.to_bits(), 0, 0);
        }
        assert_eq!(s.step(154, 16f32.to_bits(), 0, 0, 0), 2);
        assert_eq!(s.source, FENCES);
        s.step(150, 1, 0, 0, 0);
        assert_eq!(s.source, GAPS);
    }

    #[test]
    fn checked_cost_survives_bad_scale_and_smooths() {
        let mut s = State::new();
        let cost = s.step(158, 3f32.to_bits(), 0.5f32.to_bits(), f32::NAN.to_bits(), 0);
        assert_eq!(s.step(158, 0, f32::NAN.to_bits(), cost, 0), cost);
        assert_eq!(
            s.step(158, 2f32.to_bits(), 1f32.to_bits(), cost, 0),
            10f32.to_bits()
        );
    }

    #[test]
    fn custom_ladder_holds_across_clock_wrap() {
        let mut s = State::new();
        s.mask = 33;
        s.direction = DOWN;
        s.selected = 1;
        s.now = u32::MAX - 99;
        s.item = s.adjust(1, 0);
        s.now = 399;
        assert_eq!(s.adjust(1, s.since), DOWN);
        s.now = 400;
        assert_eq!(s.adjust(1, s.since), 5);
        assert_eq!(neighbor(5, 33, UP), Some(0));
    }
}
