const HOLD: u32 = 1;
const CLEAR: u32 = 2;
const DROP: u32 = 4;
const DETACH: u32 = 8;
const OPEN: u32 = 16;
const ACCEPT: u32 = 32;
const ATTACH: u32 = 64;
const RECOVER: u32 = 128;
const RETRY: u32 = 256;
const PAUSE: u32 = 512;
const RESUME: u32 = 1024;

#[derive(PartialEq)]
enum Device {
    Idle,
    Opening,
    Ready,
    Failed,
    Dead,
}

// A zero count parks a zone until the document hold expires. A disposing
// slot remains observable until the next page starts, but owns no handles.
#[derive(Clone, Copy)]
enum Zone {
    Empty,
    Active(u32),
    Parked,
    Disposing,
}

pub struct State {
    zones: [Zone; 16],
    clients: u32,
    device: Device,
    token: u32,
    hold: u32,
    serial: u32,
    hidden: bool,
    retried: bool,
}

impl State {
    pub const fn new() -> Self {
        Self {
            zones: [Zone::Empty; 16],
            clients: 0,
            device: Device::Idle,
            token: 1,
            hold: 0,
            serial: 0,
            hidden: false,
            retried: false,
        }
    }

    fn retire(&mut self, device: Device) -> u32 {
        self.device = device;
        self.token = self.token.wrapping_add(1);
        DROP
    }

    fn close(&mut self, device: Device) -> u32 {
        for zone in &mut self.zones {
            if !matches!(zone, Zone::Empty) {
                *zone = Zone::Disposing;
            }
        }

        self.clients = 0;
        self.hold = 0;
        self.hidden = false;
        self.retried = false;
        CLEAR | DETACH | self.retire(device)
    }

    fn recover(&mut self) -> u32 {
        if self.hidden || self.clients == 0 || self.device != Device::Failed {
            return 0;
        }
        self.device = Device::Idle;
        CLEAR | RECOVER
    }

    pub fn step(&mut self, op: u32, a: u32, _: u32, _: u32, _: u32) -> u32 {
        use Device::*;
        use Zone::*;
        match op {
            62 => self.token,
            63 => (self.device != Dead && self.token == a) as u32,
            64 => matches!(self.device, Failed | Dead) as u32,
            65 => (self.device == Dead) as u32,
            66 => match self.zones.get(a as usize) {
                Some(Active(_)) => 1,
                Some(Parked) => 2,
                Some(Disposing) => 3,
                _ => 0,
            },
            68 => self.hold,
            69 => (self.clients != 0 && !self.hidden) as u32,
            _ if self.device == Dead => 0,
            50 | 51 => self.membership(op, a),
            52 if self.hold != 0 && self.hold == a => self.close(Idle),
            53..=55 => self.boot(op, a),
            _ => self.visit(op, a),
        }
    }

    fn membership(&mut self, op: u32, id: u32) -> u32 {
        use Zone::*;

        let Some(zone) = self.zones.get_mut(id as usize) else {
            return 0;
        };

        if op == 50 {
            *zone = Active(if let Active(n) = *zone { n + 1 } else { 1 });
            self.clients += 1;

            if self.clients != 1 {
                return 0;
            }

            self.hold = 0;
            if self.device == Device::Failed {
                self.device = Device::Idle;
            }
            return CLEAR | ATTACH;
        }

        let Active(n) = *zone else { return 0 };
        *zone = if n == 1 { Parked } else { Active(n - 1) };
        self.clients -= 1;

        if self.clients != 0 {
            return 0;
        }

        self.serial = self.serial.wrapping_add(1).max(1);
        self.hold = self.serial;
        CLEAR | HOLD | (1500 << 16)
    }

    fn boot(&mut self, op: u32, a: u32) -> u32 {
        use Device::*;

        match op {
            53 if self.device == Idle && self.clients != 0 && !self.hidden => {
                self.device = Opening;
                OPEN
            }
            54 if self.token == a && self.device == Opening => {
                self.device = Ready;
                self.retried = false;
                ACCEPT | ATTACH
            }
            55 if self.token == a && matches!(self.device, Ready | Opening) => {
                let drop = self.retire(Failed);
                if self.clients == 0 || self.hidden || self.retried {
                    return drop;
                }
                self.retried = true;
                drop | RETRY | (250 << 16)
            }
            _ => 0,
        }
    }

    fn navigate(&mut self) -> u32 {
        self.retried = false;
        ATTACH | self.recover()
    }

    fn visit(&mut self, op: u32, a: u32) -> u32 {
        use Device::*;

        match op {
            56 => self.navigate(),
            58 => {
                self.hidden = false;
                RESUME | self.navigate()
            }
            57 if a == 0 => self.close(Dead),
            57 => {
                self.hidden = true;
                PAUSE
                    | if self.device == Opening {
                        self.retire(Failed)
                    } else {
                        0
                    }
            }
            59 => self.close(Dead),
            60 if self.device == Failed && !self.hidden => {
                self.device = Idle;
                CLEAR
            }
            61 if self.token == a => self.recover(),
            67 if self.device == Opening => self.retire(Failed),
            _ => 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    impl State {
        fn send(&mut self, op: u32, a: u32) -> u32 {
            self.step(op, a, 0, 0, 0)
        }
    }

    #[test]
    fn only_last_zone_starts_hold() {
        let mut p = State::new();
        p.send(50, 3);
        p.send(50, 0);
        assert_eq!(p.send(51, 3), 0);
        assert_eq!(p.send(66, 3), 2);
        assert_eq!(p.send(51, 0) >> 16, 1500);
        p.send(50, 3);
        assert_eq!(p.send(52, 1), 0);
        p.send(51, 3);
        assert_eq!(p.send(52, 1), 0);
        assert_ne!(p.send(52, 2) & DETACH, 0);
        assert_eq!(p.send(66, 3), 3);
        assert_eq!(p.send(63, 1), 0);
    }

    #[test]
    fn late_boot_cannot_publish_after_swap_or_stop() {
        let mut p = State::new();
        p.send(50, 0);
        assert_eq!(p.send(53, 0), OPEN);
        assert_eq!(p.send(67, 0), DROP);
        assert_ne!(p.send(56, 0) & RECOVER, 0);
        assert_eq!(p.send(53, 0), OPEN);
        assert_eq!(p.send(54, 1), 0);
        assert_ne!(p.send(54, 2) & ACCEPT, 0);
        assert_eq!(p.send(67, 0), 0);
        p.send(59, 0);
        assert_eq!(p.send(58, 0), 0);
        assert_eq!(p.send(53, 0), 0);
    }

    #[test]
    fn retry_is_bounded_and_show_rearms_loss() {
        let mut p = State::new();
        p.send(50, 0);
        p.send(53, 0);
        assert_eq!(p.send(55, 1) >> 16, 250);
        assert_ne!(p.send(61, 2) & RECOVER, 0);
        p.send(53, 0);
        assert_eq!(p.send(55, 2), DROP);
        p.send(57, 1);
        assert_eq!(p.send(61, 3), 0);
        assert_ne!(p.send(58, 0) & RECOVER, 0);
        p.send(53, 0);
        p.send(57, 0);
        assert_eq!(p.send(54, 3), 0);
    }
}
