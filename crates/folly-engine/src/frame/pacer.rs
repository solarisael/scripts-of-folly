use crate::MAX_CLOCK_MS;
use crate::math::sin_cos;
use alloc::vec::Vec;

const MAX_PACERS: usize = 64;
// A display tick can arrive a fraction early. Do not skip a whole refresh.
const TOLERANCE_MS: f64 = 0.25;
// A count of missed intervals is exact below this.
const MAX_MISSED: f64 = (1u64 << 52) as f64;

struct Pacer {
    id: u32,
    interval: f64,
    deadline: Option<f64>,
}

// One deadline per consumer. A consumer calls `pacer_due` in each display
// tick and draws only on `true`. The deadline advances in whole intervals,
// so a late tick does not move the cadence.
#[derive(Default)]
pub struct State {
    pacers: Vec<Pacer>,
    serial: u32,
}

impl State {
    pub fn clear(&mut self) {
        self.pacers.clear();
    }

    fn create(&mut self) -> u32 {
        if self.pacers.len() == MAX_PACERS {
            return 0;
        }
        let Some(id) = self.serial.checked_add(1) else { return 0 };

        self.serial = id;
        self.pacers.push(Pacer { id, interval: 0.0, deadline: None });
        id
    }

    fn due(&mut self, id: u32, now: f64, max_fps: f64, resizing: bool) -> bool {
        let Some(pacer) = self.pacers.iter_mut().find(|pacer| pacer.id == id) else { return false };
        let clock = (0.0..=MAX_CLOCK_MS).contains(&now);

        // A resize, a bad clock and a rate that is not positive all pause.
        // The first tick after the pause is due at once.
        match interval(max_fps) {
            Some(interval) if clock && !resizing => pacer.due(now, interval),
            _ => {
                pacer.deadline = None;
                false
            }
        }
    }
}

// An infinite rate follows the display: its interval is 0. A rate too small
// to have a finite interval pauses.
fn interval(max_fps: f64) -> Option<f64> {
    if max_fps.is_nan() || max_fps <= 0.0 {
        return None;
    }
    if max_fps.is_infinite() {
        return Some(0.0);
    }

    let interval = 1000.0 / max_fps;
    interval.is_finite().then_some(interval)
}

impl Pacer {
    fn due(&mut self, now: f64, interval: f64) -> bool {
        if interval != self.interval {
            self.interval = interval;
            self.deadline = None;
        }

        if interval == 0.0 {
            return true;
        }

        // An interval below the resolution of the clock cannot move a
        // deadline. Such a rate pauses.
        let next = now + interval;

        if next <= now {
            self.deadline = None;
            return false;
        }

        let deadline = match self.deadline {
            // The deadline is never more than one interval ahead of a clock
            // that moves forward. A clock that went back starts again.
            Some(deadline) if deadline - now <= interval + TOLERANCE_MS => deadline,
            _ => {
                self.deadline = Some(next);
                return true;
            }
        };

        if now + TOLERANCE_MS < deadline {
            return false;
        }

        // The cast truncates the small negative of an early tick to 0.
        let steps = (now - deadline) / interval;
        let after = deadline + (steps as u64 as f64 + 1.0) * interval;

        // The deadline is after `now` when a due tick returns. A count that
        // is not exact, or a sum that rounds back to `now`, starts again.
        self.deadline = Some(if steps < MAX_MISSED && after > now { after } else { next });

        true
    }
}

engine_api! {
    fn pacer_create(&mut self) -> u32 {
        if self.stopped { 0 } else { self.frame.pacer.create() }
    }
    fn pacer_due(&mut self, id: u32, now_ms: f64, max_fps: f64, resizing: bool) -> bool {
        self.frame.pacer.due(id, now_ms, max_fps, resizing)
    }
    fn pacer_reset(&mut self, id: u32) -> () {
        if let Some(pacer) = self.frame.pacer.pacers.iter_mut().find(|pacer| pacer.id == id) {
            pacer.deadline = None;
        }
    }
    fn pacer_remove(&mut self, id: u32) -> bool {
        let pacers = &mut self.frame.pacer.pacers;
        let Some(i) = pacers.iter().position(|pacer| pacer.id == id) else { return false };

        pacers.swap_remove(i);
        true
    }
}

pure_api! {
    // The phase of one breath: 0 at each multiple of the period, 1 at the
    // half period. It has no state, so all consumers of one clock agree.
    // Reduced motion and bad input hold the calm middle.
    fn breath_tick(now_ms: f64, period_ms: f64, reduced_motion: bool) -> f32 {
        if reduced_motion || !now_ms.is_finite() || now_ms < 0.0 || !period_ms.is_finite() || period_ms <= 0.0 {
            return 0.5;
        }

        let turn = (now_ms % period_ms) / period_ms;
        let (_, cos) = sin_cos((turn * core::f64::consts::TAU) as f32);
        (0.5 - 0.5 * cos).clamp(0.0, 1.0)
    }

    // 1 inside the near radius, 0 beyond the far radius, smooth between.
    fn breath_resonance(distance: f32, near_radius: f32, far_radius: f32) -> f32 {
        if distance.is_nan() || !near_radius.is_finite() || !far_radius.is_finite() || far_radius < near_radius {
            return 0.0;
        }

        let d = distance.abs();
        if d <= near_radius { return 1.0; }
        if d >= far_radius { return 0.0; }

        let t = (far_radius - d) / (far_radius - near_radius);
        t * t * (3.0 - 2.0 * t)
    }
}

#[cfg(test)]
mod tests {
    use crate::DocumentEngine;

    fn draws(e: &mut DocumentEngine, id: u32, fps: f64, step: f64, from: f64, ticks: u32) -> u32 {
        (0..ticks).filter(|i| e.pacer_due(id, from + f64::from(*i) * step, fps, false)).count() as u32
    }

    #[test]
    fn a_cap_holds_its_cadence_on_displays_of_any_rate() {
        // One second of ticks. The first tick is always due.
        for (hz, fps, expected) in [(240.0, 60.0, 60), (240.0, 30.0, 30), (144.0, 60.0, 60), (60.0, 60.0, 60), (60.0, 24.0, 24)] {
            let mut e = DocumentEngine::new();
            let id = e.pacer_create();
            let count = draws(&mut e, id, fps, 1000.0 / hz, 5.0, hz as u32);

            assert!(count.abs_diff(expected) <= 1, "{hz} Hz capped at {fps}: {count}");
        }
    }

    #[test]
    fn a_cap_above_the_display_and_an_infinite_cap_draw_every_tick() {
        let mut e = DocumentEngine::new();
        let id = e.pacer_create();

        assert_eq!(draws(&mut e, id, f64::INFINITY, 1000.0 / 144.0, 0.0, 144), 144);
        assert_eq!(draws(&mut e, id, 240.0, 1000.0 / 60.0, 2000.0, 60), 60);
    }

    #[test]
    fn a_late_tick_does_not_shift_the_cadence() {
        let mut e = DocumentEngine::new();
        let id = e.pacer_create();

        assert!(e.pacer_due(id, 0.0, 10.0, false));
        assert!(!e.pacer_due(id, 99.0, 10.0, false));
        assert!(e.pacer_due(id, 99.9, 10.0, false)); // within the tolerance
        assert!(e.pacer_due(id, 460.0, 10.0, false)); // 3 intervals late
        assert!(!e.pacer_due(id, 480.0, 10.0, false));
        assert!(e.pacer_due(id, 500.0, 10.0, false)); // still on the 100 ms grid
    }

    #[test]
    fn a_resize_pauses_and_the_next_tick_is_due() {
        let mut e = DocumentEngine::new();
        let id = e.pacer_create();

        assert!(e.pacer_due(id, 0.0, 10.0, false));
        for now in [100.0, 200.0, 300.0] {
            assert!(!e.pacer_due(id, now, 10.0, true));
        }
        assert!(e.pacer_due(id, 301.0, 10.0, false));
        assert!(!e.pacer_due(id, 350.0, 10.0, false));
    }

    #[test]
    fn a_new_rate_a_reset_and_a_backward_clock_start_again() {
        let mut e = DocumentEngine::new();
        let id = e.pacer_create();

        assert!(e.pacer_due(id, 1000.0, 10.0, false));
        assert!(!e.pacer_due(id, 1010.0, 10.0, false));
        assert!(e.pacer_due(id, 1011.0, 20.0, false));
        assert!(!e.pacer_due(id, 1020.0, 20.0, false));

        e.pacer_reset(id);
        assert!(e.pacer_due(id, 1021.0, 20.0, false));
        assert!(e.pacer_due(id, 5.0, 20.0, false));
        assert!(!e.pacer_due(id, 30.0, 20.0, false));
        assert!(e.pacer_due(id, 55.0, 20.0, false));
    }

    #[test]
    fn bad_input_pauses_and_never_corrupts_the_pacer() {
        let mut e = DocumentEngine::new();
        let id = e.pacer_create();

        for (now, fps) in [(f64::NAN, 60.0), (f64::INFINITY, 60.0), (-1.0, 60.0), (0.0, f64::NAN), (0.0, 0.0), (0.0, -30.0)] {
            assert!(!e.pacer_due(id, now, fps, false));
        }
        assert!(e.pacer_due(id, 0.0, 60.0, false));
        assert!(!e.pacer_due(0, 0.0, 60.0, false));
        assert!(!e.pacer_due(id + 1, 0.0, 60.0, false));
    }

    #[test]
    fn a_clock_or_a_rate_out_of_range_pauses() {
        let mut e = DocumentEngine::new();
        let id = e.pacer_create();
        let max = super::MAX_CLOCK_MS;

        // Above the limit a clock cannot count milliseconds: a cap held
        // before the limit, and then every tick was due.
        assert!(e.pacer_due(id, max - 1000.0, 10.0, false));
        assert!(!e.pacer_due(id, max - 1000.0, 10.0, false));
        for now in [max + 2.0, 1e300, f64::MAX] {
            assert!(!e.pacer_due(id, now, 10.0, false), "{now}");
            assert!(!e.pacer_due(id, now, 10.0, false), "{now}");
        }

        // 1000 / fps is infinite.
        for fps in [5e-324, 1e-306] {
            assert!(!e.pacer_due(id, 0.0, fps, false), "{fps}");
        }
        // A very small rate with a finite interval draws once.
        assert!(e.pacer_due(id, 0.0, 1e-300, false));
        assert!(!e.pacer_due(id, max, 1e-300, false));

        // The interval is below the resolution of the clock at `max`.
        assert!(e.pacer_due(id, 0.0, 4000.0, false));
        assert!(!e.pacer_due(id, max, 4000.0, false));
        assert!(!e.pacer_due(id, max, 4000.0, false));
        assert_eq!(e.frame.pacer.pacers[0].deadline, None);
        assert!(e.pacer_due(id, 1.0, 4000.0, false));
    }

    #[test]
    fn the_deadline_is_after_the_clock_on_every_due_tick() {
        let max = super::MAX_CLOCK_MS;

        // (rate, first tick, late tick). The late tick misses more intervals
        // than a u64 can count, or lands where a sum rounds back to the clock.
        for (fps, first, late) in [
            (1e7, 0.0, 1e12),
            (1e12, 0.0, 1e6),
            (1e300, 0.0, 1e-290),
            (1000.0 / 0.6, max - 9.0, max - 8.0),
            (1000.0 / 0.6, max - 9.0, max),
            (60.0, 0.0, max),
            (1e-3, 0.0, max),
        ] {
            let mut e = DocumentEngine::new();
            let id = e.pacer_create();

            assert!(e.pacer_due(id, first, fps, false), "{fps} {first}");
            assert!(e.frame.pacer.pacers[0].deadline.is_some_and(|deadline| deadline > first), "{fps} {first}");

            assert!(e.pacer_due(id, late, fps, false), "{fps} {late}");
            assert!(e.frame.pacer.pacers[0].deadline.is_some_and(|deadline| deadline > late), "{fps} {late}");
        }

        // A cap still holds after a tick that missed 1e15 intervals.
        let mut e = DocumentEngine::new();
        let id = e.pacer_create();

        assert!(e.pacer_due(id, 0.0, 1000.0, false));
        assert!(e.pacer_due(id, 1e15, 1000.0, false));
        assert!(!e.pacer_due(id, 1e15, 1000.0, false));
        assert!(!e.pacer_due(id, 1e15 + 0.5, 1000.0, false));
        assert!(e.pacer_due(id, 1e15 + 1.0, 1000.0, false));
    }

    #[test]
    fn pacers_are_independent_bounded_and_never_reuse_an_id() {
        let mut e = DocumentEngine::new();
        let a = e.pacer_create();
        let b = e.pacer_create();

        assert!(a != 0 && b > a);
        assert!(e.pacer_due(a, 0.0, 10.0, false));
        assert!(e.pacer_due(b, 50.0, 10.0, false));
        assert!(e.pacer_due(a, 100.0, 10.0, false));
        assert!(!e.pacer_due(b, 100.0, 10.0, false));

        assert!(e.pacer_remove(a));
        assert!(!e.pacer_remove(a));
        assert!(!e.pacer_due(a, 500.0, 10.0, false));

        let mut last = b;
        while e.pacer_create() != 0 { last += 1; }
        assert_eq!(last - b, super::MAX_PACERS as u32 - 1);
        assert!(e.pacer_remove(b));
        assert_eq!(e.pacer_create(), last + 1);

        e.engine_stop();
        assert!(!e.pacer_due(last, 900.0, 10.0, false));
        assert_eq!(e.pacer_create(), 0);
    }

    #[test]
    fn a_breath_is_smooth_periodic_and_calm_under_reduced_motion() {
        let mut e = DocumentEngine::new();

        assert_eq!(e.breath_tick(0.0, 4000.0, false), 0.0);
        assert!((e.breath_tick(1000.0, 4000.0, false) - 0.5).abs() < 1e-6);
        assert!((e.breath_tick(2000.0, 4000.0, false) - 1.0).abs() < 1e-6);
        assert!((e.breath_tick(3000.0, 4000.0, false) - 0.5).abs() < 1e-6);

        let mut last = e.breath_tick(0.0, 4000.0, false);
        for ms in 1..=8000 {
            let now = f64::from(ms);
            let phase = e.breath_tick(now, 4000.0, false);

            assert!((0.0..=1.0).contains(&phase));
            assert!((phase - last).abs() < 0.001, "step at {ms}");
            assert_eq!(phase, e.breath_tick(now + 4000.0 * 1e6, 4000.0, false));
            assert_eq!(e.breath_tick(now, 4000.0, true), 0.5);
            last = phase;
        }

        for (now, period) in [(f64::NAN, 4000.0), (-1.0, 4000.0), (f64::INFINITY, 4000.0), (1.0, 0.0), (1.0, -5.0), (1.0, f64::NAN), (1.0, f64::INFINITY)] {
            assert_eq!(e.breath_tick(now, period, false), 0.5);
        }
    }

    #[test]
    fn resonance_falls_smoothly_from_the_near_radius_to_the_far_radius() {
        let mut e = DocumentEngine::new();

        assert_eq!(e.breath_resonance(0.0, 100.0, 500.0), 1.0);
        assert_eq!(e.breath_resonance(100.0, 100.0, 500.0), 1.0);
        assert_eq!(e.breath_resonance(-100.0, 100.0, 500.0), 1.0);
        assert_eq!(e.breath_resonance(300.0, 100.0, 500.0), 0.5);
        assert_eq!(e.breath_resonance(500.0, 100.0, 500.0), 0.0);
        assert_eq!(e.breath_resonance(f32::INFINITY, 100.0, 500.0), 0.0);

        let mut last = 1.0;
        for d in 100..=500 {
            let value = e.breath_resonance(d as f32, 100.0, 500.0);
            assert!(value <= last && last - value < 0.005);
            last = value;
        }

        assert_eq!(e.breath_resonance(10.0, 50.0, 50.0), 1.0);
        assert_eq!(e.breath_resonance(60.0, 50.0, 50.0), 0.0);
        for (d, near, far) in [(f32::NAN, 1.0, 2.0), (1.0, f32::NAN, 2.0), (1.0, 1.0, f32::INFINITY), (1.0, 5.0, 2.0)] {
            assert_eq!(e.breath_resonance(d, near, far), 0.0);
        }
    }
}
