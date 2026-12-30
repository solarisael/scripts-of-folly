use super::*;
use crate::page::{ZONE_STATE_ACTIVE, ZONE_STATE_EMPTY, ZONE_STATE_PARKED};
use std::cmp::Reverse;
use std::collections::VecDeque;
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};

// Reuse ids often enough for a stale delivery to collide with a new generation.
const IDS: usize = 9;
type Ticket = (u32, u32);
type Command = (u32, u32, u32);

struct Random(u64);

impl Random {
    fn below(&mut self, n: u32) -> u32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 32) as u32 % n
    }

    fn bytes(&mut self) -> f64 {
        match self.below(32) {
            0 => f64::NAN,
            1 => -1.0,
            2 => f64::INFINITY,
            3 => f64::MAX,
            4 => 0.125,
            _ => f64::from(self.below(64)),
        }
    }
}

#[derive(Default, Debug)]
struct Hits {
    speculative: usize,
    promoted: usize,
    cancelled: usize,
    evictions: usize,
    commits: usize,
    stale: usize,
    count_lru: usize,
    byte_lru: usize,
    pinned: usize,
    partial: usize,
    deferred: usize,
    mid_swap: usize,
    restarts: usize,
}

#[derive(Default, Debug, Clone, Copy)]
struct Limits {
    parked: u32,
    warm: u32,
    flights: u32,
    budget: u32,
}

#[derive(Default, Clone, Copy)]
struct Slot {
    ring: u32,
    charge: u64,
    age: u32,
}

#[derive(Default, PartialEq)]
enum Phase {
    #[default]
    Unissued,
    Fetching,
    Loaded,
    Ready,
}

#[derive(Default)]
struct Host {
    limits: Limits,
    running: bool,
    current: u32,
    visited: u32,
    facts: u32,
    painted: bool,
    idle: bool,
    restricted: bool,
    frozen: bool,
    hidden: bool,
    swaps: u32,
    nav: Ticket,
    phase: Phase,
    hints: Vec<(u32, u32)>,
    flights: Vec<Ticket>,
    history: Vec<Ticket>,
    releases: VecDeque<Command>,
    cache: [Slot; IDS],
    clock: u32,
}

impl Host {
    fn oldest(&self, eligible: impl Fn(u32, u32) -> bool) -> Option<u32> {
        self.cache.iter().enumerate()
            .filter(|(id, slot)| slot.ring != ZONE_RING_COLD && eligible(*id as u32, slot.ring))
            .min_by_key(|(_, slot)| slot.age)
            .map(|(id, _)| id as u32)
    }

    fn evict(&mut self, id: u32) {
        self.cache[id as usize] = Slot::default();
        self.releases.push_back((ZONE_ACTION_EVICT, id, 0));
    }

    // Plan victims against timestamped slots, without touching them. If no
    // legal plan exists, not even the first victim may be released.
    fn admit(&mut self, id: u32, ring: u32, bytes: f64, hits: &mut Hits) {
        assert_eq!(self.cache[id as usize].ring, ZONE_RING_COLD);
        let charge = bytes.ceil() as u128;
        if !bytes.is_finite() || bytes < 0.0 || charge > u128::from(u64::MAX) {
            self.evict(id);
            return;
        }

        let limit = if ring == ZONE_RING_WARM { self.limits.warm } else { self.limits.parked };
        let budget = u128::from(self.limits.budget);
        let mut used = charge + self.cache.iter().map(|s| u128::from(s.charge)).sum::<u128>();
        let full = self.cache.iter().filter(|s| s.ring == ring).count() == limit as usize;

        let pin = self.nav.0;
        if self.cache[pin as usize].ring != ZONE_RING_COLD {
            hits.pinned += 1;
        }

        let mut plan = [0; IDS];
        let mut n = 0;
        while (full && n == 0) || (budget != 0 && used > budget) {
            let same_ring = full && n == 0;
            let Some(victim) = self.oldest(|key, kind| {
                key != pin && (!same_ring || kind == ring) && !plan[..n].contains(&key)
            }) else {
                self.evict(id);
                return;
            };
            used -= u128::from(self.cache[victim as usize].charge);
            plan[n] = victim;
            n += 1;
        }

        hits.count_lru += usize::from(full);
        hits.byte_lru += n - usize::from(full);
        for &victim in &plan[..n] {
            self.evict(victim);
        }

        self.clock += 1;
        self.cache[id as usize] = Slot { ring, charge: charge as u64, age: self.clock };
    }

    fn cancel_nav(&mut self) {
        let (id, token) = std::mem::take(&mut self.nav);
        if std::mem::take(&mut self.phase) != Phase::Unissued {
            self.releases.push_back((ZONE_ACTION_CANCEL, id, token));
        }
    }

    fn cancel_speculation(&mut self) {
        self.hints.clear();
        for (id, token) in self.flights.drain(..) {
            self.releases.push_back((ZONE_ACTION_CANCEL, id, token));
        }
    }

    fn interrupt(&mut self, retire: bool) {
        self.cancel_nav();
        self.cancel_speculation();
        if retire {
            while let Some(id) = self.oldest(|_, _| true) {
                self.evict(id);
            }
        }
    }

    fn stop(&mut self, e: &mut DocumentEngine) {
        e.zone_stop();
        self.interrupt(true);
        self.running = false;
        self.visited = 0;
        self.facts = 0;
    }

    fn start(&mut self, e: &mut DocumentEngine) -> bool {
        let Limits { parked, warm, flights, budget } = self.limits;
        let start = !self.running && !self.frozen && self.releases.is_empty();
        assert_eq!(e.zone_start(self.current, parked, warm, flights, budget.into()), start);
        if start {
            self.running = true;
            self.visited = 1 << self.current;
            self.painted = false;
            self.idle = false;
        }
        start
    }

    fn hint(&mut self, e: &mut DocumentEngine, id: u32, priority: u32) {
        let allowed = self.running && !self.restricted && !self.frozen
            && self.limits.warm != 0 && self.limits.flights != 0
            && self.current != id && self.nav.0 != id
            && self.cache[id as usize].ring == ZONE_RING_COLD
            && !self.flights.iter().any(|job| job.0 == id);
        assert_eq!(e.zone_hint(id, priority), allowed);
        if allowed {
            if let Some(h) = self.hints.iter_mut().find(|h| h.0 == id) {
                h.1 = h.1.max(priority);
            } else {
                self.hints.push((id, priority));
            }
        }
    }

    fn fresh(&mut self, ticket: Ticket) {
        assert!(ticket.1 > self.history.last().map_or(0, |t| t.1));
        self.history.push(ticket);
    }

    fn navigate(&mut self, e: &mut DocumentEngine, id: u32, hits: &mut Hits) {
        let token = e.zone_navigate(id);
        if !self.running || self.frozen {
            assert_eq!(token, 0);
            return;
        }

        self.cancel_nav();
        self.hints.retain(|hint| hint.0 != id);
        self.nav = (id, token);

        if let Some(i) = self.flights.iter().position(|f| f.0 == id) {
            assert_eq!(self.flights.swap_remove(i), self.nav);
            self.phase = Phase::Fetching;
            hits.promoted += 1;
        } else {
            self.fresh(self.nav);
        }
    }

    fn issue(&mut self, token: u32, hits: &mut Hits) -> Command {
        if self.swaps != 0 {
            return (0, 0, 0);
        }

        let (id, nav) = self.nav;
        if nav != 0 {
            if self.phase == Phase::Fetching || self.phase == Phase::Ready {
                return (0, 0, 0);
            }
            if self.phase == Phase::Loaded || id == self.current || self.cache[id as usize].ring != 0 {
                self.phase = Phase::Ready;
                return (ZONE_ACTION_READY, id, nav);
            }
            self.phase = Phase::Fetching;
            return (ZONE_ACTION_FETCH, id, nav);
        }

        if !self.painted || !self.idle || self.hidden || self.frozen || self.restricted
            || self.flights.len() >= self.limits.flights as usize
        {
            return (0, 0, 0);
        }
        let Some((i, _)) = self.hints.iter().enumerate().min_by_key(|(_, h)| Reverse(h.1)) else {
            return (0, 0, 0);
        };

        let id = self.hints.remove(i).0;
        self.fresh((id, token));
        self.flights.push((id, token));

        hits.speculative += 1;
        (ZONE_ACTION_FETCH, id, token)
    }

    fn next(&mut self, e: &mut DocumentEngine, hits: &mut Hits) -> bool {
        let kind = e.zone_next();
        let actual = if kind == 0 { (0, 0, 0) } else { (kind, e.zone_action_id(), e.zone_action_token()) };
        let expected = self.releases.pop_front().unwrap_or_else(|| self.issue(actual.2, hits));
        assert_eq!(actual, expected);

        if kind == ZONE_ACTION_EVICT {
            assert_eq!(e.page_zone(actual.1), ZONE_STATE_EMPTY);
            hits.evictions += 1;
        }
        hits.cancelled += usize::from(kind == ZONE_ACTION_CANCEL);
        kind != 0
    }

    fn ticket(&self, r: &mut Random, id: u32) -> Ticket {
        match r.below(16) {
            0 => (id, u32::MAX),
            1 => (id, self.nav.1),
            2 if !self.history.is_empty() => self.history[r.below(self.history.len() as u32) as usize],
            3..=8 if !self.flights.is_empty() => self.flights[r.below(self.flights.len() as u32) as usize],
            _ => self.nav,
        }
    }

    fn commit(&mut self, e: &mut DocumentEngine, id: u32, bytes: f64, hits: &mut Hits) {
        self.nav = (0, 0);
        self.phase = Phase::Unissued;
        self.visited |= 1 << id;
        hits.commits += 1;

        if self.current != id {
            let previous = std::mem::replace(&mut self.current, id);
            e.page_leave(previous);
            e.page_join(id);

            self.cache[id as usize] = Slot::default();
            self.admit(previous, ZONE_RING_PARKED, bytes, hits);
        }
    }

    fn deliver(&mut self, e: &mut DocumentEngine, r: &mut Random, ticket: Ticket, hits: &mut Hits) {
        let (id, token) = ticket;
        let nav = token != 0 && ticket == self.nav;
        let flight = self.flights.iter().position(|&f| f == ticket);
        if token != 0 && !nav && flight.is_none() && self.history.contains(&ticket) {
            hits.stale += 1;
        }

        let bytes = r.bytes();
        let op = r.below(10);
        match op {
            0 => {
                assert_eq!(e.zone_failed(id, token), nav || flight.is_some());
                if nav {
                    self.nav = (0, 0);
                    self.phase = Phase::Unissued;
                } else if let Some(i) = flight {
                    self.flights.swap_remove(i);
                }
            }
            1..=8 if op == 1 || self.phase != Phase::Ready || flight.is_some() => {
                let expected = (flight.is_some() || (nav && self.phase == Phase::Fetching))
                    && bytes.is_finite() && bytes >= 0.0;
                assert_eq!(e.zone_fetched(id, token, bytes), expected);
                if expected {
                    if let Some(i) = flight {
                        self.flights.swap_remove(i);
                        e.page_join(id);
                        e.page_leave(id);
                        self.admit(id, ZONE_RING_WARM, bytes, hits);
                    } else {
                        self.phase = Phase::Loaded;
                    }
                }
            }
            _ => {
                let commit = nav && self.phase == Phase::Ready;
                assert_eq!(e.zone_commit(id, token, bytes), commit);
                if commit {
                    self.commit(e, id, bytes, hits);
                }
            }
        }
    }

    fn lifecycle(&mut self, e: &mut DocumentEngine, r: &mut Random, op: u32) {
        match op {
            0 => self.stop(e),
            1 => { self.start(e); }
            2 | 3 => {
                self.frozen = op == 3;
                e.page_hide(self.frozen);
                self.interrupt(!self.frozen);
            }
            4 => {
                e.on_device_lost();
                self.interrupt(true);
            }
            5 | 6 => {
                self.swaps += 1;
                let epoch = e.route_epoch();
                assert_ne!(e.route_swap(), epoch);
                self.interrupt(false);
            }
            7..=9 => {
                self.hidden = r.below(5) == 0;
                e.visibility_changed(self.hidden);
            }
            10..=12 => {
                let (save, slow) = (r.below(8) == 0, r.below(8) == 0);
                self.restricted = save || slow;
                e.zone_set_network_policy(save, slow);
                if self.restricted {
                    self.cancel_speculation();
                }
            }
            13..=17 => {
                self.painted = true;
                e.zone_mark_first_paint();
            }
            _ => {
                self.idle = r.below(5) != 0;
                e.zone_set_idle(self.idle);
            }
        }
    }

    fn step(&mut self, e: &mut DocumentEngine, r: &mut Random, hits: &mut Hits) {
        if self.frozen && r.below(4) == 0 {
            self.frozen = false;
            e.page_show();
        } else if self.swaps != 0 && r.below(4) == 0 {
            self.swaps -= 1;
            assert_eq!(e.route_swapped(), self.swaps == 0);
        } else if !self.running && r.below(3) == 0 {
            hits.restarts += usize::from(self.start(e));
        } else {
            let id = 1 + r.below(IDS as u32 - 1);
            let op = r.below(128);
            hits.deferred += usize::from(op < 98 && !self.releases.is_empty());
            hits.mid_swap += usize::from(op >= 23 && self.swaps != 0);
            match op {
                0..=22 => self.lifecycle(e, r, op),
                23..=29 => {
                    let value = r.below(2) == 0;
                    e.zone_set_fact(id, value);
                    if self.running && !self.frozen {
                        self.facts = (self.facts & !(1 << id)) | (u32::from(value) << id);
                    }
                }
                30..=52 => self.hint(e, id, r.below(16)),
                53..=65 => {
                    let target = match r.below(5) {
                        0 => self.oldest(|_, _| true).unwrap_or(id),
                        1 if !self.flights.is_empty() => self.flights[0].0,
                        _ => id,
                    };
                    self.navigate(e, target, hits);
                }
                66..=97 => {
                    let ticket = self.ticket(r, id);
                    self.deliver(e, r, ticket, hits);
                }
                98..=116 => {
                    self.next(e, hits);
                    hits.partial += usize::from(!self.releases.is_empty());
                }
                _ => while self.next(e, hits) {},
            }
        }
    }

    fn check(&self, e: &mut DocumentEngine) {
        e.route.assert_invariants();
        e.page.assert_invariants();
        assert_eq!(e.hidden, self.hidden || self.frozen);
        assert_eq!(e.page_clients(), 1);

        assert_eq!(e.zone_pending(self.nav.1), self.nav.1 != 0);
        let epoch = e.route_epoch();
        assert_eq!(e.zones.flights.len(), self.flights.len());
        for flight in &e.zones.flights {
            assert_eq!(flight.epoch, epoch);
            assert!(self.flights.contains(&(flight.id, flight.token)));
        }

        let mut rings = [ZONE_RING_COLD; IDS];
        for entry in &e.zones.cache {
            let i = entry.id as usize;
            let slot = &self.cache[i];
            assert_eq!(rings[i], ZONE_RING_COLD);
            assert_eq!((entry.ring, entry.bytes), (slot.ring, slot.charge));

            rings[i] = slot.ring;
        }
        assert_eq!(e.zones.cache.len(), self.cache.iter().filter(|s| s.ring != 0).count());

        if self.running {
            rings[self.current as usize] = ZONE_RING_ACTIVE;
        }
        for &(id, _) in &self.flights {
            assert_eq!(rings[id as usize], ZONE_RING_COLD);
            rings[id as usize] = ZONE_RING_PREFETCHING;
        }
        if self.nav.0 != 0 && rings[self.nav.0 as usize] == ZONE_RING_COLD {
            rings[self.nav.0 as usize] = ZONE_RING_PREFETCHING;
        }

        for (i, ring) in rings.into_iter().enumerate().skip(1) {
            let id = i as u32;
            assert_eq!(e.zone_ring(id), ring, "zone {id}");
            let visited = self.visited & (1 << id) != 0;
            let known = visited || ring != ZONE_RING_COLD
                || self.hints.iter().any(|h| h.0 == id)
                || self.releases.iter().any(|action| action.1 == id);

            assert_eq!(e.zone_known(id), known, "known zone {id}");
            assert_eq!(e.zone_visited(id), visited);
            assert_eq!(e.zone_fact(id), self.facts & (1 << id) != 0);

            // Page leases outlive logical eviction until EVICT is delivered.
            let page = if id == self.current {
                ZONE_STATE_ACTIVE
            } else if self.cache[i].ring != 0 || self.releases.contains(&(ZONE_ACTION_EVICT, id, 0)) {
                ZONE_STATE_PARKED
            } else {
                ZONE_STATE_EMPTY
            };
            assert_eq!(e.page_zone(id), page, "page zone {id}");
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
        let limits = Limits {
            parked: r.below(5),
            warm: r.below(5),
            flights: r.below(4),
            budget: 32 * r.below(5),
        };

        let mut e = DocumentEngine::new();
        e.page_join(1);
        let mut host = Host { limits, current: 1, ..Host::default() };
        assert!(host.start(&mut e));

        let mut step = 0;
        let result = catch_unwind(AssertUnwindSafe(|| {
            for index in 0..STEPS {
                step = index;
                host.step(&mut e, &mut r, &mut hits);
                host.check(&mut e);
            }

            host.stop(&mut e);
            while host.next(&mut e, &mut hits) {}
            host.check(&mut e);
        }));

        if let Err(error) = result {
            eprintln!("replay seed={seed} step={step} limits={limits:?}");
            resume_unwind(error);
        }
    }

    eprintln!("{SEEDS} seeds × {STEPS} steps: {hits:?}");
    assert!(hits.speculative > 0 && hits.promoted > 0 && hits.cancelled > 0);
    assert!(hits.evictions > 0 && hits.commits > 0 && hits.stale > 0);
    assert!(hits.count_lru > 0 && hits.byte_lru > 0 && hits.pinned > 0);
    assert!(hits.partial > 0 && hits.deferred > 0 && hits.mid_swap > 0 && hits.restarts > 0);
}
