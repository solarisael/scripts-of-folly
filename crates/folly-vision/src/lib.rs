#![cfg(any(test, target_arch = "wasm32"))]
#![cfg_attr(target_arch = "wasm32", no_std)]

pub const VISION_DEFAULT_FPS: u32 = 60;
const DEADLINE_TOLERANCE_MS: f64 = 0.25;
const BREAKOUT_EPSILON_PX: f64 = 0.5;
const MIN_VALID_FPS: f64 = 1e-3;
const MAX_SKIP_RATIO: f64 = 1e15;

macro_rules! vision_api {
    ($(fn $name:ident(&mut $this:ident $(, $arg:ident: $ty:ty)* $(,)?) -> $out:ty $body:block)*) => {
        impl crate::VisionEngine {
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

pub struct VisionEngine {
    min_frame_ms: f64,
    deadline_ms: Option<f64>,
    last_frame_ms: Option<f64>,
    elapsed_ms: f64,
    motion_reduced: bool,
    owner_visible: bool,
    doc_visible: bool,
    needs_render: bool,
    cover_buf: [f32; 4],
}

impl VisionEngine {
    #[inline(never)]
    pub fn new() -> Self {
        Self {
            min_frame_ms: 1000.0 / (VISION_DEFAULT_FPS as f64),
            deadline_ms: None,
            last_frame_ms: None,
            elapsed_ms: 0.0,
            motion_reduced: false,
            owner_visible: true,
            doc_visible: true,
            needs_render: true,
            cover_buf: [1.0, 1.0, 0.0, 0.0],
        }
    }

    fn set_rate(&mut self, max_fps: f64) {
        let next = if max_fps == 0.0 || max_fps == f64::INFINITY {
            0.0
        } else if max_fps.is_finite() && max_fps >= MIN_VALID_FPS {
            let interval = 1000.0 / max_fps;
            if interval.is_finite() && interval > 0.0 {
                interval
            } else {
                1000.0 / (VISION_DEFAULT_FPS as f64)
            }
        } else {
            1000.0 / (VISION_DEFAULT_FPS as f64)
        };
        if (next - self.min_frame_ms).abs() > 1e-9 {
            self.min_frame_ms = next;
            self.deadline_ms = None;
        }
    }

    fn set_motion_reduced(&mut self, reduced: bool) {
        self.motion_reduced = reduced;
        if reduced {
            self.elapsed_ms = 0.0;
        }
        self.last_frame_ms = None;
        self.deadline_ms = None;
        self.needs_render = true;
    }

    fn pause(&mut self) {
        self.last_frame_ms = None;
        self.deadline_ms = None;
    }

    fn set_visibility(&mut self, owner_visible: bool, doc_visible: bool) {
        self.owner_visible = owner_visible;
        self.doc_visible = doc_visible;
        if !owner_visible || !doc_visible {
            self.pause();
        }
    }

    fn step_frame(&mut self, frame_time_ms: f64) -> bool {
        if !self.owner_visible || !self.doc_visible || !frame_time_ms.is_finite() || frame_time_ms < 0.0 {
            return false;
        }
        if self.motion_reduced {
            if !self.needs_render {
                return false;
            }
            self.elapsed_ms = 0.0;
            self.last_frame_ms = None;
            self.needs_render = false;
            return true;
        }
        // Re-anchor cleanly on backward clock jump instead of stalling until old deadline
        if let Some(prev) = self.last_frame_ms {
            if frame_time_ms < prev {
                self.deadline_ms = None;
                self.last_frame_ms = Some(frame_time_ms);
            }
        }
        if self.min_frame_ms > 0.0 {
            let deadline = match self.deadline_ms {
                Some(d) if d.is_finite() => d,
                _ => {
                    self.deadline_ms = Some(frame_time_ms);
                    frame_time_ms
                }
            };
            if frame_time_ms + DEADLINE_TOLERANCE_MS < deadline {
                return false;
            }
            let diff = frame_time_ms - deadline;
            let next_deadline = if diff >= 0.0 && diff < MAX_SKIP_RATIO * self.min_frame_ms {
                let skips = ((diff / self.min_frame_ms) as u64).saturating_add(1);
                deadline + (skips as f64) * self.min_frame_ms
            } else {
                frame_time_ms + self.min_frame_ms
            };
            self.deadline_ms = if next_deadline.is_finite() && next_deadline > frame_time_ms {
                Some(next_deadline)
            } else {
                None
            };
        }
        if let Some(prev) = self.last_frame_ms {
            let dt = (frame_time_ms - prev).max(0.0);
            let next_elapsed = self.elapsed_ms + dt;
            if next_elapsed.is_finite() {
                self.elapsed_ms = next_elapsed;
            }
        }
        self.last_frame_ms = Some(frame_time_ms);
        self.needs_render = false;
        true
    }

    fn intersects_viewport(left: f64, top: f64, right: f64, bottom: f64, width: f64, height: f64, vw: f64, vh: f64) -> bool {
        if !vw.is_finite() || !vh.is_finite() || vw <= 0.0 || vh <= 0.0 {
            return true;
        }
        let l = if left.is_finite() { left } else { 0.0 };
        let t = if top.is_finite() { top } else { 0.0 };
        let w = if width.is_finite() { width } else { 0.0 };
        let h = if height.is_finite() { height } else { 0.0 };
        let r = if right.is_finite() { right } else { l + w };
        let b = if bottom.is_finite() { bottom } else { t + h };
        b >= 0.0 && r >= 0.0 && t <= vh && l <= vw
    }

    fn viewport_breakout(banner_left: f64, banner_width: f64, current_shift: f64, inner_width: f64) -> f64 {
        if !banner_left.is_finite()
            || !banner_width.is_finite()
            || banner_width < 0.0
            || !inner_width.is_finite()
            || inner_width <= 0.0
        {
            return f64::NAN;
        }
        let cur = if current_shift.is_finite() { current_shift } else { 0.0 };
        let unshifted_left = banner_left - cur;
        let centered_left = (inner_width - banner_width) * 0.5;
        let next_shift = centered_left - unshifted_left;
        if !next_shift.is_finite() {
            return f64::NAN;
        }
        if (next_shift - cur).abs() > BREAKOUT_EPSILON_PX {
            next_shift
        } else {
            f64::NAN
        }
    }

    fn compute_aspect_cover(&mut self, canvas_w: f32, canvas_h: f32, image_w: f32, image_h: f32) -> bool {
        if !canvas_w.is_finite() || !canvas_h.is_finite() || !image_w.is_finite() || !image_h.is_finite()
            || canvas_w <= 0.0 || canvas_h <= 0.0 || image_w <= 0.0 || image_h <= 0.0
        {
            self.cover_buf = [1.0, 1.0, 0.0, 0.0];
            return false;
        }
        let canvas_aspect = (canvas_w as f64) / (canvas_h as f64);
        let image_aspect = (image_w as f64) / (image_h as f64);
        let (sx, sy) = if image_aspect > canvas_aspect {
            (canvas_aspect / image_aspect, 1.0)
        } else {
            (1.0, image_aspect / canvas_aspect)
        };
        let ox = (1.0 - sx) * 0.5;
        let oy = (1.0 - sy) * 0.5;
        self.cover_buf = [sx as f32, sy as f32, ox as f32, oy as f32];
        true
    }
}

vision_api! {
    fn vision_reset(&mut self, max_fps: f64, motion_reduced: u32) -> u32 {
        self.elapsed_ms = 0.0;
        self.last_frame_ms = None;
        self.deadline_ms = None;
        self.owner_visible = true;
        self.doc_visible = true;
        self.needs_render = true;
        self.set_rate(max_fps);
        self.set_motion_reduced(motion_reduced != 0);
        1
    }
    fn vision_set_rate(&mut self, max_fps: f64) -> u32 {
        self.set_rate(max_fps);
        1
    }
    fn vision_set_motion_reduced(&mut self, reduced: u32) -> u32 {
        self.set_motion_reduced(reduced != 0);
        1
    }
    fn vision_pause(&mut self) -> u32 {
        self.pause();
        1
    }
    fn vision_set_visibility(&mut self, owner_visible: u32, doc_visible: u32) -> u32 {
        self.set_visibility(owner_visible != 0, doc_visible != 0);
        1
    }
    fn vision_invalidate(&mut self) -> u32 {
        self.needs_render = true;
        1
    }
    fn vision_should_schedule(&mut self) -> u32 {
        u32::from(self.owner_visible && self.doc_visible && (!self.motion_reduced || self.needs_render))
    }
    fn vision_step_frame(&mut self, frame_time_ms: f64) -> u32 {
        u32::from(self.step_frame(frame_time_ms))
    }
    fn vision_elapsed_ms(&mut self) -> f64 { self.elapsed_ms }
    fn vision_intersects_viewport(
        &mut self, left: f64, top: f64, right: f64, bottom: f64,
        width: f64, height: f64, vw: f64, vh: f64,
    ) -> u32 {
        u32::from(Self::intersects_viewport(left, top, right, bottom, width, height, vw, vh))
    }
    fn vision_viewport_breakout(
        &mut self, banner_left: f64, banner_width: f64, current_shift: f64, inner_width: f64,
    ) -> f64 {
        Self::viewport_breakout(banner_left, banner_width, current_shift, inner_width)
    }
    fn vision_aspect_cover(&mut self, canvas_w: f32, canvas_h: f32, image_w: f32, image_h: f32) -> u32 {
        u32::from(self.compute_aspect_cover(canvas_w, canvas_h, image_w, image_h))
    }
    fn vision_cover_ptr(&mut self) -> *const f32 { self.cover_buf.as_ptr() }
}

#[cfg(target_arch = "wasm32")]
static INSTANCE: spin::Mutex<Option<VisionEngine>> = spin::Mutex::new(None);

#[cfg(target_arch = "wasm32")]
fn invoke<T>(call: impl FnOnce(&mut VisionEngine) -> T) -> T {
    let mut guard = INSTANCE.try_lock().unwrap_or_else(|| core::arch::wasm32::unreachable());
    let engine = guard.get_or_insert_with(VisionEngine::new);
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
    fn frame_pacing_visibility_pause_and_reduced_motion() {
        let mut v = VisionEngine::new();
        v.vision_reset(60.0, 0);
        assert_eq!(v.vision_step_frame(100.0), 1);
        assert_eq!(v.vision_elapsed_ms(), 0.0);
        assert_eq!(v.vision_step_frame(108.0), 0);
        assert_eq!(v.vision_step_frame(116.7), 1);
        assert!((v.vision_elapsed_ms() - 16.7).abs() < 1e-6);

        // pause() drops clock anchor without wedging visibility
        assert_eq!(v.vision_pause(), 1);
        assert_eq!(v.vision_should_schedule(), 1);
        assert_eq!(v.vision_step_frame(500.0), 1);
        assert!((v.vision_elapsed_ms() - 16.7).abs() < 1e-6);

        // backward clock jump re-anchors cleanly
        assert_eq!(v.vision_step_frame(50.0), 1);
        assert!((v.vision_elapsed_ms() - 16.7).abs() < 1e-6);
        assert_eq!(v.vision_step_frame(67.0), 1);
        assert!((v.vision_elapsed_ms() - 33.7).abs() < 1e-6);

        // extreme rates and timestamps never freeze or poison elapsed_ms
        assert_eq!(v.vision_set_rate(1e-308), 1);
        assert_eq!(v.vision_step_frame(100.0), 1);
        assert_eq!(v.vision_step_frame(120.0), 1);
        assert_eq!(v.vision_set_rate(f64::INFINITY), 1);
        assert_eq!(v.vision_step_frame(121.0), 1);
        assert_eq!(v.vision_step_frame(-10.0), 0);
        assert_eq!(v.vision_step_frame(1e308), 1);
        assert!(v.vision_elapsed_ms().is_finite());

        v.vision_set_visibility(0, 1);
        assert_eq!(v.vision_should_schedule(), 0);
        assert_eq!(v.vision_step_frame(500.0), 0);
        v.vision_set_visibility(1, 1);

        v.vision_set_motion_reduced(1);
        assert_eq!(v.vision_should_schedule(), 1);
        assert_eq!(v.vision_step_frame(600.0), 1);
        assert_eq!(v.vision_elapsed_ms(), 0.0);
        assert_eq!(v.vision_should_schedule(), 0);
        assert_eq!(v.vision_invalidate(), 1);
        assert_eq!(v.vision_should_schedule(), 1);
    }

    #[test]
    fn viewport_intersection_breakout_and_aspect_cover() {
        let mut v = VisionEngine::new();
        assert_eq!(v.vision_intersects_viewport(10.0, 10.0, 100.0, 100.0, 90.0, 90.0, 1280.0, 720.0), 1);
        assert_eq!(v.vision_intersects_viewport(1400.0, 10.0, 1500.0, 100.0, 100.0, 90.0, 1280.0, 720.0), 0);
        assert_eq!(v.vision_intersects_viewport(f64::NAN, 0.0, f64::NAN, 50.0, 100.0, 50.0, 1280.0, 720.0), 1);

        let shift = v.vision_viewport_breakout(100.0, 800.0, 0.0, 1200.0);
        assert!((shift - 100.0).abs() < 1e-6);
        assert!(v.vision_viewport_breakout(200.2, 800.0, 0.0, 1200.0).is_nan());
        assert!(v.vision_viewport_breakout(-1e308, 100.0, 1e308, 1200.0).is_nan());
        assert!(v.vision_viewport_breakout(0.0, -50.0, 0.0, 1200.0).is_nan());

        assert_eq!(v.vision_aspect_cover(1000.0, 500.0, 1000.0, 1000.0), 1);
        assert!((v.cover_buf[0] - 1.0).abs() < 1e-5);
        assert!((v.cover_buf[1] - 0.5).abs() < 1e-5);
        assert!((v.cover_buf[3] - 0.25).abs() < 1e-5);
        assert_eq!(v.vision_aspect_cover(500.0, 1000.0, 1000.0, 1000.0), 1);
        assert!((v.cover_buf[0] - 0.5).abs() < 1e-5);
        assert!((v.cover_buf[2] - 0.25).abs() < 1e-5);
        assert!(!v.vision_cover_ptr().is_null());
    }
}
