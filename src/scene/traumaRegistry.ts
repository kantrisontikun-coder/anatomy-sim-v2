import type { BoneTraumaMark, CumulativeWoundInput } from '../cumulativeTraumaAnalyzer';
import type { SeverableZoneId } from '../dismembermentEngine';
import type { OrganHitType, OrganId, SimulatorMode } from '../types';
import type { BuiltOrgansRig } from './organBuilder';

export const MAX_COMMITTED_WOUNDS = 30;

export interface CommittedOrganDamage {
  readonly organId: OrganId;
  readonly hitType: OrganHitType;
}

export interface CommittedWoundEntry {
  readonly id: string;
  readonly sequenceNumber: number;
  readonly mode: SimulatorMode;
  readonly modeWoundNumber: number;
  readonly timestampIso: string;
  readonly labelTh: string;
  readonly weaponNameTh: string;
  readonly zOffset: number;
  readonly normalLiftSlot: number;
  readonly damagedOrgans: readonly CommittedOrganDamage[];
  readonly isArterial: boolean;
  readonly summaryTh: string;
  readonly disposeVisuals?: () => void;
  readonly setXRayVisible?: (enabled: boolean) => void;
  // Optional forensic metadata for cumulative physiology & forensic analysis
  readonly depthCm?: number;
  readonly lengthCm?: number;
  readonly isPerforating?: boolean;
  isEmbedded?: boolean;
  withdrawn?: boolean;
  readonly entryZone?: string;
  readonly damagedOrganKeys?: readonly string[];
  readonly damagedVessels?: readonly string[];
  readonly damagedBones?: readonly string[];
  readonly boneTraumaMarks?: readonly BoneTraumaMark[];
  readonly hasCavitationOrFragments?: boolean;
  readonly estimatedBloodLossMl?: number;
  readonly bleedRateMlPerMin?: number;
  readonly severedZone?: SeverableZoneId;
}

export interface WoundModeCounts {
  readonly firearm: number;
  readonly stab: number;
  readonly slash: number;
  readonly total: number;
}

const DAMAGE_PRIORITY: Record<OrganHitType, number> = {
  shockwave: 1,
  fragment: 2,
  direct: 3,
};

const VESSEL_ORGAN_IDS: ReadonlySet<OrganId> = new Set(['aorta']);
const BONE_ORGAN_IDS: ReadonlySet<OrganId> = new Set(['ribcage', 'spine']);

/**
 * Unified persistent wound registry shared across Firearm, Stab, and Slash modes.
 * - Enforces a strict 30-wound FIFO cap (evicting and disposing only the oldest wound when > 30).
 * - Allocates monotonic incremental zOffset & surface lift slots so stacked or criss-crossing
 *   slashes, stabs, and gunshots render cleanly with zero Z-fighting.
 * - Preserves committed wounds across mode switches until explicit user reset.
 */
export class TraumaRegistry {
  private readonly entries: CommittedWoundEntry[] = [];
  private sequenceCounter = 0;
  private firearmCounter = 0;
  private stabCounter = 0;
  private slashCounter = 0;

  /** Allocates the next wound sequence number, mode number, and incremental zOffset */
  allocateSlot(mode: SimulatorMode): {
    sequenceNumber: number;
    modeWoundNumber: number;
    zOffset: number;
    normalLiftSlot: number;
  } {
    this.sequenceCounter += 1;
    let modeWoundNumber = 0;
    if (mode === 'firearm') {
      this.firearmCounter += 1;
      modeWoundNumber = this.firearmCounter;
    } else if (mode === 'stab') {
      this.stabCounter += 1;
      modeWoundNumber = this.stabCounter;
    } else {
      this.slashCounter += 1;
      modeWoundNumber = this.slashCounter;
    }

    // More negative zOffset renders cleanly in front of earlier wounds (Babylon polygon offset)
    const cycleSlot = (this.sequenceCounter - 1) % MAX_COMMITTED_WOUNDS;
    const zOffset = -2.0 - cycleSlot * 0.18;
    const normalLiftSlot = cycleSlot;

    return {
      sequenceNumber: this.sequenceCounter,
      modeWoundNumber,
      zOffset,
      normalLiftSlot,
    };
  }

  /** Registers a committed wound and enforces the 30-wound FIFO cap */
  registerWound(entry: CommittedWoundEntry): void {
    this.entries.push(entry);
    while (this.entries.length > MAX_COMMITTED_WOUNDS) {
      const oldest = this.entries.shift();
      if (oldest) {
        oldest.disposeVisuals?.();
      }
    }
  }

  /** Updates embedded-blade tamponade status for an existing committed stab wound (idempotent on withdraw) */
  setWoundEmbedded(woundId: string, isEmbedded: boolean): boolean {
    const entry = this.entries.find((e) => e.id === woundId);
    if (!entry) return false;
    entry.isEmbedded = isEmbedded;
    if (!isEmbedded) {
      entry.withdrawn = true;
    }
    return true;
  }

  /** Appends newly severed real 3D organs onto an existing committed slash/sever wound entry. */
  appendWoundOrganDamage(woundId: string, organIds: readonly OrganId[]): void {
    if (organIds.length === 0) return;
    const idx = this.entries.findIndex((e) => e.id === woundId);
    if (idx < 0) return;

    const entry = this.entries[idx];
    const nextOrgans: CommittedOrganDamage[] = [...entry.damagedOrgans];
    const existingOrganSet = new Set(nextOrgans.map((o) => o.organId));
    const organKeySet = new Set<string>(entry.damagedOrganKeys ?? []);
    const vesselSet = new Set<string>(entry.damagedVessels ?? []);
    const boneSet = new Set<string>(entry.damagedBones ?? []);

    for (const organId of organIds) {
      if (!existingOrganSet.has(organId)) {
        existingOrganSet.add(organId);
        nextOrgans.push({ organId, hitType: 'direct' });
      }
      if (VESSEL_ORGAN_IDS.has(organId)) {
        vesselSet.add(organId);
      } else if (BONE_ORGAN_IDS.has(organId)) {
        boneSet.add(organId);
      } else if (organId === 'lungs') {
        if (!organKeySet.has('lung_left') && !organKeySet.has('lung_right')) {
          organKeySet.add('lungs');
        }
      } else {
        organKeySet.add(organId);
      }
    }

    this.entries[idx] = {
      ...entry,
      damagedOrgans: nextOrgans,
      damagedOrganKeys: Array.from(organKeySet),
      damagedVessels: Array.from(vesselSet),
      damagedBones: Array.from(boneSet),
    };
  }

  /** Adapts all committed wounds across Firearm, Stab, and Slash into CumulativeWoundInput[] */
  toCumulativeWoundInputs(): CumulativeWoundInput[] {
    return this.entries.map((entry, idx) => {
      const organKeys = new Set<string>();
      const vesselKeys = new Set<string>(entry.damagedVessels ?? []);
      const boneKeys = new Set<string>(entry.damagedBones ?? []);

      if (entry.damagedOrganKeys && entry.damagedOrganKeys.length > 0) {
        for (const k of entry.damagedOrganKeys) {
          organKeys.add(k);
        }
      } else {
        for (const dmg of entry.damagedOrgans) {
          if (VESSEL_ORGAN_IDS.has(dmg.organId)) {
            vesselKeys.add(dmg.organId);
          } else if (BONE_ORGAN_IDS.has(dmg.organId)) {
            boneKeys.add(dmg.organId);
          } else {
            organKeys.add(dmg.organId);
          }
        }
      }

      // Always mirror any vessel/bone OrganIds present in damagedOrgans
      for (const dmg of entry.damagedOrgans) {
        if (VESSEL_ORGAN_IDS.has(dmg.organId)) {
          vesselKeys.add('aorta');
        } else if (BONE_ORGAN_IDS.has(dmg.organId)) {
          boneKeys.add(dmg.organId);
        }
      }

      if (entry.isArterial && vesselKeys.size === 0 && !organKeys.has('heart')) {
        if (entry.entryZone === 'neck') {
          vesselKeys.add('carotid');
        } else if (entry.entryZone === 'upper_thigh' || entry.entryZone === 'pelvis') {
          vesselKeys.add('femoral');
        } else {
          vesselKeys.add('aorta');
        }
      }

      const parsedTime = Date.parse(entry.timestampIso);
      return {
        id: entry.id,
        sequenceIndex: idx,
        timestampMs: Number.isFinite(parsedTime) ? parsedTime : undefined,
        modality: entry.mode,
        weaponName: entry.weaponNameTh,
        entryZone: entry.entryZone,
        depthCm: entry.depthCm,
        lengthCm: entry.lengthCm,
        isPerforating: entry.isPerforating,
        isEmbedded: entry.isEmbedded,
        withdrawn: entry.withdrawn,
        estimatedBloodLossMl: entry.estimatedBloodLossMl,
        bleedRateMlPerMin: entry.bleedRateMlPerMin,
        damagedOrgans: Array.from(organKeys),
        damagedVessels: Array.from(vesselKeys),
        damagedBones: Array.from(boneKeys),
        boneTraumaMarks: entry.boneTraumaMarks,
        hasCavitationOrFragments: entry.hasCavitationOrFragments,
        severedZone: entry.severedZone,
      };
    });
  }

  getEntries(): readonly CommittedWoundEntry[] {
    return this.entries;
  }

  getLatestEntry(): CommittedWoundEntry | null {
    return this.entries.length > 0 ? this.entries[this.entries.length - 1] : null;
  }

  getTotalWoundCount(): number {
    return this.entries.length;
  }

  getCountsByMode(): WoundModeCounts {
    let firearm = 0;
    let stab = 0;
    let slash = 0;
    for (const entry of this.entries) {
      if (entry.mode === 'firearm') firearm += 1;
      else if (entry.mode === 'stab') stab += 1;
      else slash += 1;
    }
    return { firearm, stab, slash, total: this.entries.length };
  }

  /**
   * Re-applies accumulated organ damage highlights across all committed wounds
   * from Firearm, Stab, and Slash modes without wiping out other modes.
   */
  syncAllOrganHighlights(organsRig: BuiltOrgansRig | null, skipMode?: SimulatorMode): void {
    if (!organsRig) return;

    const bestByOrgan = new Map<OrganId, OrganHitType>();
    for (const entry of this.entries) {
      if (skipMode && entry.mode === skipMode) continue;
      for (const dmg of entry.damagedOrgans) {
        const prev = bestByOrgan.get(dmg.organId);
        if (!prev || DAMAGE_PRIORITY[dmg.hitType] > DAMAGE_PRIORITY[prev]) {
          bestByOrgan.set(dmg.organId, dmg.hitType);
        }
      }
    }

    if (!skipMode) {
      organsRig.clearAllDamageHighlights();
    }
    for (const [organId, hitType] of bestByOrgan.entries()) {
      organsRig.setOrganDamageState(organId, hitType);
    }
  }

  /** Toggles X-Ray visibility of internal channels/slice planes/bone markers across all committed wounds */
  setXRayVisible(enabled: boolean): void {
    for (const entry of this.entries) {
      entry.setXRayVisible?.(enabled);
    }
  }

  /** Explicit full session reset: disposes all committed wound visuals and clears counters */
  resetAll(): void {
    for (const entry of this.entries) {
      entry.disposeVisuals?.();
    }
    this.entries.length = 0;
    this.sequenceCounter = 0;
    this.firearmCounter = 0;
    this.stabCounter = 0;
    this.slashCounter = 0;
  }
}
