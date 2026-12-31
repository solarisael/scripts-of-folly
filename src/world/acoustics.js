// Thin WebAudio host for Rust spatial ambient resonance (crates/folly-world/src/acoustics.rs).
// Strictly opt-in via user gesture unlock(); zero autoplay warnings, zombie-free voice retirement.
const VOICE_STRIDE = 8;
const RETIRE_AFTER_SEC = 1.1;

const clamp_finite = (v, lo, hi, fallback) =>
  (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback);

function stop_and_disconnect(node) {
  try { node.osc1.stop(); } catch {}
  try { node.osc2.stop(); } catch {}
  for (const part of [node.osc1, node.osc2, node.harm_gain, node.filter, node.panner, node.gain]) {
    try { part?.disconnect(); } catch {}
  }
}

function make_voice(ctx, master, init) {
  const osc1 = ctx.createOscillator();
  const osc2 = ctx.createOscillator();
  const filter = ctx.createBiquadFilter();
  const panner = typeof ctx.createStereoPanner === "function" ? ctx.createStereoPanner() : null;
  const gain = ctx.createGain();
  const harm_gain = ctx.createGain();
  const t = clamp_finite(ctx.currentTime, 0, 1e12, 0);

  osc1.type = "sine";
  osc2.type = "triangle";
  filter.type = "lowpass";
  filter.Q.value = 0.7;

  // Initialize exact target pitch/filter/pan at entry so new voices never glide from 440Hz.
  osc1.frequency.setValueAtTime(init.base_hz, t);
  osc2.frequency.setValueAtTime(init.harmonic_hz, t);
  filter.frequency.setValueAtTime(init.cutoff_hz, t);
  harm_gain.gain.setValueAtTime(init.harm_gain, t);
  gain.gain.setValueAtTime(0, t);
  panner?.pan.setValueAtTime(init.pan, t);

  osc1.connect(filter);
  osc2.connect(harm_gain);
  harm_gain.connect(filter);

  if (panner) {
    filter.connect(panner);
    panner.connect(gain);
  } else {
    filter.connect(gain);
  }
  gain.connect(master);

  osc1.start();
  osc2.start();

  return { osc1, osc2, filter, panner, gain, harm_gain, fade_start: null };
}

export function create_spatial_acoustics(world_api, opts = {}) {
  const Ctor = Object.hasOwn(opts, "AudioContext")
    ? opts.AudioContext
    : (globalThis.AudioContext ?? globalThis.webkitAudioContext);
  let ctx = null;
  let master = null;
  let muted = false;
  let disposed = false;
  const voices = new Map();

  function unlock() {
    if (disposed) return false;

    if (ctx) {
      if (ctx.state === "closed") {
        for (const node of voices.values()) stop_and_disconnect(node);
        voices.clear();
        try { master?.disconnect(); } catch {}
        ctx = null;
        master = null;
      } else {
        if (ctx.state !== "running") {
          try { Promise.resolve(ctx.resume?.()).catch(() => {}); } catch {}
        }
        return true;
      }
    }

    if (typeof Ctor !== "function") return false;

    let created = null;
    try {
      created = new Ctor();
      const gain = created.createGain();
      gain.gain.value = muted ? 0 : 1;
      gain.connect(created.destination);
      ctx = created;
      master = gain;
      if (ctx.state !== "running") Promise.resolve(ctx.resume?.()).catch(() => {});
      return true;
    } catch {
      if (created) {
        try { Promise.resolve(created.close?.()).catch(() => {}); } catch {}
      }
      ctx = null;
      master = null;
      return false;
    }
  }

  function apply_voices(mix_list) {
    if (disposed || !ctx || !master || ctx.state === "closed") return;

    const active_ids = new Set();
    const running = ctx.state === "running";
    const t = clamp_finite(ctx.currentTime, 0, 1e12, 0);
    const max_hz = Math.min(20000, clamp_finite(ctx.sampleRate, 8000, 192000, 48000) * 0.48);

    for (const voice of mix_list) {
      active_ids.add(voice.region_id);
      if (!running) continue;

      const base_hz = clamp_finite(voice.base_hz, 20, max_hz, 110);
      const harmonic_hz = clamp_finite(voice.harmonic_hz, 20, max_hz, Math.min(max_hz, base_hz * 1.5));
      const cutoff_hz = clamp_finite(voice.cutoff_hz, 40, max_hz, 640);
      const warmth = clamp_finite(voice.warmth, 0, 1, 0.5);
      const harm_gain = 0.15 + 0.3 * warmth;
      const gain = clamp_finite(voice.gain, 0, 1, 0);
      const pan = clamp_finite(voice.pan, -1, 1, 0);

      let node = voices.get(voice.region_id);
      if (!node) {
        node = make_voice(ctx, master, { base_hz, harmonic_hz, cutoff_hz, harm_gain, pan });
        voices.set(voice.region_id, node);
      } else {
        node.fade_start = null;
        node.osc1.frequency.setTargetAtTime(base_hz, t, 0.08);
        node.osc2.frequency.setTargetAtTime(harmonic_hz, t, 0.08);
        node.filter.frequency.setTargetAtTime(cutoff_hz, t, 0.12);
        node.harm_gain.gain.setTargetAtTime(harm_gain, t, 0.12);
        node.panner?.pan.setTargetAtTime(pan, t, 0.08);
      }
      // Mute exclusively via master gain so unmuting resumes immediately without waiting for step().
      node.gain.gain.setTargetAtTime(gain, t, 0.15);
    }

    for (const [id, node] of voices) {
      if (active_ids.has(id)) continue;

      if (node.fade_start === null) {
        node.fade_start = t;
        node.gain.gain.setTargetAtTime(0, t, 0.18);
      } else if (t - node.fade_start >= RETIRE_AFTER_SEC) {
        stop_and_disconnect(node);
        voices.delete(id);
      }
    }
  }

  function step(now_ms, reduced_motion = false) {
    if (disposed || !Number.isFinite(now_ms) || now_ms < 0) return [];

    const count = world_api.mix_acoustics(now_ms, Boolean(reduced_motion));
    const list = world_api.read_acoustics(count);

    apply_voices(list);
    return list;
  }

  function set_muted(value) {
    muted = Boolean(value);
    if (ctx && master && ctx.state !== "closed") {
      const t = clamp_finite(ctx.currentTime, 0, 1e12, 0);
      master.gain.setTargetAtTime(muted ? 0 : 1, t, 0.08);
    }
  }

  function dispose() {
    if (disposed) return;

    disposed = true;

    for (const node of voices.values()) stop_and_disconnect(node);
    voices.clear();

    try { master?.disconnect(); } catch {}
    if (ctx && ctx.state !== "closed") {
      try { Promise.resolve(ctx.close?.()).catch(() => {}); } catch {}
    }
    ctx = null;
    master = null;
  }

  return {
    unlock,
    step,
    set_muted,
    dispose,
    get unlocked() { return Boolean(ctx && ctx.state === "running"); },
    get muted() { return muted; },
    get active_voice_nodes() { return voices.size; },
    get voice_stride() { return VOICE_STRIDE; },
  };
}
