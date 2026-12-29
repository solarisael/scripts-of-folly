// Browser timestamps and periods cross the ABI in wrapping microseconds.
const TICK: u32 = 1;
const TIMER: u32 = 2;
const DRAW: u32 = 4;
const FINISHED: u32 = 8;
const AGAIN: u32 = 16;
const CLEAR_TIMER: u32 = 32;
const REFRESH: u32 = 16_667;

#[derive(PartialEq)]
enum Phase {
    Idle,
    Waiting,
    Queued,
    Drawing,
}
use Phase::*;

pub struct State {
    phase: Phase,
    token: u32,
    timer: u32,
    delay: u32,
    valid: bool,
    motion: bool,
    requested: bool,
    text: u32,
    continuous: bool,
    previous: Option<u32>,
    elapsed: u64,
    gap: u32,
    period: u32,
    probe: Option<u32>,
    samples: [u32; 60],
    cursor: usize,
}

impl State {
    pub const fn new() -> Self {
        Self {
            phase: Idle,
            token: 0,
            timer: 0,
            delay: 0,
            valid: false,
            motion: false,
            requested: false,
            text: 2,
            continuous: false,
            previous: None,
            elapsed: 0,
            gap: 0,
            period: 0,
            probe: None,
            samples: [u32::MAX; 60],
            cursor: 0,
        }
    }

    fn remaining(&self, now: u32, period: u32) -> u32 {
        self.previous
            .map_or(0, |t| period.saturating_sub(now.wrapping_sub(t)))
    }

    fn queue(&mut self) -> u32 {
        self.phase = Queued;
        TICK
    }

    fn schedule(&mut self, now: u32, period: u32) -> u32 {
        if self.phase == Drawing {
            self.requested = true;
        }
        if self.phase != Idle {
            return 0;
        }

        // Wake one refresh early and check the deadline again on the actual tick.
        self.delay = self.remaining(now, period).saturating_sub(REFRESH);
        if self.delay > 1000 {
            self.phase = Waiting;
            self.timer = self.timer.wrapping_add(1);
            TIMER
        } else {
            self.queue()
        }
    }

    fn submit(&mut self, now: u32, period: u32, flags: u32, again: bool) -> u32 {
        let delta = match self.previous {
            Some(t) if self.continuous => now.wrapping_sub(t),
            _ => 0,
        };
        self.gap = if flags == 1 { 0 } else { delta };
        if flags & 1 != 0 {
            self.elapsed = 0;
        } else {
            self.elapsed = self.elapsed.wrapping_add(delta as u64);
        }

        self.previous = Some(now);
        self.period = period;

        if period == 0 {
            let min = self.samples.iter().copied().min().unwrap_or(u32::MAX);
            self.period = if min == u32::MAX { REFRESH } else { min };

            if again {
                self.probe = Some(now);
                return TICK;
            }
        }
        0
    }

    fn begin(&mut self, now: u32, period: u32) -> u32 {
        if self.remaining(now, period) > 1000 {
            return TICK;
        }

        self.phase = Drawing;
        self.token = self.token.wrapping_add(1);

        self.valid = true;
        self.motion = true;
        self.requested = false;

        DRAW
    }

    fn reset(&mut self, motion: bool) -> u32 {
        if motion {
            self.motion = false;
            self.elapsed = 0;
        }

        self.previous = None;
        if self.phase == Waiting {
            CLEAR_TIMER | self.queue()
        } else {
            0
        }
    }

    fn stop(&mut self, release: bool, swap: bool) {
        self.previous = None;
        self.probe = None;

        self.valid = false;
        self.continuous = false;
        self.requested = false;

        // Hidden pages and swaps fence the output but must drain the submission.
        if self.phase != Drawing || release {
            self.phase = Idle;
        }
        if swap || release {
            self.text = 2;
        }
        if release {
            self.elapsed = 0;
        }
    }

    fn finish(&mut self, token: u32, again: bool) -> u32 {
        if self.phase != Drawing || self.token != token {
            return 0;
        }

        self.phase = Idle;
        self.continuous = self.requested || (self.valid && again);
        self.valid = false;

        FINISHED | if self.continuous { AGAIN } else { 0 }
    }

    pub fn step(&mut self, op: u32, a: u32, b: u32, c: u32, d: u32) -> u32 {
        match op {
            100 => return (self.phase == Drawing) as u32,
            101 => {
                let action = if c != 0 { self.schedule(a, b) } else { 0 };
                return action | (d & TICK);
            }
            102 if self.phase == Waiting && a == self.timer => return self.queue(),
            // Re-read the phase after invoking captures: reset, stop or swap may have run.
            103 if self.phase == Queued => return self.begin(a, b),
            104 => return self.reset(false),
            105 => {
                self.text = 2;
                self.requested |= self.phase == Drawing;
            }

            106 => self.stop(a != 0, false),
            107 => return self.token,
            108 => return self.finish(a, b != 0),
            109 => self.stop(false, true),
            _ => return self.clock(op, a, b, c, d),
        }
        0
    }

    fn clock(&mut self, op: u32, a: u32, b: u32, c: u32, d: u32) -> u32 {
        match op {
            110 if self.valid => return self.submit(a, b, c, d != 0),
            111 => return self.period,
            112 => return self.gap,
            113 => return (self.elapsed / 1000) as u32,
            114 => return core::mem::take(&mut self.text),
            115 => self.text = self.text.max(1),
            116 => return self.reset(true),

            121 => self.sample(a),
            _ => return self.check(op, a, b, c, d),
        }

        0
    }

    fn sample(&mut self, now: u32) {
        if let Some(start) = self.probe.take() {
            let delta = now.wrapping_sub(start);
            if delta > 2000 && delta < 100_000 {
                self.samples[self.cursor] = delta;
                self.cursor = (self.cursor + 1) % self.samples.len();
            }
        }
    }

    fn check(&self, op: u32, a: u32, b: u32, c: u32, d: u32) -> u32 {
        match op {
            117 | 118 => (self.valid && self.token == a && (op == 117 || self.motion)) as u32,
            119 => self.timer,
            120 => self.delay,
            122 => (a == b && c == d) as u32,
            _ => 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reset_during_capture_revokes_timer_and_draws_on_current_tick() {
        let mut s = State::new();
        let mut send = |op, a, b| s.step(op, a, b, 1, 0);
        assert_eq!(send(101, 0, 50000), TICK);
        assert_eq!(send(103, 0, 50000), DRAW);
        send(110, 0, 50000);
        send(108, 1, 0);
        assert_eq!(send(101, 1, 50000), TIMER);
        let timer = send(119, 0, 0);
        assert_eq!(send(104, 0, 0), CLEAR_TIMER | TICK);
        send(105, 0, 0);
        assert_eq!(send(103, 2, 50000), DRAW);
        assert_eq!(send(102, timer, 0), 0);
        assert_eq!(send(114, 0, 0), 2);
    }

    #[test]
    fn swaps_drain_but_loss_releases_and_late_finish_is_inert() {
        let mut s = State::new();
        let mut send = |op, a| s.step(op, a, 0, 1, 0);
        send(101, 0);
        send(103, 0);
        let old = send(107, 0);
        send(109, 0);
        assert_eq!(send(117, old), 0);
        assert_eq!(send(100, 0), 1);
        send(106, 1);
        send(101, 0);
        send(103, 1);
        assert_eq!(send(108, old), 0);
        assert_eq!(send(100, 0), 1);
        send(105, 0);
        let current = send(107, 0);
        assert_eq!(send(108, current), FINISHED | AGAIN);
    }
}
