// Thin WebAudio host for Rust spatial ambient resonance (crates/folly-world/src/acoustics.rs).
// Strictly opt-in via user gesture unlock(); zero autoplay warnings, smooth anti-click ramps.
const VOICE_STRIDE = 8;

function make_voice(ctx, master) {
  const osc1 = ctx.createOscillator();
  const osc2 = ctx.createOscillator();
  const filter = ctx.createBiquadFilter();
  const panner = typeof ctx.createStereoPanner === "function" ? ctx.createStereoPanner() : null;
  const gain = ctx.createGain();
  const harm_gain = ctx.createGain();

  osc1.type = "sine";
  osc2.type = "triangle";
  filter.type = "lowpass";
  filter.Q.value = 0.7;
  gain.gain.value = 0;
  harm_gain.gain.value = 0.28;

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

  return { osc1, osc2, filter, panner, gain, harm_gain };
}

export function create_spatial_acoustics(world_api, { AudioContext: Ctor = globalThis.AudioContext ?? globalThis.webkitAudioContext } = {}) {
  let ctx = null;
  let master = null;
  let muted = false;
  let disposed = false;
  const voices = new Map();

  function unlock() {
    if (disposed || ctx || typeof Ctor !== "function") return Boolean(ctx);

    try {
      ctx = new Ctor();
      master = ctx.createGain();
      master.gain.value = muted ? 0 : 1;
      master.connect(ctx.destination);
      if (ctx.state === "suspended") ctx.resume?.().catch(() => {});
      return true;
    } catch {
      ctx = null;
      master = null;
      return false;
    }
  }

  function apply_voices(mix_list) {
    if (disposed) return;

    const active_ids = new Set();

    for (const voice of mix_list) {
      active_ids.add(voice.region_id);

      if (!ctx || !master || ctx.state !== "running") continue;

      let node = voices.get(voice.region_id);

      if (!node) {
        node = make_voice(ctx, master);
        voices.set(voice.region_id, node);
      }

      const t = ctx.currentTime;
      node.osc1.frequency.setTargetAtTime(voice.base_hz, t, 0.08);
      node.osc2.frequency.setTargetAtTime(voice.harmonic_hz, t, 0.08);
      node.filter.frequency.setTargetAtTime(voice.cutoff_hz, t, 0.12);
      node.harm_gain.gain.setTargetAtTime(0.15 + 0.3 * voice.warmth, t, 0.12);
      node.gain.gain.setTargetAtTime(muted ? 0 : voice.gain, t, 0.15);
      node.panner?.pan.setTargetAtTime(voice.pan, t, 0.08);
    }

    if (!ctx) return;

    const t = ctx.currentTime;

    for (const [id, node] of voices) {
      if (!active_ids.has(id)) node.gain.gain.setTargetAtTime(0, t, 0.18);
    }
  }

  function step(now_ms, reduced_motion = false) {
    if (disposed) return [];

    const count = world_api.mix_acoustics(now_ms, Boolean(reduced_motion));
    const list = world_api.read_acoustics(count);

    apply_voices(list);
    return list;
  }

  function set_muted(value) {
    muted = Boolean(value);
    if (ctx && master) master.gain.setTargetAtTime(muted ? 0 : 1, ctx.currentTime, 0.08);
  }

  function dispose() {
    if (disposed) return;

    disposed = true;

    for (const node of voices.values()) {
      try { node.osc1.stop(); node.osc2.stop(); } catch {}
      try { node.gain.disconnect(); } catch {}
    }

    voices.clear();

    try { ctx?.close?.(); } catch {}
    ctx = null;
    master = null;
  }

  return {
    unlock,
    step,
    set_muted,
    dispose,
    get unlocked() { return Boolean(ctx); },
    get muted() { return muted; },
    get voice_stride() { return VOICE_STRIDE; },
  };
}
