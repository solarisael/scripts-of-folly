use crate::Event;

mod pacer;

pub const FRAME_ACTION_NONE: u32 = 0;
pub const FRAME_ACTION_TICK: u32 = 1;
pub const FRAME_ACTION_TIMER: u32 = 2;
pub const FRAME_ACTION_DRAW: u32 = 4;
pub const FRAME_ACTION_FINISHED: u32 = 8;
pub const FRAME_ACTION_AGAIN: u32 = 16;
pub const FRAME_ACTION_CLEAR_TIMER: u32 = 32;
pub const FRAME_ACTION_CANCEL_TICK: u32 = 64;
pub const FRAME_ACTION_CLEAR_CAPTURES: u32 = 128;
pub const FRAME_ACTION_RELEASE: u32 = 256;
pub const FRAME_ACTION_INVALID: u32 = 512;

pub const FRAME_STATE_CLEAN: u32 = 0;
pub const FRAME_STATE_VISIBILITY: u32 = 1;
pub const FRAME_STATE_DIRTY: u32 = 2;

const DEFAULT_REFRESH_MS: f64 = 1000.0 / 60.0;
const TICK_TOLERANCE_MS: f64 = 1.0;
const MAX_TIMEOUT_MS: f64 = i32::MAX as f64;
const SAMPLE_COUNT: usize = 9;

struct Refresh {
    probe: Option<f64>,
    samples: [f64; SAMPLE_COUNT],
    count: usize,
    cursor: usize,
    period: f64,
}

impl Refresh {
    fn new() -> Self {
        Self {
            probe: None,
            samples: [0.0; SAMPLE_COUNT],
            count: 0,
            cursor: 0,
            period: DEFAULT_REFRESH_MS,
        }
    }

    // A probe spans adjacent rAF timestamps, even when rendering takes several ticks.
    fn sample(&mut self, now: f64) {
        let Some(start) = self.probe.take() else {
            return;
        };

        let delta = now - start;

        // Exclude duplicate ticks and background suspensions (10–1000 Hz).
        if !(1.0..=100.0).contains(&delta) {
            return;
        }

        let Some(sample) = self.samples.get_mut(self.cursor) else {
            return;
        };

        *sample = delta;
        self.cursor = (self.cursor + 1) % SAMPLE_COUNT;
        self.count = (self.count + 1).min(SAMPLE_COUNT);

        if let Some(median) = self.median() {
            self.period = median;
        }
    }

    // Sort a copy so the next sample still replaces the oldest one.
    fn median(&self) -> Option<f64> {
        let mut ordered = self.samples;
        let window = ordered.get_mut(..self.count)?;

        window.sort_unstable_by(f64::total_cmp);

        let lower = window.get(self.count.checked_sub(1)? / 2)?;
        let upper = window.get(self.count / 2)?;
        Some((lower + upper) / 2.0)
    }
}

struct Draw {
    timestamp: f64,
    period: f64,
    valid: bool,
    motion: bool,
    submitted: bool,
    requested: bool,
}

enum Phase {
    Idle,
    Waiting { delay: f64 },
    Queued,
    Drawing(Draw),
}

pub struct State {
    phase: Phase,
    draw_generation: u32,
    timer_generation: u32,
    pending: u32,
    text: u32,
    continuous: bool,
    previous: Option<f64>,
    elapsed: f64,
    gap: f64,
    period: f64,
    refresh: Refresh,
    pacer: pacer::State,
}

fn next_generation(current: u32) -> u32 {
    current.wrapping_add(1).max(1)
}

fn valid_time(value: f64) -> bool {
    value.is_finite() && value >= 0.0
}

impl State {
    pub fn new() -> Self {
        Self {
            phase: Phase::Idle,
            draw_generation: 0,
            timer_generation: 0,
            pending: FRAME_ACTION_NONE,
            text: FRAME_STATE_DIRTY,
            continuous: false,
            previous: None,
            elapsed: 0.0,
            gap: 0.0,
            period: DEFAULT_REFRESH_MS,
            refresh: Refresh::new(),
            pacer: pacer::State::default(),
        }
    }

    pub fn drawing(&self) -> bool {
        matches!(self.phase, Phase::Drawing(_))
    }

    fn live(&self, token: u32) -> bool {
        self.draw_generation == token && matches!(&self.phase, Phase::Drawing(draw) if draw.valid)
    }

    fn remaining(&self, now: f64, period: f64) -> f64 {
        self.previous
            .map_or(0.0, |prev| (period - (now - prev).max(0.0)).max(0.0))
    }

    fn queue(&mut self) -> u32 {
        self.phase = Phase::Queued;
        FRAME_ACTION_TICK
    }

    fn schedule(&mut self, now: f64, period: f64) -> u32 {
        if !valid_time(now) || !valid_time(period) {
            return FRAME_ACTION_INVALID;
        }

        match &mut self.phase {
            Phase::Drawing(draw) => {
                draw.requested = true;
                return FRAME_ACTION_NONE;
            }
            Phase::Waiting { .. } | Phase::Queued => return FRAME_ACTION_NONE,
            Phase::Idle => {}
        }

        // Wake one refresh early. Only the actual display tick can authorize a draw.
        let delay = self.remaining(now, period) - self.refresh.period;

        if delay <= TICK_TOLERANCE_MS {
            return self.queue();
        }

        self.timer_generation = next_generation(self.timer_generation);
        self.phase = Phase::Waiting {
            delay: delay.min(MAX_TIMEOUT_MS),
        };

        FRAME_ACTION_TIMER
    }

    fn cancel_timer(&mut self) -> u32 {
        if !matches!(self.phase, Phase::Waiting { .. }) {
            return FRAME_ACTION_NONE;
        }

        self.timer_generation = next_generation(self.timer_generation);
        self.phase = Phase::Idle;
        FRAME_ACTION_CLEAR_TIMER
    }

    fn begin(&mut self, now: f64, period: f64) -> u32 {
        if !matches!(self.phase, Phase::Queued) {
            return FRAME_ACTION_NONE;
        }

        self.phase = Phase::Idle;

        if !valid_time(now) || !valid_time(period) {
            return FRAME_ACTION_INVALID;
        }

        if self.remaining(now, period) > TICK_TOLERANCE_MS {
            return self.schedule(now, period);
        }

        self.draw_generation = next_generation(self.draw_generation);
        self.phase = Phase::Drawing(Draw {
            timestamp: now,
            period,
            valid: true,
            motion: true,
            submitted: false,
            requested: false,
        });

        FRAME_ACTION_DRAW
    }

    fn submit(&mut self, token: u32, still: bool, again: bool) -> u32 {
        let Phase::Drawing(draw) = &mut self.phase else {
            return FRAME_ACTION_NONE;
        };

        if token != self.draw_generation || !draw.valid || draw.submitted {
            return FRAME_ACTION_NONE;
        }

        draw.submitted = true;
        let now = draw.timestamp;
        let prev = self.previous.unwrap_or(now);

        self.gap = if self.continuous && !still {
            (now - prev).max(0.0)
        } else {
            0.0
        };

        self.elapsed = if still {
            0.0
        } else {
            (self.elapsed + self.gap).min(f64::MAX)
        };
        self.previous = Some(prev.max(now));

        if draw.period != 0.0 {
            self.period = draw.period;
            return FRAME_ACTION_NONE;
        }

        self.period = self.refresh.period;

        if !again {
            return FRAME_ACTION_NONE;
        }

        self.refresh.probe = Some(now);
        FRAME_ACTION_TICK
    }

    fn finish(&mut self, token: u32, again: bool) -> u32 {
        let Phase::Drawing(draw) = &self.phase else {
            return FRAME_ACTION_NONE;
        };

        if self.draw_generation != token {
            return FRAME_ACTION_NONE;
        }

        self.continuous = draw.requested || (draw.valid && again);
        self.phase = Phase::Idle;

        if self.continuous {
            return FRAME_ACTION_FINISHED | FRAME_ACTION_AGAIN;
        }

        if self.refresh.probe.take().is_some() {
            return FRAME_ACTION_FINISHED | FRAME_ACTION_CANCEL_TICK;
        }

        FRAME_ACTION_FINISHED
    }

    fn reset(&mut self, motion: bool) -> u32 {
        if motion {
            if let Phase::Drawing(draw) = &mut self.phase {
                draw.motion = false;
            }
            self.elapsed = 0.0;
        }

        self.previous = None;
        self.gap = 0.0;
        let actions = self.cancel_timer();

        if actions == FRAME_ACTION_NONE {
            return actions;
        }

        actions | self.queue()
    }

    fn stop(&mut self, release: bool) -> u32 {
        let actions = FRAME_ACTION_CANCEL_TICK | self.cancel_timer();

        self.previous = None;
        self.gap = 0.0;
        self.continuous = false;

        self.refresh.probe = None;
        self.text = FRAME_STATE_DIRTY;

        // Hide and swap fence the output but must drain a shared renderer. A
        // released device may never complete, so its token loses ownership now.
        if release {
            self.elapsed = 0.0;
            self.phase = Phase::Idle;
            return actions | FRAME_ACTION_RELEASE | FRAME_ACTION_CLEAR_CAPTURES;
        }

        if let Phase::Drawing(draw) = &mut self.phase {
            draw.valid = false;
            draw.requested = false;
        } else {
            self.phase = Phase::Idle;
        }

        actions
    }

    pub fn transition(&mut self, event: Event) {
        let actions = match event {
            Event::Swap => self.stop(false) | FRAME_ACTION_CLEAR_CAPTURES,
            Event::Hide(true) | Event::Visibility(true) => self.stop(false),
            Event::Hide(false) | Event::Stop | Event::Lost => self.stop(true),
            Event::Swapped | Event::Show | Event::Visibility(false) => FRAME_ACTION_NONE,
        };

        self.pending |= actions;

        if event == Event::Stop {
            self.pacer.clear();
        }
    }
}

engine_api! {
    fn frame_available(&mut self) -> bool {
        !self.stopped && !self.hidden && !self.swapping
    }
    fn frame_take_actions(&mut self) -> u32 {
        core::mem::take(&mut self.frame.pending)
    }
    fn frame_schedule(&mut self, now: f64, period: f64) -> u32 {
        if self.frame_available() { self.frame.schedule(now, period) } else { FRAME_ACTION_NONE }
    }
    fn frame_needs_tick(&mut self) -> bool {
        matches!(self.frame.phase, Phase::Queued) || self.frame.refresh.probe.is_some()
    }
    fn frame_timer(&mut self) -> u32 {
        if matches!(self.frame.phase, Phase::Waiting { .. }) { self.frame.timer_generation } else { 0 }
    }
    fn frame_delay(&mut self) -> f64 {
        match self.frame.phase {
            Phase::Waiting { delay } => delay,
            _ => 0.0,
        }
    }
    fn frame_timer_fired(&mut self, token: u32) -> u32 {
        if token != 0 && token == self.frame_timer() { self.frame.queue() } else { FRAME_ACTION_NONE }
    }
    fn frame_sample(&mut self, now: f64) -> () {
        self.frame.refresh.sample(now);
    }
    fn frame_begin(&mut self, now: f64, period: f64) -> u32 {
        if self.frame_available() { self.frame.begin(now, period) } else { FRAME_ACTION_NONE }
    }
    fn frame_token(&mut self) -> u32 {
        if self.frame.drawing() { self.frame.draw_generation } else { 0 }
    }
    fn frame_submit(&mut self, token: u32, still: bool, again: bool) -> u32 {
        self.frame.submit(token, still, again)
    }
    fn frame_period(&mut self) -> f64 { self.frame.period }
    fn frame_gap(&mut self) -> f64 { self.frame.gap }
    fn frame_elapsed(&mut self) -> f64 { self.frame.elapsed }
    fn frame_take_text(&mut self) -> u32 {
        core::mem::replace(&mut self.frame.text, FRAME_STATE_CLEAN)
    }
    fn frame_check_visibility(&mut self) -> () {
        self.frame.text = self.frame.text.max(FRAME_STATE_VISIBILITY);
    }
    fn frame_invalidate(&mut self) -> () {
        self.frame.text = FRAME_STATE_DIRTY;
        if self.frame_available() && let Phase::Drawing(draw) = &mut self.frame.phase {
            draw.requested = true;
        }
    }
    fn frame_live(&mut self, token: u32) -> bool { self.frame.live(token) }
    fn frame_text_live(&mut self, token: u32) -> bool {
        self.frame.live(token) && matches!(&self.frame.phase, Phase::Drawing(draw) if draw.motion)
    }
    fn frame_finish(&mut self, token: u32, again: bool) -> u32 {
        self.frame.finish(token, again)
    }
    fn frame_reset_clock(&mut self) -> u32 { self.frame.reset(false) }
    fn frame_reset_motion(&mut self) -> u32 { self.frame.reset(true) }
    fn frame_stop(&mut self, release: bool) -> u32 { self.frame.stop(release) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DocumentEngine;

    fn draw(engine: &mut DocumentEngine, now: f64, period: f64) -> u32 {
        assert_eq!(engine.frame_schedule(now, period), FRAME_ACTION_TICK);
        assert_eq!(engine.frame_begin(now, period), FRAME_ACTION_DRAW);
        engine.frame_token()
    }

    #[test]
    fn invalid_tick_releases_the_queue_for_rescheduling() {
        let mut engine = DocumentEngine::new();
        for (now, period) in [(f64::NAN, 50.0), (1.0, f64::INFINITY)] {
            assert_eq!(engine.frame_schedule(0.0, 50.0), FRAME_ACTION_TICK);
            assert_eq!(engine.frame_begin(now, period), FRAME_ACTION_INVALID);
        }
        draw(&mut engine, 2.0, 50.0);
    }

    #[test]
    fn reset_during_capture_revokes_timer_and_draws_on_current_tick() {
        let mut engine = DocumentEngine::new();
        let token = draw(&mut engine, 0.0, 50.0);
        engine.frame_submit(token, true, false);
        engine.frame_finish(token, false);
        assert_eq!(engine.frame_schedule(1.0, 50.0), FRAME_ACTION_TIMER);
        let timer = engine.frame_timer();
        assert_eq!(
            engine.frame_reset_clock(),
            FRAME_ACTION_CLEAR_TIMER | FRAME_ACTION_TICK
        );
        engine.frame_invalidate();
        assert_eq!(engine.frame_begin(2.0, 50.0), FRAME_ACTION_DRAW);
        assert_eq!(engine.frame_timer_fired(timer), FRAME_ACTION_NONE);
        assert_eq!(engine.frame_take_text(), FRAME_STATE_DIRTY);
    }

    fn wait_for_next_frame(engine: &mut DocumentEngine, now: f64) -> u32 {
        let token = draw(engine, now, 50.0);
        engine.frame_submit(token, false, true);
        engine.frame_finish(token, true);
        assert_eq!(engine.frame_schedule(now + 1.0, 50.0), FRAME_ACTION_TIMER);
        engine.frame_timer()
    }

    #[test]
    fn cancellation_revokes_waiters_even_across_immediate_restart() {
        let mut engine = DocumentEngine::new();
        let timer = wait_for_next_frame(&mut engine, 0.0);

        engine.route_swap();
        assert_ne!(engine.frame_take_actions() & FRAME_ACTION_CLEAR_TIMER, 0);
        assert_eq!(engine.frame_timer(), 0);
        assert_ne!(engine.frame.timer_generation, timer);
        assert_eq!(engine.frame_schedule(2.0, 50.0), FRAME_ACTION_NONE);

        engine.route_swapped();
        let replacement = wait_for_next_frame(&mut engine, 2.0);
        assert_eq!(engine.frame_timer_fired(timer), FRAME_ACTION_NONE);
        assert_eq!(engine.frame_timer(), replacement);
        assert_ne!(engine.frame_stop(false) & FRAME_ACTION_CLEAR_TIMER, 0);
    }

    #[test]
    fn lifecycle_interruptions_cancel_the_pacing_timer() {
        let mut engine = DocumentEngine::new();
        let timer = wait_for_next_frame(&mut engine, 0.0);

        engine.page_hide(true);
        assert_ne!(engine.frame_take_actions() & FRAME_ACTION_CLEAR_TIMER, 0);
        assert_eq!(engine.frame_timer_fired(timer), FRAME_ACTION_NONE);
        assert_eq!(engine.frame_schedule(1.0, 50.0), FRAME_ACTION_NONE);

        engine.page_show();
        wait_for_next_frame(&mut engine, 2.0);
        engine.visibility_changed(true);
        assert_ne!(engine.frame_take_actions() & FRAME_ACTION_CLEAR_TIMER, 0);
        assert_eq!(engine.frame_schedule(3.0, 50.0), FRAME_ACTION_NONE);

        engine.visibility_changed(false);
        wait_for_next_frame(&mut engine, 4.0);
        engine.on_device_lost();
        assert_ne!(engine.frame_take_actions() & FRAME_ACTION_CLEAR_TIMER, 0);

        let last = wait_for_next_frame(&mut engine, 6.0);
        engine.engine_stop();
        assert_ne!(engine.frame_take_actions() & FRAME_ACTION_CLEAR_TIMER, 0);
        assert_eq!(engine.frame_timer_fired(last), FRAME_ACTION_NONE);
        assert_eq!(engine.frame_schedule(7.0, 50.0), FRAME_ACTION_NONE);
    }

    #[test]
    fn swaps_drain_but_loss_releases_and_late_finish_is_inert() {
        let mut engine = DocumentEngine::new();
        let old = draw(&mut engine, 0.0, 0.0);
        engine.route_swap();
        assert!(!engine.frame_live(old));
        assert!(engine.frame.drawing());
        engine.route_swapped();
        engine.on_device_lost();
        let current = draw(&mut engine, 1.0, 0.0);
        assert_eq!(engine.frame_finish(old, true), FRAME_ACTION_NONE);
        assert!(engine.frame_live(current));
        engine.frame_invalidate();
        assert_eq!(
            engine.frame_finish(current, false),
            FRAME_ACTION_FINISHED | FRAME_ACTION_AGAIN
        );
    }

    #[test]
    fn motion_is_monotonic_across_backward_ticks_and_zero_for_stills() {
        let mut engine = DocumentEngine::new();
        for (now, still, gap, elapsed) in [
            (5_000_000.0, false, 0.0, 0.0),
            (5_000_016.5, false, 16.5, 16.5),
            (5_000_016.499, false, 0.0, 16.5),
            (5_000_032.0, false, 15.5, 32.0),
            (5_000_048.0, true, 0.0, 0.0),
        ] {
            let token = draw(&mut engine, now, 0.0);
            engine.frame_submit(token, still, true);
            assert_eq!(engine.frame_gap(), gap);
            assert_eq!(engine.frame_elapsed(), elapsed);
            engine.frame_finish(token, true);
        }
    }

    #[test]
    fn refresh_uses_raf_pairs_not_completion_time_or_the_fastest_outlier() {
        let mut engine = DocumentEngine::new();
        let mut now = 0.0;
        for delta in [8.0, 8.0, 2.0, 8.0, 30.0, f64::NAN, -1.0] {
            let token = draw(&mut engine, now, 0.0);
            assert_eq!(engine.frame_submit(token, false, true), FRAME_ACTION_TICK);
            engine.frame_sample(now + delta);
            engine.frame_finish(token, true);
            now += 48.0;
        }
        let token = draw(&mut engine, now, 0.0);
        engine.frame_submit(token, false, false);
        assert_eq!(engine.frame_period(), 8.0);
        assert!(!engine.frame_needs_tick());
    }
}
