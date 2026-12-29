// Low handle byte selects the slot; high bytes invalidate callbacks after reuse.
const WAITING: u8 = 0;
const OPENING: u8 = 1;
const LIVE: u8 = 2;
const NATIVE: u8 = 3;
const DISPOSED: u8 = 4;

const OPEN: u32 = 1;
const CLOSE: u32 = 2;
const WAKE: u32 = 4;
const REFIT: u32 = 8;
const LEAVE: u32 = 16;
const CANCEL_LEAVE: u32 = 32;
const SETTLE: u32 = 64;
const DISCARD: u32 = 128;
const DEFER: u32 = 256;
const RESTYLE: u32 = 512;

#[derive(Clone, Copy)]
struct Window {
    id: u32,
    token: u32,
    phase: u8,
    near: bool,
    hidden: bool,
    swapping: bool,
    leaving: bool,
    dirty: bool,
    deferred: bool,
}

impl Window {
    const FREE: Self = Self {
        id: 0,
        token: 0,
        phase: DISPOSED,
        near: false,
        hidden: false,
        swapping: false,
        leaving: false,
        dirty: false,
        deferred: false,
    };

    fn close(&mut self, next: u8) -> u32 {
        self.phase = next;
        self.deferred = false;
        self.leaving = false;

        CLOSE
    }

    fn refit(&mut self, drawing: bool) -> u32 {
        self.deferred = drawing;
        if drawing { DEFER } else { REFIT }
    }

    fn sync(&mut self, wanted: bool, forced: bool, display: bool) -> u32 {
        if self.phase == WAITING && wanted {
            return self.begin();
        }
        if self.phase != LIVE {
            return 0;
        }

        if forced {
            return self.close(WAITING);
        }
        if !wanted && self.leaving {
            return 0;
        }

        self.leaving = !wanted;
        if self.leaving {
            return LEAVE;
        }

        CANCEL_LEAVE | if display { RESTYLE } else { WAKE }
    }

    fn begin(&mut self) -> u32 {
        self.token = self.token.wrapping_add(1);
        self.phase = OPENING;
        self.dirty = false;

        OPEN
    }

    fn event(&mut self, op: u32, env: u32, token: u32, misfit: u32) -> u32 {
        match op {
            201 | 202 => self.near = op == 201,
            212 => {
                self.swapping = true;
                return self.close(WAITING);
            }
            213 => return self.close(DISPOSED),
            214 => return self.phase as u32,
            215 => return self.token,
            216 => {
                self.hidden = true;
                return self.close(WAITING);
            }
            217 => self.hidden = false,
            219 => self.swapping = false,
            _ => {}
        }

        let wanted = self.near && env & 3 == 1 && !self.hidden && !self.swapping;
        let drawing = env & 4 != 0;

        if (204..=207).contains(&op) {
            return self.completion(op, wanted, token, drawing, misfit);
        }
        if self.phase == OPENING && !wanted {
            return self.close(WAITING);
        }

        match op {
            208 | 209 | 218 if self.phase == OPENING => {
                self.dirty = true;
                0
            }
            201..=203 | 217..=219 => self.sync(wanted, env & 2 != 0, op == 218),
            208 if self.phase == LIVE => SETTLE,
            209 if self.phase == LIVE => self.refit(drawing),
            210 if self.deferred => self.refit(drawing),
            211 if self.leaving => self.close(WAITING),
            _ => 0,
        }
    }

    fn commit(&mut self, drawing: bool, misfit: u32) -> u32 {
        self.phase = LIVE;

        if self.dirty || misfit != 0 {
            self.refit(drawing)
        } else {
            0
        }
    }

    fn completion(&mut self, op: u32, wanted: bool, token: u32, drawing: bool, misfit: u32) -> u32 {
        let opening = self.phase == OPENING;

        if token != self.token || !matches!(self.phase, OPENING | LIVE) {
            return if op == 205 { DISCARD } else { 0 };
        }

        match op {
            204 => (opening && wanted) as u32,
            207 => wanted as u32,
            205 if !opening => DISCARD,
            205 if !wanted => self.close(WAITING) | DISCARD,
            205 => self.commit(drawing, misfit),
            206 => self.close(if wanted { NATIVE } else { WAITING }),
            _ => 0,
        }
    }
}

pub struct State([Window; 256]);

impl State {
    pub const fn new() -> Self {
        Self([Window::FREE; 256])
    }

    pub fn step(&mut self, op: u32, a: u32, b: u32, c: u32, d: u32) -> u32 {
        if op == 200 {
            for (index, w) in self.0.iter_mut().enumerate() {
                if w.phase == DISPOSED {
                    let id = (w.id & !255).wrapping_add(256).max(256) | index as u32;
                    *w = Window {
                        id,
                        phase: WAITING,
                        ..Window::FREE
                    };
                    return id;
                }
            }
            return 0;
        }
        if op == 220 {
            return 450;
        } // Offscreen grace, ms
        if op == 221 {
            return 120;
        } // Settle, ms

        let w = &mut self.0[a as u8 as usize];
        if w.id != a || w.phase == DISPOSED {
            return match op {
                205 => DISCARD,
                214 => DISPOSED as u32,
                _ => 0,
            };
        }

        w.event(op, b, c, d)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aborted_open_cannot_commit_or_fail_a_replacement() {
        let mut s = State::new();
        let id = s.step(200, 0, 0, 0, 0);
        for (op, env, resume) in [(203, 0, 203), (218, 3, 218), (212, 1, 219), (216, 1, 217)] {
            s.step(201, id, 1, 0, 0);
            let t = s.step(215, id, 0, 0, 0);
            assert_eq!(s.step(op, id, env, 0, 0), CLOSE);
            assert_eq!(s.step(resume, id, 1, 0, 0), OPEN);
            assert_eq!(s.step(205, id, 1, t, 0), DISCARD);
            assert_eq!(s.step(206, id, 1, t, 0), 0);
            assert_eq!(s.step(214, id, 0, 0, 0), OPENING as u32);
        }
        s.step(213, id, 0, 0, 0);
        let next = s.step(200, 0, 0, 0, 0);
        s.step(201, next, 1, 0, 0);
        assert_eq!(s.step(205, id, 1, 1, 0), DISCARD);
    }

    #[test]
    fn drawn_coalesces_refits_and_leave_can_be_cancelled() {
        let mut s = State::new();
        let id = s.step(200, 0, 0, 0, 0);
        let mut event = |op, env| s.step(op, id, env, 1, 0);
        event(201, 1);
        event(208, 1);
        assert_eq!(event(205, 5), DEFER);
        assert_eq!(event(209, 5), DEFER);
        assert_eq!(event(210, 1), REFIT);
        assert_eq!(event(210, 1), 0);
        assert_eq!(event(202, 1), LEAVE);
        assert_eq!(event(201, 1), CANCEL_LEAVE | WAKE);
        assert_eq!(event(211, 1), 0);
        event(209, 5);
        event(212, 1);
        assert_eq!(event(210, 1), 0);
    }
}
