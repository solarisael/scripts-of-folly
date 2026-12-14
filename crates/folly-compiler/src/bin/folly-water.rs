use std::array;
use std::env;
use std::fs::File;
use std::io::{self, BufWriter, Write};
use std::path::Path;
use std::process::ExitCode;

const TILE: usize = 64;
const VARIANTS: usize = 8;
const FRAMES: usize = 32;
const ROW_BYTES: usize = TILE * VARIANTS * 4;
const TILE_EM: f32 = 5.0;
const RING_WIDTH: f32 = 0.38;

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);

    let Some(path) = args.next().filter(|_| args.next().is_none()) else {
        eprintln!("usage: folly-water OUTPUT_PATH");
        return ExitCode::FAILURE;
    };

    let path = Path::new(&path);

    match File::create(path).and_then(|file| write_bank(BufWriter::new(file))) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("folly-water: {}: {error}", path.display());
            ExitCode::FAILURE
        }
    }
}

fn write_bank(mut output: impl Write) -> io::Result<()> {
    let water: [Water; VARIANTS] = array::from_fn(Water::new);
    let mut row = [0; ROW_BYTES];

    // Frames are equally spaced across one 3.6-second loop, without a duplicate endpoint.
    for frame in 0..FRAMES {
        let turn = frame as f32 / FRAMES as f32;
        let surfaces = water.each_ref().map(|water| water.frame(turn));
        for y in 0..TILE {
            render_row(&surfaces, y, &mut row);
            output.write_all(&row)?;
        }
    }

    output.flush()
}

fn render_row(surfaces: &[Frame<'_>; VARIANTS], y: usize, row: &mut [u8; ROW_BYTES]) {
    let y = tile_coord(y);
    for (tile, surface) in row.chunks_exact_mut(TILE * 4).zip(surfaces) {
        for (x, pixel) in tile.chunks_exact_mut(4).enumerate() {
            pixel.copy_from_slice(&surface.pixel(tile_coord(x), y));
        }
    }
}

fn tile_coord(texel: usize) -> f32 {
    let end = TILE - 1;
    // The last texel repeats the first; consumers interpolate across 63 intervals.
    (texel % end) as f32 / end as f32
}

struct Water {
    drift: Grid<8, 2>,
    light: Grid<16, 1>,
    phase: f32,
    drops: [Drop; 2],
}

impl Water {
    fn new(variant: usize) -> Self {
        let mut seed = Seed(0xa529_847b ^ (variant as u32).wrapping_mul(0x85eb_ca6b));
        let phase = seed.unit();

        Self {
            drift: Grid::new(&mut seed),
            light: Grid::new(&mut seed),
            phase,
            drops: [
                Drop {
                    center: [seed.unit(), seed.unit()],
                    phase,
                },
                Drop {
                    center: [seed.unit(), seed.unit()],
                    phase: phase + 0.43 + 0.14 * seed.unit(),
                },
            ],
        }
    }

    fn frame(&self, turn: f32) -> Frame<'_> {
        let sway = orbit(turn + self.phase);
        let cross = orbit(turn + self.phase + 0.25);

        Frame {
            water: self,
            drift: [0.085 * sway, 0.065 * cross],
            light: [-0.13 * cross, -0.10 * sway],
            rings: self.drops.map(|drop| drop.ring(turn)),
        }
    }
}

struct Frame<'a> {
    water: &'a Water,
    drift: [f32; 2],
    light: [f32; 2],
    rings: [Ring; 2],
}

impl Frame<'_> {
    fn pixel(&self, x: f32, y: f32) -> [u8; 4] {
        let [sway, cross] = self
            .water
            .drift
            .sample(x + self.drift[0], y + self.drift[1]);
        let [light] = self.water.light.sample(
            x + self.light[0] + 0.09 * sway,
            y + self.light[1] + 0.09 * cross,
        );

        let mut dx = 0.68 * (sway - 0.5);
        let mut dy = 0.68 * (cross - 0.5);
        let mut crest: f32 = 0.0;

        for ring in &self.rings {
            let [rx, ry, peak] = ring.sample(x, y);
            dx += rx;
            dy += ry;
            crest = crest.max(peak);
        }

        [
            unorm(0.5 + 0.5 * dx),
            unorm(0.5 + 0.5 * dy),
            unorm(threshold(light, 0.70, 0.98)),
            unorm(crest),
        ]
    }
}

#[derive(Clone, Copy)]
struct Drop {
    center: [f32; 2],
    phase: f32,
}

impl Drop {
    fn ring(self, turn: f32) -> Ring {
        let age = turn + self.phase;
        let age = age - age.floor();
        let rest = (1.0 - age / 0.82).max(0.0);
        let radius = 0.12 + 1.95 * (1.0 - rest * rest);
        let inner = (radius - RING_WIDTH).max(0.0);
        let outer = radius + RING_WIDTH;

        Ring {
            center: self.center,
            radius,
            inner_sq: inner * inner,
            outer_sq: outer * outer,
            fade: threshold(age, 0.0, 0.07) * rest * rest,
        }
    }
}

struct Ring {
    center: [f32; 2],
    radius: f32,
    inner_sq: f32,
    outer_sq: f32,
    fade: f32,
}

impl Ring {
    fn sample(&self, x: f32, y: f32) -> [f32; 3] {
        if self.fade == 0.0 {
            return [0.0; 3];
        }

        let dx = wrapped_offset(x - self.center[0]);
        let dy = wrapped_offset(y - self.center[1]);
        let distance_sq = dx * dx + dy * dy;

        if distance_sq < self.inner_sq || distance_sq >= self.outer_sq {
            return [0.0; 3];
        }

        let distance = distance_sq.sqrt();
        let band = (distance - self.radius) / RING_WIDTH;
        // Compact crest/trough: it dies before the torus's half-tile fold.
        let body = (1.0 - band * band).max(0.0);
        let wave = 4.2 * band * body * body * body;
        let push = 0.72 * wave * self.fade / distance.max(0.12);

        [
            dx * push,
            dy * push,
            threshold(wave.abs(), 0.52, 0.92) * self.fade,
        ]
    }
}

fn wrapped_offset(delta: f32) -> f32 {
    (delta - (delta + 0.5).floor()) * TILE_EM
}

struct Grid<const N: usize, const C: usize>([[[f32; C]; N]; N]);

impl<const N: usize, const C: usize> Grid<N, C> {
    fn new(seed: &mut Seed) -> Self {
        Self(array::from_fn(|_| {
            array::from_fn(|_| array::from_fn(|_| seed.unit()))
        }))
    }

    fn sample(&self, x: f32, y: f32) -> [f32; C] {
        let (x0, x1, tx) = grid_axis::<N>(x);
        let (y0, y1, ty) = grid_axis::<N>(y);

        array::from_fn(|c| {
            let top = lerp(self.0[y0][x0][c], self.0[y0][x1][c], tx);
            let bottom = lerp(self.0[y1][x0][c], self.0[y1][x1][c], tx);

            lerp(top, bottom, ty)
        })
    }
}

fn grid_axis<const N: usize>(position: f32) -> (usize, usize, f32) {
    let position = position * N as f32;
    let cell = position.floor();
    let index = (cell as i32).rem_euclid(N as i32) as usize;

    (index, (index + 1) % N, ease(position - cell))
}

struct Seed(u32);

impl Seed {
    fn unit(&mut self) -> f32 {
        self.0 = self.0.wrapping_add(0x9e37_79b9);
        let mut bits = self.0;
        bits = (bits ^ (bits >> 16)).wrapping_mul(0x21f0_aaad);
        bits = (bits ^ (bits >> 15)).wrapping_mul(0x735a_2d97);

        ((bits ^ (bits >> 15)) >> 8) as f32 / (1u32 << 24) as f32
    }
}

fn orbit(turn: f32) -> f32 {
    // A rounded triangle wave has zero slope where the direction reverses.
    let triangle = 1.0 - 4.0 * (turn - turn.floor() - 0.5).abs();

    triangle * (1.5 - 0.5 * triangle * triangle)
}

fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

fn ease(t: f32) -> f32 {
    t * t * (3.0 - 2.0 * t)
}

fn threshold(value: f32, low: f32, high: f32) -> f32 {
    ease(((value - low) / (high - low)).clamp(0.0, 1.0))
}

fn unorm(value: f32) -> u8 {
    (255.0 * value.clamp(0.0, 1.0)).round() as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn motion_crosses_the_time_seam_without_a_jump() {
        for variant in 0..VARIANTS {
            let water = Water::new(variant);
            let before = water.frame(1.0 - 0.00001);
            let after = water.frame(0.00001);

            for y in (0..TILE).step_by(7) {
                for x in (0..TILE).step_by(9) {
                    let (x, y) = (tile_coord(x), tile_coord(y));

                    for (a, b) in before.pixel(x, y).into_iter().zip(after.pixel(x, y)) {
                        assert!(
                            a.abs_diff(b) <= 2,
                            "time seam at ({x}, {y}), variant {variant}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn tile_edges_repeat_byte_for_byte() {
        let water: [Water; VARIANTS] = array::from_fn(Water::new);
        let surfaces = water.each_ref().map(|water| water.frame(0.375));
        let mut first = [0; ROW_BYTES];
        let mut row = [0; ROW_BYTES];
        render_row(&surfaces, 0, &mut first);

        for y in 0..TILE {
            render_row(&surfaces, y, &mut row);
            for tile in row.chunks_exact(TILE * 4) {
                assert_eq!(tile[..4], tile[(TILE - 1) * 4..]);
            }
        }

        assert_eq!(first, row);
    }

    #[test]
    fn all_variant_columns_differ() {
        let water: [Water; VARIANTS] = array::from_fn(Water::new);
        let surfaces = water.each_ref().map(|water| water.frame(0.25));
        let mut row = [0; ROW_BYTES];
        render_row(&surfaces, TILE / 2, &mut row);

        for (i, tile) in row.chunks_exact(TILE * 4).enumerate() {
            for other in row.chunks_exact(TILE * 4).take(i) {
                assert_ne!(tile, other);
            }
        }
    }
}
