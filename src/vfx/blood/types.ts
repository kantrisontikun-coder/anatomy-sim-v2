import type { AbstractMesh, Vector3 } from '@babylonjs/core';
import type { GraphicsQualityMode, VitalsSnapshot } from '../../types';
import type { ArterialSpurtPoint, SeverableZoneId } from '../../dismembermentEngine';

/** Adaptive performance profile distinguishing full desktop 100% vs mobile/smooth ~55-65% caps. */
export type BloodVfxTier = 'desktop' | 'mobile';

export interface BloodVfxCaps {
  readonly maxStreaks: number;
  readonly maxHeavyDrops: number;
  readonly maxMist: number;
  readonly maxRadialDecals: number;
  readonly maxStreakDecals: number;
  readonly maxBlotchDecals: number;
  readonly maxDrips: number;
  readonly maxPools: number;
  readonly maxEmitters: number;
  readonly maxRaysPerFrame: number;
  readonly volumeMultiplier: number;
}

export const DESKTOP_BLOOD_CAPS: BloodVfxCaps = {
  maxStreaks: 640,
  maxHeavyDrops: 380,
  maxMist: 420,
  maxRadialDecals: 240,
  maxStreakDecals: 300,
  maxBlotchDecals: 160,
  maxDrips: 180,
  maxPools: 18,
  maxEmitters: 22,
  maxRaysPerFrame: 48,
  volumeMultiplier: 1.0,
};

export const MOBILE_BLOOD_CAPS: BloodVfxCaps = {
  maxStreaks: 380,
  maxHeavyDrops: 220,
  maxMist: 240,
  maxRadialDecals: 140,
  maxStreakDecals: 180,
  maxBlotchDecals: 96,
  maxDrips: 108,
  maxPools: 12,
  maxEmitters: 13,
  maxRaysPerFrame: 22,
  volumeMultiplier: 0.62,
};

/** Detects mobile / narrow-touch viewports so adaptive density kicks in automatically. */
export function resolveBloodVfxTier(mode: GraphicsQualityMode): BloodVfxTier {
  if (mode === 'smooth') return 'mobile';
  if (typeof window !== 'undefined') {
    const narrow = window.innerWidth <= 900;
    const coarse =
      typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    if (narrow && coarse) return 'mobile';
  }
  return 'desktop';
}

export function getCapsForTier(tier: BloodVfxTier): BloodVfxCaps {
  return tier === 'mobile' ? MOBILE_BLOOD_CAPS : DESKTOP_BLOOD_CAPS;
}

/** Forensic crimson RGBA palette calibrated for front-lit Babylon PBR + ACES filmic ThinInstance buffers. */
export const FORENSIC_BLOOD_COLORS = {
  /** Bright oxygenated arterial crimson (#a80810) */
  arterialBright: [0.56, 0.018, 0.026] as const,
  /** Rich arterial mid-crimson (#8f060c) */
  arterialCore: [0.40, 0.012, 0.018] as const,
  /** Deep deoxygenated venous crimson (#5c0408) */
  venousCore: [0.22, 0.006, 0.011] as const,
  /** Thick coagulating dark crimson (#3b0205) */
  venousDark: [0.14, 0.004, 0.007] as const,
  /** Fine translucent aerosol mist (#b80b12) */
  mistArterial: [0.56, 0.022, 0.030] as const,
  /** Darker venous spray mist (#6e050b) */
  mistVenous: [0.30, 0.010, 0.016] as const,
} as const;

export type ImpactSurfaceKind = 'floor' | 'wall' | 'prop' | 'character';

export interface BloodSurfaceHit {
  readonly point: Vector3;
  readonly normal: Vector3;
  readonly kind: ImpactSurfaceKind;
  readonly mesh: AbstractMesh | null;
}

export interface FirearmEntryBloodEvent {
  readonly woundId: string;
  readonly position: Vector3;
  readonly normal: Vector3;
  readonly isArterial: boolean;
  readonly impactEnergyJ: number;
  readonly isContactRange: boolean;
  readonly isShotgun: boolean;
  readonly isHighVelocity: boolean;
}

export interface FirearmExitBloodEvent {
  readonly woundId: string;
  readonly position: Vector3;
  readonly normal: Vector3;
  readonly projectileDir: Vector3;
  readonly isArterial: boolean;
  readonly residualVelocityMs: number;
  readonly impactEnergyJ: number;
  readonly exitToEntryRatio: number;
  readonly hitBone: boolean;
}

export interface SlashCastOffBloodEvent {
  readonly woundId: string;
  readonly arcPoints: readonly Vector3[];
  readonly arcNormals: readonly Vector3[];
  readonly slashDir: Vector3;
  readonly swingForceN: number;
  readonly maxDepthCm: number;
  readonly isArterial: boolean;
}

export interface DismembermentBloodEvent {
  readonly woundId: string;
  readonly zone: SeverableZoneId;
  readonly stumpWorldPosition: Vector3;
  readonly stumpOutwardNormal: Vector3;
  readonly arterialSpurtPoints: readonly ArterialSpurtPoint[];
  readonly slashDir: Vector3;
  readonly swingForceN: number;
}

export interface StabBloodEvent {
  readonly woundId: string;
  readonly position: Vector3;
  readonly normal: Vector3;
  readonly isArterial: boolean;
  readonly isEmbedded: boolean;
  readonly isExit: boolean;
  readonly depthCm: number;
}

export interface WeaponBladeEmissionState {
  readonly active: boolean;
  readonly tipWorld: Vector3;
  readonly forwardWorld: Vector3;
  readonly coatLengthWorld: number;
  readonly intensity01: number;
  readonly isSwinging: boolean;
}

export interface BloodVfxMetrics {
  readonly tier: BloodVfxTier;
  readonly activeStreaks: number;
  readonly activeHeavyDrops: number;
  readonly activeMist: number;
  readonly totalDecals: number;
  readonly activeDrips: number;
  readonly activePools: number;
  readonly activeEmitters: number;
  readonly totalFloorVolumeMl: number;
}

export interface HemodynamicDrive {
  readonly heartRateBpm: number;
  readonly bpFactor: number;
  readonly systolicWave: number;
  readonly volumeFactor: number;
  readonly exsanguinating: boolean;
  readonly cardiacArrest: boolean;
  readonly bloodLossMl: number;
}

/** Extracts normalized physiological drive from VitalsSnapshot with safe fallbacks. */
export function computeHemodynamicDrive(
  vitals: VitalsSnapshot | null | undefined,
  pulseClockSec: number
): HemodynamicDrive {
  const hrBpm = vitals && Number.isFinite(vitals.hrBpm) ? Math.max(0, vitals.hrBpm) : 82;
  const bpSys = vitals && Number.isFinite(vitals.bpSys) ? Math.max(0, vitals.bpSys) : 118;
  const bloodLossMl =
    vitals && Number.isFinite(vitals.bloodLossMl) ? Math.max(0, vitals.bloodLossMl) : 0;
  const bloodLossPct =
    vitals && Number.isFinite(vitals.bloodLossPct)
      ? Math.max(0, Math.min(100, vitals.bloodLossPct))
      : Math.min(100, (bloodLossMl / 5000) * 100);
  const cardiacArrest = vitals?.statusColor === 'black' || hrBpm <= 8;

  // BP pressure factor scales jet speed & throw distance naturally down as BP collapses
  const bpFactor = cardiacArrest ? 0.08 : Math.max(0.16, Math.min(1.35, bpSys / 115));
  const volumeFactor = Math.max(0.08, Math.min(1.0, 1 - (bloodLossPct / 58) * 0.88));

  // Realistic arterial pressure waveform: sharp systolic peak (0..0.24) + dicrotic notch (0.28..0.44) + diastolic baseline
  let systolicWave = 0.14;
  if (!cardiacArrest) {
    const beatsPerSec = Math.max(0.45, hrBpm / 60);
    const phase = (pulseClockSec * beatsPerSec) % 1;
    if (phase < 0.24) {
      const s = Math.sin((phase / 0.24) * Math.PI);
      systolicWave = 0.18 + 0.82 * s * s;
    } else if (phase < 0.44) {
      const d = Math.sin(((phase - 0.24) / 0.2) * Math.PI);
      systolicWave = 0.16 + 0.26 * d;
    } else {
      systolicWave = 0.12;
    }
  }

  return {
    heartRateBpm: hrBpm,
    bpFactor,
    systolicWave,
    volumeFactor,
    exsanguinating: bloodLossPct >= 38,
    cardiacArrest,
    bloodLossMl,
  };
}
