use alloc::vec::Vec;

use crate::{Event, order::sort_by};

const STAGGER_MS: f64 = 40.0;
const MAX_DELAY_MS: f64 = 240.0;
const DURATION_MS: f64 = 320.0;
const MAX_STEP_MS: f64 = 100.0;

#[derive(Clone, Copy)]
struct Priority {
    id: u32,
    distance_squared: f64,
    depth: u32,
    order: u32,
}

#[derive(Default)]
struct Bloom {
    last: Option<f64>,
    elapsed: f64,
}

impl Bloom {
    // An opening may still be waiting for pictures, shaders or a device when
    // its siblings first draw. Never charge that time to its transition.
    fn sample(&mut self, now: f64) -> f32 {
        if !now.is_finite() || now < 0.0 {
            return self.progress();
        }

        let last = self.last.get_or_insert(now);

        self.elapsed += (now - *last).clamp(0.0, MAX_STEP_MS);
        *last = now;

        self.progress()
    }

    fn progress(&self) -> f32 {
        (self.elapsed / DURATION_MS).clamp(0.0, 1.0) as f32
    }
}

// The low bits select a slot. Reuse it with a new generation, never a
// recycled handle. A slot holds a dense index or the next free handle.
const GENERATION: u32 = 1 << 20;

fn slot(id: u32) -> usize {
    (id.wrapping_sub(1) % GENERATION) as usize
}

#[derive(Default)]
struct Clocks {
    live: Vec<(u32, Bloom)>,
    slots: Vec<u32>,
    free: u32,
}

impl Clocks {
    fn insert(&mut self) -> Option<u32> {
        let index = self.live.len() as u32;
        let id = if self.free != 0 {
            let id = self.free;
            self.free = core::mem::replace(&mut self.slots[slot(id)], index);
            id
        } else {
            if self.slots.len() == GENERATION as usize {
                return None;
            }
            self.slots.push(index);
            self.slots.len() as u32
        };

        self.live.push((id, Bloom::default()));
        Some(id)
    }

    fn index(&self, id: u32) -> Option<usize> {
        let index = *self.slots.get(slot(id))? as usize;
        (self.live.get(index)?.0 == id).then_some(index)
    }

    fn remove(&mut self, index: usize) {
        let (id, _) = self.live.swap_remove(index);
        if let Some(&(moved, _)) = self.live.get(index) {
            self.slots[slot(moved)] = index as u32;
        }
        if let Some(next) = id.checked_add(GENERATION) {
            self.slots[slot(id)] = self.free;
            self.free = next;
        }
    }
}

pub struct State {
    epoch: u32,
    reduced_motion: bool,
    pending: Vec<Priority>,
    clocks: Clocks,
}

impl State {
    pub fn new() -> Self {
        Self {
            epoch: 1,
            reduced_motion: false,
            pending: Vec::new(),
            clocks: Clocks::default(),
        }
    }

    fn reset(&mut self) {
        self.pending.clear();
        while !self.clocks.live.is_empty() {
            self.clocks.remove(self.clocks.live.len() - 1);
        }
        self.epoch = self.epoch.wrapping_add(1).max(1);
    }

    pub fn transition(&mut self, event: Event) {
        match event {
            Event::Swap | Event::Hide(_) | Event::Visibility(true) | Event::Stop => self.reset(),
            Event::Show | Event::Visibility(false) | Event::Swapped | Event::Lost => {}
        }
    }

    fn enqueue(&mut self, distance_squared: f64, depth: u32) -> u32 {
        let Some(id) = self.clocks.insert() else {
            return 0;
        };
        let distance_squared = if distance_squared.is_finite() && distance_squared >= 0.0 {
            distance_squared + 0.0
        } else {
            f64::INFINITY
        };
        self.pending.push(Priority {
            id,
            distance_squared,
            depth,
            order: self.pending.len() as u32,
        });
        id
    }

    fn compact_pending(&mut self) {
        self.pending
            .retain(|entry| self.clocks.index(entry.id).is_some());
        // Future registrations use pending.len() as their tie breaker.
        for (index, entry) in self.pending.iter_mut().enumerate() {
            entry.order = index as u32;
        }
    }

    // Freeze only the new cohort. Scroll arrivals never restart a live effect.
    // Compress the stagger on dense pages instead of delaying the last row
    // indefinitely or starting every element beyond a cutoff simultaneously.
    fn schedule(&mut self) {
        self.pending
            .retain(|entry| self.clocks.index(entry.id).is_some());
        sort_by(&mut self.pending, |a, b| {
            a.distance_squared
                .total_cmp(&b.distance_squared)
                .then_with(|| b.depth.cmp(&a.depth))
                .then_with(|| a.order.cmp(&b.order))
        });

        let intervals = self.pending.len().saturating_sub(1).max(1);
        let step = STAGGER_MS.min(MAX_DELAY_MS / intervals as f64);

        for (rank, entry) in self.pending.drain(..).enumerate() {
            let index = self.clocks.slots[slot(entry.id)] as usize;
            self.clocks.live[index].1.elapsed = -(rank as f64 * step);
        }
    }
}

engine_api! {
    fn awakening_epoch(&mut self) -> u32 {
        if self.stopped || self.hidden || self.swapping || self.awakening.reduced_motion {
            0
        } else {
            self.awakening.epoch
        }
    }
    fn awakening_set_reduced_motion(&mut self, enabled: bool) -> () {
        let state = &mut self.awakening;
        if enabled && !state.reduced_motion {
            state.reset();
        }
        state.reduced_motion = enabled;
    }
    fn awakening_enqueue(&mut self, distance_squared: f64, depth: u32) -> u32 {
        if self.awakening_epoch() == 0 { return 0; }
        self.awakening.enqueue(distance_squared, depth)
    }
    fn awakening_sample(&mut self, id: u32, now: f64) -> f32 {
        let state = &mut self.awakening;

        let Some(index) = state.clocks.index(id) else { return 1.0; };
        if !state.pending.is_empty() {
            state.schedule();
        }

        let value = state.clocks.live[index].1.sample(now);
        if value == 1.0 { state.clocks.remove(index); }
        value
    }
    fn awakening_dispose(&mut self, id: u32) -> () {
        let state = &mut self.awakening;
        if let Some(index) = state.clocks.index(id) {
            state.clocks.remove(index);
            if state.clocks.live.is_empty() {
                state.pending.clear();
            } else if state.pending.len() > 2 * state.clocks.live.len().max(64) {
                state.compact_pending();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DocumentEngine;

    #[test]
    fn order_is_independent_of_draw_order_and_cancelled_entries_take_no_slot() {
        let mut e = DocumentEngine::new();
        let edge = e.awakening_enqueue(400.0, 1);
        let cancelled = e.awakening_enqueue(0.0, 1);
        let parent = e.awakening_enqueue(100.0, 1);
        let child = e.awakening_enqueue(100.0, 2);
        e.awakening_dispose(cancelled);
        for id in [edge, parent, child] {
            assert_eq!(e.awakening_sample(id, 0.0), 0.0);
        }
        assert_eq!(e.awakening_sample(cancelled, 20.0), 1.0);
        assert!(e.awakening_sample(child, 20.0) > 0.0);
        assert_eq!(e.awakening_sample(parent, 20.0), 0.0);
        assert!(e.awakening_sample(parent, 60.0) > 0.0);
        assert_eq!(e.awakening_sample(edge, 60.0), 0.0);
    }

    #[test]
    fn a_late_paint_gets_its_own_zero_and_large_gaps_do_not_skip_the_bloom() {
        let mut e = DocumentEngine::new();
        let slow = e.awakening_enqueue(1.0, 1);
        let fast = e.awakening_enqueue(0.0, 1);
        assert_eq!(e.awakening_sample(fast, 0.0), 0.0);
        assert_eq!(e.awakening_sample(slow, f64::NAN), 0.0);
        assert_eq!(e.awakening_sample(slow, 10_000.0), 0.0);
        let middle = e.awakening_sample(slow, 20_000.0);
        assert!(middle > 0.0 && middle < 1.0);
        assert_eq!(e.awakening_sample(slow, 19_000.0), middle);
        assert_eq!(e.awakening_sample(slow, f64::INFINITY), middle);
        e.awakening_dispose(fast);
        for i in 1..=4 {
            e.awakening_sample(slow, 20_000.0 + 100.0 * i as f64);
        }
        assert_eq!(e.awakening_sample(slow, 0.0), 1.0);
        assert!(e.awakening.clocks.live.is_empty());
    }

    #[test]
    fn a_clock_spike_reanchors_on_the_first_backward_tick() {
        let mut e = DocumentEngine::new();
        let id = e.awakening_enqueue(0.0, 0);
        e.awakening_sample(id, 1_000.0);
        let progress = e.awakening_sample(id, 1e12);
        assert_eq!(e.awakening_sample(id, 5.0), progress);
        assert!(e.awakening_sample(id, 25.0) > progress);
        e.awakening_sample(id, 125.0);
        assert_eq!(e.awakening_sample(id, 225.0), 1.0);
        assert!(e.awakening.clocks.live.is_empty());
    }

    #[test]
    fn signed_zero_respects_registration_order() {
        let mut e = DocumentEngine::new();
        let first = e.awakening_enqueue(0.0, 1);
        let second = e.awakening_enqueue(-0.0, 1);
        e.awakening_sample(first, 0.0);
        e.awakening_sample(second, 0.0);
        assert!(e.awakening_sample(first, 20.0) > 0.0);
        assert_eq!(e.awakening_sample(second, 20.0), 0.0);
    }

    #[test]
    fn invalid_distances_sort_after_every_finite_distance() {
        let mut e = DocumentEngine::new();
        let invalid = [-f64::NAN, f64::NEG_INFINITY, -1.0, f64::NAN, f64::INFINITY]
            .map(|d| e.awakening_enqueue(d, 10));
        let far = e.awakening_enqueue(f64::MAX, 0);
        let center = e.awakening_enqueue(0.0, 0);
        for id in invalid.into_iter().chain([far, center]) {
            e.awakening_sample(id, 0.0);
        }
        assert!(e.awakening_sample(center, 20.0) > 0.0);
        assert!(e.awakening_sample(far, 60.0) > 0.0);
        for id in invalid {
            assert_eq!(e.awakening_sample(id, 60.0), 0.0);
        }
    }

    #[test]
    fn reduced_motion_retires_pending_and_live_clocks_across_routes() {
        let mut e = DocumentEngine::new();
        let started = e.awakening_enqueue(0.0, 0);
        e.awakening_sample(started, 0.0);
        let pending = e.awakening_enqueue(1.0, 0);
        e.awakening_set_reduced_motion(true);
        assert!(e.awakening.pending.is_empty());
        assert!(e.awakening.clocks.live.is_empty());
        assert_eq!(e.awakening_sample(started, 10.0), 1.0);
        e.route_swap();
        e.route_swapped();
        let reduced = e.awakening_enqueue(0.0, 0);
        assert_eq!(e.awakening_sample(reduced, 0.0), 1.0);
        e.awakening_set_reduced_motion(false);
        let fresh = e.awakening_enqueue(0.0, 0);
        assert_eq!(e.awakening_sample(pending, 0.0), 1.0);
        assert_eq!(e.awakening_sample(fresh, 0.0), 0.0);
    }

    #[test]
    fn bulk_cancellation_and_reuse_preserve_identity_and_registration_order() {
        let mut e = DocumentEngine::new();
        let stale: Vec<_> = (0..4096).map(|_| e.awakening_enqueue(0.0, 1)).collect();
        let first = e.awakening_enqueue(1.0, 1);
        for &id in &stale {
            e.awakening_dispose(id);
        }
        assert!(e.awakening.pending.len() <= 128);
        let second = e.awakening_enqueue(1.0, 1);
        let third = e.awakening_enqueue(1.0, 1);
        for id in stale {
            e.awakening_dispose(id);
            assert_eq!(e.awakening_sample(id, 0.0), 1.0);
        }
        for id in [third, first, second] {
            assert_eq!(e.awakening_sample(id, 0.0), 0.0);
        }
        assert!(e.awakening_sample(first, 20.0) > 0.0);
        assert_eq!(e.awakening_sample(second, 20.0), 0.0);
        assert!(e.awakening_sample(second, 60.0) > 0.0);
        assert_eq!(e.awakening_sample(third, 60.0), 0.0);

        // An older live clock can seal a completely cancelled cohort.
        let cancelled = e.awakening_enqueue(0.0, 2);
        e.awakening_dispose(cancelled);
        assert_eq!(e.awakening_sample(first, 80.0), 0.25);
    }

    #[test]
    fn dense_batches_finish_in_bounded_time_without_restarting_prior_batches() {
        let mut e = DocumentEngine::new();
        let first = e.awakening_enqueue(1.0, 1);
        e.awakening_sample(first, 0.0);
        let mut last = 0;
        for _ in 0..1000 {
            last = e.awakening_enqueue(0.0, 2);
        }
        for i in 0..=5 {
            e.awakening_sample(last, 100.0 * i as f64);
        }
        assert!(e.awakening_sample(first, 50.0) > 0.0);
        assert_eq!(e.awakening_sample(last, DURATION_MS + MAX_DELAY_MS), 1.0);
    }

    #[test]
    fn document_cancellation_retires_queued_and_started_handles() {
        let mut e = DocumentEngine::new();
        let started = e.awakening_enqueue(0.0, 1);
        e.awakening_sample(started, 0.0);
        let queued = e.awakening_enqueue(1.0, 1);
        let epoch = e.awakening_epoch();
        e.route_swap();
        assert_eq!(e.awakening_enqueue(0.0, 1), 0);
        e.route_swapped();
        assert_ne!(epoch, e.awakening_epoch());
        let fresh = e.awakening_enqueue(0.0, 1);
        assert_eq!(e.awakening_sample(queued, 0.0), 1.0);
        e.awakening_dispose(started);
        assert_eq!(e.awakening_sample(fresh, 0.0), 0.0);
        e.visibility_changed(true);
        assert_eq!(e.awakening_sample(fresh, 16.0), 1.0);
        e.visibility_changed(false);
        e.engine_stop();
        assert_eq!(e.awakening_epoch(), 0);
    }
}
