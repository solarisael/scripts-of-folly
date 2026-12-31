use crate::Event;

pub const TRANSITION_PHASE_IDLE: u32 = 0;
pub const TRANSITION_PHASE_COVERING: u32 = 1;
pub const TRANSITION_PHASE_HOLDING: u32 = 2;
pub const TRANSITION_PHASE_SWAP_READY: u32 = 3;
pub const TRANSITION_PHASE_REVEALING: u32 = 4;

pub const TRANSITION_ACTION_NONE: u32 = 0;
pub const TRANSITION_ACTION_DRAW: u32 = 1;
pub const TRANSITION_ACTION_SWAP: u32 = 2;
pub const TRANSITION_ACTION_HIDE: u32 = 4;

pub const TRANSITION_MODE_COVER: u32 = 0;
pub const TRANSITION_MODE_REVEAL: u32 = 1;
// One beat with no paper: the old page burns away over the live new page.
pub const TRANSITION_MODE_THROUGH: u32 = 2;

#[derive(Default)]
#[cfg_attr(test, derive(Clone, Debug, PartialEq))]
pub(crate) struct State {
    serial: u32,
    contour_token: u32,
    phase: u32,
    mode: u32,
    ready: bool,
    origin: (f32, f32),
    next_origin: (f32, f32),
    progress: f32,
    closing_from: f32,
    last: f64,
    elapsed: f64,
    duration: f64,
    reveal_ms: f64,
}

// A longer step is a hitch. A gap past the stall limit ends the beat,
// so a background tab never returns to a page behind paper.
const MAX_STEP_MS: f64 = 100.0;
const STALL_MS: f64 = 1000.0;

#[inline(never)]
fn valid_clock(now: f64) -> bool {
    (0.0..f64::INFINITY).contains(&now)
}

fn coordinate(value: f32) -> f32 {
    if value.is_finite() { value } else { 0.0 }
}

fn ease(t: f64) -> f32 {
    (t * t * (3.0 - 2.0 * t)) as f32
}

impl State {
    fn owns(&self, token: u32) -> bool {
        self.phase != TRANSITION_PHASE_IDLE && self.serial == token
    }

    fn retire(&mut self) -> u32 {
        self.phase = TRANSITION_PHASE_IDLE;
        TRANSITION_ACTION_HIDE
    }

    #[inline(never)]
    pub(crate) fn on_event(&mut self, event: Event) {
        if matches!(event, Event::Stop | Event::Lost | Event::Hide(_) | Event::Visibility(true)) {
            self.retire();
        }
    }

    #[inline(never)]
    fn step(&mut self, now: f64) -> f64 {
        if !valid_clock(now) {
            self.duration = 0.0;
            return 0.0;
        }

        let dt = if now > self.last { now - self.last } else { 0.0 };

        self.last = now;
        dt
    }

    fn beat(&mut self, duration: f64, now: f64) {
        self.elapsed = 0.0;
        self.duration = duration;
        self.step(now);
    }

    // Only switch contours before drawing or under full paper.
    #[inline(never)]
    fn contour(&mut self, phase: u32, progress: f32) {
        self.phase = phase;
        self.mode = TRANSITION_MODE_COVER;
        self.progress = progress;

        self.origin = self.next_origin;
        self.contour_token = self.serial;
    }

    fn cover(&mut self, cover_ms: f64, now: f64) {
        self.contour(TRANSITION_PHASE_COVERING, 0.0);
        self.beat(cover_ms, now);
    }

    // Close the same hole. A new contour would uncover part of the page.
    fn close(&mut self, cover_ms: f64, now: f64) {
        self.phase = TRANSITION_PHASE_COVERING;
        self.closing_from = self.progress;
        self.beat(cover_ms * f64::from(self.progress), now);
    }

    fn start(&mut self, origin: (f32, f32), cover_ms: f64, reveal_ms: f64, now: f64) -> u32 {
        self.serial = self.serial.wrapping_add(1).max(1);
        self.ready = false;

        self.next_origin = origin;
        self.reveal_ms = reveal_ms;

        match self.phase {
            // Keep the current clock unless the new owner has no usable time.
            TRANSITION_PHASE_COVERING => {
                if !valid_clock(now) { self.duration = 0.0; }
            }
            TRANSITION_PHASE_HOLDING | TRANSITION_PHASE_SWAP_READY => self.contour(TRANSITION_PHASE_HOLDING, 1.0),

            // Only a paper reveal has a hole to close.
            TRANSITION_PHASE_REVEALING if self.mode == TRANSITION_MODE_REVEAL => self.close(cover_ms, now),
            _ => self.cover(cover_ms, now),
        }

        self.serial
    }

    // The new page is already live under the old one. No paper, no swap:
    // the single beat starts at once and ends the transition.
    fn reveal(&mut self, origin: (f32, f32), reveal_ms: f64, now: f64) -> u32 {
        self.serial = self.serial.wrapping_add(1).max(1);
        self.ready = false;

        self.next_origin = origin;
        self.reveal_ms = reveal_ms;

        self.contour(TRANSITION_PHASE_REVEALING, 0.0);
        self.mode = TRANSITION_MODE_THROUGH;
        self.beat(reveal_ms, now);

        self.serial
    }

    // Returns false when the beat is complete.
    fn advance(&mut self, now: f64) -> bool {
        let dt = self.step(now);

        if dt > STALL_MS { return false; }

        self.elapsed += if dt > MAX_STEP_MS { MAX_STEP_MS } else { dt };

        if !valid_clock(self.duration) || self.elapsed >= self.duration {
            return false;
        }

        let t = self.elapsed / self.duration;
        let closing = self.phase == TRANSITION_PHASE_COVERING && self.mode == TRANSITION_MODE_REVEAL;

        self.progress = if closing { self.closing_from * ease(1.0 - t) } else { ease(t) };
        true
    }

    fn tick(&mut self, now: f64) -> u32 {
        let phase = self.phase;

        if phase == TRANSITION_PHASE_SWAP_READY {
            return TRANSITION_ACTION_SWAP;
        }
        if phase != TRANSITION_PHASE_COVERING && phase != TRANSITION_PHASE_REVEALING {
            return TRANSITION_ACTION_NONE;
        }

        if self.advance(now) {
            return TRANSITION_ACTION_DRAW;
        }
        if phase == TRANSITION_PHASE_REVEALING {
            self.progress = 1.0;
            return self.retire();
        }

        self.contour(TRANSITION_PHASE_HOLDING, 1.0);

        if !self.ready {
            return TRANSITION_ACTION_DRAW;
        }

        self.phase = TRANSITION_PHASE_SWAP_READY;
        TRANSITION_ACTION_DRAW | TRANSITION_ACTION_SWAP
    }
}

engine_api! {
    fn transition_start(&mut self, origin_x: f32, origin_y: f32, cover_ms: f64, reveal_ms: f64, now_ms: f64) -> u32 {
        if self.stopped || self.hidden { return 0; }

        self.transition.start((coordinate(origin_x), coordinate(origin_y)), cover_ms, reveal_ms, now_ms)
    }
    fn transition_start_reveal(&mut self, origin_x: f32, origin_y: f32, reveal_ms: f64, now_ms: f64) -> u32 {
        if self.stopped || self.hidden { return 0; }
        self.transition.reveal((coordinate(origin_x), coordinate(origin_y)), reveal_ms, now_ms)
    }
    fn transition_mark_ready(&mut self, token: u32) -> u32 {
        let state = &mut self.transition;
        if !state.owns(token) { return TRANSITION_ACTION_NONE; }
        if state.phase == TRANSITION_PHASE_HOLDING {
            state.phase = TRANSITION_PHASE_SWAP_READY;
            return TRANSITION_ACTION_SWAP;
        }
        if state.phase == TRANSITION_PHASE_COVERING { state.ready = true; }
        TRANSITION_ACTION_NONE
    }
    fn transition_tick(&mut self, token: u32, now_ms: f64) -> u32 {
        if !self.transition.owns(token) { return TRANSITION_ACTION_NONE; }
        self.transition.tick(now_ms)
    }
    fn transition_commit_swap(&mut self, token: u32, now_ms: f64) -> u32 {
        // Hiding already retired the token, even if the swap was in flight.
        if self.hidden { return TRANSITION_ACTION_HIDE; }

        let state = &mut self.transition;

        if !state.owns(token) || state.phase != TRANSITION_PHASE_SWAP_READY { return TRANSITION_ACTION_NONE; }

        state.phase = TRANSITION_PHASE_REVEALING;
        state.mode = TRANSITION_MODE_REVEAL;
        state.progress = 0.0;
        state.beat(state.reveal_ms, now_ms);
        TRANSITION_ACTION_DRAW
    }
    fn transition_cancel(&mut self, token: u32) -> u32 {
        let state = &mut self.transition;
        if state.phase == TRANSITION_PHASE_IDLE || (token != 0 && token != state.serial) {
            return TRANSITION_ACTION_NONE;
        }
        state.retire()
    }
    fn transition_phase(&mut self) -> u32 { self.transition.phase }
    fn transition_progress(&mut self) -> f32 { self.transition.progress }
    fn transition_mode(&mut self) -> u32 { self.transition.mode }
    fn transition_origin_x(&mut self) -> f32 { self.transition.origin.0 }
    fn transition_origin_y(&mut self) -> f32 { self.transition.origin.1 }
    fn transition_seed(&mut self) -> u32 {
        let state = self.transition.contour_token.wrapping_mul(747796405).wrapping_add(2891336453);
        let word = ((state >> ((state >> 28) + 4)) ^ state).wrapping_mul(277803737);
        (word >> 22) ^ word
    }
    fn transition_token(&mut self) -> u32 {
        if self.transition.phase == TRANSITION_PHASE_IDLE { 0 } else { self.transition.serial }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DocumentEngine;
    use super::{
        TRANSITION_ACTION_DRAW as DRAW, TRANSITION_ACTION_HIDE as HIDE,
        TRANSITION_ACTION_NONE as NONE, TRANSITION_ACTION_SWAP as SWAP,
        TRANSITION_MODE_COVER as COVER, TRANSITION_MODE_REVEAL as REVEAL,
        TRANSITION_PHASE_COVERING as COVERING, TRANSITION_PHASE_HOLDING as HOLDING,
        TRANSITION_PHASE_IDLE as IDLE, TRANSITION_PHASE_REVEALING as REVEALING,
        TRANSITION_PHASE_SWAP_READY as SWAP_READY,
    };

    fn frame(e: &mut DocumentEngine) -> (u32, f32, f32, f32, u32) {
        let p = e.transition_progress();
        assert!((0.0..=1.0).contains(&p));
        (e.transition_mode(), p, e.transition_origin_x(), e.transition_origin_y(), e.transition_seed())
    }

    fn idle(e: &mut DocumentEngine, old: u32) {
        assert_eq!(e.transition_phase(), IDLE);
        assert_eq!(e.transition_token(), 0);
        assert_eq!(e.transition_tick(old, 10.0), NONE);
        assert_eq!(e.transition_mark_ready(old), NONE);
        assert_eq!(e.transition_commit_swap(old, 10.0), if e.hidden { HIDE } else { NONE });
        assert_eq!(e.transition_cancel(old), NONE);
    }

    fn reveal(e: &mut DocumentEngine) -> u32 {
        let token = e.transition_start(1.0, 2.0, 100.0, 200.0, 0.0);
        assert_eq!(e.transition_mark_ready(token), NONE);
        assert_eq!(e.transition_commit_swap(token, 0.0), NONE);
        assert_eq!(e.transition_tick(token, 99.0), DRAW);
        assert_eq!(e.transition_tick(token, 100.0), DRAW | SWAP);
        assert_eq!(e.transition_phase(), SWAP_READY);
        assert_eq!(e.transition_progress(), 1.0);
        assert_eq!(e.transition_tick(token, 400.0), SWAP);
        assert_eq!(e.transition_commit_swap(token, 500.0), DRAW);
        assert_eq!(e.transition_phase(), REVEALING);
        assert_eq!(e.transition_progress(), 0.0);
        assert_eq!(e.transition_tick(token, 600.0), DRAW);
        assert_eq!(e.transition_progress(), 0.5);
        token
    }

    #[test]
    fn cached_page_swaps_only_under_full_cover() {
        let mut e = DocumentEngine::new();
        let token = reveal(&mut e);
        assert_eq!(e.transition_commit_swap(token, 650.0), NONE);
        assert_eq!(e.transition_tick(token, 700.0), HIDE);
        assert_eq!(e.transition_progress(), 1.0);
        idle(&mut e, token);
    }

    #[test]
    fn new_cover_owner_keeps_the_contour_and_rejects_late_work() {
        let mut e = DocumentEngine::new();
        let old = e.transition_start(1.0, 2.0, 200.0, 10.0, 0.0);
        let seed = e.transition_seed();
        e.transition_mark_ready(old);
        assert_eq!(e.transition_tick(old, 100.0), DRAW);
        let token = e.transition_start(3.0, 4.0, 50.0, 200.0, 100.0);
        assert!(token > old);
        assert_eq!(e.transition_token(), token);
        assert_eq!(e.transition_phase(), COVERING);
        assert_eq!(e.transition_mark_ready(old), NONE);
        assert_eq!(e.transition_tick(old, 2000.0), NONE);
        assert_eq!(e.transition_cancel(old), NONE);
        assert_eq!(frame(&mut e), (COVER, 0.5, 1.0, 2.0, seed));
        for ms in 101..200 {
            let before = e.transition_progress();
            assert_eq!(e.transition_tick(token, ms as f64), DRAW);
            assert!(e.transition_progress() >= before);
            assert_eq!(e.transition_seed(), seed);
        }
        assert_eq!(e.transition_tick(token, 200.0), DRAW);
        assert_eq!(e.transition_phase(), HOLDING);
        let next = e.transition_seed();
        assert_ne!(next, seed);
        assert_eq!(frame(&mut e), (COVER, 1.0, 3.0, 4.0, next));
        assert_eq!(e.transition_tick(token, 5000.0), NONE);
        assert_eq!(e.transition_mark_ready(old), NONE);
        assert_eq!(e.transition_mark_ready(token), SWAP);
        assert_eq!(e.transition_commit_swap(old, 5000.0), NONE);
        assert_eq!(e.transition_commit_swap(token, 5000.0), DRAW);
        assert_eq!(e.transition_tick(token, 5100.0), DRAW);
        assert_eq!(e.transition_progress(), 0.5);
    }

    #[test]
    fn pending_swaps_and_holds_retarget_only_under_full_cover() {
        let mut e = DocumentEngine::new();
        let mut token = e.transition_start(0.0, 0.0, 0.0, 100.0, 0.0);
        e.transition_tick(token, 0.0);
        for x in [1.0, 2.0] {
            let old = token;
            let seed = e.transition_seed();
            token = e.transition_start(x, -x, 100.0, 100.0, 0.0);
            assert_ne!(seed, e.transition_seed());
            assert_eq!(e.transition_phase(), HOLDING);
            assert_eq!(frame(&mut e), (COVER, 1.0, x, -x, e.transition_seed()));
            assert_eq!(e.transition_tick(token, 10.0), NONE);
            assert_eq!(e.transition_commit_swap(old, 10.0), NONE);
            assert_eq!(e.transition_commit_swap(token, 10.0), NONE);
            assert_eq!(e.transition_mark_ready(token), SWAP);
            assert_eq!(e.transition_phase(), SWAP_READY);
        }
    }

    #[test]
    fn interrupted_reveal_closes_the_same_hole_before_retargeting() {
        let mut e = DocumentEngine::new();
        reveal(&mut e);
        let seed = e.transition_seed();
        let mut token = e.transition_start(5.0, 6.0, 200.0, 100.0, 600.0);
        assert_eq!(frame(&mut e), (REVEAL, 0.5, 1.0, 2.0, seed));
        for ms in 601..700 {
            let before = frame(&mut e);
            if ms == 650 {
                token = e.transition_start(7.0, 8.0, 200.0, 100.0, 650.0);
                assert_eq!(frame(&mut e), before);
            }
            assert_eq!(e.transition_tick(token, ms as f64), DRAW);
            let p = e.transition_progress();
            assert!(p > 0.0 && p <= before.1);
            assert_eq!(frame(&mut e), (REVEAL, p, 1.0, 2.0, seed));
        }
        assert_eq!(e.transition_tick(token, 700.0), DRAW);
        assert_eq!(e.transition_phase(), HOLDING);
        assert_ne!(seed, e.transition_seed());
        assert_eq!(frame(&mut e), (COVER, 1.0, 7.0, 8.0, e.transition_seed()));
    }

    #[test]
    fn clamp_hitches_but_finish_after_a_stall() {
        let mut e = DocumentEngine::new();
        let t = e.transition_start(0.0, 0.0, 400.0, 400.0, 2010.0);

        for (now, expected) in [(2010.0, 0.0), (2110.0, 0.15625), (3110.0, 0.5)] {
            assert_eq!(e.transition_tick(t, now), DRAW);
            assert_eq!(e.transition_progress(), expected);
        }
        assert_eq!(e.transition_tick(t, 4111.0), DRAW);
        assert_eq!(e.transition_phase(), HOLDING);
        assert_eq!(e.transition_mark_ready(t), SWAP);
        assert_eq!(e.transition_commit_swap(t, 4111.0), DRAW);
        assert_eq!(e.transition_tick(t, 5112.0), HIDE);
        idle(&mut e, t);
    }

    #[test]
    fn cancel_and_wrap_skip_zero() {
        let mut e = DocumentEngine::new();
        e.transition.serial = u32::MAX - 1;
        for expected in [u32::MAX, 1] {
            let t = e.transition_start(0.0, 0.0, 10.0, 10.0, 0.0);
            assert_eq!(t, expected);
            assert_eq!(e.transition_cancel(if t == 1 { 0 } else { t }), HIDE);
            idle(&mut e, t);
            assert_eq!(e.transition_cancel(0), NONE);
        }
    }

    fn stages() -> impl Iterator<Item = DocumentEngine> {
        [(COVERING, COVER), (HOLDING, COVER), (SWAP_READY, COVER),
         (REVEALING, REVEAL), (COVERING, REVEAL)].into_iter().map(|(phase, mode)| {
            let mut e = DocumentEngine::new();

            if mode == REVEAL {
                reveal(&mut e);
                if phase == COVERING { e.transition_start(3.0, 4.0, 200.0, 200.0, 600.0); }
            } else {
                let t = e.transition_start(1.0, 2.0, 200.0, 200.0, 0.0);
                e.transition_tick(t, 100.0);

                if phase != COVERING { e.transition_tick(t, 200.0); }
                if phase == SWAP_READY { e.transition_mark_ready(t); }
            }

            assert_eq!((e.transition_phase(), e.transition_mode()), (phase, mode));
            e
        })
    }

    #[test]
    fn interruptions_retire_the_owner_in_every_phase() {
        for event in [Event::Lost, Event::Stop, Event::Hide(true), Event::Hide(false), Event::Visibility(true)] {
            for mut e in stages() {
                let t = e.transition_token();

                match event {
                    Event::Lost => { e.on_device_lost(); }
                    Event::Stop => e.engine_stop(),
                    Event::Hide(persisted) => e.page_hide(persisted),
                    Event::Visibility(hidden) => e.visibility_changed(hidden),
                    _ => unreachable!(),
                }

                idle(&mut e, t);
                let next = e.transition_start(0.0, 0.0, 100.0, 100.0, 700.0);
                assert_eq!(next == 0, !matches!(event, Event::Lost | Event::Hide(false)));
                assert_ne!(next, t);
            }
        }
    }

    #[test]
    fn visibility_before_or_after_commit_never_resumes_the_reveal() {
        for committed in [false, true] {
            let mut e = DocumentEngine::new();
            let t = e.transition_start(1.0, 2.0, 100.0, 200.0, 0.0);
            e.transition_tick(t, 100.0);
            assert_eq!(e.transition_mark_ready(t), SWAP);

            if committed { assert_eq!(e.transition_commit_swap(t, 200.0), DRAW); }

            e.visibility_changed(true);
            assert_eq!(e.transition_commit_swap(t, 300.0), HIDE);
            e.visibility_changed(false);
            idle(&mut e, t);
        }
    }

    #[test]
    fn persisted_page_needs_both_show_and_visible_before_a_fresh_start() {
        for mut e in stages() {
            let old = e.transition_token();
            e.page_hide(true);
            e.visibility_changed(true);
            idle(&mut e, old);
            e.page_show();
            assert_eq!(e.transition_start(1.0, 2.0, 100.0, 200.0, 700.0), 0);
            e.visibility_changed(false);
            let t = e.transition_start(1.0, 2.0, 100.0, 200.0, 800.0);
            assert_ne!(t, old);
            assert_eq!(e.transition_tick(t, 900.0), DRAW);
            assert_eq!(e.transition_phase(), HOLDING);
        }
    }

    #[test]
    fn route_swaps_preserve_every_active_beat() {
        for mut e in stages() {
            let before = e.transition.clone();

            e.route_swap();
            assert_eq!(e.transition, before);
            assert!(e.route_swapped());
            assert_eq!(e.transition, before);
        }
    }

    const BAD_CLOCKS: [f64; 4] = [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -1.0];

    #[test]
    fn invalid_start_clock_ends_a_new_cover_an_inherited_cover_or_a_close() {
        for bad in BAD_CLOCKS {
            for mut e in stages().chain([DocumentEngine::new()]) {
                let t = e.transition_start(3.0, 4.0, 200.0, 100.0, bad);

                e.transition_tick(t, 0.0);
                assert_eq!(e.transition_phase(), HOLDING);
                assert_eq!(frame(&mut e), (COVER, 1.0, 3.0, 4.0, e.transition_seed()));
            }
        }
    }

    #[test]
    fn invalid_tick_clock_ends_each_moving_beat() {
        for bad in BAD_CLOCKS {
            for mut e in stages() {
                let t = e.transition_token();
                let phase = e.transition_phase();

                if phase == COVERING {
                    assert_eq!(e.transition_tick(t, bad), DRAW);
                    assert_eq!(e.transition_phase(), HOLDING);
                } else if phase == REVEALING {
                    assert_eq!(e.transition_tick(t, bad), HIDE);
                    idle(&mut e, t);
                }
            }
        }
    }

    #[test]
    fn invalid_commit_clock_ends_the_reveal_on_the_next_tick() {
        for bad in BAD_CLOCKS {
            let mut e = DocumentEngine::new();
            let t = e.transition_start(1.0, 2.0, 0.0, 200.0, 0.0);

            e.transition_tick(t, 0.0);
            e.transition_mark_ready(t);
            assert_eq!(e.transition_commit_swap(t, bad), DRAW);
            assert_eq!(e.transition_tick(t, 0.0), HIDE);
            idle(&mut e, t);
        }
    }

    #[test]
    fn a_spike_during_cover_does_not_delay_the_reveal() {
        let mut e = DocumentEngine::new();
        let t = e.transition_start(1.0, 2.0, 200.0, 200.0, 1000.0);

        assert_eq!(e.transition_tick(t, 1e12), DRAW);
        assert_eq!(e.transition_phase(), HOLDING);
        assert_eq!(e.transition_mark_ready(t), SWAP);
        assert_eq!(e.transition_commit_swap(t, 1050.0), DRAW);

        assert_eq!(e.transition_tick(t, 1150.0), DRAW);
        assert_eq!(e.transition_progress(), 0.5);
        assert_eq!(e.transition_tick(t, 1250.0), HIDE);
        idle(&mut e, t);
    }

    #[test]
    fn a_spike_at_start_reanchors_on_the_first_normal_tick() {
        let mut e = DocumentEngine::new();
        let t = e.transition_start(1.0, 2.0, 200.0, 200.0, 1e12);

        assert_eq!(e.transition_tick(t, 1000.0), DRAW);
        assert_eq!(e.transition_progress(), 0.0);
        assert_eq!(e.transition_tick(t, 1100.0), DRAW);
        assert_eq!(e.transition_progress(), 0.5);
        assert_eq!(e.transition_tick(t, 1200.0), DRAW);
        assert_eq!(e.transition_phase(), HOLDING);
    }

    #[test]
    fn a_backward_tick_adds_no_time_and_the_reveal_resumes_from_it() {
        let mut e = DocumentEngine::new();
        let t = reveal(&mut e);

        assert_eq!(e.transition_tick(t, 500.0), DRAW);
        assert_eq!(e.transition_progress(), 0.5);
        assert_eq!(e.transition_tick(t, 550.0), DRAW);
        assert_eq!(e.transition_progress(), 0.84375);
        assert_eq!(e.transition_tick(t, 600.0), HIDE);
        idle(&mut e, t);
    }

    #[test]
    fn a_fresh_cover_starts_its_own_clock_after_a_cancelled_spike() {
        let mut e = DocumentEngine::new();
        let old = e.transition_start(1.0, 2.0, 200.0, 200.0, 1e12);

        assert_eq!(e.transition_cancel(old), HIDE);

        let t = e.transition_start(3.0, 4.0, 200.0, 200.0, 3000.0);

        assert_eq!(e.transition_tick(t, 3100.0), DRAW);
        assert_eq!(e.transition_progress(), 0.5);
        assert_eq!(e.transition_tick(t, 3200.0), DRAW);
        assert_eq!(e.transition_phase(), HOLDING);
    }

    #[test]
    fn closing_reanchors_at_the_interruption() {
        let mut e = DocumentEngine::new();
        reveal(&mut e);
        let t = e.transition_start(5.0, 6.0, 200.0, 200.0, 0.0);

        assert_eq!(e.transition_tick(t, 50.0), DRAW);
        assert_eq!(e.transition_progress(), 0.25);
        assert_eq!(e.transition_tick(t, 100.0), DRAW);
        assert_eq!(e.transition_phase(), HOLDING);
    }

    #[test]
    fn unusable_durations_skip_cover_close_and_reveal() {
        for duration in BAD_CLOCKS.into_iter().chain([0.0]) {
            for closing in [false, true] {
                let mut e = DocumentEngine::new();

                if closing { reveal(&mut e); }

                let t = e.transition_start(3.0, 4.0, duration, duration, 600.0);
                assert_eq!(e.transition_tick(t, 600.0), DRAW);
                assert_eq!(frame(&mut e), (COVER, 1.0, 3.0, 4.0, e.transition_seed()));
                assert_eq!(e.transition_mark_ready(t), SWAP);
                assert_eq!(e.transition_commit_swap(t, 600.0), DRAW);
                assert_eq!(e.transition_tick(t, 600.0), HIDE);
                idle(&mut e, t);
            }
        }
    }

    #[test]
    fn nonfinite_coordinates_never_reach_the_initial_or_retargeted_contour() {
        for bad in [f32::INFINITY, f32::NEG_INFINITY, f32::NAN] {
            let mut e = DocumentEngine::new();
            let t = e.transition_start(bad, -7.0, 0.0, 200.0, 0.0);

            assert_eq!((e.transition_origin_x(), e.transition_origin_y()), (0.0, -7.0));
            e.transition_tick(t, 0.0);
            e.transition_mark_ready(t);
            e.transition_commit_swap(t, 0.0);
            e.transition_tick(t, 100.0);
            let next = e.transition_start(7.0, bad, 200.0, 200.0, 100.0);
            assert_eq!((e.transition_origin_x(), e.transition_origin_y()), (0.0, -7.0));
            e.transition_tick(next, 200.0);
            assert_eq!((e.transition_origin_x(), e.transition_origin_y()), (7.0, 0.0));
        }
    }

    fn random_event(e: &mut DocumentEngine, roll: u32) {
        match roll % 32 {
            0 if roll % 1024 == 0 => e.engine_stop(),
            0 => e.page_hide(true),
            1 => e.page_hide(false),
            2 => e.page_show(),
            3 => e.visibility_changed(true),
            4..=5 => e.visibility_changed(false),
            6 => { e.on_device_lost(); }
            _ => { e.route_swap(); e.route_swapped(); }
        }
    }

    fn random_step(e: &mut DocumentEngine, roll: u32, now: f64) {
        let t = e.transition_token();
        let origin = roll as f32;
        let now = match (roll >> 5) % 16 {
            0 => 1e12,
            1 => 0.0,
            _ => now,
        };

        match roll % 32 {
            0..=7 => random_event(e, roll),
            8 => { e.transition_cancel(t); }
            9..=14 => { e.transition_start(origin, -origin, 200.0, 300.0, now); }
            15..=18 => { e.transition_mark_ready(t); }
            19..=22 => { e.transition_commit_swap(t, now); }
            _ => { e.transition_tick(t, now); }
        }
    }

    fn check_owner_and_deadline(e: &mut DocumentEngine, now: f64) {
        let original = e.transition.clone();
        let stale = if original.serial <= 1 { u32::MAX } else { original.serial - 1 };

        assert_eq!(e.transition_mark_ready(stale), NONE);
        assert_eq!(e.transition_tick(stale, f64::NAN), NONE);
        assert_eq!(e.transition_commit_swap(stale, now), if e.hidden { HIDE } else { NONE });
        assert_eq!(e.transition_cancel(stale), NONE);
        assert_eq!(e.transition, original);

        let owner = e.transition_token();
        let expected = match original.phase {
            COVERING if original.ready => SWAP_READY,
            COVERING => HOLDING,
            REVEALING => IDLE,
            phase => phase,
        };

        // A spike can cost one tick before the longest beat advances for 300 ms.
        for i in 1..=4 { e.transition_tick(owner, now + i as f64 * 100.0); }

        assert_eq!(e.transition_phase(), expected);
        e.transition = original;
    }

    #[test]
    fn random_interleavings_preserve_ownership_coverage_and_beat_deadlines() {
        let mut e = DocumentEngine::new();
        let mut seed = 0x7a1c_ade5_u32;
        let mut now = 0.0;
        let mut saw_closing = false;

        for _ in 0..20_000 {
            if e.stopped { e = DocumentEngine::new(); }

            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            now += (seed % 101) as f64;
            let phase = e.transition_phase();
            let (mode, p, x, y, contour) = frame(&mut e);

            random_step(&mut e, seed >> 8, now);
            let next = e.transition_phase();
            let (m, q, a, b, seed_after) = frame(&mut e);

            if e.hidden || e.stopped { assert_eq!(next, IDLE); }
            if phase != IDLE && next == COVERING {
                saw_closing |= m == REVEAL;
                assert_eq!(m, mode);
                assert!(if mode == COVER { q >= p } else { q <= p });
            }
            if phase != IDLE && (x, y, contour) != (a, b, seed_after) {
                assert!(matches!(next, HOLDING | SWAP_READY));
                assert_eq!((m, q), (COVER, 1.0));
            }

            check_owner_and_deadline(&mut e, now);
        }

        assert!(saw_closing);
    }

    #[test]
    fn easing_is_bounded_and_monotone() {
        assert_eq!(ease(0.0), 0.0);
        assert_eq!(ease(1.0), 1.0);
        let mut last = 0.0;
        for i in 1..=100_000 {
            let p = ease(i as f64 / 100_000.0);
            assert!((last..=1.0).contains(&p));
            last = p;
        }
    }
}

#[cfg(test)]
mod through {
    use super::{
        TRANSITION_ACTION_DRAW as DRAW, TRANSITION_ACTION_HIDE as HIDE, TRANSITION_ACTION_NONE as NONE,
        TRANSITION_ACTION_SWAP as SWAP, TRANSITION_MODE_COVER as COVER, TRANSITION_MODE_THROUGH as THROUGH,
        TRANSITION_PHASE_COVERING as COVERING, TRANSITION_PHASE_HOLDING as HOLDING, TRANSITION_PHASE_IDLE as IDLE,
        TRANSITION_PHASE_REVEALING as REVEALING,
    };
    use crate::DocumentEngine;

    fn idle(e: &mut DocumentEngine, old: u32) {
        assert_eq!(e.transition_phase(), IDLE);
        assert_eq!(e.transition_token(), 0);
        assert_eq!(e.transition_tick(old, 1e6), NONE);
        assert_eq!(e.transition_cancel(old), NONE);
    }

    #[test]
    fn a_direct_reveal_is_one_monotone_beat_with_no_cover_and_no_swap() {
        let mut e = DocumentEngine::new();
        let t = e.transition_start_reveal(120.0, 80.0, 580.0, 1000.0);

        assert_ne!(t, 0);
        assert_eq!((e.transition_phase(), e.transition_mode(), e.transition_progress()), (REVEALING, THROUGH, 0.0));
        assert_eq!((e.transition_origin_x(), e.transition_origin_y()), (120.0, 80.0));
        assert_eq!(e.transition_token(), t);

        // The page under the burn is already live. Nothing waits for it.
        assert_eq!(e.transition_mark_ready(t), NONE);
        assert_eq!(e.transition_commit_swap(t, 1000.0), NONE);

        let seed = e.transition_seed();
        let mut last = 0.0;
        for ms in (1008..1580).step_by(8) {
            assert_eq!(e.transition_tick(t, f64::from(ms)), DRAW);
            let p = e.transition_progress();

            assert!(p >= last && p < 1.0, "{last} -> {p} at {ms}");
            assert_eq!((e.transition_phase(), e.transition_mode(), e.transition_seed()), (REVEALING, THROUGH, seed));
            last = p;
        }

        assert_eq!(e.transition_tick(t, 1290.0), DRAW); // a backward tick adds no time
        assert!(last > 0.99);
        assert_eq!(e.transition_tick(t, 1870.0), HIDE);
        assert_eq!(e.transition_progress(), 1.0);
        idle(&mut e, t);
    }

    #[test]
    fn half_the_beat_is_half_the_burn() {
        let mut e = DocumentEngine::new();
        let t = e.transition_start_reveal(0.0, 0.0, 400.0, 0.0);

        for (now, expected) in [(100.0, 0.15625), (200.0, 0.5), (300.0, 0.84375)] {
            assert_eq!(e.transition_tick(t, now), DRAW);
            assert_eq!(e.transition_progress(), expected);
        }
    }

    #[test]
    fn a_direct_reveal_takes_the_canvas_from_every_paper_phase() {
        for stage in 0..4 {
            let mut e = DocumentEngine::new();
            let old = e.transition_start(1.0, 2.0, 100.0, 100.0, 0.0);

            if stage >= 1 { e.transition_tick(old, 100.0); }
            if stage >= 2 { e.transition_mark_ready(old); }
            if stage >= 3 {
                e.transition_commit_swap(old, 100.0);
                e.transition_tick(old, 150.0);
            }

            let before = e.transition_seed();
            let t = e.transition_start_reveal(9.0, 8.0, 200.0, 150.0);

            assert!(t > old);
            assert_eq!((e.transition_phase(), e.transition_mode(), e.transition_progress()), (REVEALING, THROUGH, 0.0));
            assert_eq!((e.transition_origin_x(), e.transition_origin_y()), (9.0, 8.0));
            assert_ne!(e.transition_seed(), before);

            for stale in [e.transition_tick(old, 160.0), e.transition_mark_ready(old), e.transition_commit_swap(old, 160.0), e.transition_cancel(old)] {
                assert_eq!(stale, NONE);
            }
            assert_eq!(e.transition_tick(t, 250.0), DRAW);
            assert_eq!(e.transition_progress(), 0.5);
        }
    }

    #[test]
    fn a_second_direct_reveal_starts_again_from_its_own_origin() {
        let mut e = DocumentEngine::new();
        let old = e.transition_start_reveal(1.0, 2.0, 200.0, 0.0);
        e.transition_tick(old, 100.0);

        let t = e.transition_start_reveal(3.0, 4.0, 200.0, 100.0);
        assert_eq!((e.transition_progress(), e.transition_origin_x()), (0.0, 3.0));
        assert_eq!(e.transition_tick(old, 150.0), NONE);
        assert_eq!(e.transition_tick(t, 200.0), DRAW);
        assert_eq!(e.transition_progress(), 0.5);
        assert_eq!(e.transition_tick(t, 300.0), HIDE);
        idle(&mut e, t);
    }

    #[test]
    fn a_paper_cover_over_a_direct_reveal_starts_a_new_contour() {
        let mut e = DocumentEngine::new();
        let old = e.transition_start_reveal(1.0, 2.0, 200.0, 0.0);
        e.transition_tick(old, 100.0);
        let seed = e.transition_seed();

        // There is no hole in paper to close. The cover grows from nothing.
        let t = e.transition_start(5.0, 6.0, 100.0, 100.0, 100.0);
        assert_eq!((e.transition_phase(), e.transition_mode(), e.transition_progress()), (COVERING, COVER, 0.0));
        assert_eq!((e.transition_origin_x(), e.transition_origin_y()), (5.0, 6.0));
        assert_ne!(e.transition_seed(), seed);

        assert_eq!(e.transition_tick(old, 150.0), NONE);
        assert_eq!(e.transition_tick(t, 150.0), DRAW);
        assert_eq!(e.transition_progress(), 0.5);
        assert_eq!(e.transition_tick(t, 200.0), DRAW);
        assert_eq!(e.transition_phase(), HOLDING);
        assert_eq!(e.transition_mark_ready(t), SWAP);
    }

    #[test]
    fn interruptions_retire_a_direct_reveal_and_a_hidden_document_refuses_one() {
        for event in 0..5 {
            let mut e = DocumentEngine::new();
            let t = e.transition_start_reveal(1.0, 2.0, 200.0, 0.0);
            e.transition_tick(t, 50.0);

            match event {
                0 => { e.on_device_lost(); }
                1 => e.engine_stop(),
                2 => e.page_hide(true),
                3 => e.page_hide(false),
                _ => e.visibility_changed(true),
            }

            idle(&mut e, t);
            assert_eq!(e.transition_progress(), 0.15625);
            assert_eq!(e.transition_start_reveal(1.0, 2.0, 200.0, 60.0) == 0, matches!(event, 1 | 2 | 4));
        }

        // A route swap keeps the beat: the host mounts the new page inside one.
        let mut e = DocumentEngine::new();
        let t = e.transition_start_reveal(1.0, 2.0, 200.0, 0.0);
        e.route_swap();
        e.route_swapped();
        assert_eq!(e.transition_tick(t, 100.0), DRAW);
        assert_eq!(e.transition_progress(), 0.5);
    }

    #[test]
    fn bad_clocks_durations_and_coordinates_end_the_beat_without_a_trap() {
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -1.0] {
            let mut e = DocumentEngine::new();
            let t = e.transition_start_reveal(f32::NAN, f32::INFINITY, 200.0, bad);
            assert_eq!((e.transition_origin_x(), e.transition_origin_y()), (0.0, 0.0));
            assert_eq!(e.transition_tick(t, 0.0), HIDE);
            idle(&mut e, t);

            let t = e.transition_start_reveal(1.0, 2.0, bad, 0.0);
            assert_eq!(e.transition_tick(t, 0.0), HIDE);
            idle(&mut e, t);

            let t = e.transition_start_reveal(1.0, 2.0, 200.0, 0.0);
            assert_eq!(e.transition_tick(t, bad), HIDE);
            idle(&mut e, t);
        }

        let mut e = DocumentEngine::new();
        let t = e.transition_start_reveal(1.0, 2.0, 0.0, 0.0);
        assert_eq!(e.transition_tick(t, 0.0), HIDE);
    }

    #[test]
    fn a_hitch_is_clamped_and_a_stall_ends_the_beat() {
        let mut e = DocumentEngine::new();
        let t = e.transition_start_reveal(0.0, 0.0, 400.0, 2000.0);

        assert_eq!(e.transition_tick(t, 2900.0), DRAW); // 900 ms counts as 100 ms
        assert_eq!(e.transition_progress(), 0.15625);
        assert_eq!(e.transition_tick(t, 4000.0), HIDE); // a stall past 1 s
        idle(&mut e, t);
    }

    #[test]
    fn the_token_skips_zero_at_the_wrap() {
        let mut e = DocumentEngine::new();
        e.transition.serial = u32::MAX - 1;

        assert_eq!(e.transition_start_reveal(0.0, 0.0, 10.0, 0.0), u32::MAX);
        assert_eq!(e.transition_start_reveal(0.0, 0.0, 10.0, 0.0), 1);
    }
}
