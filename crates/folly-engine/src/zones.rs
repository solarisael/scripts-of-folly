use crate::Event;
use alloc::vec::Vec;

mod cache;

pub const ZONE_RING_COLD: u32 = 0;
pub const ZONE_RING_PREFETCHING: u32 = 1;
pub const ZONE_RING_WARM: u32 = 2;
pub const ZONE_RING_ACTIVE: u32 = 3;
pub const ZONE_RING_PARKED: u32 = 4;
// A parked zone that the host keeps in the document, hidden and inert. It
// has the budget and the eviction order of a parked zone.
pub const ZONE_RING_OCCLUDED: u32 = 5;

pub const ZONE_ACTION_FETCH: u32 = 1;
pub const ZONE_ACTION_CANCEL: u32 = 2;
pub const ZONE_ACTION_READY: u32 = 3;
pub const ZONE_ACTION_EVICT: u32 = 4;

const MAX_HINTS: usize = 256;
const MAX_VISITED: usize = 1024;
const MAX_FACTS: usize = 1024;
const UNLIMITED: u64 = u64::MAX;

struct Hint {
    id: u32,
    priority: u32,
}

#[derive(Clone, Copy)]
struct Entry {
    id: u32,
    ring: u32,
    bytes: u64,
    occluded: bool,
}

#[derive(Clone, Copy, PartialEq)]
struct Request {
    id: u32,
    token: u32,
    epoch: u32,
}

// Resident and Fetched both await READY, but only Fetched already owns a host job.
enum Stage {
    Cold,
    Resident,
    Fetching,
    Fetched,
    Ready,
}

struct Navigation {
    job: Request,
    stage: Stage,
}

#[derive(Clone, Copy, Default)]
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
    visited: Vec<u32>,
    facts: Vec<u32>,
    max_parked: u32,
    max_warm: u32,
    max_inflight: u32,
    max_bytes: u64,
    cache: Vec<Entry>, // oldest first, active and newly fetched navigation excluded
    painted: bool,
    idle: bool,
    restricted: bool,
    hints: Vec<Hint>,
    flights: Vec<Request>,
    serial: u32,
    navigation: Option<Navigation>,
    // Only cleanup actions survive supersession. Compute FETCH and READY
    // at delivery, so an undrained queue can never start obsolete work.
    releases: Vec<Action>,
    head: usize,
    last: Action,
}

impl State {
    fn cancel_speculation(&mut self) {
        self.hints.clear();
        for job in &self.flights {
            self.releases.push(job.action(ZONE_ACTION_CANCEL));
        }
        self.flights.clear();
    }

    fn cancel_navigation(&mut self) {
        if let Some(nav) = self.navigation.take()
            && !matches!(nav.stage, Stage::Cold | Stage::Resident)
        {
            self.releases.push(nav.job.action(ZONE_ACTION_CANCEL));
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
            for entry in &self.cache {
                self.releases.push(Action::evict(entry.id));
            }
            self.cache.clear();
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

        let (job, stage) = if let Some(i) = self.flights.iter().position(|job| job.id == id) {
            (self.flights.swap_remove(i), Stage::Fetching)
        } else {
            // Exhaustion must not revoke the last valid navigation.
            let Some(token) = self.serial.checked_add(1) else { return 0 };
            self.serial = token;

            if let Some(i) = self.hints.iter().position(|hint| hint.id == id) {
                self.hints.remove(i);
            }
            let resident = self.active == id || self.cache.iter().any(|entry| entry.id == id);
            (Request { id, token, epoch }, if resident { Stage::Resident } else { Stage::Cold })
        };

        self.cancel_navigation();
        self.navigation = Some(Navigation { job, stage });
        job.token
    }

    fn next(&mut self, epoch: u32, hidden: bool, swapping: bool) -> Option<Action> {
        if let Some(&action) = self.releases.get(self.head) {
            self.head += 1;

            let remaining = self.releases.len() - self.head;
            if remaining == 0 || (self.head >= 64 && self.head >= remaining) {
                self.releases.copy_within(self.head.., 0);
                self.releases.truncate(remaining);
                self.head = 0;
            }

            return Some(action);
        }

        if swapping {
            return None;
        }

        let Some(nav) = &mut self.navigation else { return self.prefetch(epoch, hidden) };

        let (kind, next) = match nav.stage {
            Stage::Cold => (ZONE_ACTION_FETCH, Stage::Fetching),
            Stage::Resident | Stage::Fetched => (ZONE_ACTION_READY, Stage::Ready),
            Stage::Fetching | Stage::Ready => return None,
        };

        nav.stage = next;
        Some(nav.job.action(kind))
    }

    fn finish(&mut self, id: u32, token: u32, epoch: u32, bytes: Option<f64>) -> bool {
        let job = Request { id, token, epoch };

        if let Some(nav) = self.navigation.as_mut().filter(|nav| nav.job == job) {
            if bytes.is_none() {
                self.navigation = None;
            } else if matches!(nav.stage, Stage::Fetching) {
                nav.stage = Stage::Fetched;
            } else {
                return false;
            }

            return true;
        }

        let Some(i) = self.flights.iter().position(|flight| *flight == job) else { return false };
        self.flights.swap_remove(i);
        if let Some(bytes) = bytes {
            self.retain(id, ZONE_RING_WARM, bytes, self.max_warm);
        }
        true
    }

    fn commit(&mut self, id: u32, token: u32, epoch: u32, parked_bytes: f64) -> bool {
        let job = Request { id, token, epoch };

        if !self.navigation.as_ref().is_some_and(|nav| nav.job == job && matches!(nav.stage, Stage::Ready)) {
            return false;
        }

        self.navigation = None;

        if id != self.active {
            if let Some(i) = self.cache.iter().position(|entry| entry.id == id) {
                self.cache.remove(i);
            }

            let previous = core::mem::replace(&mut self.active, id);
            cache::remember(&mut self.visited, id, true, MAX_VISITED);
            self.retain(previous, ZONE_RING_PARKED, parked_bytes, self.max_parked);
        }

        true
    }
}

engine_api! {
    fn zone_start(&mut self, id: u32, max_parked: u32, max_warm: u32, max_inflight: u32, max_bytes: f64) -> bool {
        let zones = &mut self.zones;
        if self.stopped || self.persisted || id == 0 || zones.active != 0 || !zones.releases.is_empty()
            || !(0.0..u64::MAX as f64).contains(&max_bytes)
        {
            return false;
        }

        zones.active = id;
        zones.visited.push(id);
        zones.max_parked = max_parked;
        zones.max_warm = max_warm;
        zones.max_inflight = max_inflight;
        zones.max_bytes = if max_bytes == 0.0 { UNLIMITED } else { max_bytes as u64 };

        zones.painted = false;
        zones.idle = false;
        true
    }
    fn zone_stop(&mut self) -> () { self.zones.transition(crate::Event::Stop); }
    fn zone_mark_first_paint(&mut self) -> () { self.zones.painted = true; }
    fn zone_set_idle(&mut self, idle: bool) -> () { self.zones.idle = idle; }
    fn zone_set_network_policy(&mut self, save_data: bool, slow_link: bool) -> () {
        self.zones.restricted = save_data || slow_link;
        if self.zones.restricted { self.zones.cancel_speculation(); }
    }
    fn zone_hint(&mut self, id: u32, priority: u32) -> bool {
        !self.persisted && self.zones.hint(id, priority)
    }
    fn zone_navigate(&mut self, id: u32) -> u32 {
        if self.persisted { return 0; }
        self.zones.navigate(id, self.route.epoch())
    }
    fn zone_fetched(&mut self, id: u32, token: u32, bytes: f64) -> bool {
        bytes.is_finite() && bytes >= 0.0 && self.zones.finish(id, token, self.route.epoch(), Some(bytes))
    }
    fn zone_failed(&mut self, id: u32, token: u32) -> bool {
        self.zones.finish(id, token, self.route.epoch(), None)
    }
    fn zone_commit(&mut self, id: u32, token: u32, parked_bytes: f64) -> bool {
        self.zones.commit(id, token, self.route.epoch(), parked_bytes)
    }
    fn zone_ring(&mut self, id: u32) -> u32 { self.zones.ring(id) }
    fn zone_set_occluded(&mut self, id: u32, occluded: bool) -> bool {
        if self.persisted { return false; }
        let Some(entry) = self.zones.cache.iter_mut().find(|entry| entry.id == id && entry.ring == ZONE_RING_PARKED)
        else { return false };

        entry.occluded = occluded;
        true
    }
    fn zone_known(&mut self, id: u32) -> bool {
        let zones = &self.zones;
        zones.visited.contains(&id) || zones.ring(id) != ZONE_RING_COLD
            || zones.hints.iter().any(|hint| hint.id == id)
            || zones.releases[zones.head..].iter().any(|action| action.id == id)
    }
    fn zone_visited(&mut self, id: u32) -> bool { self.zones.visited.contains(&id) }
    fn zone_set_fact(&mut self, id: u32, value: bool) -> () {
        if self.persisted || self.zones.active == 0 { return; }
        cache::remember(&mut self.zones.facts, id, value, MAX_FACTS);
    }
    fn zone_fact(&mut self, id: u32) -> bool { self.zones.facts.contains(&id) }
    fn zone_next(&mut self) -> u32 {
        let action = self.zones.next(self.route.epoch(), self.hidden, self.swapping).unwrap_or_default();
        if action.kind == ZONE_ACTION_EVICT { self.page_evict(action.id); }
        self.zones.last = action;
        self.zones.last.kind
    }
    fn zone_action_id(&mut self) -> u32 { self.zones.last.id }
    fn zone_action_token(&mut self) -> u32 { self.zones.last.token }
    fn zone_pending(&mut self, token: u32) -> bool {
        self.zones.navigation.as_ref().is_some_and(|nav| nav.job.token == token)
    }
}

#[cfg(test)]
mod tests;
