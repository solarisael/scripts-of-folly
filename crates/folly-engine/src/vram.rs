use crate::Event;
use crate::MAX_CLOCK_MS;
use core::cmp::Ordering;
use alloc::vec::Vec;

pub const VRAM_TIER_CONSTRAINED: u32 = 1;
pub const VRAM_TIER_DESKTOP: u32 = 2;
pub const VRAM_TIER_DISCRETE: u32 = 3;

pub const VRAM_PRESSURE_NONE: u32 = 0;
pub const VRAM_PRESSURE_MODERATE: u32 = 1;
pub const VRAM_PRESSURE_CRITICAL: u32 = 2;

const MIB: u64 = 1 << 20;
const MAX_LEASES: usize = 4096;
const COOLDOWN_MS: f64 = 2500.0;

#[derive(Clone, Copy)]
struct Lease {
    id: u32,
    zone: u32,
    priority: u32,
    // In the active frustum. An occluded lease is never visible.
    visible: bool,
    bytes: u64,
    touched: f64,
}

pub(crate) struct State {
    tier: u32,
    pressure: u32,
    // Baselines before pressure.
    floor: u64,
    ceiling: u64,
    used: u64,
    peak: u64,
    last_id: u32,
    last_pass: Option<f64>,
    // Ids only grow, so pushing keeps the table sorted by id.
    leases: Vec<Lease>,
    // Next victim last.
    queue: Vec<u32>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            tier: VRAM_TIER_DESKTOP,
            pressure: VRAM_PRESSURE_NONE,
            floor: 128 * MIB,
            ceiling: 512 * MIB,
            used: 0,
            peak: 0,
            last_id: 0,
            last_pass: None,
            leases: Vec::new(),
            queue: Vec::new(),
        }
    }
}

fn valid(value: f64) -> bool {
    (0.0..f64::INFINITY).contains(&value)
}

fn clock(now: f64) -> bool {
    (0.0..=MAX_CLOCK_MS).contains(&now)
}

// Whole bytes keep the running total exact. A fraction rounds up.
fn whole(bytes: f64) -> u64 {
    let floor = bytes as u64;
    floor.saturating_add(u64::from((floor as f64) < bytes))
}

impl State {
    pub(crate) fn transition(&mut self, event: Event) {
        if matches!(event, Event::Lost | Event::Stop | Event::Hide(false)) {
            self.leases.clear();
            self.queue.clear();
            self.used = 0;
            self.last_pass = None;
        }
    }

    // An unknown limit (zero, negative or not finite) never selects a tier.
    // With no usable limit at all, only `mobile` separates phones from desktops.
    fn configure(&mut self, buffer: f64, storage: f64, memory_gb: f64, mobile: bool) -> u32 {
        let at_most = |value: f64, limit: f64| value > 0.0 && value <= limit;
        let at_least = |value: f64, limit: f64| value.is_finite() && value >= limit;

        // A discrete GPU buffer limit (>= 1 GiB) outvotes low deviceMemory (e.g. Brave
        // randomizing navigator.deviceMemory to 4 on desktop), while mobile and small GPU
        // buffer limits stay constrained.
        self.tier = if mobile || at_most(buffer, (256 * MIB) as f64) {
            VRAM_TIER_CONSTRAINED
        } else if at_least(buffer, (1024 * MIB) as f64) {
            VRAM_TIER_DISCRETE
        } else if at_most(memory_gb, 4.0) {
            VRAM_TIER_CONSTRAINED
        } else if at_least(memory_gb, 16.0) {
            VRAM_TIER_DISCRETE
        } else {
            VRAM_TIER_DESKTOP
        };

        // 64/256, 128/512 and 256/1024 MiB.
        self.floor = (32 * MIB) << self.tier;
        self.ceiling = self.floor * 4;

        if valid(storage) && storage > 0.0 {
            self.ceiling = self.ceiling.min(whole(storage));
            // Keep a band between the watermarks under a low cap.
            self.floor = self.floor.min(self.ceiling / 2);
        }

        self.tier
    }

    // Moderate pressure keeps three quarters, critical pressure keeps half.
    fn scaled(&self, bytes: u64) -> u64 {
        let quarters = match self.pressure {
            VRAM_PRESSURE_MODERATE => 3,
            VRAM_PRESSURE_CRITICAL => 2,
            _ => 4,
        };

        bytes * quarters / 4
    }

    fn fits(&self, others: u64, bytes: u64) -> bool {
        others.saturating_add(bytes) <= self.scaled(self.ceiling)
    }

    fn set_used(&mut self, used: u64) {
        self.used = used;
        self.peak = self.peak.max(used);
    }

    fn index(&self, id: u32) -> Option<usize> {
        self.leases.binary_search_by_key(&id, |lease| lease.id).ok()
    }

    fn lease(&mut self, id: u32) -> Option<&mut Lease> {
        let index = self.index(id)?;
        self.leases.get_mut(index)
    }

    // A lease in use again must wait for a later pass, even if it hides
    // before the host drains the queue.
    fn unqueue(&mut self, id: u32) {
        self.queue.retain(|queued| *queued != id);
    }

    fn reserve(&mut self, bytes: f64, zone: u32, priority: u32, visible: bool, now: f64) -> u32 {
        if !valid(bytes) || !clock(now) || self.leases.len() >= MAX_LEASES { return 0; }

        let bytes = whole(bytes);

        if !self.fits(self.used, bytes) { return 0; }

        let Some(id) = self.last_id.checked_add(1) else { return 0 };

        self.last_id = id;
        self.leases.push(Lease { id, zone, priority, visible, bytes, touched: now });
        self.set_used(self.used + bytes);

        id
    }

    fn resize(&mut self, id: u32, bytes: f64, now: f64) -> bool {
        if !valid(bytes) || !clock(now) { return false; }

        let Some(old) = self.lease(id).map(|lease| lease.bytes) else { return false };

        let bytes = whole(bytes);
        let others = self.used - old;

        // Shrinking helps even while pressure holds the ceiling below `used`.
        if bytes > old && !self.fits(others, bytes) { return false; }

        if let Some(lease) = self.lease(id) {
            lease.bytes = bytes;
            lease.touched = now;
        }

        self.set_used(others + bytes);
        self.unqueue(id);

        true
    }

    fn release(&mut self, id: u32) -> bool {
        let Some(index) = self.index(id) else { return false };

        self.used -= self.leases.remove(index).bytes;
        true
    }

    fn set_visibility(&mut self, id: u32, visible: bool, occluded: bool, now: f64) -> bool {
        if !clock(now) { return false; }

        let Some(lease) = self.lease(id) else { return false };
        let visible = visible && !occluded;

        // Age counts from the last moment on screen. Reporting a hidden
        // lease as hidden again does not make it younger.
        if visible || lease.visible { lease.touched = now; }

        lease.visible = visible;

        if visible { self.unqueue(id); }

        true
    }

    // Occlusion takes every lease of the zone out of the frustum. A wake
    // changes nothing here: the renderer reports what it shows again.
    fn set_zone_occluded(&mut self, zone: u32, occluded: bool, now: f64) {
        if !occluded || !clock(now) { return; }

        for lease in self.leases.iter_mut().filter(|lease| lease.zone == zone && lease.visible) {
            lease.visible = false;
            lease.touched = now;
        }
    }

    // Queues the shortest run of victims that frees `need` bytes. Order:
    // lowest priority first, then least recently touched, then lowest id.
    #[inline(never)]
    fn queue_victims(&mut self, need: u64, all_or_nothing: bool) -> u32 {
        let order = |a: &Lease, b: &Lease| {
            a.priority.cmp(&b.priority)
                .then(a.touched.total_cmp(&b.touched))
                .then(a.id.cmp(&b.id))
        };

        let mut victims: Vec<u32> = Vec::new();
        let mut last: Option<Lease> = None;
        let mut freed = 0;

        // Each pass takes the first lease after the previous victim. A run
        // of victims is short, so this costs less than a sort of the table.
        while freed < need {
            let next = self.leases.iter()
                .filter(|lease| !lease.visible && lease.bytes != 0)
                .filter(|lease| last.is_none_or(|last| order(&last, lease) == Ordering::Less))
                .min_by(|a, b| order(a, b));

            let Some(&lease) = next else { break };

            freed += lease.bytes;
            victims.push(lease.id);
            last = Some(lease);
        }

        // A pass that fails leaves no victims of an earlier pass to drain.
        if all_or_nothing && freed < need {
            self.queue.clear();
            return 0;
        }

        victims.reverse();
        self.queue = victims;

        self.queue.len() as u32
    }

    fn tick(&mut self, now: f64) -> u32 {
        let floor = self.scaled(self.floor);

        if !clock(now) { return 0; }

        // At the floor nothing more must go, so an earlier queue is stale.
        if self.used <= floor {
            self.queue.clear();
            return 0;
        }

        // A clock that went back clears stale cooldown state.
        if self.last_pass.is_some_and(|last| now < last) { self.last_pass = None; }

        let cooling = self.last_pass.is_some_and(|last| now - last < COOLDOWN_MS);

        if cooling && self.pressure != VRAM_PRESSURE_CRITICAL {
            self.queue.clear();
            return 0;
        }

        let count = self.queue_victims(self.used - floor, false);

        // A pass that found only visible leases reclaimed nothing. Do not
        // make the first lease to hide wait for it.
        if count != 0 { self.last_pass = Some(now); }

        count
    }

    fn reclaim(&mut self, bytes: f64, now: f64) -> u32 {
        if !valid(bytes) || !clock(now) { return 0; }

        let bytes = whole(bytes);

        if self.fits(self.used, bytes) || !self.fits(0, bytes) {
            self.queue.clear();
            return 0;
        }

        self.queue_victims(self.used + bytes - self.scaled(self.ceiling), true)
    }

    fn next_evict(&mut self) -> u32 {
        while let Some(id) = self.queue.pop() {
            if self.lease(id).is_some_and(|lease| !lease.visible) { return id; }
        }
        0
    }
}

engine_api! {
    fn vram_configure(&mut self, max_buffer_bytes: f64, max_storage_bytes: f64, device_memory_gb: f64, is_mobile: bool) -> u32 {
        self.vram.configure(max_buffer_bytes, max_storage_bytes, device_memory_gb, is_mobile)
    }

    fn vram_set_pressure(&mut self, level: u32) -> () {
        if level <= VRAM_PRESSURE_CRITICAL { self.vram.pressure = level; }
    }

    fn vram_reserve(&mut self, bytes: f64, zone_id: u32, priority: u32, visible: bool, now_ms: f64) -> u32 {
        if self.stopped { return 0; }
        self.vram.reserve(bytes, zone_id, priority, visible, now_ms)
    }

    fn vram_resize(&mut self, id: u32, bytes: f64, now_ms: f64) -> bool { self.vram.resize(id, bytes, now_ms) }
    fn vram_release(&mut self, id: u32) -> bool { self.vram.release(id) }

    fn vram_set_visibility(&mut self, id: u32, visible: bool, occluded: bool, now_ms: f64) -> bool {
        self.vram.set_visibility(id, visible, occluded, now_ms)
    }

    fn vram_set_zone_occluded(&mut self, zone_id: u32, occluded: bool, now_ms: f64) -> () {
        self.vram.set_zone_occluded(zone_id, occluded, now_ms);
    }

    // Each pass that queues victims replaces the previous queue.
    fn vram_tick(&mut self, now_ms: f64) -> u32 { self.vram.tick(now_ms) }
    fn vram_reclaim(&mut self, bytes: f64, now_ms: f64) -> u32 { self.vram.reclaim(bytes, now_ms) }
    fn vram_next_evict(&mut self) -> u32 { self.vram.next_evict() }

    fn vram_used(&mut self) -> f64 { self.vram.used as f64 }
    fn vram_peak(&mut self) -> f64 { self.vram.peak as f64 }
    fn vram_floor(&mut self) -> f64 { self.vram.scaled(self.vram.floor) as f64 }
    fn vram_ceiling(&mut self) -> f64 { self.vram.scaled(self.vram.ceiling) as f64 }
    fn vram_tier(&mut self) -> u32 { self.vram.tier }
    fn vram_pressure(&mut self) -> u32 { self.vram.pressure }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::{
        VRAM_PRESSURE_CRITICAL as CRITICAL, VRAM_PRESSURE_MODERATE as MODERATE,
        VRAM_PRESSURE_NONE as NONE, VRAM_TIER_CONSTRAINED as CONSTRAINED,
        VRAM_TIER_DESKTOP as DESKTOP, VRAM_TIER_DISCRETE as DISCRETE,
    };
    use crate::DocumentEngine;

    const M: f64 = 1_048_576.0;

    fn marks(e: &mut DocumentEngine) -> (f64, f64) {
        (e.vram_floor() / M, e.vram_ceiling() / M)
    }

    fn drain(e: &mut DocumentEngine) -> Vec<u32> {
        core::iter::from_fn(|| Some(e.vram_next_evict()).filter(|id| *id != 0)).collect()
    }

    #[test]
    fn limits_select_the_tier_at_exact_boundaries() {
        let mut e = DocumentEngine::new();
        assert_eq!((e.vram_tier(), marks(&mut e)), (DESKTOP, (128.0, 512.0)));

        for (buffer, memory, mobile, tier) in [
            (256.0 * M, 8.0, false, CONSTRAINED),
            (256.0 * M + 1.0, 8.0, false, DESKTOP),
            (1024.0 * M - 1.0, 8.0, false, DESKTOP),
            (1024.0 * M, 8.0, false, DISCRETE),
            (512.0 * M, 4.0, false, CONSTRAINED),
            (512.0 * M, 4.1, false, DESKTOP),
            (512.0 * M, 15.9, false, DESKTOP),
            (512.0 * M, 16.0, false, DISCRETE),
            // Mobile and small GPU buffers stay constrained; a discrete GPU outvotes low deviceMemory.
            (4096.0 * M, 32.0, true, CONSTRAINED),
            (4096.0 * M, 4.0, false, DISCRETE),
            (1024.0 * M, 4.0, false, DISCRETE),
            (256.0 * M, 32.0, false, CONSTRAINED),
            // Unknown limits.
            (4096.0 * M, 0.0, false, DISCRETE),
            (4096.0 * M, f64::NAN, false, DISCRETE),
            (512.0 * M, f64::INFINITY, false, DESKTOP),
            (f64::INFINITY, -1.0, false, DESKTOP),
            (f64::NAN, 16.0, false, DISCRETE),
            (-1.0, f64::NEG_INFINITY, false, DESKTOP),
            (0.0, 0.0, false, DESKTOP),
            (0.0, 0.0, true, CONSTRAINED),
        ] {
            assert_eq!(e.vram_configure(buffer, 0.0, memory, mobile), tier, "{buffer} {memory} {mobile}");
            assert_eq!(e.vram_tier(), tier);

            let expected = match tier {
                CONSTRAINED => (64.0, 256.0),
                DESKTOP => (128.0, 512.0),
                _ => (256.0, 1024.0),
            };
            assert_eq!(marks(&mut e), expected);
        }
    }

    #[test]
    fn storage_limit_only_lowers_the_ceiling() {
        let mut e = DocumentEngine::new();

        for (storage, expected) in [
            (2048.0 * M, (128.0, 512.0)),
            (300.0 * M, (128.0, 300.0)),
            (128.0 * M, (64.0, 128.0)),
            (0.0, (128.0, 512.0)),
            (-1.0, (128.0, 512.0)),
            (f64::NAN, (128.0, 512.0)),
            (f64::INFINITY, (128.0, 512.0)),
        ] {
            e.vram_configure(512.0 * M, storage, 8.0, false);
            assert_eq!(marks(&mut e), expected, "{storage}");
        }
    }

    #[test]
    fn pressure_scales_both_watermarks_and_rejects_unknown_levels() {
        let mut e = DocumentEngine::new();

        for (level, expected) in [
            (MODERATE, (96.0, 384.0)), (CRITICAL, (64.0, 256.0)), (NONE, (128.0, 512.0)),
        ] {
            e.vram_set_pressure(level);
            e.vram_set_pressure(3);
            e.vram_set_pressure(u32::MAX);
            assert_eq!(e.vram_pressure(), level);
            assert_eq!(marks(&mut e), expected);
        }

        // Existing leases survive a lower ceiling; new ones must fit it.
        let id = e.vram_reserve(300.0 * M, 0, 0, true, 0.0);
        e.vram_set_pressure(CRITICAL);
        assert_eq!(e.vram_reserve(1.0, 0, 0, true, 0.0), 0);
        assert!(e.vram_resize(id, 290.0 * M, 0.0));
        assert!(!e.vram_resize(id, 291.0 * M, 0.0));
        assert_eq!(e.vram_used(), 290.0 * M);
    }

    #[test]
    fn reserve_stops_at_the_ceiling_and_rejects_invalid_input() {
        let mut e = DocumentEngine::new();

        for (bytes, now) in [
            (f64::NAN, 0.0), (f64::INFINITY, 0.0), (-1.0, 0.0),
            (1.0, f64::NAN), (1.0, f64::INFINITY), (1.0, -1.0), (f64::MAX, 0.0),
        ] {
            assert_eq!(e.vram_reserve(bytes, 0, 0, false, now), 0, "{bytes} {now}");
        }

        let first = e.vram_reserve(512.0 * M - 1.0, 0, 0, false, 0.0);
        let second = e.vram_reserve(0.5, 0, 0, false, 0.0);
        assert_eq!((first, second), (1, 2));
        assert_eq!(e.vram_used(), 512.0 * M);
        assert_eq!(e.vram_reserve(1.0, 0, 0, false, 0.0), 0);

        assert!(e.vram_release(first));
        assert!(!e.vram_release(first));
        assert_eq!((e.vram_used(), e.vram_peak()), (1.0, 512.0 * M));
        assert_eq!(e.vram_reserve(1.0, 0, 0, false, 0.0), 3);
    }

    #[test]
    fn ids_and_the_lease_table_are_bounded() {
        let mut e = DocumentEngine::new();
        for _ in 0..MAX_LEASES { assert_ne!(e.vram_reserve(1.0, 0, 0, false, 0.0), 0); }
        assert_eq!(e.vram_reserve(1.0, 0, 0, false, 0.0), 0);
        assert!(e.vram_release(7));
        assert_eq!(e.vram_reserve(1.0, 0, 0, false, 0.0), MAX_LEASES as u32 + 1);

        let mut e = DocumentEngine::new();
        e.vram.last_id = u32::MAX - 1;
        assert_eq!(e.vram_reserve(1.0, 0, 0, false, 0.0), u32::MAX);
        assert_eq!(e.vram_reserve(1.0, 0, 0, false, 0.0), 0);
        assert_eq!(e.vram_used(), 1.0);
    }

    #[test]
    fn refused_growth_leaves_size_and_age_unchanged() {
        let mut e = DocumentEngine::new();
        let old = e.vram_reserve(200.0 * M, 0, 0, false, 1.0);
        let new = e.vram_reserve(200.0 * M, 0, 0, false, 2.0);

        assert!(!e.vram_resize(old, 312.0 * M + 1.0, 9.0));
        assert!(!e.vram_resize(old, f64::NAN, 9.0));
        assert!(!e.vram_resize(old, 1.0, f64::NAN));
        assert!(!e.vram_resize(99, 1.0, 9.0));
        assert_eq!(e.vram_used(), 400.0 * M);
        assert_eq!(e.vram_tick(10.0), 2);
        assert_eq!(drain(&mut e), [old, new]);

        assert!(e.vram_resize(old, 312.0 * M, 9.0));
        assert_eq!((e.vram_used(), e.vram_peak()), (512.0 * M, 512.0 * M));
        assert_eq!(e.vram_tick(2510.0), 2);
        assert_eq!(drain(&mut e), [new, old]);
    }

    #[test]
    fn cooldown_separates_passes_except_under_critical_pressure() {
        let mut e = DocumentEngine::new();
        let first = e.vram_reserve(100.0 * M, 0, 0, false, 0.0);
        assert_eq!(e.vram_tick(0.0), 0);
        let edge = e.vram_reserve(28.0 * M, 0, 0, true, 0.0);
        assert_eq!(e.vram_tick(0.0), 0);

        let second = e.vram_reserve(100.0 * M, 0, 0, false, 1.0);
        assert_eq!(e.vram_tick(f64::NAN), 0);
        assert_eq!(e.vram_tick(1000.0), 1);
        assert_eq!(drain(&mut e), [first]);
        assert!(e.vram_release(first));
        assert_eq!(e.vram_used(), 128.0 * M);

        let third = e.vram_reserve(100.0 * M, 0, 0, false, 2.0);
        assert_eq!(e.vram_tick(3499.0), 0);
        assert_eq!(e.vram_next_evict(), 0);
        assert_eq!(e.vram_tick(3500.0), 1);
        assert_eq!(drain(&mut e), [second]);

        e.vram_set_pressure(MODERATE);
        assert_eq!(e.vram_tick(3501.0), 0);
        e.vram_set_pressure(CRITICAL);
        assert_eq!(e.vram_tick(3501.0), 2);
        assert_eq!(drain(&mut e), [second, third]);
        assert!(e.vram_release(edge));
    }

    #[test]
    fn a_clock_that_goes_back_does_not_hold_the_cooldown() {
        let mut e = DocumentEngine::new();
        let first = e.vram_reserve(100.0 * M, 0, 0, false, 9000.0);
        let second = e.vram_reserve(100.0 * M, 0, 0, false, 9001.0);

        assert_eq!(e.vram_tick(10_000.0), 1);
        assert_eq!(drain(&mut e), [first]);
        assert!(e.vram_release(first));

        // The clock starts again from 0. The old pass is in its future.
        let third = e.vram_reserve(100.0 * M, 0, 0, false, 1.0);
        assert_eq!(e.vram_tick(5.0), 1);
        assert_eq!(drain(&mut e), [third]);
        assert!(e.vram_release(third));

        // The cooldown counts from the new pass.
        let fourth = e.vram_reserve(100.0 * M, 0, 0, false, 6.0);
        assert_eq!(e.vram_tick(2504.0), 0);
        assert_eq!(e.vram_tick(2505.0), 1);
        assert_eq!(drain(&mut e), [fourth]);
        assert!(e.vram_release(second));
    }

    #[test]
    fn a_clock_above_its_limit_changes_nothing() {
        let mut e = DocumentEngine::new();
        let id = e.vram_reserve(200.0 * M, 3, 0, true, 0.0);

        for now in [MAX_CLOCK_MS + 2.0, 1e300, f64::MAX] {
            assert_eq!(e.vram_reserve(1.0, 0, 0, false, now), 0, "{now}");
            assert!(!e.vram_resize(id, 1.0, now));
            assert!(!e.vram_set_visibility(id, false, false, now));
            e.vram_set_zone_occluded(3, true, now);
            assert_eq!(e.vram_tick(now), 0);
            assert_eq!(e.vram_reclaim(400.0 * M, now), 0);
        }
        assert_eq!(e.vram_used(), 200.0 * M);

        // Still visible, and no pass started a cooldown.
        assert_eq!(e.vram_tick(MAX_CLOCK_MS), 0);
        assert!(e.vram_set_visibility(id, false, false, MAX_CLOCK_MS));
        assert_eq!(e.vram_tick(MAX_CLOCK_MS), 1);
        assert_eq!(drain(&mut e), [id]);
    }

    #[test]
    fn a_pass_with_nothing_to_free_drops_the_old_queue() {
        let mut e = DocumentEngine::new();
        let first = e.vram_reserve(100.0 * M, 0, 0, false, 0.0);
        let second = e.vram_reserve(100.0 * M, 0, 0, false, 1.0);
        let third = e.vram_reserve(100.0 * M, 0, 0, false, 2.0);

        // The host frees two leases itself. The second is still queued,
        // but use is below the floor.
        assert_eq!(e.vram_tick(10.0), 2);
        assert!(e.vram_release(first) && e.vram_release(third));
        assert_eq!(e.vram_tick(11.0), 0);
        assert_eq!(e.vram_next_evict(), 0);

        // A reclaim that cannot free enough also drops the queue.
        let shown = e.vram_reserve(300.0 * M, 0, 0, true, 12.0);
        assert_eq!(e.vram_tick(3000.0), 1);
        assert_eq!(e.vram_reclaim(500.0 * M, 3001.0), 0);
        assert_eq!(e.vram_next_evict(), 0);
        assert!(e.vram_release(second) && e.vram_release(shown));
    }

    #[test]
    fn a_pass_without_victims_does_not_start_the_cooldown() {
        let mut e = DocumentEngine::new();
        let id = e.vram_reserve(200.0 * M, 0, 0, true, 0.0);
        assert_eq!(e.vram_tick(100.0), 0);
        assert!(e.vram_set_visibility(id, false, false, 101.0));
        assert_eq!(e.vram_tick(102.0), 1);
        assert_eq!(drain(&mut e), [id]);
    }

    #[test]
    fn an_occluded_lease_is_never_in_the_frustum() {
        let mut e = DocumentEngine::new();
        let m = f64::from(1u32 << 20);
        let lease = e.vram_reserve(200.0 * m, 1, 0, true, 0.0);

        // Visible: no pass can take it.
        assert_eq!(e.vram_tick(1.0), 0);

        // The renderer still draws it, but its room is occluded.
        assert!(e.vram_set_visibility(lease, true, true, 2.0));
        assert_eq!(e.vram_tick(3.0), 1);
        assert_eq!(e.vram_next_evict(), lease);

        // Shown again before the host freed it.
        assert!(e.vram_set_visibility(lease, true, false, 4.0));
        assert_eq!(e.vram_reclaim(400.0 * m, 5.0), 0);
        assert_eq!(e.vram_next_evict(), 0);
    }

    #[test]
    fn an_occluded_important_lease_outlasts_an_idle_cheap_one() {
        let mut e = DocumentEngine::new();
        let important = e.vram_reserve(100.0 * M, 1, 9, true, 0.0);
        let cheap = e.vram_reserve(100.0 * M, 2, 0, false, 50.0);

        e.vram_set_zone_occluded(1, true, 1.0);
        assert!(e.vram_set_visibility(important, false, true, 2.0));

        // One victim is enough, and it is not the occluded lease.
        assert_eq!(e.vram_tick(100.0), 1);
        assert_eq!(drain(&mut e), [cheap]);

        e.vram_set_pressure(CRITICAL);
        assert_eq!(e.vram_tick(101.0), 2);
        assert_eq!(drain(&mut e), [cheap, important]);
    }

    #[test]
    fn victims_are_low_priority_then_old() {
        let mut e = DocumentEngine::new();
        let mut add = |zone, priority, visible, now| e.vram_reserve(50.0 * M, zone, priority, visible, now);
        let young = add(0, 1, false, 30.0);
        let old = add(0, 1, false, 20.0);
        let important = add(0, 9, false, 1.0);
        let cheap = add(0, 0, false, 40.0);
        let occluded = add(5, 7, true, 50.0);
        let shown = add(0, 0, true, 0.0);

        e.vram_set_zone_occluded(5, true, 60.0);
        // Repeating "hidden" must not refresh the age.
        assert!(e.vram_set_visibility(old, false, false, 70.0));

        // 300 MiB down to 128 MiB needs four of the five.
        assert_eq!(e.vram_tick(100.0), 4);
        assert_eq!(drain(&mut e), [cheap, old, young, occluded]);

        e.vram_set_pressure(CRITICAL);
        assert_eq!(e.vram_tick(101.0), 5);
        assert_eq!(drain(&mut e), [cheap, old, young, occluded, important]);
        assert!(e.vram_release(shown));
    }

    #[test]
    fn a_queued_lease_that_returns_to_use_is_not_evicted() {
        let mut e = DocumentEngine::new();
        let ids: Vec<u32> = (0..5).map(|n| e.vram_reserve(100.0 * M, 0, 0, false, n.into())).collect();

        assert_eq!(e.vram_tick(10.0), 4);
        assert!(e.vram_set_visibility(ids[0], true, false, 11.0));
        assert!(e.vram_set_visibility(ids[1], true, false, 11.0));
        assert!(e.vram_set_visibility(ids[1], false, false, 12.0));
        assert!(e.vram_release(ids[2]));
        assert_eq!(drain(&mut e), [ids[3]]);
    }

    #[test]
    fn waking_a_zone_does_not_claim_its_leases_are_visible() {
        let mut e = DocumentEngine::new();
        let parked = e.vram_reserve(100.0 * M, 1, 0, true, 0.0);
        let shown = e.vram_reserve(100.0 * M, 2, 0, true, 0.0);

        e.vram_set_zone_occluded(1, true, f64::NAN);
        assert_eq!(e.vram_tick(1.0), 0);
        e.vram_set_zone_occluded(1, true, 1.0);
        e.vram_set_zone_occluded(1, false, 2.0);

        let idle = e.vram_reserve(100.0 * M, 2, 0, false, 0.0);
        assert_eq!(e.vram_tick(3.0), 2);
        // Equal priority, so age decides.
        assert_eq!(drain(&mut e), [idle, parked]);
        assert!(e.vram_release(shown));
    }

    #[test]
    fn reclaim_is_all_or_nothing_and_ignores_the_cooldown() {
        let mut e = DocumentEngine::new();
        let shown = e.vram_reserve(200.0 * M, 0, 0, true, 0.0);
        let first = e.vram_reserve(150.0 * M, 0, 0, false, 1.0);
        let second = e.vram_reserve(150.0 * M, 0, 0, false, 2.0);

        assert_eq!(e.vram_tick(3.0), 2);
        drain(&mut e);

        assert_eq!(e.vram_reclaim(12.0 * M, 4.0), 0);
        for bytes in [312.0 * M + 1.0, 513.0 * M, f64::MAX, f64::NAN, -1.0] {
            assert_eq!(e.vram_reclaim(bytes, 4.0), 0, "{bytes}");
            assert_eq!(e.vram_next_evict(), 0);
        }

        assert_eq!(e.vram_reclaim(162.0 * M, 4.0), 1);
        assert_eq!(drain(&mut e), [first]);
        assert_eq!(e.vram_reclaim(312.0 * M, 4.0), 2);
        assert_eq!(drain(&mut e), [first, second]);

        assert!(e.vram_release(first) && e.vram_release(second));
        assert_ne!(e.vram_reserve(312.0 * M, 0, 0, true, 5.0), 0);
        assert!(e.vram_release(shown));
    }

    #[test]
    fn only_terminal_events_clear_leases() {
        type Step = fn(&mut DocumentEngine);
        let keep: [Step; 6] = [
            |e| { e.route_swap(); }, |e| { e.route_swapped(); },
            |e| e.page_hide(true), |e| e.page_show(),
            |e| e.visibility_changed(true), |e| e.visibility_changed(false),
        ];
        let clear: [Step; 3] = [
            |e| { e.on_device_lost(); }, |e| e.page_hide(false), |e| e.engine_stop(),
        ];

        for (n, step) in clear.into_iter().enumerate() {
            let mut e = DocumentEngine::new();
            e.vram_configure(2048.0 * M, 0.0, 8.0, false);
            e.vram_set_pressure(MODERATE);
            let id = e.vram_reserve(200.0 * M, 0, 0, false, 0.0);
            assert_eq!(e.vram_tick(0.0), 1);

            for step in keep { step(&mut e); }
            assert_eq!(e.vram_used(), 200.0 * M);

            step(&mut e);
            assert_eq!((e.vram_used(), e.vram_next_evict()), (0.0, 0));
            assert!(!e.vram_release(id));
            assert_eq!((e.vram_tier(), e.vram_pressure()), (DISCRETE, MODERATE));

            // The stopped engine accepts no new leases. Otherwise ids go on,
            // and the first pass of the new device does not wait.
            let next = e.vram_reserve(200.0 * M, 0, 0, false, 1.0);
            assert_eq!(next, if n == 2 { 0 } else { id + 1 });
            assert_eq!(e.vram_tick(1.0), u32::from(n != 2));
        }
    }

    #[test]
    fn random_interleaving_never_evicts_a_visible_lease() {
        struct Model { id: u32, zone: u32, bytes: f64, visible: bool }

        let mut seed = 0x9e37_79b9_u32;
        let mut random = move |limit: u32| {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed % limit
        };
        let mut e = DocumentEngine::new();
        let mut live: Vec<Model> = Vec::new();
        let mut last_id = 0;
        let mut evicted = 0;

        for step in 0..50_000 {
            let now = f64::from(step) * 40.0;
            let at = random(live.len().max(1) as u32) as usize;
            let bytes = f64::from(random(40)) * M;
            let flag = random(2) == 0;

            match random(12) {
                0..=3 => {
                    let zone = random(4);
                    let id = e.vram_reserve(bytes, zone, random(3), flag, now);
                    if id != 0 {
                        assert!(id > last_id);
                        last_id = id;
                        live.push(Model { id, zone, bytes, visible: flag });
                    }
                }
                4 if !live.is_empty() => {
                    if e.vram_resize(live[at].id, bytes, now) { live[at].bytes = bytes; }
                }
                5 if !live.is_empty() => {
                    assert!(e.vram_release(live.swap_remove(at).id));
                }
                6 if !live.is_empty() => {
                    let occluded = random(2) == 0;
                    assert!(e.vram_set_visibility(live[at].id, flag, occluded, now));
                    live[at].visible = flag && !occluded;
                }
                7 => {
                    let zone = random(4);
                    e.vram_set_zone_occluded(zone, flag, now);
                    if flag {
                        for lease in live.iter_mut().filter(|lease| lease.zone == zone) { lease.visible = false; }
                    }
                }
                8 => { e.vram_tick(now); }
                9 => { e.vram_reclaim(bytes, now); }
                10 => {
                    let id = e.vram_next_evict();
                    if id != 0 {
                        let index = live.iter().position(|lease| lease.id == id).expect("victim is live");
                        assert!(!live[index].visible, "evicted visible lease {id}");
                        evicted += 1;
                        // The host may be late: the lease stays until released.
                        if flag {
                            live.swap_remove(index);
                            assert!(e.vram_release(id));
                        }
                    }
                }
                _ => e.vram_set_pressure(random(3)),
            }

            assert_eq!(e.vram_used(), live.iter().map(|lease| lease.bytes).sum::<f64>());
        }
        assert!(evicted > 100, "{evicted}");
    }

    #[test]
    fn zero_returning_tick_and_reclaim_clear_stale_queue() {
        let mut e = DocumentEngine::new();
        e.vram_configure(512.0 * M, 0.0, 8.0, false);

        let hidden = e.vram_reserve(100.0 * M, 1, 0, false, 0.0);
        let _shown = e.vram_reserve(300.0 * M, 1, 2, true, 0.0);

        assert_eq!(e.vram_tick(3000.0), 1);
        assert_eq!(e.vram_reclaim(513.0 * M, 3001.0), 0);
        assert_eq!(e.vram_next_evict(), 0);

        assert_eq!(e.vram_tick(6000.0), 1);
        assert_eq!(e.vram_reclaim(50.0 * M, 6001.0), 0);
        assert_eq!(e.vram_next_evict(), 0);

        assert_eq!(e.vram_tick(9000.0), 1);
        assert_eq!(e.vram_tick(9001.0), 0);
        assert_eq!(e.vram_next_evict(), 0);
        assert!(e.vram_release(hidden));
    }
}
