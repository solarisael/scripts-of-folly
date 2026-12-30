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

#[derive(Default)]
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

    pub(crate) fn on_event(&mut self, event: Event) {
        match event {
            Event::Stop | Event::Lost | Event::Hide(false) => self.phase = TRANSITION_PHASE_IDLE,
            Event::Visibility(true) if self.phase == TRANSITION_PHASE_REVEALING => {
                self.progress = 1.0;
                self.phase = TRANSITION_PHASE_IDLE;
            }
            _ => {}
        }
    }

    fn beat(&mut self, duration: f64, now: f64) {
        self.duration = duration;
        self.last = now;
        self.elapsed = 0.0;
    }

    fn hold(&mut self) {
        self.phase = TRANSITION_PHASE_HOLDING;
        self.mode = TRANSITION_MODE_COVER;
        self.progress = 1.0;

        // Full paper hides the change of contour.
        self.origin = self.next_origin;
        self.contour_token = self.serial;
    }

    fn cover(&mut self, cover_ms: f64, now: f64) {
        self.phase = TRANSITION_PHASE_COVERING;
        self.mode = TRANSITION_MODE_COVER;
        self.progress = 0.0;

        self.origin = self.next_origin;
        self.contour_token = self.serial;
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
            // Continue the current beat, including its clock.
            TRANSITION_PHASE_COVERING => {}
            TRANSITION_PHASE_HOLDING | TRANSITION_PHASE_SWAP_READY => self.hold(),

            TRANSITION_PHASE_REVEALING => self.close(cover_ms, now),
            _ => self.cover(cover_ms, now),
        }

        self.serial
    }

    // Returns false when the beat is complete.
    fn advance(&mut self, now: f64) -> bool {
        let dt = now - self.last;
        let timed = now.is_finite() && self.last.is_finite() && dt <= STALL_MS;
        self.last = now;

        if !timed || !self.duration.is_finite() {
            return false;
        }

        self.elapsed += dt.clamp(0.0, MAX_STEP_MS);

        if self.elapsed >= self.duration {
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
            self.phase = TRANSITION_PHASE_IDLE;

            return TRANSITION_ACTION_HIDE;
        }

        self.hold();

        if !self.ready {
            return TRANSITION_ACTION_DRAW;
        }

        self.phase = TRANSITION_PHASE_SWAP_READY;
        TRANSITION_ACTION_DRAW | TRANSITION_ACTION_SWAP
    }
}

engine_api! {
    fn transition_start(&mut self, origin_x: f32, origin_y: f32, cover_ms: f64, reveal_ms: f64, now_ms: f64) -> u32 {
        if self.stopped { return 0; }
        self.transition.start((coordinate(origin_x), coordinate(origin_y)), cover_ms, reveal_ms, now_ms)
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
        state.phase = TRANSITION_PHASE_IDLE;
        TRANSITION_ACTION_HIDE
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
        assert_eq!(e.transition_commit_swap(old, 10.0), NONE);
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
        let t = e.transition_start(0.0, 0.0, 400.0, 400.0, 10.0);
        for (now, expected) in [(0.0, 0.0), (101.0, 0.15625), (1101.0, 0.5)] {
            assert_eq!(e.transition_tick(t, now), DRAW);
            assert_eq!(e.transition_progress(), expected);
        }
        assert_eq!(e.transition_tick(t, 2102.0), DRAW);
        assert_eq!(e.transition_phase(), HOLDING);
        assert_eq!(e.transition_mark_ready(t), SWAP);
        assert_eq!(e.transition_commit_swap(t, 2102.0), DRAW);
        assert_eq!(e.transition_tick(t, 3103.0), HIDE);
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

    #[test]
    fn lifecycle_invalidates_tokens_except_for_persisted_hides() {
        for event in [Event::Lost, Event::Hide(false), Event::Stop, Event::Visibility(true)] {
            let mut e = DocumentEngine::new();
            let t = reveal(&mut e);
            let before = frame(&mut e);
            e.page_hide(true);
            assert_eq!(e.transition_token(), t);
            assert_eq!(frame(&mut e), before);
            e.page_show();
            match event {
                Event::Lost => { e.on_device_lost(); }
                Event::Stop => e.engine_stop(),
                Event::Hide(false) => e.page_hide(false),
                Event::Visibility(true) => e.visibility_changed(true),
                _ => unreachable!(),
            }
            idle(&mut e, t);
            let next = e.transition_start(0.0, 0.0, 100.0, 100.0, 700.0);
            assert_eq!(next == 0, event == Event::Stop);
            assert_ne!(next, t);
        }
    }

    #[test]
    fn invalid_inputs_cannot_strand_a_beat() {
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, 0.0, -1.0] {
            for (duration, start, tick) in [(bad, 0.0, 0.0), (100.0, bad, 0.0), (100.0, 0.0, bad)] {
                if bad.is_finite() && duration != bad { continue; }
                let mut e = DocumentEngine::new();
                let t = e.transition_start(bad as f32, bad as f32, duration, duration, start);
                let xy = if bad.is_finite() { bad as f32 } else { 0.0 };
                assert_eq!(frame(&mut e), (COVER, 0.0, xy, xy, e.transition_seed()));
                assert_eq!(e.transition_tick(t, tick), DRAW);
                assert_eq!(e.transition_progress(), 1.0);
                assert_eq!(e.transition_mark_ready(t), SWAP);
                assert_eq!(e.transition_commit_swap(t, start), DRAW);
                assert_eq!(e.transition_tick(t, tick), HIDE);
                assert_eq!(e.transition_progress(), 1.0);
                idle(&mut e, t);
            }
        }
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
