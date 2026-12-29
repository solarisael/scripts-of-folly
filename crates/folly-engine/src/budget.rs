use crate::{Event, Table};
use alloc::vec::Vec;

pub const BUDGET_SOURCE_GAPS: u32 = 0;
pub const BUDGET_SOURCE_FENCES: u32 = 1;
pub const BUDGET_SOURCE_STAMPS: u32 = 2;
pub const BUDGET_ITEM_NONE: u32 = 4294967295;
pub const BUDGET_ACTION_CLEAR_FRAME: u32 = 1;
pub const BUDGET_ACTION_CLEAR_ITEMS: u32 = 2;

// Render scale and fraction of frames drawn, cheapest last. A still draws
// once on entry. The build publishes this same ladder to the renderer.
pub const BUDGET_LEVELS: [(f32, f32); 6] = [
    (1.0, 1.0),
    (0.75, 1.0),
    (0.5, 1.0),
    (0.5, 0.5),
    (0.5, 0.25),
    (0.5, 0.0),
];
const ALL_LEVELS: u32 = (1 << BUDGET_LEVELS.len()) - 1;
const HEADROOM: f64 = 0.7;

fn positive(value: f64) -> bool {
    value.is_finite() && value > 0.0
}

mod item;
mod settlement;
#[cfg(test)]
mod tests;

use item::Item;

// A batch has one id and one share or duration per row. Settlement
// returns the resulting levels in the id column.
#[derive(Default)]
struct Rows {
    ids: Vec<u32>,
    values: Vec<f32>,
    count: usize,
}

impl Rows {
    fn prepare(&mut self, count: usize) {
        self.count = count;
        self.ids.resize(count, BUDGET_ITEM_NONE);
        self.values.resize(count, 0.0);
    }
}

#[derive(Default)]
pub struct State {
    items: Table<Item>,
    next_id: u32,
    rows: Rows,
    actions: u32,
    generation: u32,
    source: u32,
    rejected: bool,
    fences: bool,
    fresh: bool,
    fence: Option<f32>,
    sampled: Vec<u32>,
    sum: f64,
    checked: bool,
}

impl State {
    pub fn new() -> Self {
        Self {
            source: BUDGET_SOURCE_GAPS,
            generation: 1,
            ..Self::default()
        }
    }

    // Never reuse an identity. A finalizer or a GPU readback can outlive
    // both its backend and a subsequent lease of this document's budget.
    fn add(&mut self, mask: u32, inherit: u32) -> u32 {
        if mask & 1 == 0 || mask & !ALL_LEVELS != 0 || self.next_id == BUDGET_ITEM_NONE {
            return BUDGET_ITEM_NONE;
        }

        let level = self.items.get(&inherit).map_or(0, |prior| prior.level);
        let id = self.next_id;

        self.next_id += 1;
        self.items.insert(id, Item::new(mask, level));
        id
    }

    fn reset(&mut self) {
        self.checked = false;
        self.sum = 0.0;
        self.sampled.clear();

        self.generation = self.generation.wrapping_add(1);

        self.fresh = false;
        self.fence = None;

        for item in self.items.values_mut() {
            item.reset();
        }
    }

    fn open(&mut self, timestamps: bool, fences: bool) {
        self.items.clear();
        self.rows.count = 0;
        self.reset();

        self.fences = fences;
        self.source = if timestamps && !self.rejected {
            BUDGET_SOURCE_STAMPS
        } else if fences {
            BUDGET_SOURCE_FENCES
        } else {
            BUDGET_SOURCE_GAPS
        };
    }

    pub fn transition(&mut self, event: Event) {
        self.rows.count = 0;
        self.actions |= BUDGET_ACTION_CLEAR_FRAME;

        match event {
            Event::Lost | Event::Hide(false) | Event::Stop => {
                self.open(false, false);
                self.actions |= BUDGET_ACTION_CLEAR_ITEMS;
            }
            Event::Swap
            | Event::Swapped
            | Event::Hide(true)
            | Event::Show
            | Event::Visibility(_) => {
                self.reset();
            }
        }
    }

    fn failed(&mut self, source: u32) {
        if source != self.source || source == BUDGET_SOURCE_GAPS {
            return;
        }

        if source == BUDGET_SOURCE_FENCES {
            self.fences = false;
        }

        self.reset();
        self.source = if self.fences {
            BUDGET_SOURCE_FENCES
        } else {
            BUDGET_SOURCE_GAPS
        };
    }

    fn sample(&mut self, id: u32, generation: u32, ms: f32) -> bool {
        if generation != self.generation
            || self.source != BUDGET_SOURCE_STAMPS
            || !ms.is_finite()
            || ms < 0.0
        {
            return false;
        }

        let Some(item) = self.items.get_mut(&id) else {
            return false;
        };

        if item.sample.is_none() {
            self.sampled.push(id);
        }

        *item.sample.get_or_insert(0.0) += ms as f64;
        self.sum += ms as f64;
        true
    }

    fn advance_generation(&mut self) {
        self.generation = self.generation.wrapping_add(1);

        if self.generation == 0 {
            for item in self.items.values_mut() {
                item.measured = None;
            }
        }
    }

    fn finish(&mut self, gap: f64) {
        self.checked =
            self.source == BUDGET_SOURCE_STAMPS && positive(gap) && !self.sampled.is_empty();

        if self.checked && self.sum > gap {
            self.rejected = true;
            self.failed(BUDGET_SOURCE_STAMPS);
            return;
        }

        self.advance_generation();
        for id in self.sampled.drain(..) {
            let Some(item) = self.items.get_mut(&id) else {
                continue;
            };
            let sample = item.sample.take();

            if self.checked && sample.is_some_and(|ms| item.smooth(ms)) {
                item.measured = Some(self.generation);
            }
        }

        self.sum = 0.0;
    }

    #[cfg(test)]
    pub fn assert_invariants(&self) {
        assert!(self.source <= BUDGET_SOURCE_STAMPS);
        assert!(!self.checked || self.source == BUDGET_SOURCE_STAMPS);
        assert!(!self.fresh || self.fence.is_some());
        assert!(self.fence.is_none_or(|ms| ms.is_finite() && ms >= 0.0));
        assert!(self.sum.is_finite() && self.sum >= 0.0);

        for item in self.items.values() {
            item.assert_invariants();
        }
    }
}

engine_api! {
    fn budget_open(&mut self, timestamps: bool, fences: bool) -> () {
        if !self.stopped {
            self.budget.open(timestamps, fences);
        }
    }
    fn budget_dispose(&mut self) -> () {
        if !self.stopped {
            self.budget.open(false, false);
            self.budget.rejected = false;
        }
    }
    fn budget_take_actions(&mut self) -> u32 {
        core::mem::take(&mut self.budget.actions)
    }
    fn budget_source(&mut self) -> u32 { self.budget.source }
    fn budget_generation(&mut self) -> u32 { self.budget.generation }
    fn budget_failed(&mut self, source: u32) -> () {
        self.budget.failed(source);
    }
    fn budget_fence(&mut self, ms: f32) -> () {
        if self.budget.source == BUDGET_SOURCE_FENCES && ms.is_finite() && ms >= 0.0 {
            self.budget.fence = Some(ms);
            self.budget.fresh = true;
        }
    }
    fn budget_fence_cost(&mut self) -> f32 { self.budget.fence.unwrap_or(f32::NAN) }
    fn budget_add(&mut self, mask: u32, inherit: u32) -> u32 {
        if self.stopped { BUDGET_ITEM_NONE } else { self.budget.add(mask, inherit) }
    }
    fn budget_remove(&mut self, id: u32) -> bool {
        self.budget.items.remove(&id).is_some()
    }
    fn budget_level(&mut self, id: u32) -> u32 {
        self.budget.items.get(&id).map_or(BUDGET_ITEM_NONE, |item| item.level)
    }
    fn budget_cost(&mut self, id: u32) -> f32 {
        if self.budget.source != BUDGET_SOURCE_STAMPS {
            return f32::NAN;
        }

        self.budget.items.get(&id).and_then(Item::cost).unwrap_or(f32::NAN)
    }
    fn budget_drawn(&mut self, id: u32, now: f64, frame: f64, pixels: f32, scale: f32) -> bool {
        let Some(item) = self.budget.items.get_mut(&id) else { return false };
        if !now.is_finite() || now < 0.0 || !positive(frame) {
            return false;
        }
        item.drawn(now, frame, pixels, scale);
        true
    }
    fn budget_due(&mut self, id: u32, now: f64) -> bool {
        self.budget.items.get(&id).is_some_and(|item| item.due(now))
    }
    fn budget_inputs(&mut self, count: u32) -> u32 {
        if self.stopped { return 0; }
        self.budget.rows.prepare(count as usize);
        self.budget.rows.ids.as_mut_ptr() as u32
    }
    fn budget_values(&mut self) -> u32 {
        self.budget.rows.values.as_mut_ptr() as u32
    }
    fn budget_samples(&mut self, generation: u32) -> () {
        let count = core::mem::take(&mut self.budget.rows.count);
        for index in 0..count {
            let rows = &self.budget.rows;
            let Some((&id, &ms)) = rows.ids.get(index).zip(rows.values.get(index)) else { break };
            self.budget.sample(id, generation, ms);
        }
    }
    fn budget_finish(&mut self, gap: f64) -> () {
        if !self.stopped {
            self.budget.finish(gap);
        }
    }
    fn budget_settle(&mut self, now: f64, frame: f64, gap: f64, share: f32) -> () {
        if !self.stopped {
            self.budget.settle(now, frame, gap, share);
        }
    }
}

// Native trials can feed individual rows without exporting host pointers.
#[cfg(test)]
impl crate::DocumentEngine {
    pub(crate) fn budget_rows(&mut self) -> (&mut [u32], &mut [f32]) {
        let rows = &mut self.budget.rows;
        (&mut rows.ids, &mut rows.values)
    }

    pub(crate) fn budget_include(&mut self, id: u32, share: f32) -> bool {
        if !self.budget.items.contains_key(&id) {
            return false;
        }

        let rows = &mut self.budget.rows;
        let index = rows.count;
        rows.prepare(index + 1);
        let Some((key, value)) = rows.ids.last_mut().zip(rows.values.last_mut()) else {
            return false;
        };
        *key = id;
        *value = share;
        true
    }

    pub(crate) fn budget_sample(&mut self, id: u32, generation: u32, ms: f32) -> bool {
        self.budget.sample(id, generation, ms)
    }
}
