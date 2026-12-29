use super::*;
use crate::DocumentEngine;

fn measured() -> (DocumentEngine, u32) {
    let mut e = DocumentEngine::new();
    e.budget_open(true, true);
    let id = e.budget_add(ALL_LEVELS, BUDGET_ITEM_NONE);

    assert!(e.budget_drawn(id, 0.0, 16.0, 100.0, 1.0));
    (e, id)
}

fn settle(e: &mut DocumentEngine, id: u32, now: f64, gap: f64) {
    assert!(e.budget_include(id, 1.0));
    e.budget_settle(now, 16.0, gap, 0.5);
}

#[test]
fn rejected_timestamps_stay_rejected_until_disposal_without_reusing_ids() {
    let (mut e, id) = measured();
    let old = e.budget_generation();

    assert!(e.budget_sample(id, old, 9.0));
    assert!(e.budget_sample(id, old, 9.0));
    e.budget_finish(16.0);
    assert_eq!(e.budget_source(), BUDGET_SOURCE_FENCES);

    e.budget_open(true, false);
    assert_eq!(e.budget_source(), BUDGET_SOURCE_GAPS);
    e.budget_dispose();
    e.budget_open(true, true);

    let next = e.budget_add(ALL_LEVELS, BUDGET_ITEM_NONE);
    let current = e.budget_generation();

    assert_eq!(e.budget_source(), BUDGET_SOURCE_STAMPS);
    assert!(!e.budget_sample(next, old, 50.0));
    assert!(!e.budget_sample(id, current, 50.0));
    assert!(!e.budget_remove(id));
    assert_eq!(e.budget_level(next), 0);
}

#[test]
fn empty_bad_and_stale_batches_cannot_reuse_a_checked_decision() {
    let (mut e, id) = measured();
    let old = e.budget_generation();

    assert!(e.budget_sample(id, old, 12.0));
    settle(&mut e, id, 0.0, 16.0);
    assert!(e.budget.checked);

    let next = e.budget_generation();
    for ms in [-1.0, f32::NAN, f32::INFINITY] {
        assert!(!e.budget_sample(id, next, ms));
    }

    assert!(!e.budget_sample(id, old, 50.0));
    settle(&mut e, id, 500.0, 16.0);
    assert!(!e.budget.checked);
    assert_eq!(e.budget_level(id), 0);

    let current = e.budget_generation();
    assert!(e.budget_sample(id, current, 1.0));
    e.budget_finish(16.0);
    assert!(e.budget.checked);

    e.budget_failed(BUDGET_SOURCE_STAMPS);
    assert!(!e.budget.checked);
    assert!(e.budget_cost(id).is_nan());
}

#[test]
fn bad_scale_and_bad_pixel_counts_cannot_poison_a_checked_cost() {
    let mut item = Item::new(ALL_LEVELS, 0);
    item.drawn(0.0, 16.0, 100.0, 0.5);
    item.smooth(3.0);
    assert_eq!(item.cost(), Some(12.0));

    item.drawn(16.0, 16.0, 0.0, f32::NAN);
    item.smooth(1.0);
    assert_eq!(item.cost(), Some(12.0));

    item.drawn(32.0, 16.0, 200.0, 1.0);
    for ms in [-1.0, f64::INFINITY, f64::NAN] {
        item.smooth(ms);
    }

    assert_eq!(item.cost(), Some(24.0));
    item.smooth(4.0);
    assert_eq!(item.cost(), Some(20.0));
}

#[test]
fn an_invalid_allocation_cannot_lower_quality_from_old_costs() {
    let (mut e, id) = measured();

    for (share, frame) in [(0.0, 16.0), (-1.0, 16.0), (f32::NAN, 16.0), (1.0, 0.0)] {
        for now in [0.0, 600.0] {
            let stamp = e.budget_generation();

            assert!(e.budget_sample(id, stamp, 12.0));
            assert!(e.budget_include(id, share));
            e.budget_settle(now, frame, 16.0, 0.5);
        }

        assert_eq!(e.budget_level(id), 0);
    }
}

#[test]
fn pending_fence_survives_throttling_and_arrival_without_a_gap() {
    let mut e = DocumentEngine::new();
    e.budget_open(false, true);
    let id = e.budget_add(ALL_LEVELS, BUDGET_ITEM_NONE);

    assert!(e.budget_drawn(id, 0.0, 16.0, 100.0, 1.0));
    e.budget_fence(12.0);
    settle(&mut e, id, 16.0, 16.0);
    assert!(e.budget_drawn(id, 16.0, 16.0, 100.0, 1.0));

    for now in [32.0, 48.0, 516.0] {
        settle(&mut e, id, now, 16.0);
        assert_eq!(e.budget_level(id), 0);
    }

    e.budget_fence(12.0);
    settle(&mut e, id, 520.0, 0.0);
    assert_eq!(e.budget_level(id), 0);
    settle(&mut e, id, 536.0, 16.0);
    assert_eq!(e.budget_level(id), 1);
}

#[test]
fn borderline_frame_gaps_do_not_start_a_recovery_hold() {
    let mut e = DocumentEngine::new();
    let id = e.budget_add(ALL_LEVELS, BUDGET_ITEM_NONE);

    settle(&mut e, id, 0.0, 32.0);
    settle(&mut e, id, 500.0, 32.0);
    assert_eq!(e.budget_level(id), 1);

    settle(&mut e, id, 519.0, 19.0);
    settle(&mut e, id, 3519.0, 19.0);
    assert_eq!(e.budget_level(id), 1);

    settle(&mut e, id, 3535.0, 16.0);
    settle(&mut e, id, 6535.0, 16.0);
    assert_eq!(e.budget_level(id), 0);
}

#[test]
fn item_zero_can_step_across_a_fractional_clock_boundary_without_wrapping() {
    let mut e = DocumentEngine::new();
    let still = BUDGET_LEVELS.len() as u32 - 1;
    let id = e.budget_add(1 | (1 << still), BUDGET_ITEM_NONE);
    let start = u32::MAX as f64 - 99.5;

    assert_eq!(id, 0);
    settle(&mut e, id, start, 32.0);
    settle(&mut e, id, start - 0.01, 32.0);
    settle(&mut e, id, start + 499.99, 32.0);
    assert_eq!(e.budget_level(id), 0);

    settle(&mut e, id, start + 500.0, 32.0);
    assert_eq!(e.budget_level(id), still);
    settle(&mut e, id, start + 516.0, 16.0);
    settle(&mut e, id, start + 3516.0, 16.0);
    assert_eq!(e.budget_level(id), 0);
}
