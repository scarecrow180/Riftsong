// Procedural score engine.
//
// A lookahead scheduler steps a 16th-note grid. Each equipped item owns a
// "layer" (weapon = lead motif, armor = bass + pad, skill = arp). Layers are
// generated in items.js and scheduled here, so swapping an item rewrites the
// song live. Rarity shows up as note density, harmonic colour and FX send.

import { barChord, scaleMidi, snapToChord, midiToFreq, currentStyle, KEY_ROOT } from './theory.js';
import { mulberry32, pick } from './rng.js';

const VOICES = {
  saw:    { wave: 'sawtooth', gain: 0.040, attack: 0.020, decay: 0.15, sustain: 0.50, release: 0.15, cutoff: 1400, q: 3, detune: 10, delay: 0.05, reverb: 0.10, vibrato: 0 },
  sub:    { wave: 'triangle', gain: 0.140, attack: 0.005, decay: 0.12, sustain: 0.60, release: 0.08, cutoff: 900,  q: 1, detune: 0,  delay: 0.00, reverb: 0.00, vibrato: 0 },
  arp:    { wave: 'triangle', gain: 0.045, attack: 0.002, decay: 0.09, sustain: 0.10, release: 0.06, cutoff: 4000, q: 2, detune: 2,  delay: 0.22, reverb: 0.20, vibrato: 0 },

  // ---- EDM instrumentation (frequency roles + synthesis) ----
  reese:    { wave: 'sawtooth', gain: 0.050, attack: 0.010, decay: 0.15, sustain: 0.60, release: 0.12, cutoff: 1400, q: 2, detune: 22, oscCount: 3, drive: 0.6, role: 'bass', sub: 0, reverb: 0.04, delay: 0 },
  growl:    { wave: 'sawtooth', gain: 0.050, attack: 0.005, decay: 0.12, sustain: 0.50, release: 0.10, cutoff: 1200, q: 4, detune: 14, oscCount: 2, fm: 1.2, fmRatio: 1.5, wobble: 4, drive: 0.85, sub: 0, role: 'bass', sweep: 0.3, reverb: 0.04, delay: 0 },
  hoover:   { wave: 'sawtooth', gain: 0.050, attack: 0.004, decay: 0.12, sustain: 0.50, release: 0.10, cutoff: 1800, q: 3, detune: 24, oscCount: 3, sweep: 1, fm: 0.5, fmRatio: 1, drive: 0.7, role: 'lead', reverb: 0.14, delay: 0.12 },
  supersaw: { wave: 'sawtooth', gain: 0.038, attack: 0.008, decay: 0.15, sustain: 0.55, release: 0.18, cutoff: 3000, q: 1, detune: 26, oscCount: 7, drive: 0.5, role: 'lead', reverb: 0.22, delay: 0.12 },
  acid:     { wave: 'sawtooth', gain: 0.050, attack: 0.002, decay: 0.12, sustain: 0.30, release: 0.08, cutoff: 1400, q: 12, detune: 4, slide: 0.5, accent: 1.3, drive: 0.8, role: 'bass', sweep: 1, reverb: 0.05, delay: 0 },
  stab:     { wave: 'sawtooth', gain: 0.050, attack: 0.002, decay: 0.08, sustain: 0.02, release: 0.08, cutoff: 2400, q: 2, detune: 12, oscCount: 2, drive: 0.6, role: 'mid', reverb: 0.14, delay: 0.1 },
};

// ---- Robustness tuning ----
// Scheduler: a 25 ms timer schedules `lookahead` seconds ahead. The lookahead
// grows automatically when the main thread stalls (big hordes = long frames)
// and relaxes back once frames are smooth again.
const TICK_MS = 25;
const LOOKAHEAD_MIN = 0.2;
const LOOKAHEAD_MAX = 0.6;

// Voice budget, in "cost units" (~ one oscillator/buffer source or filter
// that is alive or scheduled). The render thread overruns (crackle, then
// dropouts) when too many nodes are live at once, so every voice is counted.
//  - above QUALITY_SOFT the synth trims unison oscillators to 3
//  - above QUALITY_HARD it trims to 2 and drops the decorative music layers
//  - SFX are refused when their own budget or the total budget is full
const BUDGET_TOTAL = 480;
const BUDGET_SFX = 120;
const QUALITY_SOFT = 0.55;
const QUALITY_HARD = 0.8;

// Per-effect rate limits: minimum gap between triggers (s) and the most
// instances allowed to ring at once. A horde dying in one frame plays as a
// dense burst rather than 80 stacked copies of the same sound.
const SFX_LIMITS = {
  hit:      { gap: 0.030, max: 5 },
  death:    { gap: 0.050, max: 3 },
  pickup:   { gap: 0.060, max: 3 },
  attack:   { gap: 0.040, max: 2 },
  flourish: { gap: 0.080, max: 2 },
  jump:     { gap: 0.050, max: 2 },
  hurt:     { gap: 0.080, max: 2 },
  chorus:   { gap: 0.200, max: 2 },
  boss:     { gap: 0.300, max: 1 },
  ui:       { gap: 0.030, max: 3 },
};

// Watchdog: if the context claims to be running but its clock has not moved
// for this long (wall time), the audio device is wedged: rebuild the context.
const STALL_RECOVER_MS = 2000;

const curveCache = new Map();
function tanhCurve(k) {
  let c = curveCache.get(k);
  if (c) return c;
  const n = 1024;
  c = new Float32Array(n);
  const norm = Math.tanh(k);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / n - 1;
    c[i] = Math.tanh(x * k) / norm;
  }
  curveCache.set(k, c);
  return c;
}

// Output safety clipper: transparent below ~0.7, rounds off to a hard 0.98
// ceiling so a pile-up can never hit the DAC as square-wave clipping.
function softClipCurve() {
  const n = 2048;
  const c = new Float32Array(n);
  const knee = 0.7;
  const ceil = 0.98;
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    const a = Math.abs(x);
    const y = a <= knee ? a : knee + (ceil - knee) * Math.tanh((a - knee) / (ceil - knee));
    c[i] = Math.sign(x) * y;
  }
  return c;
}

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

export class AudioEngine {
  constructor() {
    this.ctx = null;
    // Per-run musical identity. setMusicSeed() replaces this temporary default.
    this.musicSeed = 0;
    this.musicStyle = 'gritty';
    this.musicRng = mulberry32(0);
    this.swing = 0.08;
    this.delayDivision = 0.75;
    this.delayAmount = 0.5;
    this.delayFeedback = 0.34;
    this.reverbAmount = 0.5;
    this.driveAmount = 0.5;
    this.bpm = 128;
    this.beatDuration = 60 / this.bpm;
    this.stepDuration = this.beatDuration / 4;
    this.running = false;
    this.step = 0;
    this.nextStepTime = 0;
    this.startTime = 0;
    this.layers = { weapon: null, armor: null, skill: null };
    this.energy = 0;
    this.intensity = 0;
    this.stage = 1;
    this.solo = false;
    this.muted = false;
    // Gameplay-driven arrangement: resonance -> build -> bar-quantized drop.
    this.build = 0;          // 0..1, snare roll + sweep + low-end filter
    this.dropActive = false; // chorus = drop
    this._pendingDrop = null;
    this._breakdownBars = 0;
    this._barPhase = 'groove';
    this._timer = null;
    this._tick = this._tick.bind(this);

    // Robustness state.
    this.lookahead = LOOKAHEAD_MIN;
    this._lastTickWall = 0;
    this._voices = [];       // { end, cost, sfx, name }
    this._load = 0;          // total live/scheduled cost
    this._sfxLoad = 0;
    this._sfxLast = {};      // name -> ctx time of last trigger
    this._sfxInst = {};      // name -> end times of live instances
    this._sfxEnd = 0;
    this._sfxMode = null;    // set while sfx() builds a sound
    this._ctxClock = { t: -1, wall: 0 };
    this._recovering = false;
    this._errors = 0;
    this._riserCache = null;
    this.stats = { dropped: 0, skippedSteps: 0, recoveries: 0, errors: 0, peakLoad: 0 };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden && this.running && this.ctx && this.ctx.state !== 'running' && this.ctx.state !== 'closed') {
          this.ctx.resume().catch(() => {});
        }
        // Coming back from a throttled tab: restart the stall clock.
        this._ctxClock = { t: -1, wall: 0 };
      });
    }
  }

  async init() {
    if (this.ctx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    // 'interactive' is the default; being explicit avoids some platforms
    // picking a tiny buffer that underruns under load.
    let ctx;
    try { ctx = new AC({ latencyHint: 'interactive' }); } catch { ctx = new AC(); }
    this.ctx = ctx;

    this.master = ctx.createGain();
    this.master.gain.value = this.muted ? 0 : 0.75;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.knee.value = 24;
    comp.ratio.value = 4;
    comp.attack.value = 0.004;
    comp.release.value = 0.18;
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -4;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.1;
    // Final safety stage: the compressor "limiter" has no true ceiling, so
    // a soft clipper guarantees nothing reaches the DAC above 0 dBFS.
    const clip = ctx.createWaveShaper();
    clip.curve = softClipCurve();
    clip.oversample = '2x';
    this.master.connect(comp);
    comp.connect(limiter);
    limiter.connect(clip);
    clip.connect(ctx.destination);

    this.dry = ctx.createGain();
    this.dry.gain.value = 1;
    this.dry.connect(this.master);

    // SFX get their own bus a touch below the music, so a burst of hits
    // ducks under the score instead of slamming the compressor.
    this.sfxBus = ctx.createGain();
    this.sfxBus.gain.value = 0.8;
    this.sfxBus.connect(this.master);

    // Shared kick saturators (previously a new WaveShaper + freshly computed
    // curve per kick). Kicks barely overlap, so a shared stage sounds the same.
    const makeDriveBus = (preGain, k, postGain) => {
      const pre = ctx.createGain(); pre.gain.value = preGain;
      const sh = ctx.createWaveShaper(); sh.curve = tanhCurve(k); sh.oversample = '2x';
      const post = ctx.createGain(); post.gain.value = postGain;
      pre.connect(sh); sh.connect(post); post.connect(this.dry);
      return pre;
    };
    this.kick909Bus = makeDriveBus(2.2, 2.6, 0.55);
    this.kick808Bus = makeDriveBus(1.6, 2.2, 0.6);

    // Clean mono sub bus (20-60 Hz): dry, no filter/drive/delay/reverb.
    this.subOut = ctx.createGain();
    this.subOut.gain.value = 1;
    this.subOut.connect(this.master);

    this.reverb = ctx.createConvolver();
    this.reverb.buffer = this._impulse(1.7, 2.8);
    this.reverbSend = ctx.createGain();
    this.reverbSend.gain.value = 0.5;
    this.reverbSend.connect(this.reverb);
    this.reverb.connect(this.master);

    this.delay = ctx.createDelay(1.5);
    this.delay.delayTime.value = this.beatDuration * 0.75;
    const delayFilter = ctx.createBiquadFilter();
    delayFilter.type = 'lowpass';
    delayFilter.frequency.value = 2400;
    const delayFb = ctx.createGain();
    delayFb.gain.value = 0.34;
    this.delayFb = delayFb; // was never stored, so per-run feedback was ignored
    this.delaySend = ctx.createGain();
    this.delaySend.gain.value = 0.5;
    this.delaySend.connect(this.delay);
    this.delay.connect(delayFilter);
    delayFilter.connect(delayFb);
    delayFb.connect(this.delay);
    delayFilter.connect(this.master);

    // One shared saturation bus instead of a waveshaper per note. Voices send
    // a portion of their signal here; the summed bus gets the dirty treatment.
    this.driveSend = ctx.createGain();
    this.driveSend.gain.value = 0.5;
    const drivePre = ctx.createGain();
    drivePre.gain.value = 1.35;
    const driveShaper = ctx.createWaveShaper();
    driveShaper.curve = tanhCurve(2.8);
    driveShaper.oversample = '2x';
    const drivePost = ctx.createGain();
    drivePost.gain.value = 0.5;
    this.driveSend.connect(drivePre);
    drivePre.connect(driveShaper);
    driveShaper.connect(drivePost);
    drivePost.connect(this.master);

    this.noise = this._noise(2);
    this._riserCache = null;
    this._voices = [];
    this._load = 0;
    this._sfxLoad = 0;
    this._sfxLast = {};
    this._sfxInst = {};
    this._ctxClock = { t: -1, wall: 0 };
    this._applyMusicSends();

    // If the browser interrupts or suspends the context, try to recover
    // without waiting for another user gesture. ('interrupted' is Safari.)
    ctx.onstatechange = () => {
      if (this.ctx !== ctx) return;
      if (this.running && (ctx.state === 'suspended' || ctx.state === 'interrupted')) {
        ctx.resume().catch(() => {});
      }
    };
  }

  _curve(k) {
    return tanhCurve(k);
  }

  _impulse(seconds, decay) {
    const ctx = this.ctx;
    const len = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
    }
    return buf;
  }

  _noise(seconds) {
    const ctx = this.ctx;
    const len = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    return buf;
  }

  async start() {
    if (!this.ctx) await this.init();
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    this.running = true;
    this.step = 0;
    this.nextStepTime = this.ctx.currentTime + 0.1;
    this.startTime = this.nextStepTime;
    this._applyMusicSends();
    this.lookahead = LOOKAHEAD_MIN;
    this._lastTickWall = 0;
    this._ctxClock = { t: -1, wall: 0 };
    clearInterval(this._timer);
    this._timer = setInterval(this._tick, TICK_MS);
  }

  stop() {
    clearInterval(this._timer);
    this._timer = null;
    this.running = false;
  }

  // Start a fresh, reproducible musical identity for a new game. The seed is
  // independent of level/monster randomness. Tempo, progression order, synth
  // balance, swing, and production FX are all re-rolled together.
  setMusicSeed(seed) {
    this.musicSeed = seed >>> 0;
    const r = mulberry32(this.musicSeed);
    this.musicRng = r;
    this.musicStyle = pick(r, ['gritty', 'dub', 'dark', 'rave']);
    this.swing = 0.03 + r() * 0.12;
    this.delayDivision = pick(r, [0.5, 0.75, 1]);
    this.delayAmount = 0.35 + r() * 0.25;
    this.delayFeedback = 0.22 + r() * 0.18;
    this.reverbAmount = 0.32 + r() * 0.28;
    this.driveAmount = 0.38 + r() * 0.32;
    this.setBpm(112 + Math.floor(r() * 41)); // integer BPM: 112-152
  }

  setBpm(bpm) {
    const value = Number(bpm);
    this.bpm = Number.isFinite(value) ? Math.max(60, Math.min(200, value)) : 128;
    this.beatDuration = 60 / this.bpm;
    this.stepDuration = this.beatDuration / 4;
    this._applyMusicSends();
    this._resetClock();
  }

  _applyMusicSends() {
    if (!this.ctx) return;
    if (this.delay) this.delay.delayTime.value = this.beatDuration * this.delayDivision;
    if (this.delaySend) this.delaySend.gain.value = this.delayAmount;
    if (this.delayFb) this.delayFb.gain.value = this.delayFeedback;
    if (this.reverbSend) this.reverbSend.gain.value = this.reverbAmount;
    if (this.driveSend) this.driveSend.gain.value = this.driveAmount;
  }

  _resetClock() {
    this.step = 0;
    this.startTime = this.ctx ? this.ctx.currentTime + 0.1 : 0;
    this.nextStepTime = this.startTime;
  }

  setLayer(slot, item) {
    this.layers[slot] = item || null;
  }

  setMuted(m) {
    this.muted = m;
    if (this.master && this.ctx) {
      // Short ramp instead of a step: a hard gain jump clicks.
      const g = this.master.gain;
      const now = this.ctx.currentTime;
      g.cancelScheduledValues(now);
      g.setValueAtTime(g.value, now);
      g.setTargetAtTime(m ? 0 : 0.75, now, 0.015);
    }
  }

  setEnergy(v) {
    this.energy = v;
  }

  // Resonance build-up: 0..1 drives sweep/riser/low-end removal before the drop.
  setBuild(v) {
    this.build = Math.max(0, Math.min(1, v || 0));
  }

  // Queue drop on/off; applied at the next bar boundary (step === 0).
  setDrop(active) {
    this._pendingDrop = !!active;
  }

  setStage(stage) {
    this.stage = Math.max(1, Math.floor(stage) || 1);
    // Music builds slowly and incrementally; full arrangement at sector 13.
    this.intensity = Math.min(1, (this.stage - 1) / 12);
  }

  get beat() {
    if (!this.ctx || !this.running) return 0;
    return Math.max(0, (this.ctx.currentTime - this.startTime) / this.beatDuration);
  }

  get beatPhase() {
    const b = this.beat;
    return b - Math.floor(b);
  }

  get beatIndex() {
    return Math.floor(this.beat);
  }

  _tick() {
    if (!this.running || !this.ctx || this._recovering) return;
    const ctx = this.ctx;
    const wall = typeof performance !== 'undefined' ? performance.now() : Date.now();

    if (ctx.state === 'closed') { this._recover('closed'); return; }
    if (ctx.state !== 'running') {
      ctx.resume().catch(() => {});
      this._ctxClock = { t: -1, wall: 0 };
      return;
    }
    const now = ctx.currentTime;

    // Watchdog: a "running" context whose clock is frozen is a dead device
    // (driver hiccup, output device change, render thread crash).
    if (now !== this._ctxClock.t) {
      this._ctxClock = { t: now, wall };
    } else if (this._ctxClock.wall && wall - this._ctxClock.wall > STALL_RECOVER_MS &&
               !(typeof document !== 'undefined' && document.hidden)) {
      this._recover('stalled');
      return;
    }

    // Adaptive lookahead: if the main thread made us wait much longer than
    // the timer period, widen the window so the next stall is covered.
    if (this._lastTickWall) {
      const gap = (wall - this._lastTickWall) / 1000;
      if (gap > this.lookahead * 0.5) {
        this.lookahead = Math.min(LOOKAHEAD_MAX, Math.max(this.lookahead, gap * 1.6));
      } else {
        this.lookahead = Math.max(LOOKAHEAD_MIN, this.lookahead - 0.002);
      }
    }
    this._lastTickWall = wall;

    this._prune(now);

    if (this.nextStepTime < now - 0.5) {
      // Tab was throttled: resync instead of blasting a backlog.
      const skipped = Math.max(0, Math.round((now - this.nextStepTime) / this.stepDuration));
      this.stats.skippedSteps += skipped;
      const target = Math.round(((now - this.startTime) / this.stepDuration) + 1);
      // Keep bar-quantized arrangement state (drop/breakdown) moving.
      for (let s = this.step; s < target; s++) if (s % 16 === 0) this._barStart();
      this.step = target;
      this.nextStepTime = this.startTime + this.step * this.stepDuration;
    }

    let guard = 0;
    while (this.nextStepTime < now + this.lookahead && guard++ < 64) {
      if (this.nextStepTime < now - 0.02) {
        // Already in the past: playing it now would stack it on top of the
        // next step (a burst of voices = crackle). Skip, but keep the form.
        if (this.step % 16 === 0) this._barStart();
        this.stats.skippedSteps++;
      } else {
        try {
          this._scheduleStep(this.step, this.nextStepTime);
        } catch (err) {
          // Never let one bad note wedge the sequencer on this step forever.
          this._reportError(err);
        }
      }
      this.step++;
      this.nextStepTime += this.stepDuration;
    }
  }

  // Called from the game loop as a backup for the interval timer. Safe to
  // call as often as you like; it only schedules what is not already queued.
  tick() {
    this._tick();
  }

  _reportError(err) {
    this.stats.errors++;
    if (this._errors++ < 5) console.warn('[audio] scheduling error (continuing)', err);
  }

  // Rebuild the AudioContext after the device dies or the clock freezes.
  async _recover(reason) {
    if (this._recovering) return;
    this._recovering = true;
    this.stats.recoveries++;
    console.warn(`[audio] context ${reason}; rebuilding`);
    const old = this.ctx;
    this.ctx = null;
    try { if (old && old.state !== 'closed') await old.close(); } catch { /* ignore */ }
    try {
      await this.init();
      if (this.ctx.state !== 'running') await this.ctx.resume();
      this._resetClock();
      this.lookahead = LOOKAHEAD_MIN;
      this._lastTickWall = 0;
    } catch (err) {
      console.error('[audio] recovery failed', err);
    } finally {
      this._recovering = false;
    }
  }

  // ---- Voice accounting ----

  _prune(now) {
    const v = this._voices;
    if (!v.length) return;
    let load = 0;
    let sfx = 0;
    let w = 0;
    for (let i = 0; i < v.length; i++) {
      const e = v[i];
      if (e.end > now) {
        v[w++] = e;
        load += e.cost;
        if (e.sfx) sfx += e.cost;
      }
    }
    v.length = w;
    this._load = load;
    this._sfxLoad = sfx;
  }

  _track(cost, end) {
    const sfx = this._sfxMode;
    this._voices.push({ end, cost, sfx: !!sfx });
    this._load += cost;
    if (sfx) {
      this._sfxLoad += cost;
      if (end > this._sfxEnd) this._sfxEnd = end;
    }
    if (this._load > this.stats.peakLoad) this.stats.peakLoad = this._load;
  }

  // Disconnect a finished voice's nodes right away instead of leaving them
  // hanging in the graph until GC; the render thread keeps walking connected
  // nodes (filters have tails), which is a big part of the late-game load.
  _cleanup(src, nodes) {
    src.onended = () => {
      for (const n of nodes) {
        try { n.disconnect(); } catch { /* already gone */ }
      }
    };
  }

  // Where a sound's output goes: SFX are routed to their own bus.
  get _out() {
    return this._sfxMode ? this.sfxBus : this.dry;
  }

  // 0 = plenty of headroom, 1 = budget full.
  get loadRatio() {
    return this._load / BUDGET_TOTAL;
  }

  _maxOscs() {
    const r = this.loadRatio;
    if (r > QUALITY_HARD) return 2;
    if (r > QUALITY_SOFT) return 3;
    return 8;
  }

  _barStart() {
    if (this._pendingDrop != null) {
      const wasDrop = this.dropActive;
      this.dropActive = this._pendingDrop;
      this._pendingDrop = null;
      if (wasDrop && !this.dropActive) this._breakdownBars = 2; // breakdown after drop
    }
    this._barPhase = this._phaseForBar();
  }

  _scheduleStep(absStep, time) {
    const step = ((absStep % 16) + 16) % 16;
    const bar = Math.floor(absStep / 16);
    const chord = barChord(bar);
    // Per-run swing moves offbeat 16ths slightly late without moving beats.
    const stepTime = time + (step % 2 ? this.swing * this.stepDuration : 0);

    // ---- Arrangement phase, quantized to bar starts ----
    if (step === 0) this._barStart();
    const phase = this._barPhase || 'groove';
    const style = currentStyle();

    // Each layer is isolated: a failure in one never silences the others.
    const run = (fn) => { try { fn(); } catch (err) { this._reportError(err); } };

    run(() => this._drums(step, bar, stepTime, phase, style));

    const armor = this.layers.armor;
    if (armor) {
      if (phase !== 'breakdown') run(() => this._bass(armor, step, chord, stepTime, phase, style));
      run(() => this._pad(armor, step, chord, stepTime));
    }
    const weapon = this.layers.weapon;
    if (weapon) run(() => this._lead(weapon, step, chord, stepTime));
    const skill = this.layers.skill;
    if (skill) run(() => this._arp(skill, step, chord, stepTime));
    if (this.intensity > 0.1 || phase === 'drop') run(() => this._stabs(step, chord, stepTime, phase, style));

    // Decorative layers are the first thing shed when the mix is overloaded.
    const heavy = this.loadRatio > QUALITY_HARD;
    if (!heavy && (this.intensity > 0.45 || phase === 'drop')) run(() => this._counter(step, chord, stepTime));
    if (!heavy && (this.solo || phase === 'drop')) run(() => this._shimmer(step, chord, stepTime));
    if (phase === 'drop') run(() => this._callResponse(bar, step, chord, stepTime, style));
  }

  _phaseForBar() {
    if (this.dropActive) return 'drop';
    if (this._breakdownBars > 0) {
      this._breakdownBars--;
      return 'breakdown';
    }
    if (this.build > 0.01) return 'build';
    return 'groove';
  }

  _drums(step, bar, time, phase = 'groove', style = 'rave') {
    const e = this.energy;
    const n = this.intensity;

    // Per-style kit + 808/909 flavor.
    this._kickStyle = style === 'dubstep' ? '808' : '909';

    // Breakdown: drums out, pads/lead breathe.
    if (phase === 'breakdown') {
      if (step === 0) this._hat(time, true); // tiny hat
      return;
    }

    // Build: low-end dropped out, hats thinned, snare roll + riser.
    if (phase === 'build') {
      const kick = step % 4 === 0 && bar % 4 !== 3; // kick drops out last bar
      if (kick) this._kick(time, 0.7);
      if (step % 4 === 2) this._hat(time, true);   // sparse offbeat hats
      // accelerating snare roll in the last bar of the build
      if (bar % 4 === 3 && step >= 8) this._snareRoll(time, step);
      if (step === 15 && bar % 4 === 3) this._riser(time); // riser into drop
      return;
    }

    const halfTime = style === 'dubstep' || phase === 'drop' && style === 'dubstep';

    if (halfTime) {
      // Dubstep half-time: kick on 1, snare on beat 3, sparse hats, space.
      if (step === 0) this._kick(time, 1);
      if (step === 8) this._snareDubstep(time, 0.95); // heavy 200 Hz snare on 3
      // hats nudged off the grid; leave empty space around the snare
      if ((step === 2 || step === 6 || step === 10 || step === 14) && phase !== 'drop') this._hat(time, false);
      else if (phase === 'drop' && (step % 2 === 1)) this._hat(time, false); // double-time in drop
      if (phase === 'drop' && step === 0) this._kick(time, 1); // hold kick
      // call/response space: no hats just before/after snare (steps 7,9)
      return;
    }

    // Four-on-the-floor (rave / trance), and rave/dubstep... drop heightening.
    if (step % 4 === 0) this._kick(time, phase === 'drop' ? 1.1 : 1);

    // Clap on 2 and 4.
    if (step === 4 || step === 12) this._clap(time, 0.9);

    // Offbeat open hat, closed hats on the grid.
    if (step % 4 === 2) this._hat(time, true);
    else if (step % 2 === 0 || e > 0.5 || n > 0.5 || phase === 'drop') this._hat(time, false);

    // Trance rolling feel a touch denser.
    if (style === 'trance' && phase === 'drop' && step % 2 === 1) this._hat(time, false);

    // Extra drive once the mix opens up.
    if (n > 0.2 && (step === 6 || step === 14) && bar % 2 === 1) this._kick(time, 0.55);

    // End-of-phrase snare fill.
    if (bar % 8 === 7 && step >= 12 && n > 0.3) {
      this._snare(time, 0.28 + (step - 12) * 0.12);
    }

    // Section-start crash (16-bar form aware).
    if (bar % 16 === 0 && step === 0 && n > 0.15) this._crash(time);
  }

  // Accelerating snare roll for builds.
  _snareRoll(time, step) {
    const sub = 3; // divisions
    for (let i = 0; i < sub; i++) this._snare(time + (i / sub) * this.stepDuration, 0.18 + (step - 8) * 0.02);
  }

  // Rising noise sweep into the drop.
  _riser(time) {
    if (!this.ctx) return;
    const t = time;
    const dur = this.stepDuration * 4;
    const src = this.ctx.createBufferSource();
    // Build the rising-noise buffer once per tempo instead of every build.
    const len = Math.floor(this.ctx.sampleRate * dur);
    if (!this._riserCache || this._riserCache.length !== len) {
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (i / len); // rising
      this._riserCache = buf;
    }
    src.buffer = this._riserCache;
    const f = this.ctx.createBiquadFilter();
    f.type = 'bandpass'; f.frequency.value = 400; f.Q.value = 1.2;
    f.frequency.setValueAtTime(400, t);
    f.frequency.exponentialRampToValueAtTime(6000, t + dur);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.25, t + dur * 0.9);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f); f.connect(g); g.connect(this.master);
    src.start(t); src.stop(t + dur + 0.02);
    this._track(2, t + dur + 0.02);
    this._cleanup(src, [src, f, g]);
  }

  _lead(item, step, chord, time) {
    const m = item.music;
    for (const n of m.motif) {
      if (n.step !== step) continue;
      let midi = scaleMidi(m.scale, n.deg, n.oct || 0);
      if (step % 4 === 0) midi = snapToChord(midi, chord);
      const dur = Math.max(0.08, n.len * this.stepDuration * 0.9);
      this._synth(time, midi, dur, m.instrument, { vel: n.vel, drive: 0.5, ...this._fx(m.voice) });
      if (this.solo && step % 2 === 0) {
        this._synth(time, midi + 12, dur * 1.4, 'stab', {
          vel: 0.34, cutoff: 5200, delay: 0.22, reverb: 0.2,
        });
      }
    }
  }

  _bass(item, step, chord, time, phase = 'groove', style = 'rave') {
    const m = item.music;
    const phase2 = phase === 'drop';
    // low-end filtered out during build; reduced in breakdown
    const velScale = phase === 'build' ? 0.35 : phase === 'breakdown' ? 0.4 : 1;
    const drop = phase2 || style === 'dubstep';
    for (const n of m.bass) {
      if (n.step !== step) continue;
      let midi;
      if (drop) {
        // Pedal-tone drop anchored to tonic sub (D1-F#1, ~35-46 Hz).
        midi = KEY_ROOT - 24;
      } else {
        midi = chord.root - 12;
        if (n.tone === 'fifth') midi += chord.tones[2];
        else if (n.tone === 'oct') midi += 12;
      }
      const dur = Math.max(0.1, n.len * this.stepDuration * (drop ? 1.1 : 1));
      if (drop) {
        // FREQUENCY ROLES: clean dry mono 20-60 Hz sub + separate mid-bass.
        const v = n.vel * velScale;
        // 1) clean pure sub (no filter/drive/FX, mono, dry)
        this._sub(time, midi, dur);
        // 2) mid-bass octave above (60-250 Hz): Reese for dark rave, FM/wavetable
        //    growl for dubstep; distinct role so it doesn't fight the sub.
        const midInst = style === 'dubstep' ? 'growl' : 'reese';
        this._synth(time, midi + 12, dur, midInst, {
          vel: v * (style === 'dubstep' ? 1.1 : 0.95),
          role: 'bass', sub: 0, reverb: 0.03, delay: 0,
          drive: style === 'dubstep' ? 0.9 : 0.7,
        });
      } else {
        this._synth(time, midi, dur, m.bassInstrument, {
          vel: n.vel * velScale, delay: 0, reverb: 0.01, drive: 0.7, sub: 0.35, sweep: 1, role: 'bass',
        });
      }
    }
  }

  _pad(item, step, chord, time) {
    if (step !== 0) return;
    const m = item.music;
    const notes = chord.tones.map((t) => chord.root + t);
    if (m.pad.seventh) notes.push(chord.root + chord.seventh);
    if (m.pad.ninth) notes.push(chord.root + 14);
    const dur = this.beatDuration * 4.1;
    for (const midi of notes) {
      this._synth(time, midi, dur, currentStyle() === 'trance' ? 'supersaw' : 'saw', {
        vel: 0.32,
        attack: 0.35,
        release: 1.1,
        cutoff: m.pad.cutoff,
        detune: m.pad.detune,
        gain: 0.022,
        delay: 0.05,
        reverb: 0.24,
        drive: 0.22,
        sweep: 0,
      });
    }
  }

  _arp(item, step, chord, time) {
    const m = item.music;
    for (const n of m.arp) {
      if (n.step !== step) continue;
      const tone = chord.tones[n.tone % chord.tones.length];
      const midi = chord.root + 12 + tone + 12 * (n.oct || 0);
      const dur = Math.max(0.07, n.len * this.stepDuration * 0.8);
      this._synth(time, midi, dur, m.arpInstrument, { vel: n.vel, delay: 0.2, reverb: 0.18, drive: 0.38 });
    }
  }

  _shimmer(step, chord, time) {
    if (step % 4 !== 0) return;
    const tone = chord.tones[(step / 4) % chord.tones.length];
    this._synth(time, chord.root + 24 + tone, 0.36, 'stab', {
      vel: 0.28, gain: 0.042, cutoff: 5600, delay: 0.35, reverb: 0.28, sweep: 0,
    });
  }

  _fx(voice) {
    return {
      delay: voice.delay,
      reverb: voice.reverb,
      cutoff: voice.cutoff,
      detune: voice.detune,
      vibrato: voice.vibrato,
    };
  }

  _synth(time, midi, dur, name, over = {}) {
    const ctx = this.ctx;
    if (!ctx) return;
    const p = { ...(VOICES[name] || VOICES.saw), ...over };
    const t = Math.max(time, ctx.currentTime + 0.001);
    const f = midiToFreq(midi);
    const vel = p.vel == null ? 1 : p.vel;
    // accent (acid/303-style) boosts peak for accented notes.
    const accent = p.accent == null ? 1 : p.accent;
    const peak = Math.max(0.0002, (p.gain || 0.06) * vel * accent);
    // A non-finite value reaching an AudioParam throws; drop the note instead.
    if (!finite(t) || !finite(f) || f <= 0 || !finite(peak) || !finite(dur)) return;

    // supersaw / reese / hoover support: N oscillators, symmetric spread.
    // Under load the unison count is trimmed (spread kept, so it still sounds wide).
    const wantOscs = Math.max(1, Math.floor(p.oscCount || (p.detune ? 2 : 1)));
    const oscCount = Math.min(wantOscs, this._maxOscs());
    const per = peak / Math.sqrt(oscCount);
    const spread = p.detune || 0;
    const nodes = [];

    const amp = ctx.createGain();
    const attack = p.attack == null ? 0.005 : p.attack;
    const decay = p.decay == null ? 0.12 : p.decay;
    const sustain = p.sustain == null ? 0.4 : p.sustain;
    const rel = p.release == null ? 0.1 : p.release;
    const holdAt = t + attack + decay;
    const releaseAt = Math.max(holdAt, t + Math.max(0.06, dur));

    const env = (g, peakG, susG) => {
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(peakG, t + attack);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, susG), t + attack + decay);
      g.gain.setValueAtTime(Math.max(0.0002, susG), releaseAt);
      g.gain.exponentialRampToValueAtTime(0.0001, releaseAt + rel);
    };
    env(amp, per, per * sustain);

    const filt = ctx.createBiquadFilter();
    filt.type = 'lowpass';
    const cut = Math.min(12000, p.cutoff || 2500);
    const sweep = p.sweep == null ? attack < 0.2 : p.sweep;
    if (sweep) {
      // Fast downward filter sweep gives bass and stabs that sharp, gritty
      // transient instead of a static tone.
      filt.frequency.setValueAtTime(Math.min(14000, cut * 1.9), t);
      filt.frequency.exponentialRampToValueAtTime(
        Math.max(140, cut * 0.42),
        t + Math.max(0.06, Math.min(0.42, attack + decay)),
      );
    } else {
      filt.frequency.setValueAtTime(cut, t);
    }
    filt.Q.value = p.q || 1;
    amp.connect(filt);
    nodes.push(amp, filt);

    const oscs = [];
    const stopAt = releaseAt + rel + 0.25;
    for (let i = 0; i < oscCount; i++) {
      const o = ctx.createOscillator();
      o.type = p.wave || 'sawtooth';
      // slide (303 glissando): start at f*(1+slide) ramp to f
      const startF = p.slide ? f * (1 + p.slide) : f;
      o.frequency.setValueAtTime(startF, t);
      if (p.slide) o.frequency.exponentialRampToValueAtTime(f, t + Math.min(0.12, Math.max(0.02, dur * 0.4)));
      const d = oscCount === 1 ? 0 : (i / (oscCount - 1)) * spread - spread / 2;
      o.detune.value = d;
      o.connect(amp);
      o.start(t);
      o.stop(stopAt);
      oscs.push(o);
      nodes.push(o);
    }

    // wobble: LFO automating filter cutoff (dubstep growl).
    if (p.wobble) {
      const lfo = ctx.createOscillator();
      lfo.frequency.value = p.wobble; // Hz
      const lg = ctx.createGain();
      lg.gain.value = Math.max(200, cut * 0.45); // depth
      lfo.connect(lg); lg.connect(filt.frequency);
      lfo.start(t); lfo.stop(stopAt);
      nodes.push(lfo, lg);
    }

    // sub
    if (p.sub) {
      const so = ctx.createOscillator();
      so.type = p.subType || 'sine';
      so.frequency.value = p.subFreq != null ? p.subFreq : Math.max(20, f / 2);
      const sg = ctx.createGain();
      sg.gain.value = p.sub;
      so.connect(sg);
      if (p.subDry && this.subOut) {
        // clean dry mono sub bus, own envelope, bypass filter/drive/FX
        const subAmp = ctx.createGain();
        env(subAmp, p.sub, p.sub * sustain);
        sg.connect(subAmp); subAmp.connect(this.subOut);
        nodes.push(subAmp);
      } else {
        sg.connect(amp);
      }
      so.start(t); so.stop(stopAt);
      nodes.push(so, sg);
    }

    if (p.fm) {
      const mod = ctx.createOscillator();
      mod.type = 'sine';
      mod.frequency.value = f * (p.fmRatio || 2);
      const mg = ctx.createGain();
      mg.gain.value = f * p.fm;
      mod.connect(mg);
      for (const o of oscs) mg.connect(o.frequency);
      mod.start(t); mod.stop(stopAt);
      nodes.push(mod, mg);
    }

    if (p.vibrato) {
      const lfo = ctx.createOscillator();
      lfo.frequency.value = 5.4;
      const lg = ctx.createGain();
      lg.gain.value = (f * p.vibrato) / 100;
      lfo.connect(lg);
      for (const o of oscs) lg.connect(o.frequency);
      lfo.start(t); lfo.stop(stopAt);
      nodes.push(lfo, lg);
    }

    // Soft saturation: send a portion of the voice to the shared drive bus.
    let out = filt;
    const defaultDrive = p.wave === 'sawtooth' ? 0.6 : 0.12;
    const drive = p.drive == null ? defaultDrive : p.drive;
    if (drive > 0.01) {
      const send = ctx.createGain();
      send.gain.value = drive;
      out.connect(send);
      send.connect(this.driveSend);
      nodes.push(send);
    }

    // Frequency-role hygiene: `role:'sub'` and `bus` reduce FX; `role` sets defaults.
    const role = p.role || 'mid';
    const fxScale = role === 'sub' ? 0 : role === 'bass' ? 0.5 : 1;
    const dryG = ctx.createGain();
    dryG.gain.value = 1 - Math.min(0.55, ((p.delay || 0) + (p.reverb || 0)) * fxScale);
    out.connect(dryG);
    dryG.connect(this._out);
    nodes.push(dryG);
    if (p.delay && fxScale > 0) {
      const d = ctx.createGain(); d.gain.value = p.delay * fxScale; out.connect(d); d.connect(this.delaySend);
      nodes.push(d);
    }
    if (p.reverb && fxScale > 0) {
      const r = ctx.createGain(); r.gain.value = p.reverb * fxScale; out.connect(r); r.connect(this.reverbSend);
      nodes.push(r);
    }

    // Sources + the filter are the real per-voice render cost.
    const cost = oscCount + 1 + (p.wobble ? 1 : 0) + (p.sub ? 1 : 0) + (p.fm ? 1 : 0) + (p.vibrato ? 1 : 0);
    this._track(cost, stopAt);
    this._cleanup(oscs[0], nodes);
  }

  // Clean mono dry sub (20-60 Hz): sine/triangle, own envelope, no FX bus.
  _sub(t, midi, dur) {
    const ctx = this.ctx; if (!ctx || !this.subOut) return;
    const freq = Math.max(20, midiToFreq(midi));
    const t0 = Math.max(t, ctx.currentTime + 0.001);
    if (!finite(freq) || !finite(t0) || !finite(dur)) return;
    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.value = freq;
    const g = ctx.createGain();
    const stop = t0 + Math.max(0.06, dur) + 0.08;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(0.9, t0 + 0.008);
    g.gain.setValueAtTime(0.9, t0 + Math.max(0.06, dur));
    g.gain.exponentialRampToValueAtTime(0.0001, stop);
    o.connect(g); g.connect(this.subOut);
    o.start(t0); o.stop(stop + 0.02);
    this._track(1, stop + 0.02);
    this._cleanup(o, [o, g]);
  }

  // Noise one-shot through a filter and envelope: the shared shape of every
  // hat, clap, snare body, crash and click. Tracks and cleans up its nodes.
  _noiseHit(t, filters, peak, attack, dur, dest, offsetRange = 1.5) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    let node = src;
    for (const f of filters) { node.connect(f); node = f; }
    node.connect(g);
    g.connect(dest || this._out);
    src.start(t, Math.random() * offsetRange);
    src.stop(t + dur + 0.02);
    this._track(1 + filters.length, t + dur + 0.02);
    this._cleanup(src, [src, ...filters, g]);
  }

  _filter(type, freq, q) {
    const f = this.ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    if (q != null) f.Q.value = q;
    return f;
  }

  _kick(t, gain) {
    if (this._kickStyle === '808') return this._kick808(t, gain);
    const ctx = this.ctx;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.setValueAtTime(150, t);
    o.frequency.exponentialRampToValueAtTime(40, t + 0.12);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.55 * gain, t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);

    // Drive the body through the shared kick saturator for weight.
    o.connect(g);
    g.connect(this.kick909Bus);
    o.start(t);
    o.stop(t + 0.32);
    this._track(1, t + 0.32);
    this._cleanup(o, [o, g]);

    // Click transient.
    this._noiseHit(t, [this._filter('highpass', 2600)], 0.05 * gain, 0.002, 0.028, this.dry);
  }

  // TR-808 kick: booming sub kick, longer tail, soft click.
  _kick808(t, gain) {
    const ctx = this.ctx;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.setValueAtTime(120, t);
    o.frequency.exponentialRampToValueAtTime(38, t + 0.18);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.6 * gain, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
    o.connect(g); g.connect(this.kick808Bus);
    o.start(t); o.stop(t + 0.55);
    this._track(1, t + 0.55);
    this._cleanup(o, [o, g]);
    this._noiseHit(t, [this._filter('highpass', 2000)], 0.03 * gain, 0.002, 0.02, this.dry);
  }

  // TR-909 snare (crisp) + pitch-dropped tom body for dubstep layering.
  _snare909(t, gain) { this._snare(t, gain); }

  _snareDubstep(t, gain) {
    const ctx = this.ctx;
    // heavy 200 Hz body (pitch-dropped tom transient)
    this._tone(t, 'sine', 240, 160, 0.06, 0.10 * gain, 0.004, 0.12);
    // massive compressed white-noise burst ~200 Hz
    this._noiseHit(t, [this._filter('bandpass', 220, 0.8), this._filter('highpass', 150)], 0.14 * gain, 0.003, 0.18);
  }

  // 808 cowbell.
  _cowbell(t, gain) {
    const ctx = this.ctx;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.05 * gain, t + 0.003); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
    const bp = this._filter('bandpass', 700);
    const nodes = [g, bp];
    let first = null;
    for (const freq of [587, 845]) {
      const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = freq; o.connect(g); o.start(t); o.stop(t + 0.14);
      nodes.push(o);
      first = first || o;
    }
    g.connect(bp); bp.connect(this._out);
    this._track(3, t + 0.14);
    this._cleanup(first, nodes);
  }

  // Short pitched oscillator hit (snare/tom bodies). f1 == f0 = no sweep.
  _tone(t, wave, f0, f1, sweepDur, peak, attack, dur) {
    const ctx = this.ctx;
    const o = ctx.createOscillator();
    o.type = wave;
    o.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, t + sweepDur);
    const og = ctx.createGain();
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + attack);
    og.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(og);
    og.connect(this._out);
    o.start(t);
    o.stop(t + dur + 0.02);
    this._track(1, t + dur + 0.02);
    this._cleanup(o, [o, og]);
  }

  _snare(t, gain) {
    this._noiseHit(t, [this._filter('bandpass', 1800, 0.9)], 0.09 * gain, 0.003, 0.14);
    this._tone(t, 'triangle', 190, 190, 0, 0.06 * gain, 0.004, 0.09);
  }

  _hat(t, open) {
    const dur = open ? 0.14 : 0.035;
    this._noiseHit(t, [this._filter('highpass', 7200)], open ? 0.04 : 0.03, 0.002, dur);
  }

  _clap(t, gain) {
    this._noiseHit(t, [this._filter('bandpass', 1500, 1.1)], 0.1 * gain, 0.003, 0.18);
  }

  _crash(t) {
    this._noiseHit(t, [this._filter('highpass', 5200)], 0.05, 0.004, 1.3, null, 0.6);
  }

  // Offbeat chord stabs: the signature EDM push that opens up with depth.
  // Parallel "rave" stab: a fixed minor shape pitch-shifted; detuned octave.
  _stabs(step, chord, time, phase = 'groove', style = 'rave') {
    if (step % 4 !== 2) return;
    const dur = this.stepDuration * 0.85;
    const drop = phase === 'drop';
    const vel = drop ? 0.42 : 0.32;
    // Parallel minor stab (don't rely on voice leading): root + minor third + fifth.
    const shape = [0, 3, 7];
    for (const tone of shape) {
      this._synth(time, chord.root + 12 + tone, dur, style === 'trance' ? 'supersaw' : style === 'rave' ? 'hoover' : 'stab', {
        vel,
        gain: 0.028,
        attack: 0.004,
        decay: 0.09,
        sustain: 0.12,
        release: 0.08,
        cutoff: 2200 + this.intensity * 1600 + (drop ? 1200 : 0),
        detune: drop ? 18 : 12,
        delay: 0.1,
        reverb: 0.12,
        drive: drop ? 0.9 : 0.75,
        sweep: 1,
      });
    }
  }

  // Call & response in the drop: a gritty "call" then a high "answer".
  _callResponse(bar, step, chord, time, style) {
    // call on even bars (beat 1 area), response on odd bars (beat 4 area)
    const phaseBar = bar % 2;
    // bass growl on beat 1 (step 0) answered by laser on beat 4 (step 12)
    if (phaseBar === 0 && step === 0) {
      this._synth(time, KEY_ROOT - 24, this.stepDuration * 3.5, 'growl', {
        vel: 0.5, drive: 0.9, sub: 0, sweep: 0.3, cutoff: 900, detune: 10, reverb: 0.05, delay: 0,
      });
    } else if (phaseBar === 1 && step === 12) {
      const tone = chord.tones[(chord.tones.length - 1)] || 7;
      this._synth(time, chord.root + 24 + tone, this.stepDuration * 1.5, 'stab', {
        vel: 0.4, gain: 0.045, cutoff: 7000, reverb: 0.18, delay: 0.12, sweep: 0,
      });
    }
  }

  // High counter-line that joins once the mix is deep enough.
  _counter(step, chord, time) {
    if (step % 2 !== 0) return;
    const idx = Math.floor(step / 2) % chord.tones.length;
    const midi = chord.root + 24 + chord.tones[idx];
    this._synth(time, midi, this.stepDuration * 0.7, 'stab', {
      vel: 0.20,
      gain: 0.038,
      cutoff: 5000,
      delay: 0.26,
      reverb: 0.24,
      sweep: 0,
    });
  }

  _blip(t, f0, f1, dur, wave, gain) {
    this._tone(t, wave, f0, Math.max(20, f1), dur, gain, 0.008, dur);
  }

  _noiseSweep(t, dur, gain = 0.08) {
    const bp = this.ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.4;
    bp.frequency.setValueAtTime(3200, t);
    bp.frequency.exponentialRampToValueAtTime(500, t + dur);
    this._noiseHit(t, [bp], gain, 0.006, dur);
  }

  // Rate limiter + budget gate for one-shot effects. Returns false when the
  // sound should be skipped. Music is never gated here; only SFX are.
  _sfxAllowed(name, now) {
    const lim = SFX_LIMITS[name];
    if (this._load >= BUDGET_TOTAL || this._sfxLoad >= BUDGET_SFX) return false;
    if (!lim) return true;
    const last = this._sfxLast[name];
    if (last != null && now - last < lim.gap) return false;
    const inst = this._sfxInst[name];
    if (inst) {
      let w = 0;
      for (const end of inst) if (end > now) inst[w++] = end;
      inst.length = w;
      if (w >= lim.max) return false;
    }
    return true;
  }

  // Run `build` as SFX `name`: gated, routed to the SFX bus, tracked, and
  // isolated so a failure can never escape into the game loop.
  _playSfx(name, build) {
    const ctx = this.ctx;
    if (!ctx || this._recovering || ctx.state === 'closed') return;
    const now = ctx.currentTime;
    this._prune(now);
    if (!this._sfxAllowed(name, now)) {
      this.stats.dropped++;
      return;
    }
    this._sfxLast[name] = now;
    // A few ms of scheduling slack: starting exactly at currentTime can land
    // inside the render quantum already being processed (a clicky onset).
    const t = now + 0.012;
    this._sfxMode = name;
    this._sfxEnd = 0;
    try {
      build(t);
    } catch (err) {
      this._reportError(err);
    } finally {
      this._sfxMode = null;
    }
    if (this._sfxEnd > now) (this._sfxInst[name] || (this._sfxInst[name] = [])).push(this._sfxEnd);
  }

  // A musical reward for landing a hit on the beat.
  flourish() {
    this._playSfx('flourish', (t) => {
      const chord = barChord(Math.floor(this.beat / 4));
      const item = this.layers.weapon;
      const inst = item && item.music ? item.music.instrument : 'stab';
      const tone = chord.tones[Math.floor(this.musicRng() * chord.tones.length)];
      this._synth(t, chord.root + 24 + tone, 0.45, inst, {
        vel: 0.5, gain: 0.045, cutoff: 4600, delay: 0.35, reverb: 0.3,
      });
      this._synth(t + 0.065, chord.root + 31 + tone, 0.4, 'stab', {
        vel: 0.3, gain: 0.04, cutoff: 6000, delay: 0.4, reverb: 0.35, sweep: 0,
      });
    });
  }

  sfx(name) {
    this._playSfx(name, (t) => this._sfxBody(name, t));
  }

  _sfxBody(name, t) {
    switch (name) {
      case 'jump':
        this._blip(t, 300, 640, 0.11, 'sawtooth', 0.045);
        break;
      case 'attack':
        this._noiseSweep(t, 0.1, 0.06);
        break;
      case 'hit':
        this._blip(t, 260, 90, 0.09, 'sawtooth', 0.07);
        this._noiseSweep(t, 0.06, 0.045);
        break;
      case 'hurt':
        this._blip(t, 210, 65, 0.24, 'sawtooth', 0.08);
        break;
      case 'pickup':
        [0, 4, 7, 12].forEach((s, i) => this._synth(t + i * 0.055, 76 + s, 0.32, 'stab', {
          vel: 0.55, gain: 0.045, cutoff: 5200, delay: 0.12, reverb: 0.2, sweep: 0,
        }));
        break;
      case 'death':
        [12, 7, 4, 0].forEach((s, i) => this._synth(t + i * 0.07, 60 + s, 0.35, 'stab', {
          vel: 0.5, gain: 0.05, cutoff: 1800, delay: 0.08, reverb: 0.16,
        }));
        break;
      case 'chorus':
        [0, 7, 12, 16, 19].forEach((s, i) => this._synth(t + i * 0.06, 72 + s, 0.42, 'supersaw', {
          vel: 0.45, gain: 0.04, cutoff: 5000, delay: 0.2, reverb: 0.25, sweep: 0,
        }));
        break;
      case 'boss':
        this._blip(t, 95, 38, 0.8, 'sawtooth', 0.1);
        break;
      case 'ui':
        this._blip(t, 880, 990, 0.05, 'sawtooth', 0.03);
        break;
      default:
        break;
    }
  }
}
