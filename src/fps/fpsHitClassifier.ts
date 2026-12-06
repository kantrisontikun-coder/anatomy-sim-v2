import { ORGAN_MEDICAL_DATA } from '../data/medicalData';
import type { SlashTraumaReport } from '../scene/slashEngine';
import type { StabTraumaReport } from '../scene/stabEngine';
import type { OrganId, ShotReport } from '../types';

/** white = soft tissue, amber = bone, deep crimson = vital organ / major vessel. */
export type FpsHitTier = 'soft' | 'bone' | 'vital';

export interface FpsHitFeedback {
  readonly tier: FpsHitTier;
  readonly label: string;
}

const VITAL_ORGANS: ReadonlySet<OrganId> = new Set<OrganId>(['brain', 'heart', 'aorta', 'lungs', 'liver', 'spleen', 'kidneys']);
const BONE_ORGANS: ReadonlySet<OrganId> = new Set<OrganId>(['spine', 'ribcage']);
const RANK: Record<FpsHitTier, number> = { soft: 0, bone: 1, vital: 2 };
const SOFT_LABEL = 'เนื้อเยื่ออ่อน';
const BONE_LABEL = 'กระดูก';

const shortName = (s: string): string => s.replace(/\s*\(.*?\)\s*/g, ' ').trim() || s;

function organName(id: OrganId): string {
  return shortName(ORGAN_MEDICAL_DATA[id]?.nameTh ?? id);
}

function organTier(id: OrganId | null): FpsHitTier {
  if (!id) return 'soft';
  if (VITAL_ORGANS.has(id)) return 'vital';
  if (BONE_ORGANS.has(id)) return 'bone';
  return 'soft';
}

class Best {
  tier: FpsHitTier = 'soft';
  label = SOFT_LABEL;
  private labelled = false;

  offer(tier: FpsHitTier, label: string | null): void {
    if (RANK[tier] > RANK[this.tier] || (RANK[tier] === RANK[this.tier] && !this.labelled && label)) {
      this.tier = tier;
      this.label = label || (tier === 'bone' ? BONE_LABEL : tier === 'soft' ? SOFT_LABEL : this.label);
      this.labelled = Boolean(label);
    }
  }

  result(): FpsHitFeedback {
    return { tier: this.tier, label: this.label };
  }
}

/** Firearm: worst structure struck by any pellet that hit the character (null = clean miss). */
export function classifyShot(report: ShotReport | null): FpsHitFeedback | null {
  if (!report) return null;
  const hits = report.projectiles.filter((p) => p.hitCharacter);
  if (hits.length === 0) return null;
  const best = new Best();
  for (const p of hits) {
    if (p.hitBone) best.offer('bone', null);
    for (const h of p.organHits) {
      if (h.hitType === 'shockwave') continue;
      best.offer(organTier(h.organId), organName(h.organId));
    }
  }
  return best.result();
}

export function classifyStab(report: StabTraumaReport | null): FpsHitFeedback | null {
  if (!report) return null;
  const best = new Best();
  for (const s of report.penetratedStructures) {
    const tier: FpsHitTier =
      s.tissueClass === 'vessel' || s.tissueClass === 'lung'
        ? 'vital'
        : s.tissueClass === 'bone' || s.isBoneStopImpact
          ? 'bone'
          : organTier(s.organId);
    best.offer(tier, s.nameTh ? shortName(s.nameTh) : null);
  }
  if (report.boneStop) best.offer('bone', report.boneImpactNameTh ? shortName(report.boneImpactNameTh) : null);
  if (report.isArterialHit) best.offer('vital', null);
  return best.result();
}

export function classifySlash(report: SlashTraumaReport | null): FpsHitFeedback | null {
  if (!report) return null;
  const best = new Best();
  for (const s of report.damagedStructures) {
    const tier: FpsHitTier =
      s.tissueClass === 'vessel' || s.tissueClass === 'lung'
        ? 'vital'
        : s.tissueClass === 'bone' || s.worstBoneDamageTier !== 'none'
          ? 'bone'
          : organTier(s.organId);
    best.offer(tier, s.nameTh ? shortName(s.nameTh) : null);
  }
  for (const b of report.boneFindings) best.offer('bone', b.structureNameTh ? shortName(b.structureNameTh) : null);
  if (report.severedLabelTh) best.offer('bone', shortName(report.severedLabelTh));
  return best.result();
}
