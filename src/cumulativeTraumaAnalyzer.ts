/**
 * Standalone Cumulative Trauma Physiology & Forensic Analyzer.
 *
 * Pure TypeScript with zero external dependencies. Aggregates firearm, stab, and slash
 * injuries sequentially to compute ATLS hemodynamic vitals, active organ-specific
 * pathophysiology cascades, sensory/symptomatic timelines, forensic assessments
 * (including antemortem vs. agonal/postmortem wound detection), and XSS-safe mobile HTML cards.
 */

export type TraumaModality = 'firearm' | 'stab' | 'slash';

export type BoneTraumaMark = 'score' | 'kerf' | 'fracture' | 'perforation';

export type ShockClassCode = 'normal' | 'class_1' | 'class_2' | 'class_3' | 'class_4';

export type LethalitySeverityTier = 'stable' | 'moderate' | 'critical' | 'fatal';

export type CascadeSeverity = 'info' | 'warning' | 'critical' | 'fatal';

export type AvpuCode = 'A' | 'V' | 'P' | 'U';

/**
 * Normalized input describing a single trauma event (gunshot, stab, or slash).
 * Designed to adapt cleanly from Firearm, Stab, Slash, or unified TraumaRegistry records.
 */
export interface CumulativeWoundInput {
  readonly id?: string;
  readonly sequenceIndex?: number;
  readonly timestampMs?: number;
  readonly modality: TraumaModality;
  readonly weaponName?: string;
  readonly entryZone?: string;
  /** Internal penetration or cut depth in centimeters. */
  readonly depthCm?: number;
  /** Surface wound length (incision/slash arc or slit width) in centimeters. */
  readonly lengthCm?: number;
  /** True for through-and-through perforating wounds (entry + exit). */
  readonly isPerforating?: boolean;
  /** True when a blade remains lodged inside the wound track (active tamponade effect 1.0x). */
  readonly isEmbedded?: boolean;
  /** True when a stab weapon has been withdrawn (loss of tamponade -> strictly 2.0x hemorrhage). */
  readonly withdrawn?: boolean;
  /** Optional explicit per-wound blood loss estimate in mL. */
  readonly estimatedBloodLossMl?: number;
  /** Optional explicit bleeding rate in mL/min. */
  readonly bleedRateMlPerMin?: number;
  /** Struck internal organ identifiers or names (e.g., 'heart', 'lung_left', 'liver', 'stomach'). */
  readonly damagedOrgans?: readonly string[];
  /** Struck major vascular structures (e.g., 'aorta', 'vena_cava', 'carotid', 'femoral'). */
  readonly damagedVessels?: readonly string[];
  /** Struck skeletal structures (e.g., 'ribcage', 'sternum', 'spine', 'skull'). */
  readonly damagedBones?: readonly string[];
  /** Observed forensic bone trauma markings. */
  readonly boneTraumaMarks?: readonly BoneTraumaMark[];
  /** True for high-energy ballistic cavitation or secondary bone fragmentation. */
  readonly hasCavitationOrFragments?: boolean;
  /** Optional anatomical dismemberment zone when a limb, neck, or torso was completely severed. */
  readonly severedZone?: string;
}

export interface CumulativeTraumaOptions {
  /** Subject body weight in kg (default 57 kg -> ~4,104 mL blood volume at 72 mL/kg). */
  readonly bodyWeightKg?: number;
  /**
   * Optional explicit circulating blood volume (mL). Overrides the weight-derived estimate; pass it whenever
   * `totalBloodLossMl` comes from another model so both express the same mL as the same percentage.
   */
  readonly totalBloodVolumeMl?: number;
  /** Optional explicit cumulative blood loss override in mL. */
  readonly totalBloodLossMl?: number;
  /** Elapsed time window in minutes used when estimating bleeding from rates (default 1.5 min). */
  readonly elapsedMinutes?: number;
  /** Optional deduplicated Thai forensic findings appended by auxiliary engines (e.g. VisceralPhysicsEngine). */
  readonly additionalFindingsTh?: readonly string[];
}

export interface VitalsEstimate {
  readonly totalBloodVolumeMl: number;
  readonly cumulativeBloodLossMl: number;
  readonly bloodLossPct: number;
  readonly shockClass: ShockClassCode;
  readonly shockClassLabelTh: string;
  readonly heartRateBpm: number;
  readonly heartRhythmLabelTh: string;
  readonly bpSystolic: number;
  readonly bpDiastolic: number;
  readonly bpDisplayTh: string;
  readonly mapMmHg: number;
  readonly pulsePressureMmHg: number;
  readonly respiratoryRate: number;
  readonly spo2Pct: number;
  readonly gcsScore: number;
  readonly avpuCode: AvpuCode;
  readonly consciousnessTh: string;
}

export interface PhysiologyCascadeItem {
  readonly id: string;
  readonly severity: CascadeSeverity;
  readonly systemTh: string;
  readonly titleTh: string;
  readonly mechanismTh: string;
}

export interface SensoryTimelineItem {
  readonly phase: 'immediate' | 'progressive';
  readonly timeWindowTh: string;
  readonly titleTh: string;
  readonly descriptionTh: string;
  readonly symptomsTh: readonly string[];
}

export interface ForensicPatternSummary {
  readonly totalWounds: number;
  readonly countByModality: Readonly<Record<TraumaModality, number>>;
  readonly perforatingCount: number;
  readonly embeddedBladeCount: number;
  readonly withdrawnBladeCount: number;
  readonly deepestTrackCm: number;
  readonly longestSurfaceCutCm: number;
  readonly damagedOrgansTh: readonly string[];
  readonly damagedVesselsTh: readonly string[];
  readonly damagedBonesTh: readonly string[];
  readonly boneTraumaMarks: readonly BoneTraumaMark[];
  readonly severedZonesTh?: readonly string[];
  readonly antemortemWoundCount: number;
  readonly agonalOrPostmortemWoundCount: number;
  /** Zero-based index of the first wound that pushed physiology into fatal arrest/exsanguination. */
  readonly firstFatalWoundIndex: number | null;
  readonly postmortemNoteTh: string | null;
}

export interface ForensicAssessment {
  readonly primaryCauseTh: string;
  readonly contributingFactorsTh: readonly string[];
  readonly timeToIncapacitationTh: string;
  readonly survivalWindowTh: string;
  readonly severityTier: LethalitySeverityTier;
  readonly severityLabelTh: string;
  readonly survivalProbabilityPct: number;
  readonly pattern: ForensicPatternSummary;
  readonly summaryNarrativeTh: string;
}

export interface CumulativeTraumaReport {
  readonly woundCount: number;
  readonly vitals: VitalsEstimate;
  readonly pathophysiologyCascade: readonly PhysiologyCascadeItem[];
  readonly sensoryTimeline: readonly SensoryTimelineItem[];
  readonly forensic: ForensicAssessment;
}

// ============================================================================
// INTERNAL ANATOMICAL CLASSIFICATION & HEMODYNAMIC MODEL
// ============================================================================

type CanonicalOrganKey =
  | 'brain'
  | 'heart'
  | 'lung_left'
  | 'lung_right'
  | 'lung_unspecified'
  | 'diaphragm'
  | 'liver'
  | 'spleen'
  | 'stomach'
  | 'intestines'
  | 'kidneys'
  | 'pancreas'
  | 'gallbladder'
  | 'esophagus';

type CanonicalVesselKey =
  | 'aorta'
  | 'vena_cava'
  | 'pulmonary_vessel'
  | 'carotid_jugular'
  | 'femoral_iliac'
  | 'other_major_vessel';

type CanonicalBoneKey = 'ribcage' | 'sternum' | 'spine' | 'skull' | 'pelvis' | 'limb_bone';

const DEFAULT_BODY_WEIGHT_KG = 57;
const BLOOD_VOLUME_ML_PER_KG = 72; // 57 kg -> 4,104 mL (within standard 70-75 mL/kg)
const DEFAULT_ELAPSED_MINUTES = 1.5;

const ORGAN_LABEL_TH: Readonly<Record<CanonicalOrganKey, string>> = {
  brain: 'สมอง (Brain)',
  heart: 'หัวใจและเยื่อหุ้มหัวใจ (Heart / Pericardium)',
  lung_left: 'ปอดซ้าย (Left Lung)',
  lung_right: 'ปอดขวา (Right Lung)',
  lung_unspecified: 'ปอด (Lung)',
  diaphragm: 'กะบังลม (Diaphragm)',
  liver: 'ตับ (Liver)',
  spleen: 'ม้าม (Spleen)',
  stomach: 'กระเพาะอาหาร (Stomach)',
  intestines: 'ลำไส้เล็ก/ลำไส้ใหญ่ (Intestines)',
  kidneys: 'ไต (Kidneys)',
  pancreas: 'ตับอ่อน (Pancreas)',
  gallbladder: 'ถุงน้ำดี/ท่อน้ำดี (Gallbladder)',
  esophagus: 'หลอดอาหาร (Esophagus)',
};

const VESSEL_LABEL_TH: Readonly<Record<CanonicalVesselKey, string>> = {
  aorta: 'หลอดเลือดแดงใหญ่เอออร์ตา (Aorta)',
  vena_cava: 'หลอดเลือดดำใหญ่วีนาคาวา (Vena Cava)',
  pulmonary_vessel: 'หลอดเลือดขั้วปอด (Pulmonary Vessels)',
  carotid_jugular: 'หลอดเลือดใหญ่ลำคอ (Carotid / Jugular)',
  femoral_iliac: 'หลอดเลือดแดงใหญ่ขาหนีบ/อุ้งเชิงกราน (Iliac / Femoral)',
  other_major_vessel: 'หลอดเลือดใหญ่ (Major Vessel)',
};

const BONE_LABEL_TH: Readonly<Record<CanonicalBoneKey, string>> = {
  ribcage: 'กระดูกซี่โครง (Ribs)',
  sternum: 'กระดูกอก (Sternum)',
  spine: 'กระดูกสันหลังและไขสันหลัง (Spine)',
  skull: 'กะโหลกศีรษะ (Skull)',
  pelvis: 'กระดูกเชิงกราน (Pelvis)',
  limb_bone: 'กระดูกแขน/ขา (Long Bone)',
};

const BONE_MARK_LABEL_TH: Readonly<Record<BoneTraumaMark, string>> = {
  score: 'รอยขูด/รอยบากบนผิวกระดูก (Score Mark)',
  kerf: 'ร่องบาดลึกในเนื้อกระดูก (Kerf Mark)',
  fracture: 'กระดูกแตกร้าว/หัก (Fracture)',
  perforation: 'รูทะลุผ่านกระดูก (Bone Perforation)',
};

const ORGAN_BASE_LOSS_ML: Readonly<Record<CanonicalOrganKey, number>> = {
  brain: 210,
  heart: 860,
  lung_left: 340,
  lung_right: 340,
  lung_unspecified: 320,
  diaphragm: 140,
  liver: 490,
  spleen: 440,
  stomach: 145,
  intestines: 165,
  kidneys: 290,
  pancreas: 210,
  gallbladder: 85,
  esophagus: 110,
};

const VESSEL_BASE_LOSS_ML: Readonly<Record<CanonicalVesselKey, number>> = {
  aorta: 1380,
  vena_cava: 1120,
  pulmonary_vessel: 960,
  carotid_jugular: 840,
  femoral_iliac: 720,
  other_major_vessel: 560,
};

const BONE_BASE_LOSS_ML: Readonly<Record<CanonicalBoneKey, number>> = {
  ribcage: 85,
  sternum: 95,
  spine: 110,
  skull: 120,
  pelvis: 310,
  limb_bone: 180,
};

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return v < min ? min : v > max ? max : v;
}

function classifyOrganToken(raw: string): {
  organ?: CanonicalOrganKey;
  vessel?: CanonicalVesselKey;
  bone?: CanonicalBoneKey;
} {
  const s = raw.trim().toLowerCase();
  if (!s) return {};

  // Vessels (also catches aorta/iliac passed inside damagedOrgans)
  if (s.includes('aorta') || s.includes('เอออร์ตา')) return { vessel: 'aorta' };
  if (s.includes('vena') || s.includes('cava') || s.includes('วีนาคาวา')) return { vessel: 'vena_cava' };
  if (s.includes('pulmonary') && (s.includes('artery') || s.includes('vein') || s.includes('vessel'))) {
    return { vessel: 'pulmonary_vessel' };
  }
  if (s.includes('carotid') || s.includes('jugular') || s.includes('คาโรติด')) {
    return { vessel: 'carotid_jugular' };
  }
  if (s.includes('femoral') || s.includes('iliac') || s.includes('ฟีเมอรัล')) {
    return { vessel: 'femoral_iliac' };
  }
  if (s.includes('vessel') || s.includes('artery') || s.includes('vein') || s.includes('หลอดเลือด')) {
    return { vessel: 'other_major_vessel' };
  }

  // Bones (also catches ribcage/spine passed inside damagedOrgans)
  if (s.includes('sternum') || s.includes('กระดูกอก')) return { bone: 'sternum' };
  if (s.includes('rib') || s.includes('ซี่โครง')) return { bone: 'ribcage' };
  if (s.includes('spine') || s.includes('vertebra') || s.includes('สันหลัง')) return { bone: 'spine' };
  if (s.includes('skull') || s.includes('crani') || s.includes('กะโหลก')) return { bone: 'skull' };
  if (s.includes('pelvi') || s.includes('เชิงกราน')) return { bone: 'pelvis' };
  if (s.includes('femur') || s.includes('humerus') || s.includes('tibia') || s.includes('clavicle') || s.includes('bone')) {
    return { bone: 'limb_bone' };
  }

  // Visceral organs
  if (s.includes('brain') || s.includes('cereb') || s.includes('สมอง')) return { organ: 'brain' };
  if (s.includes('heart') || s.includes('pericard') || s.includes('cardiac') || s.includes('หัวใจ')) {
    return { organ: 'heart' };
  }
  if (s.includes('lung') || s.includes('pulmon') || s.includes('ปอด')) {
    if (s.includes('left') || s.endsWith('_l') || s.includes('ซ้าย')) return { organ: 'lung_left' };
    if (s.includes('right') || s.endsWith('_r') || s.includes('ขวา')) return { organ: 'lung_right' };
    return { organ: 'lung_unspecified' };
  }
  if (s.includes('diaphragm') || s.includes('กะบังลม')) return { organ: 'diaphragm' };
  if (s.includes('liver') || s.includes('hepat') || s.includes('ตับอ่อน') === false && s.includes('ตับ')) {
    return { organ: 'liver' };
  }
  if (s.includes('pancrea') || s.includes('ตับอ่อน')) return { organ: 'pancreas' };
  if (s.includes('spleen') || s.includes('splen') || s.includes('ม้าม')) return { organ: 'spleen' };
  if (s.includes('stomach') || s.includes('gastric') || s.includes('กระเพาะ')) return { organ: 'stomach' };
  if (
    s.includes('intestin') ||
    s.includes('colon') ||
    s.includes('bowel') ||
    s.includes('duoden') ||
    s.includes('appendix') ||
    s.includes('rectum') ||
    s.includes('ลำไส้')
  ) {
    return { organ: 'intestines' };
  }
  if (s.includes('kidney') || s.includes('renal') || s.includes('ไต')) return { organ: 'kidneys' };
  if (s.includes('gallbladder') || s.includes('bile') || s.includes('ถุงน้ำดี')) {
    return { organ: 'gallbladder' };
  }
  if (s.includes('esophag') || s.includes('oesophag') || s.includes('หลอดอาหาร')) {
    return { organ: 'esophagus' };
  }

  return {};
}

interface ParsedWoundStructures {
  readonly organs: Set<CanonicalOrganKey>;
  readonly vessels: Set<CanonicalVesselKey>;
  readonly bones: Set<CanonicalBoneKey>;
  readonly boneMarks: Set<BoneTraumaMark>;
}

function extractWoundStructures(wound: CumulativeWoundInput): ParsedWoundStructures {
  const organs = new Set<CanonicalOrganKey>();
  const vessels = new Set<CanonicalVesselKey>();
  const bones = new Set<CanonicalBoneKey>();
  const boneMarks = new Set<BoneTraumaMark>();

  const ingest = (list: readonly string[] | undefined, defaultKind: 'organ' | 'vessel' | 'bone') => {
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
      const parsed = classifyOrganToken(list[i]);
      if (parsed.organ) organs.add(parsed.organ);
      if (parsed.vessel) vessels.add(parsed.vessel);
      if (parsed.bone) bones.add(parsed.bone);
      if (!parsed.organ && !parsed.vessel && !parsed.bone && list[i].trim().length > 0) {
        if (defaultKind === 'vessel') vessels.add('other_major_vessel');
        else if (defaultKind === 'bone') bones.add('limb_bone');
      }
    }
  };

  ingest(wound.damagedOrgans, 'organ');
  ingest(wound.damagedVessels, 'vessel');
  ingest(wound.damagedBones, 'bone');

  if (wound.boneTraumaMarks) {
    for (let i = 0; i < wound.boneTraumaMarks.length; i++) {
      boneMarks.add(wound.boneTraumaMarks[i]);
    }
  } else if (bones.size > 0) {
    // Infer standard forensic bone mark when bone struck without explicit mark list
    if (wound.modality === 'firearm') {
      boneMarks.add(wound.isPerforating ? 'perforation' : 'fracture');
    } else if (wound.modality === 'slash') {
      boneMarks.add('kerf');
    } else {
      boneMarks.add('score');
    }
  }

  return { organs, vessels, bones, boneMarks };
}

function estimateSingleWoundBloodLossMl(
  wound: CumulativeWoundInput,
  parsed: ParsedWoundStructures,
  elapsedMin: number,
  alreadyArrested: boolean
): number {
  if (wound.estimatedBloodLossMl !== undefined && Number.isFinite(wound.estimatedBloodLossMl)) {
    const raw = Math.max(0, wound.estimatedBloodLossMl);
    return alreadyArrested ? raw * 0.08 : raw;
  }

  // Postmortem/arrested wounds lose arterial pressure -> only minimal passive venous oozing
  const postmortemScale = alreadyArrested ? 0.08 : 1.0;

  if (wound.bleedRateMlPerMin !== undefined && Number.isFinite(wound.bleedRateMlPerMin)) {
    const rate = Math.max(0, wound.bleedRateMlPerMin);
    const isWithdrawnStab =
      wound.modality === 'stab' && (wound.withdrawn === true || wound.isEmbedded === false);
    const tamponadeMult = isWithdrawnStab ? 2.0 : 1.0;
    return rate * elapsedMin * tamponadeMult * postmortemScale;
  }

  let lossMl = 0;
  for (const v of parsed.vessels) {
    lossMl += VESSEL_BASE_LOSS_ML[v];
  }
  for (const o of parsed.organs) {
    lossMl += ORGAN_BASE_LOSS_ML[o];
  }
  for (const b of parsed.bones) {
    lossMl += BONE_BASE_LOSS_ML[b];
  }

  // Soft-tissue / cutaneous baseline bleeding when no major organ/vessel was struck
  const depth = clamp(wound.depthCm ?? 0, 0, 60);
  const surfLen = clamp(wound.lengthCm ?? 0, 0, 80);
  if (lossMl === 0) {
    const zoneLower = (wound.entryZone ?? '').toLowerCase();
    const zoneMult =
      zoneLower.includes('neck') || zoneLower.includes('คอ')
        ? 2.2
        : zoneLower.includes('thigh') || zoneLower.includes('pelvis') || zoneLower.includes('ขา')
          ? 1.5
          : 1.0;

    if (wound.modality === 'slash') {
      lossMl = (35 + depth * 18 + surfLen * 4.5) * zoneMult;
    } else if (wound.modality === 'stab') {
      lossMl = (30 + depth * 14) * zoneMult;
    } else {
      lossMl = (55 + depth * 12) * zoneMult;
    }
  } else {
    // Modality & energy severity adjustment for deep internal trauma
    const modalityMult =
      wound.modality === 'firearm'
        ? wound.hasCavitationOrFragments
          ? 1.24
          : 1.12
        : wound.modality === 'slash'
          ? 1.06
          : 1.0;
    lossMl *= modalityMult;
    if (wound.isPerforating) {
      lossMl *= 1.15;
    }
  }

  // Scale modestly with elapsed time around 1.5 min reference window
  const timeScale = clamp(0.6 + 0.4 * (elapsedMin / DEFAULT_ELAPSED_MINUTES), 0.45, 2.2);
  lossMl *= timeScale;

  // Embedded stab blade = 1.0x (partial tamponade); Withdrawn stab blade = strictly 2.0x (loss of tamponade, idempotent)
  if (wound.modality === 'stab' && (wound.withdrawn === true || wound.isEmbedded === false)) {
    lossMl *= 2.0;
  }

  return Math.round(lossMl * postmortemScale);
}

// ============================================================================
// CORE CUMULATIVE TRAUMA ANALYZER
// ============================================================================

function buildBaselineReport(totalBloodVolumeMl: number): CumulativeTraumaReport {
  return {
    woundCount: 0,
    vitals: {
      totalBloodVolumeMl,
      cumulativeBloodLossMl: 0,
      bloodLossPct: 0,
      shockClass: 'normal',
      shockClassLabelTh: 'ปกติ',
      heartRateBpm: 72,
      heartRhythmLabelTh: 'จังหวะไซนัสปกติ (Normal Sinus Rhythm)',
      bpSystolic: 120,
      bpDiastolic: 80,
      bpDisplayTh: '120/80 mmHg',
      mapMmHg: 93,
      pulsePressureMmHg: 40,
      respiratoryRate: 14,
      spo2Pct: 99,
      gcsScore: 15,
      avpuCode: 'A',
      consciousnessTh: 'ตื่นตัว รู้สึกตัวดี (Alert)',
    },
    pathophysiologyCascade: [
      {
        id: 'baseline_homeostasis',
        severity: 'info',
        systemTh: 'ภาวะสมดุลร่างกาย (Homeostasis)',
        titleTh: 'ระบบไหลเวียนโลหิตและการหายใจทำงานปกติ',
        mechanismTh:
          'ยังไม่มีบาดแผลหรือการสูญเสียเลือด ปริมาตรเลือดไหลเวียน ความดันโลหิต และการแลกเปลี่ยนแก๊สในปอดอยู่ในเกณฑ์ปกติสมบูรณ์',
      },
    ],
    sensoryTimeline: [
      {
        phase: 'immediate',
        timeWindowTh: 'สภาวะปกติ (Baseline)',
        titleTh: 'ไม่พบอาการเจ็บปวดหรือภาวะตื่นตระหนก',
        descriptionTh: 'ร่างกายอยู่ในสภาวะสมดุล รับรู้สิ่งแวดล้อมได้ชัดเจน หายใจสะดวกและควบคุมการเคลื่อนไหวได้เต็มที่',
        symptomsTh: ['รู้สึกตัวดี (Alert)', 'หายใจสม่ำเสมอ ไม่เหนื่อยหอบ', 'ผิวหนังอุ่น สีผิวปกติ'],
      },
    ],
    forensic: {
      primaryCauseTh: 'ไม่มีการบาดเจ็บ (No Trauma Detected)',
      contributingFactorsTh: [],
      timeToIncapacitationTh: 'ไม่มีภาวะหมดสภาพ (Fully Functional)',
      survivalWindowTh: 'ปกติ — ไม่มีภัยคุกคามต่อชีวิต',
      severityTier: 'stable',
      severityLabelTh: 'ปกติ / มั่นคง (Stable)',
      survivalProbabilityPct: 100,
      pattern: {
        totalWounds: 0,
        countByModality: { firearm: 0, stab: 0, slash: 0 },
        perforatingCount: 0,
        embeddedBladeCount: 0,
        withdrawnBladeCount: 0,
        deepestTrackCm: 0,
        longestSurfaceCutCm: 0,
        damagedOrgansTh: [],
        damagedVesselsTh: [],
        damagedBonesTh: [],
        boneTraumaMarks: [],
        antemortemWoundCount: 0,
        agonalOrPostmortemWoundCount: 0,
        firstFatalWoundIndex: null,
        postmortemNoteTh: null,
      },
      summaryNarrativeTh:
        'ยังไม่พบการบาดเจ็บสะสมบนร่างกาย สัญญาณชีพและสภาวะทางนิติเวชอยู่ในระดับปกติสมบูรณ์ (โอกาสรอดชีวิต 100%)',
    },
  };
}

/**
 * Analyzes cumulative physiological, sensory, and forensic trauma across all recorded
 * Firearm, Stab, and Slash wounds.
 */
export function analyzeCumulativeTrauma(
  wounds: readonly CumulativeWoundInput[],
  options?: CumulativeTraumaOptions
): CumulativeTraumaReport {
  const bodyWeightKg =
    options?.bodyWeightKg !== undefined &&
    Number.isFinite(options.bodyWeightKg) &&
    options.bodyWeightKg > 0
      ? clamp(options.bodyWeightKg, 20, 200)
      : DEFAULT_BODY_WEIGHT_KG;

  const totalBloodVolumeMl =
    options?.totalBloodVolumeMl !== undefined &&
    Number.isFinite(options.totalBloodVolumeMl) &&
    options.totalBloodVolumeMl > 0
      ? Math.round(options.totalBloodVolumeMl)
      : Math.round(bodyWeightKg * BLOOD_VOLUME_ML_PER_KG);
  const elapsedMin =
    options?.elapsedMinutes !== undefined && Number.isFinite(options.elapsedMinutes)
      ? clamp(options.elapsedMinutes, 0.2, 30)
      : DEFAULT_ELAPSED_MINUTES;

  if (wounds.length === 0) {
    return buildBaselineReport(totalBloodVolumeMl);
  }

  // Sort deterministically by sequenceIndex or timestampMs when provided, otherwise preserve input order
  const orderedWounds = wounds.map((w, idx) => ({ wound: w, origIdx: idx }));
  orderedWounds.sort((a, b) => {
    if (a.wound.sequenceIndex !== undefined && b.wound.sequenceIndex !== undefined) {
      if (a.wound.sequenceIndex !== b.wound.sequenceIndex) {
        return a.wound.sequenceIndex - b.wound.sequenceIndex;
      }
    } else if (a.wound.timestampMs !== undefined && b.wound.timestampMs !== undefined) {
      if (a.wound.timestampMs !== b.wound.timestampMs) {
        return a.wound.timestampMs - b.wound.timestampMs;
      }
    }
    return a.origIdx - b.origIdx;
  });

  // Aggregate across sequential wounds while tracking Antemortem vs. Agonal/Postmortem boundary
  const countByModality: Record<TraumaModality, number> = { firearm: 0, stab: 0, slash: 0 };
  const allOrgans = new Set<CanonicalOrganKey>();
  const allVessels = new Set<CanonicalVesselKey>();
  const allBones = new Set<CanonicalBoneKey>();
  const allBoneMarks = new Set<BoneTraumaMark>();
  const severedZones = new Set<string>();

  let perforatingCount = 0;
  let embeddedBladeCount = 0;
  let withdrawnBladeCount = 0;
  let deepestTrackCm = 0;
  let longestSurfaceCutCm = 0;
  let unspecifiedLungHits = 0;
  let heartHitCount = 0;
  let brainHitCount = 0;
  let aortaHitCount = 0;
  let hasCavitation = false;

  let runningLossMl = 0;
  let fatalArrestReached = false;
  let firstFatalWoundIndex: number | null = null;
  let antemortemWoundCount = 0;
  let agonalOrPostmortemWoundCount = 0;

  for (let i = 0; i < orderedWounds.length; i++) {
    const w = orderedWounds[i].wound;
    const parsed = extractWoundStructures(w);
    const sevZone = w.severedZone ? w.severedZone.toLowerCase().trim() : '';

    const wasAlreadyFatal = fatalArrestReached;
    if (wasAlreadyFatal) {
      agonalOrPostmortemWoundCount++;
    } else {
      antemortemWoundCount++;
    }

    countByModality[w.modality]++;
    if (w.isPerforating) perforatingCount++;
    if (w.isEmbedded) embeddedBladeCount++;
    if (w.modality === 'stab' && (w.withdrawn === true || w.isEmbedded === false)) {
      withdrawnBladeCount++;
    }
    if (w.hasCavitationOrFragments) hasCavitation = true;

    const depth = Number.isFinite(w.depthCm) ? Math.max(0, w.depthCm ?? 0) : 0;
    const surfLen = Number.isFinite(w.lengthCm) ? Math.max(0, w.lengthCm ?? 0) : 0;
    if (depth > deepestTrackCm) deepestTrackCm = depth;
    if (surfLen > longestSurfaceCutCm) longestSurfaceCutCm = surfLen;

    for (const o of parsed.organs) {
      allOrgans.add(o);
      if (o === 'lung_unspecified') unspecifiedLungHits++;
      if (o === 'heart') heartHitCount++;
      if (o === 'brain') brainHitCount++;
    }
    for (const v of parsed.vessels) {
      allVessels.add(v);
      if (v === 'aorta') aortaHitCount++;
    }
    for (const b of parsed.bones) {
      allBones.add(b);
    }
    for (const m of parsed.boneMarks) {
      allBoneMarks.add(m);
    }

    let severMinLossMl = 0;
    if (sevZone) {
      severedZones.add(sevZone);
      allBoneMarks.add('fracture');
      if (sevZone === 'torso_waist') {
        allVessels.add('aorta');
        allVessels.add('vena_cava');
        allBones.add('spine');
        allBones.add('ribcage');
        aortaHitCount++;
        severMinLossMl = wasAlreadyFatal ? 240 : 2650;
      } else if (sevZone === 'neck_head') {
        allVessels.add('carotid_jugular');
        allBones.add('spine');
        allOrgans.add('brain');
        brainHitCount++;
        severMinLossMl = wasAlreadyFatal ? 200 : 2250;
      } else if (sevZone === 'left_leg' || sevZone === 'right_leg') {
        allVessels.add('femoral_iliac');
        allBones.add('limb_bone');
        severMinLossMl = wasAlreadyFatal ? 160 : 1520;
      } else if (sevZone === 'left_arm' || sevZone === 'right_arm') {
        allVessels.add('other_major_vessel');
        allBones.add('limb_bone');
        severMinLossMl = wasAlreadyFatal ? 120 : 1320;
      }
    }

    // Diminishing repeat-hit bleeding multiplier keeps multi-wound accumulation realistic
    const woundLoss = Math.max(
      estimateSingleWoundBloodLossMl(w, parsed, elapsedMin, wasAlreadyFatal),
      severMinLossMl
    );
    const repeatFactor = sevZone ? 1.0 : i === 0 ? 1.0 : Math.max(0.55, 1 - i * 0.06);
    runningLossMl += woundLoss * repeatFactor;

    // Evaluate whether cumulative trauma at wound `i` has triggered fatal cardiac/CNS arrest
    if (!fatalArrestReached) {
      const runningPct = (runningLossMl / totalBloodVolumeMl) * 100;
      const directFatalSever = sevZone === 'torso_waist' || sevZone === 'neck_head';
      const directFatalBrain = parsed.organs.has('brain') && (w.modality === 'firearm' || depth >= 5);
      const directFatalHeart =
        parsed.organs.has('heart') &&
        !w.isEmbedded &&
        (w.modality === 'firearm' || w.isPerforating || heartHitCount >= 2 || runningPct >= 30);
      const directFatalAorta =
        parsed.vessels.has('aorta') && !w.isEmbedded && (runningPct >= 34 || aortaHitCount >= 2 || w.modality === 'firearm');
      const fatalExsanguination = runningPct >= 52;

      if (directFatalSever || directFatalBrain || directFatalHeart || directFatalAorta || fatalExsanguination) {
        fatalArrestReached = true;
        firstFatalWoundIndex = i;
      }
    }
  }

  const hasTorsoTransection = severedZones.has('torso_waist');
  const hasDecapitation = severedZones.has('neck_head');
  const hasSeveredLimb =
    severedZones.has('left_arm') ||
    severedZones.has('right_arm') ||
    severedZones.has('left_leg') ||
    severedZones.has('right_leg');

  // Resolve final cumulative blood loss (respect explicit options.totalBloodLossMl override if given)
  const rawCumulativeLossMl =
    options?.totalBloodLossMl !== undefined && Number.isFinite(options.totalBloodLossMl)
      ? Math.max(0, options.totalBloodLossMl)
      : runningLossMl;
  const cumulativeBloodLossMl = Math.round(clamp(rawCumulativeLossMl, 0, totalBloodVolumeMl * 0.85));
  const bloodLossPct = Number(((cumulativeBloodLossMl / totalBloodVolumeMl) * 100).toFixed(1));

  // Anatomical status flags
  const hasHeart = allOrgans.has('heart');
  const hasBrain = allOrgans.has('brain');
  const hasLeftLung = allOrgans.has('lung_left');
  const hasRightLung = allOrgans.has('lung_right');
  const hasAnyLung = hasLeftLung || hasRightLung || allOrgans.has('lung_unspecified');
  const hasBilateralLungs = (hasLeftLung && hasRightLung) || unspecifiedLungHits >= 2;
  const hasDiaphragm = allOrgans.has('diaphragm');
  const hasLiver = allOrgans.has('liver');
  const hasSpleen = allOrgans.has('spleen');
  const hasStomach = allOrgans.has('stomach');
  const hasIntestines = allOrgans.has('intestines');
  const hasKidneys = allOrgans.has('kidneys');
  const hasAorta = allVessels.has('aorta');
  const hasMajorVessels = allVessels.size > 0;
  const hasRibsOrSternum = allBones.has('ribcage') || allBones.has('sternum');
  const hasSpine = allBones.has('spine');
  const hasEmbeddedBlade = embeddedBladeCount > 0;

  // Re-evaluate arrest if explicit totalBloodLossMl override exceeds exsanguination threshold
  const isCardiacArrest =
    fatalArrestReached ||
    hasTorsoTransection ||
    hasDecapitation ||
    bloodLossPct >= 52 ||
    (hasBrain && bloodLossPct >= 20) ||
    (hasHeart && hasAorta && !hasEmbeddedBlade);

  const isVFib =
    !isCardiacArrest &&
    ((hasHeart && bloodLossPct >= 35) || (bloodLossPct >= 46 && bloodLossPct < 52));

  const hasVisceralOrganTrauma =
    hasBrain ||
    hasHeart ||
    hasMajorVessels ||
    hasAnyLung ||
    hasLiver ||
    hasSpleen ||
    hasStomach ||
    hasIntestines ||
    hasKidneys ||
    hasSpine ||
    allOrgans.has('esophagus') ||
    allOrgans.has('pancreas') ||
    allOrgans.has('gallbladder') ||
    hasEmbeddedBlade;

  // 1. ATLS Shock Class
  let shockClass: ShockClassCode;
  let shockClassLabelTh: string;
  if (bloodLossPct > 40 || isCardiacArrest || isVFib) {
    shockClass = 'class_4';
    shockClassLabelTh = isCardiacArrest
      ? 'ช็อกระดับ 4 / ภาวะหัวใจหยุดเต้น (ATLS Class IV — Arrest)'
      : 'ช็อกจากการเสียเลือดระดับ 4 (ATLS Class IV — วิกฤต)';
  } else if (bloodLossPct >= 30) {
    shockClass = 'class_3';
    shockClassLabelTh = 'ช็อกจากการเสียเลือดระดับ 3 (ATLS Class III — รุนแรง)';
  } else if (bloodLossPct >= 15) {
    shockClass = 'class_2';
    shockClassLabelTh = 'ช็อกจากการเสียเลือดระดับ 2 (ATLS Class II — ปานกลาง)';
  } else if (bloodLossPct >= 5) {
    shockClass = 'class_1';
    shockClassLabelTh = 'ช็อกจากการเสียเลือดระดับ 1 (ATLS Class I — ระยะชดเชย)';
  } else if (hasVisceralOrganTrauma) {
    shockClass = 'class_1';
    shockClassLabelTh = 'ช็อกจากการเสียเลือดระดับ 1 (ATLS Class I — บาดเจ็บอวัยวะภายใน)';
  } else {
    shockClass = 'normal';
    shockClassLabelTh = 'ปกติ (การเสียเลือดน้อยกว่า 5%)';
  }

  // 2. Dynamic Hemodynamic Vitals
  let heartRateBpm: number;
  let heartRhythmLabelTh: string;
  let bpSystolic: number;
  let bpDiastolic: number;
  let respiratoryRate: number;
  let spo2Pct: number;
  let gcsScore: number;
  let avpuCode: AvpuCode;
  let consciousnessTh: string;

  if (isCardiacArrest) {
    heartRateBpm = 0;
    heartRhythmLabelTh = hasHeart
      ? 'หัวใจหยุดเต้นจากบาดแผลโดยตรง/เสียเลือดรุนแรง (Asystole / PEA)'
      : 'หัวใจหยุดเต้นจากการเสียเลือดเฉียบพลัน (Exsanguination Arrest)';
    bpSystolic = 0;
    bpDiastolic = 0;
    respiratoryRate = 0;
    spo2Pct = 0;
    gcsScore = 3;
    avpuCode = 'U';
    consciousnessTh = 'หมดสติ ไม่ตอบสนอง (Unresponsive — GCS 3)';
  } else if (isVFib) {
    heartRateBpm = 0;
    heartRhythmLabelTh = 'หัวใจห้องล่างเต้นพลิ้วไร้ประสิทธิภาพ (Ventricular Fibrillation)';
    bpSystolic = 42;
    bpDiastolic = 24;
    respiratoryRate = 6;
    spo2Pct = hasBilateralLungs ? 58 : hasAnyLung ? 68 : 74;
    gcsScore = 4;
    avpuCode = 'U';
    consciousnessTh = 'หมดสติ ใกล้หยุดหายใจ (Unresponsive / Agonal — GCS 4)';
  } else {
    // Heart Rate: sympathetic compensation 72 -> 152 BPM
    const shockDrive = clamp(bloodLossPct / 45, 0, 1);
    const painStressBoost = hasHeart || hasAnyLung || hasMajorVessels ? 14 : 8;
    heartRateBpm = Math.round(clamp(72 + painStressBoost + 72 * Math.pow(shockDrive, 0.92), 72, 156));
    if (hasSpine && bloodLossPct < 20) {
      // Neurogenic shock blunts compensatory tachycardia
      heartRateBpm = Math.round(clamp(heartRateBpm - 26, 56, 110));
    }
    heartRhythmLabelTh =
      heartRateBpm >= 135
        ? 'หัวใจเต้นเร็วมากจากภาวะช็อกรุนแรง (Severe Sinus Tachycardia)'
        : heartRateBpm >= 100
          ? 'หัวใจเต้นเร็วเพื่อชดเชยการเสียเลือด (Compensatory Tachycardia)'
          : 'จังหวะไซนัสปกติ (Normal Sinus Rhythm)';

    // Blood Pressure with realistic narrowed pulse pressure in ATLS Class II & III
    if (bloodLossPct < 15) {
      const f = bloodLossPct / 15;
      bpSystolic = Math.round(120 - 6 * f);
      bpDiastolic = Math.round(80 + 2 * f);
    } else if (bloodLossPct < 30) {
      // Class II: peripheral vasoconstriction elevates diastolic -> narrowed pulse pressure (~24-30 mmHg)
      const f = (bloodLossPct - 15) / 15;
      bpSystolic = Math.round(114 - 16 * f);
      bpDiastolic = Math.round(82 + 4 * f - 10 * f * f);
    } else if (bloodLossPct <= 40) {
      // Class III: decompensated hypotension with narrow pulse pressure (~18-24 mmHg)
      const f = (bloodLossPct - 30) / 10;
      bpSystolic = Math.round(98 - 26 * f);
      bpDiastolic = Math.round(76 - 24 * f);
    } else {
      // Class IV pre-arrest critical hypotension
      const f = clamp((bloodLossPct - 40) / 12, 0, 1);
      bpSystolic = Math.round(72 - 22 * f);
      bpDiastolic = Math.round(52 - 20 * f);
    }

    // Tamponade or neurogenic spine trauma drops systolic output further
    if (hasHeart) {
      bpSystolic = Math.max(48, bpSystolic - 18);
      bpDiastolic = Math.max(30, bpDiastolic - 8);
    }
    if (hasSpine) {
      bpSystolic = Math.max(58, bpSystolic - 14);
      bpDiastolic = Math.max(36, bpDiastolic - 12);
    }
    if (bpDiastolic >= bpSystolic - 12) {
      bpDiastolic = Math.max(24, bpSystolic - 16);
    }

    // Respiratory Rate
    const pulmonaryDrive = hasBilateralLungs ? 14 : hasAnyLung ? 8 : hasDiaphragm ? 6 : hasRibsOrSternum ? 4 : 0;
    respiratoryRate = Math.round(clamp(14 + 18 * shockDrive + pulmonaryDrive, 14, 42));

    // SpO2 %: drops steeply with lung / diaphragm injury
    let spo2Drop = shockDrive * 6;
    if (hasBilateralLungs) spo2Drop += 24;
    else if (hasAnyLung) spo2Drop += 11;
    if (hasDiaphragm) spo2Drop += 6;
    if (hasRibsOrSternum) spo2Drop += 3;
    if (hasHeart) spo2Drop += 5;
    spo2Pct = Math.round(clamp(99 - spo2Drop, 62, 99));

    // Consciousness (AVPU / GCS)
    if (hasBrain) {
      gcsScore = 6;
      avpuCode = 'P';
      consciousnessTh = 'ซึมลึก ตอบสนองเฉพาะสิ่งกระตุ้นความเจ็บปวดจากบาดเจ็บสมอง (Pain — GCS 6)';
    } else if (shockClass === 'class_4' || spo2Pct < 75) {
      gcsScore = 7;
      avpuCode = 'P';
      consciousnessTh = 'ซึมลึก ใกล้หมดสติ ตอบสนองเฉพาะความเจ็บปวด (Pain / Obtunded — GCS 7)';
    } else if (shockClass === 'class_3' || spo2Pct < 85) {
      gcsScore = 11;
      avpuCode = 'V';
      consciousnessTh = 'สับสน ง่วงซึม ตอบสนองเมื่อเรียกเสียงดัง (Voice / Confused — GCS 11)';
    } else if (shockClass === 'class_2') {
      gcsScore = 14;
      avpuCode = 'A';
      consciousnessTh = 'รู้สึกตัวแต่กระสับกระส่าย วิตกกังวลสูง (Alert / Restless — GCS 14)';
    } else {
      gcsScore = 15;
      avpuCode = 'A';
      consciousnessTh = 'ตื่นตัว รู้สึกตัวดี มีอาการปวดและตื่นตระหนก (Alert — GCS 15)';
    }
  }

  const pulsePressureMmHg = Math.max(0, bpSystolic - bpDiastolic);
  const mapMmHg = bpSystolic > 0 ? Math.round((bpSystolic + 2 * bpDiastolic) / 3) : 0;
  const bpDisplayTh =
    bpSystolic > 0 ? `${bpSystolic}/${bpDiastolic} mmHg` : 'วัดค่าไม่ได้ (Unrecordable)';

  const vitals: VitalsEstimate = {
    totalBloodVolumeMl,
    cumulativeBloodLossMl,
    bloodLossPct,
    shockClass,
    shockClassLabelTh,
    heartRateBpm,
    heartRhythmLabelTh,
    bpSystolic,
    bpDiastolic,
    bpDisplayTh,
    mapMmHg,
    pulsePressureMmHg,
    respiratoryRate,
    spo2Pct,
    gcsScore,
    avpuCode,
    consciousnessTh,
  };

  // ============================================================================
  // 3. ACTIVE PATHOPHYSIOLOGY CASCADE
  // ============================================================================
  const cascade: PhysiologyCascadeItem[] = [];

  const severZoneLabelMap: Record<string, string> = {
    torso_waist: 'ลำตัว/เอวขาดครึ่งท่อน (Complete Torso Transection)',
    neck_head: 'ศีรษะและลำคอถูกตัดขาด (Complete Decapitation)',
    left_arm: 'แขนซ้ายถูกตัดขาด (Left Upper Limb Amputation)',
    right_arm: 'แขนขวาถูกตัดขาด (Right Upper Limb Amputation)',
    left_leg: 'ขาซ้ายถูกตัดขาด (Left Lower Limb Amputation)',
    right_leg: 'ขาขวาถูกตัดขาด (Right Lower Limb Amputation)',
  };
  const severedZonesTh = Array.from(severedZones).map((z) => severZoneLabelMap[z] ?? z);

  if (hasTorsoTransection) {
    cascade.push({
      id: 'dismemberment_torso_transection',
      severity: 'fatal',
      systemTh: 'การตัดขาดลำตัวสมบูรณ์ (Complete Torso Transection)',
      titleTh: 'ลำตัวถูกตัดขาดครึ่งท่อน — เสียชีวิตเฉียบพลันทันที (Instant Fatal Transection)',
      mechanismTh:
        'หลอดเลือดแดงใหญ่ช่องท้อง (Abdominal Aorta), หลอดเลือดดำใหญ่ (IVC), กระดูกสันหลัง/ไขสันหลัง และอวัยวะในช่องท้องถูกตัดขาดสมบูรณ์พร้อมกัน เกิดภาวะความดันโลหิตตกเป็นศูนย์และหัวใจหยุดเต้นทันที (Instant Exsanguination & Catastrophic Shock)',
    });
  }

  if (hasDecapitation) {
    cascade.push({
      id: 'dismemberment_decapitation',
      severity: 'fatal',
      systemTh: 'การตัดขาดบริเวณลำคอ (Complete Decapitation)',
      titleTh: 'ศีรษะถูกตัดขาดสมบูรณ์ — ระบบประสาทส่วนกลางและหลอดเลือดคาโรติดขาดทันที',
      mechanismTh:
        'ไขสันหลังระดับคอ (Cervical Spinal Cord), หลอดลม และหลอดเลือดแดงคาโรติดทั้งสองข้างถูกตัดขาดพร้อมกัน สมองขาดเลือดและสัญญาณประสาทควบคุมการหายใจ/หัวใจหยุดทำงานทันที',
    });
  }

  if (hasSeveredLimb) {
    const limbList = Array.from(severedZones)
      .filter((z) => z !== 'torso_waist' && z !== 'neck_head')
      .map((z) => severZoneLabelMap[z] ?? z)
      .join(', ');
    cascade.push({
      id: 'dismemberment_limb_amputation',
      severity: bloodLossPct >= 40 || isCardiacArrest ? 'fatal' : 'critical',
      systemTh: 'การตัดขาดแขน/ขา (Traumatic Limb Amputation)',
      titleTh: `อวัยวะรยางค์ถูกตัดขาด (${limbList}) — เลือดแดงใหญ่พุ่งเป็นจังหวะและช็อกระดับ III–IV เฉียบพลัน`,
      mechanismTh:
        'หลอดเลือดแดงหลักของแขน/ขา (Brachial / Femoral / Tibial Artery) ถูกตัดขาดสมบูรณ์พร้อมกระดูกและเส้นประสาท เกิดเลือดแดงความดันสูงพุ่งจากตออวัยวะ ทำให้สูญเสียเลือดปริมาณมหาศาลและเข้าสู่ภาวะช็อกระดับ III–IV ภายในไม่กี่นาที หากไม่รัดสายห้ามเลือด (Tourniquet) เหนือแผลทันที',
    });
  }

  if (hasEmbeddedBlade) {
    cascade.push({
      id: 'embedded_blade_tamponade',
      severity: 'critical',
      systemTh: 'กลไกอุดแผลฉุกเฉิน (Impaled Foreign Body)',
      titleTh: `ใบมีดคาอยู่ในบาดแผล ${embeddedBladeCount} ตำแหน่ง — เกิดภาวะ Tamponade Effect (เลือดออก 1×)`,
      mechanismTh:
        'ใบมีดที่คาอยู่ในร่างกายกำลังกดทับและอุดปากแผลรวมถึงผนังหลอดเลือดที่ฉีกขาดไว้ชั่วคราว (Tamponade Effect) ห้ามชักใบมีดออกนอกห้องผ่าตัดโดยเด็ดขาด หากชักออกเลือดจะพุ่งทะลักเฉียบพลันเพิ่มเป็น ×2',
    });
  }

  if (withdrawnBladeCount > 0) {
    cascade.push({
      id: 'withdrawn_blade_tamponade_loss',
      severity: 'critical',
      systemTh: 'การสูญเสียแรงกดห้ามเลือด (Loss of Tamponade)',
      titleTh:
        withdrawnBladeCount > 1
          ? `ดึงอาวุธออก (${withdrawnBladeCount} แผล): สูญเสียแรงกดห้ามเลือด ×2`
          : 'ดึงอาวุธออก: สูญเสียแรงกดห้ามเลือด ×2',
      mechanismTh:
        'การชักอาวุธออกจากช่องแผลทำให้สูญเสียแรงกดอุดหลอดเลือด (Tamponade) ทันที อัตราการเสียเลือดพุ่งเพิ่มเป็น 2.0× ส่งผลให้ปริมาณเลือดสูญเสียสะสมและระดับภาวะช็อก (ATLS) ทรุดลงอย่างรวดเร็ว',
    });
  }

  if (hasBrain) {
    cascade.push({
      id: 'cns_brain_destruction',
      severity: 'fatal',
      systemTh: 'ระบบประสาทส่วนกลาง (CNS)',
      titleTh: 'เนื้อสมองได้รับบาดเจ็บโดยตรง — ความดันในกะโหลกพุ่งสูงและศูนย์ควบคุมล้มเหลว',
      mechanismTh:
        'การทำลายเนื้อเยื่อสมองและหลอดเลือดในกะโหลกศีรษะทำให้สูญเสียสติเฉียบพลัน เกิดเลือดออกในสมอง และอาจกดศูนย์ควบคุมการหายใจและหัวใจในก้านสมองจนหยุดทำงานอย่างรวดเร็ว',
    });
  }

  if (hasHeart) {
    cascade.push({
      id: 'cardiac_tamponade_arrest',
      severity: 'fatal',
      systemTh: 'ระบบหัวใจและหลอดเลือด (Cardiovascular)',
      titleTh: 'บาดแผลทะลุหัวใจ/เยื่อหุ้มหัวใจ — ภาวะบีบรัดหัวใจ (Cardiac Tamponade) และแรงสูบฉีดล้มเหลว',
      mechanismTh:
        'เลือดจากห้องหัวใจรั่วเข้าสู่ถุงเยื่อหุ้มหัวใจอย่างรวดเร็ว ทำให้แรงดันในช่องเยื่อหุ้มหัวใจบีบรัดไม่ให้หัวใจคลายตัวรับเลือดได้ (Cardiac Tamponade) ปริมาณเลือดออกจากหัวใจ (Cardiac Output) ตกวูบฉับพลัน เสี่ยงหัวใจหยุดเต้นจากการเสียเลือดและแรงกดบีบภายในไม่กี่วินาทีถึงนาที',
    });
  }

  if (hasMajorVessels) {
    const vesselNames = Array.from(allVessels)
      .map((v) => VESSEL_LABEL_TH[v])
      .join(', ');
    cascade.push({
      id: 'major_vessel_exsanguination',
      severity: hasAorta || allVessels.has('vena_cava') || allVessels.has('pulmonary_vessel') ? 'fatal' : 'critical',
      systemTh: 'หลอดเลือดใหญ่ (Major Vascular)',
      titleTh: `หลอดเลือดใหญ่ฉีกขาด (${vesselNames}) — เสียเลือดแรงดันสูงเฉียบพลัน`,
      mechanismTh:
        'การฉีกขาดของหลอดเลือดหลักที่มีแรงดันโลหิตสูงทำให้เลือดพุ่งออกจากระบบไหลเวียนอย่างมหาศาล ค่าความดันเฉลี่ยหลอดเลือดแดง (MAP) ร่วงลงอย่างรวดเร็ว อวัยวะสำคัญและสมองขาดเลือดไปเลี้ยงเฉียบพลัน (Rapid Exsanguination)',
    });
  }

  if (hasAnyLung) {
    const lungDesc = hasBilateralLungs
      ? 'ปอดทั้งสองข้าง (Bilateral Lung Trauma — วิกฤตสูงสุด)'
      : hasLeftLung
        ? 'ปอดซ้าย (Left Lung)'
        : hasRightLung
          ? 'ปอดขวา (Right Lung)'
          : 'เนื้อปอด (Pulmonary Parenchyma)';
    cascade.push({
      id: 'pulmonary_pneumo_hemothorax',
      severity: hasBilateralLungs ? 'fatal' : 'critical',
      systemTh: 'ระบบทางเดินหายใจ (Respiratory)',
      titleTh: `บาดเจ็บ${lungDesc} — ภาวะลมและเลือดรั่วในช่องเยื่อหุ้มปอด (Pneumohemothorax)`,
      mechanismTh: hasBilateralLungs
        ? 'ปอดทั้งสองข้างถูกเจาะทะลุพร้อมกัน ทำให้เกิดภาวะลมรั่วและเลือดคั่งในช่องเยื่อหุ้มปอดสองข้าง (Bilateral Pneumothorax / Hemothorax) ปอดแฟบทั้งสองข้างอย่างรุนแรง เกิด V/Q Mismatch ขั้นวิกฤต ร่างกายขาดออกซิเจนเฉียบพลัน (Acute Severe Hypoxia) และกดเบียดหลอดเลือดดำใหญ่ในช่องอก'
        : 'อากาศและเลือดไหลเข้าสู่ช่องเยื่อหุ้มปอดทำให้สูญเสียแรงดันลบ เนื้อปอดข้างที่บาดเจ็บแฟบตัว (Open / Tension Pneumothorax & Hemothorax) พื้นที่แลกเปลี่ยนแก๊สลดลงอย่างมาก เกิด V/Q Mismatch และภาวะพร่องออกซิเจนในเลือด (Acute Hypoxia)',
    });
  }

  if (bloodLossPct >= 15) {
    cascade.push({
      id: 'sympathetic_vasoconstriction',
      severity: bloodLossPct >= 30 ? 'critical' : 'warning',
      systemTh: 'การตอบสนองระบบประสาทอัตโนมัติ (Sympathetic Surge)',
      titleTh: `สูญเสียเลือดสะสม ${bloodLossPct}% (${cumulativeBloodLossMl.toLocaleString('en-US')} mL) — หลอดเลือดส่วนปลายหดตัว`,
      mechanismTh:
        'ร่างกายหลั่งอะดรีนาลีนและนอร์อะดรีนาลีนปริมาณมากเพื่อดึงเลือดจากผิวหนังและอวัยวะส่วนปลายไปเลี้ยงสมองและหัวใจ (Peripheral Vasoconstriction) ส่งผลให้ผิวหนังซีด เย็นชื้น มีเหงื่อออกมาก ชีพจรเต้นเร็วและเบาลง พร้อมช่วงความดันโลหิตแคบลง (Narrowed Pulse Pressure)',
    });
  }

  if (hasLiver || hasSpleen) {
    const solidList = [hasLiver ? 'ตับ (Liver)' : null, hasSpleen ? 'ม้าม (Spleen)' : null]
      .filter((x): x is string => x !== null)
      .join(' และ ');
    cascade.push({
      id: 'solid_organ_hemoperitoneum',
      severity: 'critical',
      systemTh: 'อวัยวะตันในช่องท้อง (Solid Viscera)',
      titleTh: `บาดเจ็บ${solidList} — เลือดออกมากในช่องท้อง (Hemoperitoneum)`,
      mechanismTh:
        'เนื้อเยื่อตับและม้ามมีโครงสร้างหลอดเลือดหนาแน่นและเปราะบาง เมื่อฉีกขาดจะเกิดภาวะตกเลือดภายในช่องท้องอย่างต่อเนื่อง (Intraperitoneal Hemorrhage) ทำให้ช่องท้องตึงแข็ง ปวดร้าว และสูญเสียปริมาตรเลือดซ่อนเร้นอย่างรวดเร็ว',
    });
  }

  if (hasStomach || hasIntestines) {
    const giList = [hasStomach ? 'กระเพาะอาหาร' : null, hasIntestines ? 'ลำไส้' : null]
      .filter((x): x is string => x !== null)
      .join(' และ ');
    cascade.push({
      id: 'gi_perforation_peritonitis',
      severity: 'warning',
      systemTh: 'ระบบทางเดินอาหาร (Gastrointestinal)',
      titleTh: `${giList}ทะลุ — กรด น้ำย่อย และเชื้อแบคทีเรียรั่วเข้าสู่ช่องท้อง`,
      mechanismTh:
        'กรดในกระเพาะอาหาร น้ำดี และแบคทีเรียในลำไส้รั่วซึมเข้าสู่เยื่อบุช่องท้อง ทำให้เกิดการระคายเคืองและอักเสบเฉียบพลัน (Chemical & Bacterial Peritonitis) ปวดท้องรุนแรง เกร็งหน้าท้อง และเสี่ยงภาวะติดเชื้อในกระแสเลือดหากไม่ได้รับการผ่าตัดล้างช่องท้อง',
    });
  }

  if (hasKidneys) {
    cascade.push({
      id: 'renal_retroperitoneal_bleed',
      severity: 'warning',
      systemTh: 'ระบบทางเดินปัสสาวะและหลังเยื่อบุช่องท้อง (Retroperitoneal)',
      titleTh: 'เนื้อไตได้รับบาดเจ็บ — เลือดออกหลังเยื่อบุช่องท้อง (Retroperitoneal Hematoma)',
      mechanismTh:
        'ไตได้รับเลือดมาเลี้ยงสูงถึง ~20% ของปริมาณเลือดออกจากหัวใจ การฉีกขาดของเนื้อไตและหลอดเลือดไตทำให้เกิดก้อนเลือดสะสมหลังเยื่อบุช่องท้องและปัสสาวะปนเลือด',
    });
  }

  if (hasRibsOrSternum || hasSpine || hasDiaphragm) {
    const mechParts: string[] = [];
    if (hasRibsOrSternum) {
      mechParts.push(
        'กระดูกซี่โครง/กระดูกอกบาดเจ็บทำให้การขยายตัวของทรวงอกบกพร่อง เกิดอาการเจ็บแปลบทุกครั้งที่หายใจเข้าจนผู้บาดเจ็บเกร็งกล้ามเนื้อไม่กล้าหายใจลึก (Pleuritic Splinting)'
      );
    }
    if (hasDiaphragm) {
      mechParts.push(
        'กะบังลมฉีกขาดทำให้แรงดันช่วยหายใจลดลงอย่างมาก และเสี่ยงอวัยวะในช่องท้องเคลื่อนขึ้นสู่ช่องอก'
      );
    }
    if (hasSpine) {
      mechParts.push(
        'กระดูกสันหลังและไขสันหลังถูกกระทบกระเทือน เสี่ยงอัมพาตเฉียบพลันต่ำกว่าระดับบาดแผลและภาวะช็อกจากระบบประสาท (Neurogenic Shock) ที่ทำให้หลอดเลือดขยายตัวและความดันตก'
      );
    }
    cascade.push({
      id: 'skeletal_mechanics_neurogenic',
      severity: hasSpine ? 'critical' : 'warning',
      systemTh: 'กลไกผนังทรวงอกและกระดูกสันหลัง (Thoracic / Spinal)',
      titleTh: hasSpine
        ? 'กระทบกระดูกสันหลัง/ผนังทรวงอก — เสี่ยง Neurogenic Shock และกลไกการหายใจบกพร่อง'
        : 'ผนังทรวงอก/กะบังลมบาดเจ็บ — กลไกการหายใจบกพร่องและเจ็บแปลบขณะหายใจ',
      mechanismTh: mechParts.join(' '),
    });
  }

  if (cascade.length === 0) {
    cascade.push({
      id: 'soft_tissue_local_bleeding',
      severity: bloodLossPct >= 5 ? 'warning' : 'info',
      systemTh: 'เนื้อเยื่ออ่อนและผิวหนัง (Soft Tissue)',
      titleTh: 'บาดแผลเนื้อเยื่ออ่อนและกล้ามเนื้อ — เลือดออกเฉพาะที่และการอักเสบเฉียบพลัน',
      mechanismTh:
        'เกิดการฉีกขาดของชั้นผิวหนัง ไขมันใต้ผิวหนัง และกล้ามเนื้อ หลอดเลือดฝอยและหลอดเลือดขนาดเล็กเกิดการหดตัวเฉพาะที่และกระตุ้นกลไกการแข็งตัวของเลือด ยังไม่พบความเสียหายต่ออวัยวะสำคัญภายใน',
    });
  }

  // ============================================================================
  // 4. SENSORY & SYMPTOMATIC TIMELINE (THAI)
  // ============================================================================
  const immediateSymptoms: string[] = [];
  if (countByModality.firearm > 0) {
    immediateSymptoms.push('แรงกระแทกหนักฉับพลันคล้ายถูกทุบอย่างแรงพร้อมความร้อนแสบลึกตามแนวกระสุน');
  }
  if (countByModality.stab > 0) {
    immediateSymptoms.push('ความเจ็บแปลบแหลมเฉพาะจุด (A-delta Sharp Pain) พร้อมความรู้สึกแน่นจุกจากแรงดันภายใน');
  }
  if (countByModality.slash > 0) {
    immediateSymptoms.push('อาการแสบเฉียบคมตามแนวรอยฟันและรู้สึกถึงเลือดอุ่นไหลทะลักบนผิวหนัง');
  }
  if (hasAnyLung || hasRibsOrSternum || hasDiaphragm) {
    immediateSymptoms.push('จุกแน่นหน้าอก ลมหายใจสะดุดคล้ายถูกกระแทกจนหายใจไม่ออกชั่วขณะ');
  }
  if (bloodLossPct >= 15 || hasHeart || hasMajorVessels) {
    immediateSymptoms.push('อะดรีนาลีนพุ่งพล่านฉับพลัน อาจเกิดภาวะชารับรู้ความเจ็บปวดลดลงชั่วคราว (Stress-Induced Analgesia) สลับกับอาการใจสั่นรุนแรง');
  } else {
    immediateSymptoms.push('หัวใจเต้นแรงจากความตื่นตระหนก ตื่นตัวสูงและหดเกร็งกล้ามเนื้อป้องกันแผลอัตโนมัติ');
  }
  if (hasBrain) {
    immediateSymptoms.unshift('สูญเสียการรับรู้และหมดสติในเสี้ยววินาทีจากการบาดเจ็บสมองโดยตรง');
  }

  const progressiveSymptoms: string[] = [];
  if (isCardiacArrest || isVFib) {
    progressiveSymptoms.push('การมองเห็นมืดดับอย่างรวดเร็ว (Tunnel Vision -> Blackout) และสูญเสียแรงตึงกล้ามเนื้อจนทรุดล้มหมดสติ');
    progressiveSymptoms.push('สมองขาดออกซิเจนเฉียบพลัน หายใจเฮือก (Agonal Breathing) ก่อนหยุดหายใจและหยุดตอบสนองโดยสิ้นเชิง');
  } else {
    progressiveSymptoms.push('ความปวดลึกหน่วงเต้นตุบๆ ต่อเนื่อง (C-fiber Visceral/Throbbing Pain) ขยายวงกว้างรอบบริเวณบาดแผล');
    if (hasAnyLung || hasDiaphragm || hasRibsOrSternum) {
      progressiveSymptoms.push('หอบเหนื่อยรุนแรง หายใจไม่อิ่ม กระหายอากาศ (Air Hunger / Dyspnea) เจ็บแปลบทุกครั้งที่ขยับทรวงอก');
    }
    if (bloodLossPct >= 15) {
      progressiveSymptoms.push('ผิวหนังเย็นชื้น เหงื่อกาฬแตก (Cold Sweat) ปากแห้งและกระหายน้ำอย่างรุนแรง');
    }
    if (bloodLossPct >= 25 || hasHeart || hasMajorVessels) {
      progressiveSymptoms.push('หน้ามืด วิงเวียน มองเห็นแคบลงคล้ายอุโมงค์ (Tunnel Vision) จากภาวะสมองขาดเลือด แขนขาอ่อนแรงและเสี่ยงเป็นลมหมดสติ (Syncope)');
    }
    if (hasStomach || hasIntestines || hasLiver || hasSpleen) {
      progressiveSymptoms.push('ปวดตึงแน่นทั่วช่องท้อง คลื่นไส้ หน้าท้องเกร็งแข็งจากการระคายเคืองเลือดและน้ำย่อยในช่องท้อง');
    }
    if (hasSpine) {
      progressiveSymptoms.push('ชาและสูญเสียกำลังกล้ามเนื้อแขนหรือขาต่ำกว่าระดับบาดแผลกระดูกสันหลัง');
    }
  }

  const sensoryTimeline: SensoryTimelineItem[] = [
    {
      phase: 'immediate',
      timeWindowTh: 'ระยะเฉียบพลัน (0 – 10 วินาที)',
      titleTh: hasBrain
        ? 'สูญเสียสติฉับพลันจากแรงกระแทกต่อระบบประสาทส่วนกลาง'
        : 'ความเจ็บปวดเฉียบคมจากใยประสาท A-delta และภาวะอะดรีนาลีนพุ่งพล่าน',
      descriptionTh: hasBrain
        ? 'การบาดเจ็บโดยตรงต่อสมองตัดวงจรการรับรู้แทบจะทันที ทำให้หมดสติและสูญเสียการทรงตัวภายในเสี้ยววินาที'
        : bloodLossPct >= 20 || hasHeart || hasMajorVessels
          ? 'สัญญาณประสาท A-delta ส่งความเจ็บแปลบเฉียบคมทันทีที่เกิดบาดแผล ขณะเดียวกันระบบประสาทซิมพาเทติกหลั่งอะดรีนาลีนเต็มที่ ทำให้ผู้บาดเจ็บบางส่วนรู้สึกชาตึงหรือจุกแน่นมากกว่าความเจ็บในช่วงวินาทีแรก (Stress-Induced Analgesia)'
          : 'ปลายประสาท A-delta ตอบสนองด้วยความเจ็บแปลบแหลมเฉพาะจุดชัดเจน ร่างกายตอบสนองด้วยการสะดุ้งเกร็งและดึงตัวหนีโดยอัตโนมัติ',
      symptomsTh: immediateSymptoms,
    },
    {
      phase: 'progressive',
      timeWindowTh: 'ระยะลุกลาม (10 วินาที – หลายนาที)',
      titleTh:
        isCardiacArrest || isVFib
          ? 'ภาวะสมองขาดเลือดขั้นวิกฤต หมดสติ และระบบร่างกายล้มเหลว'
          : bloodLossPct >= 25 || hasAnyLung
            ? 'อาการปวดลึก C-fiber ร่วมกับภาวะหอบเหนื่อย ขาดอากาศ และสมองขาดเลือด'
            : 'ความปวดหน่วงต่อเนื่อง (C-fiber) และการอักเสบตึงบวมรอบแนวแผล',
      descriptionTh:
        isCardiacArrest || isVFib
          ? 'เมื่อความดันโลหิตและปริมาณออกซิเจนตกฮวบ สมองส่วนคอร์เทกซ์หยุดทำงานภายในไม่กี่วินาที เกิดอาการตาลาย มืดดับ แขนขาอ่อนปวกเปียก ทรุดล้มหมดสติ และเข้าสู่ภาวะหัวใจหยุดเต้น'
          : bloodLossPct >= 25 || hasAnyLung
            ? 'เมื่อฤทธิ์ชดเชยช่วงแรกเริ่มลดลง อาการปวดลึกหน่วงจากใยประสาท C-fiber จะเด่นชัดขึ้น พร้อมภาวะหอบเหนื่อยหายใจไม่อิ่ม กระหายน้ำรุนแรง เหงื่อเย็นออกทั่วตัว หน้ามืดตาพร่าจากสมองขาดเลือด และกล้ามเนื้อเริ่มสูญเสียแรงตึงจนอาจหมดสติ'
            : 'อาการปวดเปลี่ยนจากเจ็บแปลบเป็นปวดหน่วงตุบๆ ลึกในเนื้อเยื่อ (C-fiber) บริเวณแผลเริ่มบวมตึงจากการอักเสบและเลือดคั่ง หากห้ามเลือดไม่ได้อาการอ่อนเพลียและเวียนศีรษะจะค่อยๆ เพิ่มขึ้น',
      symptomsTh: progressiveSymptoms,
    },
  ];

  // ============================================================================
  // 5. FORENSIC MEDICINE ASSESSMENT (THAI)
  // ============================================================================
  let severityTier: LethalitySeverityTier;
  let severityLabelTh: string;
  let survivalProbabilityPct: number;
  let primaryCauseTh: string;
  let timeToIncapacitationTh: string;
  let survivalWindowTh: string;

  const contributingFactorsTh: string[] = [];

  if (hasTorsoTransection) {
    primaryCauseTh =
      'ลำตัวถูกตัดขาดครึ่งท่อนสมบูรณ์ (Complete Torso Transection — หลอดเลือดเอออร์ตา ไขสันหลัง และอวัยวะช่องท้องขาดทันที)';
  } else if (hasDecapitation) {
    primaryCauseTh =
      'ศีรษะถูกตัดขาดสมบูรณ์ (Complete Decapitation — ไขสันหลังระดับคอและหลอดเลือดคาโรติดขาดทั้งสองข้าง)';
  } else if (hasBrain && (isCardiacArrest || deepestTrackCm >= 4)) {
    primaryCauseTh = 'การบาดเจ็บรุนแรงต่อเนื้อสมองและระบบประสาทส่วนกลาง (Severe Traumatic Brain Injury)';
  } else if (hasHeart && hasAorta) {
    primaryCauseTh = 'การฉีกขาดของหัวใจและหลอดเลือดแดงใหญ่เอออร์ตา ร่วมกับการเสียเลือดเฉียบพลัน (Cardio-Aortic Exsanguination)';
  } else if (hasHeart) {
    primaryCauseTh = 'บาดแผลทะลุหัวใจ ภาวะบีบรัดหัวใจ (Cardiac Tamponade) และภาวะตกเลือดเฉียบพลัน';
  } else if (hasAorta || allVessels.has('vena_cava') || allVessels.has('pulmonary_vessel')) {
    primaryCauseTh = 'การเสียเลือดอย่างรวดเร็วจากการฉีกขาดของหลอดเลือดใหญ่ในช่องอก/ช่องท้อง (Massive Vascular Exsanguination)';
  } else if (hasSeveredLimb) {
    primaryCauseTh =
      'ภาวะช็อกจากการเสียเลือดแดงใหญ่เฉียบพลันเนื่องจากอวัยวะรยางค์ถูกตัดขาดสมบูรณ์ (Traumatic Limb Amputation Hemorrhage)';
  } else if (hasBilateralLungs) {
    primaryCauseTh = 'ภาวะปอดแฟบทั้งสองข้างและเลือดคั่งในช่องอก (Bilateral Pneumohemothorax) ทำให้ขาดอากาศหายใจเฉียบพลัน';
  } else if (bloodLossPct >= 40) {
    primaryCauseTh = 'ภาวะช็อกจากการเสียเลือดรุนแรงขั้นวิกฤต (Severe Hemorrhagic Shock / Exsanguination)';
  } else if (hasAnyLung) {
    primaryCauseTh = 'ภาวะลมและเลือดในช่องเยื่อหุ้มปอด (Pneumohemothorax) ร่วมกับภาวะพร่องออกซิเจน';
  } else if (hasLiver || hasSpleen) {
    primaryCauseTh = 'ภาวะตกเลือดภายในช่องท้องจากการฉีกขาดของอวัยวะตัน (Hemoperitoneum)';
  } else if (hasMajorVessels) {
    primaryCauseTh = 'การเสียเลือดปริมาณมากจากหลอดเลือดใหญ่ส่วนปลาย/ลำคอฉีกขาด (Major Vascular Hemorrhage)';
  } else if (hasStomach || hasIntestines || hasKidneys) {
    primaryCauseTh = 'การบาดเจ็บอวัยวะภายในช่องท้อง/หลังเยื่อบุช่องท้อง และภาวะเยื่อบุช่องท้องอักเสบ';
  } else if (hasSpine) {
    primaryCauseTh = 'การบาดเจ็บกระดูกสันหลังและไขสันหลัง ร่วมกับภาวะช็อกจากระบบประสาท (Neurogenic Shock)';
  } else {
    primaryCauseTh = 'บาดแผลเนื้อเยื่ออ่อนและการสูญเสียเลือดเฉพาะที่ (Soft-Tissue Trauma & Local Hemorrhage)';
  }

  if (hasBilateralLungs && !primaryCauseTh.includes('ปอดแฟบ')) {
    contributingFactorsTh.push('ภาวะปอดแฟบทั้งสองข้างและพร่องออกซิเจนเฉียบพลัน (Bilateral Pneumothorax / Hypoxia)');
  } else if (hasAnyLung && !primaryCauseTh.includes('ช่องเยื่อหุ้มปอด')) {
    contributingFactorsTh.push('ภาวะลมและเลือดในช่องเยื่อหุ้มปอด (Pneumohemothorax)');
  }
  if ((hasLiver || hasSpleen) && !primaryCauseTh.includes('Hemoperitoneum')) {
    contributingFactorsTh.push('เลือดออกสะสมในช่องท้องจากตับ/ม้ามฉีกขาด (Hemoperitoneum)');
  }
  if (hasStomach || hasIntestines) {
    contributingFactorsTh.push('การปนเปื้อนกรดและแบคทีเรียในช่องท้องจากลำไส้/กระเพาะทะลุ (Peritonitis Risk)');
  }
  if (hasRibsOrSternum || hasDiaphragm) {
    contributingFactorsTh.push('ความเสียหายต่อผนังทรวงอก/กะบังลมทำให้การแลกเปลี่ยนอากาศลดลง');
  }
  if (hasSpine && !primaryCauseTh.includes('Neurogenic')) {
    contributingFactorsTh.push('การบาดเจ็บไขสันหลังและภาวะ Neurogenic Shock');
  }
  if (hasEmbeddedBlade) {
    contributingFactorsTh.push('มีใบมีดคาอยู่ในแผล (Active Tamponade — เสี่ยงเลือดพุ่งทะลักทันทีหากชักออก)');
  }
  if (hasCavitation) {
    contributingFactorsTh.push('คลื่นกระแทกพลังงานสูง/สะเก็ดกระดูกสร้างความเสียหายเป็นวงกว้าง (Cavitation / Fragmentation)');
  }
  if (wounds.length >= 3) {
    contributingFactorsTh.push(`ผลสะสมจากบาดแผลหลายตำแหน่งพร้อมกัน (${wounds.length} บาดแผล) เร่งภาวะช็อกเร็วขึ้น`);
  }
  if (options?.additionalFindingsTh && options.additionalFindingsTh.length > 0) {
    const existing = new Set(contributingFactorsTh);
    for (let i = 0; i < options.additionalFindingsTh.length; i++) {
      const finding = options.additionalFindingsTh[i].trim();
      if (finding.length > 0 && !existing.has(finding)) {
        existing.add(finding);
        contributingFactorsTh.push(finding);
      }
    }
  }

  // Determine lethality tier, incapacitation time, survival window, and survival probability
  if (isCardiacArrest || isVFib || (hasBrain && deepestTrackCm >= 4)) {
    severityTier = 'fatal';
    severityLabelTh = 'ถึงแก่ชีวิต (Fatal)';
    survivalProbabilityPct = isCardiacArrest ? 0 : Math.round(clamp(8 - (bloodLossPct - 40) * 0.6, 1, 8));
    timeToIncapacitationTh =
      hasBrain || (hasHeart && !hasEmbeddedBlade) || hasAorta
        ? 'หมดสติเฉียบพลันภายใน < 10 – 15 วินาที'
        : 'หมดสติและหยุดการเคลื่อนไหวภายใน 15 – 45 วินาที';
    survivalWindowTh = isCardiacArrest
      ? 'เสียชีวิตหรือภาวะหัวใจหยุดเต้นแล้ว (โอกาสรอดชีวิตใกล้เคียง 0% เว้นแต่ผ่าตัดกู้ชีพทันทีในห้องผ่าตัด)'
      : 'วิกฤตถึงแก่ชีวิตภายใน 1 – 2 นาที ต้องเปิดทรวงอก/ห้ามเลือดฉุกเฉินทันที';
  } else if (
    shockClass === 'class_3' ||
    shockClass === 'class_4' ||
    bloodLossPct >= 20 ||
    hasHeart ||
    hasMajorVessels ||
    hasBilateralLungs ||
    hasLiver ||
    hasSpleen ||
    (hasAnyLung && deepestTrackCm >= 6) ||
    ((hasStomach || hasIntestines) && deepestTrackCm >= 8) ||
    (perforatingCount > 0 && allOrgans.size > 0) ||
    allOrgans.size >= 2 ||
    (hasAnyLung && (hasLiver || hasSpleen))
  ) {
    severityTier = 'critical';
    severityLabelTh = 'วิกฤตเร่งด่วน (Critical)';
    const penalty =
      bloodLossPct * 1.15 +
      (hasHeart ? 24 : 0) +
      (hasBilateralLungs ? 26 : hasAnyLung ? 10 : 0) +
      (hasMajorVessels ? 22 : 0) +
      (hasLiver || hasSpleen ? 12 : 0) +
      (hasSpine ? 8 : 0);
    survivalProbabilityPct = Math.round(clamp(92 - penalty, 10, 48));
    timeToIncapacitationTh =
      hasHeart || hasMajorVessels || hasBilateralLungs
        ? 'หมดสภาพการต่อสู้/ทรุดล้มภายใน 30 วินาที – 2 นาที'
        : 'อ่อนแรง สับสน และหมดสภาพภายใน 2 – 5 นาที';
    survivalWindowTh =
      'วิกฤตภายใน 1 – 5 นาที ต้องห้ามเลือด ระบายลม/เลือดช่องอก และผ่าตัดฉุกเฉินทันที (Immediate Trauma Surgery)';
  } else if (
    shockClass === 'class_2' ||
    hasAnyLung ||
    hasLiver ||
    hasSpleen ||
    hasStomach ||
    hasIntestines ||
    hasKidneys ||
    hasDiaphragm ||
    hasSpine ||
    hasEmbeddedBlade
  ) {
    severityTier = 'moderate';
    severityLabelTh = 'บาดเจ็บรุนแรงปานกลาง (Moderate / Urgent)';
    const penalty =
      bloodLossPct * 1.05 +
      (hasAnyLung ? 12 : 0) +
      (hasLiver || hasSpleen ? 14 : 0) +
      (hasStomach || hasIntestines ? 10 : 0) +
      (hasEmbeddedBlade ? 8 : 0);
    survivalProbabilityPct = Math.round(clamp(95 - penalty, 50, 84));
    timeToIncapacitationTh = 'เคลื่อนไหวลำบากจากความเจ็บปวดและอาการหอบ/หน้ามืดภายใน 3 – 10 นาที';
    survivalWindowTh = 'ต้องนำส่งโรงพยาบาลและผ่าตัดแก้ไขภายใน 30 – 60 นาที (Golden Hour)';
  } else {
    severityTier = 'stable';
    severityLabelTh = 'บาดเจ็บเล็กน้อยถึงปานกลาง (Stable)';
    survivalProbabilityPct = Math.round(clamp(99 - bloodLossPct * 1.1 - wounds.length * 0.8, 86, 99));
    timeToIncapacitationTh = 'ยังคงสติและเคลื่อนไหวได้ แต่อาจจำกัดการขยับจากอาการปวดเฉพาะที่';
    survivalWindowTh = 'รอดชีวิตได้สูงหากห้ามเลือดและทำแผลอย่างถูกวิธีทันท่วงที';
  }

  const postmortemNoteTh =
    agonalOrPostmortemWoundCount > 0 && firstFatalWoundIndex !== null
      ? `ตรวจพบบาดแผลระยะใกล้เสียชีวิตหรือหลังหัวใจหยุดเต้น (Agonal / Postmortem) จำนวน ${agonalOrPostmortemWoundCount} บาดแผล ซึ่งเกิดขึ้นภายหลังบาดแผลที่ ${firstFatalWoundIndex + 1} ได้ทำให้ระบบไหลเวียนโลหิตเข้าสู่ภาวะวิกฤต/หัวใจหยุดเต้นแล้ว จึงมีเลือดออกและปฏิกิริยาอักเสบของเนื้อเยื่อ (Vital Reaction) น้อยกว่าบาดแผลช่วงยังมีชีวิต (Antemortem ${antemortemWoundCount} บาดแผล)`
      : null;

  const damagedOrgansTh = Array.from(allOrgans).map((k) => ORGAN_LABEL_TH[k]);
  const damagedVesselsTh = Array.from(allVessels).map((k) => VESSEL_LABEL_TH[k]);
  const damagedBonesTh = Array.from(allBones).map((k) => BONE_LABEL_TH[k]);
  const boneTraumaMarks = Array.from(allBoneMarks);

  const modalitySummaryParts: string[] = [];
  if (countByModality.firearm > 0) modalitySummaryParts.push(`ยิง ${countByModality.firearm} นัด`);
  if (countByModality.stab > 0) modalitySummaryParts.push(`แทง ${countByModality.stab} ครั้ง`);
  if (countByModality.slash > 0) modalitySummaryParts.push(`ฟัน ${countByModality.slash} ครั้ง`);

  const summaryNarrativeTh =
    `พบบาดแผลสะสมทั้งหมด ${wounds.length} ตำแหน่ง (${modalitySummaryParts.join(' / ')}) ` +
    `เสียเลือดสะสมประมาณ ${cumulativeBloodLossMl.toLocaleString('en-US')} mL (${bloodLossPct}% ของปริมาตรเลือด ${totalBloodVolumeMl.toLocaleString('en-US')} mL) ` +
    `จัดอยู่ในระดับ ${shockClassLabelTh} โอกาสรอดชีวิตประเมินเบื้องต้น ${survivalProbabilityPct}%`;

  return {
    woundCount: wounds.length,
    vitals,
    pathophysiologyCascade: cascade,
    sensoryTimeline,
    forensic: {
      primaryCauseTh,
      contributingFactorsTh,
      timeToIncapacitationTh,
      survivalWindowTh,
      severityTier,
      severityLabelTh,
      survivalProbabilityPct,
      pattern: {
        totalWounds: wounds.length,
        countByModality,
        perforatingCount,
        embeddedBladeCount,
        withdrawnBladeCount,
        deepestTrackCm: Number(deepestTrackCm.toFixed(1)),
        longestSurfaceCutCm: Number(longestSurfaceCutCm.toFixed(1)),
        damagedOrgansTh,
        damagedVesselsTh,
        damagedBonesTh,
        boneTraumaMarks,
        severedZonesTh,
        antemortemWoundCount,
        agonalOrPostmortemWoundCount,
        firstFatalWoundIndex,
        postmortemNoteTh,
      },
      summaryNarrativeTh,
    },
  };
}

// ============================================================================
// SAFE MOBILE HTML RENDERER (ZERO XSS, ZERO INLINE EVENT HANDLERS)
// ============================================================================

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getTierPalette(tier: LethalitySeverityTier): {
  readonly accent: string;
  readonly badgeBg: string;
  readonly border: string;
} {
  switch (tier) {
    case 'stable':
      return { accent: '#22c55e', badgeBg: 'rgba(34,197,94,0.16)', border: 'rgba(34,197,94,0.38)' };
    case 'moderate':
      return { accent: '#f59e0b', badgeBg: 'rgba(245,158,11,0.16)', border: 'rgba(245,158,11,0.4)' };
    case 'critical':
      return { accent: '#f97316', badgeBg: 'rgba(249,115,22,0.18)', border: 'rgba(249,115,22,0.46)' };
    case 'fatal':
      return { accent: '#ef4444', badgeBg: 'rgba(239,68,68,0.2)', border: 'rgba(239,68,68,0.52)' };
  }
}

function getCascadeBadgeColor(sev: CascadeSeverity): string {
  switch (sev) {
    case 'info':
      return '#38bdf8';
    case 'warning':
      return '#f59e0b';
    case 'critical':
      return '#f97316';
    case 'fatal':
      return '#ef4444';
  }
}

/**
 * Renders a compact, mobile-friendly dark forensic HTML report card with strict HTML escaping
 * and native `<details>` collapsible sections (zero inline scripts or `onclick` handlers).
 */
export function renderCumulativeTraumaHTML(report: CumulativeTraumaReport): string {
  const { vitals, pathophysiologyCascade, sensoryTimeline, forensic } = report;
  const palette = getTierPalette(forensic.severityTier);
  const bloodBarWidth = clamp(vitals.bloodLossPct, 0, 100).toFixed(1);

  const cascadeHtml = pathophysiologyCascade
    .map((item) => {
      const dotColor = getCascadeBadgeColor(item.severity);
      return (
        `<div style="padding:8px 10px;border-left:3px solid ${dotColor};background:rgba(15,23,42,0.72);border-radius:6px;margin-bottom:6px;">` +
        `<div style="font-size:11px;color:${dotColor};font-weight:700;letter-spacing:0.02em;">${escapeHtml(item.systemTh)}</div>` +
        `<div style="font-size:12.5px;color:#f8fafc;font-weight:600;margin:2px 0 4px;">${escapeHtml(item.titleTh)}</div>` +
        `<div style="font-size:11.5px;color:#cbd5e1;line-height:1.45;">${escapeHtml(item.mechanismTh)}</div>` +
        `</div>`
      );
    })
    .join('');

  const sensoryHtml = sensoryTimeline
    .map((phase) => {
      const symptomsList = phase.symptomsTh
        .map(
          (sym) =>
            `<li style="margin:2px 0;color:#cbd5e1;font-size:11.5px;line-height:1.4;">${escapeHtml(sym)}</li>`
        )
        .join('');
      return (
        `<div style="padding:8px 10px;background:rgba(15,23,42,0.72);border:1px solid rgba(148,163,184,0.18);border-radius:6px;margin-bottom:6px;">` +
        `<div style="font-size:11px;color:#38bdf8;font-weight:700;">${escapeHtml(phase.timeWindowTh)}</div>` +
        `<div style="font-size:12.5px;color:#f8fafc;font-weight:600;margin:2px 0 4px;">${escapeHtml(phase.titleTh)}</div>` +
        `<div style="font-size:11.5px;color:#cbd5e1;line-height:1.45;margin-bottom:4px;">${escapeHtml(phase.descriptionTh)}</div>` +
        `<ul style="margin:0;padding-left:16px;">${symptomsList}</ul>` +
        `</div>`
      );
    })
    .join('');

  const p = forensic.pattern;
  const modalityBadges = [
    `ยิง ${p.countByModality.firearm}`,
    `แทง ${p.countByModality.stab}`,
    `ฟัน ${p.countByModality.slash}`,
    `ทะลุ ${p.perforatingCount}`,
    ...(p.embeddedBladeCount > 0 ? [`ปักคา ${p.embeddedBladeCount} (1×)`] : []),
    ...(p.withdrawnBladeCount > 0 ? [`ดึงอาวุธออก: สูญเสียแรงกดห้ามเลือด ×2`] : []),
  ]
    .map(
      (label) =>
        `<span style="display:inline-block;padding:2px 7px;border-radius:999px;font-size:10.5px;background:rgba(51,65,85,0.75);color:#e2e8f0;margin:0 4px 4px 0;">${escapeHtml(label)}</span>`
    )
    .join('');

  const boneMarksHtml =
    p.boneTraumaMarks.length > 0
      ? `<div style="margin-top:6px;font-size:11.5px;color:#fbbf24;"><strong>ร่องรอยบนกระดูก:</strong> ${escapeHtml(
          p.boneTraumaMarks.map((m) => BONE_MARK_LABEL_TH[m]).join(', ')
        )}</div>`
      : '';

  const postmortemHtml = p.postmortemNoteTh
    ? `<div style="margin-top:8px;padding:7px 9px;border-radius:6px;background:rgba(239,68,68,0.14);border:1px solid rgba(239,68,68,0.38);font-size:11.5px;color:#fecaca;line-height:1.45;">` +
      `<strong>การจำแนก Antemortem / Postmortem:</strong> ${escapeHtml(p.postmortemNoteTh)}</div>`
    : '';

  const contribHtml =
    forensic.contributingFactorsTh.length > 0
      ? `<div style="margin-top:6px;"><div style="font-size:11px;color:#94a3b8;font-weight:600;">ปัจจัยร่วมทางพยาธิสภาพ:</div>` +
        `<ul style="margin:2px 0 0;padding-left:16px;">` +
        forensic.contributingFactorsTh
          .map((c) => `<li style="font-size:11.5px;color:#cbd5e1;line-height:1.4;">${escapeHtml(c)}</li>`)
          .join('') +
        `</ul></div>`
      : '';

  const struckStructures = [
    ...p.damagedOrgansTh,
    ...p.damagedVesselsTh,
    ...p.damagedBonesTh,
  ];
  const structuresHtml =
    struckStructures.length > 0
      ? `<div style="margin-top:6px;font-size:11.5px;color:#cbd5e1;"><strong>โครงสร้างที่ได้รับบาดเจ็บ:</strong> ${escapeHtml(
          struckStructures.join(', ')
        )}</div>`
      : '';

  const severedHtml =
    p.severedZonesTh && p.severedZonesTh.length > 0
      ? `<div style="margin-bottom:10px;padding:8px 10px;border-radius:8px;background:rgba(220,38,38,0.18);border:1px solid rgba(248,113,113,0.52);font-size:11.5px;color:#fecaca;line-height:1.45;">` +
        `<strong style="color:#fca5a5;">⚠️ ตรวจพบการตัดขาดอวัยวะสมบูรณ์ (Dismemberment):</strong> ${escapeHtml(
          p.severedZonesTh.join(' • ')
        )}</div>`
      : '';

  return (
    `<section class="cta-report-card" style="font-family:system-ui,-apple-system,sans-serif;background:#0b1120;color:#f1f5f9;border:1px solid ${palette.border};border-radius:10px;padding:12px;max-width:100%;box-sizing:border-box;">` +
    // Header & Severity Badge
    `<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-wrap:wrap;margin-bottom:10px;">` +
    `<div>` +
    `<div style="font-size:13px;font-weight:700;color:#f8fafc;">วิเคราะห์บาดเจ็บสะสม &amp; นิติเวชศาสตร์</div>` +
    `<div style="font-size:11px;color:#94a3b8;margin-top:2px;">${escapeHtml(vitals.shockClassLabelTh)}</div>` +
    `</div>` +
    `<span style="padding:3px 9px;border-radius:999px;font-size:11px;font-weight:700;color:${palette.accent};background:${palette.badgeBg};border:1px solid ${palette.border};white-space:nowrap;">` +
    `${escapeHtml(forensic.severityLabelTh)} · รอด ${forensic.survivalProbabilityPct}%</span>` +
    `</div>` +
    severedHtml +
    // Blood Loss Bar
    `<div style="margin-bottom:10px;padding:8px 10px;background:rgba(15,23,42,0.85);border-radius:8px;border:1px solid rgba(148,163,184,0.15);">` +
    `<div style="display:flex;justify-content:space-between;font-size:11px;color:#cbd5e1;margin-bottom:4px;">` +
    `<span>เสียเลือดสะสม: <strong style="color:#f87171;">${vitals.cumulativeBloodLossMl.toLocaleString('en-US')} mL</strong> (${vitals.bloodLossPct}%)</span>` +
    `<span style="color:#94a3b8;">ปริมาตรรวม ${vitals.totalBloodVolumeMl.toLocaleString('en-US')} mL</span>` +
    `</div>` +
    `<div style="height:6px;background:rgba(51,65,85,0.8);border-radius:999px;overflow:hidden;">` +
    `<div style="height:100%;width:${bloodBarWidth}%;background:linear-gradient(90deg,#f59e0b,#ef4444);border-radius:999px;"></div>` +
    `</div>` +
    `</div>` +
    // Vitals Grid
    `<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin-bottom:10px;">` +
    `<div style="background:rgba(15,23,42,0.8);padding:7px 9px;border-radius:7px;border:1px solid rgba(148,163,184,0.14);">` +
    `<div style="font-size:10px;color:#94a3b8;">ชีพจร (HR)</div>` +
    `<div style="font-size:14px;font-weight:700;color:${vitals.heartRateBpm === 0 ? '#ef4444' : '#f8fafc'};">${vitals.heartRateBpm} <span style="font-size:10.5px;font-weight:400;color:#94a3b8;">BPM</span></div>` +
    `<div style="font-size:10px;color:#94a3b8;margin-top:1px;">${escapeHtml(vitals.heartRhythmLabelTh)}</div>` +
    `</div>` +
    `<div style="background:rgba(15,23,42,0.8);padding:7px 9px;border-radius:7px;border:1px solid rgba(148,163,184,0.14);">` +
    `<div style="font-size:10px;color:#94a3b8;">ความดันโลหิต (BP)</div>` +
    `<div style="font-size:14px;font-weight:700;color:${vitals.bpSystolic < 90 ? '#f87171' : '#f8fafc'};">${escapeHtml(vitals.bpDisplayTh)}</div>` +
    `<div style="font-size:10px;color:#94a3b8;margin-top:1px;">MAP ${vitals.mapMmHg} · PP ${vitals.pulsePressureMmHg} mmHg</div>` +
    `</div>` +
    `<div style="background:rgba(15,23,42,0.8);padding:7px 9px;border-radius:7px;border:1px solid rgba(148,163,184,0.14);">` +
    `<div style="font-size:10px;color:#94a3b8;">การหายใจ / SpO2</div>` +
    `<div style="font-size:14px;font-weight:700;color:${vitals.spo2Pct < 90 ? '#fb923c' : '#38bdf8'};">${vitals.respiratoryRate}/min · ${vitals.spo2Pct}%</div>` +
    `</div>` +
    `<div style="background:rgba(15,23,42,0.8);padding:7px 9px;border-radius:7px;border:1px solid rgba(148,163,184,0.14);">` +
    `<div style="font-size:10px;color:#94a3b8;">ระดับความรู้สึกตัว (AVPU / GCS)</div>` +
    `<div style="font-size:11.5px;font-weight:600;color:#e2e8f0;line-height:1.3;margin-top:2px;">${escapeHtml(vitals.consciousnessTh)}</div>` +
    `</div>` +
    `</div>` +
    // Section 1: Pathophysiology Cascade
    `<details open style="margin-bottom:8px;">` +
    `<summary style="cursor:pointer;font-size:12px;font-weight:700;color:#e2e8f0;padding:6px 2px;user-select:none;">สรีรวิทยาและกลไกพยาธิสภาพ (${pathophysiologyCascade.length})</summary>` +
    `<div style="margin-top:4px;">${cascadeHtml}</div>` +
    `</details>` +
    // Section 2: Sensory & Symptomatic Experience
    `<details open style="margin-bottom:8px;">` +
    `<summary style="cursor:pointer;font-size:12px;font-weight:700;color:#e2e8f0;padding:6px 2px;user-select:none;">อาการและความรู้สึกของร่างกาย</summary>` +
    `<div style="margin-top:4px;">${sensoryHtml}</div>` +
    `</details>` +
    // Section 3: Forensic Medicine Assessment
    `<details open>` +
    `<summary style="cursor:pointer;font-size:12px;font-weight:700;color:#e2e8f0;padding:6px 2px;user-select:none;">บทวิเคราะห์ทางนิติเวชศาสตร์</summary>` +
    `<div style="margin-top:4px;padding:9px 10px;background:rgba(15,23,42,0.78);border:1px solid rgba(148,163,184,0.18);border-radius:7px;">` +
    `<div style="margin-bottom:6px;">${modalityBadges}</div>` +
    `<div style="font-size:12px;color:#f8fafc;margin-bottom:4px;"><strong>สาเหตุหลัก:</strong> ${escapeHtml(forensic.primaryCauseTh)}</div>` +
    `<div style="font-size:11.5px;color:#cbd5e1;margin-bottom:3px;"><strong>ระยะหมดสภาพ:</strong> ${escapeHtml(forensic.timeToIncapacitationTh)}</div>` +
    `<div style="font-size:11.5px;color:#cbd5e1;margin-bottom:3px;"><strong>หน้าต่างการรอดชีวิต:</strong> ${escapeHtml(forensic.survivalWindowTh)}</div>` +
    (p.deepestTrackCm > 0 || p.longestSurfaceCutCm > 0
      ? `<div style="font-size:11.5px;color:#94a3b8;margin-top:4px;">แนวแผลลึกสุด ${p.deepestTrackCm} cm${
          p.longestSurfaceCutCm > 0 ? ` · แผลผิวหนังยาวสุด ${p.longestSurfaceCutCm} cm` : ''
        }</div>`
      : '') +
    structuresHtml +
    boneMarksHtml +
    contribHtml +
    postmortemHtml +
    `</div>` +
    `</details>` +
    `</section>`
  );
}
