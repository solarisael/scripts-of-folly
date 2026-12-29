use super::item::{Direction, Item, weight};
use super::{
    BUDGET_ITEM_NONE, BUDGET_SOURCE_FENCES, BUDGET_SOURCE_GAPS, BUDGET_SOURCE_STAMPS, HEADROOM,
    State, positive,
};

const LATE_TOLERANCE: f64 = 0.25;

// Without per-draw timing only one effect may change quality per frame.
// Rank candidates at the more expensive of their two adjacent levels.
#[derive(Default)]
struct Allocation {
    total: f64,
    largest: f64,
    selected: Option<u32>,
}

impl Allocation {
    fn include(&mut self, id: u32, item: &Item, share: f64, direction: Option<Direction>) {
        if !positive(share) {
            return;
        }

        self.total += share;

        let Some(next) = direction.and_then(|d| item.neighbor(d)) else {
            return;
        };

        let score = share * item.pixels as f64 * weight(item.level.min(next)) as f64;

        if score > self.largest {
            self.selected = Some(id);
            self.largest = score;
        }
    }

    fn portion(&self, page: f64, share: f64) -> Option<f64> {
        if !positive(self.total) || !positive(page) || !positive(share) {
            return None;
        }

        Some(page * (share / self.total))
    }
}

impl State {
    fn direction(&mut self, gap: f64, frame: f64, page: f64) -> Option<Direction> {
        if !positive(gap) || !positive(frame) || !positive(page) {
            return None;
        }

        let (cost, limit) = match self.source {
            // Measure headroom within the lateness allowance. An on-time
            // frame must still be able to recover full quality.
            BUDGET_SOURCE_GAPS => (gap - frame, frame * LATE_TOLERANCE),
            BUDGET_SOURCE_FENCES if self.fresh => {
                self.fresh = false;
                (self.fence? as f64, page)
            }
            _ => return None,
        };

        if cost > limit {
            Some(Direction::Down)
        } else if cost < limit * HEADROOM {
            Some(Direction::Up)
        } else {
            None
        }
    }

    fn allocate(&self, count: usize, direction: Option<Direction>) -> Allocation {
        let mut allocation = Allocation::default();

        for (&id, &share) in self.rows.ids.iter().zip(&self.rows.values).take(count) {
            if let Some(item) = self.items.get(&id) {
                allocation.include(id, item, share as f64, direction);
            }
        }

        allocation
    }

    fn take_measurement(&mut self, gap: f64) -> bool {
        if !self.sampled.is_empty() {
            self.finish(gap);
        } else if !self.checked {
            self.advance_generation();
        }

        core::mem::take(&mut self.checked)
    }

    pub(super) fn settle(&mut self, now: f64, frame: f64, gap: f64, frame_share: f32) {
        let checked = self.take_measurement(gap);
        let count = core::mem::take(&mut self.rows.count);
        let page = if positive(frame) {
            frame * frame_share as f64
        } else {
            0.0
        };

        // Throttled frames do not mean the GPU has finished the previous
        // submission. Preserve its hold until a usable sample arrives.
        let waiting = match self.source {
            BUDGET_SOURCE_FENCES => !self.fresh || !positive(gap),
            BUDGET_SOURCE_STAMPS => !checked,
            _ => false,
        };

        let direction = self.direction(gap, frame, page);
        let allocation =
            (!waiting && now.is_finite() && now >= 0.0).then(|| self.allocate(count, direction));

        for (row, &share) in self.rows.ids.iter_mut().zip(&self.rows.values).take(count) {
            let id = *row;
            let Some(item) = self.items.get_mut(&id) else {
                *row = BUDGET_ITEM_NONE;
                continue;
            };

            // A peer's timestamp does not refresh this item's cost.
            let measured = !checked || item.measured == Some(self.generation);

            if let Some(allocation) = allocation.as_ref().filter(|_| measured) {
                let demand = allocation.portion(page, share as f64).and_then(|part| {
                    if checked {
                        item.demand(part)
                    } else {
                        direction.filter(|_| allocation.selected == Some(id))
                    }
                });
                item.adjust(demand, now);
            }

            *row = item.level;
        }
    }
}
