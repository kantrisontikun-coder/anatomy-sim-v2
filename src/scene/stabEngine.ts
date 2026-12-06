import { AbstractMesh, PickingInfo, Ray, Scene, Vector3 } from '@babylonjs/core';
import { ORGAN_MEDICAL_DATA } from '../data/medicalData';
import type { OrganId, TriageLevel, Vec3Config } from '../types';
import type { BladeEdgeType, BladePreset, BladePresetId } from './bladePresets';
import { resolveOrganIdAtWorldPoint } from './embeddedOrganMapper';
import type { BuiltOrgansRig } from './organBuilder';
import { multiPickFlesh } from './meshClassifier';

/** World scale from characterLoader.ts (targetHeight = 1.623 m -> 1 scene unit = 100 cm) */
export const CM_TO_WORLD = 0.01;
export const WORLD_TO_CM = 100;

/** Start rays 0.5 cm outside skin so entry skin triangles are never skipped */
const SURFACE_EPSILON_CM = 0.5;
const SURFACE_EPSILON_WORLD = SURFACE_EPSILON_CM * CM_TO_WORLD;

/** Reverse ray cast distance beyond the body (100 cm) so deep/retained tips still pair backfaces */
const MAX_BODY_SPAN_CM = 100;
const MAX_BODY_SPAN_WORLD = MAX_BODY_SPAN_CM * CM_TO_WORLD;

/** Maximum lateral spacing between anti-tunneling multi-rays across blade width (cm) */
const MAX_RAY_SPACING_CM = 0.5;

/** Intervening subcutaneous fat & skeletal muscle drag per cm */
const SOFT_TISSUE_RESISTANCE_PER_CM = 1.15;

export type TissueClass =
  | 'skin'
  | 'muscle'
  | 'viscera'
  | 'vessel'
  | 'lung'
  | 'cartilage'
  | 'bone';

export type StabWoundType = 'Stab' | 'Puncture' | 'Perforating';

export type HemorrhageSeverity =
  | 'Minimal'
  | 'Moderate'
  | 'Severe'
  | 'Massive / Catastrophic';

export interface BladeBasis {
  /** Unit vector along blade thrust axis (+Z in blade local frame, hilt -> tip) */
  readonly forward: Vector3;
  /** Unit vector along blade width / spine axis (+Y in blade local frame; cutting edge is -Y) */
  readonly widthAxis: Vector3;
  /** Unit vector along blade flat thickness normal (+X in blade local frame) */
  readonly thicknessAxis: Vector3;
}

export interface PenetratedStructure {
  readonly organId: OrganId | null;
  readonly meshName: string;
  readonly name: string;
  readonly nameTh: string;
  readonly tissueClass: TissueClass;
  readonly entryDepthCm: number;
  readonly exitDepthCm: number;
  readonly thicknessCm: number;
  readonly isBoneStopImpact: boolean;
}

export interface StabTraumaReport {
  readonly stabNumber: number;
  readonly timestampIso: string;
  readonly woundType: StabWoundType;
  readonly woundTypeTh: string;
  readonly weaponId: BladePresetId;
  readonly weaponName: string;
  readonly weaponNameTh: string;
  readonly edgeType: BladeEdgeType;
  readonly thrustForceN: number;
  readonly rollAngleDeg: number;
  readonly actualDepthCm: number;
  readonly bladeLengthCm: number;
  readonly tissueCompressionCm: number;
  readonly entrySlitWidthCm: number;
  readonly exitSlitWidthCm: number | null;
  readonly hiltBruise: boolean;
  readonly boneStop: boolean;
  readonly boneImpactMesh: string | null;
  readonly boneImpactName: string | null;
  readonly boneImpactNameTh: string | null;
  readonly penetratedStructures: readonly PenetratedStructure[];
  readonly hemorrhageSeverity: HemorrhageSeverity;
  readonly hemorrhageSeverityTh: string;
  readonly hemorrhageNotes: readonly string[];
  readonly isArterialHit: boolean;
  readonly triageLevel: TriageLevel;
  readonly triageLabelTh: string;
  readonly survivalWindowTh: string;
  readonly firstAidAtlsTh: readonly string[];
  readonly entryPoint: Vec3Config;
  readonly exitPoint: Vec3Config | null;
}

export interface StabSimulationInput {
  readonly scene: Scene;
  readonly organsRig: BuiltOrgansRig | null;
  readonly entryPoint: Vector3;
  readonly entryNormal: Vector3;
  readonly entryMesh: AbstractMesh;
  readonly direction: Vector3;
  readonly rollAngleRad: number;
  readonly thrustForceN: number;
  readonly preset: BladePreset;
  readonly stabNumber: number;
}

export interface StabSimulationResult {
  readonly report: StabTraumaReport;
  readonly preset: BladePreset;
  readonly basis: BladeBasis;
  readonly rollAngleRad: number;
  readonly entryPoint: Vector3;
  readonly entryNormal: Vector3;
  readonly entryMesh: AbstractMesh;
  readonly exitPoint: Vector3 | null;
  readonly exitNormal: Vector3 | null;
  readonly exitMesh: AbstractMesh | null;
  readonly actualDepthCm: number;
  /** Strictly clamped visual embed depth (<= bladeLengthCm) so the guard/handle NEVER clips inside the body */
  readonly visualEmbedDepthCm: number;
  readonly channelLengthCm: number;
  readonly bodyThicknessCm: number | null;
  readonly boneStop: boolean;
  readonly isPerforating: boolean;
  readonly hiltBruise: boolean;
}

interface TissueClassification {
  readonly organId: OrganId | null;
  readonly name: string;
  readonly nameTh: string;
  readonly tissueClass: TissueClass;
  readonly resistancePerCm: number;
  readonly boneStopThreshold: number;
}

interface MeshIntervalAggregate {
  readonly mesh: AbstractMesh;
  readonly classification: TissueClassification;
  entryDepthCm: number;
  rawExitDepthCm: number;
  boneNormal: Vector3 | null;
  centerBoneNormal: Vector3 | null;
  hitCount: number;
  centerHitCount: number;
  /** Nearest/farthest depth among core-width rays only (|offset| <= 0.75 cm); null if no core ray hit. */
  coreEntryDepthCm: number | null;
  coreExitDepthCm: number | null;
}

interface MeshMetaLike {
  organId?: OrganId;
  organSide?: 'left' | 'right';
  isOrgan?: boolean;
  isSkeleton?: boolean;
  isCompositeCranialThoracic?: boolean;
  isCharacterMesh?: boolean;
  isCharacterBody?: boolean;
  isStabVisual?: boolean;
  isSlashVisual?: boolean;
  isHDWeaponVisual?: boolean;
  isHDWeaponBloodOverlay?: boolean;
  isBloodVisual?: boolean;
  isWoundDecal?: boolean;
}

function readMeshMeta(mesh: AbstractMesh): MeshMetaLike {
  if (mesh.metadata && typeof mesh.metadata === 'object') {
    return mesh.metadata as MeshMetaLike;
  }
  return {};
}

/**
 * Strict outer skin/body mesh predicate shared across Stab aiming, Stab exit picking, and Blood tracing.
 * Accepts ONLY visible, enabled, pickable character body meshes and explicitly rejects internal organs,
 * skeleton/bones, vessels (regardless of X-Ray state), weapons, preview guides, decals, and blood meshes.
 */
export function isOuterBodySkinMesh(mesh: AbstractMesh): boolean {
  if (!mesh.isEnabled() || !mesh.isVisible || !mesh.isPickable || mesh.getTotalVertices() <= 0) {
    return false;
  }
  const meta = readMeshMeta(mesh);
  if (
    meta.isOrgan ||
    meta.isSkeleton ||
    Boolean(meta.organId) ||
    meta.isStabVisual ||
    meta.isSlashVisual ||
    meta.isHDWeaponVisual ||
    meta.isHDWeaponBloodOverlay ||
    meta.isBloodVisual ||
    meta.isWoundDecal
  ) {
    return false;
  }
  return meta.isCharacterBody === true;
}

export function isFiniteVector3(v: Vector3 | null | undefined): v is Vector3 {
  return (
    v !== null &&
    v !== undefined &&
    Number.isFinite(v.x) &&
    Number.isFinite(v.y) &&
    Number.isFinite(v.z)
  );
}

/**
 * Gimbal-safe orthonormal basis for the blade.
 * Falls back to Vector3.Right() when direction is near-parallel to Vector3.Up()
 * to prevent NaN cross-products on vertical stabs.
 */
export function buildBladeBasis(direction: Vector3, rollAngleRad: number): BladeBasis | null {
  if (!isFiniteVector3(direction) || !Number.isFinite(rollAngleRad)) {
    return null;
  }
  const lenSq = direction.lengthSquared();
  if (lenSq < 1e-8) {
    return null;
  }

  const forward = direction.scale(1 / Math.sqrt(lenSq));
  const refUp =
    Math.abs(Vector3.Dot(forward, Vector3.Up())) > 0.99 ? Vector3.Right() : Vector3.Up();

  const baseRightRaw = Vector3.Cross(refUp, forward);
  if (baseRightRaw.lengthSquared() < 1e-8) {
    return null;
  }
  const baseRight = baseRightRaw.normalize();
  const baseUp = Vector3.Cross(forward, baseRight).normalize();

  const cosR = Math.cos(rollAngleRad);
  const sinR = Math.sin(rollAngleRad);

  const widthAxis = baseRight.scale(cosR).add(baseUp.scale(sinR)).normalize();
  const thicknessAxis = baseUp.scale(cosR).subtract(baseRight.scale(sinR)).normalize();

  if (!isFiniteVector3(widthAxis) || !isFiniteVector3(thicknessAxis)) {
    return null;
  }

  return { forward, widthAxis, thicknessAxis };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function toVec3Config(v: Vector3): Vec3Config {
  return {
    x: Math.round(v.x * 10000) / 10000,
    y: Math.round(v.y * 10000) / 10000,
    z: Math.round(v.z * 10000) / 10000,
  };
}

/**
 * Resolves anatomical tissue classification from `organBuilder.ts` metadata (`organId`, `isSkeleton`)
 * with a clean mesh-name fallback mapper when metadata tags are absent.
 */
function classifyTissue(mesh: AbstractMesh, hitWorldY?: number): TissueClassification {
  const meta = readMeshMeta(mesh);
  const lowName = mesh.name.toLowerCase();
  const resolvedId = meta.isCompositeCranialThoracic
    ? resolveOrganIdAtWorldPoint(mesh, hitWorldY)
    : (resolveOrganIdAtWorldPoint(mesh, hitWorldY) ?? meta.organId);

  if (resolvedId && ORGAN_MEDICAL_DATA[resolvedId]) {
    const id = resolvedId;
    const spec = ORGAN_MEDICAL_DATA[id];

    if (id === 'ribcage') {
      const isSternum = lowName.includes('sternum');
      return {
        organId: id,
        name: isSternum ? 'Sternum' : 'Ribcage / Costal Bone',
        nameTh: isSternum ? 'กระดูกอก (Sternum)' : spec.nameTh,
        tissueClass: 'bone',
        resistancePerCm: 10.5,
        boneStopThreshold: 34,
      };
    }
    if (id === 'spine') {
      return {
        organId: id,
        name: 'Vertebral Column (Spine)',
        nameTh: spec.nameTh,
        tissueClass: 'bone',
        resistancePerCm: 18.5,
        boneStopThreshold: 76,
      };
    }
    if (id === 'aorta') {
      return {
        organId: id,
        name: 'Aorta (Major Vessel)',
        nameTh: spec.nameTh,
        tissueClass: 'vessel',
        resistancePerCm: 1.55,
        boneStopThreshold: 0,
      };
    }
    if (id === 'lungs') {
      const sideToken =
        meta.organSide === 'left' || lowName.includes('left')
          ? 'left'
          : meta.organSide === 'right' || lowName.includes('right')
            ? 'right'
            : null;
      const side = sideToken === 'left' ? 'Left Lung' : sideToken === 'right' ? 'Right Lung' : 'Lung';
      return {
        organId: id,
        name: side,
        nameTh: sideToken === 'left' ? 'ปอดซ้าย' : sideToken === 'right' ? 'ปอดขวา' : spec.nameTh,
        tissueClass: 'lung',
        resistancePerCm: 0.72,
        boneStopThreshold: 0,
      };
    }
    if (id === 'heart') {
      return {
        organId: id,
        name: 'Heart (Myocardium)',
        nameTh: spec.nameTh,
        tissueClass: 'viscera',
        resistancePerCm: 1.95,
        boneStopThreshold: 0,
      };
    }
    if (id === 'brain') {
      return {
        organId: id,
        name: 'Brain / Cranium',
        nameTh: spec.nameTh,
        tissueClass: 'viscera',
        resistancePerCm: 2.4,
        boneStopThreshold: 0,
      };
    }
    return {
      organId: id,
      name: spec.nameEn,
      nameTh: spec.nameTh,
      tissueClass: 'viscera',
      resistancePerCm: Math.max(0.85, spec.tissueResistance * 1.35),
      boneStopThreshold: 0,
    };
  }

  // Fallback mapper by mesh name if tissue metadata is absent
  if (meta.isSkeleton || /\b(rib|ribs|sternum|clavicle|spine|vertebra|vertebrae|skull|pelvis)\b|(^|[_\s.-])bone(s)?($|[_\s.-])/.test(lowName)) {
    const isSpine = /spine|vertebra/.test(lowName);
    return {
      organId: isSpine ? 'spine' : 'ribcage',
      name: isSpine ? 'Vertebral Column' : 'Cortical Bone / Rib',
      nameTh: isSpine ? 'กระดูกสันหลัง' : 'กระดูกซี่โครง/กระดูกอก',
      tissueClass: 'bone',
      resistancePerCm: isSpine ? 18.5 : 14.5,
      boneStopThreshold: isSpine ? 76 : 44,
    };
  }
  if (/cartilage|costal/.test(lowName)) {
    return {
      organId: 'ribcage',
      name: 'Costal Cartilage',
      nameTh: 'กระดูกอ่อนซี่โครง',
      tissueClass: 'cartilage',
      resistancePerCm: 4.5,
      boneStopThreshold: 18,
    };
  }
  if (/aorta|artery|vein|vena|vessel/.test(lowName)) {
    return {
      organId: 'aorta',
      name: 'Major Blood Vessel',
      nameTh: 'หลอดเลือดใหญ่',
      tissueClass: 'vessel',
      resistancePerCm: 1.55,
      boneStopThreshold: 0,
    };
  }
  if (/lung|pleura/.test(lowName)) {
    return {
      organId: 'lungs',
      name: 'Lung',
      nameTh: 'ปอด',
      tissueClass: 'lung',
      resistancePerCm: 0.72,
      boneStopThreshold: 0,
    };
  }
  if (/heart|cardiac/.test(lowName)) {
    return {
      organId: 'heart',
      name: 'Heart',
      nameTh: 'หัวใจ',
      tissueClass: 'viscera',
      resistancePerCm: 1.95,
      boneStopThreshold: 0,
    };
  }
  if (/liver|hepat/.test(lowName)) {
    return {
      organId: 'liver',
      name: 'Liver',
      nameTh: 'ตับ',
      tissueClass: 'viscera',
      resistancePerCm: 1.8,
      boneStopThreshold: 0,
    };
  }
  if (/spleen/.test(lowName)) {
    return {
      organId: 'spleen',
      name: 'Spleen',
      nameTh: 'ม้าม',
      tissueClass: 'viscera',
      resistancePerCm: 1.65,
      boneStopThreshold: 0,
    };
  }

  return {
    organId: null,
    name: mesh.name || 'Deep Soft Tissue',
    nameTh: 'ชั้นกล้ามเนื้อและเนื้อเยื่ออ่อน',
    tissueClass: 'muscle',
    resistancePerCm: SOFT_TISSUE_RESISTANCE_PER_CM,
    boneStopThreshold: 0,
  };
}

/**
 * Dynamic anti-tunneling lateral offsets (cm) across blade width at spacing <= 0.5 cm.
 * Always includes center ray (0) and uses 1 ray for cylindrical/round blades.
 */
function computeBladeRayOffsetsCm(preset: BladePreset): number[] {
  if (preset.edgeType === 'round' || preset.maxWidthCm <= MAX_RAY_SPACING_CM) {
    return [0];
  }

  const intervals = Math.max(4, Math.ceil(preset.maxWidthCm / MAX_RAY_SPACING_CM));
  const evenIntervals = intervals % 2 === 0 ? intervals : intervals + 1;
  const rayCount = Math.min(11, evenIntervals + 1); // odd count: 5, 7, 9, or 11
  const halfWidth = preset.maxWidthCm * 0.5;
  const offsets: number[] = [];

  for (let i = 0; i < rayCount; i++) {
    const t = rayCount === 1 ? 0 : (i / (rayCount - 1)) * 2 - 1; // -1 .. +1
    offsets.push(t * halfWidth);
  }
  return offsets;
}

/** Compute dynamic entry/exit slit width from depth ratio and blade taper ratio */
function computeSlitWidthCm(preset: BladePreset, depthCm: number): number {
  if (preset.edgeType === 'round') {
    return round2(Math.max(0.25, preset.maxWidthCm));
  }
  const depthRatio = Math.max(0, Math.min(1, depthCm / Math.max(0.1, preset.bladeLengthCm)));
  const taperSpan = Math.max(0.15, Math.min(1, preset.taperRatio));
  const normalizedReach = Math.min(1, depthRatio / taperSpan);
  const widthFactor = 0.22 + 0.78 * Math.pow(normalizedReach, 0.72);
  // Subtle ~8% elastic skin retraction along Langer's lines
  return round2(Math.max(0.25, preset.maxWidthCm * widthFactor * 0.92));
}

/**
 * Evaluates hemorrhage severity, clinical notes, triage level, and ATLS guidance
 * tailored specifically to sharp-force stab/puncture trauma (no temporary cavitation).
 */
function assessStabTrauma(
  structures: readonly PenetratedStructure[],
  woundType: StabWoundType,
  actualDepthCm: number,
  boneStop: boolean,
  boneImpactNameTh: string | null,
  preset: BladePreset
): {
  hemorrhageSeverity: HemorrhageSeverity;
  hemorrhageSeverityTh: string;
  hemorrhageNotes: string[];
  isArterialHit: boolean;
  triageLevel: TriageLevel;
  triageLabelTh: string;
  survivalWindowTh: string;
  firstAidAtlsTh: string[];
} {
  const organIds = new Set<OrganId>();
  let isArterialHit = false;
  for (const s of structures) {
    if (s.organId && !s.isBoneStopImpact) {
      organIds.add(s.organId);
    }
    if (
      !s.isBoneStopImpact &&
      (s.organId === 'heart' || s.organId === 'aorta' || s.tissueClass === 'vessel')
    ) {
      isArterialHit = true;
    }
  }

  const notes: string[] = [];
  const firstAid: string[] = [];
  let severity: HemorrhageSeverity = 'Minimal';
  let triageLevel: TriageLevel = 'green';
  let survivalWindowTh = 'ไม่วิกฤตเฉียบพลัน: ประเมินแผลและฉีดวัคซีนบาดทะยักภายใน 2–6 ชม.';

  const rank: Record<HemorrhageSeverity, number> = {
    Minimal: 0,
    Moderate: 1,
    Severe: 2,
    'Massive / Catastrophic': 3,
  };
  const triageRank: Record<TriageLevel, number> = {
    green: 0,
    yellow: 1,
    red: 2,
    black: 3,
  };
  const escalateSeverity = (next: HemorrhageSeverity) => {
    if (rank[next] > rank[severity]) severity = next;
  };
  const escalateTriage = (next: TriageLevel, windowTh: string) => {
    if (triageRank[next] > triageRank[triageLevel]) {
      triageLevel = next;
      survivalWindowTh = windowTh;
    }
  };

  if (organIds.has('heart')) {
    escalateSeverity('Massive / Catastrophic');
    escalateTriage('black', 'วิกฤตสูงสุด: 1 – 5 นาที (ภาวะบีบรัดหัวใจ Cardiac Tamponade / เสียเลือดรุนแรง)');
    notes.push('กล้ามเนื้อหัวใจฉีกขาด (Myocardial Laceration) — เสี่ยงภาวะเลือดคั่งในถุงหุ้มหัวใจ (Cardiac Tamponade) และเสียเลือดถึงชีวิตอย่างรวดเร็ว');
  }
  if (organIds.has('aorta')) {
    escalateSeverity('Massive / Catastrophic');
    escalateTriage('black', 'วิกฤตสูงสุด: 30 วินาที – 3 นาที (หลอดเลือดแดงใหญ่ฉีกขาด)');
    notes.push('หลอดเลือดแดงใหญ่ฉีกขาด (Aortic Laceration) — เลือดแดงพุ่งเป็นจังหวะความดันสูงและตกเลือดภายในวิกฤต');
  }
  if (organIds.has('brain')) {
    escalateSeverity('Severe');
    escalateTriage('black', 'วิกฤตสูงสุด: เสี่ยงเลือดออกในกะโหลกศีรษะและหยุดหายใจเฉียบพลัน');
    notes.push('บาดแผลแทงทะลุกะโหลกเข้าเนื้อสมอง — เสี่ยงเลือดออกในกะโหลกศีรษะ (Intracranial Hemorrhage) และสมองเลื่อนกดทับ');
  }
  if (organIds.has('lungs')) {
    escalateSeverity('Severe');
    escalateTriage('red', 'วิกฤต: 5 – 20 นาที หากเกิดลมรั่วกดทับปอด (Tension Pneumothorax) หรือเลือดคั่งในช่องอก');
    notes.push('เยื่อหุ้มปอดและเนื้อปอดฉีกขาด — เสี่ยงภาวะลมรั่วในช่องอก (Pneumothorax) และเลือดคั่งในช่องอก (Hemothorax)');
  }
  if (organIds.has('liver') || organIds.has('spleen')) {
    escalateSeverity('Severe');
    escalateTriage('red', 'วิกฤต: 10 – 40 นาที (เลือดออกในช่องท้องรุนแรง Hemoperitoneum)');
    const orgLabel =
      organIds.has('liver') && organIds.has('spleen')
        ? 'ตับและม้าม'
        : organIds.has('liver')
          ? 'ตับ'
          : 'ม้าม';
    notes.push(`อวัยวะตันที่มีเลือดมาเลี้ยงสูงฉีกขาด (${orgLabel}) — เสี่ยงภาวะเลือดออกในช่องท้องรุนแรง (Hemoperitoneum)`);
  }
  if (organIds.has('kidneys')) {
    escalateSeverity('Severe');
    escalateTriage('red', 'เร่งด่วนมาก: 20 – 60 นาที (เลือดออกหลังเยื่อบุช่องท้อง Retroperitoneal Hemorrhage)');
    notes.push('เนื้อไตหรือขั้วหลอดเลือดไตฉีกขาด — เสี่ยงเลือดออกหลังเยื่อบุช่องท้องและปัสสาวะเป็นเลือด (Hematuria)');
  }
  if (organIds.has('spine')) {
    escalateSeverity('Moderate');
    escalateTriage('red', 'วิกฤตระบบประสาท: เสี่ยงไขสันหลังบาดเจ็บหรืออัมพาต (Spinal Cord Injury)');
    notes.push('ใบมีดกระทบแนวกระดูกสันหลัง — เสี่ยงบาดเจ็บไขสันหลังและสูญเสียการทำงานระบบประสาทเฉียบพลัน');
  }
  if (
    organIds.has('stomach') ||
    organIds.has('smallIntestine') ||
    organIds.has('largeIntestine') ||
    organIds.has('duodenum') ||
    organIds.has('pancreas') ||
    organIds.has('esophagus') ||
    organIds.has('gallbladder')
  ) {
    escalateSeverity('Moderate');
    escalateTriage('red', 'เร่งด่วน: 1 – 4 ชั่วโมง (เสี่ยงเยื่อบุช่องท้องอักเสบและติดเชื้อในกระแสเลือด)');
    notes.push('อวัยวะกลวงหรือทางเดินอาหารทะลุ (Hollow Viscus Perforation) — เสี่ยงการปนเปื้อนในช่องท้องและเลือดออกเยื่อแขวนลำไส้');
  }

  if (preset.edgeType === 'round' && actualDepthCm >= 6 && notes.length > 0) {
    notes.push('ลักษณะแผลเจาะรูจากเหล็กแหลม (Ice-Pick): เลือดออกภายนอกน้อยแต่ซ่อนภาวะเลือดออกภายในรุนแรง');
  }
  if (woundType === 'Perforating') {
    escalateSeverity('Severe');
    notes.push('บาดแผลแทงทะลุตลอดแนว (Perforating / Through-and-Through) พบทั้งแผลทางเข้าและแผลทางออก');
  }
  if (boneStop && boneImpactNameTh) {
    notes.push(`ใบมีดหยุดชะงักเมื่อชนกระดูกทึบ (${boneImpactNameTh}) ช่วยจำกัดความลึกไม่ให้ทะลุอวัยวะชั้นลึกกว่านี้`);
  }
  if (notes.length === 0) {
    if (actualDepthCm >= 5) {
      escalateSeverity('Moderate');
      escalateTriage('yellow', 'เร่งด่วนปานกลาง: 30 – 120 นาที ตรวจประเมินหลอดเลือดส่วนปลายและกล้ามเนื้อ');
      notes.push('แผลแทงลึกในชั้นกล้ามเนื้อและเนื้อเยื่ออ่อน (Deep Soft-Tissue Tract) ไม่พบการแทงทะลุอวัยวะหลักโดยตรง');
    } else {
      notes.push('บาดแผลเนื้อเยื่ออ่อนระดับตื้น เลือดซึมเล็กน้อยจากหลอดเลือดฝอยและหลอดเลือดดำส่วนตื้น');
    }
  }

  // Sharp-force ATLS / TCCC protocol (critical rule: NEVER remove an impaled blade in the field)
  firstAid.push(
    'กฎหลัก ATLS (ห้ามดึงวัตถุที่ปักคาออก): ห้ามดึงมีดหรือวัตถุที่ปักคาอยู่ออกนอกโรงพยาบาล เพราะตัวใบมีดช่วยกดอุดหลอดเลือดชั่วคราว (Tamponade Effect ลดเลือดออกเหลือ ~25%) — ให้ตรึงใบมีดให้อยู่นิ่งแล้วนำส่งห้องผ่าตัดทันที'
  );
  if (organIds.has('lungs') || organIds.has('heart')) {
    firstAid.push(
      'การบาดเจ็บทรวงอก (Thoracic Trauma): หากไม่มีใบมีดปักคา ให้ปิดปากแผลด้วยแผ่นปิดทรวงอกแบบมีวาล์ว (Vented Chest Seal) และเฝ้าระวังลมรั่วกดทับปอดหรือภาวะบีบรัดหัวใจ'
    );
  }
  if (rank[severity] >= rank.Severe) {
    firstAid.push(
      'การควบคุมภาวะตกเลือด: เปิดหลอดเลือดดำขนาดใหญ่ 2 เส้น ให้ยาต้านการสลายลิ่มเลือด (Tranexamic Acid: TXA) เตรียมให้เลือดเร่งด่วน (Massive Transfusion) และผ่าตัดฉุกเฉิน'
    );
  } else {
    firstAid.push(
      'การดูแลบาดแผล: กดห้ามเลือดโดยตรงด้วยผ้าก๊อซสะอาด (เฉพาะกรณีไม่มีใบมีดปักคา) พร้อมตรวจประเมินความลึกแผล ชีพจร และเส้นประสาทส่วนปลาย'
    );
  }

  const severityLabelTh: Record<HemorrhageSeverity, string> = {
    Minimal: 'เล็กน้อย (Minimal)',
    Moderate: 'ปานกลาง (Moderate)',
    Severe: 'รุนแรง (Severe)',
    'Massive / Catastrophic': 'รุนแรงวิกฤตถึงชีวิต (Massive / Catastrophic)',
  };

  const triageLabelMap: Record<TriageLevel, string> = {
    green: 'ระดับความเร่งด่วนสีเขียว (Minor) — บาดเจ็บเนื้อเยื่ออ่อน',
    yellow: 'ระดับความเร่งด่วนสีเหลือง (Urgent) — เร่งด่วนปานกลาง',
    red: 'ระดับความเร่งด่วนสีแดง (Immediate) — วิกฤตฉุกเฉิน',
    black: 'ระดับความเร่งด่วนสีดำ (Critical) — วิกฤตสูงสุดถึงชีวิต',
  };

  return {
    hemorrhageSeverity: severity,
    hemorrhageSeverityTh: severityLabelTh[severity],
    hemorrhageNotes: notes,
    isArterialHit,
    triageLevel,
    triageLabelTh: triageLabelMap[triageLevel],
    survivalWindowTh,
    firstAidAtlsTh: firstAid,
  };
}

/**
 * Runs deterministic forensic stab physics using anti-tunneling multi-rays and
 * visibility-safe bidirectional pairing for exact organ thicknesses.
 */
export function simulateStab(input: StabSimulationInput): StabSimulationResult | null {
  const {
    scene,
    organsRig,
    entryPoint,
    entryNormal,
    entryMesh,
    direction,
    rollAngleRad,
    thrustForceN,
    preset,
    stabNumber,
  } = input;

  if (!isFiniteVector3(entryPoint) || !isFiniteVector3(direction) || !entryMesh) {
    return null;
  }

  const basis = buildBladeBasis(direction, rollAngleRad);
  if (!basis) {
    return null;
  }

  const safeNormal =
    isFiniteVector3(entryNormal) && entryNormal.lengthSquared() > 1e-6
      ? entryNormal.clone().normalize()
      : basis.forward.scale(-1);

  const clampedForceN = Math.max(30, Math.min(800, Number.isFinite(thrustForceN) ? thrustForceN : 220));

  // Refresh anatomical organ world matrices from the single real 3D organMeshes registry
  const organMeshSet = new Set<AbstractMesh>();
  if (organsRig) {
    organsRig.organRoot.computeWorldMatrix(true);
    for (const meshes of Object.values(organsRig.organMeshes)) {
      for (const m of meshes) {
        if (!m || m.isDisposed()) continue;
        m.computeWorldMatrix(true);
        m.refreshBoundingInfo(false, false);
        organMeshSet.add(m);
      }
    }
  }

  // Custom predicate includes real 3D organMeshes EVEN WHEN layerMask hides them from camera (X-Ray OFF)
  const organPredicate = (mesh: AbstractMesh): boolean => {
    if (!mesh.isEnabled() || mesh.getTotalVertices() <= 0) return false;
    const meta = readMeshMeta(mesh);
    if (
      meta.isStabVisual ||
      meta.isSlashVisual ||
      meta.isHDWeaponVisual ||
      meta.isBloodVisual ||
      meta.isWoundDecal
    ) {
      return false;
    }
    if (organMeshSet.size > 0) {
      return organMeshSet.has(mesh);
    }
    return Boolean(meta.isOrgan);
  };

  // Maximum physical reach including up to 15% soft tissue compression
  const maxReachCm = preset.bladeLengthCm * 1.15;
  const maxReachWorld = (maxReachCm + SURFACE_EPSILON_CM) * CM_TO_WORLD;
  const reverseSpanWorld = MAX_BODY_SPAN_WORLD + SURFACE_EPSILON_WORLD;

  const offsetsCm = computeBladeRayOffsetsCm(preset);
  const intervalsByMesh = new Map<AbstractMesh, MeshIntervalAggregate>();

  let bodyThicknessCm: number | null = null;
  let bodyExitPoint: Vector3 | null = null;
  let bodyExitNormal: Vector3 | null = null;
  let bodyExitMesh: AbstractMesh | null = null;

  for (let rIdx = 0; rIdx < offsetsCm.length; rIdx++) {
    const offsetWorld = offsetsCm[rIdx] * CM_TO_WORLD;
    const isCenterRay = Math.abs(offsetsCm[rIdx]) < 1e-4;
    const isCoreRay = Math.abs(offsetsCm[rIdx]) <= 0.75;

    // Start ray slightly outside skin (-direction * epsilon) so skin/shallow organs are never skipped
    const rayOrigin = entryPoint
      .subtract(basis.forward.scale(SURFACE_EPSILON_WORLD))
      .add(basis.widthAxis.scale(offsetWorld));

    const fwdOrganRay = new Ray(rayOrigin, basis.forward, maxReachWorld);

    // Reverse ray starts far beyond the body (100 cm ahead) and travels back to rayOrigin
    // so organs remain accurately paired even when the blade tip halts inside an organ.
    const revOrigin = rayOrigin.add(basis.forward.scale(reverseSpanWorld));
    const revDir = basis.forward.scale(-1);
    const revOrganRay = new Ray(revOrigin, revDir, reverseSpanWorld);

    const fwdHits = (scene.multiPickWithRay(fwdOrganRay, organPredicate) ?? []).filter(
      (h): h is PickingInfo => Boolean(h && h.hit && h.pickedMesh && isFiniteVector3(h.pickedPoint))
    );
    const revHits = (scene.multiPickWithRay(revOrganRay, organPredicate) ?? []).filter(
      (h): h is PickingInfo => Boolean(h && h.hit && h.pickedMesh && isFiniteVector3(h.pickedPoint))
    );

    const revByMesh = new Map<AbstractMesh, PickingInfo>();
    for (const rh of revHits) {
      if (!rh.pickedMesh) continue;
      const existing = revByMesh.get(rh.pickedMesh);
      if (!existing || rh.distance < existing.distance) {
        revByMesh.set(rh.pickedMesh, rh);
      }
    }

    for (const fh of fwdHits) {
      const mesh = fh.pickedMesh;
      if (!mesh) continue;
      if (
        readMeshMeta(mesh).isCompositeCranialThoracic &&
        resolveOrganIdAtWorldPoint(mesh, fh.pickedPoint?.y) === null
      ) {
        continue;
      }

      const entryDistCm = Math.max(0, fh.distance * WORLD_TO_CM - SURFACE_EPSILON_CM);
      if (entryDistCm > maxReachCm) continue;

      // Lateral rays beyond the tapered blade's actual half-width at this depth cannot physically strike the structure
      if (!isCenterRay) {
        const distBehindTipCm = Math.max(0, preset.bladeLengthCm - entryDistCm);
        const uFromTip = Math.min(1, distBehindTipCm / Math.max(0.1, preset.bladeLengthCm));
        const taperU = Math.min(1, uFromTip / Math.max(0.18, preset.taperRatio));
        const localHalfWidthCm = preset.maxWidthCm * 0.5 * (0.14 + 0.86 * Math.pow(taperU, 0.72));
        if (Math.abs(offsetsCm[rIdx]) > localHalfWidthCm + 0.15) continue;
      }

      const rh = revByMesh.get(mesh);
      let exitDistCm: number;
      if (rh) {
        const revDistFromEntryCm = (reverseSpanWorld - rh.distance) * WORLD_TO_CM - SURFACE_EPSILON_CM;
        exitDistCm = revDistFromEntryCm > entryDistCm + 0.08 ? revDistFromEntryCm : entryDistCm + 0.6;
      } else {
        exitDistCm = entryDistCm + 0.6;
      }

      const existing = intervalsByMesh.get(mesh);
      const hitNorm = fh.getNormal(true);
      const validHitNorm =
        isFiniteVector3(hitNorm) && hitNorm.lengthSquared() > 1e-6 ? hitNorm.normalize() : null;

      if (!existing) {
        intervalsByMesh.set(mesh, {
          mesh,
          classification: classifyTissue(mesh, fh.pickedPoint?.y),
          entryDepthCm: entryDistCm,
          rawExitDepthCm: exitDistCm,
          boneNormal: validHitNorm,
          centerBoneNormal: isCoreRay ? validHitNorm : null,
          hitCount: 1,
          centerHitCount: isCoreRay ? 1 : 0,
          coreEntryDepthCm: isCoreRay ? entryDistCm : null,
          coreExitDepthCm: isCoreRay ? exitDistCm : null,
        });
      } else {
        existing.hitCount += 1;
        if (isCoreRay) {
          existing.centerHitCount += 1;
          if (existing.coreEntryDepthCm === null || entryDistCm < existing.coreEntryDepthCm) {
            existing.coreEntryDepthCm = entryDistCm;
          }
          if (existing.coreExitDepthCm === null || exitDistCm > existing.coreExitDepthCm) {
            existing.coreExitDepthCm = exitDistCm;
          }
          if (validHitNorm && (!existing.centerBoneNormal || entryDistCm < existing.entryDepthCm)) {
            existing.centerBoneNormal = validHitNorm;
          }
        }
        if (entryDistCm < existing.entryDepthCm) {
          existing.entryDepthCm = entryDistCm;
          if (validHitNorm) existing.boneNormal = validHitNorm;
        }
        if (exitDistCm > existing.rawExitDepthCm) {
          existing.rawExitDepthCm = exitDistCm;
        }
      }
    }

    // Center ray measures exact opposite skin exit point strictly along +thrustDir via reverse body pick
    if (isCenterRay) {
      const exitRayOrigin = entryPoint.add(basis.forward.scale(MAX_BODY_SPAN_WORLD));
      const revBodyRay = new Ray(exitRayOrigin, revDir, MAX_BODY_SPAN_WORLD);
      const revBodyCandidates: { hit: PickingInfo; forwardDistCm: number }[] = [];

      for (const bh of multiPickFlesh(scene, revBodyRay, isOuterBodySkinMesh)) {
        if (!bh || !bh.hit || !bh.pickedMesh || !isFiniteVector3(bh.pickedPoint)) continue;
        const delta = bh.pickedPoint.subtract(entryPoint);
        const forwardDistWorld = Vector3.Dot(delta, basis.forward);
        const forwardDistCm = forwardDistWorld * WORLD_TO_CM;
        if (forwardDistCm <= 2.0 || forwardDistCm >= MAX_BODY_SPAN_CM - 1) continue;

        // Verify hit lies strictly on the same thrust line (<= 0.6 cm lateral deviation)
        const projectedOnLine = entryPoint.add(basis.forward.scale(forwardDistWorld));
        if (Vector3.Distance(bh.pickedPoint, projectedOnLine) > 0.006) continue;

        revBodyCandidates.push({ hit: bh, forwardDistCm });
      }

      // Sort ascending from entryPoint: pick the exact opposite exit wall of the penetrated segment,
      // advancing only across contiguous fitted outer layers (<= 1.8 cm), NEVER across an air gap to another limb.
      revBodyCandidates.sort((a, b) => a.forwardDistCm - b.forwardDistCm);
      if (revBodyCandidates.length > 0) {
        let chosen = revBodyCandidates[0];
        for (let ci = 1; ci < revBodyCandidates.length; ci++) {
          if (revBodyCandidates[ci].forwardDistCm - chosen.forwardDistCm <= 1.8) {
            chosen = revBodyCandidates[ci];
          } else {
            break;
          }
        }

        bodyThicknessCm = chosen.forwardDistCm;
        bodyExitPoint = chosen.hit.pickedPoint!.clone();
        const bNorm = chosen.hit.getNormal(true);
        const resolvedNorm =
          isFiniteVector3(bNorm) && bNorm.lengthSquared() > 1e-6
            ? bNorm.normalize()
            : basis.forward.clone();
        if (Vector3.Dot(resolvedNorm, basis.forward) < 0) {
          resolvedNorm.scaleInPlace(-1);
        }
        bodyExitNormal = resolvedNorm;
        bodyExitMesh = chosen.hit.pickedMesh;
      }
    }
  }

  // Bone intervals are aggregated per mesh, and one merged skeleton mesh spans ribs, spine and pelvis.
  // A lateral blade-edge ray striking a distant/side bone must not place a solid bone at the shallow depth
  // of that stray hit: re-anchor each bone to the depth of the rays actually inside the blade core, and
  // ignore bone the blade cannot physically reach (beyond its true blade length).
  for (const [mesh, seg] of Array.from(intervalsByMesh.entries())) {
    if (seg.classification.tissueClass !== 'bone') continue;
    if (seg.coreEntryDepthCm !== null && seg.coreExitDepthCm !== null) {
      seg.entryDepthCm = seg.coreEntryDepthCm;
      seg.rawExitDepthCm = Math.max(seg.coreExitDepthCm, seg.coreEntryDepthCm + 0.3);
    }
    if (seg.entryDepthCm >= preset.bladeLengthCm) {
      intervalsByMesh.delete(mesh);
    }
  }

  // Sort intersected anatomical structures sequentially by entry depth
  const sortedIntervals = Array.from(intervalsByMesh.values()).sort(
    (a, b) => a.entryDepthCm - b.entryDepthCm
  );

  // Penetration energy budget derived from thrustForceN, sharpness, tipFactor, massKg, and tapered geometry
  const edgeFrictionFactor =
    preset.edgeType === 'round'
      ? 1.25
      : preset.edgeType === 'double'
        ? 1.18
        : preset.edgeType === 'serrated'
          ? 0.96
          : 1.0;
  // Tapered blades (e.g. sharp Chef Knife) slice soft tissue cleanly without excessive flat-width drag
  const effectiveWidthCm =
    preset.maxWidthCm * (1 - 0.45 * Math.max(0, Math.min(1, preset.taperRatio)));
  const widthDragFactor = 1 / (1 + Math.max(0, effectiveWidthCm - 1.2) * 0.065);
  const massMomentumBonus = 1 + Math.min(0.65, preset.massKg * 0.45);

  const initialEnergy =
    (clampedForceN / 5.5) *
    preset.sharpness *
    preset.tipFactor *
    edgeFrictionFactor *
    widthDragFactor *
    massMomentumBonus;

  // Skin resistance barrier
  const skinBarrierCost = 3.2 / Math.max(0.35, preset.sharpness * preset.tipFactor);
  let remainingEnergy = initialEnergy - skinBarrierCost;

  let actualDepthCm = 0;
  let boneStop = false;
  let boneImpactMesh: string | null = null;
  let boneImpactName: string | null = null;
  let boneImpactNameTh: string | null = null;

  if (remainingEnergy <= 0) {
    // Insufficient force to fully breach dermis — superficial nick only
    actualDepthCm = Math.max(0.3, Math.min(1.2, (initialEnergy / skinBarrierCost) * 1.1));
  } else {
    let cursorCm = 0;
    let halted = false;
    let lastBreachedRibEndCm = -999;
    const hardLimitCm =
      bodyThicknessCm !== null ? Math.min(maxReachCm, bodyThicknessCm + 8) : maxReachCm;

    for (const seg of sortedIntervals) {
      if (seg.entryDepthCm >= hardLimitCm) break;
      if (bodyThicknessCm !== null && seg.entryDepthCm >= bodyThicknessCm) break;

      // 1. Traverse intervening soft tissue (fat/muscle) before reaching this structure
      if (seg.entryDepthCm > cursorCm) {
        const gapCm = seg.entryDepthCm - cursorCm;
        const gapCost = gapCm * SOFT_TISSUE_RESISTANCE_PER_CM;
        if (remainingEnergy < gapCost) {
          actualDepthCm = cursorCm + remainingEnergy / SOFT_TISSUE_RESISTANCE_PER_CM;
          remainingEnergy = 0;
          halted = true;
          break;
        }
        remainingEnergy -= gapCost;
        cursorCm = seg.entryDepthCm;
      }

      // 2. Bone Stop Rule: cortical bone/rib halts on direct core impact with insufficient energy or oblique deflection
      if (seg.classification.tissueClass === 'bone') {
        if (
          seg.classification.organId === 'ribcage' &&
          seg.entryDepthCm < lastBreachedRibEndCm + 1.5
        ) {
          continue;
        }

        // Bone arrests the blade only when a ray inside the blade core strikes it (true triangle hit)
        const isCoreBoneImpact = seg.centerHitCount > 0;

        // An outer blade edge merely grazing a rib margin or spinal process deflects off bone with minor drag
        // rather than arresting a full-force soft-tissue abdominal thrust
        if (!isCoreBoneImpact) {
          remainingEnergy = Math.max(0, remainingEnergy - Math.min(remainingEnergy * 0.12, 3.5));
          continue;
        }

        const effectiveBoneNorm = seg.centerBoneNormal ?? seg.boneNormal;
        const cosIncidence = effectiveBoneNorm
          ? Math.abs(Vector3.Dot(basis.forward, effectiveBoneNorm))
          : 0.72;
        const isOblique = cosIncidence < 0.52; // > ~58 deg off bone surface normal
        // Thinner/lighter blades (e.g. pocket knife) have a higher effective bone-stop threshold
        const bladeRigidityFactor = Math.min(1.4, 0.65 + preset.thicknessCm * 0.9 + preset.massKg * 0.55);
        const effectiveBoneThreshold = seg.classification.boneStopThreshold / bladeRigidityFactor;

        if (
          remainingEnergy < effectiveBoneThreshold ||
          (isOblique && remainingEnergy < effectiveBoneThreshold * 1.15)
        ) {
          boneStop = true;
          boneImpactMesh = seg.mesh.name;
          boneImpactName = seg.classification.name;
          boneImpactNameTh = seg.classification.nameTh;
          actualDepthCm = Math.max(0.4, Math.min(preset.bladeLengthCm, seg.entryDepthCm));
          remainingEnergy = 0;
          halted = true;
          break;
        }

        // Direct high-force strike: high bone drag deduction (clamped to single-wall thickness so composite ribcage never skips lungs/heart/viscera)
        const boneSegEnd = Math.min(seg.rawExitDepthCm, hardLimitCm);
        const boneThickness = Math.max(0.3, Math.min(1.4, boneSegEnd - cursorCm));
        const boneCost = boneThickness * seg.classification.resistancePerCm;
        if (remainingEnergy < boneCost) {
          boneStop = true;
          boneImpactMesh = seg.mesh.name;
          boneImpactName = seg.classification.name;
          boneImpactNameTh = seg.classification.nameTh;
          actualDepthCm = Math.min(
            preset.bladeLengthCm,
            cursorCm + Math.min(0.6, remainingEnergy / seg.classification.resistancePerCm)
          );
          remainingEnergy = 0;
          halted = true;
          break;
        }
        remainingEnergy -= boneCost;
        const breachedWallEndCm = seg.entryDepthCm + boneThickness;
        cursorCm = Math.max(cursorCm, breachedWallEndCm);
        if (seg.classification.organId === 'ribcage') {
          lastBreachedRibEndCm = Math.max(lastBreachedRibEndCm, breachedWallEndCm);
        }
        continue;
      }

      // 3. Viscera / Vessels / Lung / Cartilage sequential deduction
      const segStart = Math.max(cursorCm, seg.entryDepthCm);
      const segEnd = Math.min(
        seg.rawExitDepthCm,
        bodyThicknessCm !== null ? Math.min(hardLimitCm, bodyThicknessCm) : hardLimitCm
      );
      const segThick = Math.max(0, segEnd - segStart);
      if (segThick <= 0) continue;

      const segCost = segThick * seg.classification.resistancePerCm;
      if (remainingEnergy < segCost) {
        actualDepthCm = segStart + remainingEnergy / seg.classification.resistancePerCm;
        remainingEnergy = 0;
        halted = true;
        break;
      }
      remainingEnergy -= segCost;
      cursorCm = Math.max(cursorCm, segEnd);
    }

    // 4. Spend remaining energy through trailing soft tissue up to blade reach
    if (!halted) {
      const trailingCm = remainingEnergy / SOFT_TISSUE_RESISTANCE_PER_CM;
      const rawPotentialDepthCm = cursorCm + trailingCm;
      actualDepthCm = Math.min(maxReachCm, rawPotentialDepthCm);
    }
  }

  // Tissue Compression (10–15%) & Hilt Bruise when full blade embeds in soft tissue with surplus force
  let tissueCompressionCm = 0;
  let hiltBruise = false;

  if (!boneStop && actualDepthCm >= preset.bladeLengthCm) {
    const surplusRatio = Math.max(0, Math.min(1, remainingEnergy / 28));
    // Soft tissue depression allows 10–15% effective depth beyond nominal blade length
    const allowedCompressionRatio = 0.10 + 0.05 * surplusRatio;
    const maxCompressedDepth = preset.bladeLengthCm * (1 + allowedCompressionRatio);
    actualDepthCm = Math.min(actualDepthCm, maxCompressedDepth);

    // If not already exiting a thinner body part, record tissue compression
    const effectiveTissueDepth =
      bodyThicknessCm !== null ? Math.min(actualDepthCm, bodyThicknessCm) : actualDepthCm;
    tissueCompressionCm = Math.max(0, effectiveTissueDepth - preset.bladeLengthCm);
    hiltBruise = preset.hasGuard && actualDepthCm >= preset.bladeLengthCm * 0.99;
  } else {
    actualDepthCm = Math.min(actualDepthCm, preset.bladeLengthCm);
  }

  actualDepthCm = round2(Math.max(0.3, actualDepthCm));
  tissueCompressionCm = round2(tissueCompressionCm);

  // Exit wound generated ONLY if penetrationDepth >= trackLength AND exitPoint lies strictly > 2.0 cm forward along +thrustDir
  const exitForwardDistWorld =
    bodyExitPoint !== null
      ? Vector3.Dot(bodyExitPoint.subtract(entryPoint), basis.forward)
      : 0;
  const isPerforating =
    !boneStop &&
    bodyThicknessCm !== null &&
    bodyExitPoint !== null &&
    bodyExitNormal !== null &&
    bodyExitMesh !== null &&
    bodyThicknessCm > 2.0 &&
    exitForwardDistWorld > 0.02 &&
    actualDepthCm >= bodyThicknessCm + 0.35;

  const channelLengthCm = round2(
    isPerforating && bodyThicknessCm !== null ? bodyThicknessCm : actualDepthCm
  );

  // Build ordered penetrated structures list with clamped organ exit distances
  const penetratedStructures: PenetratedStructure[] = [];
  for (const seg of sortedIntervals) {
    const isStoppedBone = boneStop && seg.mesh.name === boneImpactMesh;
    if (!isStoppedBone && seg.entryDepthCm >= channelLengthCm) {
      continue;
    }
    let clampedExitCm = isStoppedBone
      ? Math.min(seg.rawExitDepthCm, seg.entryDepthCm + 0.25)
      : Math.min(seg.rawExitDepthCm, channelLengthCm);
    if (!isStoppedBone && seg.classification.organId === 'ribcage') {
      clampedExitCm = Math.min(clampedExitCm, seg.entryDepthCm + 1.8);
    }
    const thicknessCm = round2(Math.max(0.1, clampedExitCm - seg.entryDepthCm));

    penetratedStructures.push({
      organId: seg.classification.organId,
      meshName: seg.mesh.name,
      name: seg.classification.name,
      nameTh: seg.classification.nameTh,
      tissueClass: seg.classification.tissueClass,
      entryDepthCm: round2(seg.entryDepthCm),
      exitDepthCm: round2(clampedExitCm),
      thicknessCm,
      isBoneStopImpact: isStoppedBone,
    });
  }

  const woundType: StabWoundType = isPerforating
    ? 'Perforating'
    : preset.edgeType === 'round'
      ? 'Puncture'
      : 'Stab';
  const woundTypeTh =
    woundType === 'Perforating'
      ? 'แผลแทงทะลุ (Perforating Wound)'
      : woundType === 'Puncture'
        ? 'แผลเจาะรู (Puncture Wound)'
        : 'แผลถูกแทง (Stab Wound)';

  const entrySlitWidthCm = computeSlitWidthCm(preset, actualDepthCm);
  const exitSlitWidthCm =
    isPerforating && bodyThicknessCm !== null
      ? computeSlitWidthCm(preset, Math.max(0.5, actualDepthCm - bodyThicknessCm))
      : null;

  const trauma = assessStabTrauma(
    penetratedStructures,
    woundType,
    actualDepthCm,
    boneStop,
    boneImpactNameTh,
    preset
  );

  // Deep cervical (neck) or inguinal (femoral) stabs also carry major arterial spurt risk
  const isCervicalArterial =
    entryPoint.y >= 1.28 && entryPoint.y <= 1.41 && Math.abs(entryPoint.x) <= 0.1 && actualDepthCm >= 2.5;
  const isArterialHit = trauma.isArterialHit || isCervicalArterial;

  const report: StabTraumaReport = {
    stabNumber,
    timestampIso: new Date().toISOString(),
    woundType,
    woundTypeTh,
    weaponId: preset.id,
    weaponName: preset.name,
    weaponNameTh: preset.nameTh,
    edgeType: preset.edgeType,
    thrustForceN: Math.round(clampedForceN),
    rollAngleDeg: Math.round((rollAngleRad * 180) / Math.PI),
    actualDepthCm,
    bladeLengthCm: preset.bladeLengthCm,
    tissueCompressionCm,
    entrySlitWidthCm,
    exitSlitWidthCm,
    hiltBruise,
    boneStop,
    boneImpactMesh,
    boneImpactName,
    boneImpactNameTh,
    penetratedStructures,
    hemorrhageSeverity: trauma.hemorrhageSeverity,
    hemorrhageSeverityTh: trauma.hemorrhageSeverityTh,
    hemorrhageNotes: trauma.hemorrhageNotes,
    isArterialHit,
    triageLevel: trauma.triageLevel,
    triageLabelTh: trauma.triageLabelTh,
    survivalWindowTh: trauma.survivalWindowTh,
    firstAidAtlsTh: trauma.firstAidAtlsTh,
    entryPoint: toVec3Config(entryPoint),
    exitPoint: isPerforating && bodyExitPoint ? toVec3Config(bodyExitPoint) : null,
  };

  return {
    report,
    preset,
    basis,
    rollAngleRad,
    entryPoint: entryPoint.clone(),
    entryNormal: safeNormal,
    entryMesh,
    exitPoint: isPerforating ? bodyExitPoint : null,
    exitNormal: isPerforating ? bodyExitNormal : null,
    exitMesh: isPerforating ? bodyExitMesh : null,
    actualDepthCm,
    visualEmbedDepthCm: round2(Math.min(actualDepthCm, preset.bladeLengthCm)),
    channelLengthCm,
    bodyThicknessCm,
    boneStop,
    isPerforating,
    hiltBruise,
  };
}
