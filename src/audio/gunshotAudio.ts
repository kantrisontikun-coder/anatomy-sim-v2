import { meleeAudioEngine } from '../meleeAudioEngine';
import type { WeaponSpec } from '../types';

/**
 * Procedural Web Audio API gunshot synthesizer (zero external audio files).
 * Generates distinct acoustic transients for pistols (9mm, .45 ACP),
 * supersonic rifles (5.56, 7.62), and 12-gauge shotguns (with pump-action tail).
 */
export class GunshotAudioSynth {
  private ctx: AudioContext | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private muted = false;

  private ensureContext(): AudioContext | null {
    if (this.muted) return null;
    if (typeof window === 'undefined') return null;

    try {
      if (!this.ctx) {
        const shared = meleeAudioEngine.getAudioContext();
        if (shared) {
          this.ctx = shared;
        } else {
          const AudioCtx =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
          if (!AudioCtx) return null;
          this.ctx = new AudioCtx();
        }
      }

      if (this.ctx.state === 'suspended') {
        void this.ctx.resume().catch(() => {});
      }

      if (!this.noiseBuffer) {
        const sr = this.ctx.sampleRate;
        const len = Math.floor(sr * 1.2);
        const buf = this.ctx.createBuffer(1, len, sr);
        const data = buf.getChannelData(0);
        for (let i = 0; i < len; i++) {
          data[i] = Math.random() * 2 - 1;
        }
        this.noiseBuffer = buf;
      }

      return this.ctx;
    } catch {
      return null;
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    meleeAudioEngine.setMuted(muted);
  }

  playShot(weapon: WeaponSpec, distanceMeters: number): void {
    try {
      const ctx = this.ensureContext();
      if (!ctx || !this.noiseBuffer) return;

      const now = ctx.currentTime;
      // Slight high-frequency attenuation with distance
      const distAtten = Math.max(0.55, 1 - (distanceMeters - 1) / 140);

      const master = ctx.createGain();
      master.gain.setValueAtTime(0.7 * distAtten, now);
      master.connect(ctx.destination);

      if (weapon.category === 'pistol') {
        const is45 = weapon.id === 'colt_m1911';
        this.playCrackLayer(ctx, master, now, is45 ? 1100 : 1800, is45 ? 0.17 : 0.13, 0.85);
        this.playPunchOsc(ctx, master, now, is45 ? 145 : 190, 42, is45 ? 0.14 : 0.10, 0.8);
        this.playTailNoise(ctx, master, now + 0.015, is45 ? 650 : 950, 0.24, 0.32);
      } else if (weapon.category === 'rifle') {
        const is762 = weapon.id === 'm24_762';
        // Supersonic ballistic whip + heavy muzzle blast + booming echo tail
        this.playCrackLayer(ctx, master, now, is762 ? 2200 : 3200, is762 ? 0.24 : 0.18, 1.0);
        this.playPunchOsc(ctx, master, now, is762 ? 130 : 175, 28, is762 ? 0.25 : 0.18, 1.0);
        this.playTailNoise(ctx, master, now + 0.02, is762 ? 780 : 1200, is762 ? 0.65 : 0.45, 0.55);
      } else {
        // 12-Gauge Shotgun: massive wide-band boom + deep chest thump + pump-action clack
        this.playCrackLayer(ctx, master, now, 1300, 0.34, 1.15);
        this.playPunchOsc(ctx, master, now, 120, 24, 0.32, 1.15);
        this.playTailNoise(ctx, master, now + 0.025, 520, 0.58, 0.68);
        // Mechanical pump-action "chk-chk"
        this.playMechanicalClick(ctx, master, now + 0.42, 2400, 0.055, 0.18);
        this.playMechanicalClick(ctx, master, now + 0.56, 3100, 0.06, 0.22);
      }
    } catch {
      // Never allow mobile audio restrictions to interrupt ballistics simulation
    }
  }

  private playCrackLayer(
    ctx: AudioContext,
    dest: AudioNode,
    startTime: number,
    cutoffHz: number,
    durationSec: number,
    peakGain: number
  ): void {
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer!;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(cutoffHz, startTime);
    filter.Q.setValueAtTime(0.7, startTime);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.001, startTime);
    gain.gain.exponentialRampToValueAtTime(peakGain, startTime + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + durationSec);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(dest);

    src.start(startTime);
    src.stop(startTime + durationSec + 0.02);
  }

  private playPunchOsc(
    ctx: AudioContext,
    dest: AudioNode,
    startTime: number,
    startFreq: number,
    endFreq: number,
    durationSec: number,
    peakGain: number
  ): void {
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(startFreq, startTime);
    osc.frequency.exponentialRampToValueAtTime(endFreq, startTime + durationSec);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(peakGain, startTime);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + durationSec);

    osc.connect(gain);
    gain.connect(dest);

    osc.start(startTime);
    osc.stop(startTime + durationSec + 0.02);
  }

  private playTailNoise(
    ctx: AudioContext,
    dest: AudioNode,
    startTime: number,
    lowpassHz: number,
    durationSec: number,
    peakGain: number
  ): void {
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer!;

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(lowpassHz, startTime);
    filter.frequency.exponentialRampToValueAtTime(160, startTime + durationSec);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(peakGain, startTime);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + durationSec);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(dest);

    src.start(startTime);
    src.stop(startTime + durationSec + 0.03);
  }

  private playMechanicalClick(
    ctx: AudioContext,
    dest: AudioNode,
    startTime: number,
    bandHz: number,
    durationSec: number,
    peakGain: number
  ): void {
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer!;

    const filter = ctx.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.setValueAtTime(bandHz, startTime);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.001, startTime);
    gain.gain.exponentialRampToValueAtTime(peakGain, startTime + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + durationSec);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(dest);

    src.start(startTime);
    src.stop(startTime + durationSec + 0.02);
  }
}
