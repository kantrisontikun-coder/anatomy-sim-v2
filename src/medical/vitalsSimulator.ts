import type {
  AnatomicalZoneId,
  OrganId,
  ShotReport,
  VitalsSnapshot,
  VitalsTimeframeMin,
} from '../types';
import type { SlashTraumaReport } from '../scene/slashEngine';
import type { StabTraumaReport } from '../scene/stabEngine';

/** Reference circulating blood volume (mL) shared by every physiology model fed from these vitals. */
export const TOTAL_BLOOD_VOLUME_ML = 5000;

/** Hemorrhage multiplier while a blade remains embedded (1.0x baseline with tamponade) */
export const STAB_TAMPONADE_BLEED_FACTOR = 1.0;
/** Hemorrhage multiplier once a blade is withdrawn (2.0x due to loss of tamponade) */
export const STAB_WITHDRAWN_BLEED_FACTOR = 2.0;

/** Estimated baseline bleeding rate (mL/min) for direct penetrating injury per organ */
const ORGAN_BLEED_RATE_ML_MIN: Record<OrganId, number> = {
  aorta: 1250,
  heart: 980,
  liver: 260,
  spleen: 230,
  lungs: 185,
  kidneys: 165,
  brain: 140,
  pancreas: 115,
  duodenum: 85,
  stomach: 75,
  smallIntestine: 70,
  largeIntestine: 65,
  esophagus: 60,
  gallbladder: 45,
  spine: 55,
  ribcage: 40,
};

/** Estimated bleeding rate (mL/min) for non-organ anatomical zones */
const ZONE_BLEED_RATE_ML_MIN: Record<AnatomicalZoneId, number> = {
  neck: 340,
  pelvis_hip: 220,
  thigh_left: 190,
  thigh_right: 190,
  shoulder_left: 130,
  shoulder_right: 130,
  head_face: 110,
  upper_arm_left: 90,
  upper_arm_right: 90,
  lower_leg_left: 65,
  lower_leg_right: 65,
  forearm_left: 55,
  forearm_right: 55,
  thorax_wall: 35,
  abdomen_wall: 32,
};

interface StabBleedEntry {
  readonly woundId: string;
  readonly baseBleedRateMlPerMin: number;
  isEmbedded: boolean;
  withdrawalSurgeApplied: boolean;
}

export interface CumulativeWoundCounts {
  readonly firearm: number;
  readonly stab: number;
  readonly slash: number;
  readonly total: number;
  readonly embeddedBlades: number;
}

const ORGAN_ACUTE_BURST_ML: Record<OrganId, number> = {
  aorta: 520,
  heart: 520,
  liver: 380,
  spleen: 380,
  lungs: 320,
  kidneys: 320,
  brain: 320,
  stomach: 260,
  esophagus: 260,
  pancreas: 260,
  duodenum: 260,
  smallIntestine: 260,
  largeIntestine: 260,
  gallbladder: 260,
  spine: 120,
  ribcage: 120,
};

/**
 * Cumulative ATLS Hemorrhagic Shock & Physiological Vitals Simulator.
 * Accumulates injuries across Firearm, Stab (with Tamponade effect), and Slash modes
 * until reset() is invoked.
 */
export class CumulativeVitalsSimulator {
  private firearmCount = 0;
  private stabCount = 0;
  private slashCount = 0;
  private nonStabBleedRateMlPerMin = 0;
  private immediateBurstLossMl = 0;
  private realtimeSurgeLossMl = 0;
  private pulmonaryImpairment = 0; // 0..1 (pneumothorax/hemothorax/airway)
  private cnsFailureSeverity = 0; // 0..1 (brainstem/high-spine catastrophic hit)
  private cardiacCollapseSeverity = 0; // 0..1 (direct heart/aorta)
  private readonly organHitCounts = new Map<OrganId, number>();
  private readonly zoneHitCounts = new Map<AnatomicalZoneId, number>();
  private readonly stabEntries = new Map<string, StabBleedEntry>();

  reset(): void {
    this.firearmCount = 0;
    this.stabCount = 0;
    this.slashCount = 0;
    this.nonStabBleedRateMlPerMin = 0;
    this.immediateBurstLossMl = 0;
    this.realtimeSurgeLossMl = 0;
    this.pulmonaryImpairment = 0;
    this.cnsFailureSeverity = 0;
    this.cardiacCollapseSeverity = 0;
    this.organHitCounts.clear();
    this.zoneHitCounts.clear();
    this.stabEntries.clear();
  }

  private addOrganPhysiology(organId: OrganId, typeMult: number): void {
    if (organId === 'lungs') {
      this.pulmonaryImpairment = Math.min(1, this.pulmonaryImpairment + 0.42 * typeMult);
    } else if (organId === 'esophagus') {
      this.pulmonaryImpairment = Math.min(1, this.pulmonaryImpairment + 0.16 * typeMult);
    } else if (organId === 'ribcage') {
      this.pulmonaryImpairment = Math.min(1, this.pulmonaryImpairment + 0.14 * typeMult);
    } else if (organId === 'brain') {
      this.cnsFailureSeverity = Math.min(1, this.cnsFailureSeverity + 0.92 * typeMult);
    } else if (organId === 'spine') {
      this.cnsFailureSeverity = Math.min(1, this.cnsFailureSeverity + 0.36 * typeMult);
    } else if (organId === 'heart') {
      this.cardiacCollapseSeverity = Math.min(1, this.cardiacCollapseSeverity + 0.95 * typeMult);
    } else if (organId === 'aorta') {
      this.cardiacCollapseSeverity = Math.min(1, this.cardiacCollapseSeverity + 0.9 * typeMult);
    }
  }

  recordShot(report: ShotReport): void {
    this.firearmCount += 1;

    // Energy & ammo scaling: expanding/fragmenting/slug rounds cause heavier vascular tearing
    const baseEnergyFactor =
      report.weapon.category === 'rifle'
        ? 1.32
        : report.weapon.category === 'shotgun'
          ? 1.24
          : report.weapon.expandsOnImpact
            ? 1.16
            : 1.0;
    const energyFactor = baseEnergyFactor * (report.weapon.bleedingMult ?? 1.0);

    const addOrganContribution = (organId: OrganId, typeMult: number) => {
      const prevCount = this.organHitCounts.get(organId) ?? 0;
      this.organHitCounts.set(organId, prevCount + 1);
      // Repeated hits to the same organ still increase bleeding, with realistic diminishing factor
      const repeatMult = prevCount === 0 ? 1.0 : Math.pow(0.55, prevCount);
      const rate = ORGAN_BLEED_RATE_ML_MIN[organId] * typeMult * energyFactor * repeatMult;
      this.nonStabBleedRateMlPerMin += rate;
      this.immediateBurstLossMl += rate * 0.22;
      this.addOrganPhysiology(organId, typeMult);
    };

    // Every projectile that reaches an organ is its own wound channel: five buckshot pellets in the liver
    // bleed more than one (the per-organ repeat rule supplies the diminishing return). Report-level organ
    // lists are deduplicated across pellets, so count projectiles per organ and hit type here.
    const countProjectiles = (hitType: 'direct' | 'fragment' | 'shockwave'): Map<OrganId, number> => {
      const counts = new Map<OrganId, number>();
      for (const proj of report.projectiles ?? []) {
        if (!proj.hitCharacter) continue;
        const seen = new Set<OrganId>();
        for (const oh of proj.organHits) {
          if (oh.hitType !== hitType || seen.has(oh.organId)) continue;
          seen.add(oh.organId);
          counts.set(oh.organId, (counts.get(oh.organId) ?? 0) + 1);
        }
      }
      return counts;
    };
    const applyOrganHits = (ids: readonly OrganId[], hitType: 'direct' | 'fragment' | 'shockwave', typeMult: number) => {
      const counts = countProjectiles(hitType);
      for (const id of ids) {
        const n = Math.max(1, counts.get(id) ?? 0);
        for (let k = 0; k < n; k++) addOrganContribution(id, typeMult);
      }
    };
    applyOrganHits(report.directOrgans, 'direct', 1.0);
    applyOrganHits(report.fragmentOrgans, 'fragment', 0.62);
    applyOrganHits(report.shockwaveOrgans, 'shockwave', 0.34);

    // Soft-tissue zone wounds come only from projectiles that reached no organ, so they never double-count an
    // organ wound: apply them even when ANOTHER pellet of the same shot hit an organ (1 liver + 7 thigh pellets).
    const zoneCounts = new Map<AnatomicalZoneId, number>();
    for (const proj of report.projectiles ?? []) {
      if (proj.hitCharacter && proj.fallbackZone) {
        zoneCounts.set(proj.fallbackZone, (zoneCounts.get(proj.fallbackZone) ?? 0) + 1);
      }
    }
    for (const z of report.zonesHit) {
      if (!zoneCounts.has(z)) zoneCounts.set(z, 1);
    }
    for (const [z, n] of zoneCounts) {
      for (let k = 0; k < n; k++) {
        const prev = this.zoneHitCounts.get(z) ?? 0;
        this.zoneHitCounts.set(z, prev + 1);
        const repeatMult = prev === 0 ? 1.0 : Math.pow(0.6, prev);
        const rate = ZONE_BLEED_RATE_ML_MIN[z] * energyFactor * repeatMult;
        this.nonStabBleedRateMlPerMin += rate;
        this.immediateBurstLossMl += rate * 0.18;
      }
      if (z === 'neck') {
        this.pulmonaryImpairment = Math.min(1, this.pulmonaryImpairment + 0.45);
      }
    }
  }

  /**
   * Records a penetrating stab wound. While `isEmbedded` is true, Tamponade effect
   * reduces active bleeding rate from this wound to 25%.
   */
  recordStab(report: StabTraumaReport, woundId: string, isEmbedded: boolean): void {
    this.stabCount += 1;

    const bladeWidthFactor = Math.max(0.55, Math.min(1.45, 0.65 + report.entrySlitWidthCm * 0.18));
    const perfMult = report.woundType === 'Perforating' ? 1.35 : 1.0;
    let baseRate = 0;
    let acuteOrganBurstMl = 0;

    const hitOrgans = new Set<OrganId>();
    for (const s of report.penetratedStructures) {
      if (s.organId && !s.isBoneStopImpact) {
        hitOrgans.add(s.organId);
      }
    }

    const effectiveInitialMult = isEmbedded
      ? STAB_TAMPONADE_BLEED_FACTOR
      : STAB_WITHDRAWN_BLEED_FACTOR;

    if (hitOrgans.size > 0) {
      const depthFactor = Math.max(0.85, Math.min(1.65, report.actualDepthCm / 10));
      for (const organId of hitOrgans) {
        const prevCount = this.organHitCounts.get(organId) ?? 0;
        this.organHitCounts.set(organId, prevCount + 1);
        const repeatMult = prevCount === 0 ? 1.0 : Math.pow(0.6, prevCount);
        baseRate +=
          ORGAN_BLEED_RATE_ML_MIN[organId] *
          0.85 *
          bladeWidthFactor *
          perfMult *
          depthFactor *
          repeatMult;
        acuteOrganBurstMl += ORGAN_ACUTE_BURST_ML[organId] * repeatMult;
        this.addOrganPhysiology(organId, 0.9);
      }
      acuteOrganBurstMl = Math.min(1400, acuteOrganBurstMl);
      this.immediateBurstLossMl += Math.max(baseRate * 0.38, acuteOrganBurstMl) * effectiveInitialMult;
    } else {
      // Soft-tissue stab scaled by depth & width
      const depthFactor = Math.max(0.35, Math.min(2.2, report.actualDepthCm / 8));
      baseRate = (38 + depthFactor * 48) * bladeWidthFactor * perfMult;
      this.immediateBurstLossMl += baseRate * 0.18 * effectiveInitialMult;
    }

    this.stabEntries.set(woundId, {
      woundId,
      baseBleedRateMlPerMin: baseRate,
      isEmbedded,
      withdrawalSurgeApplied: !isEmbedded,
    });
  }

  /**
   * Updates embedded/withdrawn Tamponade state for a stab wound.
   * Transitioning from embedded -> withdrawn is strictly idempotent: upgrades hemorrhage 1.0x -> 2.0x
   * and triggers an acute bleeding surge contribution ONCE.
   */
  setStabEmbedded(woundId: string, isEmbedded: boolean): boolean {
    const entry = this.stabEntries.get(woundId);
    if (!entry) return false;
    // Once withdrawn, never downgrade back or multiply twice
    if (!entry.isEmbedded && !isEmbedded) return false;

    const wasEmbedded = entry.isEmbedded;
    entry.isEmbedded = isEmbedded;

    if (wasEmbedded && !isEmbedded && !entry.withdrawalSurgeApplied) {
      entry.withdrawalSurgeApplied = true;
      // Acute un-plugged bleeding surge upon blade removal (loss of tamponade -> 2.0x)
      this.immediateBurstLossMl += entry.baseBleedRateMlPerMin * 0.25;
      return true;
    }
    return false;
  }

  /** Records a slash or chop wound into the cumulative hemorrhage and vitals model */
  recordSlash(report: SlashTraumaReport): void {
    this.slashCount += 1;

    const lengthFactor = Math.max(0.55, Math.min(1.9, report.incisionLengthCm / 14));
    const depthFactor = Math.max(0.4, Math.min(2.1, report.maxDepthCm / 5.5));
    const chopMult = report.woundType === 'Chop Wound' ? 1.25 : 1.0;

    const hitOrgans = new Set<OrganId>();
    for (const s of report.damagedStructures) {
      if (s.organId) hitOrgans.add(s.organId);
    }

    let slashRate = 0;
    let acuteOrganBurstMl = 0;
    if (hitOrgans.size > 0) {
      const burstScale = Math.min(1.2, depthFactor);
      for (const organId of hitOrgans) {
        const prevCount = this.organHitCounts.get(organId) ?? 0;
        this.organHitCounts.set(organId, prevCount + 1);
        const repeatMult = prevCount === 0 ? 1.0 : Math.pow(0.62, prevCount);
        const organMult =
          organId === 'heart' || organId === 'aorta' ? 0.95 : 0.72 * Math.min(1.35, depthFactor);
        slashRate += ORGAN_BLEED_RATE_ML_MIN[organId] * organMult * chopMult * repeatMult;
        acuteOrganBurstMl += ORGAN_ACUTE_BURST_ML[organId] * burstScale * repeatMult;
        this.addOrganPhysiology(organId, organId === 'heart' || organId === 'aorta' ? 0.95 : 0.75);
      }
      acuteOrganBurstMl = Math.min(1400, acuteOrganBurstMl);
    }

    // Incised / chop skin & muscular vascular bed contribution
    const muscularBleed = (34 + 52 * lengthFactor * depthFactor) * chopMult;
    const totalAddedRate = slashRate + muscularBleed;
    this.nonStabBleedRateMlPerMin += totalAddedRate;
    this.immediateBurstLossMl +=
      hitOrgans.size > 0
        ? Math.max(totalAddedRate * 0.2, acuteOrganBurstMl + muscularBleed * 0.2)
        : totalAddedRate * 0.2;
  }

  /**
   * Records a complete biomechanical dismemberment (limb amputation, decapitation, or torso bisection)
   * driving immediate Class III–IV hemorrhagic shock or instant fatal cardiac/aortic arrest.
   */
  recordDismemberment(
    zone: 'left_arm' | 'right_arm' | 'left_leg' | 'right_leg' | 'torso_waist' | 'neck_head',
    severedOrganIds?: readonly OrganId[]
  ): void {
    if (severedOrganIds && severedOrganIds.length > 0) {
      for (const organId of severedOrganIds) {
        const prevCount = this.organHitCounts.get(organId) ?? 0;
        this.organHitCounts.set(organId, prevCount + 1);
        this.addOrganPhysiology(organId, 1.0);
      }
    }
    if (zone === 'torso_waist') {
      this.nonStabBleedRateMlPerMin += 2400;
      this.immediateBurstLossMl += 2850;
      this.addOrganPhysiology('aorta', 1.0);
      this.addOrganPhysiology('spine', 1.0);
      this.addOrganPhysiology('liver', 0.9);
      this.addOrganPhysiology('smallIntestine', 0.9);
      return;
    }
    if (zone === 'neck_head') {
      this.nonStabBleedRateMlPerMin += 2100;
      this.immediateBurstLossMl += 2500;
      this.addOrganPhysiology('brain', 1.0);
      this.addOrganPhysiology('aorta', 1.0);
      this.addOrganPhysiology('spine', 1.0);
      return;
    }
    if (zone === 'left_leg' || zone === 'right_leg') {
      // Transected femoral/popliteal artery -> immediate severe ATLS Class III–IV shock
      this.nonStabBleedRateMlPerMin += 780;
      this.immediateBurstLossMl += 1820;
      return;
    }
    // Severed arm (brachial / radial-ulnar arterial hemorrhage -> immediate ATLS Class III shock)
    this.nonStabBleedRateMlPerMin += 560;
    this.immediateBurstLossMl += 1550;
  }

  /** Adds real-time incremental blood loss (e.g. during 2.5s stab withdrawal surge) */
  addRealtimeBloodLossMl(deltaMl: number): void {
    if (!Number.isFinite(deltaMl) || deltaMl <= 0) return;
    this.realtimeSurgeLossMl = Math.min(TOTAL_BLOOD_VOLUME_ML * 0.35, this.realtimeSurgeLossMl + deltaMl);
  }

  private getEffectiveBleedRateMlPerMin(): number {
    let total = this.nonStabBleedRateMlPerMin;
    for (const entry of this.stabEntries.values()) {
      const mult = entry.isEmbedded ? STAB_TAMPONADE_BLEED_FACTOR : STAB_WITHDRAWN_BLEED_FACTOR;
      total += entry.baseBleedRateMlPerMin * mult;
    }
    return total;
  }

  getEmbeddedBladeCount(): number {
    let count = 0;
    for (const entry of this.stabEntries.values()) {
      if (entry.isEmbedded) count += 1;
    }
    return count;
  }

  getWithdrawnBladeCount(): number {
    let count = 0;
    for (const entry of this.stabEntries.values()) {
      if (!entry.isEmbedded) count += 1;
    }
    return count;
  }

  getTotalShots(): number {
    return this.getTotalWounds();
  }

  getTotalWounds(): number {
    return this.firearmCount + this.stabCount + this.slashCount;
  }

  getWoundCounts(): CumulativeWoundCounts {
    return {
      firearm: this.firearmCount,
      stab: this.stabCount,
      slash: this.slashCount,
      total: this.getTotalWounds(),
      embeddedBlades: this.getEmbeddedBladeCount(),
    };
  }

  computeAtTime(timeframeMin: VitalsTimeframeMin): VitalsSnapshot {
    return this.computeAtContinuousMinutes(timeframeMin);
  }

  computeAtContinuousMinutes(minutesRaw: number): VitalsSnapshot {
    const minutes = Math.max(0, Math.min(30, minutesRaw));
    const nearestDiscrete: VitalsTimeframeMin =
      minutes < 2.5 ? 0 : minutes < 10 ? 5 : minutes < 22.5 ? 15 : 30;
    const totalWounds = this.getTotalWounds();

    if (totalWounds === 0 && this.immediateBurstLossMl <= 0) {
      return {
        timeframeMin: nearestDiscrete,
        totalShotsAccumulated: 0,
        atlsClass: 0,
        atlsLabelTh: 'ปกติ (Baseline)',
        statusColor: 'green',
        hrBpm: 75,
        bpSys: 120,
        bpDia: 80,
        spo2Pct: 99,
        rrPerMin: 14,
        bleedRateMlPerMin: 0,
        bloodLossMl: 0,
        bloodLossPct: 0,
        consciousnessTh: 'รู้สึกตัวดี (Alert, GCS 15)',
        clinicalSummaryTh: 'สัญญาณชีพปกติ ยังไม่มีภาวะเสียเลือดหรือบาดเจ็บสะสม',
      };
    }

    const effectiveBleedRate = this.getEffectiveBleedRateMlPerMin();

    // Non-linear bleeding deceleration as blood pressure falls (severe hypotension slows flow slightly)
    const rawLossMl =
      minutes <= 0.05
        ? this.immediateBurstLossMl + this.realtimeSurgeLossMl
        : this.immediateBurstLossMl +
          this.realtimeSurgeLossMl +
          effectiveBleedRate * minutes * (1 - 0.14 * Math.min(1, minutes / 30));

    const bloodLossMl = Math.round(Math.min(TOTAL_BLOOD_VOLUME_ML * 0.65, rawLossMl));
    const bloodLossPct = Number(((bloodLossMl / TOTAL_BLOOD_VOLUME_ML) * 100).toFixed(1));
    const bleedRateRounded = Math.round(effectiveBleedRate);

    // Check catastrophic arrest / irreversible collapse
    const catastrophicCardiac =
      this.cardiacCollapseSeverity >= 0.85 && (minutes >= 5 || bloodLossPct >= 38);
    const catastrophicBrain = this.cnsFailureSeverity >= 0.85 && minutes >= 5;
    const lethalBloodLoss = bloodLossPct >= 48;

    if (catastrophicCardiac || catastrophicBrain || lethalBloodLoss) {
      const hr = minutes >= 15 ? 0 : Math.max(0, Math.round(38 - minutes * 2.5));
      const bpSys = hr === 0 ? 0 : Math.max(35, Math.round(52 - minutes));
      const bpDia = hr === 0 ? 0 : Math.max(18, Math.round(28 - minutes * 0.5));
      const spo2 = hr === 0 ? 0 : Math.max(48, Math.round(72 - this.pulmonaryImpairment * 18));
      const rr = hr === 0 ? 0 : Math.max(4, Math.round(8 - this.cnsFailureSeverity * 4));
      return {
        timeframeMin: nearestDiscrete,
        totalShotsAccumulated: totalWounds,
        atlsClass: 4,
        atlsLabelTh: 'ภาวะช็อกจากการเสียเลือดระดับ IV (Class IV • วิกฤตหัวใจหยุดเต้น)',
        statusColor: 'black',
        hrBpm: hr,
        bpSys,
        bpDia,
        spo2Pct: spo2,
        rrPerMin: rr,
        bleedRateMlPerMin: bleedRateRounded,
        bloodLossMl,
        bloodLossPct,
        consciousnessTh: 'หมดสติ ไม่ตอบสนอง (Unresponsive, GCS 3)',
        clinicalSummaryTh:
          catastrophicBrain
            ? 'สมองบาดเจ็บรุนแรงและสูญเสียการควบคุมการหายใจและระบบไหลเวียนโลหิต (Agonal / Arrest)'
            : 'เสียเลือดฉับพลันหรือหัวใจ/หลอดเลือดแดงใหญ่ฉีกขาด ความดันโลหิตล้มเหลวไม่สามารถเลี้ยงอวัยวะได้หากไม่ผ่าตัดกู้ชีพทันที',
      };
    }

    // Standard ATLS Hemorrhagic Shock Classes I – IV
    let atlsClass: 1 | 2 | 3 | 4 = 1;
    let atlsLabelTh = 'ภาวะช็อกจากการเสียเลือดระดับ I (Class I • <15%)';
    let statusColor: VitalsSnapshot['statusColor'] = 'green';
    let hrBpm = 88;
    let bpSys = 118;
    let bpDia = 78;
    let rrPerMin = 17;
    let consciousnessTh = 'รู้สึกตัว ตื่นตกใจเล็กน้อย (Anxious)';
    let clinicalSummaryTh =
      'ร่างกายชดเชยได้ดี ชีพจรเร็วขึ้นเล็กน้อยจากอะดรีนาลีน ความดันโลหิตยังอยู่ในเกณฑ์ปกติ';

    if (bloodLossPct < 15) {
      const f = bloodLossPct / 15;
      atlsClass = 1;
      atlsLabelTh = 'ภาวะช็อกจากการเสียเลือดระดับ I (Class I • <15%)';
      statusColor = 'green';
      hrBpm = Math.round(82 + f * 16); // 82..98
      bpSys = Math.round(120 - f * 5); // 120..115
      bpDia = Math.round(80 - f * 2);
      rrPerMin = Math.round(16 + f * 4); // 16..20
    } else if (bloodLossPct < 30) {
      const f = (bloodLossPct - 15) / 15;
      atlsClass = 2;
      atlsLabelTh = 'ภาวะช็อกจากการเสียเลือดระดับ II (Class II • 15–30%)';
      statusColor = 'yellow';
      hrBpm = Math.round(102 + f * 18); // 102..120
      bpSys = Math.round(112 - f * 12); // 112..100
      bpDia = Math.round(78 - f * 4); // Narrowed pulse pressure
      rrPerMin = Math.round(21 + f * 8); // 21..29
      consciousnessTh = 'กระสับกระส่าย เหงื่อแตก ตัวเย็น (Restless)';
      clinicalSummaryTh =
        'เข้าสู่ภาวะช็อกระยะชดเชย (Compensated Shock) หัวใจเต้นเร็วเกิน 100 ครั้ง/นาที และความต่างความดัน (Pulse Pressure) แคบลง';
    } else if (bloodLossPct < 40) {
      const f = (bloodLossPct - 30) / 10;
      atlsClass = 3;
      atlsLabelTh = 'ภาวะช็อกจากการเสียเลือดระดับ III (Class III • 30–40%)';
      statusColor = 'orange';
      hrBpm = Math.round(122 + f * 18); // 122..140
      bpSys = Math.round(96 - f * 18); // 96..78
      bpDia = Math.round(64 - f * 14); // 64..50
      rrPerMin = Math.round(30 + f * 8); // 30..38
      consciousnessTh = 'สับสน มึนงง พูดไม่ชัด (Confused)';
      clinicalSummaryTh =
        'ภาวะช็อกระยะไม่ชดเชย (Decompensated Shock) ความดันโลหิตตกชัดเจน อวัยวะขาดเลือด ต้องการเติมเลือดและห้ามเลือดด่วน';
    } else {
      const f = Math.min(1, (bloodLossPct - 40) / 10);
      atlsClass = 4;
      atlsLabelTh = 'ภาวะช็อกจากการเสียเลือดระดับ IV (Class IV • >40%)';
      statusColor = 'red';
      hrBpm = Math.round(142 + f * 16); // 142..158
      bpSys = Math.round(74 - f * 18); // 74..56
      bpDia = Math.round(46 - f * 14); // 46..32
      rrPerMin = Math.round(36 + f * 6);
      consciousnessTh = 'ซึมมาก ใกล้หมดสติ (Lethargic / Obtunded)';
      clinicalSummaryTh =
        'เสียเลือดเกิน 40% เสี่ยงหัวใจหยุดเต้นเฉียบพลัน ต้องเติมเลือดเร่งด่วน (Massive Transfusion) และผ่าตัดห้ามเลือดทันที';
    }

    // Immediate acute sympathetic spike / spine neurogenic bradycardia modulation
    if (this.cnsFailureSeverity >= 0.3 && this.cnsFailureSeverity < 0.85) {
      hrBpm = Math.max(54, Math.round(hrBpm - 26 * this.cnsFailureSeverity));
      bpSys = Math.max(62, Math.round(bpSys - 18 * this.cnsFailureSeverity));
    }

    // Catastrophic CNS injury (direct penetrating brain hit / cumulative high-cord trauma) abolishes
    // consciousness at once. The arrest branch above only takes over at 5 min, so before that the monitor
    // must not report an alert, anxious patient just because little blood has been lost yet.
    if (this.cnsFailureSeverity >= 0.85) {
      consciousnessTh = 'หมดสติทันที ไม่ตอบสนอง (GCS ≤ 8 • บาดเจ็บสมอง/ไขสันหลังรุนแรง)';
      statusColor = 'red';
      clinicalSummaryTh +=
        ' • บาดเจ็บระบบประสาทส่วนกลางรุนแรง: หมดสติทันทีและเสี่ยงหยุดหายใจ ต้องเปิดทางเดินหายใจและช่วยหายใจ';
    }

    // Oxygen saturation drops with pulmonary injury + time + hypoperfusion
    const timeFactor = minutes <= 0.05 ? 0.25 : Math.min(1, minutes / 15);
    const pulmDrop = this.pulmonaryImpairment * (6 + 24 * timeFactor);
    const shockHypoxia = bloodLossPct > 25 ? (bloodLossPct - 25) * 0.42 : 0;
    const spo2Pct = Math.max(58, Math.min(99, Math.round(99 - pulmDrop - shockHypoxia)));

    if (this.pulmonaryImpairment >= 0.35) {
      rrPerMin = Math.min(44, Math.round(rrPerMin + 8 * this.pulmonaryImpairment));
      if (spo2Pct < 88 && statusColor === 'green') {
        statusColor = 'orange';
      }
      if (spo2Pct < 88) {
        clinicalSummaryTh += ' ร่วมกับภาวะออกซิเจนในเลือดต่ำ (Hypoxemia) จากลมหรือเลือดรั่วในช่องอก';
      }
    }

    const embeddedCount = this.getEmbeddedBladeCount();
    const withdrawnCount = this.getWithdrawnBladeCount();
    if (embeddedCount > 0) {
      clinicalSummaryTh += ` • มีใบมีดปักคา ${embeddedCount} เล่ม (กลไกกดอุดเลือดชั่วคราว Tamponade เลือดออก 1× — หากดึงออกเลือดจะพุ่งทะลัก ×2)`;
    }
    if (withdrawnCount > 0) {
      clinicalSummaryTh += ` • ดึงอาวุธออก: สูญเสียแรงกดห้ามเลือด ×2`;
    }

    return {
      timeframeMin: nearestDiscrete,
      totalShotsAccumulated: totalWounds,
      atlsClass,
      atlsLabelTh,
      statusColor,
      hrBpm,
      bpSys,
      bpDia,
      spo2Pct,
      rrPerMin,
      bleedRateMlPerMin: bleedRateRounded,
      bloodLossMl,
      bloodLossPct,
      consciousnessTh,
      clinicalSummaryTh,
    };
  }
}

