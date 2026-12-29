use super::{DocumentEngine, budget::*, frame::*, page::*, route::*, window::*};
use alloc::vec::Vec;
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};

const SEEDS: u64 = 5_000;
const STEPS: usize = 192;
const ZONES: [u32; 4] = [0, 1, 17, 257];
const MAX_DELTA: f64 = 64.0;

struct Random {
    bits: u64,
    clock: f64,
    last_valid: Option<f64>,
}

impl Random {
    fn index(&mut self, len: usize) -> usize {
        // SplitMix64 keeps adjacent seeds independent even on the first event.
        self.bits = self.bits.wrapping_add(0x9e37_79b9_7f4a_7c15);

        let mut x = self.bits;
        x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);

        ((x ^ (x >> 31)) % len as u64) as usize
    }

    fn pick<T: Copy>(&mut self, choices: &[T]) -> T {
        choices[self.index(choices.len())]
    }

    fn coin(&mut self) -> bool {
        self.index(2) == 0
    }

    fn slot(&mut self, len: usize) -> usize {
        // Slot zero models callbacks with no handle. Never prune retired handles.
        if self.coin() {
            len - 1
        } else {
            self.index(len)
        }
    }

    fn scope(&mut self, epoch: u32) -> u32 {
        self.pick(&[epoch, epoch, 0, epoch - 1, u32::MAX])
    }

    fn now(&mut self, hits: &mut Coverage) -> f64 {
        // Cross the former microsecond wrap boundary; a bad reading must not
        // poison all subsequent readings from the simulated clock.
        let delta = self.pick(&[8.33, 16.67, MAX_DELTA, -0.001, -16.67]);

        self.clock += delta;
        let t = self.clock;

        let now = self.pick(&[
            t,
            t,
            t,
            t,
            t,
            -t,
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
        ]);
        if now.is_nan() {
            hits.nan_times += 1;
        } else if now.is_infinite() {
            hits.infinite_times += 1;
        } else if now < 0.0 {
            hits.negative_times += 1;
        } else {
            hits.backward_times += usize::from(self.last_valid.is_some_and(|last| now < last));
            self.last_valid = Some(now);
        }

        now
    }

    fn period(&mut self) -> f64 {
        self.pick(&[0.0, 0.0, 8.33, 16.67, 50.0, -1.0, f64::NAN, f64::INFINITY])
    }

    fn cost(&mut self) -> f32 {
        self.pick(&[0.0, 0.5, 1.0, 4.0, 20.0, -1.0, f32::NAN, f32::INFINITY])
    }
}

// Keep real requests across invalidation, not just random guesses at stale IDs.
#[derive(Default)]
struct Tokens {
    newest: u32,
    older: u32,
}

impl Tokens {
    fn remember(&mut self, token: u32) {
        if token != 0 && token != self.newest {
            self.older = self.newest;
            self.newest = token;
        }
    }

    fn deliver(&self, r: &mut Random) -> u32 {
        let t = self.newest;
        r.pick(&[t, t, t, t, self.older, self.older, 0, 1, u32::MAX])
    }
}

#[derive(Default)]
struct Session {
    id: u32,
    closed: bool,
    tickets: Tokens,
    pending: Vec<(u32, u32)>,
    leases: u32,
}

impl Session {
    fn join(&mut self, e: &mut DocumentEngine, scope: u32) {
        let issued = e.session_join(self.id, scope);

        if issued != 0 {
            assert!(!self.closed && e.route_current(scope));
            assert_eq!(e.route_recovery(), 0);
            self.tickets.remember(issued);
            self.pending.push((issued, scope));
        }
    }

    fn publish(&mut self, e: &mut DocumentEngine, ticket: u32, hits: &mut Coverage) {
        if !e.session_publish(self.id, ticket) {
            return;
        }

        assert!(!self.closed);
        let scope = self.take_ticket(ticket);
        assert!(scope == 0 || scope == e.route_epoch());

        self.leases += 1;
        hits.publications += 1;
    }

    fn take_ticket(&mut self, ticket: u32) -> u32 {
        let slot = self
            .pending
            .iter()
            .position(|&(id, _)| id == ticket)
            .expect("consumed a missing or already settled ticket");

        self.pending.swap_remove(slot).1
    }

    fn release(&mut self, e: &mut DocumentEngine) {
        let valid = !self.closed && self.leases > 0;

        assert_eq!(e.session_release(self.id), valid);
        if valid {
            self.leases -= 1;
        }
    }

    fn refuse(&mut self, e: &mut DocumentEngine, ticket: u32) {
        let action = e.session_refuse(self.id, ticket);
        if action == SESSION_ACTION_STALE {
            return;
        }

        assert!(!self.closed);
        self.take_ticket(ticket);
        if action == SESSION_ACTION_CLOSE {
            assert!(self.pending.is_empty());
            assert_eq!(self.leases, 0);
            self.closed = true;
        }
    }
}

#[derive(Default)]
struct Window {
    id: u32,
    phase: u32,
    near: bool,
    openings: Tokens,
}

impl Window {
    fn drain(&self, e: &mut DocumentEngine) -> u32 {
        let actions = e.window_take_actions(self.id);
        let empty = if self.phase == WINDOW_STATE_DISPOSED {
            WINDOW_ACTION_INVALID
        } else {
            0
        };

        assert_eq!(e.window_take_actions(self.id), empty);
        assert_eq!(actions & WINDOW_ACTION_INVALID, empty);
        assert!(
            (actions & (WINDOW_ACTION_NATIVE | WINDOW_ACTION_OPEN | WINDOW_ACTION_RECOVER))
                .count_ones()
                <= 1
        );
        assert!((actions & (WINDOW_ACTION_LEAVE | WINDOW_ACTION_CANCEL_LEAVE)).count_ones() <= 1);

        actions
    }

    fn commit(&self, e: &mut DocumentEngine, r: &mut Random, hits: &mut Coverage) -> u32 {
        let token = self.openings.deliver(r);
        let valid = self.phase == WINDOW_STATE_OPENING && token == e.window_token(self.id);
        let actions = e.window_commit(self.id, token, r.coin());

        assert_eq!(actions & WINDOW_ACTION_DISCARD == 0, valid);
        if valid {
            assert_eq!(e.window_state(self.id), WINDOW_STATE_LIVE);
            hits.commits += 1;
        } else {
            assert_eq!(e.window_state(self.id), self.phase);
            if token != 0 && (token == self.openings.newest || token == self.openings.older) {
                hits.discarded_openings += 1;
            }
        }

        actions
    }
}

#[derive(Default, Debug)]
struct Coverage {
    stops: usize,
    swaps: usize,
    losses: usize,
    ticks: usize,
    publications: usize,
    boots: usize,
    expired_holds: usize,
    draws: usize,
    nan_times: usize,
    infinite_times: usize,
    negative_times: usize,
    backward_times: usize,
    zero_pixel_draws: usize,
    samples: usize,
    row_batches: usize,
    settled_items: usize,
    commits: usize,
    discarded_openings: usize,
}

#[derive(Default)]
struct Model {
    epoch: u32,
    depth: u32,
    stopped: bool,
    hidden: bool,
    persisted: bool,
    clients: [u32; ZONES.len()],
    sessions: Vec<Session>,
    windows: Vec<Window>,
    recovery: Tokens,
    admission: Tokens,
    callbacks: Tokens,
    ticks: Tokens,
    requested_tick: Option<u32>,
    renderers: Tokens,
    holds: Tokens,
    retries: Tokens,
    draws: Tokens,
    timers: Tokens,
    batches: Tokens,
    items: [u32; 2],
}

impl Model {
    fn blocked(&self) -> bool {
        self.stopped || self.hidden || self.persisted || self.depth != 0
    }

    fn hide(&mut self, e: &mut DocumentEngine, persisted: bool) {
        e.page_hide(persisted);
        if self.stopped {
            return;
        }

        self.persisted = persisted;
        if !persisted {
            for session in &mut self.sessions {
                session.closed = true;
            }
        }
    }

    fn visit(&mut self, e: &mut DocumentEngine, r: &mut Random, hits: &mut Coverage) {
        #[derive(Clone, Copy)]
        enum Visit {
            Swap,
            Swapped,
            Hide,
            Show,
            Visibility,
            Lost,
            Recover,
        }
        use Visit::*;

        match r.pick(&[
            Swap, Swapped, Swapped, Hide, Show, Visibility, Lost, Recover,
        ]) {
            Swap => {
                let epoch = e.route_swap();
                if self.stopped {
                    assert_eq!(epoch, 0);
                } else {
                    self.depth += 1;
                    self.epoch += 1;
                    hits.swaps += 1;
                    assert_eq!(epoch, self.epoch);
                    assert_eq!(e.route_recovery(), 0);
                }
            }
            Swapped => {
                assert_eq!(e.route_swapped(), self.depth == 1);
                self.depth = self.depth.saturating_sub(1);
            }
            Hide => self.hide(e, r.coin()),
            Show => {
                e.page_show();
                if !self.stopped {
                    self.persisted = false;
                }
            }
            Visibility => {
                let hidden = r.coin();
                e.visibility_changed(hidden);
                if !self.stopped {
                    self.hidden = hidden;
                }
            }
            Lost => {
                let token = e.on_device_lost();
                assert_eq!(token, e.route_recovery());
                if !self.stopped {
                    assert!(token >= 2);
                    hits.losses += 1;
                }
            }
            Recover => {
                let token = self.recovery.deliver(r);
                let current = e.route_recovery();
                let valid = token >= 2 && token == current;
                assert_eq!(e.route_recovered(token), valid);
                assert_eq!(e.route_recovery(), if valid { 0 } else { current });
            }
        }
    }
}

mod routing {
    use super::*;

    pub(super) fn admission(m: &mut Model, e: &mut DocumentEngine, r: &mut Random) {
        #[derive(Clone, Copy)]
        enum Admission {
            Post,
            Advance,
            Finish,
            Cancel,
        }
        use Admission::*;

        let scope = r.scope(m.epoch);

        match r.pick(&[Post, Advance, Finish, Cancel]) {
            Post => {
                let posted = e.route_post(r.coin(), r.coin());
                assert!(!posted || !m.stopped);
            }
            Advance => {
                let id = e.route_advance(r.coin(), scope, r.coin());
                if id >= 2 {
                    assert!(!m.stopped && (scope == 0 || scope == m.epoch));
                    m.admission.remember(id);
                }
            }
            Finish => {
                let id = m.admission.deliver(r);
                if e.route_finish(id, scope) {
                    assert!(id >= 2 && !m.stopped && (scope == 0 || scope == m.epoch));
                }
            }
            Cancel => {
                e.route_cancel(m.admission.deliver(r));
            }
        }
    }

    pub(super) fn route(
        m: &mut Model,
        e: &mut DocumentEngine,
        r: &mut Random,
        hits: &mut Coverage,
    ) {
        #[derive(Clone, Copy)]
        enum Route {
            Callback,
            Request,
            Tick,
            Dispatch,
            CancelFrame,
        }
        use Route::*;

        match r.pick(&[Callback, Request, Tick, Dispatch, CancelFrame]) {
            Callback => {
                let id = e.route_callback();
                assert!(if m.stopped { id == 0 } else { id >= 2 });
                m.callbacks.remember(id);
            }
            Request => {
                let id = e.route_request_frame();
                if m.stopped || m.requested_tick.is_some() {
                    assert_eq!(id, 0);
                } else {
                    assert!(id >= 2);
                    m.requested_tick = Some(id);
                    m.ticks.remember(id);
                }
            }
            Tick => {
                let id = m.ticks.deliver(r);
                let valid = m.requested_tick == Some(id);

                assert_eq!(e.route_tick(id), valid);
                if valid {
                    m.requested_tick = None;
                    hits.ticks += 1;
                }
            }
            Dispatch => {
                let id = m.callbacks.deliver(r);
                let scope = r.scope(m.epoch);
                if e.route_dispatch(id, scope) == ROUTE_ACTION_RUN {
                    assert!(id >= 2 && !m.stopped && (scope == 0 || scope == m.epoch));
                }
            }
            CancelFrame => {
                assert_eq!(e.route_cancel_frame(), m.requested_tick.take().is_some());
            }
        }
    }

    pub(super) fn session(
        m: &mut Model,
        e: &mut DocumentEngine,
        r: &mut Random,
        hits: &mut Coverage,
    ) {
        #[derive(Clone, Copy)]
        enum Lease {
            Open,
            Join,
            Ready,
            Publish,
            Release,
            Refuse,
            Close,
        }
        use Lease::*;

        let slot = r.slot(m.sessions.len());
        let s = &mut m.sessions[slot];

        let id = s.id;
        let ticket = s.tickets.deliver(r);

        match r.pick(&[Open, Join, Join, Ready, Publish, Release, Refuse, Close]) {
            Open => {
                let id = e.session_open();

                if m.stopped || e.route_recovery() != 0 {
                    assert_eq!(id, 0);
                } else {
                    assert_ne!(id, 0);
                    assert!(!e.session_closed(id));
                    m.sessions.push(Session {
                        id,
                        ..Session::default()
                    });
                }
            }
            Join => s.join(e, r.scope(m.epoch)),
            Ready => assert!(!e.session_ready(id) || !s.closed),
            Publish => s.publish(e, ticket, hits),
            Release => s.release(e),
            Refuse => s.refuse(e, ticket),
            Close => {
                assert_eq!(e.session_close(id), !s.closed);
                s.closed = true;
            }
        }
    }
}

mod lifecycle {
    use super::*;

    fn drain_page(e: &mut DocumentEngine) {
        let actions = e.page_take_actions();

        assert_eq!(e.page_take_actions(), 0);
        for pair in [
            PAGE_ACTION_PAUSE | PAGE_ACTION_RESUME,
            PAGE_ACTION_RETRY | PAGE_ACTION_CLEAR_RETRY,
            PAGE_ACTION_HOLD | PAGE_ACTION_CLEAR_HOLD,
        ] {
            assert_ne!(actions & pair, pair);
        }

        if e.page_clients() == 0 {
            assert_eq!(actions & PAGE_ACTION_PAUSE, 0);
        }
    }

    fn drain_frame(e: &mut DocumentEngine) {
        let actions = e.frame_take_actions();
        let allowed = FRAME_ACTION_CANCEL_TICK
            | FRAME_ACTION_CLEAR_TIMER
            | FRAME_ACTION_CLEAR_CAPTURES
            | FRAME_ACTION_RELEASE;

        assert_eq!(e.frame_take_actions(), FRAME_ACTION_NONE);
        assert_eq!(actions & !allowed, 0);
        if actions != 0 {
            assert_ne!(actions & FRAME_ACTION_CANCEL_TICK, 0);
        }

        if actions & FRAME_ACTION_RELEASE != 0 {
            assert_ne!(actions & FRAME_ACTION_CLEAR_CAPTURES, 0);
        }
    }

    pub(super) fn membership(
        m: &mut Model,
        e: &mut DocumentEngine,
        r: &mut Random,
        hits: &mut Coverage,
    ) {
        #[derive(Clone, Copy)]
        enum Membership {
            Join,
            Leave,
            Evict,
            Expire,
        }
        use Membership::*;

        let slot = if r.coin() { 0 } else { r.index(ZONES.len()) };
        let zone = ZONES[slot];

        match r.pick(&[Join, Join, Leave, Leave, Evict, Expire]) {
            Join => {
                let actions = e.page_join(zone);
                assert_eq!(actions & PAGE_ACTION_INVALID != 0, m.stopped);
                if !m.stopped {
                    m.clients[slot] += 1;
                }
            }
            Leave => {
                let actions = e.page_leave(zone);
                assert_eq!(actions & PAGE_ACTION_INVALID != 0, m.clients[slot] == 0);
                m.clients[slot] = m.clients[slot].saturating_sub(1);
            }
            Evict => {
                let parked = e.page_zone(zone) == ZONE_STATE_PARKED;
                assert_eq!(e.page_evict(zone), parked);
            }
            Expire => {
                let hold = m.holds.deliver(r);
                let valid = hold != 0 && hold == e.page_hold();
                let detached = e.page_expire(hold) & PAGE_ACTION_DETACH != 0;
                assert_eq!(detached, valid);
                hits.expired_holds += usize::from(detached);
            }
        }
    }

    pub(super) fn page(m: &mut Model, e: &mut DocumentEngine, r: &mut Random, hits: &mut Coverage) {
        #[derive(Clone, Copy)]
        enum Page {
            Begin,
            Accept,
            Fail,
            Rearm,
            Retry,
            Drain,
        }
        use Page::*;

        let token = m.renderers.deliver(r);
        let stale = !e.page_alive(token);

        match r.pick(&[Begin, Begin, Accept, Fail, Rearm, Retry, Drain]) {
            Begin => {
                if e.page_begin() & PAGE_ACTION_OPEN != 0 {
                    assert!(e.page_active());
                    assert!(!m.blocked());
                    hits.boots += 1;
                }
            }
            Accept => {
                if e.page_accept(token) & PAGE_ACTION_ACCEPT != 0 {
                    assert!(!stale);
                    assert!(e.page_ready());
                }
            }
            Fail => {
                let actions = e.page_fail(token);
                if stale {
                    assert_eq!(actions & (PAGE_ACTION_DROP | PAGE_ACTION_RETRY), 0);
                }
                if actions & PAGE_ACTION_RETRY != 0 {
                    assert!(e.page_active() && e.page_retry_token() != 0);
                }
            }
            Rearm => {
                let actions = e.page_rearm();
                assert!(e.page_active() || actions & PAGE_ACTION_RECOVER == 0);
            }
            Retry => {
                let retry = m.retries.deliver(r);
                let valid = retry != 0 && retry == e.page_retry_token();
                if e.page_retry(retry) & PAGE_ACTION_RECOVER != 0 {
                    assert!(valid && e.page_active());
                }
            }
            Drain => drain_page(e),
        }
    }

    pub(super) fn frame(
        m: &mut Model,
        e: &mut DocumentEngine,
        r: &mut Random,
        hits: &mut Coverage,
    ) {
        #[derive(Clone, Copy)]
        enum Frame {
            Schedule,
            Begin,
            Submit,
            Finish,
            Sample,
            Timer,
            Reset,
            Invalidate,
            Stop,
            Drain,
        }
        use Frame::*;

        let draw = m.draws.deliver(r);
        let stale = draw == 0 || draw != e.frame_token();

        match r.pick(&[
            Schedule, Schedule, Begin, Begin, Submit, Submit, Finish, Finish, Sample, Timer, Reset,
            Invalidate, Stop, Drain,
        ]) {
            Schedule => {
                let now = r.now(hits);
                let period = r.period();
                let actions = e.frame_schedule(now, period);

                if m.blocked()
                    || !now.is_finite()
                    || now < 0.0
                    || !period.is_finite()
                    || period < 0.0
                {
                    assert_eq!(actions & (FRAME_ACTION_TICK | FRAME_ACTION_TIMER), 0);
                }
            }
            Begin => {
                let now = r.now(hits);
                let period = r.period();

                if e.frame_begin(now, period) & FRAME_ACTION_DRAW != 0 {
                    assert!(now.is_finite() && now >= 0.0);
                    assert!(period.is_finite() && period >= 0.0);
                    assert!(!m.blocked());
                    assert!(e.frame.drawing());
                    hits.draws += 1;
                }
            }
            Submit => {
                let actions = e.frame_submit(draw, r.coin(), r.coin());
                if stale {
                    assert_eq!(actions, FRAME_ACTION_NONE);
                }
            }
            Finish => {
                let actions = e.frame_finish(draw, r.coin());
                assert_eq!(actions & FRAME_ACTION_FINISHED != 0, !stale);
            }
            Sample => e.frame_sample(r.now(hits)),
            Timer => {
                let timer = m.timers.deliver(r);
                let valid = timer != 0 && timer == e.frame_timer();
                let actions = e.frame_timer_fired(timer);
                assert_eq!(actions & FRAME_ACTION_TICK != 0, valid);
            }
            Reset => {
                if r.coin() {
                    e.frame_reset_clock()
                } else {
                    e.frame_reset_motion()
                };
            }
            Invalidate => e.frame_invalidate(),
            Stop => {
                let waiting = e.frame_timer() != 0;
                let actions = e.frame_stop(r.coin());
                assert_eq!(actions & FRAME_ACTION_CLEAR_TIMER != 0, waiting);
            }
            Drain => drain_frame(e),
        }
    }
}

mod rendering {
    use super::*;

    pub(super) fn rows(e: &mut DocumentEngine, ids: &[u32], values: &[f32]) {
        let inputs = e.budget_inputs(ids.len() as u32);
        let costs = e.budget_values();

        // Compare the ABI offsets, but never dereference a truncated native address.
        let (id_rows, value_rows) = e.budget_rows();
        assert_eq!(inputs, id_rows.as_mut_ptr() as u32);
        assert_eq!(costs, value_rows.as_mut_ptr() as u32);

        id_rows.copy_from_slice(ids);
        value_rows.copy_from_slice(values);
    }

    fn batch(m: &Model, e: &mut DocumentEngine, r: &mut Random, hits: &mut Coverage) {
        if m.stopped {
            assert_eq!(e.budget_inputs(2), 0);
            return;
        }

        let ids = [m.items[0], BUDGET_ITEM_NONE, m.items[1]];
        let ids = &ids[..r.index(ids.len() + 1)];
        if r.coin() {
            rows(e, ids, &[r.cost(), r.cost(), r.cost()][..ids.len()]);
            e.budget_samples(m.batches.deliver(r));
            hits.row_batches += usize::from(!ids.is_empty());
        }

        rows(e, ids, &[r.cost(), r.cost(), r.cost()][..ids.len()]);
        e.budget_settle(r.now(hits), r.period(), r.period(), r.cost());
        for (slot, &id) in ids.iter().enumerate() {
            let level = e.budget_level(id);
            assert_eq!(e.budget_rows().0[slot], level);
            if level == BUDGET_ITEM_NONE {
                assert!(!e.budget_due(id, r.clock));
            } else {
                hits.settled_items += 1;
                if BUDGET_LEVELS[level as usize].1 == 1.0 {
                    assert!(e.budget_due(id, r.clock));
                }
            }
        }
    }

    fn add_item(m: &mut Model, e: &mut DocumentEngine, r: &mut Random) {
        let all = (1 << BUDGET_LEVELS.len()) - 1;
        let mask = r.pick(&[all, 1, 1 | (1 << (BUDGET_LEVELS.len() - 1))]);
        let item = e.budget_add(mask, m.items[0]);

        assert_eq!(item == BUDGET_ITEM_NONE, m.stopped);
        if !m.stopped {
            m.items = [item, m.items[0]];
        }
    }

    pub(super) fn budget(
        m: &mut Model,
        e: &mut DocumentEngine,
        r: &mut Random,
        hits: &mut Coverage,
    ) {
        #[derive(Clone, Copy)]
        enum Budget {
            Open,
            Add,
            Remove,
            Sample,
            Fence,
            Finish,
            Include,
            Drawn,
            Settle,
            Batch,
            Drain,
            Fail,
        }
        use Budget::*;

        let id = r.pick(&[m.items[0], m.items[0], m.items[1], 0, BUDGET_ITEM_NONE]);
        let valid = e.budget_level(id) != BUDGET_ITEM_NONE;

        match r.pick(&[
            Open, Add, Add, Remove, Sample, Fence, Finish, Include, Drawn, Settle, Batch, Drain,
            Fail,
        ]) {
            Open => e.budget_open(r.coin(), r.coin()),
            Add => add_item(m, e, r),
            Remove => assert_eq!(e.budget_remove(id), valid),
            Fail => e.budget_failed(r.pick(&[BUDGET_SOURCE_STAMPS, BUDGET_SOURCE_FENCES])),
            Sample => {
                let batch = m.batches.deliver(r);
                let ms = r.cost();
                let accepted = valid
                    && ms.is_finite()
                    && ms >= 0.0
                    && batch == e.budget_generation()
                    && e.budget_source() == BUDGET_SOURCE_STAMPS;

                assert_eq!(e.budget_sample(id, batch, ms), accepted);
                hits.samples += usize::from(accepted);
            }
            Fence => {
                let ms = r.cost();
                let previous = e.budget_fence_cost();
                e.budget_fence(ms);
                let expected =
                    if e.budget_source() == BUDGET_SOURCE_FENCES && ms.is_finite() && ms >= 0.0 {
                        ms
                    } else {
                        previous
                    };
                assert_eq!(e.budget_fence_cost().to_bits(), expected.to_bits());
            }
            Batch => batch(m, e, r, hits),
            Drain => {
                let actions = e.budget_take_actions();
                assert_eq!(e.budget_take_actions(), 0);
                assert!(
                    actions == 0
                        || actions == BUDGET_ACTION_CLEAR_FRAME
                        || actions == (BUDGET_ACTION_CLEAR_FRAME | BUDGET_ACTION_CLEAR_ITEMS)
                );
            }
            Finish => e.budget_finish(r.period()),
            Include => assert_eq!(e.budget_include(id, r.cost()), valid),
            Drawn => {
                let pixels = r.pick(&[0.0, 0.0, 1.0, 1920.0 * 1080.0]);
                let drawn = e.budget_drawn(id, r.now(hits), r.period(), pixels, r.cost());

                if drawn {
                    assert!(valid);
                    hits.zero_pixel_draws += usize::from(pixels == 0.0);
                }
            }
            Settle => e.budget_settle(r.now(hits), r.period(), r.period(), r.cost()),
        }
    }

    pub(super) fn window(
        m: &mut Model,
        e: &mut DocumentEngine,
        r: &mut Random,
        hits: &mut Coverage,
    ) {
        #[derive(Clone, Copy)]
        enum Paint {
            Create,
            Update,
            Display,
            Commit,
            Fail,
            Changed,
            Refresh,
            Drawn,
            Leave,
            Dispose,
            Drain,
        }
        use Paint::*;

        let slot = r.slot(m.windows.len());
        let w = &mut m.windows[slot];

        let id = w.id;
        let phase = w.phase;

        let actions = match r.pick(&[
            Create, Update, Update, Display, Commit, Fail, Changed, Refresh, Drawn, Leave, Dispose,
            Drain,
        ]) {
            Create => {
                let id = e.window_create();
                if m.stopped {
                    assert_eq!(id, 0);
                } else {
                    assert_ne!(id, 0);
                    assert_eq!(e.window_state(id), WINDOW_STATE_WAITING);
                    m.windows.push(Window {
                        id,
                        phase: WINDOW_STATE_WAITING,
                        ..Window::default()
                    });
                }
                return;
            }
            Update => {
                w.near = r.coin();
                e.window_update(id, w.near, r.index(4) != 0, r.index(4) == 0)
            }
            Display => e.window_display(id, r.coin(), r.coin()),
            Commit => w.commit(e, r, hits),
            Fail => {
                let token = w.openings.deliver(r);
                let stale = token != e.window_token(id);
                let actions = e.window_fail(id, token);
                if stale {
                    assert_eq!(e.window_state(id), phase);
                }
                actions
            }
            Changed => e.window_changed(id),
            Refresh => e.window_refresh(id),
            Drawn => e.window_drawn(id),
            Leave => e.window_leave(id),
            Dispose => {
                // Disposal can also flush a pending CLOSE from an earlier transition.
                e.window_dispose(id);
                w.phase = WINDOW_STATE_DISPOSED;
                return;
            }
            Drain => {
                w.drain(e);
                return;
            }
        };

        if actions & WINDOW_ACTION_CLOSE != 0 {
            assert!(matches!(phase, WINDOW_STATE_OPENING | WINDOW_STATE_LIVE));
            assert_eq!(w.drain(e) & WINDOW_ACTION_CLOSE, 0);
        }
        assert!(!e.frame.drawing() || actions & WINDOW_ACTION_REFIT == 0);
    }
}

impl Model {
    // Only observations here: even a rejected or late delivery gets all checks,
    // and no assertion drains a pending action or advances a second machine.
    fn check(&mut self, e: &mut DocumentEngine) {
        assert_eq!(e.engine_stopped(), self.stopped);
        assert_eq!(e.route_epoch(), self.epoch);

        assert_eq!(e.hidden, self.hidden || self.persisted);
        assert_eq!(e.persisted, self.persisted);
        assert_eq!(e.swapping, self.depth != 0);
        assert_eq!(e.swap_depth, self.depth);

        e.route.assert_invariants();
        self.recovery.remember(e.route_recovery());

        for s in &mut self.sessions[1..] {
            s.closed |= self.stopped;
            assert_eq!(e.session_closed(s.id), s.closed);
        }

        self.check_page(e);
        self.check_frame(e);

        self.check_budget(e);
        self.check_windows(e);
    }

    fn check_page(&mut self, e: &mut DocumentEngine) {
        e.page.assert_invariants();
        let clients: u32 = self.clients.iter().sum();

        assert_eq!(e.page_clients(), clients);
        assert_eq!(e.page_active(), clients != 0 && !self.blocked());
        assert!(!e.page_ready() || !e.page_failed());

        assert!(e.page_hold() == 0 || clients == 0);
        assert!(e.page_retry_token() == 0 || (e.page_active() && e.page_failed()));

        for (zone, count) in ZONES.into_iter().zip(self.clients) {
            assert_eq!(e.page_zone(zone) == ZONE_STATE_ACTIVE, count != 0);
        }

        self.renderers.remember(e.page_epoch());
        self.holds.remember(e.page_hold());
        self.retries.remember(e.page_retry_token());

        if self.stopped {
            assert_eq!(e.route_recovery(), 0);
            assert_eq!(e.page_hold(), 0);
            assert!(!e.page_ready());
        }
    }

    fn check_frame(&mut self, e: &mut DocumentEngine) {
        let draw = e.frame_token();
        let timer = e.frame_timer();

        self.draws.remember(draw);
        self.timers.remember(timer);

        assert_eq!(e.frame_available(), !self.blocked());
        assert_eq!(e.frame.drawing(), draw != 0);
        assert!(timer == 0 || (draw == 0 && !self.blocked()));

        assert!(!e.frame_live(draw) || (draw != 0 && !self.blocked()));
        assert!(!e.frame_text_live(draw) || e.frame_live(draw));

        for ms in [
            e.frame_delay(),
            e.frame_period(),
            e.frame_gap(),
            e.frame_elapsed(),
        ] {
            assert!(ms.is_finite() && ms >= 0.0);
        }

        assert!(e.frame_gap() <= STEPS as f64 * MAX_DELTA);

        if self.stopped {
            assert_eq!(draw, 0);
        }
    }

    fn check_budget(&mut self, e: &mut DocumentEngine) {
        e.budget.assert_invariants();
        self.batches.remember(e.budget_generation());

        for id in self.items {
            let level = e.budget_level(id);
            assert!(level == BUDGET_ITEM_NONE || (level as usize) < BUDGET_LEVELS.len());
        }
    }

    fn check_windows(&mut self, e: &mut DocumentEngine) {
        let blocked = self.blocked();

        for w in &mut self.windows[1..] {
            let phase = e.window_state(w.id);
            if w.phase == WINDOW_STATE_DISPOSED {
                assert_eq!(phase, WINDOW_STATE_DISPOSED);
            } else if w.phase == WINDOW_STATE_NATIVE || self.stopped {
                assert_eq!(phase, WINDOW_STATE_NATIVE);
            } else if blocked {
                assert!(matches!(phase, WINDOW_STATE_WAITING | WINDOW_STATE_NATIVE));
            } else {
                assert!(matches!(
                    phase,
                    WINDOW_STATE_WAITING
                        | WINDOW_STATE_OPENING
                        | WINDOW_STATE_LIVE
                        | WINDOW_STATE_NATIVE
                ));
            }

            let current = e.window_token(w.id);
            for token in [current, w.openings.older] {
                assert_eq!(
                    e.window_visible(w.id, token),
                    token == current
                        && w.near
                        && matches!(phase, WINDOW_STATE_OPENING | WINDOW_STATE_LIVE)
                );
            }
            if phase == WINDOW_STATE_OPENING {
                assert_ne!(current, 0);
                w.openings.remember(current);
            }
            w.phase = phase;
        }
    }
}

#[test]
fn visibility_checks_coalesce_without_downgrading_dirty_text() {
    let mut e = DocumentEngine::new();
    e.frame_take_text();
    e.frame_check_visibility();
    e.frame_check_visibility();
    assert_eq!(e.frame_take_text(), FRAME_STATE_VISIBILITY);
    assert_eq!(e.frame_take_text(), FRAME_STATE_CLEAN);
    e.frame_invalidate();
    e.frame_check_visibility();
    assert_eq!(e.frame_take_text(), FRAME_STATE_DIRTY);
}

#[test]
fn recovery_and_layout_timers_fit_inside_their_grace_periods() {
    let mut e = DocumentEngine::new();
    let recovery = e.route_recovery_ms();
    let retry = e.page_retry_ms();
    let hold = e.page_hold_ms();
    let settle = e.window_settle_ms();
    let leave = e.window_leave_ms();
    assert!(0.0 < recovery && recovery < retry && retry < hold && hold.is_finite());
    assert!(0.0 < settle && settle < leave && leave < hold);
}

#[test]
fn timestamp_rows_accumulate_by_id_and_are_consumed_once() {
    let mut e = DocumentEngine::new();
    e.budget_open(true, false);
    let a = e.budget_add(1, BUDGET_ITEM_NONE);
    let b = e.budget_add(1, BUDGET_ITEM_NONE);
    for id in [a, b] {
        assert!(e.budget_drawn(id, 0.0, 16.0, 100.0, 1.0));
    }
    let generation = e.budget_generation();
    rendering::rows(&mut e, &[b, a, BUDGET_ITEM_NONE, b], &[2.0, 1.0, 99.0, 3.0]);
    e.budget_samples(generation);
    e.budget_samples(generation);
    e.budget_finish(8.0);
    assert_eq!(e.budget_cost(a), 1.0);
    assert_eq!(e.budget_cost(b), 5.0);
}

#[test]
fn document_interleavings() {
    #[derive(Clone, Copy, Debug)]
    enum Family {
        Visit,
        Admission,
        Route,
        Session,
        Membership,
        Page,
        Frame,
        Budget,
        Window,
        Stop,
    }
    use Family::*;

    // Repetition weights the draw and renderer paths. Stop is independently
    // possible on every step, including the first, but does not dominate runs.
    let choices = [
        Visit, Admission, Route, Session, Membership, Page, Frame, Frame, Budget, Budget, Window,
        Window,
    ];
    let mut hits = Coverage::default();

    for seed in 1..=SEEDS {
        let mut r = Random {
            bits: seed,
            clock: 4_294_960.0,
            last_valid: None,
        };
        let mut e = DocumentEngine::new();
        let mut m = Model {
            epoch: 1,
            items: [BUDGET_ITEM_NONE; 2],
            sessions: vec![self::Session {
                closed: true,
                ..Default::default()
            }],
            windows: vec![self::Window::default()],
            ..Model::default()
        };
        let mut step = 0;
        let mut family = Visit;

        let outcome = catch_unwind(AssertUnwindSafe(|| {
            for index in 0..STEPS {
                step = index;
                family = if r.index(STEPS) == 0 {
                    Stop
                } else {
                    r.pick(&choices)
                };
                match family {
                    Visit => m.visit(&mut e, &mut r, &mut hits),
                    Admission => routing::admission(&mut m, &mut e, &mut r),
                    Route => routing::route(&mut m, &mut e, &mut r, &mut hits),
                    Session => routing::session(&mut m, &mut e, &mut r, &mut hits),
                    Membership => lifecycle::membership(&mut m, &mut e, &mut r, &mut hits),
                    Page => lifecycle::page(&mut m, &mut e, &mut r, &mut hits),
                    Frame => lifecycle::frame(&mut m, &mut e, &mut r, &mut hits),
                    Budget => rendering::budget(&mut m, &mut e, &mut r, &mut hits),
                    Window => rendering::window(&mut m, &mut e, &mut r, &mut hits),
                    Stop => {
                        e.engine_stop();
                        m.stopped = true;
                        m.depth = 0;
                        m.requested_tick = None;
                        m.clients.fill(0);
                        hits.stops += 1;
                    }
                }
                m.check(&mut e);
            }
        }));
        if let Err(error) = outcome {
            eprintln!("replay seed={seed} step={step} family={family:?}");
            resume_unwind(error);
        }
    }

    eprintln!("{SEEDS} seeds × {STEPS} steps: {hits:?}");

    assert!(hits.stops > 0);
    assert!(hits.swaps > 0);
    assert!(hits.losses > 0);
    assert!(hits.ticks > 0);
    assert!(hits.publications > 0);

    assert!(hits.boots > 0);
    assert!(hits.expired_holds > 0);
    assert!(hits.draws > 0);
    assert!(hits.nan_times > 0);
    assert!(hits.infinite_times > 0);
    assert!(hits.negative_times > 0);
    assert!(hits.backward_times > 0);
    assert!(hits.zero_pixel_draws > 0);
    assert!(hits.samples > 0);
    assert!(hits.row_batches > 0);
    assert!(hits.settled_items > 0);
    assert!(hits.commits > 0);
    assert!(hits.discarded_openings > 0);
}
