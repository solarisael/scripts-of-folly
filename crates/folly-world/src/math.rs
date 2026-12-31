use core::f64::consts::{FRAC_PI_2, FRAC_PI_4, LN_2, LOG2_E};

// Camera angles are already wrapped into [-pi, pi]. Fold to ±pi/4 so
// the first omitted Taylor terms are below 2e-10 before rounding to f32.
pub(crate) fn sin_cos(angle: f32) -> (f32, f32) {
    if !angle.is_finite() {
        return (f32::NAN, f32::NAN);
    }

    let a = f64::from(angle);
    let turn = a.abs() % core::f64::consts::TAU;
    let quadrant = ((turn + FRAC_PI_4) / FRAC_PI_2) as u8;
    let x = turn - f64::from(quadrant) * FRAC_PI_2;
    let z = -x * x;

    let mut sin = 1.0;
    let mut cos = 1.0;
    for k in (1..=6).rev() {
        let even = f64::from(2 * k);
        sin = 1.0 + z * sin / (even * (even + 1.0));
        cos = 1.0 + z * cos / (even * (even - 1.0));
    }
    sin *= x;

    let (s, c) = match quadrant & 3 {
        0 => (sin, cos),
        1 => (cos, -sin),
        2 => (-sin, -cos),
        _ => (-cos, sin),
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

pub(crate) fn sqrt(x: f64) -> f64 {
    if x == 0.0 || x == f64::INFINITY || x.is_nan() {
        return x;
    }
    if x < 0.0 {
        return f64::NAN;
    }

    // Normalize subnormals with an exact, even power of two.
    let (normal, shift) = if x.is_subnormal() {
        (x * (1_u64 << 54) as f64, 54)
    } else {
        (x, 0)
    };
    let bits = normal.to_bits();
    let exponent = (bits >> 52) as i32 - 1023 - shift;
    let unit = 1_u64 << 52;
    let mantissa = (unit | (bits & (unit - 1))) << (exponent & 1);

    // Newton iteration on [1, 4) avoids overflow and underflow.
    let value = mantissa as f64 / unit as f64;
    let mut root = 2.0;
    for _ in 0..6 {
        root = (root + value / root) * 0.5;
    }

    // The last Newton step may miss by one ulp. In significand units
    // the midpoint squared is n² + n + 1/4, so a tie is impossible.
    let square = u128::from(mantissa) << 52;
    let mut n = (root * unit as f64) as u128;
    if n * n > square {
        n -= 1;
    }
    if square > n * n + n {
        n += 1;
    }

    let biased = ((exponent >> 1) + 1023) as u64;
    f64::from_bits((biased << 52) + (n as u64 - unit))
}

#[test]
fn roots_match_ieee_rounding_at_exponent_boundaries() {
    for value in [f64::NAN, -1.0, f64::NEG_INFINITY] {
        assert!(sqrt(value).is_nan());
    }
    for value in [0.0, -0.0, f64::INFINITY, f64::MAX, f64::from_bits(1)] {
        assert_eq!(sqrt(value).to_bits(), value.sqrt().to_bits());
    }
    for exponent in 0..2047_u64 {
        for fraction in [0, 1, 3, 1 << 51, 0xabcde12345678, (1 << 52) - 1] {
            let value = f64::from_bits((exponent << 52) | fraction);
            assert_eq!(sqrt(value).to_bits(), value.sqrt().to_bits(), "{value}");
        }
    }
}

#[test]
fn trigonometry_rejects_nonfinite_angles_and_wraps_full_turns() {
    for angle in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        let (s, c) = sin_cos(angle);
        assert!(s.is_nan() && c.is_nan());
    }
    for i in -32..=32 {
        let angle = i as f32 * core::f32::consts::FRAC_PI_4;
        let (s, c) = sin_cos(angle);
        assert!((s - angle.sin()).abs() <= f32::EPSILON);
        assert!((c - angle.cos()).abs() <= f32::EPSILON);
    }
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
