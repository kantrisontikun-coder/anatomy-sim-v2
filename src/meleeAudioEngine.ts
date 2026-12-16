import type { BladePresetId } from './scene/bladePresets';
import type { BoneDamageTier } from './scene/slashEngine';
import type { SlashWeaponId } from './scene/slashWeapons';
import type { AnatomicalZoneId } from './types';

export type MeleeWeaponId = SlashWeaponId | BladePresetId;

export type SeverZoneId =
  | AnatomicalZoneId
  | 'head'
  | 'neck'
  | 'left_arm'
  | 'right_arm'
  | 'left_forearm'
  | 'right_forearm'
  | 'left_hand'
  | 'right_hand'
  | 'left_thigh'
  | 'right_thigh'
  | 'left_leg'
  | 'right_leg'
  | 'left_foot'
  | 'right_foot'
  | 'torso'
  | (string & {});

interface NoiseBank {
  readonly white: AudioBuffer;
  readonly pink: AudioBuffer;
  readonly brown: AudioBuffer;
  readonly crackle: AudioBuffer;
}

interface MasterBusChain {
  readonly input: GainNode;
  readonly output: GainNode;
}

interface SeverZoneAcousticProfile {
  readonly massScale: number;
  readonly boneScale: number;
  readonly dropDelaySec: number;
  readonly dropFreqHz: number;
}

type WebkitAudioWindow = Window & {
  webkitAudioContext?: typeof AudioContext;
};

const MIN_EXP_GAIN = 0.0001;
const DEFAULT_VOLUME = 0.85;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function jitter(base: number, ratio = 0.06): number {
  return base * (1 + (Math.random() * 2 - 1) * ratio);
}

function safeExpRamp(param: AudioParam, target: number, endTime: number): void {
  const safeTarget = Math.max(MIN_EXP_GAIN, Number.isFinite(target) ? target : MIN_EXP_GAIN);
  param.exponentialRampToValueAtTime(safeTarget, endTime);
}

function buildSoftClipCurve(samples = 1024, drive = 1.38): Float32Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(samples * Float32Array.BYTES_PER_ELEMENT);
  const curve = new Float32Array(buffer);
  const norm = Math.tanh(drive);
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / (samples - 1) - 1;
    curve[i] = Math.tanh(x * drive) / norm;
  }
  return curve;
}

function createNoiseBank(ctx: AudioContext): NoiseBank {
  const sr = ctx.sampleRate;

  // 1. White noise (2.0 s)
  const whiteLen = Math.floor(sr * 2.0);
  const white = ctx.createBuffer(1, whiteLen, sr);
  const whiteData = white.getChannelData(0);
  for (let i = 0; i < whiteLen; i++) {
    whiteData[i] = Math.random() * 2 - 1;
  }

  // 2. Pink noise (2.0 s, Paul Kellet 7-pole approximation)
  const pinkLen = Math.floor(sr * 2.0);
  const pink = ctx.createBuffer(1, pinkLen, sr);
  const pinkData = pink.getChannelData(0);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  let pinkPeak = 0.001;
  for (let i = 0; i < pinkLen; i++) {
    const w = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.96900 * b2 + w * 0.1538520;
    b3 = 0.86650 * b3 + w * 0.3104856;
    b4 = 0.55000 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.0168980;
    const sample = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
    b6 = w * 0.115926;
    pinkData[i] = sample;
    const abs = Math.abs(sample);
    if (abs > pinkPeak) pinkPeak = abs;
  }
  const pinkScale = 0.94 / pinkPeak;
  for (let i = 0; i < pinkLen; i++) {
    pinkData[i] *= pinkScale;
  }

  // 3. Brown noise (2.0 s, leaky integrator)
  const brownLen = Math.floor(sr * 2.0);
  const brown = ctx.createBuffer(1, brownLen, sr);
  const brownData = brown.getChannelData(0);
  let lastOut = 0;
  let brownPeak = 0.001;
  for (let i = 0; i < brownLen; i++) {
    const w = Math.random() * 2 - 1;
    lastOut = (lastOut + 0.032 * w) / 1.032;
    brownData[i] = lastOut;
    const abs = Math.abs(lastOut);
    if (abs > brownPeak) brownPeak = abs;
  }
  const brownScale = 0.94 / brownPeak;
  for (let i = 0; i < brownLen; i++) {
    brownData[i] *= brownScale;
  }

  // 4. Organic wet-fibrous / brittle-splinter crackle buffer (1.4 s)
  const crackleLen = Math.floor(sr * 1.4);
  const crackle = ctx.createBuffer(1, crackleLen, sr);
  const crackleData = crackle.getChannelData(0);
  let env = 0;
  for (let i = 0; i < crackleLen; i++) {
    const r = Math.random();
    if (r > 0.992) {
      env = 0.65 + Math.random() * 0.35;
    } else if (r > 0.975) {
      env = Math.max(env, 0.28 + Math.random() * 0.25);
    }
    const burst = (Math.random() * 2 - 1) * env;
    const baseBed = (Math.random() * 2 - 1) * 0.18;
    crackleData[i] = clamp(burst + baseBed, -1, 1);
    env *= 0.92;
  }

  return { white, pink, brown, crackle };
}

function getSeverZoneProfile(zone: SeverZoneId): SeverZoneAcousticProfile {
  const z = String(zone).toLowerCase();
  if (z.includes('hand') || z.includes('wrist') || z.includes('foot')) {
    return { massScale: 0.72, boneScale: 0.78, dropDelaySec: 0.26, dropFreqHz: 94 };
  }
  if (z.includes('forearm') || z.includes('lower_leg') || z.includes('shin')) {
    return { massScale: 0.88, boneScale: 0.92, dropDelaySec: 0.31, dropFreqHz: 82 };
  }
  if (z.includes('neck') || z.includes('head')) {
    return { massScale: 1.05, boneScale: 1.08, dropDelaySec: 0.36, dropFreqHz: 74 };
  }
  if (z.includes('thigh') || z.includes('leg') || z.includes('torso') || z.includes('pelvis')) {
    return { massScale: 1.18, boneScale: 1.15, dropDelaySec: 0.38, dropFreqHz: 66 };
  }
  return { massScale: 0.96, boneScale: 1.0, dropDelaySec: 0.33, dropFreqHz: 78 };
}

/**
 * Studio-grade procedural Web Audio API synthesizer for Slash, Stab, and Dismemberment acoustics.
 * Zero external audio assets, automatic first-gesture mobile AudioContext unlock, and a master
 * highpass + soft-clipper + brickwall dynamics compressor so phone speakers never distort.
 */
export class MeleeAudioEngine {
  private ctx: AudioContext | null = null;
  private noise: NoiseBank | null = null;
  private masterBus: MasterBusChain | null = null;
  private muted = false;
  private volume = DEFAULT_VOLUME;
  private unlockListenersBound = false;

  private readonly onUserGestureBound: () => void;

  constructor() {
    this.onUserGestureBound = () => {
      this.unlock();
    };
    this.bindGestureUnlockListeners();
  }

  private bindGestureUnlockListeners(): void {
    if (this.unlockListenersBound || typeof window === 'undefined') return;
    this.unlockListenersBound = true;
    const opts: AddEventListenerOptions = { capture: true, passive: true };
    window.addEventListener('pointerdown', this.onUserGestureBound, opts);
    window.addEventListener('touchstart', this.onUserGestureBound, opts);
    window.addEventListener('mousedown', this.onUserGestureBound, opts);
    window.addEventListener('keydown', this.onUserGestureBound, opts);
  }

  private unbindGestureUnlockListeners(): void {
    if (!this.unlockListenersBound || typeof window === 'undefined') return;
    this.unlockListenersBound = false;
    const opts: EventListenerOptions = { capture: true };
    window.removeEventListener('pointerdown', this.onUserGestureBound, opts);
    window.removeEventListener('touchstart', this.onUserGestureBound, opts);
    window.removeEventListener('mousedown', this.onUserGestureBound, opts);
    window.removeEventListener('keydown', this.onUserGestureBound, opts);
  }

  /** App teardown: drop the first-gesture audio-unlock listeners if no gesture has removed them yet */
  dispose(): void {
    this.unbindGestureUnlockListeners();
  }

  private createMasterBus(ctx: AudioContext): MasterBusChain {
    const input = ctx.createGain();
    input.gain.setValueAtTime(1.0, ctx.currentTime);

    // Strip inaudible DC & sub-32Hz rumble to preserve mobile speaker headroom
    const dcFilter = ctx.createBiquadFilter();
    dcFilter.type = 'highpass';
    dcFilter.frequency.setValueAtTime(32, ctx.currentTime);
    dcFilter.Q.setValueAtTime(0.707, ctx.currentTime);

    // Musical soft-clipper rounds stacked transients smoothly without digital harshness
    const softClipper = ctx.createWaveShaper();
    softClipper.curve = buildSoftClipCurve(1024, 1.38);
    softClipper.oversample = '2x';

    // Fast studio dynamics compressor / limiter prevents mobile speaker distortion
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.setValueAtTime(-10, ctx.currentTime);
    compressor.knee.setValueAtTime(12, ctx.currentTime);
    compressor.ratio.setValueAtTime(8, ctx.currentTime);
    compressor.attack.setValueAtTime(0.002, ctx.currentTime);
    compressor.release.setValueAtTime(0.14, ctx.currentTime);

    const output = ctx.createGain();
    output.gain.setValueAtTime(this.muted ? 0 : this.volume, ctx.currentTime);

    input.connect(dcFilter);
    dcFilter.connect(softClipper);
    softClipper.connect(compressor);
    compressor.connect(output);
    output.connect(ctx.destination);

    return { input, output };
  }

  /**
   * Returns the shared singleton AudioContext (lazily initialized, never throws).
   * Shared with GunshotAudioSynth so a single mobile gesture unlocks all app audio.
   */
  getAudioContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    try {
      if (!this.ctx) {
        const AudioCtxCtor =
          window.AudioContext || (window as WebkitAudioWindow).webkitAudioContext;
        if (!AudioCtxCtor) return null;
        this.ctx = new AudioCtxCtor();
      }
      if (!this.noise) {
        this.noise = createNoiseBank(this.ctx);
      }
      if (!this.masterBus) {
        this.masterBus = this.createMasterBus(this.ctx);
      }
      return this.ctx;
    } catch {
      return null;
    }
  }

  /** Unlocks and resumes the AudioContext on first mobile touch/pointer gesture. */
  unlock(): void {
    try {
      const ctx = this.getAudioContext();
      if (!ctx) return;

      if (ctx.state === 'suspended') {
        void ctx
          .resume()
          .then(() => {
            if (this.ctx && this.ctx.state === 'running') {
              this.unbindGestureUnlockListeners();
            }
          })
          .catch(() => {});
      } else if (ctx.state === 'running') {
        this.unbindGestureUnlockListeners();
      }

      // Play a 1-sample silent impulse to unlock strict iOS Safari WebKit audio hardware
      const silent = ctx.createBuffer(1, 1, ctx.sampleRate);
      const src = ctx.createBufferSource();
      src.buffer = silent;
      src.connect(ctx.destination);
      src.start(0);
    } catch {
      // Never block or throw if AudioContext is restricted
    }
  }

  private ensureReady(): { ctx: AudioContext; noise: NoiseBank; dest: AudioNode } | null {
    if (this.muted || this.volume <= 0.0005) return null;
    const ctx = this.getAudioContext();
    if (!ctx || !this.noise || !this.masterBus) return null;
    if (ctx.state === 'closed') return null;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    return { ctx, noise: this.noise, dest: this.masterBus.input };
  }

  isMuted(): boolean {
    return this.muted;
  }

  setMuted(muted: boolean): void {
    this.muted = Boolean(muted);
    this.syncMasterGain();
  }

  getVolume(): number {
    return this.volume;
  }

  setVolume(volume01: number): void {
    this.volume = clamp(volume01, 0, 1);
    this.syncMasterGain();
  }

  private syncMasterGain(): void {
    try {
      if (!this.ctx || !this.masterBus || this.ctx.state === 'closed') return;
      const target = this.muted ? 0 : this.volume;
      const now = this.ctx.currentTime;
      this.masterBus.output.gain.cancelScheduledValues(now);
      this.masterBus.output.gain.setTargetAtTime(target, now, 0.015);
    } catch {
      // Ignore gain sync failures on restricted audio contexts
    }
  }

  // ---------------------------------------------------------------------------
  // Low-Level Synthesis Building Blocks
  // ---------------------------------------------------------------------------

  private createNoiseSource(ctx: AudioContext, buffer: AudioBuffer): { src: AudioBufferSourceNode; offset: number } {
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    const offset = Math.random() * Math.max(0.1, buffer.duration - 0.15);
    return { src, offset };
  }

  private scheduleSweptNoise(opts: {
    ctx: AudioContext;
    dest: AudioNode;
    buffer: AudioBuffer;
    startTime: number;
    durationSec: number;
    filterType: BiquadFilterType;
    startHz: number;
    peakHz: number;
    endHz: number;
    peakRatio?: number;
    q: number;
    peakGain: number;
    attackSec: number;
  }): void {
    const {
      ctx,
      dest,
      buffer,
      startTime,
      durationSec,
      filterType,
      startHz,
      peakHz,
      endHz,
      peakRatio = 0.42,
      q,
      peakGain,
      attackSec,
    } = opts;
    const dur = Math.max(0.02, durationSec);
    const { src, offset } = this.createNoiseSource(ctx, buffer);

    const filter = ctx.createBiquadFilter();
    filter.type = filterType;
    filter.Q.setValueAtTime(Math.max(0.1, q), startTime);
    filter.frequency.setValueAtTime(clamp(startHz, 25, 18000), startTime);
    const midTime = startTime + dur * clamp(peakRatio, 0.08, 0.88);
    safeExpRamp(filter.frequency, clamp(peakHz, 25, 18000), midTime);
    safeExpRamp(filter.frequency, clamp(endHz, 25, 18000), startTime + dur);

    const gain = ctx.createGain();
    const atk = Math.min(dur * 0.48, Math.max(0.002, attackSec));
    gain.gain.setValueAtTime(MIN_EXP_GAIN, startTime);
    safeExpRamp(gain.gain, Math.max(MIN_EXP_GAIN, peakGain), startTime + atk);
    safeExpRamp(gain.gain, MIN_EXP_GAIN, startTime + dur);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(dest);

    src.start(startTime, offset);
    src.stop(startTime + dur + 0.03);
  }

  private schedulePitchDropOsc(opts: {
    ctx: AudioContext;
    dest: AudioNode;
    type: OscillatorType;
    startTime: number;
    durationSec: number;
    startHz: number;
    endHz: number;
    peakGain: number;
    attackSec?: number;
  }): void {
    const { ctx, dest, type, startTime, durationSec, startHz, endHz, peakGain, attackSec = 0.003 } = opts;
    const dur = Math.max(0.015, durationSec);
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(clamp(startHz, 20, 16000), startTime);
    safeExpRamp(osc.frequency, clamp(endHz, 20, 16000), startTime + dur);

    const gain = ctx.createGain();
    const atk = Math.min(dur * 0.35, Math.max(0.0015, attackSec));
    gain.gain.setValueAtTime(MIN_EXP_GAIN, startTime);
    safeExpRamp(gain.gain, peakGain, startTime + atk);
    safeExpRamp(gain.gain, MIN_EXP_GAIN, startTime + dur);

    osc.connect(gain);
    gain.connect(dest);

    osc.start(startTime);
    osc.stop(startTime + dur + 0.025);
  }

  private scheduleMetallicPartials(opts: {
    ctx: AudioContext;
    dest: AudioNode;
    startTime: number;
    freqsHz: readonly number[];
    durationSec: number;
    peakGain: number;
    attackSec?: number;
    pitchGlideRatio?: number;
  }): void {
    const {
      ctx,
      dest,
      startTime,
      freqsHz,
      durationSec,
      peakGain,
      attackSec = 0.004,
      pitchGlideRatio = 1.0,
    } = opts;
    if (freqsHz.length === 0) return;

    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.setValueAtTime(1200, startTime);
    hp.connect(dest);

    const perPartialGain = peakGain / Math.sqrt(freqsHz.length);
    for (let i = 0; i < freqsHz.length; i++) {
      const f0 = clamp(jitter(freqsHz[i], 0.025), 250, 15000);
      const dur = Math.max(0.025, durationSec * (1 - i * 0.14));
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f0, startTime);
      if (pitchGlideRatio !== 1.0) {
        safeExpRamp(osc.frequency, clamp(f0 * pitchGlideRatio, 250, 16000), startTime + dur);
      }

      const g = ctx.createGain();
      const atk = Math.min(dur * 0.3, Math.max(0.0015, attackSec));
      g.gain.setValueAtTime(MIN_EXP_GAIN, startTime);
      safeExpRamp(g.gain, perPartialGain * Math.pow(0.76, i), startTime + atk);
      safeExpRamp(g.gain, MIN_EXP_GAIN, startTime + dur);

      osc.connect(g);
      g.connect(hp);
      osc.start(startTime);
      osc.stop(startTime + dur + 0.02);
    }
  }

  // ---------------------------------------------------------------------------
  // 1. Weapon-Specific Swing / Whoosh
  // ---------------------------------------------------------------------------

  /**
   * Synthesizes a dynamic, weapon-specific air swing / whoosh scaled by swing force.
   */
  playSwing(weaponId: MeleeWeaponId, swingForceN = 320): void {
    try {
      const ready = this.ensureReady();
      if (!ready) return;
      const { ctx, noise, dest } = ready;
      const now = ctx.currentTime;

      const force01 = clamp((swingForceN - 80) / 620, 0, 1);
      const gainScale = 0.56 + force01 * 0.48;
      const speedScale = 1.12 - force01 * 0.24; // stronger swings cut air faster

      switch (weaponId) {
        case 'box_cutter': {
          // Tight, rapid high-frequency zip
          const dur = 0.135 * speedScale;
          const hp = ctx.createBiquadFilter();
          hp.type = 'highpass';
          hp.frequency.setValueAtTime(920, now);
          hp.connect(dest);

          this.scheduleSweptNoise({
            ctx,
            dest: hp,
            buffer: noise.white,
            startTime: now,
            durationSec: dur,
            filterType: 'bandpass',
            startHz: jitter(1850),
            peakHz: jitter(4700 + force01 * 900),
            endHz: jitter(2350),
            peakRatio: 0.36,
            q: 3.4,
            peakGain: 0.36 * gainScale,
            attackSec: 0.018,
          });
          // Delicate thin-razor edge zip harmonic
          this.schedulePitchDropOsc({
            ctx,
            dest: hp,
            type: 'triangle',
            startTime: now + 0.01,
            durationSec: dur * 0.65,
            startHz: jitter(3600),
            endHz: jitter(5100),
            peakGain: 0.032 * gainScale,
            attackSec: 0.014,
          });
          break;
        }

        case 'katana': {
          // Fast, sharp high-velocity air-whistle (tachikaze) + subtle high-Q forged steel shing
          const dur = 0.27 * speedScale;
          // High-Q blade-groove whistle
          this.scheduleSweptNoise({
            ctx,
            dest,
            buffer: noise.white,
            startTime: now,
            durationSec: dur,
            filterType: 'bandpass',
            startHz: jitter(860),
            peakHz: jitter(3250 + force01 * 1150),
            endHz: jitter(1080),
            peakRatio: 0.44,
            q: 5.2 + force01 * 2.2,
            peakGain: 0.42 * gainScale,
            attackSec: 0.032,
          });
          // Wide air shear body
          this.scheduleSweptNoise({
            ctx,
            dest,
            buffer: noise.pink,
            startTime: now,
            durationSec: dur * 1.08,
            filterType: 'bandpass',
            startHz: jitter(420),
            peakHz: jitter(1540 + force01 * 480),
            endHz: jitter(360),
            peakRatio: 0.46,
            q: 1.4,
            peakGain: 0.34 * gainScale,
            attackSec: 0.04,
          });
          // Subtle high-Q steel resonance (shing) scaled by force
          this.scheduleMetallicPartials({
            ctx,
            dest,
            startTime: now + 0.018,
            freqsHz: [2680, 4210, 6180],
            durationSec: 0.22 + force01 * 0.09,
            peakGain: (0.038 + force01 * 0.048) * gainScale,
            attackSec: 0.022,
            pitchGlideRatio: 1.035,
          });
          break;
        }

        case 'machete': {
          // Wide, medium-low heavy blade sweep
          const dur = 0.32 * speedScale;
          this.scheduleSweptNoise({
            ctx,
            dest,
            buffer: noise.brown,
            startTime: now,
            durationSec: dur,
            filterType: 'bandpass',
            startHz: jitter(210),
            peakHz: jitter(740 + force01 * 260),
            endHz: jitter(220),
            peakRatio: 0.45,
            q: 1.25,
            peakGain: 0.56 * gainScale,
            attackSec: 0.048,
          });
          this.scheduleSweptNoise({
            ctx,
            dest,
            buffer: noise.pink,
            startTime: now + 0.015,
            durationSec: dur * 0.88,
            filterType: 'bandpass',
            startHz: jitter(580),
            peakHz: jitter(1580 + force01 * 420),
            endHz: jitter(480),
            peakRatio: 0.44,
            q: 2.1,
            peakGain: 0.36 * gainScale,
            attackSec: 0.036,
          });
          // Broad blade low-mid air vortex hum
          this.schedulePitchDropOsc({
            ctx,
            dest,
            type: 'sine',
            startTime: now + 0.02,
            durationSec: dur * 0.78,
            startHz: jitter(165 + force01 * 40),
            endHz: jitter(88),
            peakGain: 0.11 * gainScale,
            attackSec: 0.045,
          });
          break;
        }

        case 'meat_cleaver':
        case 'hatchet': {
          // Deep, weighty chopping air thump (hatchet deeper & weightier than cleaver)
          const isHatchet = weaponId === 'hatchet';
          const dur = (isHatchet ? 0.38 : 0.33) * speedScale;

          this.scheduleSweptNoise({
            ctx,
            dest,
            buffer: noise.brown,
            startTime: now,
            durationSec: dur,
            filterType: 'bandpass',
            startHz: jitter(isHatchet ? 95 : 118),
            peakHz: jitter((isHatchet ? 340 : 420) + force01 * 130),
            endHz: jitter(isHatchet ? 84 : 102),
            peakRatio: 0.48,
            q: 1.05,
            peakGain: (isHatchet ? 0.68 : 0.6) * gainScale,
            attackSec: 0.055,
          });
          // Coarse chopping edge air rush
          this.scheduleSweptNoise({
            ctx,
            dest,
            buffer: noise.pink,
            startTime: now + 0.02,
            durationSec: dur * 0.82,
            filterType: 'bandpass',
            startHz: jitter(isHatchet ? 280 : 350),
            peakHz: jitter((isHatchet ? 820 : 1020) + force01 * 280),
            endHz: jitter(230),
            peakRatio: 0.45,
            q: 1.55,
            peakGain: 0.36 * gainScale,
            attackSec: 0.042,
          });
          // Heavy chopping air-mass sub-vortex thump
          this.schedulePitchDropOsc({
            ctx,
            dest,
            type: 'triangle',
            startTime: now + 0.03,
            durationSec: dur * 0.72,
            startHz: jitter((isHatchet ? 112 : 134) + force01 * 24),
            endHz: jitter(isHatchet ? 44 : 54),
            peakGain: (isHatchet ? 0.24 : 0.19) * gainScale,
            attackSec: 0.045,
          });
          break;
        }

        case 'ice_pick':
        case 'pocket_knife':
        case 'dagger': {
          // Slender, dart-like quick swish (used on Stab thrust lead-in)
          const isNeedle = weaponId === 'ice_pick';
          const dur = (isNeedle ? 0.14 : 0.18) * speedScale;
          this.scheduleSweptNoise({
            ctx,
            dest,
            buffer: noise.white,
            startTime: now,
            durationSec: dur,
            filterType: 'bandpass',
            startHz: jitter(isNeedle ? 1400 : 950),
            peakHz: jitter((isNeedle ? 3900 : 2950) + force01 * 700),
            endHz: jitter(isNeedle ? 1600 : 1050),
            peakRatio: 0.38,
            q: isNeedle ? 3.8 : 2.6,
            peakGain: 0.28 * gainScale,
            attackSec: 0.02,
          });
          break;
        }

        case 'combat_knife':
        case 'chef_knife':
        default: {
          // Crisp, nimble thin-steel swish (combat_knife slightly heavier/lower)
          const isCombat = weaponId === 'combat_knife';
          const dur = (isCombat ? 0.23 : 0.2) * speedScale;
          this.scheduleSweptNoise({
            ctx,
            dest,
            buffer: noise.pink,
            startTime: now,
            durationSec: dur,
            filterType: 'bandpass',
            startHz: jitter(isCombat ? 520 : 660),
            peakHz: jitter((isCombat ? 1850 : 2300) + force01 * 620),
            endHz: jitter(isCombat ? 540 : 700),
            peakRatio: 0.42,
            q: 2.0,
            peakGain: 0.4 * gainScale,
            attackSec: 0.028,
          });
          // Crisp thin-steel edge air hiss
          this.scheduleSweptNoise({
            ctx,
            dest,
            buffer: noise.white,
            startTime: now + 0.012,
            durationSec: dur * 0.78,
            filterType: 'bandpass',
            startHz: jitter(2250),
            peakHz: jitter(4150 + force01 * 750),
            endHz: jitter(1650),
            peakRatio: 0.4,
            q: 3.3,
            peakGain: 0.22 * gainScale,
            attackSec: 0.02,
          });
          // Faint thin-steel shimmer
          this.scheduleMetallicPartials({
            ctx,
            dest,
            startTime: now + 0.015,
            freqsHz: [2980, 4620],
            durationSec: 0.095,
            peakGain: 0.024 * gainScale,
            attackSec: 0.012,
            pitchGlideRatio: 1.02,
          });
          break;
        }
      }
    } catch {
      // Never block or throw on audio failure
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Flesh Slice & Impact + 3-Tier Bone Audio
  // ---------------------------------------------------------------------------

  /**
   * Layered wet tearing/slicing noise (swept bandpass 500–2200 Hz) + wet squelch transient
   * + low-end kinetic thud (65–120 Hz pitch drop) + 3-tier bone audio (score / kerf / fracture).
   */
  playSlashImpact(
    weaponId: MeleeWeaponId,
    depthCm: number,
    swingForceN: number,
    boneTier: BoneDamageTier
  ): void {
    try {
      const ready = this.ensureReady();
      if (!ready) return;
      const { ctx, noise, dest } = ready;
      const now = ctx.currentTime;

      const depth01 = clamp(depthCm / 12, 0.08, 1.0);
      const force01 = clamp((swingForceN - 80) / 620, 0, 1);
      const isHeavyChop = weaponId === 'meat_cleaver' || weaponId === 'hatchet';
      const isLightRazor = weaponId === 'box_cutter';
      const isMachete = weaponId === 'machete';

      const sliceDur = 0.14 + depth01 * 0.22 + (isHeavyChop ? 0.05 : 0);
      const weightMult = isHeavyChop ? 1.25 : isMachete ? 1.1 : isLightRazor ? 0.58 : 0.92;

      // Layer A: Wet tearing / slicing noise (swept bandpass 500–2200 Hz)
      this.scheduleSweptNoise({
        ctx,
        dest,
        buffer: noise.pink,
        startTime: now,
        durationSec: sliceDur,
        filterType: 'bandpass',
        startHz: jitter(isLightRazor ? 2200 : 1950),
        peakHz: jitter(1280 + force01 * 480),
        endHz: jitter(520 + (1 - depth01) * 260),
        peakRatio: 0.24,
        q: isLightRazor ? 2.6 : 1.75,
        peakGain: (0.42 + depth01 * 0.34) * (0.72 + force01 * 0.32),
        attackSec: 0.008,
      });

      // Layer B: Fibrous wet tissue shear (crackle noise formant sweep)
      this.scheduleSweptNoise({
        ctx,
        dest,
        buffer: noise.crackle,
        startTime: now + 0.006,
        durationSec: sliceDur * 0.92,
        filterType: 'bandpass',
        startHz: jitter(1720),
        peakHz: jitter(960),
        endHz: jitter(540),
        peakRatio: 0.35,
        q: 2.9,
        peakGain: (0.3 + depth01 * 0.3) * (0.75 + force01 * 0.25),
        attackSec: 0.01,
      });

      // Layer C: Wet squelch transient (resonant fluid separation chirp + crackle pop)
      this.synthesizeWetSquelch(ctx, dest, noise, now + 0.014, 0.24 + depth01 * 0.32, 0.075 + depth01 * 0.05);
      if (depth01 > 0.32) {
        this.synthesizeWetSquelch(ctx, dest, noise, now + 0.062, 0.16 + depth01 * 0.22, 0.085);
      }

      // Layer D: Low-end kinetic thud (65–120 Hz pitch drop scaled by depth & force)
      const thudStartHz = isHeavyChop ? 108 : isLightRazor ? 120 : 114;
      const thudEndHz = isHeavyChop ? 46 : isLightRazor ? 72 : 62;
      const thudGain = clamp((0.18 + depth01 * 0.34 + force01 * 0.24) * weightMult, 0.12, 0.78);
      this.schedulePitchDropOsc({
        ctx,
        dest,
        type: isHeavyChop ? 'triangle' : 'sine',
        startTime: now,
        durationSec: 0.095 + depth01 * 0.085 + (isHeavyChop ? 0.045 : 0),
        startHz: jitter(thudStartHz, 0.05),
        endHz: jitter(thudEndHz, 0.05),
        peakGain: thudGain,
        attackSec: 0.003,
      });

      // Sub-body flesh impact cushion (lowpassed brown noise)
      this.scheduleSweptNoise({
        ctx,
        dest,
        buffer: noise.brown,
        startTime: now,
        durationSec: 0.1 + depth01 * 0.08,
        filterType: 'lowpass',
        startHz: jitter(isHeavyChop ? 290 : 230),
        peakHz: jitter(180),
        endHz: jitter(78),
        peakRatio: 0.25,
        q: 0.85,
        peakGain: clamp(0.32 * weightMult * (0.55 + force01 * 0.45), 0.12, 0.62),
        attackSec: 0.004,
      });

      // Layer E: 3-tier bone audio if struck at contact
      if (boneTier !== 'none') {
        this.synthesizeBoneLayer(ctx, dest, noise, now + 0.022, boneTier, force01, isHeavyChop ? 1.15 : 1.0);
      }
    } catch {
      // Never block or throw on audio failure
    }
  }

  /**
   * Standalone 3-tier bone impact synthesizer (used by SlashController for exact mid-swing
   * hit-stop synchronization when the blade hits cortical bone partway along a cut arc).
   */
  playBoneImpact(boneTier: BoneDamageTier, swingForceN = 320): void {
    try {
      if (boneTier === 'none') return;
      const ready = this.ensureReady();
      if (!ready) return;
      const { ctx, noise, dest } = ready;
      const force01 = clamp((swingForceN - 80) / 620, 0, 1);
      this.synthesizeBoneLayer(ctx, dest, noise, ctx.currentTime, boneTier, force01, 1.0);
    } catch {
      // Never block or throw on audio failure
    }
  }

  private synthesizeWetSquelch(
    ctx: AudioContext,
    dest: AudioNode,
    noise: NoiseBank,
    startTime: number,
    gainLevel: number,
    durationSec: number
  ): void {
    this.scheduleSweptNoise({
      ctx,
      dest,
      buffer: noise.crackle,
      startTime,
      durationSec,
      filterType: 'bandpass',
      startHz: jitter(520),
      peakHz: jitter(1420),
      endHz: jitter(610),
      peakRatio: 0.45,
      q: 5.8,
      peakGain: gainLevel,
      attackSec: 0.009,
    });

    // Subtle organic fluid-bubble pitch dip/rise
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(jitter(640, 0.08), startTime);
    safeExpRamp(osc.frequency, jitter(260, 0.08), startTime + durationSec * 0.42);
    safeExpRamp(osc.frequency, jitter(880, 0.08), startTime + durationSec);

    const g = ctx.createGain();
    g.gain.setValueAtTime(MIN_EXP_GAIN, startTime);
    safeExpRamp(g.gain, gainLevel * 0.22, startTime + durationSec * 0.35);
    safeExpRamp(g.gain, MIN_EXP_GAIN, startTime + durationSec);

    osc.connect(g);
    g.connect(dest);
    osc.start(startTime);
    osc.stop(startTime + durationSec + 0.02);
  }

  private synthesizeBoneLayer(
    ctx: AudioContext,
    dest: AudioNode,
    noise: NoiseBank,
    startTime: number,
    tier: Exclude<BoneDamageTier, 'none'>,
    force01: number,
    intensityMult: number
  ): void {
    const scale = (0.72 + force01 * 0.36) * intensityMult;

    if (tier === 'score') {
      // Tier 1 (score): sharp high-frequency dry metallic scrape / tick
      this.scheduleSweptNoise({
        ctx,
        dest,
        buffer: noise.white,
        startTime,
        durationSec: 0.042,
        filterType: 'highpass',
        startHz: jitter(3400),
        peakHz: jitter(4200),
        endHz: jitter(2900),
        peakRatio: 0.3,
        q: 1.8,
        peakGain: 0.32 * scale,
        attackSec: 0.002,
      });
      // Dry cortical blade scrape
      this.scheduleSweptNoise({
        ctx,
        dest,
        buffer: noise.white,
        startTime: startTime + 0.008,
        durationSec: 0.075,
        filterType: 'bandpass',
        startHz: jitter(2350),
        peakHz: jitter(3900),
        endHz: jitter(2800),
        peakRatio: 0.55,
        q: 4.8,
        peakGain: 0.24 * scale,
        attackSec: 0.005,
      });
      // Crisp dry steel-on-bone tick partials
      this.scheduleMetallicPartials({
        ctx,
        dest,
        startTime,
        freqsHz: [2920, 4540, 6280],
        durationSec: 0.055,
        peakGain: 0.14 * scale,
        attackSec: 0.0015,
      });
      return;
    }

    if (tier === 'kerf') {
      // Tier 2 (kerf): heavy dull brittle crunch
      const offsets = [0, 0.017, 0.036];
      const bands = [840, 1780, 1180];
      for (let i = 0; i < offsets.length; i++) {
        this.scheduleSweptNoise({
          ctx,
          dest,
          buffer: i % 2 === 0 ? noise.crackle : noise.white,
          startTime: startTime + offsets[i],
          durationSec: 0.058 + i * 0.01,
          filterType: 'bandpass',
          startHz: jitter(bands[i] * 1.25),
          peakHz: jitter(bands[i]),
          endHz: jitter(bands[i] * 0.62),
          peakRatio: 0.3,
          q: 2.9,
          peakGain: (0.48 - i * 0.08) * scale,
          attackSec: 0.0025,
        });
      }
      // Heavy dull cortical bite thump
      this.schedulePitchDropOsc({
        ctx,
        dest,
        type: 'triangle',
        startTime,
        durationSec: 0.095,
        startHz: jitter(188),
        endHz: jitter(68),
        peakGain: 0.36 * scale,
        attackSec: 0.002,
      });
      return;
    }

    // Tier 3 (fracture): multi-transient sharp bone snap/crack + deep resonance
    const crackTimings = [0, 0.013, 0.029, 0.052];
    const crackFreqs = [1650, 2950, 1280, 2350];
    for (let i = 0; i < crackTimings.length; i++) {
      const isPrimary = i === 0 || i === 1;
      this.scheduleSweptNoise({
        ctx,
        dest,
        buffer: i % 2 === 0 ? noise.white : noise.crackle,
        startTime: startTime + crackTimings[i],
        durationSec: isPrimary ? 0.052 : 0.072,
        filterType: 'bandpass',
        startHz: jitter(crackFreqs[i] * 1.3),
        peakHz: jitter(crackFreqs[i]),
        endHz: jitter(crackFreqs[i] * 0.48),
        peakRatio: 0.22,
        q: isPrimary ? 2.1 : 3.2,
        peakGain: (isPrimary ? 0.68 : 0.44) * scale,
        attackSec: 0.0015,
      });
    }

    // Woody/calcified structural SNAP impulse
    this.schedulePitchDropOsc({
      ctx,
      dest,
      type: 'sawtooth',
      startTime,
      durationSec: 0.036,
      startHz: jitter(620),
      endHz: jitter(145),
      peakGain: 0.22 * scale,
      attackSec: 0.0015,
    });

    // Deep skeletal cavity resonance
    this.schedulePitchDropOsc({
      ctx,
      dest,
      type: 'sine',
      startTime: startTime + 0.004,
      durationSec: 0.22,
      startHz: jitter(158),
      endHz: jitter(48),
      peakGain: 0.48 * scale,
      attackSec: 0.003,
    });
    this.scheduleSweptNoise({
      ctx,
      dest,
      buffer: noise.brown,
      startTime: startTime + 0.008,
      durationSec: 0.24,
      filterType: 'lowpass',
      startHz: jitter(340),
      peakHz: jitter(220),
      endHz: jitter(82),
      peakRatio: 0.3,
      q: 1.0,
      peakGain: 0.38 * scale,
      attackSec: 0.005,
    });
  }

  // ---------------------------------------------------------------------------
  // 3. Dismemberment / Clean Sever Audio (Exported Ready for Upcoming System)
  // ---------------------------------------------------------------------------

  /**
   * Full dismemberment / clean sever sequence:
   * heavy surgical cleave + crisp deep bone snap + wet arterial hiss + delayed heavy limb drop thud.
   */
  playSeverImpact(zone: SeverZoneId, weaponId: MeleeWeaponId): void {
    try {
      const ready = this.ensureReady();
      if (!ready) return;
      const { ctx, noise, dest } = ready;
      const now = ctx.currentTime;
      const profile = getSeverZoneProfile(zone);

      // 1. Heavy surgical cleave (wide deep flesh shear + cleave punch)
      this.scheduleSweptNoise({
        ctx,
        dest,
        buffer: noise.pink,
        startTime: now,
        durationSec: 0.28,
        filterType: 'bandpass',
        startHz: jitter(2250),
        peakHz: jitter(1120),
        endHz: jitter(460),
        peakRatio: 0.26,
        q: 1.6,
        peakGain: 0.62 * profile.massScale,
        attackSec: 0.006,
      });
      this.scheduleSweptNoise({
        ctx,
        dest,
        buffer: noise.crackle,
        startTime: now + 0.008,
        durationSec: 0.24,
        filterType: 'bandpass',
        startHz: jitter(1850),
        peakHz: jitter(940),
        endHz: jitter(480),
        peakRatio: 0.34,
        q: 2.8,
        peakGain: 0.48 * profile.massScale,
        attackSec: 0.008,
      });
      this.schedulePitchDropOsc({
        ctx,
        dest,
        type: 'triangle',
        startTime: now,
        durationSec: 0.16,
        startHz: jitter(114),
        endHz: jitter(44),
        peakGain: 0.54 * profile.massScale,
        attackSec: 0.003,
      });
      if (weaponId === 'katana' || weaponId === 'machete' || weaponId === 'meat_cleaver') {
        this.scheduleMetallicPartials({
          ctx,
          dest,
          startTime: now + 0.005,
          freqsHz: weaponId === 'katana' ? [2760, 4340, 6220] : [1920, 3140],
          durationSec: 0.16,
          peakGain: weaponId === 'katana' ? 0.11 : 0.07,
          attackSec: 0.004,
        });
      }

      // 2. Crisp deep bone snap (+30 ms)
      this.synthesizeBoneLayer(ctx, dest, noise, now + 0.03, 'fracture', 0.95, 1.15 * profile.boneScale);

      // 3. Wet arterial hiss (+85 ms)
      this.synthesizeArterialSpray(ctx, dest, noise, now + 0.085, 0.92, 0.42);

      // 4. Delayed heavy thud for limb drop onto floor
      const dropTime = now + profile.dropDelaySec;
      this.schedulePitchDropOsc({
        ctx,
        dest,
        type: 'sine',
        startTime: dropTime,
        durationSec: 0.21,
        startHz: jitter(profile.dropFreqHz, 0.05),
        endHz: jitter(32, 0.06),
        peakGain: 0.58 * profile.massScale,
        attackSec: 0.004,
      });
      this.scheduleSweptNoise({
        ctx,
        dest,
        buffer: noise.brown,
        startTime: dropTime,
        durationSec: 0.19,
        filterType: 'lowpass',
        startHz: jitter(210),
        peakHz: jitter(145),
        endHz: jitter(62),
        peakRatio: 0.25,
        q: 0.8,
        peakGain: 0.46 * profile.massScale,
        attackSec: 0.005,
      });
      // Subtle secondary limb settle bounce + wet splash
      this.schedulePitchDropOsc({
        ctx,
        dest,
        type: 'sine',
        startTime: dropTime + 0.082,
        durationSec: 0.11,
        startHz: jitter(profile.dropFreqHz * 0.85),
        endHz: jitter(36),
        peakGain: 0.22 * profile.massScale,
        attackSec: 0.004,
      });
      this.synthesizeWetSquelch(ctx, dest, noise, dropTime + 0.015, 0.22 * profile.massScale, 0.09);
    } catch {
      // Never block or throw on audio failure
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Stab Mode Audio (Puncture, Bone Stop/Clink, Withdrawal Suction)
  // ---------------------------------------------------------------------------

  /**
   * Skin pop-through puncture + wet tissue slide + dull rib stop / metallic glance clink on bone.
   */
  playStabPuncture(weaponId: MeleeWeaponId, depthCm: number, hitBone: boolean): void {
    try {
      const ready = this.ensureReady();
      if (!ready) return;
      const { ctx, noise, dest } = ready;
      const now = ctx.currentTime;

      const depth01 = clamp(depthCm / 22, 0.1, 1.0);
      const isIcePick = weaponId === 'ice_pick';
      const isSerrated = weaponId === 'combat_knife';
      const isHeavyBlade = weaponId === 'katana' || weaponId === 'combat_knife' || weaponId === 'chef_knife';

      // Layer A: Taut skin pop-through puncture transient
      this.schedulePitchDropOsc({
        ctx,
        dest,
        type: 'triangle',
        startTime: now,
        durationSec: 0.042,
        startHz: jitter(isIcePick ? 320 : 255),
        endHz: jitter(isIcePick ? 105 : 78),
        peakGain: isIcePick ? 0.3 : 0.38,
        attackSec: 0.002,
      });
      this.scheduleSweptNoise({
        ctx,
        dest,
        buffer: noise.white,
        startTime: now,
        durationSec: 0.038,
        filterType: 'bandpass',
        startHz: jitter(isIcePick ? 2100 : 1480),
        peakHz: jitter(isIcePick ? 1650 : 1120),
        endHz: jitter(780),
        peakRatio: 0.3,
        q: 2.6,
        peakGain: 0.34,
        attackSec: 0.002,
      });

      // Layer B: Wet tissue slide along penetration depth
      const slideDur = 0.11 + depth01 * 0.17;
      this.scheduleSweptNoise({
        ctx,
        dest,
        buffer: noise.pink,
        startTime: now + 0.016,
        durationSec: slideDur,
        filterType: 'bandpass',
        startHz: jitter(isIcePick ? 2150 : 1720),
        peakHz: jitter(isIcePick ? 1280 : 940),
        endHz: jitter(510),
        peakRatio: 0.32,
        q: isIcePick ? 3.2 : 2.3,
        peakGain: (isIcePick ? 0.24 : 0.36) + depth01 * 0.22,
        attackSec: 0.014,
      });

      // Viscera wet squelch / serrated tissue drag
      this.scheduleSweptNoise({
        ctx,
        dest,
        buffer: noise.crackle,
        startTime: now + 0.022,
        durationSec: slideDur * 0.9,
        filterType: 'bandpass',
        startHz: jitter(isSerrated ? 1580 : 1120),
        peakHz: jitter(isSerrated ? 860 : 620),
        endHz: jitter(360),
        peakRatio: 0.4,
        q: isSerrated ? 2.4 : 3.8,
        peakGain: (isSerrated ? 0.34 : 0.22) + depth01 * 0.18,
        attackSec: 0.015,
      });

      // Layer C: Controlled body-impact low thud
      this.schedulePitchDropOsc({
        ctx,
        dest,
        type: 'sine',
        startTime: now + 0.006,
        durationSec: 0.095 + depth01 * 0.06,
        startHz: jitter(isHeavyBlade ? 96 : 112),
        endHz: jitter(46),
        peakGain: (isIcePick ? 0.16 : 0.28) + depth01 * 0.22,
        attackSec: 0.004,
      });

      // Layer D: Dull rib-stop arrest & metallic glance clink when striking bone
      if (hitBone) {
        const boneTime = now + 0.07 + depth01 * 0.085;
        // Dull rib stop thud
        this.schedulePitchDropOsc({
          ctx,
          dest,
          type: 'triangle',
          startTime: boneTime,
          durationSec: 0.075,
          startHz: jitter(195),
          endHz: jitter(74),
          peakGain: 0.34,
          attackSec: 0.002,
        });
        // Cortical bone stop crunch-tick
        this.scheduleSweptNoise({
          ctx,
          dest,
          buffer: noise.white,
          startTime: boneTime,
          durationSec: 0.048,
          filterType: 'bandpass',
          startHz: jitter(2600),
          peakHz: jitter(1850),
          endHz: jitter(1100),
          peakRatio: 0.3,
          q: 3.4,
          peakGain: 0.32,
          attackSec: 0.002,
        });
        // Metallic steel-on-bone glance clink
        this.scheduleMetallicPartials({
          ctx,
          dest,
          startTime: boneTime + 0.002,
          freqsHz: isIcePick ? [3120, 4980, 6840] : [2360, 3820, 5480],
          durationSec: 0.11,
          peakGain: 0.16,
          attackSec: 0.0015,
          pitchGlideRatio: 0.992,
        });
      }
    } catch {
      // Never block or throw on audio failure
    }
  }

  /**
   * Wet suction squelch and tissue-unseal sound when withdrawing an embedded blade.
   */
  playBladeWithdraw(depthCm: number): void {
    try {
      const ready = this.ensureReady();
      if (!ready) return;
      const { ctx, noise, dest } = ready;
      const now = ctx.currentTime;

      const depth01 = clamp(depthCm / 20, 0.12, 1.0);
      const dur = 0.2 + depth01 * 0.18;

      // Rising vacuum-suction wet slide through tissue channel
      this.scheduleSweptNoise({
        ctx,
        dest,
        buffer: noise.pink,
        startTime: now,
        durationSec: dur,
        filterType: 'bandpass',
        startHz: jitter(420),
        peakHz: jitter(1580 + depth01 * 320),
        endHz: jitter(640),
        peakRatio: 0.62,
        q: 4.1,
        peakGain: 0.3 + depth01 * 0.22,
        attackSec: 0.035,
      });

      // Wet crackle / fluid-film separation along steel flat
      this.scheduleSweptNoise({
        ctx,
        dest,
        buffer: noise.crackle,
        startTime: now + 0.02,
        durationSec: dur * 0.92,
        filterType: 'bandpass',
        startHz: jitter(680),
        peakHz: jitter(1820),
        endHz: jitter(820),
        peakRatio: 0.58,
        q: 4.8,
        peakGain: 0.24 + depth01 * 0.18,
        attackSec: 0.03,
      });

      // Negative-pressure "schluck" unseal squelch near blade tip exit
      const popTime = now + dur * 0.58;
      const popDur = 0.085;
      this.scheduleSweptNoise({
        ctx,
        dest,
        buffer: noise.crackle,
        startTime: popTime,
        durationSec: popDur,
        filterType: 'bandpass',
        startHz: jitter(360),
        peakHz: jitter(1220),
        endHz: jitter(520),
        peakRatio: 0.45,
        q: 6.8,
        peakGain: 0.32 + depth01 * 0.16,
        attackSec: 0.012,
      });
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(jitter(195), popTime);
      safeExpRamp(osc.frequency, jitter(510), popTime + popDur * 0.48);
      safeExpRamp(osc.frequency, jitter(220), popTime + popDur);

      const g = ctx.createGain();
      g.gain.setValueAtTime(MIN_EXP_GAIN, popTime);
      safeExpRamp(g.gain, 0.11 + depth01 * 0.06, popTime + popDur * 0.36);
      safeExpRamp(g.gain, MIN_EXP_GAIN, popTime + popDur);

      osc.connect(g);
      g.connect(dest);
      osc.start(popTime);
      osc.stop(popTime + popDur + 0.02);

      // Faint metallic steel-slide whisper
      this.scheduleSweptNoise({
        ctx,
        dest,
        buffer: noise.white,
        startTime: now + 0.015,
        durationSec: dur * 0.72,
        filterType: 'bandpass',
        startHz: jitter(2600),
        peakHz: jitter(2100),
        endHz: jitter(1450),
        peakRatio: 0.5,
        q: 3.5,
        peakGain: 0.065,
        attackSec: 0.025,
      });
    } catch {
      // Never block or throw on audio failure
    }
  }

  // ---------------------------------------------------------------------------
  // 5. Arterial Spurt / Blood Drip Accent
  // ---------------------------------------------------------------------------

  /**
   * Subtle wet pressurized systolic spray pulse when major vessels or the heart are severed.
   */
  playArterialSpurt(intensity01 = 0.75): void {
    try {
      const ready = this.ensureReady();
      if (!ready) return;
      const { ctx, noise, dest } = ready;
      const intensity = clamp(intensity01, 0.2, 1.0);
      this.synthesizeArterialSpray(ctx, dest, noise, ctx.currentTime, intensity, 0.26);
    } catch {
      // Never block or throw on audio failure
    }
  }

  private synthesizeArterialSpray(
    ctx: AudioContext,
    dest: AudioNode,
    noise: NoiseBank,
    startTime: number,
    intensity: number,
    durationSec: number
  ): void {
    // Primary systolic pressurized mist spray
    this.scheduleSweptNoise({
      ctx,
      dest,
      buffer: noise.white,
      startTime,
      durationSec,
      filterType: 'bandpass',
      startHz: jitter(1550),
      peakHz: jitter(2650),
      endHz: jitter(1050),
      peakRatio: 0.28,
      q: 2.1,
      peakGain: 0.21 * intensity,
      attackSec: 0.018,
    });

    // Warm wet liquid jet body
    this.scheduleSweptNoise({
      ctx,
      dest,
      buffer: noise.pink,
      startTime,
      durationSec: durationSec * 0.95,
      filterType: 'bandpass',
      startHz: jitter(740),
      peakHz: jitter(920),
      endHz: jitter(460),
      peakRatio: 0.35,
      q: 3.4,
      peakGain: 0.18 * intensity,
      attackSec: 0.02,
    });

    // Fine wet blood-droplet spatter accents
    this.scheduleSweptNoise({
      ctx,
      dest,
      buffer: noise.crackle,
      startTime: startTime + 0.025,
      durationSec: durationSec * 1.1,
      filterType: 'highpass',
      startHz: jitter(2900),
      peakHz: jitter(3400),
      endHz: jitter(2400),
      peakRatio: 0.4,
      q: 1.2,
      peakGain: 0.14 * intensity,
      attackSec: 0.015,
    });

    // Softer secondary dicrotic systolic pulse
    const pulse2 = startTime + durationSec * 0.58;
    this.scheduleSweptNoise({
      ctx,
      dest,
      buffer: noise.white,
      startTime: pulse2,
      durationSec: durationSec * 0.72,
      filterType: 'bandpass',
      startHz: jitter(1350),
      peakHz: jitter(2150),
      endHz: jitter(920),
      peakRatio: 0.3,
      q: 2.3,
      peakGain: 0.11 * intensity,
      attackSec: 0.016,
    });
  }
}

export const meleeAudioEngine = new MeleeAudioEngine();

export function getMeleeAudioEngine(): MeleeAudioEngine {
  return meleeAudioEngine;
}
