use core::f64::consts::{FRAC_PI_2, FRAC_PI_4, LN_2, LOG2_E};

// Camera angles are already wrapped into [-pi, pi]. Fold to ±pi/4 so
// the first omitted Taylor terms are below 2e-10 before rounding to f32.
pub(crate) fn sin_cos(angle: f32) -> (f32, f32) {
    let a = f64::from(angle);
    let quadrant = ((a.abs() + FRAC_PI_4) / FRAC_PI_2) as u8;
    let x = a.abs() - f64::from(quadrant) * FRAC_PI_2;
    let z = -x * x;

    let mut sin = 1.0;
    let mut cos = 1.0;
    for k in (1..=6).rev() {
        let even = f64::from(2 * k);
        sin = 1.0 + z * sin / (even * (even + 1.0));
        cos = 1.0 + z * cos / (even * (even - 1.0));
    }
    sin *= x;

    let (s, c) = match quadrant {
        0 => (sin, cos),
        1 => (cos, -sin),
        _ => (-sin, -cos),
    };
    ((if a.is_sign_negative() { -s } else { s }) as f32, c as f32)
}

// exp(-t) = 2^-n * exp(r), |r| <= ln(2)/2. The scale stays normal in
// f64 for every exponent whose result is representable in f32.
pub(crate) fn decay(exponent: f64) -> f32 {
    if exponent <= -104.0 {
        return 0.0;
    }
    if exponent >= 0.0 {
        return 1.0;
    }

    let n = (0.5 - exponent * LOG2_E) as u64;
    let r = exponent + n as f64 * LN_2;
    let scale = f64::from_bits((1023 - n) << 52);

    let mut polynomial = 1.0;
    for k in (1..=9).rev() {
        polynomial = 1.0 + polynomial * r / k as f64;
    }
    (scale * polynomial) as f32
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn sqrt(x: f64) -> f64 {
    // Stable no_std lacks f64::sqrt. The target's compiler builtin lowers
    // to f64.sqrt without a host import. Its ABI accepts every f64.
    unsafe extern "C" {
        fn sqrt(value: f64) -> f64;
    }
    unsafe { sqrt(x) }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn sqrt(x: f64) -> f64 {
    x.sqrt()
}

#[test]
fn camera_math_matches_reference_across_quadrants_and_underflow() {
    for i in -8192..=8192 {
        let a = (i as f64 * core::f64::consts::PI / 8192.0) as f32;
        let (s, c) = sin_cos(a);
        assert!((s - a.sin()).abs() <= f32::EPSILON);
        assert!((c - a.cos()).abs() <= f32::EPSILON);
        let x = -(8192 + i) as f64 / 128.0;
        assert!(decay(x).to_bits().abs_diff((x.exp() as f32).to_bits()) <= 1);
    }
}
