use super::{BUDGET_LEVELS, HEADROOM};

const DOWN_HOLD_MS: f64 = 500.0;
const UP_HOLD_MS: f64 = 3000.0;
const SAMPLE_WEIGHT: f64 = 0.2;

pub(super) fn weight(level: u32) -> f32 {
    BUDGET_LEVELS
        .get(level as usize)
        .map_or(0.0, |&(scale, rate)| scale * scale * rate)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Direction {
    Down,
    Up,
}

struct Hold {
    direction: Direction,
    since: f64,
}

#[derive(Default)]
pub(super) struct Item {
    mask: u32,
    pub(super) level: u32,
    hold: Option<Hold>,
    drawn_at: Option<f64>,
    frame: f64,
    pub(super) pixels: f32,
    scale: f32,
    cost: Option<f32>,
    pub(super) sample: Option<f64>,
    pub(super) measured: Option<u32>,
}

impl Item {
    pub(super) fn new(mask: u32, inherited: u32) -> Self {
        let level = if mask & (1 << inherited) != 0 {
            inherited
        } else {
            0
        };

        Self {
            mask,
            level,
            pixels: 1.0,
            ..Self::default()
        }
    }

    pub(super) fn reset(&mut self) {
        self.hold = None;
        self.sample = None;
        self.measured = None;
    }

    pub(super) fn neighbor(&self, direction: Direction) -> Option<u32> {
        match direction {
            Direction::Down => {
                let choices = self.mask & (!1u32 << self.level);
                (choices != 0).then(|| choices.trailing_zeros())
            }
            Direction::Up => (self.mask & ((1 << self.level) - 1)).checked_ilog2(),
        }
    }

    pub(super) fn due(&self, now: f64) -> bool {
        let Some(time) = self.drawn_at else {
            return true;
        };

        let Some(&(_, rate)) = BUDGET_LEVELS.get(self.level as usize) else {
            return false;
        };
        // Allow half a refresh of jitter at the throttled rates.
        rate == 1.0 || (rate > 0.0 && now - time >= self.frame * (1.0 / rate as f64 - 0.5))
    }

    pub(super) fn drawn(&mut self, now: f64, frame: f64, pixels: f32, scale: f32) {
        self.drawn_at = Some(now);
        self.frame = frame;
        self.scale = scale;

        if !pixels.is_finite() || pixels <= 0.0 || pixels == self.pixels {
            return;
        }

        if let Some(cost) = self.cost.filter(|_| self.pixels > 0.0) {
            let resized = (cost as f64 * pixels as f64 / self.pixels as f64) as f32;
            self.cost = resized.is_finite().then_some(resized);
        }

        self.pixels = pixels;
    }

    pub(super) fn cost(&self) -> Option<f32> {
        self.cost.map(|cost| cost * weight(self.level))
    }

    // Normalize each checked sample to full resolution before smoothing.
    pub(super) fn smooth(&mut self, ms: f64) -> bool {
        if ms < 0.0 || !ms.is_finite() || self.scale <= 0.0 || !self.scale.is_finite() {
            return false;
        }

        let scale = self.scale as f64;
        let sample = ms / (scale * scale);
        let estimate = self.cost.map_or(sample, |prior| {
            prior as f64 + (sample - prior as f64) * SAMPLE_WEIGHT
        }) as f32;

        if !estimate.is_finite() {
            return false;
        }

        self.cost = Some(estimate);
        true
    }

    pub(super) fn demand(&self, part: f64) -> Option<Direction> {
        let cost = self.cost? as f64;

        if cost * weight(self.level) as f64 > part {
            self.neighbor(Direction::Down)?;
            return Some(Direction::Down);
        }

        let up = self.neighbor(Direction::Up)?;
        (cost * (weight(up) as f64) < part * HEADROOM).then_some(Direction::Up)
    }

    pub(super) fn adjust(&mut self, demand: Option<Direction>, now: f64) {
        let Some(direction) = demand else {
            self.hold = None;
            return;
        };

        let current = self
            .hold
            .as_ref()
            .filter(|hold| direction == hold.direction);

        let Some(hold) = current else {
            self.hold = Some(Hold {
                direction,
                since: now,
            });
            return;
        };

        let duration = match direction {
            Direction::Down => DOWN_HOLD_MS,
            Direction::Up => UP_HOLD_MS,
        };

        if now - hold.since < duration {
            return;
        }

        if let Some(next) = self.neighbor(direction) {
            self.level = next;
            self.drawn_at = None;
        }

        self.hold = None;
    }

    #[cfg(test)]
    pub(super) fn assert_invariants(&self) {
        assert!((self.level as usize) < BUDGET_LEVELS.len());
        assert_ne!(self.mask & (1 << self.level), 0);
        assert!(self.pixels.is_finite() && self.pixels > 0.0);

        assert!(self.cost.is_none_or(|ms| ms.is_finite() && ms >= 0.0));
        assert!(self.sample.is_none_or(|ms| ms.is_finite() && ms >= 0.0));
        assert!(
            self.hold
                .as_ref()
                .is_none_or(|h| h.since.is_finite() && h.since >= 0.0)
        );
    }
}
