import type { Mesh, Quaternion, Vector3 } from '@babylonjs/core';
import type { SlowMoSpeed } from '../types';
import type { BladePresetId } from './bladePresets';
import type { SlicePlan } from './slicePlan';
import type { SlashWeaponId } from './slashWeapons';

/** Shared slow-motion replay durations (matches Firearm mode speed selector, melee defaults to 'ultra' = 4.0s) */
export const MELEE_REPLAY_DURATIONS_SEC: Readonly<Record<SlowMoSpeed, number>> = {
  normal: 0.4,
  slow: 2.0,
  ultra: 4.0,
};

export interface MeleeReplayPhaseLabels {
  readonly phase1: string;
  readonly phase2: string;
  readonly phase3: string;
}

export const STAB_REPLAY_PHASES: MeleeReplayPhaseLabels = {
  phase1: '1/3 แทงเข้าผิวหนัง',
  phase2: '2/3 ทะลุเนื้อเยื่อ / อวัยวะ',
  phase3: '3/3 สุดด้าม / ปักคา',
};

export function createStabReplayPhases(
  isHiltStopped: boolean,
  actualDepthCm: number,
  withdrawInTimeline = false
): MeleeReplayPhaseLabels {
  return {
    phase1: STAB_REPLAY_PHASES.phase1,
    phase2: STAB_REPLAY_PHASES.phase2,
    phase3: withdrawInTimeline
      ? '3/3 ดึงอาวุธออก • เลือดออก ×2'
      : isHiltStopped
        ? '3/3 สุดด้าม / ปักคา'
        : `3/3 ปักคา (ลึก ${actualDepthCm.toFixed(1)} ซม.)`,
  };
}

export const SLASH_REPLAY_PHASES: MeleeReplayPhaseLabels = {
  phase1: '1/3 เงื้ออาวุธ',
  phase2: '2/3 คมมีดกรีดผ่านเนื้อเยื่อ',
  phase3: '3/3 สิ้นสุดแรงเหวี่ยง',
};

/**
 * Lightweight snapshot recorded at stab impact commit time.
 * Drives pure visual/kinematic playback and latest-attack wound/blood visibility without touching earlier wounds.
 */
export interface StabReplaySnapshot {
  readonly kind: 'stab';
  readonly woundId: string;
  readonly weaponId: BladePresetId;
  readonly entryPoint: Vector3;
  readonly forward: Vector3;
  readonly orientation: Quaternion;
  readonly bladeLengthWorld: number;
  /** Strictly clamped <= bladeLengthWorld so guard/ricasso z = 0 never passes entryPoint */
  readonly clampedEmbedDepthWorld: number;
  readonly approachPullbackWorld: number;
  /** Normalized progress t in [0.25, penetrationEndT] when blade tip reaches exit skin (> 1 if non-perforating) */
  readonly exitProgress: number;
  /** True when blade withdraws smoothly during [0.70, 1.00] and hides at t >= 0.99 */
  withdrawInTimeline: boolean;
  /** End of penetration phase: 0.70 for immediate/withdrawn replay, 0.75 for embedded replay */
  penetrationEndT: number;
  readonly stainTarget: number;
  readonly maxDepthRatio: number;
  readonly latestEntryWound: Mesh | null;
  readonly latestExitWound: Mesh | null;
  latestBloodMeshes: readonly Mesh[];
  readonly severed: false;
  phases: MeleeReplayPhaseLabels;
}

export interface SlashReplayBoneMarker {
  readonly mesh: Mesh;
  readonly stepIndex: number;
}

/**
 * Lightweight snapshot recorded at slash impact commit time.
 * Drives pure visual/kinematic playback and latest-attack cut/blood visibility without touching earlier wounds.
 */
export interface SlashReplaySnapshot {
  readonly kind: 'slash';
  readonly woundId: string;
  readonly weaponId: SlashWeaponId;
  readonly bladeLengthWorld: number;
  readonly bladePitchRad: number;
  readonly cutDir: Vector3;
  readonly startLeadTip: Vector3;
  readonly endFollowTip: Vector3;
  readonly arcPoints: readonly Vector3[];
  readonly bottomPoints: readonly Vector3[];
  readonly tangents: readonly Vector3[];
  readonly stainIntensity: number;
  readonly stainContactRatio: number;
  readonly woundRibbon: Mesh | null;
  readonly woundIdxPerSeg: number;
  readonly woundTotalSegs: number;
  readonly sliceRibbon: Mesh | null;
  readonly sliceIdxPerSeg: number;
  readonly totalSegs: number;
  readonly boneMarkers: readonly SlashReplayBoneMarker[];
  readonly latestSlashCutMeshes: readonly Mesh[];
  latestBloodMeshes: readonly Mesh[];
  readonly severed: boolean;
  /** Dismemberment sever event id (rewound as a pure function of t around the cut threshold), null if not severed */
  readonly severId: number | null;
  /** Immutable precomputed biomechanical SlicePlan (present for all severing cuts -> pure applySliceAt replay) */
  readonly slicePlan: SlicePlan | null;
  readonly phases: MeleeReplayPhaseLabels;
}

export type MeleeReplaySnapshot = StabReplaySnapshot | SlashReplaySnapshot;

export function getMeleePhaseLabel(
  phases: MeleeReplayPhaseLabels,
  progress01: number,
  phase2EndT = 0.75
): string {
  if (progress01 < 0.25) return phases.phase1;
  if (progress01 < phase2EndT) return phases.phase2;
  return phases.phase3;
}

export function getBiomechanicalSlicePhaseLabel(plan: SlicePlan, progress01: number): string {
  if (progress01 < plan.tEntry) return '1/4 เงื้อดาบนอกลำตัว (Wind-up)';
  if (progress01 < plan.tDrawEnd) return '2/4 กรีดเปิดแผลและลากคม (Draw-Cut)';
  if (progress01 < plan.tExit) {
    if (Math.abs(progress01 - plan.tSpine) < 0.06) return '3/4 ตัดผ่านกระดูกสันหลัง (Cortical Resistance)';
    return '3/4 ผ่าเนื้อเยื่อและอวัยวะภายใน (Cleave)';
  }
  if (progress01 < plan.tHangEnd) return '4/4 แรงเฉื่อยค้างเสี้ยววินาที (Inertial Lag)';
  return '4/4 แยกส่วนและไถลตามระนาบตัด (Lubricated Slide)';
}
