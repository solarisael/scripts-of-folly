#![cfg(any(test, target_arch = "wasm32"))]
#![cfg_attr(target_arch = "wasm32", no_std)]

extern crate alloc;

macro_rules! pretext_api {
    ($(fn $name:ident(&mut $this:ident $(, $arg:ident: $ty:ty)* $(,)?) -> $out:ty $body:block)*) => {
        impl crate::PretextEngine {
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

mod atlas;
mod layout;
mod transition;

pub use atlas::PRETEXT_ATLAS_MAX_DIM;
pub use layout::{
    PRETEXT_SHAPE_CHALICE, PRETEXT_SHAPE_DIAMOND, PRETEXT_SHAPE_HOURGLASS,
    PRETEXT_SHAPE_RECT, PRETEXT_SHAPE_VESSEL,
};

pub struct PretextEngine {
    atlas: atlas::AtlasState,
    layout: layout::LayoutState,
    transition: transition::TransitionState,
}

impl PretextEngine {
    #[inline(never)]
    pub fn new() -> Self {
        Self {
            atlas: atlas::AtlasState::new(),
            layout: layout::LayoutState::new(),
            transition: transition::TransitionState::new(),
        }
    }
}

pretext_api! {
    fn pretext_atlas_reset(&mut self, max_dim: u32) -> u32 {
        self.atlas.reset(max_dim);
        1
    }
    fn pretext_atlas_add(&mut self, width: u32, height: u32) -> u32 {
        self.atlas.add(width, height)
    }
    fn pretext_atlas_pack(&mut self) -> u32 {
        u32::from(self.atlas.pack())
    }
    fn pretext_atlas_width(&mut self) -> u32 { self.atlas.width }
    fn pretext_atlas_height(&mut self) -> u32 { self.atlas.height }
    fn pretext_atlas_count(&mut self) -> u32 { (self.atlas.rects_buf.len() / 4) as u32 }
    fn pretext_atlas_rects_ptr(&mut self) -> *const u32 { self.atlas.rects_buf.as_ptr() }
    fn pretext_atlas_uvs_ptr(&mut self) -> *const f32 { self.atlas.uvs_buf.as_ptr() }

    fn pretext_shape_width(&mut self, shape: u32, total_width: f32, line_index: u32, line_count: u32) -> f32 {
        layout::shaped_line_width(shape, total_width, line_index, line_count)
    }
    fn pretext_lines_reset(&mut self) -> u32 {
        self.layout.reset();
        1
    }
    fn pretext_lines_push(&mut self, width: f32, space_before: f32, hard_break: u32) -> u32 {
        u32::from(self.layout.push_token(width, space_before, hard_break != 0))
    }
    fn pretext_lines_solve(&mut self, shape: u32, total_width: f32) -> u32 {
        self.layout.solve(shape, total_width)
    }
    fn pretext_lines_ptr(&mut self) -> *const f32 { self.layout.lines_buf.as_ptr() }

    fn pretext_transition_reset(
        &mut self, duration_ms: f64, stagger_ms: f64, phase_out: u32,
        has_well: u32, well_x: f64, well_y: f64,
    ) -> u32 {
        self.transition.reset(duration_ms, stagger_ms, phase_out != 0, has_well != 0, well_x, well_y);
        1
    }
    fn pretext_transition_add(&mut self, cx: f64, cy: f64) -> u32 {
        self.transition.add_fragment(cx, cy)
    }
    fn pretext_transition_total_ms(&mut self) -> f64 {
        self.transition.total_ms()
    }
    fn pretext_transition_step(&mut self, elapsed_ms: f64) -> u32 {
        u32::from(self.transition.step(elapsed_ms))
    }
    fn pretext_transition_progress_ptr(&mut self) -> *const f32 {
        self.transition.progress_buf.as_ptr()
    }
}

#[cfg(target_arch = "wasm32")]
#[global_allocator]
static ALLOCATOR: dlmalloc::GlobalDlmalloc = dlmalloc::GlobalDlmalloc;

#[cfg(target_arch = "wasm32")]
static INSTANCE: spin::Mutex<Option<PretextEngine>> = spin::Mutex::new(None);

#[cfg(target_arch = "wasm32")]
fn invoke<T>(call: impl FnOnce(&mut PretextEngine) -> T) -> T {
    let mut guard = INSTANCE.try_lock().unwrap_or_else(|| core::arch::wasm32::unreachable());
    let engine = guard.get_or_insert_with(PretextEngine::new);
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
    fn skyline_atlas_packs_without_overlap_and_preserves_indices() {
        let mut p = PretextEngine::new();
        p.pretext_atlas_reset(512);
        let sizes = [(32, 48), (64, 16), (40, 40), (18, 22), (0, 0), (120, 36), (24, 60)];
        for &(w, h) in &sizes {
            assert_ne!(p.pretext_atlas_add(w, h), u32::MAX);
        }
        assert_eq!(p.pretext_atlas_pack(), 1);
        let aw = p.pretext_atlas_width();
        let ah = p.pretext_atlas_height();
        assert!(aw > 0 && aw <= 512 && ah > 0 && ah <= 512);
        assert_eq!(p.pretext_atlas_count(), sizes.len() as u32);
        assert!(!p.pretext_atlas_rects_ptr().is_null());
        assert!(!p.pretext_atlas_uvs_ptr().is_null());

        let rects: alloc::vec::Vec<(u32, u32, u32, u32)> = p
            .atlas
            .rects_buf
            .chunks_exact(4)
            .map(|c| (c[0], c[1], c[2], c[3]))
            .collect();
        for (i, &(x, y, w, h)) in rects.iter().enumerate() {
            assert_eq!((w, h), sizes[i]);
            if w > 0 && h > 0 {
                assert!(x + w <= aw && y + h <= ah);
            }
            for (j, &(ox, oy, ow, oh)) in rects.iter().enumerate() {
                if i == j || w == 0 || h == 0 || ow == 0 || oh == 0 {
                    continue;
                }
                let separated = x + w <= ox || ox + ow <= x || y + h <= oy || oy + oh <= y;
                assert!(separated, "rects {i} and {j} overlap");
            }
        }
    }

    #[test]
    fn shaped_width_and_line_solver_match_profiles() {
        let mut p = PretextEngine::new();
        assert!((p.pretext_shape_width(PRETEXT_SHAPE_DIAMOND, 100.0, 0, 5) - 38.0).abs() < 1e-4);
        assert!((p.pretext_shape_width(PRETEXT_SHAPE_DIAMOND, 100.0, 2, 5) - 100.0).abs() < 1e-4);
        assert!((p.pretext_shape_width(PRETEXT_SHAPE_HOURGLASS, 100.0, 2, 5) - 42.0).abs() < 1e-4);
        assert!((p.pretext_shape_width(PRETEXT_SHAPE_CHALICE, 100.0, 3, 5) - 34.0).abs() < 1e-4);
        assert!(p.pretext_shape_width(PRETEXT_SHAPE_VESSEL, 100.0, 2, 5) > 85.0);
        assert_eq!(p.pretext_shape_width(PRETEXT_SHAPE_RECT, f32::NAN, 0, 3), 0.0);

        p.pretext_lines_reset();
        for _ in 0..12 {
            assert_eq!(p.pretext_lines_push(24.0, 6.0, 0), 1);
        }
        let n = p.pretext_lines_solve(PRETEXT_SHAPE_DIAMOND, 120.0);
        assert!(n >= 3);
        assert!(!p.pretext_lines_ptr().is_null());
    }

    #[test]
    fn transition_well_orders_nearest_first_and_smoothsteps() {
        let mut p = PretextEngine::new();
        p.pretext_transition_reset(200.0, 50.0, 1, 1, 100.0, 100.0);
        assert_eq!(p.pretext_transition_add(300.0, 100.0), 0);
        assert_eq!(p.pretext_transition_add(105.0, 100.0), 1);
        assert_eq!(p.pretext_transition_add(150.0, 100.0), 2);
        assert!((p.pretext_transition_total_ms() - 300.0).abs() < 1e-6);

        assert_eq!(p.pretext_transition_step(100.0), 1);
        let prog = &p.transition.progress_buf;
        assert!(prog[1] > prog[2] && prog[2] >= prog[0]);
        assert!((prog[1] - 0.5).abs() < 1e-4);

        assert_eq!(p.pretext_transition_step(350.0), 0);
        assert!(p.transition.progress_buf.iter().all(|&v| (v - 1.0).abs() < 1e-6));
        assert!(!p.pretext_transition_progress_ptr().is_null());
    }
}

#[cfg(test)]
mod audit_tests {
    use super::*;

    #[test]
    fn atlas_rejects_half_zero_rects() {
        let mut p = PretextEngine::new();
        p.pretext_atlas_reset(512);
        assert_eq!(p.pretext_atlas_add(500, 0), u32::MAX);
        assert_eq!(p.pretext_atlas_add(0, 500), u32::MAX);
        assert_ne!(p.pretext_atlas_add(0, 0), u32::MAX);
        assert_ne!(p.pretext_atlas_add(16, 16), u32::MAX);
        assert_eq!(p.pretext_atlas_pack(), 1);
        assert_eq!(p.pretext_atlas_width(), 16);
        assert_eq!(p.pretext_atlas_height(), 16);
    }

    #[test]
    fn layout_handles_short_paragraphs_and_two_cycles() {
        let mut p = PretextEngine::new();
        p.pretext_lines_reset();
        p.pretext_lines_push(30.0, 0.0, 0);
        p.pretext_lines_push(30.0, 5.0, 0);
        assert_eq!(p.pretext_lines_solve(PRETEXT_SHAPE_DIAMOND, 100.0), 1);
        assert!((p.layout.lines_buf[3] - 100.0).abs() < 1e-4);

        p.pretext_lines_reset();
        for w in [35.0, 60.0, 45.0, 45.0, 30.0] {
            p.pretext_lines_push(w, 0.0, 0);
        }
        let n = p.pretext_lines_solve(PRETEXT_SHAPE_DIAMOND, 100.0);
        assert!(n >= 4 && n <= 5);
        assert_eq!(p.layout.lines_buf.len(), (n as usize) * 4);
    }

    #[test]
    fn transition_handles_negative_frame0_and_infinity() {
        let mut p = PretextEngine::new();
        p.pretext_transition_reset(0.0, 0.0, 1, 0, 0.0, 0.0);
        p.pretext_transition_add(0.0, 0.0);
        assert_eq!(p.pretext_transition_step(-4.0), 1);
        assert_eq!(p.transition.progress_buf[0], 0.0);
        assert_eq!(p.pretext_transition_step(0.0), 0);
        assert_eq!(p.transition.progress_buf[0], 1.0);

        p.pretext_transition_reset(200.0, 50.0, 0, 0, 0.0, 0.0);
        p.pretext_transition_add(0.0, 0.0);
        assert_eq!(p.pretext_transition_step(f64::INFINITY), 0);
        assert_eq!(p.transition.progress_buf[0], 0.0);

        // Diagonal (60, 60) at dist ~84.85 must fire before axis-aligned (100, 0) at dist 100
        p.pretext_transition_reset(100.0, 50.0, 1, 1, 0.0, 0.0);
        p.pretext_transition_add(100.0, 0.0);
        p.pretext_transition_add(60.0, 60.0);
        p.pretext_transition_step(50.0);
        assert!(p.transition.progress_buf[1] > p.transition.progress_buf[0]);
    }
}
