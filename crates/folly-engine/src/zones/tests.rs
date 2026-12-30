use super::*;
use crate::DocumentEngine;
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};

fn start(parked: u32, warm: u32, flights: u32, bytes: f64) -> DocumentEngine {
    let mut e = DocumentEngine::new();
    assert!(e.zone_start(1, parked, warm, flights, bytes));
    e
}

fn action(e: &mut DocumentEngine, kind: u32, id: u32) -> u32 {
    assert_eq!(e.zone_next(), kind, "zone {id}");
    assert_eq!(e.zone_action_id(), id);
    let token = e.zone_action_token();
    assert_eq!(token == 0, kind == ZONE_ACTION_EVICT);
    token
}

fn stale(e: &mut DocumentEngine, id: u32, token: u32) {
    assert!(!e.zone_pending(token));
    assert!(!e.zone_fetched(id, token, 1.0));
    assert!(!e.zone_failed(id, token));
    assert!(!e.zone_commit(id, token, 1.0));
}

fn swap(e: &mut DocumentEngine) {
    let epoch = e.route_epoch();
    assert_ne!(e.route_swap(), epoch);
    assert!(e.route_swapped());
}

fn visit(e: &mut DocumentEngine, id: u32, parked_bytes: f64) {
    let cold = e.zone_ring(id) == ZONE_RING_COLD;
    let token = e.zone_navigate(id);
    assert!(e.zone_pending(token));
    if cold {
        assert_eq!(action(e, ZONE_ACTION_FETCH, id), token);
        assert!(e.zone_fetched(id, token, 10.0));
    }
    assert_eq!(action(e, ZONE_ACTION_READY, id), token);
    assert!(e.zone_commit(id, token, parked_bytes));
    swap(e);
    assert_eq!(e.zone_ring(id), ZONE_RING_ACTIVE);
    assert!(e.zone_visited(id));
    stale(e, id, token);
}

fn warm(e: &mut DocumentEngine, id: u32, bytes: f64) {
    e.zone_mark_first_paint();
    e.zone_set_idle(true);
    e.zone_hint(id, 1);
    let token = action(e, ZONE_ACTION_FETCH, id);
    assert_eq!(e.zone_ring(id), ZONE_RING_PREFETCHING);
    assert!(!e.zone_pending(token));
    assert!(e.zone_fetched(id, token, bytes));
}

#[test]
fn warm_then_parked_recall_needs_no_fetch_and_keeps_reader_state() {
    let mut e = start(1, 2, 1, 0.0);
    let door = u32::MAX;
    assert!(e.zone_visited(1));
    assert_eq!(e.zone_ring(door), ZONE_RING_COLD);
    warm(&mut e, door, 30.0);
    assert_eq!(e.zone_ring(door), ZONE_RING_WARM);
    assert!(!e.zone_visited(door));
    e.zone_set_fact(door, true);
    visit(&mut e, door, 20.0);
    assert_eq!(e.zone_ring(1), ZONE_RING_PARKED);
    visit(&mut e, 1, 30.0);
    assert_eq!(e.zone_ring(door), ZONE_RING_PARKED);
    visit(&mut e, 1, 20.0);
    assert_eq!(e.zone_next(), 0);
    visit(&mut e, 2, 20.0);
    action(&mut e, ZONE_ACTION_EVICT, door);
    assert_eq!(e.zone_ring(door), ZONE_RING_COLD);
    assert!(e.zone_visited(door) && e.zone_fact(door));
    e.zone_set_fact(door, false);
    assert!(!e.zone_fact(door));
}

#[test]
fn paint_and_idle_gate_priority_fifo_and_refill() {
    let mut e = start(2, 3, 2, 0.0);
    e.zone_hint(2, 1);
    e.zone_hint(3, 7);
    e.zone_hint(4, 7);
    e.zone_hint(2, u32::MAX);
    e.zone_set_idle(true);
    assert_eq!(e.zone_next(), 0);
    e.zone_set_idle(false);
    e.zone_mark_first_paint();
    assert_eq!(e.zone_next(), 0);
    e.zone_set_idle(true);
    let first = action(&mut e, ZONE_ACTION_FETCH, 2);
    let second = action(&mut e, ZONE_ACTION_FETCH, 3);
    assert_eq!(e.zone_next(), 0);
    e.zone_set_idle(false);
    assert!(e.zone_failed(2, first));
    assert_eq!(e.zone_ring(2), ZONE_RING_COLD);
    assert_eq!(e.zone_next(), 0);
    e.zone_set_idle(true);
    let third = action(&mut e, ZONE_ACTION_FETCH, 4);
    assert!(e.zone_fetched(4, third, 1.0));
    assert!(e.zone_fetched(3, second, 1.0));
    assert_eq!(e.zone_next(), 0);
}

#[test]
fn a_flood_of_passive_hints_keeps_space_for_a_late_high_priority_door() {
    let mut e = start(1, 1, 2, 0.0);
    for id in 2..=1024 {
        e.zone_hint(id, 1);
    }
    e.zone_hint(u32::MAX, 2);
    assert!(e.zones.hints.len() <= MAX_HINTS);
    assert_eq!(e.zone_next(), 0);
    e.zone_mark_first_paint();
    e.zone_set_idle(true);
    action(&mut e, ZONE_ACTION_FETCH, u32::MAX);
    action(&mut e, ZONE_ACTION_FETCH, 2);
    assert_eq!(e.zone_next(), 0);
}

#[test]
fn network_suppression_drops_queued_and_live_speculation_but_not_navigation() {
    for (save, slow) in [(true, false), (false, true), (true, true)] {
        let mut e = start(1, 2, 1, 0.0);
        e.zone_mark_first_paint();
        e.zone_set_idle(true);
        e.zone_hint(2, 8);
        e.zone_hint(3, 1);
        let fetch = action(&mut e, ZONE_ACTION_FETCH, 2);
        e.zone_set_network_policy(save, slow);
        assert_eq!(action(&mut e, ZONE_ACTION_CANCEL, 2), fetch);
        stale(&mut e, 2, fetch);
        e.zone_hint(4, u32::MAX);
        assert_eq!(e.zone_next(), 0);
        e.zone_set_network_policy(false, false);
        assert_eq!(e.zone_next(), 0);
        e.zone_set_network_policy(save, slow);
        visit(&mut e, 3, 1.0);
    }
}

#[test]
fn only_last_navigation_can_commit_even_with_undelivered_actions() {
    let mut e = start(2, 2, 1, 0.0);
    let b = e.zone_navigate(2);
    assert!(!e.zone_fetched(2, b, 1.0));
    assert_eq!(action(&mut e, ZONE_ACTION_FETCH, 2), b);
    let c = e.zone_navigate(3);
    assert_eq!(action(&mut e, ZONE_ACTION_CANCEL, 2), b);
    assert_eq!(action(&mut e, ZONE_ACTION_FETCH, 3), c);
    assert!(e.zone_fetched(3, c, 1.0));
    assert!(!e.zone_commit(3, c, 1.0));
    let d = e.zone_navigate(4);
    assert_eq!(action(&mut e, ZONE_ACTION_CANCEL, 3), c);
    assert_eq!(action(&mut e, ZONE_ACTION_FETCH, 4), d);
    stale(&mut e, 3, c);
    stale(&mut e, 2, b);
    assert!(!e.zone_failed(3, d));
    assert!(e.zone_fetched(4, d, 1.0));
    assert_eq!(action(&mut e, ZONE_ACTION_READY, 4), d);
    assert!(!e.zone_commit(3, d, 1.0));
    assert!(e.zone_commit(4, d, 1.0));
    assert_eq!(e.zone_ring(4), ZONE_RING_ACTIVE);
    assert!(!e.zone_visited(2) && !e.zone_visited(3));
    let abandoned = e.zone_navigate(5);
    let back = e.zone_navigate(1);
    assert_eq!(action(&mut e, ZONE_ACTION_CANCEL, 5), abandoned);
    assert_eq!(action(&mut e, ZONE_ACTION_READY, 1), back);
    swap(&mut e);
    assert_eq!(action(&mut e, ZONE_ACTION_CANCEL, 1), back);
    stale(&mut e, 1, back);
    assert_eq!(e.zone_ring(1), ZONE_RING_PARKED);
}

#[test]
fn promotion_failure_and_same_url_retry_fence_old_deliveries() {
    let mut e = start(1, 1, 1, 0.0);
    e.zone_mark_first_paint();
    e.zone_set_idle(true);
    e.zone_hint(2, 1);
    let spec = action(&mut e, ZONE_ACTION_FETCH, 2);
    let nav = e.zone_navigate(2);
    assert_eq!(action(&mut e, ZONE_ACTION_CANCEL, 2), spec);
    assert_eq!(action(&mut e, ZONE_ACTION_FETCH, 2), nav);
    stale(&mut e, 2, spec);
    assert!(e.zone_failed(2, nav));
    assert_eq!(e.zone_ring(2), ZONE_RING_COLD);
    assert_eq!(e.zone_ring(1), ZONE_RING_ACTIVE);
    let retry = e.zone_navigate(2);
    assert_eq!(action(&mut e, ZONE_ACTION_FETCH, 2), retry);
    stale(&mut e, 2, nav);
    assert!(e.zone_fetched(2, retry, 3.0));
    assert_eq!(action(&mut e, ZONE_ACTION_READY, 2), retry);
    assert!(e.zone_failed(2, retry));
    assert!(!e.zone_visited(2));
    visit(&mut e, 2, 1.0);
}

#[test]
fn warm_limit_then_shared_byte_lru_skip_the_pinned_destination() {
    let mut e = start(2, 2, 1, 12.0);
    for id in 2..=4 {
        warm(&mut e, id, 4.0);
    }
    action(&mut e, ZONE_ACTION_EVICT, 2);
    visit(&mut e, 3, 8.0);
    assert_eq!(e.zone_next(), 0);
    warm(&mut e, 5, 4.0);
    action(&mut e, ZONE_ACTION_EVICT, 4);
    warm(&mut e, 6, 4.0);
    action(&mut e, ZONE_ACTION_EVICT, 1);
    e.zone_hint(7, 1);
    let spec = action(&mut e, ZONE_ACTION_FETCH, 7);
    let nav = e.zone_navigate(5);
    assert_eq!(action(&mut e, ZONE_ACTION_READY, 5), nav);
    assert!(e.zone_fetched(7, spec, 4.0));
    action(&mut e, ZONE_ACTION_EVICT, 6);
    assert_eq!(e.zone_ring(5), ZONE_RING_WARM);
    assert!(e.zone_commit(5, nav, 8.0));
    assert_eq!(e.zone_next(), 0);
}

#[test]
fn long_walk_bounds_parked_resources_and_recall_refreshes_recency() {
    let mut e = start(2, 0, 0, 0.0);
    for id in 2..=64 {
        visit(&mut e, id, 8.0);
        if id > 3 {
            action(&mut e, ZONE_ACTION_EVICT, id - 3);
            assert_eq!(e.zone_ring(id - 3), ZONE_RING_COLD);
        }
        assert_eq!(e.zone_next(), 0);
        assert!(e.zones.cache.len() <= 2);
    }
    visit(&mut e, 63, 8.0);
    visit(&mut e, 65, 8.0);
    action(&mut e, ZONE_ACTION_EVICT, 62);
    assert_eq!(e.zone_ring(64), ZONE_RING_PARKED);
    assert_eq!(e.zone_ring(63), ZONE_RING_PARKED);
}

#[test]
fn nonfinite_negative_and_oversized_measurements_cannot_poison_residency() {
    let mut e = start(1, 1, 1, 8.0);
    for bytes in [-1.0, f64::NEG_INFINITY, f64::INFINITY, f64::NAN, f64::MAX] {
        warm(&mut e, 2, bytes);
        action(&mut e, ZONE_ACTION_EVICT, 2);
        assert_eq!(e.zone_ring(2), ZONE_RING_COLD);
    }
    visit(&mut e, 2, f64::NAN);
    action(&mut e, ZONE_ACTION_EVICT, 1);
    warm(&mut e, 1, 8.0);
    assert_eq!(e.zone_ring(1), ZONE_RING_WARM);
}

#[test]
fn parked_page_keeps_its_device_across_restore_but_not_device_loss() {
    use crate::page::{ZONE_STATE_EMPTY, ZONE_STATE_PARKED};

    let mut e = start(1, 1, 1, 0.0);
    e.page_join(1);
    let device = e.page_epoch();
    e.page_begin();
    e.page_accept(device);
    e.page_leave(1);
    visit(&mut e, 2, 8.0);
    e.page_join(2);
    warm(&mut e, 3, 4.0);
    e.page_hide(true);
    e.page_show();
    assert!(e.page_ready() && e.page_alive(device));
    assert_eq!(e.page_zone(1), ZONE_STATE_PARKED);
    assert_eq!(e.zone_ring(1), ZONE_RING_PARKED);
    assert_eq!(e.zone_ring(3), ZONE_RING_WARM);
    e.on_device_lost();
    assert!(!e.page_alive(device));
    action(&mut e, ZONE_ACTION_EVICT, 1);
    action(&mut e, ZONE_ACTION_EVICT, 3);
    assert_eq!(e.page_zone(1), ZONE_STATE_EMPTY);
    assert_eq!(e.zone_ring(2), ZONE_RING_ACTIVE);
    assert_eq!(e.zone_ring(3), ZONE_RING_COLD);
}

#[test]
fn exhausted_tokens_never_wrap_into_an_older_navigation() {
    let mut e = start(1, 1, 1, 0.0);
    let oldest = e.zone_navigate(2);
    assert!(e.zone_failed(2, oldest));
    e.zones.serial = u32::MAX - 1;
    let last = e.zone_navigate(2);
    assert_eq!(last, u32::MAX);
    assert_eq!(action(&mut e, ZONE_ACTION_FETCH, 2), last);
    stale(&mut e, 2, oldest);
    assert!(e.zone_failed(2, last));
    assert_eq!(e.zone_navigate(2), 0);
    stale(&mut e, 2, oldest);
    assert_eq!(e.zone_next(), 0);
}

#[test]
fn stale_epochs_and_stopped_routers_cannot_reuse_a_request() {
    let mut e = start(1, 2, 1, 0.0);
    e.zone_mark_first_paint();
    e.zone_set_idle(true);
    e.zone_hint(2, 1);
    let fetch = action(&mut e, ZONE_ACTION_FETCH, 2);
    swap(&mut e);
    assert_eq!(action(&mut e, ZONE_ACTION_CANCEL, 2), fetch);
    stale(&mut e, 2, fetch);
    let nav = e.zone_navigate(2);
    action(&mut e, ZONE_ACTION_FETCH, 2);
    e.zone_stop();
    assert!(!e.zone_start(1, 1, 1, 1, 0.0));
    assert_eq!(action(&mut e, ZONE_ACTION_CANCEL, 2), nav);
    assert_eq!(e.zone_next(), 0);
    assert!(e.zone_start(1, 1, 1, 1, 0.0));
    let live = e.zone_navigate(2);
    assert_eq!(action(&mut e, ZONE_ACTION_FETCH, 2), live);
    stale(&mut e, 2, nav);
    assert!(e.zone_pending(live));
    e.engine_stop();
    assert_eq!(action(&mut e, ZONE_ACTION_CANCEL, 2), live);
    stale(&mut e, 2, live);
    assert_eq!(e.zone_next(), 0);
    assert!(!e.zone_start(1, 1, 1, 1, 0.0));
}

// The host keeps actual issued tickets, including cancelled and completed ones.
// A small id space forces collisions between unrelated generations of a zone.
const IDS: usize = 11;
type Ticket = (u32, u32);

struct Random(u64);

impl Random {
    fn below(&mut self, n: u32) -> u32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 32) as u32 % n
    }
}

#[derive(Default, Debug)]
struct Hits {
    speculative: usize,
    cancelled: usize,
    evictions: usize,
    commits: usize,
    stale: usize,
}

#[derive(Default)]
struct Host {
    active: u32,
    visited: u32,
    painted: bool,
    idle: bool,
    blocked: bool,
    nav: Ticket,
    ready: bool,
    flights: Vec<Ticket>,
    history: Vec<Ticket>,
    cache: [(u32, f64); IDS],
}

impl Host {
    fn drain(&mut self, e: &mut DocumentEngine, hits: &mut Hits) {
        loop {
            let kind = e.zone_next();
            if kind == 0 {
                break;
            }
            let ticket @ (id, token) = (e.zone_action_id(), e.zone_action_token());
            assert_ne!(id, 0);
            assert_eq!(token == 0, kind == ZONE_ACTION_EVICT);
            match kind {
                ZONE_ACTION_FETCH => {
                    if ticket != self.nav {
                        assert!(self.painted && self.idle && !self.blocked);
                        assert_eq!(self.nav, (0, 0));
                        self.flights.push(ticket);
                        hits.speculative += 1;
                    }
                    self.history.push(ticket);
                }
                ZONE_ACTION_READY => {
                    assert_eq!(ticket, self.nav);
                    assert!(!self.ready);
                    self.ready = true;
                    self.history.push(ticket);
                }
                ZONE_ACTION_CANCEL => {
                    if ticket == self.nav {
                        self.nav = (0, 0);
                        self.ready = false;
                    }
                    self.flights.retain(|t| *t != ticket);
                    hits.cancelled += 1;
                }
                ZONE_ACTION_EVICT => {
                    assert_ne!(id, self.active);
                    assert_ne!(id, self.nav.0);
                    assert_ne!(self.cache[id as usize].0, ZONE_RING_COLD);
                    self.cache[id as usize] = (ZONE_RING_COLD, 0.0);
                    hits.evictions += 1;
                }
                _ => panic!("unknown zone action {kind}"),
            }
        }
    }

    fn deliver(&mut self, e: &mut DocumentEngine, r: &mut Random, hits: &mut Hits, op: u32) {
        let source = r.below(8);
        let ticket @ (id, token) = match source {
            0 => (r.below(IDS as u32), u32::MAX),
            1 => (r.below(IDS as u32), self.nav.1),
            2 if !self.history.is_empty() => {
                self.history[r.below(self.history.len() as u32) as usize]
            }
            3 | 4 if !self.flights.is_empty() => {
                self.flights[r.below(self.flights.len() as u32) as usize]
            }
            _ => self.nav,
        };
        let bytes = f64::from(r.below(64));
        let nav = token != 0 && ticket == self.nav;
        let spec = self.flights.contains(&ticket);
        if source == 2 && token != 0 && !nav && !spec {
            hits.stale += 1;
        }
        match op {
            0 => {
                assert_eq!(e.zone_failed(id, token), nav || spec);
                if nav {
                    self.nav = (0, 0);
                    self.ready = false;
                }
                self.flights.retain(|t| *t != ticket);
            }
            1..=3 => {
                assert_eq!(e.zone_fetched(id, token, bytes), spec || (nav && !self.ready));
                if spec {
                    self.flights.retain(|t| *t != ticket);
                    self.cache[id as usize] = (ZONE_RING_WARM, bytes);
                }
            }
            _ => {
                assert_eq!(e.zone_commit(id, token, bytes), nav && self.ready);
                if nav && self.ready {
                    if self.active != id {
                        self.cache[self.active as usize] = (ZONE_RING_PARKED, bytes);
                        self.cache[id as usize] = (ZONE_RING_COLD, 0.0);
                    }
                    self.active = id;
                    self.visited |= 1 << id;
                    self.nav = (0, 0);
                    self.ready = false;
                    hits.commits += 1;
                }
            }
        }
    }

    fn step(&mut self, e: &mut DocumentEngine, r: &mut Random, hits: &mut Hits) {
        let id = 1 + r.below(IDS as u32 - 1);
        let op = r.below(20);
        match op {
            0..=6 => self.deliver(e, r, hits, op),
            7..=10 => e.zone_hint(id, r.below(16)),
            11 | 12 => {
                let token = e.zone_navigate(id);
                assert_ne!(token, 0);
                self.nav = (id, token);
                self.ready = false;
            }
            13 => {
                self.painted = true;
                e.zone_mark_first_paint();
            }
            14 | 15 => {
                self.idle = r.below(4) != 0;
                e.zone_set_idle(self.idle);
            }
            16 => {
                let (save, slow) = (r.below(5) == 0, r.below(5) == 0);
                self.blocked = save || slow;
                e.zone_set_network_policy(save, slow);
            }
            17 => swap(e),
            18 => {
                e.page_hide(true);
                assert_eq!(e.zone_navigate(id), 0);
                e.page_show();
            }
            _ => {
                e.on_device_lost();
            }
        }
        self.drain(e, hits);
        if op >= 17 {
            assert_eq!(self.nav, (0, 0));
            assert!(self.flights.is_empty());
        }
    }

    fn check(&self, e: &mut DocumentEngine, limits: (u32, u32, u32, f64)) {
        let (parked, warm, flights, budget) = limits;
        e.route.assert_invariants();
        let epoch = e.route_epoch();
        assert_eq!(e.zones.active, self.active);
        assert_eq!(e.zone_pending(self.nav.1), self.nav.1 != 0);
        let pending = e.zones.navigation.as_ref().map(|n| {
            assert_eq!(n.epoch, epoch);
            assert!(e.zones.issued);
            assert_eq!(e.zones.ready, self.ready);
            (n.id, n.token)
        });
        assert_eq!(pending.unwrap_or_default(), self.nav);
        assert!(e.zones.flights.len() <= flights as usize);
        assert_eq!(e.zones.flights.len(), self.flights.len());
        if self.blocked {
            assert!(e.zones.flights.is_empty() && e.zones.hints.is_empty());
        }
        let mut rings = [ZONE_RING_COLD; IDS];
        rings[self.active as usize] = ZONE_RING_ACTIVE;
        for f in &e.zones.flights {
            assert_eq!(f.epoch, epoch);
            assert!(self.flights.contains(&(f.id, f.token)));
            assert_ne!(f.id, self.nav.0);
            assert_eq!(rings[f.id as usize], ZONE_RING_COLD);
            rings[f.id as usize] = ZONE_RING_PREFETCHING;
        }
        let (mut p, mut w, mut bytes) = (0, 0, 0.0_f64);
        for entry in &e.zones.cache {
            let i = entry.id as usize;
            assert_eq!(rings[i], ZONE_RING_COLD);
            assert_eq!((entry.ring, entry.bytes), self.cache[i]);
            match entry.ring {
                ZONE_RING_PARKED => p += 1,
                ZONE_RING_WARM => w += 1,
                _ => panic!("non-resident ring in cache"),
            }
            rings[i] = entry.ring;
            bytes += entry.bytes;
        }
        assert!(p <= parked && w <= warm);
        assert!(bytes.is_finite() && (budget == 0.0 || bytes <= budget));
        for (i, mut ring) in rings.into_iter().enumerate().skip(1) {
            let id = i as u32;
            if self.cache[i].0 != ZONE_RING_COLD {
                assert_eq!(ring, self.cache[i].0);
            }
            if id == self.nav.0 && ring == ZONE_RING_COLD {
                ring = ZONE_RING_PREFETCHING;
            }
            assert_eq!(e.zone_ring(id), ring, "zone {id}");
            assert_eq!(e.zone_visited(id), self.visited & (1 << id) != 0);
        }
    }
}

#[test]
fn randomized_zone_interleavings() {
    const SEEDS: u64 = 320;
    const STEPS: usize = 1024;
    let mut hits = Hits::default();
    for seed in 1..=SEEDS {
        let mut r = Random(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15));
        let limits = (r.below(5), r.below(5), r.below(4), f64::from(32 * r.below(5)));
        let mut e = start(limits.0, limits.1, limits.2, limits.3);
        let mut host = Host {
            active: 1,
            visited: 1 << 1,
            ..Host::default()
        };
        let mut step = 0;
        let result = catch_unwind(AssertUnwindSafe(|| {
            for index in 0..STEPS {
                step = index;
                host.step(&mut e, &mut r, &mut hits);
                host.check(&mut e, limits);
            }
        }));
        if let Err(error) = result {
            eprintln!("replay seed={seed} step={step} limits={limits:?}");
            resume_unwind(error);
        }
    }
    eprintln!("{SEEDS} seeds × {STEPS} steps: {hits:?}");
    assert!(hits.speculative > 0 && hits.cancelled > 0 && hits.evictions > 0);
    assert!(hits.commits > 0 && hits.stale > 0);
}
