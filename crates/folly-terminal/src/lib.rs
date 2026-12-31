#![cfg(any(test, target_arch = "wasm32"))]
#![cfg_attr(target_arch = "wasm32", no_std)]

extern crate alloc;

use alloc::vec::Vec;

pub const TERMINAL_PRESSURE_NONE: u32 = 0;
pub const TERMINAL_PRESSURE_MODERATE: u32 = 1;
pub const TERMINAL_PRESSURE_CRITICAL: u32 = 2;

const MAX_COLS: u32 = 256;
const MAX_ROWS: u32 = 128;
const MIN_PRESSURE_BUDGET: u32 = 16_384;
const BYTES_PER_PIXEL_ESTIMATE: u32 = 8;

macro_rules! terminal_api {
    ($(fn $name:ident(&mut $this:ident $(, $arg:ident: $ty:ty)* $(,)?) -> $out:ty $body:block)*) => {
        impl crate::TerminalEngine {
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

#[derive(Clone, Copy, PartialEq, Eq, Default)]
struct Cell {
    glyph_id: u32,
    fg_rgba: u32,
    bg_rgba: u32,
    flags: u32,
}

pub struct TerminalEngine {
    surface_buf: [u32; 4],
    cols: u32,
    rows: u32,
    cells: Vec<Cell>,
    dirty: Vec<u8>,
    dirty_buf: Vec<u32>,
    last_clock_ms: Option<f64>,
    elapsed_ms: f64,
    shimmer_phase: f32,
}

impl TerminalEngine {
    #[inline(never)]
    pub fn new() -> Self {
        Self {
            surface_buf: [1, 1, 1, BYTES_PER_PIXEL_ESTIMATE],
            cols: 0,
            rows: 0,
            cells: Vec::new(),
            dirty: Vec::new(),
            dirty_buf: Vec::new(),
            last_clock_ms: None,
            elapsed_ms: 0.0,
            shimmer_phase: 0.0,
        }
    }

    /// IEEE-754 exponent-halving seeded Newton sqrt, accurate to full 53-bit f64 precision
    /// across all positive finite values (including subnormals and 1e-300).
    fn sqrt_f64(value: f64) -> f64 {
        if !value.is_finite() || value <= 0.0 {
            return 0.0;
        }
        let (v, scale_out) = if value < f64::MIN_POSITIVE {
            (value * ((1u64 << 54) as f64), 1.0 / ((1u64 << 27) as f64))
        } else {
            (value, 1.0)
        };
        let mut x = f64::from_bits((v.to_bits() >> 1) + (0x3ff0_0000_0000_0000u64 >> 1));
        for _ in 0..8 {
            x = 0.5 * (x + v / x);
        }
        x * scale_out
    }

    fn compute_surface(&mut self, width: f32, height: f32, pressure: u32) -> bool {
        if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
            self.surface_buf = [1, 1, 1, BYTES_PER_PIXEL_ESTIMATE];
            return false;
        }
        let w = (width as f64).max(1.0);
        let h = (height as f64).max(1.0);
        let area = w * h;
        let base_tier: f64 = if area <= 1_000_000.0 {
            98_304.0
        } else if area <= 3_000_000.0 {
            163_840.0
        } else if area <= 8_500_000.0 {
            262_144.0
        } else {
            524_288.0
        };
        let scaled_tier = match pressure {
            TERMINAL_PRESSURE_MODERATE => (base_tier * 0.75).max(MIN_PRESSURE_BUDGET as f64),
            TERMINAL_PRESSURE_CRITICAL => (base_tier * 0.50).max(MIN_PRESSURE_BUDGET as f64),
            _ => base_tier,
        };
        let budget = area.min(scaled_tier).max(1.0);
        let scale = 1.0f64
            .min(Self::sqrt_f64(budget / area))
            .min(budget / w)
            .min(budget / h);
        let rw = ((w * scale) as u32).max(1);
        let rh = ((h * scale) as u32).max(1);
        let est_bytes = rw
            .saturating_mul(rh)
            .saturating_mul(BYTES_PER_PIXEL_ESTIMATE);
        self.surface_buf = [rw, rh, budget as u32, est_bytes];
        true
    }

    fn grid_resize(&mut self, cols: u32, rows: u32) -> bool {
        if cols == 0 || rows == 0 || cols > MAX_COLS || rows > MAX_ROWS {
            return false;
        }
        let total = (cols as usize).saturating_mul(rows as usize);
        if cols == self.cols && rows == self.rows && self.cells.len() == total {
            return true;
        }
        self.cols = cols;
        self.rows = rows;
        self.cells.clear();
        self.cells.resize(total, Cell::default());
        self.dirty.clear();
        self.dirty.resize(total, 1);
        self.dirty_buf.clear();
        true
    }

    fn grid_set_cell(&mut self, col: u32, row: u32, glyph_id: u32, fg_rgba: u32, bg_rgba: u32, flags: u32) -> bool {
        if col >= self.cols || row >= self.rows {
            return false;
        }
        let idx = (row as usize) * (self.cols as usize) + (col as usize);
        let next = Cell { glyph_id, fg_rgba, bg_rgba, flags };
        if self.cells[idx] != next {
            self.cells[idx] = next;
            self.dirty[idx] = 1;
            return true;
        }
        false
    }

    fn grid_clear(&mut self) {
        for cell in &mut self.cells {
            *cell = Cell::default();
        }
        for flag in &mut self.dirty {
            *flag = 1;
        }
        self.dirty_buf.clear();
    }

    fn grid_flush_dirty(&mut self) -> u32 {
        self.dirty_buf.clear();
        let cols = self.cols as usize;
        if cols == 0 {
            return 0;
        }
        for (idx, &is_dirty) in self.dirty.iter().enumerate() {
            if is_dirty != 0 {
                let row = (idx / cols) as u32;
                let col = (idx % cols) as u32;
                let cell = self.cells[idx];
                self.dirty_buf.push(col);
                self.dirty_buf.push(row);
                self.dirty_buf.push(cell.glyph_id);
                self.dirty_buf.push(cell.fg_rgba);
                self.dirty_buf.push(cell.bg_rgba);
                self.dirty_buf.push(cell.flags);
            }
        }
        (self.dirty_buf.len() / 6) as u32
    }

    fn grid_commit(&mut self) {
        for flag in &mut self.dirty {
            *flag = 0;
        }
        self.dirty_buf.clear();
    }

    fn clock_step(&mut self, now_ms: f64, reset_anchor: bool, reduced_motion: bool) -> f32 {
        if reduced_motion {
            self.last_clock_ms = None;
            self.shimmer_phase = 0.0;
            return 0.0;
        }
        if !now_ms.is_finite() || now_ms < 0.0 {
            return (self.elapsed_ms * 0.001) as f32;
        }
        if reset_anchor {
            self.last_clock_ms = Some(now_ms);
        } else if let Some(prev) = self.last_clock_ms {
            if now_ms >= prev {
                let dt = (now_ms - prev).min(250.0);
                self.elapsed_ms += dt;
                self.last_clock_ms = Some(now_ms);
            }
            // Out-of-order backward timestamp: ignore without moving anchor backward
        } else {
            self.last_clock_ms = Some(now_ms);
        }
        let secs = self.elapsed_ms * 0.001;
        self.shimmer_phase = ((secs * 0.35) % 1.0) as f32;
        secs as f32
    }

    fn clock_pause(&mut self) {
        self.last_clock_ms = None;
    }
}

terminal_api! {
    fn terminal_compute_surface(&mut self, width: f32, height: f32, pressure: u32) -> u32 {
        u32::from(self.compute_surface(width, height, pressure))
    }
    fn terminal_surface_ptr(&mut self) -> *const u32 { self.surface_buf.as_ptr() }

    fn terminal_grid_resize(&mut self, cols: u32, rows: u32) -> u32 {
        u32::from(self.grid_resize(cols, rows))
    }
    fn terminal_grid_set_cell(
        &mut self, col: u32, row: u32, glyph_id: u32, fg_rgba: u32, bg_rgba: u32, flags: u32,
    ) -> u32 {
        u32::from(self.grid_set_cell(col, row, glyph_id, fg_rgba, bg_rgba, flags))
    }
    fn terminal_grid_clear(&mut self) -> u32 {
        self.grid_clear();
        1
    }
    fn terminal_grid_flush_dirty(&mut self) -> u32 { self.grid_flush_dirty() }
    fn terminal_grid_dirty_ptr(&mut self) -> *const u32 { self.dirty_buf.as_ptr() }
    fn terminal_grid_commit(&mut self) -> u32 {
        self.grid_commit();
        1
    }

    fn terminal_clock_step(&mut self, now_ms: f64, reset_anchor: u32, reduced_motion: u32) -> f32 {
        self.clock_step(now_ms, reset_anchor != 0, reduced_motion != 0)
    }
    fn terminal_clock_pause(&mut self) -> u32 {
        self.clock_pause();
        1
    }
    fn terminal_shimmer_phase(&mut self) -> f32 { self.shimmer_phase }
}

#[cfg(target_arch = "wasm32")]
#[global_allocator]
static ALLOCATOR: dlmalloc::GlobalDlmalloc = dlmalloc::GlobalDlmalloc;

#[cfg(target_arch = "wasm32")]
static INSTANCE: spin::Mutex<Option<TerminalEngine>> = spin::Mutex::new(None);

#[cfg(target_arch = "wasm32")]
fn invoke<T>(call: impl FnOnce(&mut TerminalEngine) -> T) -> T {
    let mut guard = INSTANCE.try_lock().unwrap_or_else(|| core::arch::wasm32::unreachable());
    let engine = guard.get_or_insert_with(TerminalEngine::new);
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
    fn pixel_tiers_extreme_dimensions_and_pressure_scaling_respect_budget() {
        let mut t = TerminalEngine::new();
        assert_eq!(t.terminal_compute_surface(1920.0, 1080.0, TERMINAL_PRESSURE_NONE), 1);
        let [w0, h0, b0, e0] = t.surface_buf;
        assert_eq!(b0, 163_840);
        assert!(w0 * h0 <= b0 && e0 > 0);
        assert!(!t.terminal_surface_ptr().is_null());

        // Extreme dimensions must still strictly respect pixel budget (53-bit sqrt_f64)
        assert_eq!(t.terminal_compute_surface(1e16, 1e16, TERMINAL_PRESSURE_NONE), 1);
        let [wx, hx, bx, _] = t.surface_buf;
        assert_eq!(bx, 524_288);
        assert!((wx as u64) * (hx as u64) <= bx as u64);

        assert_eq!(t.terminal_compute_surface(1920.0, 1080.0, TERMINAL_PRESSURE_MODERATE), 1);
        let [w1, h1, b1, _] = t.surface_buf;
        assert!(b1 < b0 && w1 * h1 <= b1);

        assert_eq!(t.terminal_compute_surface(1920.0, 1080.0, TERMINAL_PRESSURE_CRITICAL), 1);
        let [w2, h2, b2, _] = t.surface_buf;
        assert!(b2 < b1 && w2 * h2 <= b2);

        assert_eq!(t.terminal_compute_surface(f32::NAN, 100.0, TERMINAL_PRESSURE_NONE), 0);
        assert_eq!(t.surface_buf[0], 1);
    }

    #[test]
    fn grid_dirty_diffing_and_clear_only_emit_changed_cells() {
        let mut t = TerminalEngine::new();
        assert_eq!(t.terminal_grid_resize(4, 2), 1);
        assert_eq!(t.terminal_grid_flush_dirty(), 8);
        t.terminal_grid_commit();
        assert_eq!(t.terminal_grid_flush_dirty(), 0);

        assert_eq!(t.terminal_grid_set_cell(1, 0, 0, 0, 0, 0), 0);
        assert_eq!(t.terminal_grid_flush_dirty(), 0);

        assert_eq!(t.terminal_grid_set_cell(2, 1, 42, 0xffffffff, 0x000000ff, 1), 1);
        assert_eq!(t.terminal_grid_flush_dirty(), 1);
        assert_eq!(&t.dirty_buf[..6], &[2, 1, 42, 0xffffffff, 0x000000ff, 1]);
        assert!(!t.terminal_grid_dirty_ptr().is_null());
        t.terminal_grid_commit();
        assert_eq!(t.terminal_grid_flush_dirty(), 0);

        assert_eq!(t.terminal_grid_clear(), 1);
        assert_eq!(t.terminal_grid_flush_dirty(), 8);
    }

    #[test]
    fn clock_is_monotonic_backward_safe_and_advances_shimmer() {
        let mut t = TerminalEngine::new();
        assert_eq!(t.terminal_clock_step(1000.0, 0, 0), 0.0);
        let s1 = t.terminal_clock_step(1016.0, 0, 0);
        assert!((s1 - 0.016).abs() < 1e-4);
        assert!(t.terminal_shimmer_phase() > 0.0);
        // Out-of-order backward timestamp must NOT inject a spurious jump on next frame
        let sb = t.terminal_clock_step(500.0, 0, 0);
        assert!((sb - 0.016).abs() < 1e-4);
        let s_next = t.terminal_clock_step(1032.0, 0, 0);
        assert!((s_next - 0.032).abs() < 1e-4);
        // Huge tab sleep jump is clamped to 250ms
        let s2 = t.terminal_clock_step(99999.0, 0, 0);
        assert!((s2 - 0.282).abs() < 1e-4);
        assert_eq!(t.terminal_clock_pause(), 1);
        assert!((t.terminal_clock_step(200000.0, 0, 0) - 0.282).abs() < 1e-4);
        assert_eq!(t.terminal_clock_step(200100.0, 0, 1), 0.0);
        assert_eq!(t.terminal_shimmer_phase(), 0.0);
    }
}
