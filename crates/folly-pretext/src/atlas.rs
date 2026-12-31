use alloc::vec::Vec;

pub const PRETEXT_ATLAS_MAX_DIM: u32 = 4096;
const MIN_DIM: u32 = 64;
const MAX_RECTS: usize = 4096;

#[derive(Clone, Copy)]
struct Node {
    x: u32,
    y: u32,
    width: u32,
}

#[derive(Clone, Copy)]
struct InputRect {
    index: usize,
    width: u32,
    height: u32,
}

pub struct AtlasState {
    max_dim: u32,
    inputs: Vec<InputRect>,
    pub rects_buf: Vec<u32>,
    pub uvs_buf: Vec<f32>,
    pub width: u32,
    pub height: u32,
}

impl AtlasState {
    pub fn new() -> Self {
        Self {
            max_dim: PRETEXT_ATLAS_MAX_DIM,
            inputs: Vec::new(),
            rects_buf: Vec::new(),
            uvs_buf: Vec::new(),
            width: 0,
            height: 0,
        }
    }

    pub fn reset(&mut self, max_dim: u32) {
        self.max_dim = max_dim.clamp(MIN_DIM, PRETEXT_ATLAS_MAX_DIM);
        self.inputs.clear();
        self.rects_buf.clear();
        self.uvs_buf.clear();
        self.width = 0;
        self.height = 0;
    }

    pub fn add(&mut self, width: u32, height: u32) -> u32 {
        // Reject half-zero degenerate rects (e.g., 500x0) that cannot have valid in-bounds UVs
        if self.inputs.len() >= MAX_RECTS
            || width > self.max_dim
            || height > self.max_dim
            || (width == 0) != (height == 0)
        {
            return u32::MAX;
        }
        let index = self.inputs.len();
        self.inputs.push(InputRect { index, width, height });
        index as u32
    }

    fn try_pack_skyline(&self, ordered: &[InputRect], bin_width: u32, out_xy: &mut [(u32, u32)]) -> Option<u32> {
        let mut skyline: Vec<Node> = Vec::with_capacity(64);
        skyline.push(Node { x: 0, y: 0, width: bin_width });
        let mut used_height: u32 = 1;

        for rect in ordered {
            if rect.width == 0 || rect.height == 0 {
                out_xy[rect.index] = (0, 0);
                continue;
            }
            if rect.width > bin_width {
                return None;
            }

            let mut best_y = u32::MAX;
            let mut best_w = u32::MAX;
            let mut best_idx: Option<usize> = None;
            let mut best_x = 0u32;

            for i in 0..skyline.len() {
                let x = skyline[i].x;
                if x.saturating_add(rect.width) > bin_width {
                    break;
                }
                let mut width_left = rect.width;
                let mut j = i;
                let mut y = skyline[i].y;
                while width_left > 0 {
                    if j >= skyline.len() {
                        y = u32::MAX;
                        break;
                    }
                    if skyline[j].y > y {
                        y = skyline[j].y;
                    }
                    if y.saturating_add(rect.height) > self.max_dim {
                        y = u32::MAX;
                        break;
                    }
                    width_left = width_left.saturating_sub(skyline[j].width);
                    j += 1;
                }
                if y == u32::MAX {
                    continue;
                }
                let span_w = skyline[i].width;
                if y < best_y || (y == best_y && span_w < best_w) {
                    best_y = y;
                    best_w = span_w;
                    best_idx = Some(i);
                    best_x = x;
                }
            }

            let idx = best_idx?;
            let new_top = best_y.checked_add(rect.height)?;
            if new_top > self.max_dim {
                return None;
            }
            out_xy[rect.index] = (best_x, best_y);
            if new_top > used_height {
                used_height = new_top;
            }

            let new_node = Node { x: best_x, y: new_top, width: rect.width };
            skyline.insert(idx, new_node);

            let k = idx + 1;
            while k < skyline.len() {
                let prev_right = skyline[k - 1].x + skyline[k - 1].width;
                if skyline[k].x < prev_right {
                    let shrink = prev_right - skyline[k].x;
                    if skyline[k].width <= shrink {
                        skyline.remove(k);
                        continue;
                    } else {
                        skyline[k].x += shrink;
                        skyline[k].width -= shrink;
                        break;
                    }
                } else {
                    break;
                }
            }

            let mut m = 0;
            while m + 1 < skyline.len() {
                if skyline[m].y == skyline[m + 1].y {
                    skyline[m].width += skyline[m + 1].width;
                    skyline.remove(m + 1);
                } else {
                    m += 1;
                }
            }
        }

        Some(used_height)
    }

    pub fn pack(&mut self) -> bool {
        self.rects_buf.clear();
        self.uvs_buf.clear();
        self.width = 0;
        self.height = 0;

        if self.inputs.is_empty() {
            self.width = 1;
            self.height = 1;
            return true;
        }

        let mut ordered = self.inputs.clone();
        ordered.sort_by(|a, b| {
            b.height
                .cmp(&a.height)
                .then_with(|| b.width.cmp(&a.width))
                .then_with(|| a.index.cmp(&b.index))
        });

        let mut min_w = 1u32;
        let mut total_area = 0u64;
        for r in &ordered {
            if r.width > 0 && r.height > 0 {
                if r.width > min_w {
                    min_w = r.width;
                }
                total_area = total_area.saturating_add((r.width as u64) * (r.height as u64));
            }
        }

        let mut candidates = Vec::with_capacity(16);
        let mut pow2 = 64u32;
        while pow2 < self.max_dim {
            if pow2 >= min_w {
                candidates.push(pow2);
            }
            pow2 = pow2.saturating_mul(2);
        }
        candidates.push(self.max_dim);
        if min_w >= 1 && min_w <= self.max_dim {
            candidates.push(min_w);
        }
        if total_area > 0 {
            let mut root = 0u64;
            let mut step = 1u64 << 31;
            while step > 0 {
                let next = root | step;
                if next.saturating_mul(next) <= total_area {
                    root = next;
                }
                step >>= 1;
            }
            if root.saturating_mul(root) < total_area {
                root += 1;
            }
            for factor_num in [10u64, 12, 15] {
                let w = ((root.saturating_mul(factor_num) + 9) / 10).clamp(min_w as u64, self.max_dim as u64) as u32;
                candidates.push(w);
            }
        }
        candidates.sort_unstable();
        candidates.dedup();

        let count = self.inputs.len();
        let mut trial_xy = alloc::vec![(0u32, 0u32); count];
        let mut best_xy = alloc::vec![(0u32, 0u32); count];
        let mut best_area = u64::MAX;
        let mut best_max_side = u32::MAX;
        let mut best_w = 0u32;
        let mut best_h = 0u32;

        for &cand_w in &candidates {
            if cand_w < min_w || cand_w > self.max_dim {
                continue;
            }
            if let Some(used_h) = self.try_pack_skyline(&ordered, cand_w, &mut trial_xy) {
                let mut used_w = 1u32;
                for (i, r) in self.inputs.iter().enumerate() {
                    if r.width > 0 && r.height > 0 {
                        let right = trial_xy[i].0 + r.width;
                        if right > used_w {
                            used_w = right;
                        }
                    }
                }
                let area = (used_w as u64) * (used_h as u64);
                let max_side = used_w.max(used_h);
                if area < best_area
                    || (area == best_area && max_side < best_max_side)
                    || (area == best_area && max_side == best_max_side && used_w < best_w)
                {
                    best_area = area;
                    best_max_side = max_side;
                    best_w = used_w;
                    best_h = used_h;
                    best_xy.copy_from_slice(&trial_xy);
                }
            }
        }

        if best_w == 0 || best_h == 0 {
            return false;
        }

        self.width = best_w;
        self.height = best_h;
        self.rects_buf.reserve(count * 4);
        self.uvs_buf.reserve(count * 4);
        let inv_w = 1.0f64 / (best_w as f64);
        let inv_h = 1.0f64 / (best_h as f64);

        for (i, r) in self.inputs.iter().enumerate() {
            if r.width == 0 || r.height == 0 {
                self.rects_buf.extend_from_slice(&[0, 0, 0, 0]);
                self.uvs_buf.extend_from_slice(&[0.0, 0.0, 0.0, 0.0]);
                continue;
            }
            let (x, y) = best_xy[i];
            self.rects_buf.push(x);
            self.rects_buf.push(y);
            self.rects_buf.push(r.width);
            self.rects_buf.push(r.height);

            self.uvs_buf.push(((x as f64) * inv_w) as f32);
            self.uvs_buf.push(((y as f64) * inv_h) as f32);
            self.uvs_buf.push((((x + r.width) as f64) * inv_w) as f32);
            self.uvs_buf.push((((y + r.height) as f64) * inv_h) as f32);
        }

        true
    }
}
