use super::*;
use crate::DocumentEngine;
use super::{
    LOADING_KIND_DOCUMENT as DOCUMENT, LOADING_KIND_FONTS as FONTS, LOADING_KIND_GPU as GPU,
    LOADING_KIND_IMAGE as IMAGE, LOADING_KIND_PAGE as PAGE, LOADING_KIND_TEXT as TEXT,
    LOADING_STATE_ACTIVE as ACTIVE, LOADING_STATE_FINISHING as FINISHING,
    LOADING_STATE_IDLE as IDLE, LOADING_STATE_WAITING as WAITING,
};

const INVALID: [f64; 5] = [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -1.0, f64::MAX];

// Ticks every 10 ms over (from, to].
fn run(e: &mut DocumentEngine, from: u32, to: u32) {
    for now in (from + 10..=to).step_by(10) {
        e.loading_tick(f64::from(now));
    }
}

fn close(a: f64, b: f64) {
    assert!((a - b).abs() < 1e-6, "{a} is not {b}");
}

#[test]
fn estimates_blend_successes_and_clamp() {
    let mut e = DocumentEngine::new();
    close(e.loading_estimate(PAGE), 700.0);

    let id = e.loading_begin(PAGE, 0.0);
    assert!(e.loading_end(id, 1700.0, true));
    close(e.loading_estimate(PAGE), 1000.0);
    close(e.loading_estimate(DOCUMENT), 1200.0);

    let id = e.loading_begin(PAGE, 5000.0);
    assert!(e.loading_end(id, 9000.0, false));
    close(e.loading_estimate(PAGE), 1000.0);

    e.loading_seed_estimate(TEXT, 60.0);
    let id = e.loading_begin(TEXT, 10_000.0);
    e.loading_end(id, 10_000.0, true);
    assert_eq!(e.loading_estimate(TEXT), 50.0);
}

#[test]
fn seeds_read_back_clamp_and_reject_garbage() {
    let mut e = DocumentEngine::new();
    for kind in 0..6 {
        e.loading_seed_estimate(kind, 300.0 + f64::from(kind));
    }
    for kind in 0..6 {
        assert_eq!(e.loading_estimate(kind), 300.0 + f64::from(kind));
    }

    for ms in [f64::NAN, f64::INFINITY, -1.0, 0.0] {
        e.loading_seed_estimate(PAGE, ms);
        assert_eq!(e.loading_estimate(PAGE), 301.0);
    }
    e.loading_seed_estimate(PAGE, 1.0);
    assert_eq!(e.loading_estimate(PAGE), 50.0);
    e.loading_seed_estimate(PAGE, 1e9);
    assert_eq!(e.loading_estimate(PAGE), 10_000.0);

    e.loading_seed_estimate(6, 100.0);
    assert_eq!(e.loading_estimate(6), 0.0);
    e.loading_reset();
    assert_eq!(e.loading_estimate(PAGE), 700.0);
}

#[test]
fn fast_load_never_shows() {
    let mut e = DocumentEngine::new();
    let id = e.loading_begin(PAGE, 0.0);
    for now in 1..=2000 {
        // It ends in time, but its linger crosses the show limit.
        if now == 990 { assert!(e.loading_end(id, 990.0, true)); }
        let state = e.loading_tick(f64::from(now));
        assert_eq!(state, if now < 1150 { WAITING } else { IDLE }, "{now}");
        assert!(!e.loading_visible());
        assert_eq!(e.loading_progress(), 0.0);
    }
}

#[test]
fn a_task_that_ends_late_between_frames_does_not_flash_the_thread() {
    let mut e = DocumentEngine::new();
    let id = e.loading_begin(PAGE, 0.0);
    e.loading_tick(900.0);
    e.loading_end(id, 1200.0, true);
    assert_eq!(e.loading_tick(1210.0), WAITING);
    assert_eq!(e.loading_tick(1360.0), IDLE);
}

#[test]
fn slow_load_shows_labels_finishes_and_hides_on_time() {
    let mut e = DocumentEngine::new();
    let id = e.loading_begin(PAGE, 0.0);
    assert_eq!(e.loading_tick(999.0), WAITING);
    assert_eq!(e.loading_tick(1000.0), ACTIVE);
    assert!(e.loading_visible());
    e.loading_tick(1999.0);
    assert!(!e.loading_label_visible());
    e.loading_tick(2000.0);
    assert!(e.loading_label_visible());

    e.loading_end(id, 2500.0, true);
    assert!(!e.loading_label_visible());
    assert_eq!(e.loading_tick(2659.0), ACTIVE);
    assert_eq!(e.loading_tick(2660.0), FINISHING);
    assert!(e.loading_progress() < 1.0);
    e.loading_tick(3039.0);
    assert!(e.loading_progress() < 1.0);
    e.loading_tick(3040.0);
    assert_eq!(e.loading_progress(), 1.0);
    assert_eq!(e.loading_tick(3079.0), FINISHING);
    assert_eq!(e.loading_tick(3080.0), IDLE);
    assert!(!e.loading_visible());
    assert_eq!(e.loading_progress(), 0.0);
}

#[test]
fn a_shown_thread_stays_for_its_minimum() {
    let mut e = DocumentEngine::new();
    let id = e.loading_begin(PAGE, 0.0);
    e.loading_tick(1000.0);
    e.loading_end(id, 1010.0, true);
    assert_eq!(e.loading_tick(1699.0), ACTIVE);
    assert_eq!(e.loading_tick(1700.0), FINISHING);
}

#[test]
fn estimates_creep_to_their_ceiling_and_no_further() {
    let mut e = DocumentEngine::new();
    for kind in [PAGE, TEXT, FONTS] {
        e.loading_seed_estimate(kind, 50.0);
        e.loading_begin(kind, 0.0);
    }
    for now in (0..10_000).step_by(10) {
        e.loading_tick(f64::from(now));
        assert!(e.loading_target() <= 0.90);
        assert!(e.loading_progress() <= 0.90);
    }
    assert!(e.loading_target() > 0.899);
    assert!(e.loading_progress() > 0.899);
}

#[test]
fn real_progress_stops_short_of_the_end() {
    let mut e = DocumentEngine::new();
    let page = e.loading_begin(PAGE, 0.0);
    for _ in 0..200 {
        let id = e.loading_begin(IMAGE, 0.0);
        e.loading_end(id, 0.0, true);
    }
    assert_eq!(e.loading_target(), 0.98);

    e.loading_navigate(PAGE, 0.0);
    assert!(!e.loading_report(page, 0.5));
    let page = e.loading_bottleneck();
    assert_eq!(page, PAGE);
    let id = e.loading.serial;
    assert!(e.loading_report(id, 0.4));
    assert_eq!(e.loading_target(), 0.4);
    assert!(e.loading_report(id, 0.2));
    assert_eq!(e.loading_target(), 0.4);
    assert!(e.loading_report(id, 7.0));
    assert_eq!(e.loading_target(), 0.98);
    for fraction in [f64::NAN, f64::INFINITY, -0.1] {
        assert!(!e.loading_report(id, fraction));
    }
    run(&mut e, 0, 9000);
    assert!(e.loading_progress() <= 0.98);
}

#[test]
fn progress_never_falls_and_completes_only_while_finishing() {
    let mut e = DocumentEngine::new();
    let page = e.loading_begin(PAGE, 0.0);
    let mut last = 0.0;
    let mut finished = false;
    for now in (0..6000).step_by(16) {
        // Late joins lower the target. The fill must hold.
        if now == 2000 {
            e.loading_end(page, 2000.0, true);
            let before = e.loading_target();
            for _ in 0..8 { e.loading_join(IMAGE, 2000.0); }
            assert!(e.loading_target() < before);
        }
        if now == 3200 {
            while e.loading_pending() > 0 {
                let id = e.loading.tasks[0].id;
                e.loading_end(id, 3200.0, true);
            }
        }
        let state = e.loading_tick(f64::from(now));
        if state == IDLE { break; }
        let progress = e.loading_progress();
        assert!(progress >= last, "{now}: {progress} < {last}");
        assert!(progress < 1.0 || state == FINISHING);
        finished |= progress == 1.0;
        last = progress;
    }
    assert!(finished);
    assert_eq!(e.loading_state(), IDLE);
}

#[test]
fn easing_does_not_depend_on_the_frame_rate() {
    let fill = |step: usize| {
        let mut e = DocumentEngine::new();
        let id = e.loading_begin(PAGE, 0.0);
        e.loading_report(id, 0.8);
        for now in (1000..=1450).step_by(step) { e.loading_tick(now as f64); }
        f64::from(e.loading_progress())
    };
    close(fill(450), 0.8 * (1.0 - (-1.0_f64).exp()));
    assert!((fill(450) - fill(10)).abs() < 1e-5);
}

#[test]
fn deadlines_release_stuck_tasks_without_teaching() {
    let mut e = DocumentEngine::new();
    let page = e.loading_begin(PAGE, 0.0);
    let gpu = e.loading_begin(GPU, 1000.0);
    e.loading_tick(2999.0);
    assert_eq!(e.loading_pending(), 2);
    e.loading_tick(3000.0);
    assert_eq!(e.loading_pending(), 1);
    assert!(!e.loading_end(gpu, 3001.0, true));
    assert_eq!(e.loading_join(GPU, 3001.0), 0);

    e.loading_tick(9999.0);
    assert_eq!(e.loading_pending(), 1);
    assert!(!e.loading_end(page, 10_000.0, true));
    assert_eq!(e.loading_pending(), 0);
    assert_eq!(e.loading_tick(10_159.0), ACTIVE);
    assert_eq!(e.loading_tick(10_160.0), FINISHING);
    assert_eq!(e.loading_estimate(PAGE), 700.0);
    assert_eq!(e.loading_estimate(GPU), 900.0);
}

#[test]
fn decorative_work_past_its_deadline_joins_no_running_load() {
    let mut e = DocumentEngine::new();
    let page = e.loading_begin(PAGE, 0.0);
    assert_ne!(e.loading_begin(GPU, 2999.0), 0);
    e.loading_tick(3000.0);
    assert_eq!(e.loading_pending(), 1);

    // Both doors into the running load are closed.
    for now in [3000.0, 3001.0, 9000.0] {
        assert_eq!(e.loading_begin(GPU, now), 0, "{now}");
        assert_eq!(e.loading_join(GPU, now), 0, "{now}");
        assert_eq!(e.loading_pending(), 1);
    }
    assert_eq!(e.loading_bottleneck(), PAGE);
    assert_ne!(e.loading_begin(IMAGE, 9000.0), 0);

    // A new load has a new deadline.
    assert!(e.loading_end(page, 9000.0, true));
    let gpu = e.loading_navigate(GPU, 9000.0);
    assert_ne!(gpu, 0);
    assert!(e.loading_end(gpu, 9100.0, true));
    e.loading_tick(9300.0);
    assert_ne!(e.loading_begin(GPU, 50_000.0), 0);
    assert_eq!(e.loading_pending(), 1);
}

#[test]
fn a_clock_that_goes_back_releases_the_task_without_teaching() {
    let mut e = DocumentEngine::new();
    let id = e.loading_begin(PAGE, 1000.0);
    e.loading_tick(1400.0);

    assert!(e.loading_end(id, 900.0, true));
    assert_eq!(e.loading_pending(), 0);
    assert_eq!(e.loading_estimate(PAGE), 700.0);

    // The same reading again is not backward.
    let id = e.loading_begin(PAGE, 1400.0);
    assert!(e.loading_end(id, 1400.0, true));
    assert!(e.loading_estimate(PAGE) < 700.0);
}

#[test]
fn bottleneck_is_the_oldest_open_task() {
    let mut e = DocumentEngine::new();
    assert_eq!(e.loading_bottleneck(), u32::MAX);
    let page = e.loading_begin(PAGE, 0.0);
    let text = e.loading_begin(TEXT, 100.0);
    let fonts = e.loading_begin(FONTS, 100.0);
    assert_eq!(e.loading_bottleneck(), PAGE);
    e.loading_end(page, 200.0, true);
    assert_eq!(e.loading_bottleneck(), TEXT);
    e.loading_begin(PAGE, 200.0);
    e.loading_end(text, 300.0, true);
    assert_eq!(e.loading_bottleneck(), FONTS);
    e.loading_end(fonts, 300.0, false);
    assert_eq!(e.loading_bottleneck(), PAGE);
}

#[test]
fn work_joins_through_the_linger_then_starts_a_new_load() {
    let mut e = DocumentEngine::new();
    assert_eq!(e.loading_join(IMAGE, 0.0), 0);
    let page = e.loading_begin(PAGE, 0.0);
    e.loading_end(page, 900.0, true);
    let text = e.loading_begin(TEXT, 1059.0);
    assert_eq!(e.loading_tick(1060.0), ACTIVE);

    e.loading_navigate(PAGE, 1100.0);
    assert!(!e.loading_end(text, 1100.0, true));
    assert_eq!((e.loading_state(), e.loading_progress()), (ACTIVE, 0.0));

    // No frame ran since the old load ended: its age must not leak.
    let mut e = DocumentEngine::new();
    let page = e.loading_begin(PAGE, 0.0);
    e.loading_end(page, 900.0, true);
    assert_eq!(e.loading_join(IMAGE, 1060.0), 0);
    e.loading_begin(PAGE, 1060.0);
    assert_eq!(e.loading_tick(2059.0), WAITING);
    assert_eq!(e.loading_tick(2060.0), ACTIVE);
}

#[test]
fn new_work_takes_back_a_finishing_thread() {
    let mut e = DocumentEngine::new();
    let page = e.loading_begin(PAGE, 0.0);
    e.loading_tick(2000.0);
    e.loading_end(page, 2000.0, true);
    assert_eq!(e.loading_tick(2700.0), FINISHING);
    assert_eq!(e.loading_join(IMAGE, 2800.0), 0);
    e.loading_begin(PAGE, 2800.0);
    assert_eq!(e.loading_tick(2800.0), ACTIVE);
    assert_eq!(e.loading_progress(), 0.0);
}

#[test]
fn a_boot_thread_is_adopted_without_a_jump() {
    let mut e = DocumentEngine::new();
    let id = e.loading_begin(DOCUMENT, 0.0);
    assert!(!e.loading_adopt(f32::NAN, 1500.0));
    assert!(e.loading_adopt(0.4, 1500.0));
    assert!(!e.loading_adopt(0.1, 1500.0));
    assert_eq!(e.loading_tick(1500.0), ACTIVE);
    assert!((0.4..0.41).contains(&e.loading_progress()));
    e.loading_end(id, 1600.0, true);
    assert_eq!(e.loading_tick(1760.0), FINISHING);

    let mut e = DocumentEngine::new();
    assert!(e.loading_adopt(0.6, 1500.0));
    assert_eq!(e.loading_state(), FINISHING);
    assert_eq!(e.loading_progress(), 0.6);
    assert_eq!(e.loading_tick(1920.0), IDLE);
}

#[test]
fn invalid_input_changes_nothing() {
    let mut e = DocumentEngine::new();
    for now in INVALID {
        assert_eq!(e.loading_begin(PAGE, now), 0);
        assert_eq!(e.loading_navigate(PAGE, now), 0);
    }
    assert_eq!(e.loading_begin(6, 0.0), 0);
    assert_eq!(e.loading_begin(u32::MAX, 0.0), 0);
    assert_eq!(e.loading_state(), IDLE);

    let id = e.loading_begin(PAGE, 500.0);
    assert!(!e.loading_end(0, 600.0, true));
    assert!(!e.loading_end(id + 1, 600.0, true));
    for now in INVALID.into_iter().chain([0.0, 400.0, 600.0, 0.0, 600.0]) {
        assert_eq!(e.loading_tick(now), WAITING);
    }
    assert_eq!(e.loading_tick(1499.0), WAITING);
    assert_eq!(e.loading_tick(1500.0), ACTIVE);

    // The work is over even when its clock is not usable.
    assert!(e.loading_end(id, f64::NAN, true));
    assert!(!e.loading_end(id, 1500.0, true));
    assert_eq!(e.loading_estimate(PAGE), 700.0);
}

#[test]
fn the_task_table_is_bounded_and_ids_skip_zero() {
    let mut e = DocumentEngine::new();
    e.loading.serial = u32::MAX - 1;
    let first = e.loading_begin(IMAGE, 0.0);
    assert_eq!(first, u32::MAX);
    assert_eq!(e.loading_begin(IMAGE, 0.0), 1);
    for _ in 2..256 { assert_ne!(e.loading_begin(IMAGE, 0.0), 0); }
    assert_eq!(e.loading_begin(IMAGE, 0.0), 0);
    assert_eq!(e.loading_pending(), 256);
    assert!(e.loading_end(first, 1.0, true));
    assert_ne!(e.loading_begin(IMAGE, 1.0), 0);
}

#[test]
fn leaving_or_losing_the_page_abandons_work_but_keeps_estimates() {
    let events: [fn(&mut DocumentEngine); 4] = [
        |e| e.page_hide(true),
        |e| e.page_hide(false),
        |e| { e.on_device_lost(); },
        |e| e.engine_stop(),
    ];
    for (i, event) in events.into_iter().enumerate() {
        let mut e = DocumentEngine::new();
        e.loading_seed_estimate(PAGE, 1234.0);
        let id = e.loading_begin(PAGE, 0.0);
        run(&mut e, 0, 1500);
        assert_eq!(e.loading_state(), ACTIVE);
        event(&mut e);

        assert_eq!((e.loading_state(), e.loading_pending()), (IDLE, 0));
        assert_eq!((e.loading_progress(), e.loading_target()), (0.0, 0.0));
        assert!(!e.loading_end(id, 1600.0, true));
        assert_eq!(e.loading_estimate(PAGE), 1234.0);

        e.page_show();
        let next = e.loading_begin(PAGE, 9000.0);
        assert_eq!(next == 0, i == 3);
        assert_ne!(next, id);
        assert_eq!(e.loading_tick(9500.0), if i == 3 { IDLE } else { WAITING });
    }
}

#[test]
fn hidden_time_never_passes_and_never_teaches() {
    let mut e = DocumentEngine::new();
    let page = e.loading_begin(PAGE, 0.0);
    e.loading_tick(900.0);
    e.visibility_changed(true);
    assert_eq!(e.loading_tick(50_000.0), WAITING);
    e.visibility_changed(false);
    assert_eq!(e.loading_tick(90_000.0), WAITING);
    assert_eq!(e.loading_pending(), 1);
    assert_eq!(e.loading_tick(90_100.0), ACTIVE);

    // Work that ends behind the visitor still releases the thread.
    e.visibility_changed(true);
    assert!(e.loading_end(page, 95_000.0, true));
    assert_eq!(e.loading_estimate(PAGE), 700.0);
    e.visibility_changed(false);
    assert_eq!(e.loading_tick(99_000.0), ACTIVE);
    assert_eq!(e.loading_tick(99_700.0), FINISHING);
    assert_eq!(e.loading_tick(100_120.0), IDLE);
}

#[test]
fn a_background_tab_starts_counting_when_it_is_seen() {
    let mut e = DocumentEngine::new();
    e.visibility_changed(true);
    let id = e.loading_begin(DOCUMENT, 0.0);
    assert_ne!(id, 0);
    e.visibility_changed(false);
    assert_eq!(e.loading_tick(60_000.0), WAITING);
    assert_eq!(e.loading_tick(60_999.0), WAITING);
    assert_eq!(e.loading_tick(61_000.0), ACTIVE);
    e.loading_end(id, 61_000.0, true);
    assert_eq!(e.loading_estimate(DOCUMENT), 1200.0);
}

#[test]
fn reveal_sweeps_outward_and_respects_reduced_motion() {
    let mut e = DocumentEngine::new();
    let (mut progress, mut radius) = (0.0, 0.0);
    for ms in 0..=1500 {
        let p = e.loading_reveal_progress(f64::from(ms));
        let r = e.loading_reveal_radius(p, 800.0);
        let soft = e.loading_reveal_softness(p, 800.0);
        assert!(p >= progress && r >= radius);
        assert!((0.0..=r).contains(&soft));
        (progress, radius) = (p, r);
    }
    assert_eq!((progress, radius), (1.0, 800.0));
    assert!(e.loading_reveal_progress(1400.0) < 1.0);
    assert_eq!(e.loading_reveal_progress(f64::NAN), 0.0);
    assert_eq!(e.loading_reveal_progress(-5.0), 0.0);
    assert_eq!(e.loading_reveal_softness(1.0, 800.0), 0.0);
    // The published edges agree with the per-point front.
    let (r, soft) = (e.loading_reveal_radius(0.6, 800.0), e.loading_reveal_softness(0.6, 800.0));
    assert_eq!(e.loading_reveal_front(r + 0.5, 800.0, 0.6, 0.5), 0.0);
    assert!(e.loading_reveal_front(r - 0.5, 800.0, 0.6, 0.5) > 0.0);
    assert!(e.loading_reveal_front(r - soft + 0.5, 800.0, 0.6, 0.5) < 1.0);
    assert_eq!(e.loading_reveal_front(r - soft - 0.5, 800.0, 0.6, 0.5), 1.0);

    for reach in [f32::NAN, f32::INFINITY, -1.0, 0.0] {
        assert_eq!(e.loading_reveal_radius(0.5, reach), 0.0);
        assert_eq!(e.loading_reveal_softness(0.5, reach), 0.0);
        assert_eq!(e.loading_reveal_front(1.0, reach, 0.5, 0.5), 0.0);
    }

    assert!((e.loading_ink_step(20.0) - 0.003).abs() < 1e-7);
    assert_eq!(e.loading_ink_step(5000.0), e.loading_ink_step(80.0));
    assert_eq!(e.loading_ink_step(f64::NAN), 0.0);
    assert!((e.loading_ghost_time(2000.0) - 0.7).abs() < 1e-6);

    e.loading_set_reduced_motion(true);
    e.loading_reset();
    assert_eq!(e.loading_reveal_progress(0.0), 1.0);
    assert_eq!(e.loading_ink_step(20.0), 0.0);
    assert_eq!(e.loading_ghost_time(2000.0), 0.0);
}

#[test]
fn thresholds_are_repeatable_and_spread_out() {
    let mut e = DocumentEngine::new();
    let mut other = DocumentEngine::new();
    for seed in [0, 1, 77, u32::MAX] {
        let mut buckets = [0; 8];
        let mut same = 0;
        for i in 0..8000 {
            let value = e.loading_reveal_threshold(seed, i);
            assert_eq!(value, other.loading_reveal_threshold(seed, i));
            assert!((0.0..1.0).contains(&value));
            buckets[(value * 8.0) as usize] += 1;
            same += u32::from(value == e.loading_reveal_threshold(seed ^ 5, i));
        }
        assert!(buckets.iter().all(|&n| (850..1150).contains(&n)), "{buckets:?}");
        assert!(same < 5);
    }
}

#[test]
fn ink_is_whole_at_rest_and_gone_when_burnt_through() {
    let mut e = DocumentEngine::new();
    for i in 0..=20 {
        let stain = i as f32 / 20.0;
        assert_eq!(e.loading_reveal_retained(0.0, stain), 1.0);
        assert_eq!(e.loading_reveal_retained(1.0, stain), 0.0);
        for distance in [-5.0, 0.0, 0.5, 2.0, 5.0] {
            let mut last = 1.0;
            for f in 0..=100 {
                let ink = e.loading_ink_coverage(distance, f as f32 / 100.0, stain);
                assert!((0.0..=last).contains(&ink));
                last = ink;
            }
            assert_eq!(last, 0.0);
        }
    }
    let mut last = 1.0;
    for i in -10..=50 {
        let ink = e.loading_ink_coverage(i as f32 / 10.0, 0.0, 0.5);
        assert!(ink <= last);
        last = ink;
    }
    assert_eq!(e.loading_ink_coverage(-1.0, 0.0, 0.5), 1.0);
    assert!(e.loading_ink_coverage(1.0, 0.0, 0.5) > 0.0);
    // Wet ink draws back while the line still stands.
    assert_eq!(e.loading_ink_coverage(1.0, 0.58, 1.0), 0.0);
    assert!(e.loading_ink_coverage(0.0, 0.58, 1.0) > 0.9);
    for bad in [f32::NAN, f32::INFINITY] {
        assert_eq!(e.loading_ink_coverage(bad, 0.0, 0.5), 0.0);
    }
    // Even the farthest, latest stain is clear at the end of the sweep.
    assert_eq!(e.loading_reveal_front(1e9, 800.0, 1.0, 1.0), 1.0);
    // An unknown distance reveals nothing.
    assert_eq!(e.loading_reveal_front(f32::NAN, 800.0, 1.0, 0.5), 0.0);
}

#[test]
fn sigils_stay_in_their_block_and_repeat() {
    let mut e = DocumentEngine::new();
    let mut drawn = 0;
    for index in 0..48 {
        for step in 0..200 {
            let clock = f64::from(step) * 0.05;
            let (x, y) = (e.loading_sigil_x(9, index, clock), e.loading_sigil_y(9, index, clock));
            let size = e.loading_sigil_size(9, index, clock);
            assert!(x * x + y * y <= 0.441 * 0.441);
            assert!(size == 0.0 || (1.0..=21.0).contains(&size));
            drawn += u32::from(size > 0.0);
        }
        assert_eq!(e.loading_sigil_x(9, index, f64::NAN), e.loading_sigil_x(9, index, 0.0));
    }
    assert!(drawn > 48 * 180);
    assert_ne!(e.loading_sigil_x(9, 0, 0.0), e.loading_sigil_x(10, 0, 0.0));
}

#[test]
fn distances_relax_to_the_nearest_ink() {
    let mut e = DocumentEngine::new();
    assert_eq!(e.loading_distance_relax(0.0, 0.0, 0.0), 0.0);
    assert_eq!(e.loading_distance_relax(64.0, 2.0, 5.0), 3.0);
    assert_eq!(e.loading_distance_relax(64.0, 9.0, 1.0), 1.0 + core::f32::consts::SQRT_2);
    assert_eq!(e.loading_distance_relax(64.0, 64.0, 64.0), 64.0);
    assert_eq!(e.loading_distance_relax(f32::NAN, -1.0, f32::INFINITY), 64.0);
}

#[test]
fn thinning_matches_the_neighbor_rules() {
    let mut e = DocumentEngine::new();
    for bits in 0..256_u32 {
        let n: Vec<u32> = (0..8).map(|i| bits >> i & 1).collect();
        let edges = (0..8).filter(|&i| n[i] == 0 && n[(i + 1) % 8] == 1).count();
        let count: u32 = n.iter().sum();
        let shape = (2..=6).contains(&count) && edges == 1;
        let (north, east, south, west) = (n[0], n[2], n[4], n[6]);
        let first = north * east * south == 0 && east * south * west == 0;
        let second = north * east * west == 0 && north * south * west == 0;
        assert_eq!(e.loading_contour_removable(bits, 0), shape && first, "{bits:08b}");
        assert_eq!(e.loading_contour_removable(bits, 1), shape && second, "{bits:08b}");
    }
    assert!(!e.loading_contour_removable(0x106, 0));
    assert!(!e.loading_contour_removable(0x06, 2));
}
