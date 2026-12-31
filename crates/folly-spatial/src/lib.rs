#![cfg(any(test, target_arch = "wasm32"))]
#![cfg_attr(target_arch = "wasm32", no_std)]

extern crate alloc;

macro_rules! spatial_api {
    ($(fn $name:ident(&mut $this:ident $(, $arg:ident: $ty:ty)* $(,)?) -> $out:ty $body:block)*) => {
        #[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
        impl crate::SpatialEngine {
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

mod about;
mod constellation;
mod lettering;
mod math;

pub use about::{SPATIAL_CRUMB_MAX, SPATIAL_CRUMB_MAX_RGBA, SPATIAL_CRUMB_SIZE};
pub use constellation::{
    SPATIAL_CONSTELLATION_MAX_LABELS, SPATIAL_CONSTELLATION_MAX_OBSTACLES,
    SPATIAL_CONSTELLATION_SLOTS,
};
pub use lettering::{
    SPATIAL_MOTH_COUNT, SPATIAL_MOTH_MOTES, SPATIAL_MOTH_NARROW, SPATIAL_MOTH_STRIDE,
};

pub struct SpatialEngine {
    constellation: constellation::ConstellationState,
    lettering: lettering::LetteringState,
    about: about::AboutState,
}

impl SpatialEngine {
    #[inline(never)]
    pub fn new() -> Self {
        Self {
            constellation: constellation::ConstellationState::new(),
            lettering: lettering::LetteringState::new(),
            about: about::AboutState::new(),
        }
    }
}

impl Default for SpatialEngine {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(target_arch = "wasm32")]
#[global_allocator]
static ALLOCATOR: dlmalloc::GlobalDlmalloc = dlmalloc::GlobalDlmalloc;

#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn panic(_info: &core::panic::PanicInfo<'_>) -> ! {
    core::arch::wasm32::unreachable()
}

#[cfg(target_arch = "wasm32")]
static ENGINE: spin::Mutex<Option<SpatialEngine>> = spin::Mutex::new(None);

#[cfg(target_arch = "wasm32")]
fn invoke<R>(f: impl FnOnce(&mut SpatialEngine) -> R) -> R {
    let mut guard = ENGINE.try_lock().unwrap_or_else(|| core::arch::wasm32::unreachable());
    let engine = guard.get_or_insert_with(SpatialEngine::new);
    f(engine)
}

spatial_api! {
    // --- Constellation & Rubedo Map ---
    fn spatial_zoom_plan(
        &mut self,
        x0: f64, y0: f64, z0: f64,
        x1: f64, y1: f64, z1: f64,
        span: f64, depth: f64,
    ) -> f64 {
        self.constellation.plan_zoom(x0, y0, z0, x1, y1, z1, span, depth)
    }

    fn spatial_zoom_eval(&mut self, t: f64) -> u32 {
        self.constellation.eval_zoom(t)
    }

    fn spatial_zoom_ptr(&mut self) -> u32 {
        self.constellation.zoom_out.as_ptr() as usize as u32
    }

    fn spatial_clamp_camera(
        &mut self,
        x: f64, y: f64, z: f64,
        min_x: f64, max_x: f64,
        min_y: f64, max_y: f64,
        min_z: f64, max_z: f64,
    ) -> u32 {
        self.constellation.clamp_camera(x, y, z, min_x, max_x, min_y, max_y, min_z, max_z)
    }

    fn spatial_depth_share(
        &mut self,
        cam_z: f64, home_z: f64, entry_z: f64, near_mult: f64, far_mult: f64,
    ) -> f64 {
        constellation::ConstellationState::depth_share(cam_z, home_z, entry_z, near_mult, far_mult)
    }

    fn spatial_label_share(&mut self, fade: f64) -> f64 {
        constellation::ConstellationState::label_share(fade)
    }

    fn spatial_labels_reset(&mut self, stage_w: f32, stage_h: f32, gap: f32, pad: f32) -> u32 {
        self.constellation.labels_reset(stage_w, stage_h, gap, pad);
        1
    }

    fn spatial_labels_add_obstacle(&mut self, x0: f32, y0: f32, x1: f32, y1: f32) -> u32 {
        self.constellation.labels_add_obstacle(x0, y0, x1, y1)
    }

    fn spatial_labels_add_candidate(
        &mut self,
        id: u32,
        anchor_x: f32,
        anchor_y: f32,
        width: f32,
        height: f32,
        priority: f32,
        prev_slot: i32,
        group_id: i32,
    ) -> u32 {
        self.constellation.labels_add_candidate(
            id, anchor_x, anchor_y, width, height, priority, prev_slot, group_id,
        )
    }

    fn spatial_labels_solve(&mut self) -> u32 {
        self.constellation.labels_solve()
    }

    fn spatial_labels_out_ptr(&mut self) -> u32 {
        self.constellation.labels_out.as_ptr() as usize as u32
    }

    // --- Side-Menu Lettering & Moths ---
    fn spatial_moths_seed(
        &mut self,
        seed: u32,
        near_water: f32,
        far_water: f32,
        near_idx: u32,
        near_cnt: u32,
        far_idx: u32,
        far_cnt: u32,
        mote_idx: u32,
        mote_cnt: u32,
    ) -> u32 {
        self.lettering.seed_moths(
            seed, near_water, far_water, near_idx, near_cnt, far_idx, far_cnt, mote_idx, mote_cnt,
        )
    }

    fn spatial_moths_rebind(
        &mut self,
        near_idx: u32,
        near_cnt: u32,
        far_idx: u32,
        far_cnt: u32,
        mote_idx: u32,
        mote_cnt: u32,
    ) -> u32 {
        self.lettering.rebind_moths(near_idx, near_cnt, far_idx, far_cnt, mote_idx, mote_cnt)
    }

    fn spatial_moths_visible(&mut self, viewport_w: f64) -> u32 {
        lettering::LetteringState::visible_moths(viewport_w)
    }

    fn spatial_moths_ptr(&mut self) -> u32 {
        self.lettering.moth_data.as_ptr() as usize as u32
    }

    fn spatial_lettering_assembly_duration(&mut self, group_index: u32, segment_count: u32) -> f64 {
        lettering::LetteringState::assembly_duration(group_index, segment_count)
    }

    fn spatial_lettering_canvas_span(
        &mut self,
        first_top: f64,
        last_bottom: f64,
        reach: f64,
        content_end: f64,
    ) -> u32 {
        self.lettering.canvas_span(first_top, last_bottom, reach, content_end)
    }

    fn spatial_u32_out_ptr(&mut self) -> u32 {
        self.lettering.u32_out.as_ptr() as usize as u32
    }

    // --- About Portrait Hull, Engraving Breath & Rift Crumbs ---
    fn spatial_rgba_alloc(&mut self, byte_len: u32) -> u32 {
        self.about.alloc_rgba(byte_len)
    }

    fn spatial_hull_build(&mut self, width: u32, height: u32, alpha_threshold: u32) -> u32 {
        self.about.hull_build(width, height, alpha_threshold)
    }

    fn spatial_hull_slot(
        &mut self,
        side: u32,
        root_w: f64,
        img_left: f64,
        img_top: f64,
        img_w: f64,
        img_h: f64,
        y: f64,
        line_h: f64,
        pad_px: f64,
        center_gap: f64,
    ) -> u32 {
        self.about.hull_slot(
            side, root_w, img_left, img_top, img_w, img_h, y, line_h, pad_px, center_gap,
        )
    }

    fn spatial_f64_out_ptr(&mut self) -> u32 {
        self.about.f64_out.as_ptr() as usize as u32
    }

    fn spatial_breath_at(&mut self, now_ms: f64, poke_offset_sec: f64) -> f64 {
        about::AboutState::breath_at(now_ms, poke_offset_sec)
    }

    fn spatial_gather_at(
        &mut self,
        from: f64,
        to: f64,
        start_ms: f64,
        duration_ms: f64,
        now_ms: f64,
    ) -> f64 {
        about::AboutState::gather_at(from, to, start_ms, duration_ms, now_ms)
    }

    fn spatial_crumbs_cut(
        &mut self,
        width: u32,
        height: u32,
        ink_detail: u32,
        seam_x: f32,
        seam_half: f32,
        sheet_h: f32,
        speed: f32,
        seed: u32,
    ) -> u32 {
        self.about.crumbs_cut(width, height, ink_detail, seam_x, seam_half, sheet_h, speed, seed)
    }

    fn spatial_crumbs_step(&mut self, elapsed_ms: f32) -> u32 {
        self.about.crumbs_step(elapsed_ms)
    }

    fn spatial_crumbs_pos_ptr(&mut self) -> u32 {
        self.about.crumbs_pos.as_ptr() as usize as u32
    }

    fn spatial_crumbs_col_ptr(&mut self) -> u32 {
        self.about.crumbs_col.as_ptr() as usize as u32
    }

    fn spatial_crumbs_total(&mut self) -> u32 {
        self.about.crumbs_total()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zoom_flight_matches_endpoints_and_pure_zoom() {
        let mut e = SpatialEngine::new();
        let dur = e.spatial_zoom_plan(0.0, 0.0, -50.0, 120.0, -40.0, -10.0, 1.2, 0.0);
        assert!(dur > 500.0 && dur.is_finite());
        assert_eq!(e.spatial_zoom_eval(0.0), 1);
        assert!((e.constellation.zoom_out[0] - 0.0).abs() < 1e-6);
        assert!((e.constellation.zoom_out[1] - 0.0).abs() < 1e-6);
        assert!((e.constellation.zoom_out[2] - (-50.0)).abs() < 1e-6);
        assert_eq!(e.spatial_zoom_eval(1.0), 1);
        assert!((e.constellation.zoom_out[0] - 120.0).abs() < 1e-5);
        assert!((e.constellation.zoom_out[1] - (-40.0)).abs() < 1e-5);
        assert!((e.constellation.zoom_out[2] - (-10.0)).abs() < 1e-5);
        // Midpoint arcs out (z < min(z0, z1)) for distant pan
        assert_eq!(e.spatial_zoom_eval(0.5), 1);
        assert!(e.constellation.zoom_out[2] < -50.0);

        // Pure zoom (zero lateral motion)
        let d_pure = e.spatial_zoom_plan(5.0, 5.0, -40.0, 5.0, 5.0, -10.0, 1.0, 0.0);
        assert!(d_pure > 100.0);
        assert_eq!(e.spatial_zoom_eval(1.0), 1);
        assert!((e.constellation.zoom_out[2] - (-10.0)).abs() < 1e-6);
    }

    #[test]
    fn label_solver_avoids_obstacles_and_preserves_hysteresis() {
        let mut e = SpatialEngine::new();
        e.spatial_labels_reset(800.0, 600.0, 6.0, 8.0);
        // Block slot 0 (+23, -11) around (400, 300)
        e.spatial_labels_add_obstacle(410.0, 270.0, 520.0, 310.0);
        e.spatial_labels_add_candidate(10, 400.0, 300.0, 80.0, 20.0, 10.0, -1, 1);
        // Duplicate group_id should be skipped
        e.spatial_labels_add_candidate(11, 400.0, 300.0, 80.0, 20.0, 5.0, -1, 1);
        // Second distinct label near same point must not overlap first
        e.spatial_labels_add_candidate(12, 400.0, 300.0, 80.0, 20.0, 8.0, -1, 2);
        let placed = e.spatial_labels_solve();
        assert_eq!(placed, 2);
        assert_eq!(e.constellation.labels_out[0].to_bits(), 10);
        assert_ne!(e.constellation.labels_out[5] as u32, 0);
        let s1 = e.constellation.labels_out[5] as i32;
        let b1 = (
            e.constellation.labels_out[1],
            e.constellation.labels_out[2],
            e.constellation.labels_out[3],
            e.constellation.labels_out[4],
        );
        let b2 = (
            e.constellation.labels_out[7],
            e.constellation.labels_out[8],
            e.constellation.labels_out[9],
            e.constellation.labels_out[10],
        );
        let overlap = b1.0 < b2.2 + 6.0 && b1.2 + 6.0 > b2.0 && b1.1 < b2.3 + 6.0 && b1.3 + 6.0 > b2.1;
        assert!(!overlap, "placed labels overlapped: {b1:?} vs {b2:?}");

        // Hysteresis keeps previous slot when unobstructed
        e.spatial_labels_reset(800.0, 600.0, 6.0, 8.0);
        e.spatial_labels_add_candidate(10, 400.0, 300.0, 80.0, 20.0, 10.0, s1, -1);
        assert_eq!(e.spatial_labels_solve(), 1);
        assert_eq!(e.constellation.labels_out[5] as i32, s1);
    }

    #[test]
    fn moths_seed_order_and_rebind_preserve_flock() {
        let mut e = SpatialEngine::new();
        let total = e.spatial_moths_seed(42, 0.25, 0.75, 10, 4, 20, 4, 30, 2);
        assert_eq!(total, 42);
        assert_eq!(e.spatial_moths_visible(700.0), 24);
        assert_eq!(e.spatial_moths_visible(701.0), 36);
        // First 24 moths are far (rank % 3 != 0), next 12 are near (rank % 3 == 0), last 6 are motes
        for i in 0..24 {
            let off = i * 16;
            assert_ne!((e.lettering.moth_data[off + 2] as u32) % 3, 0);
            assert_eq!(e.lettering.moth_data[off + 4] as u32, 20);
        }
        for i in 24..36 {
            let off = i * 16;
            assert_eq!((e.lettering.moth_data[off + 2] as u32) % 3, 0);
            assert_eq!(e.lettering.moth_data[off + 4] as u32, 10);
        }
        for i in 36..42 {
            let off = i * 16;
            assert_eq!(e.lettering.moth_data[off + 14], 1.0);
            assert_eq!(e.lettering.moth_data[off + 4] as u32, 30);
        }
        let saved_x = e.lettering.moth_data[0];
        assert_eq!(e.spatial_moths_rebind(100, 6, 200, 6, 300, 3), 42);
        assert_eq!(e.lettering.moth_data[0], saved_x);
        assert_eq!(e.lettering.moth_data[4] as u32, 200);
        assert_eq!(e.lettering.moth_data[24 * 16 + 4] as u32, 100);
        assert_eq!(e.lettering.moth_data[36 * 16 + 4] as u32, 300);
    }

    #[test]
    fn hull_breath_and_crumbs_simulation() {
        let mut e = SpatialEngine::new();
        // 16x16 image with opaque central 4x8 pillar at x in [6..10), y in [4..12)
        let ptr = e.spatial_rgba_alloc(16 * 16 * 4);
        assert!(ptr > 0);
        for y in 4..12 {
            for x in 6..10 {
                let at = (y * 16 + x) * 4;
                e.about.rgba_buf[at] = 200;
                e.about.rgba_buf[at + 1] = 160;
                e.about.rgba_buf[at + 2] = 90;
                e.about.rgba_buf[at + 3] = 255;
            }
        }
        assert_eq!(e.spatial_hull_build(16, 16, 20), 8);
        // Line intersecting center rows gets blocked
        assert_eq!(e.spatial_hull_slot(0, 1000.0, 400.0, 100.0, 200.0, 200.0, 160.0, 20.0, 50.0, 24.0), 1);
        assert!(e.about.f64_out[1] < 450.0);
        // Line above image gets center-gap split
        assert_eq!(e.spatial_hull_slot(1, 1000.0, 400.0, 100.0, 200.0, 200.0, 10.0, 20.0, 50.0, 24.0), 0);
        assert!((e.about.f64_out[0] - 512.0).abs() < 1e-6);

        // Breath is always in [0, 1] and quantized to thirds
        for ms in [0.0, 1234.0, 8000.0, 19_999.0, 50_000.0] {
            let b = e.spatial_breath_at(ms, 0.0);
            assert!((0.0..=1.0).contains(&b));
            assert!(((b * 3.0) - math::round_f64(b * 3.0)).abs() < 1e-9);
        }

        // Cut crumbs from the same 16x16 image (ink_detail=1 -> 8x8 grid, 2x4 = 8 ink crumbs)
        let cut = e.spatial_crumbs_cut(16, 16, 1, 8.0, 4.0, 16.0, 0.2, 77);
        assert_eq!(cut, 8);
        assert_eq!(e.spatial_crumbs_total(), 8);
        let mid = e.spatial_crumbs_step(200.0);
        assert!(mid > 0);
        assert_eq!(e.about.crumbs_col[0], (200 << 16) | (160 << 8) | 90);
        // Eventually all crumbs finish flight and disappear
        assert_eq!(e.spatial_crumbs_step(10_000.0), 0);
    }

    #[test]
    fn helpers_edge_cases_and_bounds() {
        let mut e = SpatialEngine::new();
        assert_eq!(e.spatial_clamp_camera(500.0, -500.0, 5.0, -10.0, 10.0, -20.0, 20.0, -30.0, -1.0), 1);
        assert_eq!(e.constellation.zoom_out, [10.0, -20.0, -1.0]);
        assert_eq!(e.spatial_clamp_camera(f64::NAN, 0.0, 0.0, -1.0, 1.0, -1.0, 1.0, -1.0, 1.0), 0);
        assert!((e.spatial_depth_share(-30.0, 0.0, -20.0, 1.5, 3.0) - 1.0).abs() < 1e-6);
        assert!(e.spatial_depth_share(-60.0, 0.0, -20.0, 1.5, 3.0).abs() < 1e-6);
        assert!((e.spatial_label_share(0.75) - 0.5).abs() < 1e-6);
        assert!((e.spatial_lettering_assembly_duration(2, 10) - 0.92).abs() < 1e-6);
        assert_eq!(e.spatial_lettering_canvas_span(100.4, 250.2, 10.0, 300.0), 1);
        assert_eq!(e.lettering.u32_out[0], 90);
        assert_eq!(e.lettering.u32_out[1], 171);
        assert_eq!(e.spatial_gather_at(0.0, 1.0, 100.0, 200.0, 300.0), -1.0);
        assert!((e.spatial_gather_at(0.0, 1.0, 100.0, 200.0, 200.0) - 0.5).abs() < 1e-6);
    }

    #[test]
    fn audit_zoom_cancellation_labels_idempotence_and_hull_boundaries() {
        let mut e = SpatialEngine::new();
        // Near-degenerate lateral pan (catastrophic cancellation stress)
        let dur = e.spatial_zoom_plan(0.0, 0.0, -500.0, 2e-6, 0.0, -5.0, 1.0, 0.0);
        assert!(dur > 0.0 && dur.is_finite());
        assert_eq!(e.spatial_zoom_eval(0.0), 1);
        assert!((e.constellation.zoom_out[0] - 0.0).abs() < 1e-12);
        assert!((e.constellation.zoom_out[2] - (-500.0)).abs() < 1e-9);
        assert_eq!(e.spatial_zoom_eval(1.0), 1);
        assert!((e.constellation.zoom_out[0] - 2e-6).abs() < 1e-12);
        assert!((e.constellation.zoom_out[2] - (-5.0)).abs() < 1e-9);

        // Partial +/-inf camera clamp
        assert_eq!(e.spatial_clamp_camera(50.0, 10.0, -100.0, f64::NEG_INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::INFINITY, -80.0, -5.0), 1);
        assert_eq!(e.constellation.zoom_out, [50.0, 10.0, -80.0]);
        assert_eq!(e.spatial_clamp_camera(50.0, 10.0, -100.0, f64::INFINITY, f64::INFINITY, -1.0, 1.0, -1.0, 1.0), 0);

        // Repeated labels_solve is idempotent + lossless u32::MAX ID
        e.spatial_labels_reset(800.0, 600.0, 6.0, 8.0);
        e.spatial_labels_add_candidate(u32::MAX, 400.0, 300.0, 60.0, 20.0, 10.0, -1, -1);
        assert_eq!(e.spatial_labels_solve(), 1);
        assert_eq!(e.constellation.labels_out[0].to_bits(), u32::MAX);
        assert_eq!(e.spatial_labels_solve(), 1);
        assert_eq!(e.constellation.labels_out[0].to_bits(), u32::MAX);

        // Exact hull boundary [130, 150) strictly above opaque rows 4..12 ([150, 250)) must NOT block
        let ptr = e.spatial_rgba_alloc(16 * 16 * 4);
        assert!(ptr > 0);
        for y in 4..12 {
            for x in 6..10 {
                e.about.rgba_buf[(y * 16 + x) * 4 + 3] = 255;
            }
        }
        assert_eq!(e.spatial_hull_build(16, 16, 20), 8);
        assert_eq!(e.spatial_hull_slot(0, 1000.0, 400.0, 100.0, 200.0, 200.0, 130.0, 20.0, 50.0, 24.0), 0);

        // Breath & sin large-value safety
        assert!(e.spatial_breath_at(1e308, 1.797e308).is_finite());
        assert!(math::sin_f64(1e30).abs() <= 1.0);
        assert_eq!(math::round_f64(f64::from_bits(0x3fdf_ffff_ffff_ffff)), 0.0);

        // canvas_span exact integer coverage & overflow rejection
        assert_eq!(e.spatial_lettering_canvas_span(5e9, 5e9 + 100.0, 0.0, 6e9), 0);
        assert_eq!(e.spatial_lettering_canvas_span(100.4, 300.6, 0.0, 300.7), 1);
        assert_eq!(e.lettering.u32_out[0], 100);
        assert_eq!(e.lettering.u32_out[1], 201);
    }
}
