use crate::Event;
use alloc::vec::Vec;

pub const PAGE_ACTION_HOLD: u32 = 1;
pub const PAGE_ACTION_CLEAR_HOLD: u32 = 2;
pub const PAGE_ACTION_DROP: u32 = 4;
pub const PAGE_ACTION_DETACH: u32 = 8;
pub const PAGE_ACTION_OPEN: u32 = 16;
pub const PAGE_ACTION_ACCEPT: u32 = 32;
pub const PAGE_ACTION_ATTACH: u32 = 64;
pub const PAGE_ACTION_RECOVER: u32 = 128;
pub const PAGE_ACTION_RETRY: u32 = 256;
pub const PAGE_ACTION_PAUSE: u32 = 512;
pub const PAGE_ACTION_RESUME: u32 = 1024;
pub const PAGE_ACTION_CLEAR_RETRY: u32 = 2048;
pub const PAGE_ACTION_TRANSIENT: u32 = 4096;
pub const PAGE_ACTION_INVALID: u32 = 8192;

pub const ZONE_STATE_EMPTY: u32 = 0;
pub const ZONE_STATE_ACTIVE: u32 = 1;
pub const ZONE_STATE_PARKED: u32 = 2;

const HOLD_MS: f64 = 1500.0;
const RETRY_MS: f64 = 250.0;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Device {
    Idle,
    Opening,
    Ready,
    // A navigation or visibility interruption is not a failed attempt.
    Suspended,
    Failed,
    Stopped,
}

// Zone IDs are sparse host keys, not allocation sizes. Zero clients parks
// one entry. The client releases its handles before leaving, so eviction is
// synchronous: remove the entry without retiring the shared device.
struct Zone {
    id: u32,
    clients: u32,
}

pub struct State {
    zones: Vec<Zone>,
    clients: u32,
    device: Device,
    epoch: u32,
    serial: u32,
    hold: u32,
    retry: u32,
    retried: bool,
    hidden: bool,
    swapping: bool,
    pending: u32,
}

impl State {
    pub fn new() -> Self {
        Self {
            zones: Vec::new(),
            clients: 0,
            device: Device::Idle,
            epoch: 1,
            serial: 0,
            hold: 0,
            retry: 0,
            retried: false,
            hidden: false,
            swapping: false,
            pending: 0,
        }
    }

    fn active(&self) -> bool {
        self.clients != 0 && !self.hidden && !self.swapping && self.device != Device::Stopped
    }

    fn zone(&self, id: u32) -> Result<usize, usize> {
        self.zones.binary_search_by_key(&id, |zone| zone.id)
    }

    fn zone_state(&self, id: u32) -> u32 {
        match self.zone(id).ok().and_then(|index| self.zones.get(index)) {
            Some(zone) if zone.clients == 0 => ZONE_STATE_PARKED,
            Some(_) => ZONE_STATE_ACTIVE,
            None => ZONE_STATE_EMPTY,
        }
    }

    fn evict(&mut self, id: u32) -> bool {
        let Ok(index) = self.zone(id) else {
            return false;
        };
        if !self.zones.get(index).is_some_and(|zone| zone.clients == 0) {
            return false;
        }

        self.zones.remove(index);
        true
    }

    fn next_timer(&mut self) -> u32 {
        self.serial = self.serial.wrapping_add(1).max(1);
        self.serial
    }

    fn cancel_retry(&mut self) -> u32 {
        if core::mem::take(&mut self.retry) == 0 {
            return 0;
        }

        self.pending &= !PAGE_ACTION_RETRY;
        PAGE_ACTION_CLEAR_RETRY
    }

    fn join(&mut self, id: u32) -> u32 {
        if self.device == Device::Stopped || self.clients == u32::MAX {
            return PAGE_ACTION_INVALID;
        }

        match self.zone(id) {
            Ok(index) => {
                let Some(zone) = self.zones.get_mut(index) else {
                    return PAGE_ACTION_INVALID;
                };
                zone.clients += 1;
            }
            Err(index) => self.zones.insert(index, Zone { id, clients: 1 }),
        }

        self.clients += 1;

        if self.clients != 1 {
            // A non-persisted pagehide can be followed by a visible join
            // without a pageshow (for example, an aborted navigation).
            return if self.device == Device::Suspended {
                self.rearm()
            } else {
                0
            };
        }

        let mut actions = PAGE_ACTION_ATTACH;

        if core::mem::take(&mut self.hold) != 0 {
            actions |= PAGE_ACTION_CLEAR_HOLD;
        }

        if matches!(self.device, Device::Failed | Device::Suspended) {
            self.device = Device::Idle;
        }

        self.retried = false;

        actions
    }

    fn leave(&mut self, id: u32) -> u32 {
        let Some(zone) = self
            .zone(id)
            .ok()
            .and_then(|index| self.zones.get_mut(index))
        else {
            return PAGE_ACTION_INVALID;
        };
        if zone.clients == 0 {
            return PAGE_ACTION_INVALID;
        }

        zone.clients -= 1;
        self.clients -= 1;

        if self.clients != 0 {
            return 0;
        }

        self.pending &= !(PAGE_ACTION_PAUSE | PAGE_ACTION_RESUME | PAGE_ACTION_CLEAR_HOLD);
        self.hold = self.next_timer();
        self.cancel_retry() | PAGE_ACTION_HOLD
    }

    fn retire(&mut self, device: Device) -> u32 {
        self.device = device;
        self.epoch = self.epoch.wrapping_add(1).max(1);
        PAGE_ACTION_DROP
    }

    fn close(&mut self, device: Device) -> u32 {
        let mut actions = self.cancel_retry();

        if core::mem::take(&mut self.hold) != 0 {
            actions |= PAGE_ACTION_CLEAR_HOLD;
        }

        self.pending &= !(PAGE_ACTION_PAUSE | PAGE_ACTION_RESUME | PAGE_ACTION_HOLD);

        self.zones = Vec::new();
        self.clients = 0;
        self.retried = false;

        actions | PAGE_ACTION_DETACH | self.retire(device)
    }

    fn expire(&mut self, token: u32) -> u32 {
        if token == 0 || token != self.hold {
            return PAGE_ACTION_INVALID;
        }

        self.close(Device::Idle)
    }

    fn begin(&mut self) -> u32 {
        if self.device != Device::Idle || !self.active() {
            return 0;
        }

        self.device = Device::Opening;
        PAGE_ACTION_OPEN
    }

    fn accept(&mut self, token: u32) -> u32 {
        if token != self.epoch || self.device != Device::Opening {
            return PAGE_ACTION_INVALID;
        }

        self.device = Device::Ready;
        self.retried = false;
        PAGE_ACTION_ACCEPT | PAGE_ACTION_ATTACH
    }

    fn fail(&mut self, token: u32) -> u32 {
        if token != self.epoch || !matches!(self.device, Device::Opening | Device::Ready) {
            return PAGE_ACTION_INVALID;
        }

        if !self.active() {
            return self.retire(Device::Suspended) | PAGE_ACTION_TRANSIENT;
        }

        let drop = self.retire(Device::Failed);

        if self.retried {
            return drop;
        }

        self.retried = true;
        self.pending &= !PAGE_ACTION_CLEAR_RETRY;
        self.retry = self.next_timer();

        drop | PAGE_ACTION_RETRY | PAGE_ACTION_TRANSIENT
    }

    fn rearm(&mut self) -> u32 {
        if !self.active() || !matches!(self.device, Device::Failed | Device::Suspended) {
            return 0;
        }

        self.device = Device::Idle;
        self.cancel_retry() | PAGE_ACTION_RECOVER
    }

    fn retry(&mut self, token: u32) -> u32 {
        if token == 0 || token != self.retry {
            return PAGE_ACTION_INVALID;
        }

        self.rearm()
    }

    fn interrupt(&mut self) -> u32 {
        let mut actions = self.cancel_retry();

        if self.device == Device::Opening {
            actions |= self.retire(Device::Suspended) | PAGE_ACTION_TRANSIENT;
        }

        actions
    }

    fn pause(&mut self) -> u32 {
        let actions = self.interrupt();

        if self.clients == 0 {
            return actions;
        }

        self.pending &= !PAGE_ACTION_RESUME;
        actions | PAGE_ACTION_PAUSE
    }

    fn resume(&mut self) -> u32 {
        if !self.active() {
            return 0;
        }

        self.pending &= !PAGE_ACTION_PAUSE;
        self.retried = false;
        PAGE_ACTION_ATTACH | PAGE_ACTION_RESUME | self.rearm()
    }

    pub fn transition(&mut self, event: Event, hidden: bool) {
        if self.device == Device::Stopped {
            return;
        }

        let attached = self.clients != 0 || self.hold != 0;
        self.hidden = hidden;
        let actions = match event {
            Event::Swap => {
                self.swapping = true;
                self.interrupt()
            }
            Event::Swapped => {
                self.swapping = false;
                self.resume()
            }
            Event::Hide(false) if !attached => 0,
            Event::Hide(false) if self.clients == 0 => self.close(Device::Idle),
            Event::Hide(false) => {
                self.cancel_retry() | self.retire(Device::Suspended) | PAGE_ACTION_TRANSIENT
            }
            Event::Hide(true) | Event::Show | Event::Visibility(_) => {
                if hidden {
                    self.pause()
                } else {
                    self.resume()
                }
            }
            Event::Lost if matches!(self.device, Device::Opening | Device::Ready) => {
                self.fail(self.epoch)
            }
            Event::Lost => 0,
            Event::Stop => self.close(Device::Stopped),
        };

        // An initial visibility sync can precede the first page listener.
        if attached {
            self.pending |= actions;
        }
    }

    #[cfg(test)]
    pub(crate) fn assert_invariants(&self) {
        assert!(
            self.zones
                .iter()
                .zip(self.zones.iter().skip(1))
                .all(|(a, b)| a.id < b.id)
        );
        assert_eq!(
            self.clients,
            self.zones.iter().map(|zone| zone.clients).sum::<u32>()
        );

        if self.hold != 0 {
            assert_eq!(self.clients, 0);
        }
        if self.retry != 0 {
            assert!(self.active() && self.retried && self.device == Device::Failed);
        }
        if self.device == Device::Opening {
            assert!(!self.hidden && !self.swapping);
        }
        if self.device == Device::Stopped {
            assert!(self.zones.is_empty() && self.hold == 0 && self.retry == 0);
        }
    }
}

engine_api! {
    fn page_join(&mut self, zone: u32) -> u32 { self.page.join(zone) }
    fn page_leave(&mut self, zone: u32) -> u32 { self.page.leave(zone) }
    fn page_zone(&mut self, zone: u32) -> u32 { self.page.zone_state(zone) }
    fn page_evict(&mut self, zone: u32) -> bool { self.page.evict(zone) }
    fn page_clients(&mut self) -> u32 { self.page.clients }
    fn page_hold(&mut self) -> u32 { self.page.hold }
    fn page_hold_ms(&mut self) -> f64 { HOLD_MS }
    fn page_expire(&mut self, hold: u32) -> u32 { self.page.expire(hold) }
    fn page_retry_token(&mut self) -> u32 { self.page.retry }
    fn page_retry_ms(&mut self) -> f64 { RETRY_MS }
    fn page_retry(&mut self, retry: u32) -> u32 { self.page.retry(retry) }
    fn page_rearm(&mut self) -> u32 { self.page.rearm() }
    fn page_epoch(&mut self) -> u32 { self.page.epoch }
    fn page_active(&mut self) -> bool { self.page.active() }
    fn page_alive(&mut self, token: u32) -> bool {
        self.page.device != Device::Stopped && self.page.epoch == token
    }
    fn page_ready(&mut self) -> bool { self.page.device == Device::Ready }
    fn page_failed(&mut self) -> bool {
        matches!(self.page.device, Device::Suspended | Device::Failed | Device::Stopped)
    }
    fn page_begin(&mut self) -> u32 { self.page.begin() }
    fn page_accept(&mut self, token: u32) -> u32 { self.page.accept(token) }
    fn page_fail(&mut self, token: u32) -> u32 { self.page.fail(token) }
    fn page_take_actions(&mut self) -> u32 { core::mem::take(&mut self.page.pending) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ready() -> State {
        let mut page = State::new();
        page.join(0);
        assert_eq!(page.begin(), PAGE_ACTION_OPEN);
        assert_ne!(page.accept(page.epoch) & PAGE_ACTION_ACCEPT, 0);
        page
    }

    #[test]
    fn sparse_zones_park_and_evict_without_retiring_the_page() {
        let mut page = ready();
        let epoch = page.epoch;

        for id in 1..=512 {
            assert_eq!(page.join(id), 0);
        }
        page.join(u32::MAX);
        page.join(u32::MAX);
        page.leave(u32::MAX);
        assert!(!page.evict(u32::MAX));
        assert_eq!(page.leave(u32::MAX), 0);
        assert_eq!(page.zone_state(u32::MAX), ZONE_STATE_PARKED);
        assert!(page.evict(u32::MAX));
        assert_eq!(page.zone_state(u32::MAX), ZONE_STATE_EMPTY);
        assert_eq!(page.leave(u32::MAX), PAGE_ACTION_INVALID);
        assert_eq!(page.clients, 513);
        assert!(page.device == Device::Ready && page.epoch == epoch);
        page.assert_invariants();
    }

    #[test]
    fn hold_expiry_preserves_visibility_and_does_not_retain_zones() {
        let mut page = ready();

        page.transition(Event::Visibility(true), true);
        assert_eq!(page.leave(0), PAGE_ACTION_HOLD);
        let stale = page.hold;
        assert_ne!(page.join(17) & PAGE_ACTION_CLEAR_HOLD, 0);
        page.leave(17);
        assert_eq!(page.expire(stale), PAGE_ACTION_INVALID);
        assert_ne!(page.expire(page.hold) & PAGE_ACTION_DETACH, 0);
        assert_eq!(page.zone_state(17), ZONE_STATE_EMPTY);
        page.join(17);
        assert_eq!(page.begin(), 0);
        page.transition(Event::Show, true);
        assert_eq!(page.begin(), 0);
        page.transition(Event::Visibility(false), false);
        assert_eq!(page.begin(), PAGE_ACTION_OPEN);
    }

    #[test]
    fn loss_and_hold_cancel_only_their_own_timers() {
        let mut page = ready();
        page.transition(Event::Lost, false);
        let retry = page.retry;

        assert_ne!(retry, 0);
        assert_eq!(page.leave(0), PAGE_ACTION_CLEAR_RETRY | PAGE_ACTION_HOLD);
        let hold = page.hold;
        assert_eq!(page.retry(retry), PAGE_ACTION_INVALID);
        assert_eq!(page.rearm(), 0);
        assert_eq!(page.hold, hold);
        page.join(1);
        page.begin();
        page.leave(1);
        let hold = page.hold;
        assert_eq!(
            page.fail(page.epoch),
            PAGE_ACTION_TRANSIENT | PAGE_ACTION_DROP
        );
        assert_eq!(page.rearm(), 0);
        assert_eq!(page.hold, hold);
        assert_ne!(page.expire(hold) & PAGE_ACTION_DETACH, 0);
    }

    #[test]
    fn undrained_events_keep_only_current_visibility_and_timer_actions() {
        let mut page = ready();
        page.transition(Event::Lost, false);
        page.transition(Event::Hide(true), true);
        page.transition(Event::Show, false);
        let visibility = PAGE_ACTION_PAUSE | PAGE_ACTION_RESUME;
        let retry = PAGE_ACTION_RETRY | PAGE_ACTION_CLEAR_RETRY;
        assert_eq!(page.pending & visibility, PAGE_ACTION_RESUME);
        assert_eq!(page.pending & retry, PAGE_ACTION_CLEAR_RETRY);

        page.begin();
        page.transition(Event::Lost, false);
        assert_eq!(page.pending & retry, PAGE_ACTION_RETRY);
        page.transition(Event::Visibility(true), true);
        assert_eq!(page.pending & visibility, PAGE_ACTION_PAUSE);
        page.leave(0);
        page.transition(Event::Hide(true), true);
        assert_eq!(page.pending & visibility, 0);
        page.transition(Event::Hide(false), true);
        page.join(1);
        assert_eq!(page.leave(1), PAGE_ACTION_HOLD);
        assert_eq!(page.pending & PAGE_ACTION_CLEAR_HOLD, 0);
    }

    #[test]
    fn retries_are_bounded_and_cannot_run_in_background() {
        let mut page = ready();
        page.transition(Event::Lost, false);
        let retry = page.retry;

        page.transition(Event::Hide(true), true);
        assert_eq!(page.retry(retry), PAGE_ACTION_INVALID);
        assert_eq!(page.rearm(), 0);
        assert_eq!(page.begin(), 0);
        page.transition(Event::Show, false);
        assert_eq!(page.begin(), PAGE_ACTION_OPEN);
        assert_ne!(page.fail(page.epoch) & PAGE_ACTION_RETRY, 0);
        assert_ne!(page.retry(page.retry) & PAGE_ACTION_RECOVER, 0);
        page.begin();
        assert_eq!(page.fail(page.epoch), PAGE_ACTION_DROP);
        assert_eq!(page.retry, 0);
    }

    #[test]
    fn navigation_revokes_late_boot_but_only_stop_is_terminal() {
        let mut page = ready();

        page.transition(Event::Hide(false), false);
        assert_ne!(page.join(7) & PAGE_ACTION_RECOVER, 0);
        assert_eq!(page.begin(), PAGE_ACTION_OPEN);
        let stale = page.epoch;
        page.transition(Event::Swap, false);
        assert_eq!(page.begin(), 0);
        page.transition(Event::Swapped, false);
        assert_eq!(page.begin(), PAGE_ACTION_OPEN);
        assert_eq!(page.accept(stale), PAGE_ACTION_INVALID);
        page.transition(Event::Stop, false);
        page.transition(Event::Show, false);
        assert_eq!(page.join(0), PAGE_ACTION_INVALID);
        assert_eq!(page.begin(), 0);
        page.assert_invariants();
    }
}
