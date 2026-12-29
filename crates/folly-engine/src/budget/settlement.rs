use super::item::{Direction, Item, weight};
use super::{
    BUDGET_ITEM_NONE, BUDGET_SOURCE_FENCES, BUDGET_SOURCE_GAPS, HEADROOM, State, positive,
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
        if !share.is_finite() || share < 0.0 {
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
        if !positive(self.total) || !positive(page) || !share.is_finite() || share < 0.0 {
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

        for index in 0..count {
            let id = self.rows.ids[index];
            let share = self.rows.values[index] as f64;

            if let Some(item) = self.items.get(&id) {
                allocation.include(id, item, share, direction);
            }
        }

        allocation
    }

    pub(super) fn settle(&mut self, now: f64, frame: f64, gap: f64, frame_share: f32) {
        self.finish(gap);
        let count = core::mem::take(&mut self.rows.count);
        let page = if positive(frame) {
            frame * frame_share as f64
        } else {
            0.0
        };

        // Throttled frames do not mean the GPU has finished the previous
        // submission. Preserve its hold until a usable sample arrives.
        let waiting = self.source == BUDGET_SOURCE_FENCES
            && ((self.pending_fence && !self.fresh) || !positive(gap));
        let direction = self.direction(gap, frame, page);
        let allocation = self.allocate(count, direction);

        for index in 0..count {
            let id = self.rows.ids[index];
            let Some(item) = self.items.get_mut(&id) else {
                self.rows.ids[index] = BUDGET_ITEM_NONE;
                continue;
            };

            if !waiting && now.is_finite() && now >= 0.0 {
                let share = self.rows.values[index] as f64;
                let demand = allocation.portion(page, share).and_then(|part| {
                    if self.checked {
                        item.demand(part)
                    } else {
                        direction.filter(|_| allocation.selected == Some(id))
                    }
                });
                item.adjust(demand, now);
            }

            self.rows.ids[index] = item.level;
        }
    }
}
