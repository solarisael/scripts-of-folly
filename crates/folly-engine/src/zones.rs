use crate::{Event, Table};
use alloc::{collections::VecDeque, vec::Vec};

mod cache;

pub const ZONE_RING_COLD: u32 = 0;
pub const ZONE_RING_PREFETCHING: u32 = 1;
pub const ZONE_RING_WARM: u32 = 2;
pub const ZONE_RING_ACTIVE: u32 = 3;
pub const ZONE_RING_PARKED: u32 = 4;

pub const ZONE_ACTION_FETCH: u32 = 1;
pub const ZONE_ACTION_CANCEL: u32 = 2;
pub const ZONE_ACTION_READY: u32 = 3;
pub const ZONE_ACTION_EVICT: u32 = 4;

const MAX_HINTS: usize = 256;

struct Hint {
    id: u32,
    priority: u32,
}

struct Entry {
    id: u32,
    ring: u32,
    bytes: f64,
}

#[derive(Clone, Copy)]
struct Request {
    id: u32,
    token: u32,
    epoch: u32,
}

#[derive(Default)]
struct Action {
    kind: u32,
    id: u32,
    token: u32,
}

impl Action {
    fn evict(id: u32) -> Self {
        Self { kind: ZONE_ACTION_EVICT, id, token: 0 }
    }
}

impl Request {
    fn action(self, kind: u32) -> Action {
        Action { kind, id: self.id, token: self.token }
    }
}

#[derive(Default)]
pub struct State {
    active: u32,
    visited: Table<()>,
    facts: Table<()>,
    max_parked: u32,
    max_warm: u32,
    max_inflight: u32,
    max_bytes: f64,
    cache: Vec<Entry>, // oldest first, active and newly fetched navigation excluded
    painted: bool,
    idle: bool,
    restricted: bool,
    hints: Vec<Hint>,
    flights: Vec<Request>,
    serial: u32,
    navigation: Option<Request>,
    ready: bool,
    issued: bool,
    // Only cleanup actions survive supersession. Compute FETCH and READY
    // at delivery, so an undrained queue can never start obsolete work.
    releases: VecDeque<Action>,
    last: Action,
}

impl State {
    fn cancel_speculation(&mut self) {
        self.hints.clear();
        for job in self.flights.drain(..) {
            self.releases.push_back(job.action(ZONE_ACTION_CANCEL));
        }
    }

    fn cancel_navigation(&mut self) {
        if let Some(job) = self.navigation.take() {
            self.releases.push_back(job.action(ZONE_ACTION_CANCEL));
        }
    }

    pub fn transition(&mut self, event: Event) {
        if !matches!(event, Event::Swap | Event::Hide(_) | Event::Lost | Event::Stop) {
            return;
        }

        self.cancel_navigation();
        self.cancel_speculation();
        // A swap or bfcache freeze keeps the device. Losing or retiring
        // the device invalidates even completed, parked GPU preparations.
        if !matches!(event, Event::Swap | Event::Hide(true)) {
            for entry in self.cache.drain(..) {
                self.releases.push_back(Action::evict(entry.id));
            }
        }

        if event == Event::Stop {
            self.active = 0;
            self.visited.clear();
            self.facts.clear();
        }
    }

    fn navigate(&mut self, id: u32, epoch: u32) -> u32 {
        if id == 0 || self.active == 0 {
            return 0;
        }

        self.cancel_navigation();

        // Never recycle a token, even across a router stop and restart.
        let Some(token) = self.serial.checked_add(1) else { return 0 };
        self.serial = token;

        self.hints.retain(|hint| hint.id != id);
        if let Some(i) = self.flights.iter().position(|job| job.id == id) {
            let prior = self.flights.swap_remove(i);
            self.releases.push_back(prior.action(ZONE_ACTION_CANCEL));
        }

        self.ready = self.ring(id) != ZONE_RING_COLD;
        self.issued = false;
        self.navigation = Some(Request { id, token, epoch });

        token
    }

    fn next(&mut self, epoch: u32, hidden: bool, swapping: bool) -> Option<Action> {
        if let Some(action) = self.releases.pop_front() {
            return Some(action);
        }
        if swapping {
            return None;
        }

        if let Some(job) = self.navigation {
            if self.issued {
                return None;
            }

            self.issued = true;
            return Some(job.action(if self.ready { ZONE_ACTION_READY } else { ZONE_ACTION_FETCH }));
        }

        self.prefetch(epoch, hidden)
    }

    fn finish(&mut self, id: u32, token: u32, epoch: u32, bytes: Option<f64>) -> bool {
        let matches = |job: &Request| job.token == token && job.id == id && job.epoch == epoch;

        if self.navigation.as_ref().is_some_and(matches) {
            if bytes.is_none() {
                self.navigation = None;
                return true;
            }

            if !self.issued || self.ready {
                return false;
            }

            self.ready = true;
            self.issued = false;
            return true;
        }

        let Some(i) = self.flights.iter().position(matches) else { return false };
        self.flights.swap_remove(i);
        if let Some(bytes) = bytes {
            self.retain(id, ZONE_RING_WARM, bytes, self.max_warm);
        }
        true
    }

    fn commit(&mut self, id: u32, token: u32, epoch: u32, parked_bytes: f64) -> bool {
        if !self.ready || !self.issued || !self.navigation.is_some_and(|job| {
            job.token == token && job.id == id && job.epoch == epoch
        }) {
            return false;
        }

        self.navigation = None;
        if id != self.active {
            self.cache.retain(|entry| entry.id != id);
            let previous = core::mem::replace(&mut self.active, id);
            self.visited.insert(id, ());
            self.retain(previous, ZONE_RING_PARKED, parked_bytes, self.max_parked);
        }

        true
    }
}

engine_api! {
    fn zone_start(&mut self, id: u32, max_parked: u32, max_warm: u32, max_inflight: u32, max_bytes: f64) -> bool {
        let zones = &mut self.zones;
        if self.stopped || self.persisted || id == 0 || zones.active != 0 || !zones.releases.is_empty()
            || !max_bytes.is_finite() || max_bytes < 0.0
        {
            return false;
        }

        zones.active = id;
        zones.visited.insert(id, ());
        zones.max_parked = max_parked;
        zones.max_warm = max_warm;
        zones.max_inflight = max_inflight;
        zones.max_bytes = max_bytes;

        zones.painted = false;
        zones.idle = false;
        zones.restricted = false;
        true
    }
    fn zone_stop(&mut self) -> () { self.zones.transition(crate::Event::Stop); }
    fn zone_mark_first_paint(&mut self) -> () { self.zones.painted = true; }
    fn zone_set_idle(&mut self, idle: bool) -> () { self.zones.idle = idle; }
    fn zone_set_network_policy(&mut self, save_data: bool, slow_link: bool) -> () {
        self.zones.restricted = save_data || slow_link;
        if self.zones.restricted { self.zones.cancel_speculation(); }
    }
    fn zone_hint(&mut self, id: u32, priority: u32) -> () {
        if !self.persisted { self.zones.hint(id, priority); }
    }
    fn zone_navigate(&mut self, id: u32) -> u32 {
        if self.persisted { return 0; }
        self.zones.navigate(id, self.route.epoch())
    }
    fn zone_fetched(&mut self, id: u32, token: u32, bytes: f64) -> bool {
        self.zones.finish(id, token, self.route.epoch(), Some(bytes))
    }
    fn zone_failed(&mut self, id: u32, token: u32) -> bool {
        self.zones.finish(id, token, self.route.epoch(), None)
    }
    fn zone_commit(&mut self, id: u32, token: u32, parked_bytes: f64) -> bool {
        self.zones.commit(id, token, self.route.epoch(), parked_bytes)
    }
    fn zone_ring(&mut self, id: u32) -> u32 { self.zones.ring(id) }
    fn zone_visited(&mut self, id: u32) -> bool { self.zones.visited.contains_key(&id) }
    fn zone_set_fact(&mut self, id: u32, value: bool) -> () {
        if self.zones.active == 0 { return; }
        if value { self.zones.facts.insert(id, ()); } else { self.zones.facts.remove(&id); }
    }
    fn zone_fact(&mut self, id: u32) -> bool { self.zones.facts.contains_key(&id) }
    fn zone_next(&mut self) -> u32 {
        let action = self.zones.next(self.route.epoch(), self.hidden, self.swapping).unwrap_or_default();
        if action.kind == ZONE_ACTION_EVICT { self.page_evict(action.id); }
        self.zones.last = action;
        self.zones.last.kind
    }
    fn zone_action_id(&mut self) -> u32 { self.zones.last.id }
    fn zone_action_token(&mut self) -> u32 { self.zones.last.token }
    fn zone_pending(&mut self, token: u32) -> bool {
        self.zones.navigation.is_some_and(|job| job.token == token)
    }
}

#[cfg(test)]
mod tests;
