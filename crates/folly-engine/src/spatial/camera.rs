use super::{LIMIT, SPATIAL_LOD_MACRO, SPATIAL_LOD_MESO, SPATIAL_LOD_MICRO};
use crate::math::{decay, sin_cos};
use core::f32::consts::{FRAC_PI_2, PI, TAU};

#[derive(Clone, Copy, PartialEq)]
struct Pose {
    center: [f32; 3],
    zoom: f32,
    yaw: f32,
    pitch: f32,
}

fn wrap(angle: f32) -> f32 {
    let angle = angle % TAU;

    if angle > PI {
        angle - TAU
    } else if angle < -PI {
        angle + TAU
    } else {
        angle
    }
}

impl Pose {
    // Camera right, up and forward, expressed in world coordinates. Derive
    // right from yaw so a vertical view still has a well-defined pan axis.
    fn basis(self) -> [[f32; 3]; 3] {
        let (sy, cy) = sin_cos(self.yaw);
        let (sp, cp) = sin_cos(self.pitch);

        [
            [cy, 0.0, -sy],
            [-sy * sp, cp, -cy * sp],
            [-sy * cp, -sp, -cy * cp],
        ]
    }

    fn matrix(self, width: f32, height: f32) -> [f32; 16] {
        let [right, up, forward] = self.basis();

        // Focal length = CSS height. On the focus plane the scale is exactly
        // zoom CSS pixels per unit, independent of viewport size and DPR.
        let distance = height / self.zoom;
        let x = right.map(|c| c * (2.0 * height / width));
        let y = up.map(|c| c * 2.0);

        // z/w maps [distance/100, 100*distance] to [0, 1].
        let depth = 100.0 / (100.0 - 0.01);
        let z = forward.map(|c| c * depth);

        [
            x[0],
            y[0],
            z[0],
            forward[0],
            x[1],
            y[1],
            z[1],
            forward[1],
            x[2],
            y[2],
            z[2],
            forward[2],
            0.0,
            0.0,
            (distance - 0.01 * distance) * depth,
            distance,
        ]
    }

    fn damp(self, target: Self, remaining: f32) -> Self {
        let approach = |from: f32, to: f32, epsilon: f32| {
            let error = (from - to) * remaining;

            if error.abs() <= epsilon {
                to
            } else {
                to + error
            }
        };
        let yaw_error = wrap(self.yaw - target.yaw) * remaining;

        Self {
            center: core::array::from_fn(|i| {
                approach(self.center[i], target.center[i], 0.001 / target.zoom)
            }),
            zoom: approach(self.zoom, target.zoom, 0.00001 * target.zoom),
            yaw: if yaw_error.abs() <= 0.00001 {
                target.yaw
            } else {
                wrap(target.yaw + yaw_error)
            },
            pitch: approach(self.pitch, target.pitch, 0.00001),
        }
    }
}

pub(super) struct Camera {
    pub(super) width: f32,
    pub(super) height: f32,
    pub(super) dpr: f32,
    pose: Pose,
    start: Pose,
    target: Pose,
    elapsed_ms: f64,
    view_proj: [f32; 16],
    slice: Option<[f32; 3]>,
}

impl Camera {
    pub(super) fn new() -> Self {
        let pose = Pose {
            center: [0.0; 3],
            zoom: 1.0,
            yaw: 0.0,
            pitch: 0.0,
        };

        Self {
            width: 1.0,
            height: 1.0,
            dpr: 1.0,
            pose,
            start: pose,
            target: pose,
            elapsed_ms: 0.0,
            view_proj: pose.matrix(1.0, 1.0),
            slice: None,
        }
    }

    pub(super) fn viewport(&mut self, width: f32, height: f32, dpr: f32) -> bool {
        let size = 1.0 / 64.0..=LIMIT;

        if !size.contains(&width) || !size.contains(&height) || !dpr.is_finite() || dpr <= 0.0 {
            return false;
        }
        if self.width == width && self.height == height && self.dpr == dpr {
            return false;
        }

        if self.width != width || self.height != height {
            self.width = width;
            self.height = height;
            self.view_proj = self.pose.matrix(width, height);
        }
        self.dpr = dpr;
        true
    }

    pub(super) fn fly_to(
        &mut self,
        center: [f32; 3],
        zoom: f32,
        yaw: f32,
        pitch: f32,
        instant: bool,
    ) -> bool {
        if !center.iter().all(|c| c.abs() <= LIMIT)
            || !zoom.is_finite()
            || zoom <= 0.0
            || !yaw.is_finite()
            || !pitch.is_finite()
        {
            return false;
        }

        let target = Pose {
            center,
            zoom: zoom.clamp(0.0001, 10000.0),
            yaw: wrap(yaw),
            pitch: pitch.clamp(-FRAC_PI_2, FRAC_PI_2),
        };

        if self.target == target && !(instant && self.awake()) {
            return false;
        }

        self.start = self.pose;
        self.target = target;
        self.elapsed_ms = 0.0;

        if instant {
            self.pose = target;
            self.view_proj = target.matrix(self.width, self.height);
        }
        true
    }

    pub(super) fn pan(&mut self, dx: f32, dy: f32) -> bool {
        let pose = self.target;
        let [right, up, _] = pose.basis();

        // Drag the content, not the eye. CSS y increases downwards.
        let center =
            core::array::from_fn(|i| pose.center[i] + (dy * up[i] - dx * right[i]) / pose.zoom);

        self.fly_to(center, pose.zoom, pose.yaw, pose.pitch, false)
    }

    pub(super) fn orbit(&mut self, dyaw: f32, dpitch: f32) -> bool {
        let pose = self.target;

        self.fly_to(
            pose.center,
            pose.zoom,
            pose.yaw + dyaw,
            pose.pitch + dpitch,
            false,
        )
    }

    pub(super) fn zoom(&mut self, factor: f32) -> bool {
        let pose = self.target;
        self.fly_to(pose.center, pose.zoom * factor, pose.yaw, pose.pitch, false)
    }

    pub(super) fn step(&mut self, dt_ms: f64) -> bool {
        if !self.awake() || dt_ms <= 0.0 || !dt_ms.is_finite() {
            return false;
        }

        // Interpolate from a fixed pose, not from the last rounded f32 result:
        // high refresh rates and large coordinates must not prevent settling.
        self.elapsed_ms += dt_ms;
        let remaining = decay(-self.elapsed_ms / 100.0);
        let pose = self.start.damp(self.target, remaining);

        if pose == self.pose {
            return false;
        }

        self.pose = pose;
        self.view_proj = pose.matrix(self.width, self.height);
        true
    }

    pub(super) fn awake(&self) -> bool {
        self.pose != self.target
    }

    pub(super) fn lod(&self) -> u32 {
        if self.pose.zoom < 0.75 {
            SPATIAL_LOD_MACRO
        } else if self.pose.zoom < 2.0 {
            SPATIAL_LOD_MESO
        } else {
            SPATIAL_LOD_MICRO
        }
    }

    pub(super) fn slice(&mut self, min: f32, max: f32, feather: f32) -> bool {
        let slice = (min.is_finite() && max.is_finite() && min < max).then(|| {
            let feather = if feather.is_finite() {
                feather.max(0.0)
            } else {
                0.0
            };
            [min, max, feather]
        });

        if self.slice == slice {
            return false;
        }

        self.slice = slice;
        true
    }

    pub(super) fn alpha(&self, z: f32) -> f32 {
        let Some([min, max, feather]) = self.slice else {
            return 1.0;
        };

        let outside = (min - z).max(z - max);

        if outside <= 0.0 {
            return 1.0;
        }
        if outside >= feather {
            return 0.0;
        }

        let t = 1.0 - outside / feather;
        t * t * (3.0 - 2.0 * t)
    }

    pub(super) fn overlaps_slice(&self, lo: f32, hi: f32) -> bool {
        let Some([min, max, feather]) = self.slice else {
            return true;
        };
        let outside = (min - hi).max(lo - max);
        outside <= 0.0 || outside < feather
    }

    // The matrix acts on world positions relative to this origin. Folding
    // the translation into it can round away the entire eye distance.
    pub(super) fn origin(&self) -> &[f32; 3] {
        &self.pose.center
    }

    pub(super) fn matrix(&self) -> &[f32; 16] {
        &self.view_proj
    }

    fn clip(&self, position: [f32; 3]) -> [f32; 4] {
        let [x, y, z] = core::array::from_fn(|i| position[i] - self.pose.center[i]);
        let m = self.matrix();
        core::array::from_fn(|i| m[i] * x + m[i + 4] * y + m[i + 8] * z + m[i + 12])
    }

    fn screen(&self, [x, y, _, w]: [f32; 4]) -> [f32; 2] {
        [
            (1.0 + x / w) * 0.5 * self.width,
            (1.0 - y / w) * 0.5 * self.height,
        ]
    }

    pub(super) fn project(&self, position: [f32; 3], radius: f32) -> Option<[f32; 4]> {
        let clip = self.clip(position);
        let [_, _, z, w] = clip;

        if w <= 0.0 || z < 0.0 || z > w {
            return None;
        }

        let [x, y] = self.screen(clip);
        let r = radius * self.height / w;

        if x + r < 0.0 || x - r > self.width || y + r < 0.0 || y - r > self.height {
            return None;
        }

        Some([x, y, r, z / w])
    }

    pub(super) fn project_edge(
        &self,
        src: [f32; 3],
        dst: [f32; 3],
        width: f32,
    ) -> Option<[f32; 4]> {
        // Clip before dividing by w: both endpoints may be offscreen, or one
        // behind the eye. Expand the side planes by half the CSS stroke width.
        let a = self.clip(src);
        let b = self.clip(dst);
        let planes = |[x, y, z, w]: [f32; 4]| {
            let h = w * (1.0 + width / self.width);
            let v = w * (1.0 + width / self.height);
            [z, w - z, h + x, h - x, v + y, v - y]
        };

        let mut lo = 0.0_f64;
        let mut hi = 1.0_f64;
        for (p, q) in planes(a).into_iter().zip(planes(b)) {
            if p < 0.0 && q < 0.0 {
                return None;
            }
            if p < 0.0 || q < 0.0 {
                let t = p as f64 / (p as f64 - q as f64);

                if p < 0.0 {
                    lo = lo.max(t);
                } else {
                    hi = hi.min(t);
                }
                if lo > hi {
                    return None;
                }
            }
        }

        let point =
            |t: f64| core::array::from_fn(|i| ((1.0 - t) * a[i] as f64 + t * b[i] as f64) as f32);
        let start = if lo == 0.0 { a } else { point(lo) };
        let end = if hi == 1.0 { b } else { point(hi) };

        if start[3] <= 0.0 || end[3] <= 0.0 {
            return None;
        }

        let [x1, y1] = self.screen(start);
        let [x2, y2] = self.screen(end);
        Some([x1, y1, x2, y2])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn camera() -> Camera {
        let mut camera = Camera::new();
        camera.viewport(800.0, 400.0, 2.0);
        camera
    }

    fn close(actual: f32, expected: f32) {
        assert!((actual - expected).abs() < 0.001, "{actual} != {expected}");
    }

    fn settle(camera: &mut Camera) {
        for _ in 0..180 {
            if !camera.awake() {
                break;
            }
            camera.step(16.0);
        }
        assert!(!camera.awake());
        assert!(!camera.step(16.0));
    }

    #[test]
    fn perspective_scales_discs_and_culls_in_css_pixels() {
        let mut camera = camera();
        let far = camera.project([60.0, 10.0, -400.0], 4.0).unwrap();
        let near = camera.project([60.0, 10.0, 200.0], 4.0).unwrap();
        close(far[0], 430.0);
        close(far[1], 195.0);
        close(far[2], 2.0);
        close(near[0], 520.0);
        close(near[1], 180.0);
        close(near[2], 8.0);
        assert!(0.0 < near[3] && near[3] < far[3] && far[3] < 1.0);
        camera.viewport(800.0, 400.0, 1.0);
        assert_eq!(camera.project([60.0, 10.0, 200.0], 4.0), Some(near));
        assert!(camera.project([-402.0, 0.0, 0.0], 3.0).is_some());
        assert!(camera.project([-404.0, 0.0, 0.0], 3.0).is_none());
        for z in [399.0, 400.0, 410.0, -50000.0] {
            assert!(camera.project([0.0, 0.0, z], 1.0).is_none());
        }
    }

    #[test]
    fn edge_clip_keeps_crossings_and_stroke_but_rejects_misses() {
        let camera = camera();
        let crossing = camera
            .project_edge([-800.0, 0.0, 0.0], [800.0, 0.0, 0.0], 4.0)
            .unwrap();
        close(crossing[0], -2.0);
        close(crossing[2], 802.0);
        let behind = camera
            .project_edge([0.0, 0.0, 500.0], [50.0, 0.0, 0.0], 2.0)
            .unwrap();
        close(behind[0], 801.0);
        close(behind[2], 450.0);
        assert!(
            camera
                .project_edge([-1000.0, 0.0, 0.0], [0.0, 900.0, 0.0], 2.0)
                .is_none()
        );
        assert!(
            camera
                .project_edge([0.0, 0.0, 401.0], [0.0, 0.0, 402.0], 2.0)
                .is_none()
        );
    }

    #[test]
    fn pan_follows_orbited_screen_axes_and_accumulates_before_ticks() {
        let mut camera = camera();
        let center = [10.0, 20.0, 30.0];
        camera.fly_to(center, 2.0, FRAC_PI_2, 0.6, true);
        camera.pan(5.0, 12.0);
        camera.pan(30.0, -2.0);
        settle(&mut camera);
        let [x, y, r, _] = camera.project(center, 1.0).unwrap();
        close(x, 435.0);
        close(y, 210.0);
        close(r, 2.0);
    }

    #[test]
    fn flight_crosses_yaw_seam_by_short_arc_and_settles_at_exact_destination() {
        let mut a = camera();
        let mut b = camera();
        for c in [&mut a, &mut b] {
            c.fly_to([0.0; 3], 0.5, PI - 0.2, 0.0, true);
            assert_eq!(c.lod(), SPATIAL_LOD_MACRO);
            c.fly_to([10.0; 3], 2.0, -PI + 0.2, 0.3, false);
            assert!(c.awake());
            assert!(!c.step(f64::NAN));
        }
        a.step(100.0);
        for _ in 0..10 {
            b.step(10.0);
        }
        assert_eq!(a.matrix(), b.matrix());
        assert_eq!(a.origin(), b.origin());
        assert!(a.matrix()[0] < 0.0);
        assert_eq!(a.lod(), SPATIAL_LOD_MESO);
        settle(&mut a);
        assert!(b.fly_to([10.0; 3], 2.0, -PI + 0.2, 0.3, true));
        assert_eq!(a.matrix(), b.matrix());
        assert_eq!(a.origin(), b.origin());
        assert_eq!(a.lod(), SPATIAL_LOD_MICRO);
        assert!(!b.awake());
    }

    #[test]
    fn invalid_input_and_duplicate_commands_do_not_restart_a_flight() {
        let mut a = camera();
        let mut b = camera();
        for c in [&mut a, &mut b] {
            c.pan(55.0, 30.0);
            c.step(20.0);
        }

        assert!(!a.viewport(0.0, 400.0, 1.0));
        assert!(!a.pan(0.0, f32::NAN));
        assert!(!a.orbit(f32::INFINITY, 0.0));
        assert!(!a.zoom(0.0));
        assert!(!a.zoom(1.0));
        assert!(!a.step(-1.0));

        a.step(80.0);
        b.step(80.0);
        assert_eq!(a.matrix(), b.matrix());
        assert_eq!(a.origin(), b.origin());
        settle(&mut a);
        let [x, y, _, _] = a.project([0.0; 3], 1.0).unwrap();
        close(x, 455.0);
        close(y, 230.0);
    }

    #[test]
    fn slice_is_world_relative_with_symmetric_outer_feather() {
        let mut camera = camera();
        camera.orbit(FRAC_PI_2, 0.0);
        camera.zoom(2.0);
        camera.slice(-1.0, 3.0, 4.0);
        settle(&mut camera);
        for z in [-1.0, 0.0, 3.0] {
            assert_eq!(camera.alpha(z), 1.0);
        }
        for z in [-2.0, 4.0] {
            close(camera.alpha(z), 0.84375);
        }
        assert_eq!(camera.alpha(-5.0), 0.0);
        assert_eq!(camera.alpha(7.0), 0.0);
        camera.slice(-1.0, 3.0, 0.0);
        assert_eq!(camera.alpha(3.0), 1.0);
        assert_eq!(camera.alpha(3.1), 0.0);
        camera.slice(-1.0, f32::INFINITY, 0.0);
        assert_eq!(camera.alpha(-100.0), 1.0);
        camera.slice(-1.0, 3.0, 0.0);
        camera.slice(2.0, 2.0, 0.0);
        assert_eq!(camera.alpha(100.0), 1.0);
    }
}
