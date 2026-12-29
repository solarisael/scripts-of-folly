use super::DocumentEngine;

impl DocumentEngine {
    fn send(&mut self, op: u32, a: u32) -> u32 {
        self.step(op, a, 0, 0, 0)
    }

    fn navigate(&mut self, window: u32) {
        let old = self.send(2, 0);

        assert_eq!(self.send(1, 0), old + 1);
        self.send(67, 0);
        self.send(109, 0);
        self.send(212, window);
        self.send(56, 0);
        self.step(219, window, 1, 0, 0);
    }
}

#[test]
fn route_interleavings() {
    for seed in 1..=5_000_u32 {
        let mut bits = seed;
        let mut random = || {
            bits ^= bits << 13;
            bits ^= bits >> 17;
            bits ^= bits << 5;
            bits
        };
        let mut e = DocumentEngine::new();
        let zone = random() % 16;
        e.send(50, zone);
        assert_ne!(e.send(53, 0) & 16, 0);
        let renderer = e.send(62, 0);
        assert_ne!(e.send(54, renderer) & 32, 0);
        assert_ne!(e.send(51, zone) & 1, 0);
        let hold = e.send(68, 0);
        assert_eq!(e.send(66, zone), 2);
        e.send(50, zone);
        assert_eq!(e.send(52, hold) & 8, 0);
        assert_eq!(e.send(63, renderer), 1);

        let w = e.send(200, 0);
        assert_ne!(w, 0);
        assert_ne!(e.step(201, w, 1, 0, 0) & 1, 0);
        let opening = e.send(215, w);
        let epoch = e.send(2, 0);
        e.step(4, 0, 1, 0, 0);
        let device = e.step(5, 0, epoch, 1, 0);
        assert!(device >= 2);
        e.navigate(w);
        e.navigate(w);

        let waiting = e.send(20, 0);
        let ready = e.send(21, waiting);
        let ticket = e.send(17, 0);
        assert_eq!(e.step(23, ready, epoch, ticket, ticket), 0);
        let current = e.send(2, 0);
        let lease = e.step(23, ready, current, ticket, ticket);
        assert_ne!(lease, 0);
        let released = e.send(24, lease);
        assert_eq!(e.send(24, released), 0);

        // Deliver both old promises among history, clock and visibility events.
        let mut events = [0, 1, 2, 3, 4, 5, 6, 7, 8];
        for i in (1..events.len()).rev() {
            events.swap(i, random() as usize % (i + 1));
        }
        for event in events {
            match event {
                0 => assert_eq!(e.step(6, device, epoch, 0, 0), 0),
                1 => assert_ne!(e.step(205, w, 1, opening, 0) & 128, 0),
                2 => {
                    e.send(57, 1);
                    e.send(216, w);
                    e.send(58, 0);
                    e.step(217, w, 1, 0, 0);
                }
                3 => e.navigate(w),
                4 => {
                    e.send(104, 0);
                    e.send(105, 0);
                }
                5 => {
                    e.send(51, zone);
                    e.send(50, zone);
                }
                6 => {
                    e.send(150, 1);
                    let generation = e.send(152, 0);
                    e.send(154, 16_f32.to_bits());
                    e.step(153, generation, 1000_f32.to_bits(), 0, 0);
                    e.send(154, 16_f32.to_bits());
                    assert_eq!(e.send(151, 0), 2);
                }
                7 => {
                    let current = e.send(2, 0);
                    assert_eq!(e.step(122, epoch, current, renderer, renderer), 0);
                    assert_eq!(e.step(122, current, current, renderer, renderer), 1);
                }
                _ => {
                    e.step(202, w, 1, 0, 0);
                    e.step(201, w, 1, 0, 0);
                }
            }
        }
        e.send(8, 0);
        e.send(55, renderer);
        e.send(9, 0);
        e.send(58, 0);
        assert_eq!(e.send(10, 0), 1);
        assert_eq!(e.send(63, renderer), 0);
        assert_ne!(e.send(53, 0) & 16, 0);
        let retry = e.send(62, 0);
        e.send(55, retry);
        e.send(60, 0);
        assert_ne!(e.send(53, 0) & 16, 0);
        let live = e.send(62, 0);
        assert_ne!(e.send(54, live) & 32, 0);

        e.step(201, w, 1, 0, 0);
        let token = e.send(215, w);
        e.step(205, w, 1, token, 0);
        assert_eq!(e.send(214, w), 2);
        e.step(101, 0, 0, 1, 0);
        e.send(121, 0);
        assert_ne!(e.send(103, 0) & 4, 0);
        let draw = e.send(107, 0);
        assert_eq!(e.send(100, 0), 1);
        assert_eq!(e.step(209, w, 5, 0, 0) & 8, 0);
        e.send(104, 0);
        e.send(105, 0);
        assert_ne!(e.send(108, draw) & 8, 0);
        assert_ne!(e.step(210, w, 1, 0, 0) & 8, 0);
        e.send(213, w);
        e.send(51, zone);
        e.send(59, 0);
        e.send(3, 0);
        assert_eq!(e.send(65, 0), 1);
        assert_eq!(e.send(63, live), 0);
        assert_eq!(e.send(1, 0), 0);
    }
}
