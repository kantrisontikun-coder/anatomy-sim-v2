import { Mesh, Scene, TransformNode } from '@babylonjs/core';

import {
  MELEE,
  SLASH_ONLY_PRESETS,
  getMeasuredBladeLength,
  onBladeMeasurementChanged,
  type SlashWeaponId,
} from '../config/weaponsConfig';

export type { SlashWeaponId };
export type SlashWoundClass = 'incised' | 'mixed' | 'chop';

export interface SlashWeaponPreset {
  readonly id: SlashWeaponId;
  readonly name: string;
  readonly shortName: string;
  readonly nameTh: string;
  readonly shortNameTh: string;
  readonly summaryTh: string;
  readonly woundClass: SlashWoundClass;
  readonly bladeLengthCm: number;
  readonly bladeWidthCm: number;
  readonly spineThicknessCm: number;
  readonly sharpness: number;
  readonly massKg: number;
  readonly tipWeightFactor: number;
  readonly maxBaseCutDepthCm: number;
  readonly maxContactLengthCm: number;
  readonly marginAbrasion: number;
  readonly curveAmount: number;
  readonly isAxeHead: boolean;
  readonly hasGuard: boolean;
  readonly handleLengthCm: number;
}

/** Derived from `config/weaponsConfig.ts` (single source of truth). */
export const SLASH_WEAPONS: Record<SlashWeaponId, SlashWeaponPreset> = Object.fromEntries(
  [...MELEE.map((m) => m.slash), ...SLASH_ONLY_PRESETS].map((p) => [p.id, p])
) as Record<SlashWeaponId, SlashWeaponPreset>;

/** Presets backed by a 3D GLB model (shown in the UI). */
export const SLASH_WEAPON_LIST: readonly SlashWeaponPreset[] = MELEE.map((m) => m.slash);

const resolvedCache = new Map<SlashWeaponId, SlashWeaponPreset>();
onBladeMeasurementChanged(() => resolvedCache.clear());

/** Returns the preset with `bladeLengthCm` overridden by the GLB-measured BladeBase→BladeTip length. */
export function getSlashWeaponPreset(id: SlashWeaponId): SlashWeaponPreset {
  const cached = resolvedCache.get(id);
  if (cached) return cached;
  const base = SLASH_WEAPONS[id];
  const measured = getMeasuredBladeLength(id);
  const resolved = measured !== null ? { ...base, bladeLengthCm: measured } : base;
  resolvedCache.set(id, resolved);
  return resolved;
}

export interface BuiltSlashWeapon {
  readonly root: TransformNode;
  readonly bladeMesh: Mesh | null;
  readonly meshes: Mesh[];
  readonly applyBloodStain: (intensity01: number, contactRatio01?: number) => void;
  readonly dispose: () => void;
}

/**
 * Transform-only anchor for slash arc/swing alignment (`weapon_katana.glb`
 * renders the real 3D katana via WeaponModelController; zero procedural meshes are built).
 */
export function buildSlashWeapon(
  preset: SlashWeaponPreset,
  scene: Scene,
  _unitScale = 0.01,
  options?: { ghost?: boolean; namePrefix?: string }
): BuiltSlashWeapon {
  const prefix = options?.namePrefix ?? `slash_wpn_${preset.id}`;
  const root = new TransformNode(`${prefix}_root`, scene);
  return {
    root,
    bladeMesh: null,
    meshes: [],
    applyBloodStain: () => {},
    dispose: () => {
      if (!root.isDisposed()) {
        root.dispose(false, false);
      }
    },
  };
}
