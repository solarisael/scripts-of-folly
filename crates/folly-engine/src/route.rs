use crate::Event;
use alloc::collections::BTreeMap;
use alloc::vec::Vec;

// Opening tokens and callback ids never overlap the two reserved results.
pub const ROUTE_ACTION_NONE: u32 = 0;
pub const ROUTE_ACTION_RETIRE: u32 = 1;
pub const ROUTE_ACTION_DROP: u32 = 2;
pub const ROUTE_ACTION_DEFER: u32 = 3;
pub const ROUTE_ACTION_RUN: u32 = 4;

pub const SESSION_ACTION_STALE: u32 = 0;
pub const SESSION_ACTION_KEEP: u32 = 1;
pub const SESSION_ACTION_CLOSE: u32 = 2;

const FIRST_TOKEN: u32 = 2;
const VISIT: u32 = 0;
const RECOVERY_MS: f64 = 100.0;

fn current(epoch: u32, scope: u32) -> bool {
    scope == VISIT || scope == epoch
}

// The host sees only a generation, never a slab index. There are normally
// one or two loader families. Keep live slots dense, reusing the storage but
// never the generation, even if a native completion is arbitrarily late.
#[derive(Default)]
struct Sessions {
    generation: u32,
    slots: Vec<Session>,
}

#[derive(Default)]
struct Session {
    handle: u32,
    ready: bool,
    published: bool,
    live: u32,
    waiting: BTreeMap<u32, u32>, // ticket -> scope
}

impl Sessions {
    fn open(&mut self) -> u32 {
        let Some(handle) = self.generation.max(FIRST_TOKEN - 1).checked_add(1) else {
            return 0;
        };

        self.generation = handle;

        self.slots.push(Session {
            handle,
            ..Session::default()
        });

        handle
    }

    fn get(&mut self, handle: u32) -> Option<&mut Session> {
        self.slots.iter_mut().find(|slot| slot.handle == handle)
    }

    fn close(&mut self, handle: u32) -> bool {
        let Some(index) = self.slots.iter().position(|slot| slot.handle == handle) else {
            return false;
        };

        self.slots.swap_remove(index);
        true
    }

    fn refuse(&mut self, handle: u32, ticket: u32) -> u32 {
        let Some(session) = self.get(handle) else {
            return SESSION_ACTION_STALE;
        };

        if session.waiting.remove(&ticket).is_none() {
            return SESSION_ACTION_STALE;
        }
        if session.published || !session.waiting.is_empty() {
            return SESSION_ACTION_KEEP;
        }

        self.close(handle);
        SESSION_ACTION_CLOSE
    }
}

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
    sessions: Sessions,
}

impl State {
    pub fn new() -> Self {
        Self {
            epoch: 1,
            serial: FIRST_TOKEN - 1,
            stopped: false,
            recovery: 0,
            posted: false,
            opening: 0,
            scope: VISIT,
            frame: 0,
            cutoff: 0,
            sessions: Sessions::default(),
        }
    }

    pub fn epoch(&self) -> u32 {
        self.epoch
    }

    pub fn recovery(&self) -> u32 {
        self.recovery
    }

    fn token(&mut self) -> u32 {
        self.serial = self.serial.wrapping_add(1).max(FIRST_TOKEN);
        self.serial
    }

    pub fn transition(&mut self, event: Event) {
        if self.stopped {
            return;
        }
        match event {
            Event::Swap => {
                self.epoch = self.epoch.wrapping_add(1).max(1);
                self.recovery = 0;
                if self.scope != VISIT {
                    self.opening = 0;
                }
            }
            Event::Stop => {
                self.stopped = true;
                self.opening = 0;
                self.posted = false;
                self.frame = 0;
                self.cutoff = 0;
                self.recovery = 0;
                self.sessions.slots.clear();
            }
            Event::Lost => self.recovery = self.token(),
            Event::Show | Event::Visibility(false) => self.recovery = 0,
            Event::Hide(false) => {
                self.sessions.slots.clear();
                self.recovery = 0;
            }
            Event::Swapped | Event::Hide(true) | Event::Visibility(true) => {}
        }
    }

    fn advance(&mut self, retiring: bool, scope: u32, waiting: bool) -> u32 {
        if !core::mem::take(&mut self.posted) {
            return ROUTE_ACTION_NONE;
        }
        if retiring {
            return ROUTE_ACTION_RETIRE;
        }
        if !waiting || self.opening != 0 || !current(self.epoch, scope) {
            return ROUTE_ACTION_NONE;
        }

        self.scope = scope;
        self.opening = self.token();
        self.opening
    }

    fn cancel(&mut self, token: u32) -> bool {
        if token < FIRST_TOKEN || token != self.opening {
            return false;
        }

        self.opening = 0;
        true
    }

    fn dispatch(&self, id: u32, scope: u32) -> u32 {
        if self.stopped || id < FIRST_TOKEN || !current(self.epoch, scope) {
            return ROUTE_ACTION_DROP;
        }

        // A callback registered during dispatch belongs to the next tick.
        if self.cutoff == 0 || id.wrapping_sub(self.cutoff) as i32 > 0 {
            return ROUTE_ACTION_DEFER;
        }

        ROUTE_ACTION_RUN
    }

    fn join(&mut self, handle: u32, scope: u32) -> u32 {
        if self.stopped || self.recovery != 0 || !current(self.epoch, scope) {
            return 0;
        }

        let Some(session) = self.sessions.get(handle) else {
            return 0;
        };

        let ticket = self.serial.wrapping_add(1).max(FIRST_TOKEN);

        if session.waiting.contains_key(&ticket) {
            return 0;
        }

        self.serial = ticket;
        session.waiting.insert(ticket, scope);

        ticket
    }

    fn publish(&mut self, handle: u32, ticket: u32) -> bool {
        let Some(session) = self.sessions.get(handle) else {
            return false;
        };

        let Some(&scope) = session.waiting.get(&ticket) else {
            return false;
        };

        if !session.ready || !current(self.epoch, scope) || session.live == u32::MAX {
            return false;
        }

        session.waiting.remove(&ticket);
        session.published = true;
        session.live += 1;

        true
    }

    #[cfg(test)]
    pub fn assert_invariants(&self) {
        assert_ne!(self.epoch, 0);
        for id in [self.frame, self.cutoff, self.opening, self.recovery] {
            assert!(id == 0 || id >= FIRST_TOKEN);
        }
        assert!(self.opening == 0 || current(self.epoch, self.scope));
        if self.stopped {
            assert!(!self.posted);
            assert_eq!(
                (self.opening, self.frame, self.cutoff, self.recovery),
                (0, 0, 0, 0)
            );
            assert!(self.sessions.slots.is_empty());
        }
        for session in &self.sessions.slots {
            assert!(session.handle >= FIRST_TOKEN);
            assert!(session.live == 0 || session.published);
            assert!(!session.published || session.ready);
            assert!(session.waiting.keys().all(|&ticket| ticket >= FIRST_TOKEN));
        }
    }
}

engine_api! {
    fn route_recovery(&mut self) -> u32 { self.route.recovery() }
    fn route_recovery_ms(&mut self) -> f64 { RECOVERY_MS }

    fn route_recovered(&mut self, token: u32) -> bool {
        if token < FIRST_TOKEN || token != self.route.recovery {
            return false;
        }
        self.route.recovery = 0;
        true
    }

    fn route_post(&mut self, retiring: bool, waiting: bool) -> bool {
        let route = &mut self.route;
        if route.stopped || route.posted || !(retiring || (waiting && route.opening == 0)) {
            return false;
        }
        route.posted = true;
        true
    }

    fn route_advance(&mut self, retiring: bool, epoch: u32, waiting: bool) -> u32 {
        self.route.advance(retiring, epoch, waiting)
    }

    fn route_finish(&mut self, token: u32, epoch: u32) -> bool {
        self.route.scope == epoch && self.route.cancel(token)
    }

    fn route_cancel(&mut self, token: u32) -> bool { self.route.cancel(token) }
    fn route_current(&mut self, epoch: u32) -> bool {
        !self.route.stopped && current(self.route.epoch, epoch)
    }

    fn route_callback(&mut self) -> u32 {
        if self.route.stopped { 0 } else { self.route.token() }
    }

    fn route_request_frame(&mut self) -> u32 {
        let route = &mut self.route;
        if route.stopped || route.frame != 0 {
            return 0;
        }
        route.frame = route.token();
        route.frame
    }

    fn route_tick(&mut self, token: u32) -> bool {
        let route = &mut self.route;
        if route.stopped || token < FIRST_TOKEN || token != route.frame {
            return false;
        }
        route.frame = 0;
        route.cutoff = route.serial;
        true
    }

    fn route_dispatch(&mut self, id: u32, epoch: u32) -> u32 {
        self.route.dispatch(id, epoch)
    }

    fn route_cancel_frame(&mut self) -> bool {
        core::mem::take(&mut self.route.frame) != 0
    }

    fn session_open(&mut self) -> u32 {
        if self.route.stopped || self.route.recovery != 0 {
            return 0;
        }
        self.route.sessions.open()
    }

    fn session_join(&mut self, handle: u32, epoch: u32) -> u32 {
        self.route.join(handle, epoch)
    }

    fn session_ready(&mut self, handle: u32) -> bool {
        let Some(session) = self.route.sessions.get(handle) else {
            return false;
        };
        !core::mem::replace(&mut session.ready, true)
    }

    fn session_is_ready(&mut self, handle: u32) -> bool {
        self.route.sessions.get(handle).is_some_and(|s| s.ready)
    }

    fn session_publish(&mut self, handle: u32, ticket: u32) -> bool {
        self.route.publish(handle, ticket)
    }

    fn session_refuse(&mut self, handle: u32, ticket: u32) -> u32 {
        self.route.sessions.refuse(handle, ticket)
    }

    fn session_release(&mut self, handle: u32) -> bool {
        let Some(session) = self.route.sessions.get(handle) else {
            return false;
        };
        if session.live == 0 {
            return false;
        }
        session.live -= 1;
        true
    }

    fn session_close(&mut self, handle: u32) -> bool { self.route.sessions.close(handle) }
    fn session_closed(&mut self, handle: u32) -> bool {
        self.route.sessions.get(handle).is_none()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DocumentEngine;

    #[test]
    fn draining_cannot_free_the_winner() {
        let mut e = DocumentEngine::new();
        assert!(e.route_post(false, true));
        let late = e.route_advance(false, 1, true);
        assert_eq!(e.route_swap(), 2);
        assert!(e.route_post(false, true));
        let winner = e.route_advance(false, 2, true);
        assert!(!e.route_finish(late, 1));
        assert!(!e.route_finish(winner, 1));
        assert!(e.route_finish(winner, 2));
    }

    #[test]
    fn stopped_and_reserved_tokens_never_dispatch_or_rearm() {
        let mut e = DocumentEngine::new();
        let first = e.on_device_lost();
        e.route_swap();
        assert_eq!(e.route_recovery(), 0);
        let second = e.on_device_lost();
        assert!(!e.route_recovered(first));
        assert_eq!(e.route_recovery(), second);
        let callback = e.route_callback();
        let frame = e.route_request_frame();
        for id in [0, 1] {
            assert!(!e.route_tick(id));
            assert!(!e.route_recovered(id));
            assert_eq!(e.route_dispatch(id, VISIT), ROUTE_ACTION_DROP);
        }
        assert!(e.route_tick(frame));
        assert_eq!(e.route_dispatch(callback, VISIT), ROUTE_ACTION_RUN);
        let queued = e.route_request_frame();
        e.engine_stop();
        assert!(!e.route_tick(queued));
        assert_eq!(e.route_dispatch(callback, VISIT), ROUTE_ACTION_DROP);
        assert_eq!(e.route_request_frame(), 0);
        assert_eq!(e.route_callback(), 0);
        assert!(!e.route_recovered(second));
        assert_eq!(e.route_recovery(), 0);
    }

    #[test]
    fn closed_generations_cannot_change_a_reused_slot() {
        let mut e = DocumentEngine::new();
        let old = e.session_open();
        let ticket = e.session_join(old, VISIT);
        assert_eq!(e.session_refuse(old, ticket), SESSION_ACTION_CLOSE);
        let winner = e.session_open();
        assert_ne!(winner, old);
        let fresh = e.session_join(winner, VISIT);
        assert!(e.session_ready(winner));
        assert!(e.session_publish(winner, fresh));
        for handle in [0, 1, old] {
            assert!(!e.session_ready(handle));
            assert_eq!(e.session_join(handle, VISIT), 0);
            assert_eq!(e.session_refuse(handle, ticket), SESSION_ACTION_STALE);
            assert!(!e.session_publish(handle, fresh));
            assert!(!e.session_release(handle));
            assert!(!e.session_close(handle));
            assert!(e.session_closed(handle));
        }
        assert!(e.session_release(winner));
        assert!(!e.session_closed(winner));
        e.engine_stop();
        assert!(e.session_closed(winner));
        assert_eq!(e.session_join(winner, VISIT), 0);
        assert_eq!(e.session_open(), 0);
    }

    #[test]
    fn unload_retires_all_families_without_stopping_future_admission() {
        let mut e = DocumentEngine::new();
        let mut open = Vec::new();

        for _ in 0..300 {
            let handle = e.session_open();
            assert!(handle >= FIRST_TOKEN);
            assert!(e.session_ready(handle));
            open.push(handle);
        }

        e.page_hide(true);
        assert!(open.iter().all(|&h| e.session_is_ready(h)));
        e.page_show();
        e.page_hide(false);
        let fresh = e.session_open();
        assert!(open.iter().all(|&h| e.session_closed(h)));
        assert!(e.session_ready(fresh));
    }

    #[test]
    fn a_visit_can_publish_once_and_survive_zero_live_leases() {
        let mut e = DocumentEngine::new();
        let handle = e.session_open();
        let old = e.session_join(handle, 1);
        let visit = e.session_join(handle, VISIT);
        assert!(e.session_ready(handle));
        e.route_swap();
        assert!(!e.session_publish(handle, old));
        assert_eq!(e.session_refuse(handle, old), SESSION_ACTION_KEEP);
        assert!(e.session_publish(handle, visit));
        assert!(!e.session_publish(handle, visit));
        assert!(e.session_release(handle));
        assert!(!e.session_release(handle));
        let next = e.session_join(handle, 2);
        assert!(e.session_publish(handle, next));
    }
}
