use alloc::vec::Vec;
use crate::{lod::{self, WORLD_LOD_CULLED}, math};

const MAX_CLOCK_MS: f64 = 9_007_199_254_740_991.0;
const MAX_VOICES: usize = 8;
const VOICE_STRIDE: usize = 8;
const DEFAULT_BREATH_MS: f64 = 7200.0;

#[derive(Clone, Copy, Debug)]
struct VoiceProfile {
    region_id: u32,
    base_hz: f32,
    fifth_ratio: f32,
    cutoff_hz: f32,
    warmth: f32,
    gain_cap: f32,
}

pub struct State {
    profiles: Vec<VoiceProfile>,
    master_gain: f32,
    breath_period_ms: f64,
    pub voice_ids: [u32; MAX_VOICES],
    pub voice_buf: [f32; MAX_VOICES * VOICE_STRIDE],
    pub voice_count: u32,
}

fn valid_clock(now: f64) -> bool {
    now.is_finite() && (0.0..=MAX_CLOCK_MS).contains(&now)
}

impl State {
    pub fn new() -> Self {
        Self {
            profiles: Vec::new(),
            master_gain: 0.14,
            breath_period_ms: DEFAULT_BREATH_MS,
            voice_ids: [0; MAX_VOICES],
            voice_buf: [0.0; MAX_VOICES * VOICE_STRIDE],
            voice_count: 0,
        }
    }

    pub fn set_master(&mut self, gain: f32, breath_period_ms: f64) {
        if gain.is_finite() {
            self.master_gain = gain.clamp(0.0, 0.5);
        }
        if breath_period_ms.is_finite() && breath_period_ms >= 500.0 {
            self.breath_period_ms = breath_period_ms.min(60_000.0);
        }
    }

    pub fn set_region(
        &mut self,
        region_id: u32,
        base_hz: f32,
        fifth_ratio: f32,
        cutoff_hz: f32,
        warmth: f32,
        gain_cap: f32,
    ) -> bool {
        if region_id == 0
            || !base_hz.is_finite() || !(32.0..=1200.0).contains(&base_hz)
            || !fifth_ratio.is_finite() || !(1.0..=3.0).contains(&fifth_ratio)
            || !cutoff_hz.is_finite() || !(80.0..=8000.0).contains(&cutoff_hz)
            || !warmth.is_finite() || !(0.0..=1.0).contains(&warmth)
            || !gain_cap.is_finite() || !(0.0..=1.0).contains(&gain_cap)
        {
            return false;
        }

        if let Some(p) = self.profiles.iter_mut().find(|p| p.region_id == region_id) {
            p.base_hz = base_hz;
            p.fifth_ratio = fifth_ratio;
            p.cutoff_hz = cutoff_hz;
            p.warmth = warmth;
            p.gain_cap = gain_cap;
            return true;
        }
        if self.profiles.len() >= 256 {
            return false;
        }
        self.profiles.push(VoiceProfile {
            region_id,
            base_hz,
            fifth_ratio,
            cutoff_hz,
            warmth,
            gain_cap,
        });
        true
    }

    pub fn remove_region(&mut self, region_id: u32) {
        if let Some(i) = self.profiles.iter().position(|p| p.region_id == region_id) {
            self.profiles.swap_remove(i);
        }
    }

    pub fn mix(&mut self, world: &lod::State, now_ms: f64, reduced_motion: bool) -> u32 {
        self.voice_ids = [0; MAX_VOICES];
        self.voice_buf = [0.0; MAX_VOICES * VOICE_STRIDE];
        self.voice_count = 0;
        if self.master_gain <= 0.0 || !valid_clock(now_ms) {
            return 0;
        }

        let breath = if reduced_motion {
            0.5_f32
        } else {
            let phase = ((now_ms % self.breath_period_ms) / self.breath_period_ms) * core::f64::consts::TAU;
            0.5 + 0.5 * math::sin_cos(phase as f32).0
        };

        let mut candidates: Vec<(u32, [f32; VOICE_STRIDE])> = Vec::new();
        for profile in &self.profiles {
            let Some(region) = world.regions.iter().find(|r| r.id == profile.region_id) else {
                continue;
            };
            if region.lod >= WORLD_LOD_CULLED || profile.gain_cap <= 0.0 {
                continue;
            }

            let t = if region.lod2_dist > 0.0 && region.distance.is_finite() {
                1.0 - (region.distance / region.lod2_dist).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let prox = t * t * (3.0 - 2.0 * t);
            let lod_weight = match region.lod {
                lod::WORLD_LOD_ACTIVE => 1.0_f32,
                lod::WORLD_LOD_ADJACENT => 0.45_f32,
                lod::WORLD_LOD_LANDMARK => 0.14_f32,
                _ => 0.0_f32,
            };
            let gain = self.master_gain * profile.gain_cap * lod_weight * (0.25 + 0.75 * prox);
            if !gain.is_finite() || gain <= 1e-4 {
                continue;
            }

            // Stereo pan in f64 so large finite f32 coordinates can never overflow to NaN.
            let dx = f64::from(region.center[0]) - f64::from(world.pos[0]);
            let dy = f64::from(region.center[1]) - f64::from(world.pos[1]);
            let dz = f64::from(region.center[2]) - f64::from(world.pos[2]);
            let len = math::sqrt(dx * dx + dy * dy + dz * dz);
            let raw_pan = if len.is_finite() && len > 1e-9 {
                (dx * f64::from(world.right[0])
                    + dy * f64::from(world.right[1])
                    + dz * f64::from(world.right[2]))
                    / len
            } else {
                0.0
            };
            let pan = if raw_pan.is_finite() { (raw_pan as f32).clamp(-1.0, 1.0) } else { 0.0 };

            let cutoff_mod = if reduced_motion { 1.0 } else { 0.78 + 0.44 * breath };
            let cutoff = (profile.cutoff_hz * cutoff_mod * (0.45 + 0.55 * lod_weight)).clamp(80.0, 8000.0);

            candidates.push((
                profile.region_id,
                [
                    0.0,
                    gain,
                    pan,
                    profile.base_hz,
                    profile.base_hz * profile.fifth_ratio,
                    cutoff,
                    profile.warmth,
                    breath,
                ],
            ));
        }

        // Lossless deterministic sort: highest gain first, lowest exact u32 region_id on tie.
        candidates.sort_by(|a, b| b.1[1].total_cmp(&a.1[1]).then_with(|| a.0.cmp(&b.0)));
        let count = candidates.len().min(MAX_VOICES);
        for (i, (id, voice)) in candidates.into_iter().take(count).enumerate() {
            self.voice_ids[i] = id;
            let base = i * VOICE_STRIDE;
            self.voice_buf[base..base + VOICE_STRIDE].copy_from_slice(&voice);
        }
        self.voice_count = count as u32;
        self.voice_count
    }
}
