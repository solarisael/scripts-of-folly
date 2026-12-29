use alloc::vec::Vec;

use crate::{Event, Table};

const STAGGER_MS: f64 = 40.0;
const MAX_DELAY_MS: f64 = 240.0;
const DURATION_MS: f64 = 320.0;
const MAX_STEP_MS: f64 = 100.0;

struct Priority {
    id: u32,
    distance_squared: f64,
    depth: u32,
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

        if now > *last {
            self.elapsed += (now - *last).min(MAX_STEP_MS);
            *last = now;
        }

        self.progress()
    }

    fn progress(&self) -> f32 {
        (self.elapsed / DURATION_MS).clamp(0.0, 1.0) as f32
    }
}

pub struct State {
    epoch: u32,
    serial: u32,
    pending: Vec<Priority>,
    live: Table<Bloom>,
}

impl State {
    pub fn new() -> Self {
        Self {
            epoch: 1,
            serial: 0,
            pending: Vec::new(),
            live: Table::new(),
        }
    }

    pub fn transition(&mut self, event: Event) {
        match event {
            Event::Swap | Event::Hide(_) | Event::Visibility(true) | Event::Stop => {
                self.pending.clear();
                self.live.clear();
                self.epoch = self.epoch.wrapping_add(1).max(1);
            }
            Event::Show | Event::Visibility(false) | Event::Swapped | Event::Lost => {}
        }
    }

    fn enqueue(&mut self, distance_squared: f64, depth: u32) -> u32 {
        let Some(id) = self.serial.checked_add(1) else {
            return 0;
        };

        self.serial = id;
        self.live.insert(id, Bloom::default());
        self.pending.push(Priority {
            id,
            distance_squared,
            depth,
        });
        id
    }

    // Freeze only the new cohort. Scroll arrivals never restart a live effect.
    // Compress the stagger on dense pages instead of delaying the last row
    // indefinitely or starting every element beyond a cutoff simultaneously.
    fn schedule(&mut self) {
        self.pending.sort_unstable_by(|a, b| {
            a.distance_squared
                .total_cmp(&b.distance_squared)
                .then_with(|| b.depth.cmp(&a.depth))
                .then_with(|| a.id.cmp(&b.id))
        });

        let step = STAGGER_MS.min(MAX_DELAY_MS / (self.pending.len() - 1).max(1) as f64);

        for (rank, entry) in self.pending.drain(..).enumerate() {
            if let Some(bloom) = self.live.get_mut(&entry.id) {
                bloom.elapsed -= rank as f64 * step;
            }
        }
    }
}

engine_api! {
    fn awakening_epoch(&mut self) -> u32 {
        if self.stopped || self.hidden || self.swapping { 0 } else { self.awakening.epoch }
    }
    fn awakening_enqueue(&mut self, distance_squared: f64, depth: u32) -> u32 {
        if self.awakening_epoch() == 0 { return 0; }
        self.awakening.enqueue(distance_squared, depth)
    }
    fn awakening_sample(&mut self, id: u32, now: f64) -> f32 {
        let state = &mut self.awakening;

        if !state.pending.is_empty() {
            if !state.live.contains_key(&id) { return 1.0; }
            state.schedule();
        }

        let Some(bloom) = state.live.get_mut(&id) else { return 1.0; };
        let value = bloom.sample(now);

        if value == 1.0 { state.live.remove(&id); }
        value
    }
    fn awakening_dispose(&mut self, id: u32) -> () {
        self.awakening.pending.retain(|entry| entry.id != id);
        self.awakening.live.remove(&id);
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
        assert!(e.awakening.live.is_empty());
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
