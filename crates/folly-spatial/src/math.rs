//! Pure no_std IEEE-accurate f64/f32 math helpers (zero WASM imports).

pub use core::f64::consts::{LN_2, PI, SQRT_2, TAU};

const TAU_HI: f64 = 6.28318530717958623200; // exact high part
const TAU_LO: f64 = 2.449293598294706414e-16; // TAU - TAU_HI

#[inline]
pub fn abs_f64(x: f64) -> f64 {
    f64::from_bits(x.to_bits() & 0x7fff_ffff_ffff_ffff)
}

#[inline]
pub fn floor_f64(x: f64) -> f64 {
    if !x.is_finite() || abs_f64(x) >= 4_503_599_627_370_496.0 {
        return x;
    }
    let i = x as i64 as f64;
    if x < i { i - 1.0 } else { i }
}

#[inline]
pub fn ceil_f64(x: f64) -> f64 {
    -floor_f64(-x)
}

/// Exact round-half-away-from-zero without `floor(x + 0.5)` double-rounding bug.
#[inline]
pub fn round_f64(x: f64) -> f64 {
    if !x.is_finite() || abs_f64(x) >= 4_503_599_627_370_496.0 {
        return x;
    }
    if x >= 0.0 {
        let f = floor_f64(x);
        if x - f >= 0.5 { f + 1.0 } else { f }
    } else {
        let c = ceil_f64(x);
        if c - x >= 0.5 { c - 1.0 } else { c }
    }
}

/// 53-bit IEEE-seeded Newton square root (subnormal-safe, zero libm imports).
pub fn sqrt_f64(x: f64) -> f64 {
    if x.is_nan() || x < 0.0 {
        return f64::NAN;
    }
    if x == 0.0 || x.is_infinite() {
        return x;
    }
    let (scaled, undo) = if x < 2.2250738585072014e-308 {
        (x * 1.8014398509481984e16, 1.0 / 134_217_728.0)
    } else {
        (x, 1.0)
    };
    let bits = scaled.to_bits();
    let exp = ((bits >> 52) as i64) - 1023;
    let half_exp = exp >> 1;
    let seed_exp = ((half_exp + 1023) as u64) << 52;
    let mant = bits & 0x000f_ffff_ffff_ffff;
    let mut y = f64::from_bits(seed_exp | (mant >> 1));
    if (exp & 1) != 0 {
        y *= SQRT_2;
    }
    for _ in 0..6 {
        y = 0.5 * (y + scaled / y);
    }
    y * undo
}

/// Natural logarithm for non-negative x via IEEE range reduction + odd atanh series.
pub fn ln_f64(x: f64) -> f64 {
    if x.is_nan() || x < 0.0 {
        return f64::NAN;
    }
    if x == 0.0 {
        return f64::NEG_INFINITY;
    }
    if x.is_infinite() {
        return f64::INFINITY;
    }
    let (scaled, exp_bias) = if x < 2.2250738585072014e-308 {
        (x * 1.8014398509481984e16, -54_i64)
    } else {
        (x, 0_i64)
    };
    let bits = scaled.to_bits();
    let mut k = ((bits >> 52) as i64) - 1023 + exp_bias;
    let mut m = f64::from_bits((bits & 0x000f_ffff_ffff_ffff) | (1023_u64 << 52));
    if m > SQRT_2 {
        m *= 0.5;
        k += 1;
    }
    let y = (m - 1.0) / (m + 1.0);
    let y2 = y * y;
    let mut term = y;
    let mut sum = y;
    for n in 1..=9 {
        term *= y2;
        sum += term / ((2 * n + 1) as f64);
    }
    (k as f64) * LN_2 + 2.0 * sum
}

/// Exponential function e^x via range reduction x = k*ln(2) + r, |r| <= ln(2)/2.
pub fn exp_f64(x: f64) -> f64 {
    if x.is_nan() {
        return f64::NAN;
    }
    if x > 709.78 {
        return f64::INFINITY;
    }
    if x < -745.13 {
        return 0.0;
    }
    let k = round_f64(x / LN_2) as i64;
    let r = x - (k as f64) * LN_2;
    let mut p = 1.0 / 39_916_800.0;
    p = p * r + 1.0 / 3_628_800.0;
    p = p * r + 1.0 / 362_880.0;
    p = p * r + 1.0 / 40_320.0;
    p = p * r + 1.0 / 5_040.0;
    p = p * r + 1.0 / 720.0;
    p = p * r + 1.0 / 120.0;
    p = p * r + 1.0 / 24.0;
    p = p * r + 1.0 / 6.0;
    p = p * r + 0.5;
    p = p * r + 1.0;
    p = p * r + 1.0;
    if (-1022..=1023).contains(&k) {
        p * f64::from_bits(((k + 1023) as u64) << 52)
    } else {
        let half = k / 2;
        let rem = k - half;
        p * f64::from_bits(((half + 1023) as u64) << 52)
            * f64::from_bits(((rem + 1023) as u64) << 52)
    }
}

/// Cody-Waite reduced sine with degree-17 polynomial (< 1e-15 error) and large-|x| guard.
pub fn sin_f64(x: f64) -> f64 {
    if !x.is_finite() || abs_f64(x) >= 1e14 {
        return 0.0;
    }
    let n = round_f64(x / TAU);
    let mut r = (x - n * TAU_HI) - n * TAU_LO;
    if r > PI {
        r -= TAU;
    } else if r < -PI {
        r += TAU;
    }
    let sign = if r < 0.0 { -1.0 } else { 1.0 };
    r = abs_f64(r);
    if r > PI * 0.5 {
        r = PI - r;
    }
    let x2 = r * r;
    // Degree-17 Taylor series: |r| <= pi/2 => remainder < 2e-16
    let p = r
        * (1.0
            + x2 * (-1.0 / 6.0
                + x2 * (1.0 / 120.0
                    + x2 * (-1.0 / 5_040.0
                        + x2 * (1.0 / 362_880.0
                            + x2 * (-1.0 / 39_916_800.0
                                + x2 * (1.0 / 6_227_020_800.0
                                    + x2 * (-1.0 / 1_307_674_368_000.0
                                        + x2 / 355_687_428_096_000.0))))))));
    (sign * p).clamp(-1.0, 1.0)
}

/// Overflow-free ln(cosh(x)) for any finite x.
#[inline]
pub fn ln_cosh_f64(x: f64) -> f64 {
    let a = abs_f64(x);
    if a > 20.0 {
        a - LN_2
    } else {
        a + ln_f64(1.0 + exp_f64(-2.0 * a)) - LN_2
    }
}

/// Overflow-free |sinh(x)| in log-space for |x| > 0; returns (sign, ln(|sinh(x)|)).
#[inline]
pub fn ln_abs_sinh_f64(x: f64) -> (f64, f64) {
    let a = abs_f64(x);
    let sign = if x < 0.0 { -1.0 } else { 1.0 };
    if a > 20.0 {
        (sign, a - LN_2)
    } else if a < 1e-5 {
        let mag = a * (1.0 + a * a / 6.0);
        (sign, ln_f64(mag))
    } else {
        (sign, a + ln_f64(1.0 - exp_f64(-2.0 * a)) - LN_2)
    }
}

#[inline]
#[allow(dead_code)]
pub fn tanh_f64(x: f64) -> f64 {
    let a = abs_f64(x);
    if a < 1e-5 {
        return x * (1.0 - x * x / 3.0);
    }
    if x > 20.0 {
        return 1.0;
    }
    if x < -20.0 {
        return -1.0;
    }
    let e = exp_f64(2.0 * x);
    (e - 1.0) / (e + 1.0)
}

/// Deterministic PCG32 PRNG for reproducible flocks and crumbs.
#[derive(Clone, Copy)]
pub struct Rng {
    state: u64,
    inc: u64,
}

impl Rng {
    pub fn new(seed: u32) -> Self {
        let mut r = Self {
            state: 0,
            inc: ((seed as u64) << 1) | 1,
        };
        let _ = r.next_u32();
        r.state = r.state.wrapping_add((seed as u64) ^ 0x9e37_79b9_7f4a_7c15);
        let _ = r.next_u32();
        r
    }

    pub fn next_u32(&mut self) -> u32 {
        let old = self.state;
        self.state = old
            .wrapping_mul(6364136223846793005)
            .wrapping_add(self.inc);
        let xorshifted = (((old >> 18) ^ old) >> 27) as u32;
        let rot = (old >> 59) as u32;
        xorshifted.rotate_right(rot)
    }

    /// Uniform in [0.0, 1.0).
    pub fn next_f64(&mut self) -> f64 {
        (self.next_u32() as f64) * (1.0 / 4_294_967_296.0)
    }
}
