use super::*;
use crate::DocumentEngine;

mod oracle;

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

#[test]
fn partial_release_drains_compact_without_losing_fifo_or_known_ids() {
    let mut e = start(1, 128, 128, 0.0);
    e.zone_mark_first_paint();
    e.zone_set_idle(true);

    for id in 2..130 {
        assert!(e.zone_hint(id, 1));
    }
    let tokens: Vec<_> = (2..130).map(|id| action(&mut e, ZONE_ACTION_FETCH, id)).collect();
    e.zone_set_network_policy(true, false);

    for (i, token) in tokens.into_iter().enumerate() {
        let id = i as u32 + 2;
        assert!(e.zone_known(id));
        assert_eq!(action(&mut e, ZONE_ACTION_CANCEL, id), token);

        assert!(!e.zone_known(id));
        if i == 63 {
            assert_eq!((e.zones.head, e.zones.releases.len()), (0, 64));
        }
    }
    assert_eq!(e.zone_next(), 0);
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
fn connection_restrictions_survive_start_and_restart() {
    for (save, slow) in [(true, false), (false, true)] {
        let mut e = DocumentEngine::new();
        e.zone_set_network_policy(save, slow);

        for _ in 0..2 {
            assert!(e.zone_start(1, 1, 1, 1, 0.0));
            e.zone_mark_first_paint();
            e.zone_set_idle(true);

            assert!(!e.zone_hint(2, 1));
            assert_eq!(e.zone_next(), 0);
            e.zone_stop();
        }

        assert!(e.zone_start(1, 1, 1, 1, 0.0));
        e.zone_set_network_policy(false, false);
        warm(&mut e, 2, 1.0);
    }
}

#[test]
fn restoring_a_still_hidden_document_cannot_issue_a_prefetch() {
    let mut e = start(1, 1, 1, 0.0);
    e.zone_mark_first_paint();
    e.zone_set_idle(true);
    e.visibility_changed(true);

    assert!(e.zone_hint(2, 1));
    assert_eq!(e.zone_next(), 0);
    e.page_hide(true);
    e.page_show();

    assert!(e.zone_hint(3, 1));
    assert_eq!(e.zone_next(), 0);
    e.visibility_changed(false);
    action(&mut e, ZONE_ACTION_FETCH, 3);
}

#[test]
fn hints_and_undrained_cleanup_keep_url_keys_alive_but_facts_do_not() {
    let mut e = start(1, 1, 1, 0.0);
    e.zone_set_fact(2, true);
    assert!(!e.zone_known(2));

    assert!(e.zone_hint(2, 1));
    assert!(e.zone_hint(2, 2));
    assert!(e.zone_known(2));

    e.zone_mark_first_paint();
    e.zone_set_idle(true);
    let token = action(&mut e, ZONE_ACTION_FETCH, 2);

    assert!(e.zone_known(2));
    e.zone_set_network_policy(true, false);
    assert!(e.zone_known(2));

    assert_eq!(action(&mut e, ZONE_ACTION_CANCEL, 2), token);
    assert!(!e.zone_known(2));
    assert!(e.zone_fact(2));
}

#[test]
fn reader_history_is_bounded_independently_of_gpu_residency() {
    let mut e = start(1, 1, 1, 0.0);
    warm(&mut e, u32::MAX, 4.0);

    for id in 2..=MAX_VISITED as u32 {
        visit(&mut e, id, 1.0);
        if id > 2 {
            action(&mut e, ZONE_ACTION_EVICT, id - 2);
        }
    }

    assert!(e.zone_visited(1));
    visit(&mut e, 1, 1.0);
    action(&mut e, ZONE_ACTION_EVICT, MAX_VISITED as u32 - 1);

    visit(&mut e, MAX_VISITED as u32 + 1, 1.0);
    action(&mut e, ZONE_ACTION_EVICT, MAX_VISITED as u32);

    assert!(!e.zone_visited(2));
    assert!(e.zone_visited(1) && e.zone_visited(3));
    assert_eq!(e.zone_ring(u32::MAX), ZONE_RING_WARM);
    assert_eq!(e.zone_next(), 0);
}

#[test]
fn facts_are_bounded_and_frozen_with_the_reader() {
    let mut e = start(0, 0, 0, 0.0);
    for id in 1..=MAX_FACTS as u32 {
        e.zone_set_fact(id, true);
    }
    e.zone_set_fact(1, true);

    e.page_hide(true);
    e.zone_set_fact(1, false);
    e.zone_set_fact(u32::MAX, true);
    e.page_show();

    assert!(e.zone_fact(1) && e.zone_fact(2));
    assert!(!e.zone_fact(u32::MAX));

    e.zone_set_fact(u32::MAX, true);
    assert!(e.zone_fact(1) && e.zone_fact(3) && e.zone_fact(u32::MAX));
    assert!(!e.zone_fact(2));

    e.zone_stop();
    e.zone_set_fact(2, true);
    assert!(!e.zone_fact(1) && !e.zone_fact(2));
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
    stale(&mut e, 5, abandoned);
    assert_eq!(action(&mut e, ZONE_ACTION_READY, 1), back);
    swap(&mut e);
    assert_eq!(action(&mut e, ZONE_ACTION_CANCEL, 1), back);
    stale(&mut e, 1, back);
    assert_eq!(e.zone_ring(1), ZONE_RING_PARKED);
}

#[test]
fn hover_to_click_promotes_the_issued_fetch_even_at_token_exhaustion() {
    let mut e = start(1, 1, 1, 0.0);
    e.zones.serial = u32::MAX - 1;
    e.zone_mark_first_paint();
    e.zone_set_idle(true);

    assert!(e.zone_hint(2, 1));
    let hover = action(&mut e, ZONE_ACTION_FETCH, 2);
    assert_eq!(hover, u32::MAX);

    assert_eq!(e.zone_navigate(2), hover);
    assert!(e.zone_pending(hover));
    e.zone_set_network_policy(true, false);
    assert_eq!(e.zone_next(), 0);

    assert!(e.zone_fetched(2, hover, 8.0));
    assert_eq!(action(&mut e, ZONE_ACTION_READY, 2), hover);
    assert!(e.zone_commit(2, hover, 1.0));

    assert_eq!(e.zone_ring(2), ZONE_RING_ACTIVE);
    assert_eq!(e.zone_next(), 0);
}

#[test]
fn promotion_failure_and_same_url_retry_fence_old_deliveries() {
    let mut e = start(1, 1, 1, 0.0);
    e.zone_mark_first_paint();
    e.zone_set_idle(true);
    e.zone_hint(2, 1);
    let spec = action(&mut e, ZONE_ACTION_FETCH, 2);
    let nav = e.zone_navigate(2);
    assert_eq!(nav, spec);
    assert_eq!(e.zone_next(), 0);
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
fn impossible_admissions_only_evict_the_incoming_root() {
    let mut e = start(1, 2, 1, 12.0);
    visit(&mut e, 2, 4.0);
    warm(&mut e, 3, 4.0);
    warm(&mut e, 4, 4.0);

    for bytes in [13.0, f64::MAX] {
        warm(&mut e, 5, bytes);
        action(&mut e, ZONE_ACTION_EVICT, 5);
        assert_eq!(e.zone_ring(5), ZONE_RING_COLD);
        assert_eq!(e.zone_next(), 0);
    }

    visit(&mut e, 6, 13.0);
    action(&mut e, ZONE_ACTION_EVICT, 2);
    assert_eq!(e.zone_next(), 0);

    assert_eq!(e.zone_ring(1), ZONE_RING_PARKED);
    assert_eq!(e.zone_ring(3), ZONE_RING_WARM);
    assert_eq!(e.zone_ring(4), ZONE_RING_WARM);

    warm(&mut e, 7, 5.0);
    action(&mut e, ZONE_ACTION_EVICT, 3);
    action(&mut e, ZONE_ACTION_EVICT, 1);
    assert_eq!(e.zone_next(), 0);
}

#[test]
fn pinned_overflow_protects_even_unpinned_entries_before_ready_is_drained() {
    let mut e = start(1, 2, 1, 12.0);
    visit(&mut e, 2, 3.0);
    warm(&mut e, 3, 6.0);
    warm(&mut e, 4, 3.0);

    assert!(e.zone_hint(5, 1));
    let spec = action(&mut e, ZONE_ACTION_FETCH, 5);
    let nav = e.zone_navigate(3);

    assert!(e.zone_fetched(5, spec, 7.0));
    action(&mut e, ZONE_ACTION_EVICT, 5);
    assert_eq!(action(&mut e, ZONE_ACTION_READY, 3), nav);

    assert_eq!(e.zone_ring(1), ZONE_RING_PARKED);
    assert_eq!(e.zone_ring(3), ZONE_RING_WARM);
    assert_eq!(e.zone_ring(4), ZONE_RING_WARM);
    assert_eq!(e.zone_ring(5), ZONE_RING_COLD);

    assert!(e.zone_commit(3, nav, 6.0));
    action(&mut e, ZONE_ACTION_EVICT, 1);
    assert_eq!(e.zone_next(), 0);
}

#[test]
fn a_full_pinned_ring_cannot_trade_an_unrelated_parked_root_for_space() {
    let mut e = start(1, 1, 1, 8.0);
    visit(&mut e, 2, 4.0);
    warm(&mut e, 3, 4.0);

    assert!(e.zone_hint(4, 1));
    let spec = action(&mut e, ZONE_ACTION_FETCH, 4);
    let nav = e.zone_navigate(3);
    assert_eq!(action(&mut e, ZONE_ACTION_READY, 3), nav);

    assert!(e.zone_fetched(4, spec, 4.0));
    action(&mut e, ZONE_ACTION_EVICT, 4);

    assert_eq!(e.zone_ring(1), ZONE_RING_PARKED);
    assert_eq!(e.zone_ring(3), ZONE_RING_WARM);
    assert_eq!(e.zone_next(), 0);
}

#[test]
fn invalid_fetch_measurements_do_not_consume_either_kind_of_ticket() {
    let mut e = start(1, 1, 1, 8.0);
    e.zone_mark_first_paint();
    e.zone_set_idle(true);

    assert!(e.zone_hint(2, 1));
    let spec = action(&mut e, ZONE_ACTION_FETCH, 2);
    let nav = e.zone_navigate(3);
    assert_eq!(action(&mut e, ZONE_ACTION_FETCH, 3), nav);

    for bytes in [-1.0, f64::NEG_INFINITY, f64::INFINITY, f64::NAN] {
        assert!(!e.zone_fetched(2, spec, bytes));
        assert!(!e.zone_fetched(3, nav, bytes));
        assert_eq!(e.zone_next(), 0);
    }

    assert!(e.zone_fetched(2, spec, 8.0));
    assert!(e.zone_fetched(3, nav, 8.0));
    assert_eq!(action(&mut e, ZONE_ACTION_READY, 3), nav);

    assert!(e.zone_commit(3, nav, f64::NAN));
    action(&mut e, ZONE_ACTION_EVICT, 1);
    assert_eq!(e.zone_ring(2), ZONE_RING_WARM);
    assert_eq!(e.zone_next(), 0);
}

#[test]
fn whole_byte_accounting_does_not_lose_units_above_f64_integer_precision() {
    let big = (1_u64 << 53) as f64;
    let mut e = start(1, 2, 1, big);

    warm(&mut e, 2, 1.0);
    warm(&mut e, 3, big);
    action(&mut e, ZONE_ACTION_EVICT, 2);

    warm(&mut e, 4, 0.25);
    action(&mut e, ZONE_ACTION_EVICT, 3);
    assert_eq!(e.zone_next(), 0);

    let mut tiny = start(1, 1, 1, 0.5);
    warm(&mut tiny, 2, 0.25);
    action(&mut tiny, ZONE_ACTION_EVICT, 2);

    warm(&mut tiny, 3, 0.0);
    assert_eq!(tiny.zone_ring(3), ZONE_RING_WARM);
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
    assert_eq!(e.zone_navigate(3), 0);
    assert!(e.zone_pending(last));
    assert_eq!(e.zone_next(), 0);

    assert!(e.zone_fetched(2, last, 1.0));
    assert_eq!(action(&mut e, ZONE_ACTION_READY, 2), last);
    assert_eq!(e.zone_navigate(3), 0);
    assert!(e.zone_commit(2, last, 1.0));

    e.zone_stop();
    action(&mut e, ZONE_ACTION_EVICT, 1);
    assert!(e.zone_start(2, 1, 1, 1, 0.0));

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


#[test]
fn occlusion_marks_a_parked_zone_and_keeps_its_budget_and_order() {
    let mut e = DocumentEngine::new();
    assert!(e.zone_start(1, 2, 0, 0, 0.0));

    let go = |e: &mut DocumentEngine, id: u32| {
        let token = e.zone_navigate(id);
        loop {
            match e.zone_next() {
                ZONE_ACTION_FETCH => assert!(e.zone_fetched(id, token, 10.0)),
                ZONE_ACTION_READY => break,
                ZONE_ACTION_EVICT => {}
                other => panic!("unexpected action {other}"),
            }
        }
        assert!(e.zone_commit(id, token, 10.0));
    };

    // Only a parked zone can be occluded.
    for id in [0, 1, 2, 99] {
        assert!(!e.zone_set_occluded(id, true));
    }

    go(&mut e, 2);
    assert_eq!(e.zone_ring(1), ZONE_RING_PARKED);
    assert!(e.zone_set_occluded(1, true));
    assert_eq!(e.zone_ring(1), ZONE_RING_OCCLUDED);
    assert!(e.zone_known(1) && e.zone_visited(1));

    assert!(e.zone_set_occluded(1, false));
    assert_eq!(e.zone_ring(1), ZONE_RING_PARKED);
    assert!(e.zone_set_occluded(1, true));

    // A swap and a BFCache freeze keep the room. The freeze refuses changes.
    e.route_swap();
    e.route_swapped();
    e.page_hide(true);
    assert!(!e.zone_set_occluded(1, false));
    e.page_show();
    assert_eq!(e.zone_ring(1), ZONE_RING_OCCLUDED);

    // The return needs no fetch, and the active zone is never occluded.
    let token = e.zone_navigate(1);
    assert_eq!(e.zone_next(), ZONE_ACTION_READY);
    assert!(e.zone_commit(1, token, 10.0));
    assert_eq!((e.zone_ring(1), e.zone_ring(2)), (ZONE_RING_ACTIVE, ZONE_RING_PARKED));
    assert!(!e.zone_set_occluded(1, true));

    // Occluded and parked zones share one limit. The oldest goes first.
    assert!(e.zone_set_occluded(2, true));
    go(&mut e, 3);
    assert!(e.zone_set_occluded(1, true));
    let token = e.zone_navigate(4);
    assert_eq!(e.zone_next(), ZONE_ACTION_FETCH);
    assert!(e.zone_fetched(4, token, 10.0));
    assert_eq!(e.zone_next(), ZONE_ACTION_READY);
    assert!(e.zone_commit(4, token, 10.0));
    assert_eq!((e.zone_next(), e.zone_action_id()), (ZONE_ACTION_EVICT, 2));
    assert_eq!(e.zone_ring(2), ZONE_RING_COLD);
    assert_eq!((e.zone_ring(1), e.zone_ring(3)), (ZONE_RING_OCCLUDED, ZONE_RING_PARKED));

    // Device loss evicts the occluded room with the others.
    e.on_device_lost();
    let mut evicted = alloc::vec::Vec::new();
    while e.zone_next() == ZONE_ACTION_EVICT {
        evicted.push(e.zone_action_id());
    }
    evicted.sort_unstable();
    assert_eq!(evicted, [1, 3]);
    assert!(!e.zone_set_occluded(1, false));
}
