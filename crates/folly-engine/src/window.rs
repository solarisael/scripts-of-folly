use core::mem;

use crate::{Event, Table};

pub const WINDOW_STATE_DISPOSED: u32 = 0;
pub const WINDOW_STATE_WAITING: u32 = 1;
pub const WINDOW_STATE_OPENING: u32 = 2;
pub const WINDOW_STATE_LIVE: u32 = 3;
pub const WINDOW_STATE_NATIVE: u32 = 4;

pub const WINDOW_ACTION_OPEN: u32 = 1;
pub const WINDOW_ACTION_CLOSE: u32 = 2;
pub const WINDOW_ACTION_WAKE: u32 = 4;
pub const WINDOW_ACTION_REFIT: u32 = 8;
pub const WINDOW_ACTION_LEAVE: u32 = 16;
pub const WINDOW_ACTION_CANCEL_LEAVE: u32 = 32;
pub const WINDOW_ACTION_SETTLE: u32 = 64;
pub const WINDOW_ACTION_DISCARD: u32 = 128;
pub const WINDOW_ACTION_DEFER: u32 = 256;
pub const WINDOW_ACTION_RESTYLE: u32 = 512;
pub const WINDOW_ACTION_NATIVE: u32 = 1024;
pub const WINDOW_ACTION_INVALID: u32 = 2048;
pub const WINDOW_ACTION_RECOVER: u32 = 4096;

#[derive(Clone, Copy, Eq, PartialEq)]
#[repr(u32)]
enum Phase {
    Disposed = WINDOW_STATE_DISPOSED,
    Waiting = WINDOW_STATE_WAITING,
    Opening = WINDOW_STATE_OPENING,
    Live = WINDOW_STATE_LIVE,
    Native = WINDOW_STATE_NATIVE,
}

struct Window {
    phase: Phase,
    token: u32,
    near: bool,
    connected: bool,
    forced: bool,
    leaving: bool,
    dirty: bool,
    deferred: bool,
    pending: u32,
}

impl Window {
    const FREE: Self = Self {
        phase: Phase::Disposed,
        token: 0,
        near: false,
        connected: false,
        forced: false,
        leaving: false,
        dirty: false,
        deferred: false,
        pending: 0,
    };

    fn active(&self) -> bool {
        matches!(self.phase, Phase::Opening | Phase::Live)
    }

    fn cancel_leave(&mut self) -> u32 {
        if mem::take(&mut self.leaving) {
            WINDOW_ACTION_CANCEL_LEAVE
        } else {
            0
        }
    }

    fn close(&mut self, next: Phase) -> u32 {
        let mut actions = self.cancel_leave();

        if self.active() {
            actions |= WINDOW_ACTION_CLOSE;
        }
        if next == Phase::Native {
            actions |= WINDOW_ACTION_NATIVE;
        }

        self.phase = next;
        self.dirty = false;
        self.deferred = false;

        // An observer may close us before the shell drains a document event.
        self.pending &= (WINDOW_ACTION_CLOSE | WINDOW_ACTION_CANCEL_LEAVE) & !actions;

        actions
    }

    fn begin(&mut self, action: u32) -> u32 {
        let Some(token) = self.token.checked_add(1) else {
            return self.close(Phase::Native);
        };

        self.token = token;
        self.phase = Phase::Opening;
        self.dirty |= mem::take(&mut self.deferred);

        action
    }

    fn offscreen(&mut self) -> u32 {
        match self.phase {
            Phase::Opening => self.close(Phase::Waiting),
            Phase::Live if !self.leaving => {
                self.leaving = true;

                WINDOW_ACTION_LEAVE
            }
            _ => 0,
        }
    }

    fn sync(&mut self, enabled: bool, display: bool) -> u32 {
        if self.phase == Phase::Native {
            return 0;
        }
        if !enabled || !self.connected || self.forced {
            return self.close(Phase::Waiting);
        }
        if !self.near {
            return self.offscreen();
        }

        match self.phase {
            Phase::Waiting => self.begin(WINDOW_ACTION_OPEN),
            Phase::Opening => {
                self.dirty |= display;
                0
            }
            Phase::Live => {
                let refresh = if display {
                    WINDOW_ACTION_RESTYLE
                } else {
                    WINDOW_ACTION_WAKE
                };
                self.cancel_leave() | refresh
            }
            Phase::Native | Phase::Disposed => 0,
        }
    }

    fn lost(&mut self) -> u32 {
        if self.leaving {
            return self.close(Phase::Waiting);
        }

        // An opening still queued in Rust has no painting to recover.
        if !self.active() || self.pending & WINDOW_ACTION_OPEN != 0 {
            return 0;
        }

        // Keep the compositor joined for the page's retry. Its old canvas
        // cannot hide the ink again until a fresh frame commits.
        self.pending &= !WINDOW_ACTION_WAKE;
        self.begin(WINDOW_ACTION_RECOVER)
    }

    fn transition(&mut self, event: Event, enabled: bool) {
        if self.phase == Phase::Native {
            return;
        }

        let actions = match event {
            Event::Stop => self.close(Phase::Native),
            Event::Swap | Event::Hide(_) | Event::Visibility(true) => self.close(Phase::Waiting),
            Event::Swapped | Event::Show | Event::Visibility(false) => self.sync(enabled, false),
            Event::Lost => self.lost(),
        };

        self.pending |= actions;
    }

    fn refit(&mut self, drawing: bool) -> u32 {
        self.deferred = drawing;

        if drawing {
            WINDOW_ACTION_DEFER
        } else {
            WINDOW_ACTION_REFIT
        }
    }

    fn change(&mut self, immediate: bool, drawing: bool) -> u32 {
        match self.phase {
            Phase::Opening => {
                self.dirty = true;
                0
            }
            Phase::Live if immediate => self.refit(drawing),
            Phase::Live => WINDOW_ACTION_SETTLE,
            _ => 0,
        }
    }

    fn commit(&mut self, token: u32, misfit: bool, drawing: bool) -> u32 {
        if self.phase != Phase::Opening || self.token != token {
            return WINDOW_ACTION_DISCARD;
        }

        self.phase = Phase::Live;

        if mem::take(&mut self.dirty) || misfit {
            self.refit(drawing)
        } else {
            0
        }
    }

    fn fail(&mut self, token: u32) -> u32 {
        if !self.active() || self.token != token {
            return WINDOW_ACTION_INVALID;
        }

        self.close(if self.near {
            Phase::Native
        } else {
            Phase::Waiting
        })
    }
}

pub struct State {
    windows: Table<Window>,
    last_id: u32,
}

impl State {
    pub fn new() -> Self {
        Self {
            windows: Table::new(),
            last_id: 0,
        }
    }

    fn create(&mut self) -> u32 {
        // Never give a late callback a second owner, even after disposal.
        let Some(id) = self.last_id.checked_add(1) else {
            return 0;
        };

        self.last_id = id;

        self.windows.insert(
            id,
            Window {
                phase: Phase::Waiting,
                ..Window::FREE
            },
        );

        id
    }

    fn apply(&mut self, id: u32, update: impl FnOnce(&mut Window) -> u32) -> u32 {
        self.windows
            .get_mut(&id)
            .map_or(WINDOW_ACTION_INVALID, update)
    }

    pub fn transition(&mut self, event: Event, hidden: bool, swapping: bool) {
        for window in self.windows.values_mut() {
            window.transition(event, !hidden && !swapping);
        }
    }
}

engine_api! {
    fn window_create(&mut self) -> u32 {
        if self.stopped { 0 } else { self.window.create() }
    }
    fn window_state(&mut self, id: u32) -> u32 {
        self.window.windows.get(&id).map_or(WINDOW_STATE_DISPOSED, |w| w.phase as u32)
    }
    fn window_token(&mut self, id: u32) -> u32 {
        self.window.windows.get(&id).map_or(0, |w| w.token)
    }
    fn window_take_actions(&mut self, id: u32) -> u32 {
        self.window.apply(id, |w| mem::take(&mut w.pending))
    }
    fn window_update(&mut self, id: u32, near: bool, connected: bool, forced: bool) -> u32 {
        let enabled = !self.hidden && !self.swapping && !self.stopped;
        self.window.apply(id, |w| {
            w.near = near;
            w.connected = connected;
            w.forced = forced;
            w.sync(enabled, false)
        })
    }
    fn window_display(&mut self, id: u32, connected: bool, forced: bool) -> u32 {
        let enabled = !self.hidden && !self.swapping && !self.stopped;
        self.window.apply(id, |w| {
            w.connected = connected;
            w.forced = forced;
            w.sync(enabled, true)
        })
    }
    fn window_opening(&mut self, id: u32, token: u32) -> bool {
        self.window.windows.get(&id).is_some_and(|w| w.token == token && w.phase == Phase::Opening)
    }
    fn window_visible(&mut self, id: u32, token: u32) -> bool {
        self.window.windows.get(&id).is_some_and(|w| w.token == token && w.active() && w.near)
    }
    fn window_commit(&mut self, id: u32, token: u32, misfit: bool) -> u32 {
        let drawing = self.frame.drawing();
        let Some(window) = self.window.windows.get_mut(&id) else {
            return WINDOW_ACTION_DISCARD | WINDOW_ACTION_INVALID;
        };
        window.commit(token, misfit, drawing)
    }
    fn window_fail(&mut self, id: u32, token: u32) -> u32 {
        self.window.apply(id, |w| w.fail(token))
    }
    fn window_changed(&mut self, id: u32) -> u32 {
        self.window.apply(id, |w| w.change(false, false))
    }
    fn window_refresh(&mut self, id: u32) -> u32 {
        let drawing = self.frame.drawing();
        self.window.apply(id, |w| w.change(true, drawing))
    }
    fn window_drawn(&mut self, id: u32) -> u32 {
        let drawing = self.frame.drawing();
        self.window.apply(id, |w| if w.deferred { w.refit(drawing) } else { 0 })
    }
    fn window_leave(&mut self, id: u32) -> u32 {
        self.window.apply(id, |w| if w.leaving { w.close(Phase::Waiting) } else { 0 })
    }
    fn window_dispose(&mut self, id: u32) -> u32 {
        let Some(mut window) = self.window.windows.remove(&id) else {
            return WINDOW_ACTION_INVALID;
        };
        window.close(Phase::Disposed) | (window.pending & (WINDOW_ACTION_CLOSE | WINDOW_ACTION_CANCEL_LEAVE))
    }
    fn window_leave_ms(&mut self) -> f64 { 450.0 }
    fn window_settle_ms(&mut self) -> f64 { 120.0 }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DocumentEngine;

    fn open(engine: &mut DocumentEngine) -> (u32, u32) {
        let id = engine.window_create();
        assert_ne!(id, 0);
        assert_eq!(
            engine.window_update(id, true, true, false),
            WINDOW_ACTION_OPEN
        );
        (id, engine.window_token(id))
    }

    #[test]
    fn native_is_terminal_until_explicit_disposal() {
        let mut engine = DocumentEngine::new();
        let (id, token) = open(&mut engine);
        assert_eq!(
            engine.window_fail(id, token),
            WINDOW_ACTION_CLOSE | WINDOW_ACTION_NATIVE
        );
        engine.route_swap();
        engine.route_swapped();
        engine.page_hide(true);
        engine.page_show();
        engine.on_device_lost();
        engine.engine_stop();
        assert_eq!(engine.window_take_actions(id), 0);
        assert_eq!(engine.window_state(id), WINDOW_STATE_NATIVE);
        assert_eq!(engine.window_update(id, true, true, false), 0);
        assert_eq!(engine.window_dispose(id), 0);
        assert_eq!(engine.window_state(id), WINDOW_STATE_DISPOSED);
        assert_eq!(engine.window_create(), 0);
    }

    #[test]
    fn opening_survives_layout_events_and_rejects_aborted_work() {
        let mut engine = DocumentEngine::new();
        let (id, mut token) = open(&mut engine);
        for (connected, forced) in [(false, false), (true, true)] {
            assert_eq!(
                engine.window_display(id, connected, forced),
                WINDOW_ACTION_CLOSE
            );
            assert_eq!(engine.window_display(id, true, false), WINDOW_ACTION_OPEN);
            assert_eq!(
                engine.window_commit(id, token, false),
                WINDOW_ACTION_DISCARD
            );
            assert_eq!(engine.window_fail(id, token), WINDOW_ACTION_INVALID);
            token = engine.window_token(id);
        }
        assert_eq!(engine.window_changed(id), 0);
        assert_eq!(engine.window_refresh(id), 0);
        assert_eq!(engine.window_drawn(id), 0);
        assert_eq!(engine.window_leave(id), 0);
        assert!(engine.window_opening(id, token));
        assert_eq!(engine.window_commit(id, token, false), WINDOW_ACTION_REFIT);
        assert_eq!(
            engine.window_commit(id, token, false),
            WINDOW_ACTION_DISCARD
        );
        assert_eq!(
            engine.window_update(id, true, true, false),
            WINDOW_ACTION_WAKE
        );
        assert_eq!(
            engine.window_update(id, false, true, false),
            WINDOW_ACTION_LEAVE
        );
        assert_eq!(
            engine.window_update(id, true, true, false),
            WINDOW_ACTION_CANCEL_LEAVE | WINDOW_ACTION_WAKE
        );
        assert_eq!(engine.window_leave(id), 0);
        assert_eq!(
            engine.window_update(id, false, true, false),
            WINDOW_ACTION_LEAVE
        );
        assert_eq!(
            engine.window_leave(id),
            WINDOW_ACTION_CLOSE | WINDOW_ACTION_CANCEL_LEAVE
        );
        assert_eq!(engine.window_dispose(id), 0);
    }

    #[test]
    fn loss_keeps_membership_but_requires_a_fresh_picture() {
        let mut engine = DocumentEngine::new();
        let (id, token) = open(&mut engine);
        assert_eq!(engine.window_commit(id, token, false), 0);
        engine.on_device_lost();
        assert_eq!(engine.window_take_actions(id), WINDOW_ACTION_RECOVER);
        assert_eq!(engine.window_state(id), WINDOW_STATE_OPENING);
        assert_eq!(
            engine.window_commit(id, token, false),
            WINDOW_ACTION_DISCARD
        );
        let next = engine.window_token(id);
        assert_eq!(engine.window_commit(id, next, false), 0);
        assert_eq!(engine.window_state(id), WINDOW_STATE_LIVE);
        engine.engine_stop();
        assert_eq!(
            engine.window_take_actions(id),
            WINDOW_ACTION_CLOSE | WINDOW_ACTION_NATIVE
        );
        assert_eq!(engine.window_state(id), WINDOW_STATE_NATIVE);
    }

    #[test]
    fn recovery_needs_an_existing_opening_and_cannot_override_stop() {
        let mut engine = DocumentEngine::new();
        let (id, _) = open(&mut engine);
        engine.page_hide(true);
        assert_eq!(engine.window_take_actions(id), WINDOW_ACTION_CLOSE);
        engine.page_show();
        engine.on_device_lost();
        assert_eq!(engine.window_take_actions(id), WINDOW_ACTION_OPEN);

        let token = engine.window_token(id);
        engine.on_device_lost();
        engine.engine_stop();
        assert_eq!(
            engine.window_take_actions(id),
            WINDOW_ACTION_CLOSE | WINDOW_ACTION_NATIVE
        );
        assert_eq!(
            engine.window_commit(id, token, false),
            WINDOW_ACTION_DISCARD
        );
    }

    #[test]
    fn detaching_before_dispatch_cancels_recovery_and_reopening() {
        let mut engine = DocumentEngine::new();
        let (id, token) = open(&mut engine);
        assert_eq!(engine.window_commit(id, token, false), 0);
        engine.on_device_lost();
        assert_eq!(engine.window_display(id, false, false), WINDOW_ACTION_CLOSE);
        assert_eq!(engine.window_take_actions(id), 0);

        engine.visibility_changed(true);
        assert_eq!(engine.window_display(id, true, false), 0);
        engine.visibility_changed(false);
        assert_eq!(engine.window_display(id, false, false), WINDOW_ACTION_CLOSE);
        assert_eq!(engine.window_take_actions(id), 0);
        assert_eq!(engine.window_state(id), WINDOW_STATE_WAITING);
    }

    #[test]
    fn display_close_consumes_the_undrained_close_and_cancels_reopening() {
        let mut engine = DocumentEngine::new();
        let (id, token) = open(&mut engine);
        assert_eq!(engine.window_commit(id, token, false), 0);
        engine.visibility_changed(true);
        engine.visibility_changed(false);
        assert_eq!(engine.window_display(id, false, false), WINDOW_ACTION_CLOSE);
        assert_eq!(engine.window_take_actions(id), 0);
        assert_eq!(engine.window_state(id), WINDOW_STATE_WAITING);
    }

    #[test]
    fn stopping_an_unopened_window_does_not_close_a_painting() {
        let mut engine = DocumentEngine::new();
        let id = engine.window_create();
        engine.visibility_changed(true);
        assert_eq!(engine.window_take_actions(id), 0);
        engine.engine_stop();
        assert_eq!(engine.window_take_actions(id), WINDOW_ACTION_NATIVE);
        assert_eq!(engine.window_state(id), WINDOW_STATE_NATIVE);
    }

    #[test]
    fn suspension_and_swap_require_both_gates_to_reopen() {
        let mut engine = DocumentEngine::new();
        let (id, token) = open(&mut engine);
        engine.visibility_changed(true);
        assert_eq!(engine.window_take_actions(id), WINDOW_ACTION_CLOSE);
        engine.page_hide(true);
        engine.route_swap();
        engine.page_show();
        engine.visibility_changed(false);
        assert_eq!(engine.window_take_actions(id), 0);
        engine.route_swapped();
        assert_eq!(engine.window_take_actions(id), WINDOW_ACTION_OPEN);
        assert_eq!(
            engine.window_commit(id, token, false),
            WINDOW_ACTION_DISCARD
        );
    }

    #[test]
    fn drawing_coalesces_refits_and_a_close_drops_them() {
        let mut window = Window {
            phase: Phase::Opening,
            ..Window::FREE
        };
        assert_eq!(window.change(false, true), 0);
        assert_eq!(
            window.commit(window.token, false, true),
            WINDOW_ACTION_DEFER
        );
        assert_eq!(window.change(true, true), WINDOW_ACTION_DEFER);
        assert!(window.deferred);
        assert_eq!(window.refit(false), WINDOW_ACTION_REFIT);
        assert!(!window.deferred);
        assert_eq!(window.change(true, true), WINDOW_ACTION_DEFER);
        assert_eq!(window.close(Phase::Waiting), WINDOW_ACTION_CLOSE);
        assert!(!window.deferred);
    }

    #[test]
    fn growth_and_disposal_never_reissue_a_handle() {
        let mut engine = DocumentEngine::new();
        let (id, token) = open(&mut engine);
        for _ in 0..1024 {
            open(&mut engine);
        }
        assert_eq!(engine.window_dispose(id), WINDOW_ACTION_CLOSE);
        let (next, _) = open(&mut engine);
        assert_ne!(id, next);
        assert_eq!(
            engine.window_commit(id, token, false),
            WINDOW_ACTION_DISCARD | WINDOW_ACTION_INVALID
        );
        assert_eq!(engine.window_state(next), WINDOW_STATE_OPENING);
    }
}
