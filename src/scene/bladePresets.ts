export type BladeEdgeType = 'single' | 'double' | 'round' | 'serrated';

import {
  MELEE,
  STAB_ONLY_PRESETS,
  getMeasuredBladeLength,
  onBladeMeasurementChanged,
  type BladePresetId,
} from '../config/weaponsConfig';

export type { BladePresetId };

export interface BladePreset {
  readonly id: BladePresetId;
  readonly name: string;
  readonly shortName: string;
  readonly nameTh: string;
  readonly shortNameTh: string;
  readonly bladeLengthCm: number;
  readonly handleLengthCm: number;
  readonly maxWidthCm: number;
  readonly thicknessCm: number;
  /** Fraction of blade length (0–1) over which blade width tapers from tip to maxWidthCm */
  readonly taperRatio: number;
  readonly edgeType: BladeEdgeType;
  /** Cutting edge sharpness factor (0.5–1.0) */
  readonly sharpness: number;
  /** Tip geometry penetration efficiency factor */
  readonly tipFactor: number;
  readonly massKg: number;
  readonly hasGuard: boolean;
  readonly accentHex: string;
  readonly forensicSummary: string;
  readonly forensicSummaryTh: string;
}

/** Derived from `config/weaponsConfig.ts` (single source of truth). */
export const BLADE_PRESETS: Readonly<Record<BladePresetId, BladePreset>> = Object.fromEntries(
  [...MELEE.map((m) => m.stab), ...STAB_ONLY_PRESETS].map((p) => [p.id, p])
) as Record<BladePresetId, BladePreset>;

/** Presets backed by a 3D GLB model (shown in the UI). */
export const BLADE_PRESET_LIST: readonly BladePreset[] = MELEE.map((m) => m.stab);

const resolvedCache = new Map<BladePresetId, BladePreset>();
onBladeMeasurementChanged(() => resolvedCache.clear());

/** Returns the preset with `bladeLengthCm` overridden by the GLB-measured BladeBase→BladeTip length. */
export function getBladePreset(id: BladePresetId): BladePreset {
  const cached = resolvedCache.get(id);
  if (cached) return cached;
  const base = BLADE_PRESETS[id];
  const measured = getMeasuredBladeLength(id);
  const resolved = measured !== null ? { ...base, bladeLengthCm: measured } : base;
  resolvedCache.set(id, resolved);
  return resolved;
}
