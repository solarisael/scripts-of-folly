// Zero epoch denotes a visit-scoped request. Tokens 0 and 1 are reserved
// for no work and retirement. Native requests can outlive their slot.
pub struct State {
    epoch: u32,
    serial: u32,
    stopped: bool,
    recovery: u32,
    posted: bool,
    opening: u32,
    scope: u32,
    frame: u32,
    cutoff: u32,
}

// Each independent loader family carries an opaque session word. Keeping
// these in the host handle table avoids a fixed cap on loaders per document.
const READY: u32 = 1 << 31;
const PUBLISHED: u32 = 1 << 30;
const CLOSED: u32 = 1 << 29;
const LIVE: u32 = 1 << 15;
const WAITING: u32 = LIVE - 1;

impl State {
    pub const fn new() -> Self {
        Self {
            epoch: 1,
            serial: 1,
            stopped: false,
            recovery: 0,
            posted: false,
            opening: 0,
            scope: 0,
            frame: 0,
            cutoff: 0,
        }
    }

    fn token(&mut self) -> u32 {
        self.serial = self.serial.wrapping_add(1).max(2);
        self.serial
    }

    fn current(&self, epoch: u32) -> bool {
        epoch == 0 || epoch == self.epoch
    }

    pub fn step(&mut self, op: u32, a: u32, b: u32, c: u32, d: u32) -> u32 {
        match op {
            4..=7 => self.admit(op, a, b, c),
            12..=17 => self.frames(op, a, b),
            20..=27 => self.session(op, a, b, c, d),
            _ => self.visit(op, a),
        }
    }

    fn visit(&mut self, op: u32, a: u32) -> u32 {
        match op {
            1 if !self.stopped => {
                self.epoch = self.epoch.wrapping_add(1).max(1);
                self.recovery = 0;
                if self.scope != 0 {
                    self.opening = 0;
                }
                self.epoch
            }
            2 => self.epoch,
            3 if !self.stopped => {
                self.stopped = true;
                self.opening = 0;
                self.posted = false;
                1
            }
            8 if !self.stopped => {
                self.recovery = self.token();
                self.recovery
            }
            9 if a == 0 || self.recovery == a => {
                self.recovery = 0;
                0
            }
            10 => (!self.stopped && self.recovery == 0) as u32,
            11 => self.stopped as u32,
            18 => 100, // Device recovery delay in milliseconds.
            _ => 0,
        }
    }

    fn admit(&mut self, op: u32, a: u32, b: u32, c: u32) -> u32 {
        match op {
            6 | 7 if a != 0 && a == self.opening && (op == 7 || b == self.scope) => {
                self.opening = 0;
                1
            }
            4 if !self.stopped && !self.posted && (a != 0 || (b != 0 && self.opening == 0)) => {
                self.posted = true;
                1
            }
            5 if self.posted => {
                self.posted = false;
                if a != 0 {
                    return 1;
                }
                if c == 0 || self.opening != 0 || !self.current(b) {
                    return 0;
                }
                self.scope = b;
                self.opening = self.token();
                self.opening
            }
            _ => 0,
        }
    }

    // Never use a recycled browser request id as a tick token.
    fn frames(&mut self, op: u32, a: u32, b: u32) -> u32 {
        match op {
            17 => self.token(),
            12 if self.frame == 0 => {
                self.frame = self.token();
                self.frame
            }
            13 if self.frame != 0 && a == self.frame => {
                self.frame = 0;
                self.cutoff = self.serial;
                1
            }
            14 if a.wrapping_sub(self.cutoff) as i32 > 0 => 0,
            14 if self.current(b) => 1,
            14 => 2,
            15 if a == 0 && self.frame != 0 => {
                self.frame = 0;
                1
            }
            16 => self.current(a) as u32,
            _ => 0,
        }
    }

    // Join, device ready, refuse, publish, release, close. b is the
    // caller epoch; c,d are the issued and still-registered tokens.
    fn session(&self, op: u32, a: u32, b: u32, c: u32, d: u32) -> u32 {
        if a == CLOSED {
            return match op {
                24 | 25 => CLOSED,
                26 => 1,
                _ => 0,
            };
        }
        match op {
            20 if a & WAITING != WAITING => a + 1,
            21 => a | READY,
            22 if a & WAITING != 0 => {
                if a & (PUBLISHED | WAITING) == 1 {
                    CLOSED
                } else {
                    a - 1
                }
            }
            23 if self.can_publish(a, b, c, d) => (a - 1 + LIVE) | PUBLISHED,
            24 if a & (CLOSED - LIVE) != 0 => a - LIVE,
            25 => CLOSED,
            27 => (a & READY != 0) as u32,
            _ => 0,
        }
    }

    fn can_publish(&self, session: u32, epoch: u32, ticket: u32, registered: u32) -> bool {
        session & READY != 0
            && session & WAITING != 0
            && !self.stopped
            && self.current(epoch)
            && ticket != 0
            && ticket == registered
            && session & (CLOSED - LIVE) != CLOSED - LIVE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn draining_cannot_free_the_winner() {
        let mut s = State::new();
        assert_eq!(s.step(4, 0, 1, 0, 0), 1);
        let late = s.step(5, 0, 1, 1, 0);
        assert_eq!(s.step(1, 0, 0, 0, 0), 2);
        s.step(4, 0, 1, 0, 0);
        let winner = s.step(5, 0, 2, 1, 0);
        assert_eq!(s.step(6, late, 1, 0, 0), 0);
        assert_eq!(s.step(6, winner, 1, 0, 0), 0);
        assert_eq!(s.step(6, winner, 2, 0, 0), 1);
    }

    #[test]
    fn stale_recovery_does_not_rearm_a_second_loss_or_stop() {
        let mut s = State::new();
        let first = s.step(8, 0, 0, 0, 0);
        s.step(1, 0, 0, 0, 0);
        assert_eq!(s.step(10, 0, 0, 0, 0), 1);
        let second = s.step(8, 0, 0, 0, 0);
        s.step(9, first, 0, 0, 0);
        assert_eq!(s.step(10, 0, 0, 0, 0), 0);
        s.step(3, 0, 0, 0, 0);
        s.step(9, second, 0, 0, 0);
        assert_eq!(s.step(10, 0, 0, 0, 0), 0);
    }

    #[test]
    fn published_session_survives_zero_clients() {
        let mut s = State::new();
        let session = s.step(21, 2, 0, 0, 0);
        s.step(1, 0, 0, 0, 0);
        assert_eq!(s.step(23, session, 1, 3, 3), 0);
        let persistent = s.step(22, session, 0, 0, 0);
        let live = s.step(23, persistent, 0, 4, 4);
        assert_eq!(s.step(24, live, 0, 0, 0), READY | PUBLISHED);
        assert_eq!(s.step(22, READY | 1, 0, 0, 0), CLOSED);
    }
}
