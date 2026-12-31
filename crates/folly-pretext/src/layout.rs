use alloc::vec::Vec;

pub const PRETEXT_SHAPE_RECT: u32 = 0;
pub const PRETEXT_SHAPE_DIAMOND: u32 = 1;
pub const PRETEXT_SHAPE_HOURGLASS: u32 = 2;
pub const PRETEXT_SHAPE_CHALICE: u32 = 3;
pub const PRETEXT_SHAPE_VESSEL: u32 = 4;

const MIN_SHAPED_LINE_WIDTH_RATIO: f64 = 0.34;
const MAX_TOKENS: usize = 16_384;
const MAX_SHAPE_ITERATIONS: usize = 12;

fn sin_approx(x: f64) -> f64 {
    let pi = core::f64::consts::PI;
    let t = x.clamp(0.0, pi);
    let u = if t > 0.5 * pi { pi - t } else { t };
    let u2 = u * u;
    u * (1.0 - u2 * (1.0 / 6.0 - u2 * (1.0 / 120.0 - u2 * (1.0 / 5040.0 - u2 / 362880.0))))
}

pub fn shaped_width_ratio(shape: u32, line_index: u32, line_count: u32) -> f64 {
    if line_count <= 1 {
        return 1.0;
    }
    let progress = ((line_index as f64) / ((line_count - 1) as f64)).clamp(0.0, 1.0);
    let raw = match shape {
        PRETEXT_SHAPE_DIAMOND => {
            let d = (progress - 0.5).abs() * 2.0;
            0.38 + 0.62 * (1.0 - d)
        }
        PRETEXT_SHAPE_HOURGLASS => {
            let d = (progress - 0.5).abs() * 2.0;
            0.42 + 0.58 * d
        }
        PRETEXT_SHAPE_CHALICE => {
            if progress < 0.16 {
                0.9
            } else if progress < 0.56 {
                0.9 - ((progress - 0.16) / 0.4) * 0.34
            } else if progress < 0.82 {
                0.34
            } else {
                0.34 + ((progress - 0.82) / 0.18) * 0.42
            }
        }
        PRETEXT_SHAPE_VESSEL => {
            let shoulder = sin_approx(progress * core::f64::consts::PI);
            0.5 + 0.5 * shoulder * (1.0 - 0.24 * progress)
        }
        _ => 1.0,
    };
    raw.clamp(MIN_SHAPED_LINE_WIDTH_RATIO, 1.0)
}

pub fn shaped_line_width(shape: u32, total_width: f32, line_index: u32, line_count: u32) -> f32 {
    if !total_width.is_finite() || total_width <= 0.0 {
        return 0.0;
    }
    ((total_width as f64) * shaped_width_ratio(shape, line_index, line_count)) as f32
}

#[derive(Clone, Copy)]
struct Token {
    width: f64,
    space_before: f64,
    hard_break: bool,
}

pub struct LayoutState {
    tokens: Vec<Token>,
    pub lines_buf: Vec<f32>,
    pub line_count: u32,
}

impl LayoutState {
    pub fn new() -> Self {
        Self {
            tokens: Vec::new(),
            lines_buf: Vec::new(),
            line_count: 0,
        }
    }

    pub fn reset(&mut self) {
        self.tokens.clear();
        self.lines_buf.clear();
        self.line_count = 0;
    }

    pub fn push_token(&mut self, width: f32, space_before: f32, hard_break: bool) -> bool {
        if self.tokens.len() >= MAX_TOKENS
            || !width.is_finite()
            || width < 0.0
            || !space_before.is_finite()
            || space_before < 0.0
        {
            return false;
        }
        self.tokens.push(Token {
            width: width as f64,
            space_before: space_before as f64,
            hard_break,
        });
        true
    }

    fn layout_once(&self, shape: u32, total_width: f64, assumed_lines: u32, out: &mut Vec<f32>) -> u32 {
        out.clear();
        let n = self.tokens.len();
        if n == 0 {
            return 0;
        }
        let mut cursor = 0usize;
        let mut line_idx = 0u32;

        while cursor < n {
            let target = total_width * shaped_width_ratio(shape, line_idx, assumed_lines);
            let limit = target * (1.0 + 1e-6);
            let start = cursor;
            let mut used = self.tokens[cursor].width;
            cursor += 1;

            if !self.tokens[start].hard_break {
                while cursor < n {
                    let next = self.tokens[cursor];
                    let cand = used + next.space_before + next.width;
                    if cand > limit {
                        break;
                    }
                    used = cand;
                    cursor += 1;
                    if next.hard_break {
                        break;
                    }
                }
            }

            out.push(start as f32);
            out.push(cursor as f32);
            out.push(used as f32);
            out.push(target as f32);
            line_idx += 1;
        }
        line_idx
    }

    pub fn solve(&mut self, shape: u32, total_width: f32) -> u32 {
        self.lines_buf.clear();
        self.line_count = 0;
        if !total_width.is_finite() || total_width <= 0.0 || self.tokens.is_empty() {
            return 0;
        }
        let w = total_width as f64;
        let mut scratch = Vec::new();
        let rect_count = self.layout_once(PRETEXT_SHAPE_RECT, w, 1, &mut scratch);
        if shape == PRETEXT_SHAPE_RECT || rect_count <= 1 {
            self.lines_buf = scratch;
            self.line_count = rect_count;
            return rect_count;
        }

        let initial = self.layout_once(PRETEXT_SHAPE_RECT, w * 0.68, 1, &mut scratch).max(1);
        let mut line_count = initial;
        let mut prev_count: Option<u32> = None;
        for _ in 0..MAX_SHAPE_ITERATIONS {
            let assumed = line_count.max(1);
            let next = self.layout_once(shape, w, assumed, &mut scratch);
            if next == line_count {
                self.lines_buf = scratch;
                self.line_count = next;
                return next;
            }
            if prev_count == Some(next) {
                // 2-cycle: commit the pass with assumed = max(line_count, next) so every line is in-range
                let chosen = line_count.max(next);
                let final_count = self.layout_once(shape, w, chosen, &mut scratch);
                self.lines_buf = scratch;
                self.line_count = final_count;
                return final_count;
            }
            prev_count = Some(line_count);
            line_count = next;
        }
        // Final consistent pass if iteration cap was reached
        let final_count = self.layout_once(shape, w, line_count.max(1), &mut scratch);
        self.lines_buf = scratch;
        self.line_count = final_count;
        final_count
    }
}
