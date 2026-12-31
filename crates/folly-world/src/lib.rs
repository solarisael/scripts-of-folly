#![cfg(any(test, target_arch = "wasm32"))]
#![cfg_attr(target_arch = "wasm32", no_std)]

extern crate alloc;

// Every WASM export uses raw integer/float FFI types (u32 for booleans, never Rust `bool` in
// `extern "C"`) so arbitrary JS i32 inputs can never trigger FFI UB.
macro_rules! world_api {
    ($(fn $name:ident(&mut $this:ident $(, $arg:ident: $ty:ty)* $(,)?) -> $out:ty $body:block)*) => {
        impl crate::WorldEngine {
            $(pub(crate) fn $name(&mut $this, $($arg: $ty),*) -> $out $body)*
        }

        #[cfg(target_arch = "wasm32")]
        mod exports {
            $(
                #[unsafe(no_mangle)]
                pub extern "C" fn $name($($arg: $ty),*) -> $out {
                    crate::invoke(|engine| engine.$name($($arg),*))
                }
            )*
        }
    };
}

mod acoustics;
mod effects;
mod lod;
mod math;

pub use lod::{
    WORLD_LOD_ACTIVE, WORLD_LOD_ADJACENT, WORLD_LOD_CULLED, WORLD_LOD_LANDMARK,
    WORLD_PRESSURE_CRITICAL, WORLD_PRESSURE_MODERATE, WORLD_PRESSURE_NONE,
    WORLD_TRAVEL_BOUNDED, WORLD_TRAVEL_BURN, WORLD_TRAVEL_FLIGHT, WORLD_TRAVEL_PORTAL,
};

pub struct WorldEngine {
    lod: lod::State,
    effects: effects::State,
    acoustics: acoustics::State,
}

impl WorldEngine {
    #[inline(never)]
    pub fn new() -> Self {
        Self {
            lod: lod::State::new(),
            effects: effects::State::new(),
            acoustics: acoustics::State::new(),
        }
    }
}

world_api! {
    fn world_register_region(
        &mut self, id: u32, x: f32, y: f32, z: f32, radius: f32,
        lod0: f32, lod1: f32, lod2: f32, priority: u32,
    ) -> u32 {
        u32::from(self.lod.register_region(id, [x, y, z], radius, lod0, lod1, lod2, priority))
    }

    fn world_remove_region(&mut self, id: u32) -> u32 {
        self.acoustics.remove_region(id);
        u32::from(self.lod.remove_region(id))
    }

    fn world_set_active_region(&mut self, id: u32) -> u32 {
        u32::from(self.lod.set_active_region(id))
    }

    fn world_set_camera(
        &mut self, px: f32, py: f32, pz: f32, tx: f32, ty: f32, tz: f32,
        fov_rad: f32, aspect: f32, near: f32, far: f32,
    ) -> u32 {
        u32::from(self.lod.set_camera([px, py, pz], [tx, ty, tz], fov_rad, aspect, near, far))
    }

    fn world_set_optics(&mut self, focus_dist: f32, aperture: f32) -> u32 {
        u32::from(self.lod.set_optics(focus_dist, aperture))
    }

    fn world_fly_to(
        &mut self, px: f32, py: f32, pz: f32, tx: f32, ty: f32, tz: f32,
        duration_ms: f64, travel_kind: u32, now_ms: f64, reduced_motion: u32,
    ) -> u32 {
        u32::from(self.lod.fly_to([px, py, pz], [tx, ty, tz], duration_ms, travel_kind, now_ms, reduced_motion != 0))
    }

    fn world_set_pressure(&mut self, level: u32) -> () {
        self.lod.set_pressure(level);
    }

    fn world_tick(&mut self, now_ms: f64, reduced_motion: u32) -> u32 {
        self.lod.tick(now_ms, reduced_motion != 0)
    }

    fn world_next_transition(&mut self) -> u32 { self.lod.next_transition() }
    fn world_transition_prev(&mut self) -> u32 { self.lod.transition_prev() }
    fn world_transition_next(&mut self) -> u32 { self.lod.transition_next() }
    fn world_region_lod(&mut self, id: u32) -> u32 { self.lod.region_lod(id) }
    fn world_region_distance(&mut self, id: u32) -> f32 { self.lod.region_distance(id) }
    fn world_region_in_frustum(&mut self, id: u32) -> u32 { u32::from(self.lod.region_in_frustum(id)) }
    fn world_travel_progress(&mut self) -> f32 { self.lod.travel_progress() }
    fn world_travel_kind(&mut self) -> u32 { self.lod.travel_kind() }
    fn world_camera_ptr(&mut self) -> *const f32 { self.lod.camera_buf.as_ptr() }

    fn world_fog_reset(&mut self) -> () { self.effects.fog_reset(); }
    fn world_fog_step(&mut self, now_ms: f64, paused: u32, reduced_motion: u32) -> f32 {
        self.effects.fog_step(now_ms, paused != 0, reduced_motion != 0)
    }
    fn world_mantle_step(&mut self, now_ms: f64, intensity: f32, px: f32, py: f32, reduced_motion: u32) -> f32 {
        self.effects.mantle_step(now_ms, intensity, px, py, reduced_motion != 0)
    }
    fn world_depth_project(&mut self, depth: f32, padding: f32, inner: f32, px: f32, py: f32, reduced_motion: u32) -> () {
        self.effects.depth_project(depth, padding, inner, px, py, reduced_motion != 0);
    }
    fn world_effects_ptr(&mut self) -> *const f32 { self.effects.effects_buf.as_ptr() }

    fn world_optics_gaussian(&mut self, radius_px: f32, width: f32, height: f32, budget_level: u32) -> u32 {
        self.effects.optics_gaussian_plan(radius_px, width, height, budget_level)
    }
    fn world_optics_bokeh(&mut self, focus_dist: f32, aperture: f32, max_blur_px: f32, budget_level: u32) -> u32 {
        self.effects.optics_bokeh_plan(focus_dist, aperture, max_blur_px, budget_level)
    }
    fn world_optics_ptr(&mut self) -> *const f32 { self.effects.optics_buf.as_ptr() }

    fn world_acoustics_set_master(&mut self, gain: f32, breath_period_ms: f64) -> () {
        self.acoustics.set_master(gain, breath_period_ms);
    }
    fn world_acoustics_set_region(
        &mut self, id: u32, base_hz: f32, fifth_ratio: f32, cutoff_hz: f32, warmth: f32, gain_cap: f32,
    ) -> u32 {
        u32::from(self.acoustics.set_region(id, base_hz, fifth_ratio, cutoff_hz, warmth, gain_cap))
    }
    fn world_acoustics_mix(&mut self, now_ms: f64, reduced_motion: u32) -> u32 {
        self.acoustics.mix(&self.lod, now_ms, reduced_motion != 0)
    }
    fn world_acoustics_ids_ptr(&mut self) -> *const u32 { self.acoustics.voice_ids.as_ptr() }
    fn world_acoustics_ptr(&mut self) -> *const f32 { self.acoustics.voice_buf.as_ptr() }
}

#[cfg(target_arch = "wasm32")]
#[global_allocator]
static ALLOCATOR: dlmalloc::GlobalDlmalloc = dlmalloc::GlobalDlmalloc;

#[cfg(target_arch = "wasm32")]
static INSTANCE: spin::Mutex<Option<WorldEngine>> = spin::Mutex::new(None);

#[cfg(target_arch = "wasm32")]
fn invoke<T>(call: impl FnOnce(&mut WorldEngine) -> T) -> T {
    let mut guard = INSTANCE.try_lock().unwrap_or_else(|| core::arch::wasm32::unreachable());
    let engine = guard.get_or_insert_with(WorldEngine::new);
    call(engine)
}

#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lod_rings_frustum_hysteresis_and_pressure_invariants() {
        let mut w = WorldEngine::new();
        assert_eq!(w.world_set_camera(0.0, 0.0, 0.0, 0.0, 0.0, -10.0, 1.047, 1.77, 0.1, 2000.0), 1);
        assert_eq!(w.world_set_optics(40.0, 0.45), 1);
        assert!(!w.world_camera_ptr().is_null());
        assert_eq!(w.world_register_region(1, 0.0, 0.0, -5.0, 2.0, 15.0, 60.0, 200.0, 2), 1);
        assert_eq!(w.world_register_region(2, 0.0, 0.0, -40.0, 4.0, 15.0, 60.0, 200.0, 1), 1);
        assert_eq!(w.world_register_region(3, 0.0, 0.0, -120.0, 5.0, 15.0, 60.0, 200.0, 0), 1);
        assert_eq!(w.world_register_region(4, 0.0, 0.0, 120.0, 5.0, 15.0, 60.0, 200.0, 0), 1);
        assert_eq!(w.world_set_active_region(1), 1);

        let changed = w.world_tick(0.0, 0);
        assert_eq!(changed, 3);
        assert_eq!(w.world_region_lod(1), WORLD_LOD_ACTIVE);
        assert_eq!(w.world_region_lod(2), WORLD_LOD_ADJACENT);
        assert_eq!(w.world_region_lod(3), WORLD_LOD_LANDMARK);
        assert_eq!(w.world_region_lod(4), WORLD_LOD_CULLED);
        assert!((w.world_region_distance(2) - 36.0).abs() < 1e-3);
        assert_eq!(w.world_region_in_frustum(4), 0);

        // Stale transition queue clears on invalid tick
        assert_eq!(w.world_tick(f64::NAN, 0), 0);
        assert_eq!(w.world_next_transition(), 0);
        assert_eq!(w.world_transition_prev(), 0);
        assert_eq!(w.world_transition_next(), 0);

        w.world_set_pressure(WORLD_PRESSURE_MODERATE);
        assert_eq!(w.world_tick(16.0, 0), 1);
        assert_eq!(w.world_next_transition(), 3);
        assert_eq!(w.world_transition_prev(), WORLD_LOD_LANDMARK);
        assert_eq!(w.world_transition_next(), WORLD_LOD_CULLED);
        assert_eq!(w.world_region_lod(1), WORLD_LOD_ACTIVE);

        w.world_set_pressure(WORLD_PRESSURE_CRITICAL);
        assert_eq!(w.world_set_camera(0.0, 0.0, 500.0, 0.0, 0.0, 490.0, 1.047, 1.77, 0.1, 2000.0), 1);
        w.world_tick(32.0, 0);
        assert_eq!(w.world_region_lod(1), WORLD_LOD_ACTIVE);
        assert_eq!(w.world_remove_region(4), 1);
        assert_eq!(w.world_remove_region(4), 0);
    }

    #[test]
    fn large_coordinates_never_poison_lerp_or_pan_with_nan() {
        let mut w = WorldEngine::new();
        assert_eq!(w.world_set_camera(-3e38, 0.0, 0.0, 0.0, 0.0, -10.0, 1.0, 1.6, 0.1, 1000.0), 1);
        assert_eq!(w.world_register_region(1, 3e38, 0.0, 0.0, 1.0, 10.0, 50.0, 100.0, 1), 1);
        assert_eq!(w.world_set_active_region(1), 1);
        assert_eq!(w.world_acoustics_set_region(1, 110.0, 1.5, 600.0, 0.5, 0.8), 1);
        assert_eq!(w.world_fly_to(3e38, 0.0, 0.0, 0.0, 0.0, -10.0, 400.0, WORLD_TRAVEL_FLIGHT, 100.0, 0), 1);
        w.world_tick(100.0, 0);
        assert!(w.lod.pos[0].is_finite(), "lerp3 must not produce NaN");
        let n = w.world_acoustics_mix(100.0, 0);
        assert_eq!(n, 1);
        assert!(w.acoustics.voice_buf[2].is_finite(), "pan must be finite");
        assert!((-1.0..=1.0).contains(&w.acoustics.voice_buf[2]));
    }

    #[test]
    fn camera_flight_portal_and_reduced_motion_snap() {
        let mut w = WorldEngine::new();
        assert_eq!(w.world_set_camera(0.0, 0.0, 0.0, 0.0, 0.0, -10.0, 1.0, 1.6, 0.1, 1000.0), 1);
        assert_eq!(w.world_fly_to(0.0, 0.0, -100.0, 0.0, 0.0, -120.0, -5.0, WORLD_TRAVEL_FLIGHT, 100.0, 0), 0);
        assert_eq!(w.world_fly_to(0.0, 0.0, -100.0, 0.0, 0.0, -120.0, 400.0, WORLD_TRAVEL_FLIGHT, 100.0, 0), 1);
        assert_eq!(w.world_travel_kind(), WORLD_TRAVEL_FLIGHT);
        w.world_tick(200.0, 0);
        w.world_tick(300.0, 0);
        assert!((w.world_travel_progress() - 0.5).abs() < 1e-4);
        w.world_tick(400.0, 0);
        w.world_tick(500.0, 0);
        assert_eq!(w.world_travel_progress(), 1.0);
        assert!((w.lod.pos[2] + 100.0).abs() < 1e-4);

        // Portal snaps immediately even with non-zero duration
        assert_eq!(w.world_fly_to(25.0, 0.0, 0.0, 25.0, 0.0, -10.0, 800.0, WORLD_TRAVEL_PORTAL, 600.0, 0), 1);
        assert_eq!(w.world_travel_kind(), WORLD_TRAVEL_PORTAL);
        assert_eq!(w.world_travel_progress(), 1.0);
        assert!((w.lod.pos[0] - 25.0).abs() < 1e-4);

        // Reduced motion snaps immediately
        assert_eq!(w.world_fly_to(50.0, 0.0, 0.0, 50.0, 0.0, -10.0, 800.0, WORLD_TRAVEL_BOUNDED, 700.0, 1), 1);
        assert_eq!(w.world_travel_kind(), WORLD_TRAVEL_BOUNDED);
        assert_eq!(w.world_travel_progress(), 1.0);
        assert!((w.lod.pos[0] - 50.0).abs() < 1e-4);
    }

    #[test]
    fn fog_step_refreshes_effects_buf_even_on_invalid_clock() {
        let mut w = WorldEngine::new();
        w.world_depth_project(96.0, 48.0, 0.5, 1.0, 0.0, 0);
        w.world_fog_step(f64::NAN, 0, 0);
        assert_eq!(w.effects.effects_buf[0], 0.0);
        assert_eq!(w.effects.effects_buf[5], 0.5);

        w.world_fog_step(0.0, 0, 0);
        for i in 1..=100 {
            w.world_fog_step((i * 100) as f64, 0, 0);
        }
        let t1 = w.effects.effects_buf[0];
        assert!((t1 - 10.0).abs() < 1e-3);
        w.world_fog_reset();
        assert_eq!(w.effects.effects_buf[0], 0.0);
        w.world_fog_step(-1.0, 0, 0);
        assert_eq!(w.effects.effects_buf[0], 0.0);

        let glow = w.world_mantle_step(1_800_000_000_000.0, 1.0, 0.25, 0.75, 0);
        let glow2 = w.world_mantle_step(1_800_000_001_500.0, 1.0, 0.25, 0.75, 0);
        assert!((glow - glow2).abs() > 1e-3, "large Date.now() timestamps must still animate smoothly");
        assert!(!w.world_effects_ptr().is_null());
    }

    #[test]
    fn gaussian_and_bokeh_plans_handle_zero_and_budget() {
        let mut w = WorldEngine::new();
        let taps = w.world_optics_gaussian(28.0, 1920.0, 1080.0, 0);
        assert!(taps >= 2 && taps <= 9);
        assert!(!w.world_optics_ptr().is_null());
        let mut sum = w.effects.optics_buf[5];
        for i in 1..taps as usize {
            sum += 2.0 * w.effects.optics_buf[5 + i * 2];
        }
        assert!((sum - 1.0).abs() < 1e-4);

        let s0 = w.world_optics_bokeh(25.0, 0.45, 0.0, 0);
        assert_eq!(s0, 64);
        assert_eq!(w.effects.optics_buf[2], 0.0, "max_blur_px=0 must stay 0");
    }

    #[test]
    fn acoustics_preserves_high_u32_ids_losslessly() {
        let mut w = WorldEngine::new();
        w.world_acoustics_set_master(0.18, 6000.0);
        w.world_set_camera(0.0, 0.0, 0.0, 0.0, 0.0, -10.0, 1.0, 1.6, 0.1, 1000.0);
        let hi1 = 16_777_216_u32;
        let hi2 = 16_777_217_u32;
        w.world_register_region(hi2, 5.0, 0.0, -10.0, 1.0, 30.0, 80.0, 200.0, 1);
        w.world_register_region(hi1, 5.0, 0.0, -10.0, 1.0, 30.0, 80.0, 200.0, 1);
        w.world_acoustics_set_region(hi2, 110.0, 1.5, 640.0, 0.7, 0.8);
        w.world_acoustics_set_region(hi1, 110.0, 1.5, 640.0, 0.7, 0.8);
        w.world_tick(0.0, 0);

        let voices = w.world_acoustics_mix(1800.0, 0);
        assert_eq!(voices, 2);
        assert!(!w.world_acoustics_ids_ptr().is_null());
        assert!(!w.world_acoustics_ptr().is_null());
        assert_eq!(w.acoustics.voice_ids[0], hi1);
        assert_eq!(w.acoustics.voice_ids[1], hi2);
    }
}
