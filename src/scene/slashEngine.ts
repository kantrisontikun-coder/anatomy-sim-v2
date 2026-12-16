import { AbstractMesh, Ray, Scene, Vector3 } from '@babylonjs/core';
import { ORGAN_MEDICAL_DATA } from '../data/medicalData';
import type { SeverableZoneId, SeverSubRegion } from '../dismembermentEngine';
import type { OrganId, TriageLevel } from '../types';
import { resolveOrganIdAtWorldPoint } from './embeddedOrganMapper';
import type { BuiltOrgansRig } from './organBuilder';
import type { SlashWeaponId, SlashWeaponPreset, SlashWoundClass } from './slashWeapons';
import { multiPickFlesh } from './meshClassifier';
import {
  collectSurfaceCrossings,
  isExitShellMesh,
  walkContiguousExit,
  type ExitCrossing,
} from './surfaceCrossings';

/** Scene unit scale from characterLoader.ts (1 scene unit = 1 m = 100 cm) */
export const SLASH_CM_TO_WORLD = 0.01;
export const SLASH_WORLD_TO_CM = 100;

const SURFACE_EPSILON_CM = 0.5;
const SURFACE_EPSILON_WORLD = SURFACE_EPSILON_CM * SLASH_CM_TO_WORLD;
const REVERSE_RAY_DIST_CM = 100;
const REVERSE_RAY_DIST_WORLD = REVERSE_RAY_DIST_CM * SLASH_CM_TO_WORLD;
const SOFT_TISSUE_RESISTANCE = 1.2;
/** Body-span solve (cm): faces this close behind the arc point are the entry surface and the layers lying on it */
const SPAN_ENTRY_WINDOW_CM = 0.4;
const SPAN_GARMENT_HUG_CM = 1.0;
const SPAN_PROBE_BACK_CM = 2;
const SPAN_BRIDGE_GAP_CM = 0.7;
/**
 * Entry overlay: the layer stack the arc was drawn on (garment panels over the hip, strap, double skin) closes within
 * this of the arc point and the body re-enters within SPAN_BRIDGE_GAP_CM of its last face. Hands / limbs in front of
 * the body are thicker or stand further off, so they still end the cut.
 */
const SPAN_OVERLAY_MAX_CM = 3.0;
/** Far-wall double skin: re-entered shell closing again within this is part of the same wall */
const SPAN_SLIVER_MAX_CM = 1.0;
/** Arc points lie on their surface: crossings within this of the point are the entry surface */
const SPAN_ENTRY_TOL_CM = 0.05;
/** A single contiguous body segment is never thicker than this (same bound as the ballistics exit solver) */
const SPAN_MAX_CM = 42;

export type SlashTissueClass = 'skin' | 'muscle' | 'viscera' | 'vessel' | 'lung' | 'cartilage' | 'bone';
export type BoneDamageTier = 'none' | 'score' | 'kerf' | 'fracture';
export type SlashWoundType = 'Incised Wound' | 'Chop Wound';
export type SlashHemorrhageSeverity = 'Minimal' | 'Moderate' | 'Severe' | 'Massive / Catastrophic';

export interface BoneImpactPoint {
  readonly point: Vector3;
  readonly tier: Exclude<BoneDamageTier, 'none'>;
  readonly organName: string;
  readonly stepIndex: number;
}

export interface SlashDamagedStructure {
  readonly organId: OrganId | null;
  readonly organName: string;
  readonly nameTh: string;
  readonly tissueClass: SlashTissueClass;
  readonly maxDepthCm: number;
  readonly cutLengthCm: number;
  readonly worstBoneDamageTier: BoneDamageTier;
}

export interface SlashBoneFinding {
  readonly structureName: string;
  readonly structureNameTh: string;
  readonly tier: Exclude<BoneDamageTier, 'none'>;
  readonly impactSteps: number;
  readonly note: string;
}

export interface SlashTraumaReport {
  readonly slashNumber: number;
  readonly timestampIso: string;
  readonly woundType: SlashWoundType;
  readonly woundTypeTh: string;
  readonly woundClass: SlashWoundClass;
  readonly weaponId: SlashWeaponId;
  readonly weaponName: string;
  readonly weaponNameTh: string;
  readonly incisionLengthCm: number;
  readonly maxDepthCm: number;
  readonly tailingDirection: string;
  readonly swingForceN: number;
  readonly bladePitchDeg: number;
  readonly damagedStructures: readonly SlashDamagedStructure[];
  readonly boneFindings: readonly SlashBoneFinding[];
  readonly hemorrhageSeverity: SlashHemorrhageSeverity;
  readonly hemorrhageSeverityTh: string;
  readonly hemorrhageNotes: readonly string[];
  readonly triageLevel: TriageLevel;
  readonly triageLabelTh: string;
  readonly survivalWindowTh: string;
  readonly firstAidAtlsTh: readonly string[];
  readonly regionalNote?: string;
  readonly severedZone?: SeverableZoneId | null;
  readonly severedSubRegion?: SeverSubRegion | null;
  readonly severedLabelTh?: string;
}

export interface SlashSimulationInput {
  readonly scene: Scene;
  readonly organsRig: BuiltOrgansRig | null;
  readonly arcPoints: readonly Vector3[];
  readonly arcNormals: readonly Vector3[];
  readonly cameraViewDir: Vector3;
  readonly swingForceN: number;
  readonly bladePitchRad: number;
  readonly preset: SlashWeaponPreset;
  readonly slashNumber: number;
  readonly characterBounds?: { min: Vector3; max: Vector3 } | null;
}

export interface SlashSimulationResult {
  readonly report: SlashTraumaReport;
  readonly preset: SlashWeaponPreset;
  readonly arcPoints: readonly Vector3[];
  readonly arcNormals: readonly Vector3[];
  readonly tangents: readonly Vector3[];
  readonly cumLenCm: readonly number[];
  readonly cutDir: Vector3;
  readonly actualDepthCm: readonly number[];
  readonly bottomPoints: readonly Vector3[];
  readonly stepBoneTiers: readonly BoneDamageTier[];
  readonly boneImpactPoints: readonly BoneImpactPoint[];
  readonly hasMajorVesselOrHeartHit: boolean;
  readonly majorVesselStepIndex: number;
  readonly maxDepthCm: number;
  readonly incisionLengthCm: number;
}

interface TissueInfo {
  readonly key: string;
  readonly organId: OrganId | null;
  readonly organName: string;
  readonly nameTh: string;
  readonly tissueClass: SlashTissueClass;
  readonly resistancePerCm: number;
  readonly isThinBone: boolean;
  readonly isConcaveMerged: boolean;
  readonly maxSingleSegmentCm: number;
}

interface TissueInterval {
  readonly info: TissueInfo;
  readonly entryCm: number;
  readonly exitCm: number;
  readonly thicknessCm: number;
}

interface OrganAccumulator {
  readonly info: TissueInfo;
  maxDepthCm: number;
  cutLengthCm: number;
  worstBoneDamageTier: BoneDamageTier;
  boneImpactSteps: number;
}

interface MeshMetaLike {
  organId?: OrganId;
  organSide?: 'left' | 'right';
  isOrgan?: boolean;
  isSkeleton?: boolean;
  isCompositeCranialThoracic?: boolean;
  isCharacterBody?: boolean;
  isSlashVisual?: boolean;
  isStabVisual?: boolean;
}

const BONE_TIER_RANK: Record<BoneDamageTier, number> = { none: 0, score: 1, kerf: 2, fracture: 3 };

export function isFiniteVec3(v: Vector3 | null | undefined): v is Vector3 {
  return v !== null && v !== undefined && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}

function readMeta(mesh: AbstractMesh): MeshMetaLike {
  return mesh.metadata && typeof mesh.metadata === 'object' ? (mesh.metadata as MeshMetaLike) : {};
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Maps organBuilder.ts metadata (`organId`, `isSkeleton`) with a clean mesh-name fallback mapper. */
function classifySlashTissue(mesh: AbstractMesh, hitWorldY?: number): TissueInfo {
  const meta = readMeta(mesh);
  const low = mesh.name.toLowerCase();
  const resolvedId = meta.isCompositeCranialThoracic
    ? resolveOrganIdAtWorldPoint(mesh, hitWorldY)
    : (resolveOrganIdAtWorldPoint(mesh, hitWorldY) ?? meta.organId);

  if (resolvedId && ORGAN_MEDICAL_DATA[resolvedId]) {
    const id = resolvedId;
    const spec = ORGAN_MEDICAL_DATA[id];
    if (id === 'ribcage') {
      const isSternum = low.includes('sternum');
      return {
        key: isSternum ? 'sternum' : 'ribcage', organId: id,
        organName: isSternum ? 'Sternum' : 'Ribcage / Clavicle',
        nameTh: isSternum ? 'กระดูกอก (Sternum)' : spec.nameTh,
        tissueClass: 'bone', resistancePerCm: 9.5, isThinBone: true, isConcaveMerged: true, maxSingleSegmentCm: 1.8,
      };
    }
    if (id === 'spine') {
      return {
        key: 'spine', organId: id, organName: 'Vertebral Column (Spine)', nameTh: spec.nameTh,
        tissueClass: 'bone', resistancePerCm: 15.5, isThinBone: false, isConcaveMerged: false, maxSingleSegmentCm: 4.5,
      };
    }
    if (id === 'aorta') {
      return {
        key: 'aorta', organId: id, organName: 'Aorta (Major Vessel)', nameTh: spec.nameTh,
        tissueClass: 'vessel', resistancePerCm: 1.35, isThinBone: false, isConcaveMerged: false, maxSingleSegmentCm: 3.0,
      };
    }
    if (id === 'heart') {
      return {
        key: 'heart', organId: id, organName: 'Heart (Myocardium)', nameTh: spec.nameTh,
        tissueClass: 'viscera', resistancePerCm: 1.75, isThinBone: false, isConcaveMerged: false, maxSingleSegmentCm: 10.0,
      };
    }
    if (id === 'lungs') {
      const side =
        meta.organSide === 'left' || low.includes('left')
          ? 'left'
          : meta.organSide === 'right' || low.includes('right')
            ? 'right'
            : '';
      return {
        key: side ? `lung_${side}` : 'lungs', organId: id,
        organName: side === 'left' ? 'Left Lung' : side === 'right' ? 'Right Lung' : 'Lungs',
        nameTh: side === 'left' ? 'ปอดซ้าย' : side === 'right' ? 'ปอดขวา' : spec.nameTh,
        tissueClass: 'lung', resistancePerCm: 0.7, isThinBone: false, isConcaveMerged: false, maxSingleSegmentCm: 14.0,
      };
    }
    const isBowel = id === 'smallIntestine' || id === 'largeIntestine';
    return {
      key: id, organId: id, organName: spec.nameEn, nameTh: spec.nameTh,
      tissueClass: 'viscera', resistancePerCm: isBowel ? 0.95 : Math.max(0.85, spec.tissueResistance * 1.15),
      isThinBone: false, isConcaveMerged: isBowel, maxSingleSegmentCm: isBowel ? 2.8 : 14.0,
    };
  }

  if (meta.isSkeleton || /rib|sternum|clavicle|spine|vertebra|bone|skull|pelvis/.test(low)) {
    const isSpine = /spine|vertebra/.test(low);
    return {
      key: isSpine ? 'spine' : 'ribcage', organId: isSpine ? 'spine' : 'ribcage',
      organName: isSpine ? 'Vertebral Column' : 'Cortical Bone / Rib',
      nameTh: isSpine ? 'กระดูกสันหลัง' : 'กระดูกซี่โครง/กระดูกอก',
      tissueClass: 'bone', resistancePerCm: isSpine ? 15.5 : 9.5,
      isThinBone: !isSpine, isConcaveMerged: !isSpine, maxSingleSegmentCm: isSpine ? 4.5 : 1.8,
    };
  }
  if (/cartilage|costal/.test(low)) {
    return {
      key: 'cartilage', organId: 'ribcage', organName: 'Costal Cartilage', nameTh: 'กระดูกอ่อนซี่โครง',
      tissueClass: 'cartilage', resistancePerCm: 4.2, isThinBone: true, isConcaveMerged: false, maxSingleSegmentCm: 2.0,
    };
  }
  if (/aorta|artery|vein|vena|vessel/.test(low)) {
    return {
      key: 'vessel', organId: 'aorta', organName: 'Major Blood Vessel', nameTh: 'หลอดเลือดใหญ่',
      tissueClass: 'vessel', resistancePerCm: 1.35, isThinBone: false, isConcaveMerged: false, maxSingleSegmentCm: 3.0,
    };
  }
  if (/lung|pleura/.test(low)) {
    return {
      key: 'lungs', organId: 'lungs', organName: 'Lung', nameTh: 'ปอด',
      tissueClass: 'lung', resistancePerCm: 0.7, isThinBone: false, isConcaveMerged: false, maxSingleSegmentCm: 14.0,
    };
  }
  if (/heart|cardiac/.test(low)) {
    return {
      key: 'heart', organId: 'heart', organName: 'Heart', nameTh: 'หัวใจ',
      tissueClass: 'viscera', resistancePerCm: 1.75, isThinBone: false, isConcaveMerged: false, maxSingleSegmentCm: 10.0,
    };
  }
  return {
    key: mesh.name || 'soft_tissue', organId: null, organName: mesh.name || 'Deep Soft Tissue',
    nameTh: 'กล้ามเนื้อและเนื้อเยื่ออ่อน', tissueClass: 'muscle', resistancePerCm: SOFT_TISSUE_RESISTANCE,
    isThinBone: false, isConcaveMerged: false, maxSingleSegmentCm: 20.0,
  };
}

/** Computes unified twist-free inward `cutDir` from `cameraViewDir` at arc midpoint tilted by `bladePitchRad`. */
export function computeUnifiedCutDirection(
  arcPoints: readonly Vector3[],
  arcNormals: readonly Vector3[],
  tangents: readonly Vector3[],
  cameraViewDir: Vector3,
  bladePitchRad: number
): Vector3 | null {
  if (arcPoints.length < 2 || !isFiniteVec3(cameraViewDir) || cameraViewDir.lengthSquared() < 1e-8) return null;
  const midIdx = Math.floor(arcPoints.length * 0.5);
  const midTan = tangents[midIdx].clone().normalize();
  const midInward = arcNormals[midIdx].scale(-1).normalize();
  const viewNorm = cameraViewDir.clone().normalize();

  let baseCut = viewNorm.subtract(midTan.scale(Vector3.Dot(viewNorm, midTan)));
  if (baseCut.lengthSquared() < 1e-4) baseCut = midInward.subtract(midTan.scale(Vector3.Dot(midInward, midTan)));
  if (baseCut.lengthSquared() < 1e-4) {
    const ref = Math.abs(Vector3.Dot(midTan, Vector3.Up())) > 0.96 ? Vector3.Right() : Vector3.Up();
    baseCut = Vector3.Cross(ref, midTan);
  }
  if (baseCut.lengthSquared() < 1e-6) return null;
  baseCut.normalize();
  if (Vector3.Dot(baseCut, midInward) < 0) baseCut.scaleInPlace(-1);

  const pitch = Number.isFinite(bladePitchRad) ? Math.max(-0.85, Math.min(0.85, bladePitchRad)) : 0;
  const tilted = baseCut.scale(Math.cos(pitch)).add(Vector3.Cross(midTan, baseCut).scale(Math.sin(pitch)));
  if (!isFiniteVec3(tilted) || tilted.lengthSquared() < 1e-6) return baseCut;
  tilted.normalize();
  return Vector3.Dot(tilted, midInward) < 0.12 ? Vector3.Lerp(baseCut, tilted, 0.5).normalize() : tilted;
}

/**
 * Computes the 3D mathematical cut plane (`planePoint`, `planeNormal`, `slashDirection`)
 * spanned by the blade sweep arc and inward cut direction.
 */
export function computeSlashCutPlane(
  arcPoints: readonly Vector3[],
  tangents: readonly Vector3[],
  cutDir: Vector3
): { readonly planePoint: Vector3; readonly planeNormal: Vector3; readonly slashDirection: Vector3 } | null {
  const n = arcPoints.length;
  if (n < 2 || !isFiniteVec3(cutDir) || cutDir.lengthSquared() < 1e-8) return null;
  const midIdx = Math.floor(n * 0.5);
  const planePoint = arcPoints[midIdx].clone();
  const chord = arcPoints[n - 1].subtract(arcPoints[0]);
  const slashDirection =
    chord.lengthSquared() > 1e-6
      ? chord.normalize()
      : tangents[midIdx] && tangents[midIdx].lengthSquared() > 1e-6
        ? tangents[midIdx].clone().normalize()
        : Vector3.Right();

  const unitCut = cutDir.clone().normalize();
  let planeNormal = Vector3.Cross(slashDirection, unitCut);
  if (planeNormal.lengthSquared() < 1e-6) {
    const ref = Math.abs(Vector3.Dot(slashDirection, Vector3.Up())) > 0.94 ? Vector3.Right() : Vector3.Up();
    planeNormal = Vector3.Cross(slashDirection, ref);
  }
  if (planeNormal.lengthSquared() < 1e-6) return null;
  planeNormal.normalize();
  return { planePoint, planeNormal, slashDirection };
}

/** Skewed bell curve: shallow entry -> peak near t ≈ 0.38–0.46 -> superficial tailing scratch at t -> 1. */
function computeTailingProfile(t01: number, woundClass: SlashWoundClass): number {
  const t = Math.max(0, Math.min(1, t01));
  const a = woundClass === 'chop' ? 1.65 : 1.9;
  const b = woundClass === 'chop' ? 1.85 : 2.55;
  const peakT = (a - 1) / (a + b - 2);
  const peakRaw = Math.pow(peakT, a - 1) * Math.pow(1 - peakT, b - 1);
  const raw = t <= 0 || t >= 1 ? 0 : (Math.pow(t, a - 1) * Math.pow(1 - t, b - 1)) / Math.max(1e-5, peakRaw);
  if (woundClass === 'chop') return 0.16 + 0.84 * raw;
  return 0.06 + 0.14 * Math.pow(1 - t, 3) + 0.88 * raw;
}

function computeTailingDirectionLabel(start: Vector3, end: Vector3): string {
  const d = end.subtract(start);
  const parts: string[] = [];
  if (Math.abs(d.x) > 0.015) parts.push(d.x > 0 ? 'ซ้ายไปขวา' : 'ขวาไปซ้าย');
  if (Math.abs(d.y) > 0.015) parts.push(d.y < 0 ? 'บนลงล่าง' : 'ล่างขึ้นบน');
  if (parts.length === 0) parts.push(d.z >= 0 ? 'หลังไปหน้า' : 'หน้าไปหลัง');
  return `${parts.join(' และ ')} (ปลายแผลตื้นเรียวเป็นหางแผล — Tailing)`;
}

function computeRegionalNote(midPoint: Vector3, bounds?: { min: Vector3; max: Vector3 } | null): string {
  const minY = bounds?.min.y ?? 0;
  const normY = (midPoint.y - minY) / Math.max(1.0, (bounds?.max.y ?? 1.62) - minY);
  if (normY >= 0.86) return 'บริเวณศีรษะและใบหน้า (Craniofacial / Scalp): มีร่างแหหลอดเลือดฝอยหนาแน่นและใกล้กะโหลกศีรษะ';
  if (normY >= 0.78) return 'บริเวณลำคอ (Cervical / Neck): พื้นที่วิกฤต ใกล้หลอดเลือดแดงคาโรติด (Carotid), หลอดเลือดดำจูกูลาร์ และหลอดลม';
  if (Math.abs(midPoint.x) > 0.21 && normY >= 0.44) return 'บริเวณแขนและข้อมือ (Upper Extremity): เสี่ยงตัดเส้นเลือดแดงใหญ่แขน เส้นประสาท และเส้นเอ็นงอนิ้ว';
  if (normY >= 0.62) return 'บริเวณผนังทรวงอก (Thoracic Wall): กล้ามเนื้อหน้าอก หลอดเลือดระหว่างซี่โครง (Intercostal) และช่องเยื่อหุ้มปอด';
  if (normY >= 0.48) return 'บริเวณผนังหน้าท้อง (Abdominal Wall): กล้ามเนื้อหน้าท้อง หลอดเลือดหน้าท้อง และเสี่ยงทะลุเข้าช่องท้อง';
  if (normY >= 0.36) return 'บริเวณเชิงกรานและขาหนีบ (Pelvic / Inguinal): ใกล้สามเหลี่ยมหลอดเลือดแดงขาหนีบ (Femoral Triangle) และเส้นประสาท';
  return 'บริเวณขาและน่อง (Lower Extremity): กล้ามเนื้อต้นขา/น่อง หลอดเลือดแดงขา (Femoral/Tibial) และหลอดเลือดดำส่วนตื้น';
}

/**
 * Concave/merged-mesh-safe interval pairing:
 * - Forward multiPickWithRay from 0.5cm outside skin (includes invisible organBuilder meshes).
 * - Reverse multiPickWithRay ONLY when forward ray hit internal organs/bones (mobile CPU optimization).
 * - Splits concave/merged meshes (ribcage, bowel coils) and pairs sorted forward/reverse hits sequentially.
 */
function collectStepIntervals(
  scene: Scene,
  stepPoint: Vector3,
  cutDir: Vector3,
  maxProbeCm: number,
  organPredicate: (m: AbstractMesh) => boolean
): TissueInterval[] {
  const origin = stepPoint.subtract(cutDir.scale(SURFACE_EPSILON_WORLD));
  const fwdHits = scene.multiPickWithRay(new Ray(origin, cutDir, (maxProbeCm + SURFACE_EPSILON_CM) * SLASH_CM_TO_WORLD), organPredicate);
  if (!fwdHits || fwdHits.length === 0) return [];

  const forwardByMesh = new Map<AbstractMesh, number[]>();
  const firstHitYByMesh = new Map<AbstractMesh, number>();
  for (const h of fwdHits) {
    if (!h.hit || !h.pickedMesh || !Number.isFinite(h.distance)) continue;
    const meta = readMeta(h.pickedMesh);
    if (meta.isCompositeCranialThoracic && resolveOrganIdAtWorldPoint(h.pickedMesh, h.pickedPoint?.y) === null) {
      continue;
    }
    const depthCm = Math.max(0, h.distance * SLASH_WORLD_TO_CM - SURFACE_EPSILON_CM);
    if (depthCm > maxProbeCm) continue;
    const arr = forwardByMesh.get(h.pickedMesh) ?? [];
    arr.push(depthCm);
    forwardByMesh.set(h.pickedMesh, arr);
    if (!firstHitYByMesh.has(h.pickedMesh) && h.pickedPoint && Number.isFinite(h.pickedPoint.y)) {
      firstHitYByMesh.set(h.pickedMesh, h.pickedPoint.y);
    }
  }
  if (forwardByMesh.size === 0) return [];

  // Reverse ray cast ONLY on steps where forward hit internal anatomy
  const revHits = scene.multiPickWithRay(
    new Ray(stepPoint.add(cutDir.scale(REVERSE_RAY_DIST_WORLD)), cutDir.scale(-1), REVERSE_RAY_DIST_WORLD + SURFACE_EPSILON_WORLD),
    organPredicate
  );
  const reverseByMesh = new Map<AbstractMesh, number[]>();
  if (revHits) {
    for (const h of revHits) {
      if (!h.hit || !h.pickedMesh || !Number.isFinite(h.distance) || !forwardByMesh.has(h.pickedMesh)) continue;
      const depthCm = REVERSE_RAY_DIST_CM - h.distance * SLASH_WORLD_TO_CM;
      if (depthCm > 0.02) {
        const arr = reverseByMesh.get(h.pickedMesh) ?? [];
        arr.push(depthCm);
        reverseByMesh.set(h.pickedMesh, arr);
      }
    }
  }

  const intervals: TissueInterval[] = [];
  for (const [mesh, entries] of forwardByMesh.entries()) {
    const info = classifySlashTissue(mesh, firstHitYByMesh.get(mesh));
    const exits = reverseByMesh.get(mesh) ?? [];

    const minEntry = Math.min(...entries);
    const maxExit = exits.length > 0 ? Math.max(...exits) : minEntry + 0.6;
    if (info.isConcaveMerged && maxExit - minEntry > info.maxSingleSegmentCm * 1.15) {
      const onlyMesh = (m: AbstractMesh): boolean => m === mesh;
      let cursorCm = minEntry + 0.25;
      for (let k = 0; k < 5 && cursorCm < Math.min(maxProbeCm, maxExit - 0.15); k++) {
        const subHits = scene.multiPickWithRay(
          new Ray(stepPoint.add(cutDir.scale(cursorCm * SLASH_CM_TO_WORLD)), cutDir, Math.max(0.5, maxProbeCm - cursorCm) * SLASH_CM_TO_WORLD),
          onlyMesh
        );
        if (!subHits || subHits.length === 0 || !subHits[0].hit) break;
        const nextDepthCm = cursorCm + subHits[0].distance * SLASH_WORLD_TO_CM;
        if (nextDepthCm > maxProbeCm) break;
        if (entries.length > exits.length) exits.push(nextDepthCm);
        else entries.push(nextDepthCm);
        cursorCm = nextDepthCm + 0.22;
      }
    }

    entries.sort((a, b) => a - b);
    exits.sort((a, b) => a - b);
    let exitCursor = 0;
    for (const entryCm of entries) {
      while (exitCursor < exits.length && exits[exitCursor] <= entryCm + 0.04) exitCursor++;
      const rawExit = exitCursor < exits.length ? exits[exitCursor++] : entryCm + Math.min(0.8, info.maxSingleSegmentCm * 0.45);
      const rawThick = Math.max(0.12, rawExit - entryCm);
      const thicknessCm = info.isConcaveMerged ? Math.min(rawThick, info.maxSingleSegmentCm) : Math.min(rawThick, Math.max(info.maxSingleSegmentCm, 18));
      intervals.push({ info, entryCm, exitCm: entryCm + thicknessCm, thicknessCm });
    }
  }
  intervals.sort((a, b) => a.entryCm - b.entryCm);
  return intervals;
}

function evaluateSlashClinicalReport(
  slashNumber: number,
  preset: SlashWeaponPreset,
  incisionLengthCm: number,
  maxDepthCm: number,
  tailingDirection: string,
  swingForceN: number,
  bladePitchDeg: number,
  accumulators: Map<string, OrganAccumulator>,
  hasMajorVesselOrHeartHit: boolean,
  regionalNote: string
): SlashTraumaReport {
  const damagedStructures: SlashDamagedStructure[] = Array.from(accumulators.values())
    .map((acc) => ({
      organId: acc.info.organId, organName: acc.info.organName, nameTh: acc.info.nameTh,
      tissueClass: acc.info.tissueClass, maxDepthCm: round2(acc.maxDepthCm),
      cutLengthCm: round2(acc.cutLengthCm), worstBoneDamageTier: acc.worstBoneDamageTier,
    }))
    .sort((a, b) => b.maxDepthCm - a.maxDepthCm);

  const boneFindings: SlashBoneFinding[] = [];
  for (const acc of accumulators.values()) {
    if (acc.worstBoneDamageTier === 'none') continue;
    const tier = acc.worstBoneDamageTier;
    const note =
      tier === 'fracture'
        ? `กระดูกบางแตกร้าว/ยุบเป็นรูปลิ่ม (Wedge Fracture) จากแรงสับ ${acc.boneImpactSteps} ตำแหน่ง (${preset.nameTh})`
        : tier === 'kerf'
          ? `พบรอยบากกระดูกชัดเจน (Cortical Bone Kerf ลึก ${round2(acc.maxDepthCm)} ซม.) รวม ${acc.boneImpactSteps} ตำแหน่ง`
          : `พบรอยขูดผิวกระดูกชั้นนอก (Superficial Bone Scoring) และใบมีดชะงัก รวม ${acc.boneImpactSteps} ตำแหน่ง`;
    boneFindings.push({
      structureName: acc.info.organName,
      structureNameTh: acc.info.nameTh,
      tier,
      impactSteps: acc.boneImpactSteps,
      note,
    });
  }

  const hasKerfOrFracture = boneFindings.some((b) => b.tier === 'kerf' || b.tier === 'fracture');
  const woundType: SlashWoundType =
    preset.woundClass === 'chop' || (preset.woundClass === 'mixed' && (hasKerfOrFracture || swingForceN >= 460))
      ? 'Chop Wound'
      : 'Incised Wound';
  const woundTypeTh =
    woundType === 'Chop Wound'
      ? 'แผลถูกสับ (Chop Wound)'
      : 'แผลถูกฟัน/เฉือน (Incised Wound)';

  const organSet = new Set<OrganId>();
  for (const s of damagedStructures) if (s.organId) organSet.add(s.organId);

  let severity: SlashHemorrhageSeverity = 'Minimal';
  let triageLevel: TriageLevel = 'green';
  let survivalWindowTh = 'ไม่วิกฤตเฉียบพลัน: ห้ามเลือดและเย็บซ่อมแซมแผลภายใน 2–6 ชม.';
  const hemorrhageNotes: string[] = [];
  const firstAidAtlsTh: string[] = [];
  const sevRank: Record<SlashHemorrhageSeverity, number> = { Minimal: 0, Moderate: 1, Severe: 2, 'Massive / Catastrophic': 3 };
  const triRank: Record<TriageLevel, number> = { green: 0, yellow: 1, red: 2, black: 3 };
  const escSev = (s: SlashHemorrhageSeverity) => { if (sevRank[s] > sevRank[severity]) severity = s; };
  const escTri = (t: TriageLevel, win: string) => { if (triRank[t] > triRank[triageLevel]) { triageLevel = t; survivalWindowTh = win; } };

  if (hasMajorVesselOrHeartHit || organSet.has('heart') || organSet.has('aorta')) {
    escSev('Massive / Catastrophic');
    escTri('black', 'วิกฤตสูงสุด: 30 วินาที – 3 นาที (เลือดแดงพุ่งเป็นจังหวะ / หัวใจหรือหลอดเลือดใหญ่ฉีกขาด)');
    hemorrhageNotes.push('หลอดเลือดแดงใหญ่หรือกล้ามเนื้อหัวใจถูกตัดขาด — เกิดเลือดแดงพุ่งเป็นจังหวะความดันสูงและเสียเลือดวิกฤตในเวลาอันสั้น');
  }
  if (organSet.has('brain')) {
    escSev('Severe');
    escTri('black', 'วิกฤตสูงสุด: บาดเจ็บกะโหลกศีรษะและเนื้อสมองโดยตรง');
    hemorrhageNotes.push('บาดแผลฟัน/สับลึกถึงเนื้อสมอง — เสี่ยงเลือดออกในกะโหลกศีรษะและระบบประสาทล้มเหลวเฉียบพลัน');
  }
  if (organSet.has('lungs')) {
    escSev('Severe');
    escTri('red', 'วิกฤต: 5 – 20 นาที (แผลทรวงอกเปิด Open Pneumothorax / เลือดคั่งช่องอก)');
    hemorrhageNotes.push('เนื้อปอดและเยื่อหุ้มปอดฉีกขาด — เสี่ยงภาวะแผลเปิดทรวงอก ลมรั่ว และเลือดคั่งในช่องอก (Hemopneumothorax)');
  }
  if (organSet.has('liver') || organSet.has('spleen')) {
    escSev('Severe');
    escTri('red', 'วิกฤต: 10 – 40 นาที (เลือดออกในช่องท้องรุนแรง Hemoperitoneum)');
    hemorrhageNotes.push('อวัยวะตันในช่องท้อง (ตับ/ม้าม) ฉีกขาด — ตกเลือดในช่องท้องอย่างรวดเร็ว');
  }
  if (organSet.has('kidneys')) {
    escSev('Severe');
    escTri('red', 'เร่งด่วนมาก: 20 – 60 นาที (เลือดออกหลังเยื่อบุช่องท้อง Retroperitoneal Hemorrhage)');
    hemorrhageNotes.push('เนื้อไตฉีกขาด — เสี่ยงภาวะเลือดออกหลังเยื่อบุช่องท้อง');
  }
  if (organSet.has('stomach') || organSet.has('smallIntestine') || organSet.has('largeIntestine') || organSet.has('duodenum') || organSet.has('pancreas')) {
    escSev('Moderate');
    escTri('red', 'เร่งด่วน: 1 – 4 ชั่วโมง (เสี่ยงอวัยวะทะลัก Evisceration และเยื่อบุช่องท้องอักเสบ)');
    hemorrhageNotes.push('ทางเดินอาหารหรือลำไส้ฉีกขาด — เสี่ยงการปนเปื้อนในช่องท้องและเลือดออกเยื่อแขวนลำไส้');
  }
  if (hasKerfOrFracture) {
    escSev('Moderate');
    escTri('yellow', 'เร่งด่วน: 30 – 90 นาที (กระดูกหักเปิด Open Fracture จากแรงสับ)');
    hemorrhageNotes.push('แรงสับลึกทำให้เกิดรอยบากกระดูก (Kerf) หรือกระดูกแตกร้าว พร้อมเลือดออกจากเยื่อหุ้มกระดูก');
  }
  if (hemorrhageNotes.length === 0) {
    if (maxDepthCm >= 3.5 || incisionLengthCm >= 15) {
      escSev('Moderate');
      escTri('yellow', 'เร่งด่วนปานกลาง: 30 – 120 นาที ตรวจเส้นเลือด เส้นประสาท และกล้ามเนื้อ');
      hemorrhageNotes.push(`${woundTypeTh} ความลึกในชั้นกล้ามเนื้อ (${round2(incisionLengthCm)} × ${round2(maxDepthCm)} ซม.) มีเลือดออกจากหลอดเลือดดำและกล้ามเนื้อระดับปานกลาง`);
    } else {
      hemorrhageNotes.push(`${woundTypeTh} ระดับผิวหนังและชั้นใต้ผิวหนัง (${round2(incisionLengthCm)} × ${round2(maxDepthCm)} ซม.) เลือดซึมเล็กน้อยจากหลอดเลือดฝอย`);
    }
  }

  firstAidAtlsTh.push(
    sevRank[severity] >= sevRank.Severe
      ? 'การห้ามเลือดเร่งด่วน (MARCH): กดห้ามเลือดโดยตรงด้วยผ้าก๊อซห้ามเลือด (Hemostatic Gauze / Wound Packing) หรือรัดสายห้ามเลือด (Tourniquet) หากเป็นที่แขน-ขา และให้ยา TXA ทันที'
      : 'การกดห้ามเลือดโดยตรง (Direct Pressure): กดแผลด้วยผ้าก๊อซสะอาดต่อเนื่อง 5–10 นาที พร้อมตรวจประเมินเส้นประสาท เส้นเอ็น และชีพจรส่วนปลาย'
  );
  if (organSet.has('lungs') || organSet.has('heart')) {
    firstAidAtlsTh.push('การบาดเจ็บทรวงอก: ปิดแผลทรวงอกด้วยแผ่นปิดแบบมีวาล์ว (Vented Chest Seal) และรีบนำส่งห้องผ่าตัดฉุกเฉิน');
  }
  if (hasKerfOrFracture) {
    firstAidAtlsTh.push('กระดูกหักเปิดจากแรงสับ (Open Chop Fracture): ดามตรึงกระดูกที่แตกร้าว ให้ยาปฏิชีวนะทางหลอดเลือดดำ และเตรียมล้างตกแต่งแผล (Debridement)');
  }

  const severityLabelTh: Record<SlashHemorrhageSeverity, string> = {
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
    slashNumber, timestampIso: new Date().toISOString(), woundType, woundTypeTh, woundClass: preset.woundClass,
    weaponId: preset.id, weaponName: preset.name, weaponNameTh: preset.nameTh,
    incisionLengthCm: round2(incisionLengthCm),
    maxDepthCm: round2(maxDepthCm), tailingDirection, swingForceN: Math.round(swingForceN),
    bladePitchDeg: Math.round(bladePitchDeg), damagedStructures, boneFindings,
    hemorrhageSeverity: severity, hemorrhageSeverityTh: severityLabelTh[severity], hemorrhageNotes, triageLevel,
    triageLabelTh: triageLabelMap[triageLevel], survivalWindowTh, firstAidAtlsTh, regionalNote,
  };
}

interface SpanCrossing extends ExitCrossing {
  readonly mesh: AbstractMesh;
}

/**
 * Walks one crossing list (cm, every face counted once: the all-triangle collector has no forward/reverse duplicates,
 * so no merging) from just outside the entry face; exit depth in cm or null when the shells do not close.
 */
function walkSpanCrossings(xs: readonly SpanCrossing[], allFaceD: readonly number[]): number | null {
  /** Last face of the walked set (stray faces dropped from `xs` included) in front of `d`: overlay gaps start there */
  const lastFaceBefore = (d: number): number => {
    let best = 0;
    for (const f of allFaceD) if (f < d - 1e-6 && f > best) best = f;
    return best;
  };
  const canBridge = (i: number): boolean => {
    const leave = xs[i];
    if (leave.d <= SPAN_OVERLAY_MAX_CM) {
      // Outer layer the arc was drawn on (dress panels over the hip, strap, double skin): next body re-entry past
      // only the layer's own remaining faces, hugging it (gap from the layer's last face)
      for (let k = i + 1; k < xs.length; k++) {
        const c = xs[k];
        if (c.sense <= 0) return !c.isGarment && c.d - Math.max(xs[k - 1].d, lastFaceBefore(c.d)) <= SPAN_BRIDGE_GAP_CM;
        if (c.d > SPAN_OVERLAY_MAX_CM) return false;
      }
      return false;
    }
    // Far-wall double skin: a re-entered shell that closes again within SPAN_SLIVER_MAX_CM
    const next = xs[i + 1];
    if (next.sense > 0 || next.isGarment || next.d - leave.d > SPAN_BRIDGE_GAP_CM) return false;
    const after = xs[i + 2];
    return Boolean(after && after.sense >= 0 && after.d - next.d <= SPAN_SLIVER_MAX_CM);
  };
  const exitIdx = walkContiguousExit(xs, SPAN_MAX_CM, SPAN_GARMENT_HUG_CM, canBridge, 0);
  return exitIdx >= 0 ? xs[exitIdx].d : null;
}

/**
 * Thickness (cm) of the contiguous body segment the blade enters at `stepPoint`, measured along `cutDir`, or null when
 * the shells along the line are not closed (open / non-watertight geometry: caller keeps the legacy far-wall clamp).
 *
 * Every shell crossing on the cut line is collected (all triangles, not one hit per mesh) and walked inside-out by
 * normal sense with the shared ballistics exit walk (`walkContiguousExit`), so a cut through an arm / leg stops at
 * that limb's far skin instead of running on through the air gap into the torso or the other leg behind it.
 * - Body meshes are walked first (garment texels of mixed meshes count as body: painted stockings / suits cover
 *   real flesh geometry), so a loose garment interpenetrating the far skin does not extend the cut.
 * - Only when the body shells do not close (garment-only shell regions: Qingxiao / Zhezhi / Cantarella) the
 *   clothing shells are walked with them.
 * - The walk starts just outside the arc point, so the entry face (and coincident layers) are counted as entries;
 *   the inner face of an outer layer the arc was drawn through, and garment faces lying on the skin, are not
 *   walls. A thin double-sided sheet keeps both faces (enter + leave), so a closed cloth shell is walked through,
 *   not taken as the far wall.
 * - Slivers between overlapping body shells (an overlay at the entry, a double skin at the far wall) do not end the
 *   segment; a real air gap between two body parts does, however narrow.
 */
function solveSlashBodySpanCm(
  scene: Scene,
  stepPoint: Vector3,
  cutDir: Vector3,
  shellPredicate: (m: AbstractMesh) => boolean
): number | null {
  const raw = collectSurfaceCrossings(
    scene,
    stepPoint.subtract(cutDir.scale(SPAN_PROBE_BACK_CM * SLASH_CM_TO_WORLD)),
    cutDir,
    (SPAN_MAX_CM + 2 + SPAN_PROBE_BACK_CM) * SLASH_CM_TO_WORLD,
    shellPredicate
  );
  // Outer layers whose volume already contains the arc point (entered before it): their inner face is not a wall
  const insideBeforeEntry = new Set<AbstractMesh>();
  const xs: SpanCrossing[] = [];
  for (const c of raw) {
    const dCm = c.d * SLASH_WORLD_TO_CM - SPAN_PROBE_BACK_CM;
    if (dCm < -SPAN_ENTRY_TOL_CM) {
      if (c.sense < 0) insideBeforeEntry.add(c.mesh);
      else if (c.sense > 0) insideBeforeEntry.delete(c.mesh);
      continue;
    }
    const isGarment = (c.mesh.metadata as { meshClass?: string } | null)?.meshClass === 'clothing';
    if (dCm <= SPAN_ENTRY_WINDOW_CM && (isGarment || (c.sense > 0 && insideBeforeEntry.has(c.mesh)))) continue;
    xs.push({
      d: Math.max(0, dCm),
      point: c.point,
      normal: c.normal,
      sense: c.sense,
      isGarment,
      mesh: c.mesh,
    });
  }
  // Touching shells (leave one / enter the next at the same point): entering first keeps the segment contiguous
  for (let i = 0; i + 1 < xs.length; i++) {
    if (xs[i].sense > 0 && xs[i + 1].sense < 0 && xs[i + 1].d - xs[i].d < SPAN_ENTRY_TOL_CM) {
      const t = xs[i];
      xs[i] = xs[i + 1];
      xs[i + 1] = t;
      i++;
    }
  }
  // Inconsistent extra face: a second LEAVE of a mesh the line already left (no re-entry in between) is a stray
  // inner face of a layered panel, not the end of whatever body volume was entered after it
  const meshDepth = new Map<AbstractMesh, number>();
  const consistent = xs.filter((c) => {
    const dep = meshDepth.get(c.mesh);
    if (c.sense < 0) meshDepth.set(c.mesh, (dep ?? 0) + 1);
    else if (c.sense > 0) {
      if (dep === 0) return false;
      if (dep !== undefined) meshDepth.set(c.mesh, dep - 1);
    }
    return true;
  });
  const bodyFaceD = xs.filter((c) => !c.isGarment).map((c) => c.d);
  return (
    walkSpanCrossings(consistent.filter((c) => !c.isGarment), bodyFaceD) ??
    walkSpanCrossings(consistent, xs.map((c) => c.d))
  );
}

/** Pre-computes ALL slash/chop raycasting, tissue traversal, 3-tier bone interactions & report ONCE (zero loop raycasts). */
export function simulateSlash(input: SlashSimulationInput): SlashSimulationResult | null {
  const { scene, organsRig, arcPoints, arcNormals, cameraViewDir, swingForceN, bladePitchRad, preset, slashNumber, characterBounds } = input;
  const n = arcPoints.length;
  if (n < 2 || arcNormals.length !== n || !isFiniteVec3(cameraViewDir)) return null;

  const cleanPoints: Vector3[] = [];
  const cleanNormals: Vector3[] = [];
  for (let i = 0; i < n; i++) {
    if (!isFiniteVec3(arcPoints[i]) || !isFiniteVec3(arcNormals[i])) return null;
    cleanPoints.push(arcPoints[i].clone());
    const nLen = arcNormals[i].length();
    cleanNormals.push(nLen > 1e-6 ? arcNormals[i].scale(1 / nLen) : cameraViewDir.scale(-1).normalize());
  }

  const cumLenCm: number[] = [0];
  for (let i = 1; i < n; i++) cumLenCm.push(cumLenCm[i - 1] + Vector3.Distance(cleanPoints[i - 1], cleanPoints[i]) * SLASH_WORLD_TO_CM);
  const incisionLengthCm = cumLenCm[n - 1];
  if (!Number.isFinite(incisionLengthCm) || incisionLengthCm < 0.5) return null;

  const tangents: Vector3[] = [];
  for (let i = 0; i < n; i++) {
    const diff = cleanPoints[Math.min(n - 1, i + 1)].subtract(cleanPoints[Math.max(0, i - 1)]);
    tangents.push(diff.lengthSquared() > 1e-8 ? diff.normalize() : tangents[i - 1]?.clone() ?? Vector3.Right());
  }

  const cutDir = computeUnifiedCutDirection(cleanPoints, cleanNormals, tangents, cameraViewDir, bladePitchRad);
  if (!cutDir) return null;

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

  // Includes real 3D organMeshes EVEN WHEN layerMask hides them from camera (X-Ray OFF)
  const organPredicate = (mesh: AbstractMesh): boolean => {
    if (!mesh.isEnabled() || mesh.getTotalVertices() <= 0) return false;
    const meta = readMeta(mesh);
    if (meta.isSlashVisual || meta.isStabVisual) return false;
    if (organMeshSet.size > 0) {
      return organMeshSet.has(mesh);
    }
    return Boolean(meta.isOrgan);
  };
  const bodyExitPredicate = (mesh: AbstractMesh): boolean => {
    if (mesh.getTotalVertices() <= 0 || !mesh.isVisible) return false;
    const meta = readMeta(mesh);
    return !meta.isSlashVisual && !meta.isStabVisual && Boolean(meta.isCharacterBody);
  };
  const spanShellPredicate = (mesh: AbstractMesh): boolean => {
    if (!isExitShellMesh(mesh)) return false;
    const meta = readMeta(mesh);
    return !meta.isSlashVisual && !meta.isStabVisual;
  };

  const clampedForceN = Math.max(60, Math.min(1500, Number.isFinite(swingForceN) ? swingForceN : 900));
  const forceFactor = clampedForceN / 320;
  const actualDepthCm: number[] = [];
  const bottomPoints: Vector3[] = [];
  const stepBoneTiers: BoneDamageTier[] = [];
  const boneImpactPoints: BoneImpactPoint[] = [];
  const accumulators = new Map<string, OrganAccumulator>();

  let maxDepthCm = 0;
  let hasMajorVesselOrHeartHit = false;
  let majorVesselStepIndex = -1;
  let deepestMajorVesselDepth = 0;

  for (let i = 0; i < n; i++) {
    const t = cumLenCm[i] / incisionLengthCm;
    const dsCm = i === 0 ? (cumLenCm[1] - cumLenCm[0]) * 0.5 : i === n - 1 ? (cumLenCm[n - 1] - cumLenCm[n - 2]) * 0.5 : (cumLenCm[i + 1] - cumLenCm[i - 1]) * 0.5;
    const grazing = Math.max(0.25, Vector3.Dot(cutDir, cleanNormals[i].scale(-1)));
    const tailProfile = computeTailingProfile(t, preset.woundClass);
    const stepTargetMaxCm = preset.maxBaseCutDepthCm * Math.pow(forceFactor, 0.68) * (0.75 + 0.25 * preset.sharpness) * grazing * tailProfile;

    // Contiguous body segment clamp: the cut ends at the far skin of the limb / torso actually entered
    let bodySpanCm = stepTargetMaxCm + 4;
    const solvedSpanCm = solveSlashBodySpanCm(scene, cleanPoints[i], cutDir, spanShellPredicate);
    const revBodyHits =
      solvedSpanCm === null
        ? multiPickFlesh(scene, new Ray(cleanPoints[i].add(cutDir.scale(0.55)), cutDir.scale(-1), 0.56), bodyExitPredicate)
        : [];
    if (solvedSpanCm !== null) {
      bodySpanCm = Math.min(bodySpanCm, solvedSpanCm);
    } else if (revBodyHits.length > 0) {
      // Open / non-watertight shells: legacy far-side outer body clamp (farthest body surface within 55 cm)
      let maxExitCm = 0;
      for (const bh of revBodyHits) {
        if (bh.hit && Number.isFinite(bh.distance)) {
          const dCm = 55 - bh.distance * SLASH_WORLD_TO_CM;
          if (dCm > 0.6) maxExitCm = Math.max(maxExitCm, dCm);
        }
      }
      if (maxExitCm > 0.8) bodySpanCm = Math.min(bodySpanCm, maxExitCm);
    }

    const maxReachCm = Math.min(stepTargetMaxCm, bodySpanCm);
    let remainingEnergy = Math.max(0.15, maxReachCm * SOFT_TISSUE_RESISTANCE - 0.28 / Math.max(0.5, preset.sharpness));
    const intervals = collectStepIntervals(scene, cleanPoints[i], cutDir, maxReachCm + 1.0, organPredicate);

    let cursorDepthCm = 0;
    let stepWorstBone: BoneDamageTier = 'none';
    const stepHitKeys = new Set<string>();
    const boneStrikePower = preset.massKg * preset.tipWeightFactor * forceFactor * grazing * tailProfile;

    const recordStructure = (info: TissueInfo, depthReachedCm: number, boneTier: BoneDamageTier) => {
      let acc = accumulators.get(info.key);
      if (!acc) {
        acc = { info, maxDepthCm: 0, cutLengthCm: 0, worstBoneDamageTier: 'none', boneImpactSteps: 0 };
        accumulators.set(info.key, acc);
      }
      acc.maxDepthCm = Math.max(acc.maxDepthCm, depthReachedCm);
      if (!stepHitKeys.has(info.key)) { stepHitKeys.add(info.key); acc.cutLengthCm += dsCm; }
      if (BONE_TIER_RANK[boneTier] > BONE_TIER_RANK[acc.worstBoneDamageTier]) acc.worstBoneDamageTier = boneTier;
      if (boneTier !== 'none') acc.boneImpactSteps += 1;
      if (info.organId === 'heart' || info.organId === 'aorta' || info.tissueClass === 'vessel') {
        hasMajorVesselOrHeartHit = true;
        if (depthReachedCm > deepestMajorVesselDepth) { deepestMajorVesselDepth = depthReachedCm; majorVesselStepIndex = i; }
      }
    };

    for (const iv of intervals) {
      if (remainingEnergy <= 0.02 || cursorDepthCm >= maxReachCm) break;
      if (iv.exitCm <= cursorDepthCm) continue;
      const effEntry = Math.max(cursorDepthCm, iv.entryCm);
      if (effEntry > maxReachCm) break;

      if (effEntry > cursorDepthCm) {
        const gapCost = (effEntry - cursorDepthCm) * SOFT_TISSUE_RESISTANCE;
        if (gapCost >= remainingEnergy) { cursorDepthCm += remainingEnergy / SOFT_TISSUE_RESISTANCE; remainingEnergy = 0; break; }
        remainingEnergy -= gapCost;
        cursorDepthCm = effEntry;
      }

      const effThick = Math.max(0.05, Math.min(iv.exitCm, maxReachCm) - effEntry);
      if (iv.info.tissueClass === 'bone' || iv.info.tissueClass === 'cartilage') {
        const isIncisedLight = preset.id === 'box_cutter' || preset.id === 'chef_knife';
        const canFracture = !isIncisedLight && preset.woundClass !== 'incised' && ((iv.info.isThinBone && boneStrikePower >= 1.42) || (!iv.info.isThinBone && boneStrikePower >= 2.65));
        const canKerf = !isIncisedLight && boneStrikePower >= 0.65;

        if (!canKerf && !canFracture) {
          cursorDepthCm = Math.min(maxReachCm, effEntry + 0.1);
          remainingEnergy = 0;
          if (BONE_TIER_RANK.score > BONE_TIER_RANK[stepWorstBone]) stepWorstBone = 'score';
          recordStructure(iv.info, cursorDepthCm, 'score');
          break;
        }
        if (!canFracture) {
          const kerfCm = Math.min(iv.thicknessCm, Math.max(0.5, Math.min(2.0, 0.5 + (boneStrikePower - 0.65) * 0.95)));
          cursorDepthCm = Math.min(maxReachCm, effEntry + kerfCm);
          remainingEnergy = 0;
          if (BONE_TIER_RANK.kerf > BONE_TIER_RANK[stepWorstBone]) stepWorstBone = 'kerf';
          recordStructure(iv.info, cursorDepthCm, 'kerf');
          boneImpactPoints.push({ point: cleanPoints[i].add(cutDir.scale(effEntry * SLASH_CM_TO_WORLD)), tier: 'kerf', organName: iv.info.organName, stepIndex: i });
          break;
        }
        const breachCost = effThick * iv.info.resistancePerCm * 0.52;
        stepWorstBone = 'fracture';
        boneImpactPoints.push({ point: cleanPoints[i].add(cutDir.scale(effEntry * SLASH_CM_TO_WORLD)), tier: 'fracture', organName: iv.info.organName, stepIndex: i });
        if (breachCost >= remainingEnergy) {
          cursorDepthCm = Math.min(maxReachCm, effEntry + Math.min(effThick, Math.max(0.6, remainingEnergy / (iv.info.resistancePerCm * 0.52))));
          remainingEnergy = 0;
          recordStructure(iv.info, cursorDepthCm, 'fracture');
          break;
        }
        remainingEnergy -= breachCost;
        cursorDepthCm = effEntry + effThick;
        recordStructure(iv.info, cursorDepthCm, 'fracture');
      } else {
        const cost = effThick * iv.info.resistancePerCm;
        if (cost >= remainingEnergy) {
          cursorDepthCm = Math.min(maxReachCm, effEntry + remainingEnergy / Math.max(0.25, iv.info.resistancePerCm));
          remainingEnergy = 0;
          recordStructure(iv.info, cursorDepthCm, 'none');
          break;
        }
        remainingEnergy -= cost;
        cursorDepthCm = effEntry + effThick;
        recordStructure(iv.info, cursorDepthCm, 'none');
      }
    }

    if (remainingEnergy > 0.02 && cursorDepthCm < maxReachCm) {
      cursorDepthCm = Math.min(maxReachCm, cursorDepthCm + remainingEnergy / SOFT_TISSUE_RESISTANCE);
    }
    if (preset.id === 'box_cutter') cursorDepthCm = Math.min(cursorDepthCm, 2.2 * Math.pow(forceFactor, 0.35));

    const finalDepthCm = Math.max(0.12, cursorDepthCm);
    actualDepthCm.push(finalDepthCm);
    bottomPoints.push(cleanPoints[i].add(cutDir.scale(finalDepthCm * SLASH_CM_TO_WORLD)));
    stepBoneTiers.push(stepWorstBone);
    if (finalDepthCm > maxDepthCm) maxDepthCm = finalDepthCm;
  }

  const report = evaluateSlashClinicalReport(
    slashNumber, preset, incisionLengthCm, maxDepthCm,
    computeTailingDirectionLabel(cleanPoints[0], cleanPoints[n - 1]),
    clampedForceN, (bladePitchRad * 180) / Math.PI, accumulators,
    hasMajorVesselOrHeartHit, computeRegionalNote(cleanPoints[Math.floor(n * 0.5)], characterBounds)
  );

  return {
    report, preset, arcPoints: cleanPoints, arcNormals: cleanNormals, tangents, cumLenCm, cutDir,
    actualDepthCm, bottomPoints, stepBoneTiers, boneImpactPoints, hasMajorVesselOrHeartHit,
    majorVesselStepIndex, maxDepthCm, incisionLengthCm,
  };
}
