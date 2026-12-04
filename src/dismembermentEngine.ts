import {
  AbstractMesh,
  Color3,
  DynamicTexture,
  Material,
  Matrix,
  Mesh,
  PBRMaterial,
  Plane,
  Quaternion,
  Scene,
  TransformNode,
  Vector3,
  VertexBuffer,
  VertexData,
} from '@babylonjs/core';
import type { BladePresetId } from './scene/bladePresets';
import type { BuiltOrgansRig } from './scene/organBuilder';
import type { SlashWeaponId } from './scene/slashWeapons';

// ============================================================================
// Public Types & Constants
// ============================================================================

export type SeverZoneId =
  | 'left_arm'
  | 'right_arm'
  | 'left_leg'
  | 'right_leg'
  | 'torso_waist'
  | 'neck_head'
  | 'none';

export type SeverableZoneId = Exclude<SeverZoneId, 'none'>;

export type SeverSubRegion =
  | 'upper_arm'
  | 'forearm'
  | 'thigh'
  | 'shin'
  | 'torso_waist'
  | 'neck_head'
  | 'none';

export type SeverWeaponId = SlashWeaponId | BladePresetId;

export interface ModelWorldBounds {
  readonly min: Vector3;
  readonly max: Vector3;
  readonly size?: Vector3;
}

export interface SeverCheckParams {
  readonly weaponId: SeverWeaponId;
  readonly swingForceN: number;
  readonly planePoint: Vector3;
  readonly planeNormal: Vector3;
  readonly modelBounds: ModelWorldBounds;
  /** Optional sweep direction of the blade along the cut arc. */
  readonly slashDirection?: Vector3;
  /**
   * Cutting edge pitch angle in radians (`0` = razor edge squarely aligned with cut plane;
   * `±π/2` = flat-slapping). Takes precedence over `bladePitchDeg` if both are supplied.
   */
  readonly bladePitchRad?: number;
  /** Optional convenience edge pitch angle in degrees (`0` = aligned). */
  readonly bladePitchDeg?: number;
  /**
   * Fraction (`0..1`) of the limb/torso cross-section width traversed by the cut arc.
   * Must be `>= 0.72` to sever cleanly. If omitted, derived automatically from `cutArcPoints`.
   */
  readonly coverageRatio?: number;
  /** Optional surface cut arc points used to estimate `coverageRatio` when not supplied directly. */
  readonly cutArcPoints?: readonly Vector3[];
  /** Optional set/list of zones already severed so duplicate sever checks are rejected cleanly. */
  readonly alreadySeveredZones?: ReadonlySet<SeverableZoneId> | readonly SeverableZoneId[];
}

export interface SeverEligibilityResult {
  readonly eligible: boolean;
  readonly zone: SeverZoneId;
  readonly subRegion: SeverSubRegion;
  readonly reason: string;
  readonly reasonTh: string;
  readonly requiredForceN: number | null;
  readonly actualForceN: number;
  readonly coverageRatio: number;
  readonly edgeAlignmentCos: number;
  readonly normalizedHeight: number;
  readonly planeAlignmentDot: number;
}

export interface ArterialSpurtPoint {
  readonly vesselName: string;
  readonly vesselNameTh: string;
  readonly worldPosition: Vector3;
  readonly outwardNormal: Vector3;
  readonly pressureFactor: number;
  readonly pulseBpmScale: number;
}

export interface SeveredStumpInfo {
  readonly zone: SeverableZoneId;
  readonly subRegion: SeverSubRegion;
  readonly stumpWorldPosition: Vector3;
  readonly stumpOutwardNormal: Vector3;
  readonly arterialSpurtPoints: readonly ArterialSpurtPoint[];
  readonly stumpCapMesh: Mesh;
  readonly detachedWithParent: boolean;
}

export type SeveredPartHitFloorCallback = (worldPos: Vector3, zone: SeverableZoneId) => void;

export interface DismembermentControllerOptions {
  /** Optional character rig node (`subjectRig`) so standing split meshes stay synchronized with breathing/sway. */
  readonly subjectRig?: TransformNode | null;
  /** Floor plane Y height in world units (default `0`, matching ground-normalized characters). */
  readonly floorY?: number;
  /** World units per meter (default `1.0` where `1 scene unit = 1 m = 100 cm`). */
  readonly worldScale?: number;
  /** Optional callback fired once when a severed limb/torso first strikes the floor plane. */
  readonly onSeveredPartHitFloor?: SeveredPartHitFloorCallback | null;
}

export interface SeverExecutionParams {
  readonly weaponId: SeverWeaponId;
  readonly swingForceN: number;
  readonly planePoint: Vector3;
  readonly planeNormal: Vector3;
  readonly slashDirection: Vector3;
  readonly bladePitchRad?: number;
  readonly bladePitchDeg?: number;
  readonly coverageRatio?: number;
  readonly cutArcPoints?: readonly Vector3[];
  /** Optional override for character meshes if `bindCharacter()` was not called beforehand. */
  readonly characterMeshes?: readonly AbstractMesh[];
  /** Optional override for character world bounds if `bindCharacter()` was not called beforehand. */
  readonly modelBounds?: ModelWorldBounds;
  /** Optional override for `organBuilder.ts` rig used for `torso_waist` organ clipping. */
  readonly organsRig?: BuiltOrgansRig | null;
  /** Skip eligibility gate only when caller already verified eligibility (default `false`). */
  readonly bypassEligibilityCheck?: boolean;
}

export interface SeverExecutionResult {
  readonly eligibility: SeverEligibilityResult;
  readonly zone: SeverableZoneId;
  readonly subRegion: SeverSubRegion;
  readonly stumpWorldPosition: Vector3;
  readonly stumpOutwardNormal: Vector3;
  readonly arterialSpurtPoints: readonly ArterialSpurtPoint[];
  readonly severedPartRoot: TransformNode;
  readonly severedPartCenterOfMass: Vector3;
  readonly stumpCapMesh: Mesh;
  readonly severedCapMesh: Mesh;
  readonly cutPlanePoint: Vector3;
  readonly cutPlaneNormal: Vector3;
  readonly clippedOrgans: boolean;
  readonly hiddenOrganMeshes: readonly AbstractMesh[];
  readonly affectedMeshCount: number;
}

// ============================================================================
// Biomechanical & Physics Constants
// ============================================================================

export const MIN_SEVER_COVERAGE_RATIO = 0.50;
export const DEFAULT_GRAVITY_MPS2 = -9.81;
export const MAX_SWING_FORCE_N = 1500;

const MAX_PHYSICS_DT = 0.05;
const FLOOR_RESTITUTION = 0.10;
const PLANE_SPLIT_EPSILON = 1e-5;
const REFERENCE_CHARACTER_HEIGHT_M = 1.62;
const CROSS_SECTION_TEX_SIZE = 256;

const DEFAULT_MIN_EDGE_ALIGN_COS = 0.74; // ~42 deg max pitch deviation
const MACHETE_MIN_EDGE_ALIGN_COS = 0.78; // ~38.7 deg edge alignment for machete
const CHEF_KNIFE_MIN_EDGE_ALIGN_COS = 0.82; // ~34.9 deg strict alignment for light chef knife
const MIN_TORSO_LEG_PLANE_ALIGN = 0.38;
const MIN_ARM_PLANE_ALIGN = 0.42;

export interface WeaponSeverThresholds {
  readonly limbN: number | null;
  readonly neckN: number | null;
  readonly torsoN: number | null;
  readonly minEdgeAlignCos: number;
  readonly maxPitchDeg: number;
}

interface WeaponForceThresholds extends WeaponSeverThresholds {
  readonly disallowReasonEn: string;
  readonly disallowReasonTh: string;
}

const WEAPON_THRESHOLDS: Readonly<Record<SeverWeaponId, WeaponForceThresholds>> = {
  box_cutter: {
    limbN: null,
    neckN: null,
    torsoN: null,
    minEdgeAlignCos: 1.0,
    maxPitchDeg: 0,
    disallowReasonEn: 'Utility box cutter blade is far too thin and short to sever bone or dismember.',
    disallowReasonTh: 'ใบมีดคัตเตอร์บางและสั้นเกินกว่าจะตัดผ่านกระดูกหรือตัดขาดอวัยวะได้',
  },
  pocket_knife: {
    limbN: null,
    neckN: null,
    torsoN: null,
    minEdgeAlignCos: 1.0,
    maxPitchDeg: 0,
    disallowReasonEn: 'Folding pocket knife lacks mass and blade length for dismemberment.',
    disallowReasonTh: 'มีดพับมีน้ำหนักและขนาดใบมีดน้อยเกินกว่าจะตัดขาดแขนขาหรือลำตัวได้',
  },
  ice_pick: {
    limbN: null,
    neckN: null,
    torsoN: null,
    minEdgeAlignCos: 1.0,
    maxPitchDeg: 0,
    disallowReasonEn: 'Cylindrical ice pick has no cutting edge and cannot sever limbs or torso.',
    disallowReasonTh: 'เหล็กแหลมไม่มีคมตัดด้านข้าง จึงไม่สามารถตัดขาดอวัยวะได้',
  },
  chef_knife: {
    limbN: 1250,
    neckN: null,
    torsoN: null,
    minEdgeAlignCos: CHEF_KNIFE_MIN_EDGE_ALIGN_COS,
    maxPitchDeg: 34,
    disallowReasonEn: 'Chef knife can only sever limbs at extreme force (>= 1250 N) and can never bisect a full torso.',
    disallowReasonTh: 'มีดทำครัวสามารถตัดแขน-ขาได้เฉพาะแรงเหวี่ยงสูงสุด (≥ 1250 นิวตัน) และไม่สามารถตัดลำตัวขาดได้',
  },
  dagger: {
    limbN: null,
    neckN: null,
    torsoN: null,
    minEdgeAlignCos: 1.0,
    maxPitchDeg: 0,
    disallowReasonEn: 'Narrow thrusting dagger lacks chopping momentum for dismemberment.',
    disallowReasonTh: 'มีดสั้นปลายแหลมออกแบบมาเพื่อการแทง ไม่มีโมเมนตัมพอสำหรับการตัดขาดอวัยวะ',
  },
  combat_knife: {
    limbN: null,
    neckN: null,
    torsoN: null,
    minEdgeAlignCos: 1.0,
    maxPitchDeg: 0,
    disallowReasonEn: 'Tactical combat knife lacks sufficient blade mass for single-pass dismemberment.',
    disallowReasonTh: 'มีดต่อสู้มีน้ำหนักและช่วงฟันไม่เพียงพอสำหรับการตัดขาดกระดูกในครั้งเดียว',
  },
  machete: {
    limbN: 580,
    neckN: 580,
    torsoN: 900,
    minEdgeAlignCos: MACHETE_MIN_EDGE_ALIGN_COS,
    maxPitchDeg: 38,
    disallowReasonEn: 'Machete requires sufficient swing force and sharp edge alignment to sever bone.',
    disallowReasonTh: 'มีดพร้าต้องใช้แรงฟันและแนวคมที่เหมาะสมเพื่อตัดผ่านกระดูกให้ขาด',
  },
  meat_cleaver: {
    limbN: 550,
    neckN: 550,
    torsoN: 850,
    minEdgeAlignCos: DEFAULT_MIN_EDGE_ALIGN_COS,
    maxPitchDeg: 42,
    disallowReasonEn: 'Meat cleaver requires sufficient downward chop momentum to sever cortical bone.',
    disallowReasonTh: 'มีดปังตอต้องใช้แรงสับเพียงพอจึงจะตัดผ่านกระดูกให้ขาดได้',
  },
  hatchet: {
    limbN: 550,
    neckN: 550,
    torsoN: 850,
    minEdgeAlignCos: DEFAULT_MIN_EDGE_ALIGN_COS,
    maxPitchDeg: 42,
    disallowReasonEn: 'Camp hatchet requires sufficient chop momentum to cleave cleanly through bone.',
    disallowReasonTh: 'ขวานมือต้องใช้แรงสับเพียงพอจึงจะผ่าผ่านกระดูกและข้อต่อให้ขาดได้',
  },
  katana: {
    limbN: 520,
    neckN: 520,
    torsoN: 750,
    minEdgeAlignCos: DEFAULT_MIN_EDGE_ALIGN_COS,
    maxPitchDeg: 42,
    disallowReasonEn: 'Katana requires high-velocity curved draw-cut force to bisect bone cleanly.',
    disallowReasonTh: 'ดาบคาตานะต้องใช้แรงฟันลากความเร็วสูงเพียงพอในการตัดผ่านกระดูกและลำตัว',
  },
};

export function getWeaponSeverThresholds(weaponId: SeverWeaponId): WeaponSeverThresholds {
  const spec = WEAPON_THRESHOLDS[weaponId];
  return {
    limbN: spec.limbN,
    neckN: spec.neckN,
    torsoN: spec.torsoN,
    minEdgeAlignCos: spec.minEdgeAlignCos,
    maxPitchDeg: spec.maxPitchDeg,
  };
}

const EXPECTED_SECTION_WIDTH_M: Readonly<Record<SeverSubRegion, number>> = {
  upper_arm: 0.095,
  forearm: 0.075,
  thigh: 0.145,
  shin: 0.105,
  neck_head: 0.11,
  torso_waist: 0.27,
  none: 0.25,
};

// ============================================================================
// Internal Geometry & Asset Types
// ============================================================================

type CrossSectionProfile = 'single_bone' | 'double_bone' | 'neck_cervical' | 'torso_waist';

interface CrossSectionAssetCache {
  readonly textures: Record<CrossSectionProfile, DynamicTexture>;
  readonly materials: Record<CrossSectionProfile, PBRMaterial>;
}

interface OriginalMeshSnapshot {
  readonly mesh: AbstractMesh;
  readonly wasVisible: boolean;
  readonly wasPickable: boolean;
  readonly originalMaterial: Material | null;
}

interface StandingMeshEntry {
  readonly mesh: Mesh;
  readonly sourceOriginal: AbstractMesh;
}

interface ClipVertex {
  px: number;
  py: number;
  pz: number;
  nx: number;
  ny: number;
  nz: number;
  u: number;
  v: number;
  u2: number;
  v2: number;
  r: number;
  g: number;
  b: number;
  a: number;
  tx: number;
  ty: number;
  tz: number;
  tw: number;
}

interface MeshSideBuilder {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[] | null;
  readonly uvs2: number[] | null;
  readonly colors: number[] | null;
  readonly tangents: number[] | null;
  readonly indices: number[];
  vertexCount: number;
}

interface ActiveStumpRecord {
  readonly zone: SeverableZoneId;
  readonly subRegion: SeverSubRegion;
  readonly stumpWorldPosition: Vector3;
  readonly stumpOutwardNormal: Vector3;
  readonly arterialSpurtPoints: ArterialSpurtPoint[];
  readonly stumpCapMesh: Mesh;
  readonly extraStumpCapMeshes: readonly Mesh[];
  detachedWithParent: boolean;
}

interface SeveredRigidBodyPart {
  readonly zone: SeverableZoneId;
  readonly subRegion: SeverSubRegion;
  readonly root: TransformNode;
  readonly meshes: Mesh[];
  readonly capMesh: Mesh | null;
  readonly velocity: Vector3;
  readonly angularVelocity: Vector3;
  readonly hullPoints: readonly Vector3[];
  readonly inertiaR2: number;
  readonly flatRestHeight: number;
  readonly toppleBiasAxis: Vector3;
  hasHitFloor: boolean;
  hasBodyImpactBlood: boolean;
  settled: boolean;
  settleTimer: number;
}

interface ClippedMaterialRecord {
  readonly material: Material;
  readonly previousClipPlane: Plane | null;
}

interface HiddenOrganSnapshot {
  readonly mesh: AbstractMesh;
  readonly wasVisible: boolean;
}

interface VesselSpec {
  readonly name: string;
  readonly nameTh: string;
  /** Normalized position in cross-section 2D basis (`-1..1` along u and v). */
  readonly uFrac: number;
  readonly vFrac: number;
  readonly pressureFactor: number;
  readonly angleTiltU: number;
  readonly angleTiltV: number;
}

// ============================================================================
// Pure Math & Anatomical Helpers
// ============================================================================

function isFiniteVec3(v: Vector3 | null | undefined): v is Vector3 {
  return (
    v !== null &&
    v !== undefined &&
    Number.isFinite(v.x) &&
    Number.isFinite(v.y) &&
    Number.isFinite(v.z)
  );
}

function clamp01(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return val < 0 ? 0 : val > 1 ? 1 : val;
}

function getBoundsMetrics(bounds: ModelWorldBounds): {
  minY: number;
  maxY: number;
  height: number;
  scale: number;
  centerX: number;
  centerZ: number;
} {
  const minY = Number.isFinite(bounds.min.y) ? bounds.min.y : 0;
  const maxY = Number.isFinite(bounds.max.y) ? bounds.max.y : REFERENCE_CHARACTER_HEIGHT_M;
  const height = Math.max(0.4, maxY - minY);
  const scale = height / REFERENCE_CHARACTER_HEIGHT_M;
  const centerX =
    Number.isFinite(bounds.min.x) && Number.isFinite(bounds.max.x)
      ? (bounds.min.x + bounds.max.x) * 0.5
      : 0;
  const centerZ =
    Number.isFinite(bounds.min.z) && Number.isFinite(bounds.max.z)
      ? (bounds.min.z + bounds.max.z) * 0.5
      : 0;
  return { minY, maxY, height, scale, centerX, centerZ };
}

/**
 * Torso-to-arm X boundary distance (in normalized 1.62m units) as a function of normalized height `y162`.
 * Matches the A/T-pose anatomy in `medicalData.ts` (`+X` = anatomical right, `-X` = anatomical left).
 */
function torsoArmSeparationX162(y162: number): number {
  if (y162 >= 1.24) return 0.118;
  if (y162 <= 1.04) return 0.150;
  const t = (1.24 - y162) / (1.24 - 1.04);
  return 0.118 + t * (0.150 - 0.118);
}

/**
 * Classifies a world-space cut plane anchor against the character's normalized bounds.
 * Babylon LH convention: `+X` = anatomical RIGHT, `-X` = anatomical LEFT, `+Y` = UP.
 */
export function classifyAnatomicalSeverZone(
  planePoint: Vector3,
  modelBounds: ModelWorldBounds
): {
  readonly zone: SeverZoneId;
  readonly subRegion: SeverSubRegion;
  readonly normalizedHeight: number;
} {
  if (!isFiniteVec3(planePoint)) {
    return { zone: 'none', subRegion: 'none', normalizedHeight: 0 };
  }

  const { minY, height, scale, centerX } = getBoundsMetrics(modelBounds);
  const normalizedHeight = (planePoint.y - minY) / height;
  const y162 = normalizedHeight * REFERENCE_CHARACTER_HEIGHT_M;
  const relX162 = (planePoint.x - centerX) / scale;
  const absX162 = Math.abs(relX162);
  const isAnatomicalRight = relX162 >= 0;

  // Outside vertical envelope (above scalp or strictly at foot sole)
  if (y162 > 1.44 || y162 < 0.07) {
    return { zone: 'none', subRegion: 'none', normalizedHeight };
  }

  // Cranium / upper head (above neck): not a clean neck decapitation plane
  if (y162 > 1.40) {
    return { zone: 'none', subRegion: 'none', normalizedHeight };
  }

  // Neck / cervical decapitation zone
  if (y162 >= 1.29 && y162 <= 1.40 && absX162 <= 0.095) {
    return { zone: 'neck_head', subRegion: 'neck_head', normalizedHeight };
  }

  // Arms (handles both T-pose horizontal arms and relaxed A-pose angled arms)
  const armBoundary = torsoArmSeparationX162(y162);
  if (y162 >= 0.68 && y162 <= 1.39 && absX162 > armBoundary) {
    const zone: SeverableZoneId = isAnatomicalRight ? 'right_arm' : 'left_arm';
    const isUpperArm = absX162 <= 0.31 && y162 >= 1.02;
    return {
      zone,
      subRegion: isUpperArm ? 'upper_arm' : 'forearm',
      normalizedHeight,
    };
  }

  // Torso / waist / thoracolumbar bisection zone
  if (y162 >= 0.85 && y162 < 1.29 && absX162 <= 0.165) {
    return { zone: 'torso_waist', subRegion: 'torso_waist', normalizedHeight };
  }

  // Lower extremities (legs below hip crease down to ankle)
  if (y162 >= 0.07 && y162 < 0.85 && absX162 <= 0.24) {
    const zone: SeverableZoneId = isAnatomicalRight ? 'right_leg' : 'left_leg';
    const isThigh = y162 >= 0.48;
    return {
      zone,
      subRegion: isThigh ? 'thigh' : 'shin',
      normalizedHeight,
    };
  }

  return { zone: 'none', subRegion: 'none', normalizedHeight };
}

function estimateCoverageRatioFromArc(
  arcPoints: readonly Vector3[] | undefined,
  planeNormal: Vector3,
  subRegion: SeverSubRegion,
  scale: number
): number {
  if (!arcPoints || arcPoints.length < 2) return 0;

  let arcLen = 0;
  let validCount = 0;
  let firstValid: Vector3 | null = null;
  let lastValid: Vector3 | null = null;

  for (let i = 0; i < arcPoints.length; i++) {
    const pt = arcPoints[i];
    if (!isFiniteVec3(pt)) continue;
    if (firstValid === null) firstValid = pt;
    if (lastValid !== null) {
      const dx = pt.x - lastValid.x;
      const dy = pt.y - lastValid.y;
      const dz = pt.z - lastValid.z;
      const dotN = dx * planeNormal.x + dy * planeNormal.y + dz * planeNormal.z;
      const px = dx - dotN * planeNormal.x;
      const py = dy - dotN * planeNormal.y;
      const pz = dz - dotN * planeNormal.z;
      arcLen += Math.sqrt(px * px + py * py + pz * pz);
    }
    lastValid = pt;
    validCount++;
  }

  if (validCount < 2 || !firstValid || !lastValid) return 0;

  // Compute chord span projected onto the cut plane
  const cdx = lastValid.x - firstValid.x;
  const cdy = lastValid.y - firstValid.y;
  const cdz = lastValid.z - firstValid.z;
  const cDot = cdx * planeNormal.x + cdy * planeNormal.y + cdz * planeNormal.z;
  const cpx = cdx - cDot * planeNormal.x;
  const cpy = cdy - cDot * planeNormal.y;
  const cpz = cdz - cDot * planeNormal.z;
  const chordSpan = Math.sqrt(cpx * cpx + cpy * cpy + cpz * cpz);

  // Blend chord and surface arc length (surface wraps around a cylindrical limb by ~π/2)
  const effectiveSpan = Math.max(chordSpan, arcLen * 0.68);
  const expectedWidth = Math.max(0.04, EXPECTED_SECTION_WIDTH_M[subRegion] * scale);
  return clamp01(effectiveSpan / expectedWidth);
}

function isZoneAlreadySevered(
  zone: SeverableZoneId,
  severed: ReadonlySet<SeverableZoneId> | readonly SeverableZoneId[] | undefined
): boolean {
  if (!severed) return false;
  if (severed instanceof Set || typeof (severed as ReadonlySet<SeverableZoneId>).has === 'function') {
    return (severed as ReadonlySet<SeverableZoneId>).has(zone);
  }
  return (severed as readonly SeverableZoneId[]).includes(zone);
}

/**
 * Evaluates whether a given slash/chop satisfies realistic biomechanical criteria
 * to completely sever a limb, neck, or torso in a single pass.
 */
export function evaluateSeverEligibility(params: SeverCheckParams): SeverEligibilityResult {
  const actualForceN = Number.isFinite(params.swingForceN) ? Math.max(0, params.swingForceN) : 0;
  const { scale } = getBoundsMetrics(params.modelBounds);

  const rawNormal = params.planeNormal;
  if (!isFiniteVec3(params.planePoint) || !isFiniteVec3(rawNormal) || rawNormal.lengthSquared() < 1e-8) {
    return {
      eligible: false,
      zone: 'none',
      subRegion: 'none',
      reason: 'Invalid cut plane point or normal vector.',
      reasonTh: 'ระนาบการฟันไม่ถูกต้องหรือไม่สมบูรณ์',
      requiredForceN: null,
      actualForceN,
      coverageRatio: 0,
      edgeAlignmentCos: 0,
      normalizedHeight: 0,
      planeAlignmentDot: 0,
    };
  }

  const unitNormal = rawNormal.clone().normalize();
  const { zone, subRegion, normalizedHeight } = classifyAnatomicalSeverZone(
    params.planePoint,
    params.modelBounds
  );

  // Compute cutting edge alignment cosine from pitch angle (default 0 = aligned)
  let pitchRad = 0;
  if (params.bladePitchRad !== undefined && Number.isFinite(params.bladePitchRad)) {
    pitchRad = params.bladePitchRad;
  } else if (params.bladePitchDeg !== undefined && Number.isFinite(params.bladePitchDeg)) {
    pitchRad = (params.bladePitchDeg * Math.PI) / 180;
  }
  const edgeAlignmentCos = Math.cos(Math.min(Math.PI * 0.5, Math.abs(pitchRad)));

  // Compute cross-section coverage ratio
  const coverageRatio =
    params.coverageRatio !== undefined && Number.isFinite(params.coverageRatio)
      ? clamp01(params.coverageRatio)
      : estimateCoverageRatioFromArc(params.cutArcPoints, unitNormal, subRegion, scale);

  // Compute plane-to-longitudinal-axis alignment (prevents lengthwise filleting from severing)
  const planeAlignmentDot =
    zone === 'left_arm' || zone === 'right_arm'
      ? Math.hypot(unitNormal.x, unitNormal.y)
      : Math.abs(unitNormal.y);

  if (zone === 'none') {
    return {
      eligible: false,
      zone: 'none',
      subRegion: 'none',
      reason: 'Cut plane does not intersect a severable anatomical limb, neck, or waist zone.',
      reasonTh: 'แนวฟันไม่ได้พาดผ่านตำแหน่งแขน ขา ลำคอ หรือเอวที่สามารถตัดขาดได้',
      requiredForceN: null,
      actualForceN,
      coverageRatio,
      edgeAlignmentCos,
      normalizedHeight,
      planeAlignmentDot,
    };
  }

  if (isZoneAlreadySevered(zone, params.alreadySeveredZones)) {
    return {
      eligible: false,
      zone,
      subRegion,
      reason: `Anatomical zone "${zone}" has already been severed.`,
      reasonTh: 'อวัยวะส่วนนี้ถูกตัดขาดไปแล้ว',
      requiredForceN: null,
      actualForceN,
      coverageRatio,
      edgeAlignmentCos,
      normalizedHeight,
      planeAlignmentDot,
    };
  }

  const spec = WEAPON_THRESHOLDS[params.weaponId];
  if (!spec) {
    return {
      eligible: false,
      zone,
      subRegion,
      reason: `Unrecognized weapon "${String(params.weaponId)}" cannot perform dismemberment.`,
      reasonTh: 'อาวุธชนิดนี้ไม่สามารถใช้ตัดขาดอวัยวะได้',
      requiredForceN: null,
      actualForceN,
      coverageRatio,
      edgeAlignmentCos,
      normalizedHeight,
      planeAlignmentDot,
    };
  }

  const requiredForceN =
    zone === 'torso_waist'
      ? spec.torsoN
      : zone === 'neck_head'
        ? spec.neckN
        : spec.limbN;

  // 1. Weapon capability check (box_cutter, pocket_knife, ice_pick, chef_knife never sever)
  if (requiredForceN === null) {
    return {
      eligible: false,
      zone,
      subRegion,
      reason: spec.disallowReasonEn,
      reasonTh: spec.disallowReasonTh,
      requiredForceN: null,
      actualForceN,
      coverageRatio,
      edgeAlignmentCos,
      normalizedHeight,
      planeAlignmentDot,
    };
  }

  // 2. Cutting edge alignment check (reject flat-slapping)
  if (edgeAlignmentCos < spec.minEdgeAlignCos) {
    return {
      eligible: false,
      zone,
      subRegion,
      reason: `Blade edge alignment too oblique (cos=${edgeAlignmentCos.toFixed(2)} < ${spec.minEdgeAlignCos.toFixed(2)}); flat-slapping deflects off bone.`,
      reasonTh: 'มุมเอียงคมมีดเฉียงเกินไป ทำให้ด้านแบนของใบมีดแฉลบกระดูกและไม่สามารถตัดขาดได้',
      requiredForceN,
      actualForceN,
      coverageRatio,
      edgeAlignmentCos,
      normalizedHeight,
      planeAlignmentDot,
    };
  }

  // 3. Cut plane orientation relative to anatomical limb/torso axis
  const minPlaneAlign =
    zone === 'left_arm' || zone === 'right_arm' ? MIN_ARM_PLANE_ALIGN : MIN_TORSO_LEG_PLANE_ALIGN;
  if (planeAlignmentDot < minPlaneAlign) {
    return {
      eligible: false,
      zone,
      subRegion,
      reason: 'Cut plane runs nearly parallel to the bone axis rather than across the cross-section.',
      reasonTh: 'แนวฟันขนานไปตามความยาวของกระดูก ไม่ได้ฟันขวางภาคตัดขวางของอวัยวะ',
      requiredForceN,
      actualForceN,
      coverageRatio,
      edgeAlignmentCos,
      normalizedHeight,
      planeAlignmentDot,
    };
  }

  // 4. Full cross-section width coverage check
  if (coverageRatio < MIN_SEVER_COVERAGE_RATIO) {
    return {
      eligible: false,
      zone,
      subRegion,
      reason: `Cut coverage (${Math.round(coverageRatio * 100)}%) is below the ${Math.round(MIN_SEVER_COVERAGE_RATIO * 100)}% cross-section width required to sever.`,
      reasonTh: `ระยะแนวฟันครอบคลุมเพียง ${Math.round(coverageRatio * 100)}% ของหน้าตัด (ต้องได้อย่างน้อย ${Math.round(MIN_SEVER_COVERAGE_RATIO * 100)}%)`,
      requiredForceN,
      actualForceN,
      coverageRatio,
      edgeAlignmentCos,
      normalizedHeight,
      planeAlignmentDot,
    };
  }

  // 5. Realistic biomechanical force threshold check
  if (actualForceN < requiredForceN) {
    return {
      eligible: false,
      zone,
      subRegion,
      reason: `Swing force (${Math.round(actualForceN)} N) is below the ${requiredForceN} N biomechanical threshold for ${params.weaponId} on ${zone}.`,
      reasonTh: `แรงฟัน (${Math.round(actualForceN)} N) ยังไม่ถึงเกณฑ์ ${requiredForceN} N สำหรับการตัดผ่านกระดูกบริเวณนี้`,
      requiredForceN,
      actualForceN,
      coverageRatio,
      edgeAlignmentCos,
      normalizedHeight,
      planeAlignmentDot,
    };
  }

  return {
    eligible: true,
    zone,
    subRegion,
    reason: `Clean biomechanical sever eligible on ${zone} (${Math.round(actualForceN)} N >= ${requiredForceN} N).`,
    reasonTh: `แรงฟันและแนวคมเพียงพอสำหรับการตัดขาดบริเวณ ${zone} (${Math.round(actualForceN)} N)`,
    requiredForceN,
    actualForceN,
    coverageRatio,
    edgeAlignmentCos,
    normalizedHeight,
    planeAlignmentDot,
  };
}

// ============================================================================
// Zone Spatial Region & Canonical Sever Normal Helpers
// ============================================================================

/**
 * Anatomical torso-core half-width in normalized 1.62m height coordinates.
 * Cleanly separates the waist/ribcage/pelvis core from A-pose hanging forearms/hands
 * on both `character.glb` and `lynae.glb` without clipping hip/skirt geometry.
 */
function torsoCoreHalfWidth162(y162: number): number {
  if (y162 >= 1.22) return 0.150;
  if (y162 >= 1.02) return 0.180;
  if (y162 >= 0.94) return 0.190;
  if (y162 >= 0.84) return 0.222;
  return 0.235;
}

/**
 * Returns true if a world-space point belongs to an A-pose hanging arm/forearm/hand/sleeve
 * outside the anatomical torso core. During `torso_waist` bisection, these vertices stay
 * 100% attached to the falling upper torso and NEVER get sliced at wrist height.
 */
function isPointInTorsoArmEnvelope(point: Vector3, bounds: ModelWorldBounds): boolean {
  const { minY, height, scale, centerX } = getBoundsMetrics(bounds);
  const y162 = ((point.y - minY) / height) * REFERENCE_CHARACTER_HEIGHT_M;
  if (y162 < 0.60) return false;
  const absX162 = Math.abs((point.x - centerX) / scale);
  return absX162 > torsoCoreHalfWidth162(y162);
}

/**
 * Identifies hair, face, and cranial accessory meshes anatomically anchored solely to the head.
 * During `torso_waist` or `neck_head` severing, these fall intact with the upper body/head
 * instead of being sliced in half and leaving floating hair tips behind the back.
 */
function isHeadOrHairMesh(mesh: AbstractMesh): boolean {
  const meta = mesh.metadata as { surfaceType?: string; layerCategory?: string } | null;
  if (meta?.surfaceType === 'hair' || meta?.layerCategory === 'hair' || meta?.layerCategory === 'face') {
    return true;
  }
  const combined = `${mesh.name} ${mesh.material?.name ?? ''}`.toLowerCase();
  return (
    combined.includes('hair') ||
    combined.includes('bang') ||
    combined.includes('earring') ||
    combined.includes('face') ||
    combined.includes('facial') ||
    combined.includes('eye') ||
    combined.includes('mouth')
  );
}

/**
 * Checks whether a world-space triangle centroid lies strictly inside a limb's
 * anatomical spatial region so arm cuts NEVER slice across the ribcage or hips,
 * and leg cuts NEVER slice across the opposite leg or pelvis/abdomen.
 */
function isPointInZoneRegion(
  point: Vector3,
  zone: SeverableZoneId,
  bounds: ModelWorldBounds,
  cutPlanePoint: Vector3
): boolean {
  if (zone === 'torso_waist' || zone === 'neck_head') {
    return true;
  }

  const { minY, height, scale, centerX } = getBoundsMetrics(bounds);
  const y162 = ((point.y - minY) / height) * REFERENCE_CHARACTER_HEIGHT_M;
  const relX162 = (point.x - centerX) / scale;
  const cutRelX162 = (cutPlanePoint.x - centerX) / scale;

  if (zone === 'right_arm' || zone === 'left_arm') {
    if (y162 < 0.60 || y162 > 1.44) return false;
    const baseBoundary = torsoArmSeparationX162(y162);
    // Allow cuts right near the deltoid while protecting the thoracic cavity (hard floor 0.105)
    const adaptiveBoundary = Math.max(0.105, Math.min(baseBoundary, Math.abs(cutRelX162) - 0.015));
    return zone === 'right_arm' ? relX162 >= adaptiveBoundary : relX162 <= -adaptiveBoundary;
  }

  // Legs: bounded below hip crease and strictly on their anatomical side of the midline
  if (y162 > 0.89 || y162 < -0.05) return false;
  // Exclude low-hanging A-pose forearms/hands outside the thigh envelope
  if (y162 >= 0.65 && Math.abs(relX162) > 0.225) return false;
  return zone === 'right_leg' ? relX162 >= -0.004 : relX162 <= 0.004;
}

/**
 * Computes canonical unit normal pointing TOWARD the severed piece (away from standing stump).
 */
function orientSeveredNormal(
  zone: SeverableZoneId,
  planePoint: Vector3,
  rawNormal: Vector3,
  bounds: ModelWorldBounds
): Vector3 {
  const n = rawNormal.clone().normalize();
  const { minY, scale, centerX, centerZ } = getBoundsMetrics(bounds);

  if (zone === 'torso_waist' || zone === 'neck_head') {
    // Upper torso / head detaches above the cut plane (+Y side)
    if (n.y < 0) n.scaleInPlace(-1);
    return n;
  }

  if (zone === 'left_leg' || zone === 'right_leg') {
    // Distal lower leg detaches below the cut plane (-Y side) while body remains standing
    if (n.y > 0) n.scaleInPlace(-1);
    return n;
  }

  // Arms: distal limb extends outward from shoulder acromion
  const sideSign = zone === 'right_arm' ? 1 : -1;
  const shoulderX = centerX + sideSign * 0.125 * scale;
  const shoulderY = minY + 1.30 * scale;
  const outwardX = planePoint.x - shoulderX;
  const outwardY = planePoint.y - shoulderY;
  const outwardZ = planePoint.z - centerZ;
  const dot = n.x * outwardX + n.y * outwardY + n.z * outwardZ;
  if (Math.abs(dot) > 1e-4) {
    if (dot < 0) n.scaleInPlace(-1);
  } else if (n.x * sideSign < 0) {
    n.scaleInPlace(-1);
  }
  return n;
}

function getCrossSectionProfile(zone: SeverableZoneId, subRegion: SeverSubRegion): CrossSectionProfile {
  if (zone === 'torso_waist') return 'torso_waist';
  if (zone === 'neck_head') return 'neck_cervical';
  if (subRegion === 'forearm' || subRegion === 'shin') return 'double_bone';
  return 'single_bone';
}

function getArterialVesselSpecs(zone: SeverableZoneId, subRegion: SeverSubRegion): readonly VesselSpec[] {
  switch (zone) {
    case 'torso_waist':
      return [
        {
          name: 'Abdominal Aorta',
          nameTh: 'หลอดเลือดแดงใหญ่ช่องท้อง (Abdominal Aorta)',
          uFrac: -0.08,
          vFrac: -0.18,
          pressureFactor: 1.0,
          angleTiltU: -0.08,
          angleTiltV: 0.14,
        },
        {
          name: 'Inferior Vena Cava',
          nameTh: 'หลอดเลือดดำใหญ่ส่วนล่าง (IVC)',
          uFrac: 0.10,
          vFrac: -0.16,
          pressureFactor: 0.72,
          angleTiltU: 0.10,
          angleTiltV: 0.10,
        },
      ];
    case 'neck_head':
      return [
        {
          name: 'Left Common Carotid Artery',
          nameTh: 'หลอดเลือดแดงคาโรติดซ้าย (Left Carotid)',
          uFrac: -0.34,
          vFrac: 0.12,
          pressureFactor: 1.0,
          angleTiltU: -0.16,
          angleTiltV: 0.10,
        },
        {
          name: 'Right Common Carotid Artery',
          nameTh: 'หลอดเลือดแดงคาโรติดขวา (Right Carotid)',
          uFrac: 0.34,
          vFrac: 0.12,
          pressureFactor: 1.0,
          angleTiltU: 0.16,
          angleTiltV: 0.10,
        },
      ];
    case 'left_arm':
    case 'right_arm':
      if (subRegion === 'forearm') {
        return [
          {
            name: 'Radial Artery',
            nameTh: 'หลอดเลือดแดงเรเดียล (Radial Artery)',
            uFrac: 0.34,
            vFrac: 0.24,
            pressureFactor: 0.72,
            angleTiltU: 0.14,
            angleTiltV: 0.12,
          },
          {
            name: 'Ulnar Artery',
            nameTh: 'หลอดเลือดแดงอัลนาร์ (Ulnar Artery)',
            uFrac: -0.32,
            vFrac: 0.20,
            pressureFactor: 0.68,
            angleTiltU: -0.14,
            angleTiltV: 0.10,
          },
        ];
      }
      return [
        {
          name: 'Brachial Artery',
          nameTh: 'หลอดเลือดแดงใหญ่ต้นแขน (Brachial Artery)',
          uFrac: -0.22,
          vFrac: 0.16,
          pressureFactor: 0.86,
          angleTiltU: -0.10,
          angleTiltV: 0.12,
        },
      ];
    case 'left_leg':
    case 'right_leg':
      if (subRegion === 'shin') {
        return [
          {
            name: 'Anterior Tibial Artery',
            nameTh: 'หลอดเลือดแดงหน้าแข้ง (Anterior Tibial)',
            uFrac: 0.14,
            vFrac: 0.28,
            pressureFactor: 0.74,
            angleTiltU: 0.08,
            angleTiltV: 0.14,
          },
          {
            name: 'Posterior Tibial Artery',
            nameTh: 'หลอดเลือดแดงน่อง (Posterior Tibial)',
            uFrac: -0.16,
            vFrac: -0.22,
            pressureFactor: 0.78,
            angleTiltU: -0.10,
            angleTiltV: -0.08,
          },
        ];
      }
      return [
        {
          name: 'Femoral Artery',
          nameTh: 'หลอดเลือดแดงใหญ่ต้นขา (Femoral Artery)',
          uFrac: -0.18,
          vFrac: 0.24,
          pressureFactor: 0.96,
          angleTiltU: -0.12,
          angleTiltV: 0.14,
        },
      ];
  }
}

// ============================================================================
// Procedural <= 256x256 Anatomical Cross-Section Textures & PBR Materials Cache
// ============================================================================

const crossSectionCacheByScene = new WeakMap<Scene, CrossSectionAssetCache>();

function drawBoneCrossSection(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  angleRad: number
): void {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angleRad);

  // Periosteal blood rim
  ctx.beginPath();
  ctx.ellipse(0, 0, rx * 1.14, ry * 1.14, 0, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(72, 10, 14, 0.85)';
  ctx.fill();

  // Dense ivory-white cortical bone ring
  const boneGrad = ctx.createRadialGradient(-rx * 0.15, -ry * 0.15, rx * 0.25, 0, 0, Math.max(rx, ry));
  boneGrad.addColorStop(0.0, '#f3ede0');
  boneGrad.addColorStop(0.68, '#e3d9c3');
  boneGrad.addColorStop(0.92, '#c8baa2');
  boneGrad.addColorStop(1.0, '#9d8876');
  ctx.beginPath();
  ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
  ctx.fillStyle = boneGrad;
  ctx.fill();

  // Cancellous trabecular transition + dark red bone marrow cavity
  const marrowGrad = ctx.createRadialGradient(0, 0, 1, 0, 0, Math.max(rx, ry) * 0.52);
  marrowGrad.addColorStop(0.0, '#46070d');
  marrowGrad.addColorStop(0.62, '#731018');
  marrowGrad.addColorStop(0.88, '#9e322e');
  marrowGrad.addColorStop(1.0, '#ccbca8');
  ctx.beginPath();
  ctx.ellipse(0, 0, rx * 0.50, ry * 0.48, 0, 0, Math.PI * 2);
  ctx.fillStyle = marrowGrad;
  ctx.fill();

  ctx.restore();
}

function drawVesselLumen(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  isArtery: boolean
): void {
  ctx.beginPath();
  ctx.arc(cx, cy, r * 1.28, 0, Math.PI * 2);
  ctx.fillStyle = isArtery ? '#c95c5c' : '#5e2c3e';
  ctx.fill();

  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.78, 0, Math.PI * 2);
  ctx.fillStyle = isArtery ? '#4c0408' : '#25050d';
  ctx.fill();
}

function drawBaseSkinFatMuscle(ctx: CanvasRenderingContext2D, size: number): void {
  const c = size * 0.5;
  const rMax = size * 0.495;

  ctx.clearRect(0, 0, size, size);

  // 1. Thin outer skin / dermis rim
  ctx.beginPath();
  ctx.arc(c, c, rMax, 0, Math.PI * 2);
  ctx.fillStyle = '#dcbba5';
  ctx.fill();

  // 2. Thin pale-yellow subcutaneous fat (adipose) ring
  ctx.beginPath();
  ctx.arc(c, c, rMax * 0.945, 0, Math.PI * 2);
  const fatGrad = ctx.createRadialGradient(c, c, rMax * 0.84, c, c, rMax * 0.945);
  fatGrad.addColorStop(0.0, '#d8b863');
  fatGrad.addColorStop(0.55, '#f0d884');
  fatGrad.addColorStop(1.0, '#d2ae5e');
  ctx.fillStyle = fatGrad;
  ctx.fill();

  // Subtle adipose lobule highlights along fat ring
  for (let i = 0; i < 48; i++) {
    const a = (i / 48) * Math.PI * 2;
    const rr = rMax * (0.895 + ((i * 17) % 10) * 0.003);
    ctx.beginPath();
    ctx.arc(c + Math.cos(a) * rr, c + Math.sin(a) * rr, 2.0, 0, Math.PI * 2);
    ctx.fillStyle = i % 2 === 0 ? 'rgba(255, 240, 174, 0.55)' : 'rgba(176, 118, 42, 0.36)';
    ctx.fill();
  }

  // 3. Thin fascia border transitioning into dark crimson abdominal/limb wall muscle
  ctx.beginPath();
  ctx.arc(c, c, rMax * 0.855, 0, Math.PI * 2);
  ctx.fillStyle = '#7e2a2d';
  ctx.fill();

  // Rich wet dark-crimson striated wall muscle
  const muscleGrad = ctx.createRadialGradient(c - 6, c - 6, rMax * 0.12, c, c, rMax * 0.84);
  muscleGrad.addColorStop(0.0, '#690c12');
  muscleGrad.addColorStop(0.58, '#53070c');
  muscleGrad.addColorStop(0.86, '#3e0508');
  muscleGrad.addColorStop(1.0, '#2c0306');
  ctx.beginPath();
  ctx.arc(c, c, rMax * 0.84, 0, Math.PI * 2);
  ctx.fillStyle = muscleGrad;
  ctx.fill();

  // Muscle fascicle bundles & delicate pale perimysium septa
  ctx.save();
  ctx.beginPath();
  ctx.arc(c, c, rMax * 0.83, 0, Math.PI * 2);
  ctx.clip();

  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2 + 0.14;
    const dist = rMax * (0.42 + ((i * 7) % 5) * 0.065);
    const bx = c + Math.cos(a) * dist;
    const by = c + Math.sin(a) * dist;
    ctx.beginPath();
    ctx.ellipse(bx, by, 17 + (i % 3) * 4, 10 + (i % 4) * 3, a, 0, Math.PI * 2);
    ctx.fillStyle = i % 2 === 0 ? 'rgba(116, 15, 22, 0.45)' : 'rgba(42, 4, 8, 0.52)';
    ctx.fill();
    ctx.lineWidth = 1.0;
    ctx.strokeStyle = 'rgba(218, 168, 158, 0.22)';
    ctx.stroke();
  }

  // Radial intermuscular septa lines
  ctx.strokeStyle = 'rgba(220, 174, 166, 0.24)';
  ctx.lineWidth = 1.3;
  for (let s = 0; s < 6; s++) {
    const ang = (s / 6) * Math.PI * 2 + 0.28;
    ctx.beginPath();
    ctx.moveTo(c, c);
    ctx.quadraticCurveTo(
      c + Math.cos(ang + 0.22) * rMax * 0.44,
      c + Math.sin(ang + 0.22) * rMax * 0.44,
      c + Math.cos(ang) * rMax * 0.83,
      c + Math.sin(ang) * rMax * 0.83
    );
    ctx.stroke();
  }

  ctx.restore();
}

function buildCrossSectionTexture(scene: Scene, profile: CrossSectionProfile): DynamicTexture {
  const size = CROSS_SECTION_TEX_SIZE;
  const tex = new DynamicTexture(
    `dismember_cap_tex_${profile}`,
    { width: size, height: size },
    scene,
    true
  );
  const ctx = tex.getContext() as unknown as CanvasRenderingContext2D;
  const c = size * 0.5;
  const rMax = size * 0.495;

  drawBaseSkinFatMuscle(ctx, size);

  if (profile === 'single_bone') {
    // Upper arm (humerus) / thigh (femur): single prominent cortical bone + marrow + main neurovascular bundle
    drawBoneCrossSection(ctx, c + 6, c - 4, 24, 21, 0.18);
    drawVesselLumen(ctx, c - 26, c + 18, 6.2, true);
    drawVesselLumen(ctx, c - 14, c + 26, 5.4, false);
  } else if (profile === 'double_bone') {
    // Forearm (radius + ulna) / shin (tibia + fibula): two cortical bones + interosseous membrane
    ctx.strokeStyle = 'rgba(224, 206, 188, 0.52)';
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(c - 26, c - 2);
    ctx.lineTo(c + 28, c + 4);
    ctx.stroke();

    drawBoneCrossSection(ctx, c - 28, c - 3, 18, 15, -0.2);
    drawBoneCrossSection(ctx, c + 28, c + 5, 14, 12, 0.25);
    drawVesselLumen(ctx, c + 30, c + 30, 4.8, true);
    drawVesselLumen(ctx, c - 30, c + 26, 4.6, true);
  } else if (profile === 'neck_cervical') {
    // Posterior cervical vertebra + spinal cord canal
    drawBoneCrossSection(ctx, c, c - 28, 22, 18, 0);
    ctx.beginPath();
    ctx.ellipse(c, c - 42, 10, 7, 0, 0, Math.PI * 2);
    ctx.fillStyle = '#ddd2be';
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(c, c - 42, 6, 4.5, 0, 0, Math.PI * 2);
    ctx.fillStyle = '#d6c6b8'; // spinal cord
    ctx.fill();

    // Anterior trachea cartilage C-ring + hollow dark airway lumen
    ctx.beginPath();
    ctx.arc(c, c + 30, 17, 0, Math.PI * 2);
    ctx.fillStyle = '#d8d0c4';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(c, c + 30, 12.5, 0, Math.PI * 2);
    ctx.fillStyle = '#1d0509';
    ctx.fill();

    // Esophagus collapsed lumen behind trachea
    ctx.beginPath();
    ctx.ellipse(c, c + 6, 12, 4.5, 0, 0, Math.PI * 2);
    ctx.fillStyle = '#6b2028';
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(c, c + 6, 8, 2.0, 0, 0, Math.PI * 2);
    ctx.fillStyle = '#240609';
    ctx.fill();

    // Bilateral carotid arteries & internal jugular veins
    drawVesselLumen(ctx, c - 38, c + 12, 6.2, true);
    drawVesselLumen(ctx, c + 38, c + 12, 6.2, true);
    drawVesselLumen(ctx, c - 49, c + 4, 7.2, false);
    drawVesselLumen(ctx, c + 49, c + 4, 7.2, false);
  } else {
    // torso_waist: crisp layered anatomical cross-section
    // Outer skin rim -> thin pale-yellow subcutaneous fat -> dark crimson abdominal wall muscle ->
    // deep shadowed abdominal cavity center + pale off-white posterior vertebra/spine + dark aortic lumen.

    // Subtle rectus abdominis / oblique muscle bands inside abdominal wall
    ctx.strokeStyle = 'rgba(218, 178, 168, 0.28)';
    ctx.lineWidth = 2.0;
    ctx.beginPath();
    ctx.ellipse(c, c + 4, rMax * 0.72, rMax * 0.65, 0, 0, Math.PI * 2);
    ctx.stroke();

    // Deep shadowed abdominal cavity center (dark abyssal crimson-black creates genuine depth)
    const cavGrad = ctx.createRadialGradient(c, c + 16, 6, c, c + 14, rMax * 0.64);
    cavGrad.addColorStop(0.0, '#120103');
    cavGrad.addColorStop(0.52, '#1d0205');
    cavGrad.addColorStop(0.84, '#320408');
    cavGrad.addColorStop(1.0, '#4a070c');
    ctx.beginPath();
    ctx.ellipse(c, c + 12, rMax * 0.63, rMax * 0.56, 0, 0, Math.PI * 2);
    ctx.fillStyle = cavGrad;
    ctx.fill();

    // Faint recessed dark peritoneal visceral rim shadows around cavity perimeter (never muddy brown!)
    const rimFolds: readonly [number, number, number, number][] = [
      [c - 30, c + 24, 17, 11],
      [c + 4, c + 34, 20, 12],
      [c + 34, c + 16, 18, 13],
      [c - 26, c - 2, 15, 10],
    ];
    for (const [bx, by, brx, bry] of rimFolds) {
      ctx.beginPath();
      ctx.ellipse(bx, by, brx, bry, 0.22, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(76, 12, 18, 0.55)';
      ctx.fill();
      ctx.beginPath();
      ctx.ellipse(bx, by, brx * 0.62, bry * 0.54, 0.22, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(18, 2, 4, 0.85)';
      ctx.fill();
    }

    // Fine pale mesenteric fat threads along recessed cavity wall
    ctx.strokeStyle = 'rgba(232, 204, 122, 0.34)';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(c - 26, c + 14);
    ctx.quadraticCurveTo(c, c + 26, c + 28, c + 18);
    ctx.stroke();

    // Pale off-white posterior lumbar vertebra / spine (cortical body + spinous process + dark canal)
    ctx.beginPath();
    ctx.ellipse(c, c - 44, 27, 20, 0, 0, Math.PI * 2);
    ctx.fillStyle = '#efe7d6';
    ctx.fill();
    drawBoneCrossSection(ctx, c, c - 44, 24, 17.5, 0);
    // Spinous & transverse processes
    ctx.beginPath();
    ctx.ellipse(c, c - 66, 7.5, 12, 0, 0, Math.PI * 2);
    ctx.fillStyle = '#ece3d0';
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(c - 28, c - 52, 9, 5, -0.35, 0, Math.PI * 2);
    ctx.fillStyle = '#e6dcc7';
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(c + 28, c - 52, 9, 5, 0.35, 0, Math.PI * 2);
    ctx.fillStyle = '#e6dcc7';
    ctx.fill();
    // Dark spinal canal / cord lumen
    ctx.beginPath();
    ctx.ellipse(c, c - 58, 7.0, 5.2, 0, 0, Math.PI * 2);
    ctx.fillStyle = '#240407';
    ctx.fill();

    // Lateral lower costal / rib cross-section stubs embedded inside outer wall
    drawBoneCrossSection(ctx, c - 84, c - 14, 7.0, 10.5, 0.2);
    drawBoneCrossSection(ctx, c + 84, c - 14, 7.0, 10.5, -0.2);

    // Distinct thick-walled abdominal aortic lumen (left-anterior to spine) & IVC lumen (right-anterior)
    ctx.beginPath();
    ctx.arc(c - 11, c - 20, 10.5, 0, Math.PI * 2);
    ctx.fillStyle = '#a84448';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(c - 11, c - 20, 7.2, 0, Math.PI * 2);
    ctx.fillStyle = '#140103';
    ctx.fill();
    drawVesselLumen(ctx, c + 12, c - 18, 7.8, false);
  }

  // Glossy dark arterial blood glaze across the cut plane (keeps center dark & crisp)
  const sheen = ctx.createRadialGradient(c - 14, c - 12, 6, c, c, rMax * 0.90);
  sheen.addColorStop(0.0, 'rgba(92, 6, 10, 0.14)');
  sheen.addColorStop(0.68, 'rgba(56, 3, 6, 0.16)');
  sheen.addColorStop(1.0, 'rgba(32, 2, 4, 0.24)');
  ctx.beginPath();
  ctx.arc(c, c, rMax * 0.93, 0, Math.PI * 2);
  ctx.fillStyle = sheen;
  ctx.fill();

  tex.hasAlpha = false;
  tex.update(false);
  return tex;
}

function buildCrossSectionMaterial(
  scene: Scene,
  profile: CrossSectionProfile,
  texture: DynamicTexture
): PBRMaterial {
  const mat = new PBRMaterial(`dismember_cap_mat_${profile}`, scene);
  mat.albedoTexture = texture;
  mat.albedoColor = Color3.White();
  mat.emissiveColor = Color3.Black();
  mat.metallic = 0.0;
  mat.roughness = 0.20;
  mat.clearCoat.isEnabled = true;
  mat.clearCoat.intensity = 0.92;
  mat.clearCoat.roughness = 0.07;
  mat.clearCoat.indexOfRefraction = 1.48;
  mat.backFaceCulling = false;
  mat.environmentIntensity = 0.85;
  return mat;
}

function getCrossSectionAssets(scene: Scene): CrossSectionAssetCache {
  const existing = crossSectionCacheByScene.get(scene);
  if (existing) return existing;

  const profiles: readonly CrossSectionProfile[] = [
    'single_bone',
    'double_bone',
    'neck_cervical',
    'torso_waist',
  ];
  const textures = {} as Record<CrossSectionProfile, DynamicTexture>;
  const materials = {} as Record<CrossSectionProfile, PBRMaterial>;

  for (const profile of profiles) {
    const tex = buildCrossSectionTexture(scene, profile);
    textures[profile] = tex;
    materials[profile] = buildCrossSectionMaterial(scene, profile, tex);
  }

  const cache: CrossSectionAssetCache = { textures, materials };
  crossSectionCacheByScene.set(scene, cache);

  scene.onDisposeObservable.addOnce(() => {
    for (const profile of profiles) {
      materials[profile].albedoTexture = null;
      materials[profile].emissiveTexture = null;
      materials[profile].dispose(false, false);
      textures[profile].dispose();
    }
    crossSectionCacheByScene.delete(scene);
  });

  return cache;
}

// ============================================================================
// Non-Destructive World-Space Vertex Extraction & Triangle-Plane Splitting
// ============================================================================

function createSideBuilder(
  hasUv: boolean,
  hasUv2: boolean,
  hasColor: boolean,
  hasTangent: boolean
): MeshSideBuilder {
  return {
    positions: [],
    normals: [],
    uvs: hasUv ? [] : null,
    uvs2: hasUv2 ? [] : null,
    colors: hasColor ? [] : null,
    tangents: hasTangent ? [] : null,
    indices: [],
    vertexCount: 0,
  };
}

function pushClipVertex(builder: MeshSideBuilder, v: ClipVertex): number {
  const idx = builder.vertexCount++;
  builder.positions.push(v.px, v.py, v.pz);
  builder.normals.push(v.nx, v.ny, v.nz);
  if (builder.uvs) builder.uvs.push(v.u, v.v);
  if (builder.uvs2) builder.uvs2.push(v.u2, v.v2);
  if (builder.colors) builder.colors.push(v.r, v.g, v.b, v.a);
  if (builder.tangents) builder.tangents.push(v.tx, v.ty, v.tz, v.tw);
  return idx;
}

function pushTriangleChecked(
  builder: MeshSideBuilder,
  a: ClipVertex,
  b: ClipVertex,
  c: ClipVertex
): void {
  const e1x = b.px - a.px;
  const e1y = b.py - a.py;
  const e1z = b.pz - a.pz;
  const e2x = c.px - a.px;
  const e2y = c.py - a.py;
  const e2z = c.pz - a.pz;
  const cx = e1y * e2z - e1z * e2y;
  const cy = e1z * e2x - e1x * e2z;
  const cz = e1x * e2y - e1y * e2x;
  const areaSq = cx * cx + cy * cy + cz * cz;
  if (!Number.isFinite(areaSq) || areaSq < 1e-14) return;
  const i0 = pushClipVertex(builder, a);
  const i1 = pushClipVertex(builder, b);
  const i2 = pushClipVertex(builder, c);
  builder.indices.push(i0, i1, i2);
}

function appendUniquePolyVertex(poly: ClipVertex[], v: ClipVertex): void {
  if (poly.length > 0) {
    const prev = poly[poly.length - 1];
    const dx = v.px - prev.px;
    const dy = v.py - prev.py;
    const dz = v.pz - prev.pz;
    if (dx * dx + dy * dy + dz * dz < 1e-12) return;
  }
  poly.push(v);
}

function emitPolygonToBuilder(builder: MeshSideBuilder, poly: readonly ClipVertex[]): void {
  let len = poly.length;
  if (len >= 3) {
    const first = poly[0];
    const last = poly[len - 1];
    const dx = last.px - first.px;
    const dy = last.py - first.py;
    const dz = last.pz - first.pz;
    if (dx * dx + dy * dy + dz * dz < 1e-12) {
      len--;
    }
  }
  if (len < 3) return;
  for (let i = 2; i < len; i++) {
    pushTriangleChecked(builder, poly[0], poly[i - 1], poly[i]);
  }
}

function lerpClipVertex(a: ClipVertex, b: ClipVertex, t: number): ClipVertex {
  const oneMinusT = 1 - t;
  let nx = a.nx * oneMinusT + b.nx * t;
  let ny = a.ny * oneMinusT + b.ny * t;
  let nz = a.nz * oneMinusT + b.nz * t;
  const nLen = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (nLen > 1e-6) {
    const inv = 1 / nLen;
    nx *= inv;
    ny *= inv;
    nz *= inv;
  } else {
    nx = a.nx;
    ny = a.ny;
    nz = a.nz;
  }

  let tx = a.tx * oneMinusT + b.tx * t;
  let ty = a.ty * oneMinusT + b.ty * t;
  let tz = a.tz * oneMinusT + b.tz * t;
  const tLen = Math.sqrt(tx * tx + ty * ty + tz * tz);
  if (tLen > 1e-6) {
    const inv = 1 / tLen;
    tx *= inv;
    ty *= inv;
    tz *= inv;
  }

  return {
    px: a.px * oneMinusT + b.px * t,
    py: a.py * oneMinusT + b.py * t,
    pz: a.pz * oneMinusT + b.pz * t,
    nx,
    ny,
    nz,
    u: a.u * oneMinusT + b.u * t,
    v: a.v * oneMinusT + b.v * t,
    u2: a.u2 * oneMinusT + b.u2 * t,
    v2: a.v2 * oneMinusT + b.v2 * t,
    r: a.r * oneMinusT + b.r * t,
    g: a.g * oneMinusT + b.g * t,
    b: a.b * oneMinusT + b.b * t,
    a: a.a * oneMinusT + b.a * t,
    tx,
    ty,
    tz,
    tw: a.tw,
  };
}

/**
 * Clips a triangle `(v0, v1, v2)` against the plane `dot(normal, p - planePoint) = 0`
 * using exact Sutherland-Hodgman edge interpolation, emitting both half-spaces in original
 * winding order and collecting exact plane intersection points for the cross-section cap.
 */
function clipTriangleAcrossPlane(
  v0: ClipVertex,
  v1: ClipVertex,
  v2: ClipVertex,
  d0: number,
  d1: number,
  d2: number,
  standingBuilder: MeshSideBuilder,
  severedBuilder: MeshSideBuilder,
  capBoundaryOut: Vector3[]
): void {
  const verts: readonly [ClipVertex, ClipVertex, ClipVertex] = [v0, v1, v2];
  const dists: readonly [number, number, number] = [d0, d1, d2];

  const standingPoly: ClipVertex[] = [];
  const severedPoly: ClipVertex[] = [];

  for (let i = 0; i < 3; i++) {
    const next = (i + 1) % 3;
    const va = verts[i];
    const vb = verts[next];
    const da = dists[i];
    const db = dists[next];

    const aStanding = da <= PLANE_SPLIT_EPSILON;
    const aSevered = da >= -PLANE_SPLIT_EPSILON;

    if (aStanding) appendUniquePolyVertex(standingPoly, va);
    if (aSevered) appendUniquePolyVertex(severedPoly, va);

    // Record vertices that lie directly on the cut plane
    if (Math.abs(da) <= PLANE_SPLIT_EPSILON) {
      capBoundaryOut.push(new Vector3(va.px, va.py, va.pz));
    }

    // Strict sign crossing along edge va -> vb
    if ((da < -PLANE_SPLIT_EPSILON && db > PLANE_SPLIT_EPSILON) || (da > PLANE_SPLIT_EPSILON && db < -PLANE_SPLIT_EPSILON)) {
      const denom = da - db;
      const t = Math.abs(denom) > 1e-10 ? clamp01(da / denom) : 0.5;
      const inter = lerpClipVertex(va, vb, t);
      appendUniquePolyVertex(standingPoly, inter);
      appendUniquePolyVertex(severedPoly, inter);
      capBoundaryOut.push(new Vector3(inter.px, inter.py, inter.pz));
    }
  }

  emitPolygonToBuilder(standingBuilder, standingPoly);
  emitPolygonToBuilder(severedBuilder, severedPoly);
}

/**
 * Evaluates Linear Blend Skinning (if the mesh has an active skeleton) and transforms
 * vertices cleanly into world space WITHOUT mutating the source mesh or its shared VertexBuffers.
 */
function buildWorldClipVertex(
  vi: number,
  posData: ArrayLike<number>,
  normData: ArrayLike<number> | null,
  uvData: ArrayLike<number> | null,
  uv2Data: ArrayLike<number> | null,
  colorData: ArrayLike<number> | null,
  tanData: ArrayLike<number> | null,
  boneMatrices: Float32Array | null,
  matIdxData: ArrayLike<number> | null,
  matWtData: ArrayLike<number> | null,
  matIdxExtraData: ArrayLike<number> | null,
  matWtExtraData: ArrayLike<number> | null,
  worldMatArr: Readonly<Float32Array | ArrayLike<number>>,
  normMatArr: Readonly<Float32Array | ArrayLike<number>>
): ClipVertex {
  const p3 = vi * 3;
  let lx = posData[p3];
  let ly = posData[p3 + 1];
  let lz = posData[p3 + 2];

  let lnx = normData ? normData[p3] : 0;
  let lny = normData ? normData[p3 + 1] : 1;
  let lnz = normData ? normData[p3 + 2] : 0;

  // Optional CPU Linear Blend Skinning (4 or 8 bone influences)
  if (boneMatrices && matIdxData && matWtData) {
    const i4 = vi * 4;
    let sx = 0;
    let sy = 0;
    let sz = 0;
    let snx = 0;
    let sny = 0;
    let snz = 0;
    let totalWeight = 0;

    for (let k = 0; k < 4; k++) {
      const w = matWtData[i4 + k];
      if (w <= 1e-6) continue;
      const boneIdx = Math.round(matIdxData[i4 + k]);
      const mOff = boneIdx * 16;
      if (mOff < 0 || mOff + 15 >= boneMatrices.length) continue;

      sx += w * (lx * boneMatrices[mOff] + ly * boneMatrices[mOff + 4] + lz * boneMatrices[mOff + 8] + boneMatrices[mOff + 12]);
      sy += w * (lx * boneMatrices[mOff + 1] + ly * boneMatrices[mOff + 5] + lz * boneMatrices[mOff + 9] + boneMatrices[mOff + 13]);
      sz += w * (lx * boneMatrices[mOff + 2] + ly * boneMatrices[mOff + 6] + lz * boneMatrices[mOff + 10] + boneMatrices[mOff + 14]);

      snx += w * (lnx * boneMatrices[mOff] + lny * boneMatrices[mOff + 4] + lnz * boneMatrices[mOff + 8]);
      sny += w * (lnx * boneMatrices[mOff + 1] + lny * boneMatrices[mOff + 5] + lnz * boneMatrices[mOff + 9]);
      snz += w * (lnx * boneMatrices[mOff + 2] + lny * boneMatrices[mOff + 6] + lnz * boneMatrices[mOff + 10]);
      totalWeight += w;
    }

    if (matIdxExtraData && matWtExtraData) {
      for (let k = 0; k < 4; k++) {
        const w = matWtExtraData[i4 + k];
        if (w <= 1e-6) continue;
        const boneIdx = Math.round(matIdxExtraData[i4 + k]);
        const mOff = boneIdx * 16;
        if (mOff < 0 || mOff + 15 >= boneMatrices.length) continue;

        sx += w * (lx * boneMatrices[mOff] + ly * boneMatrices[mOff + 4] + lz * boneMatrices[mOff + 8] + boneMatrices[mOff + 12]);
        sy += w * (lx * boneMatrices[mOff + 1] + ly * boneMatrices[mOff + 5] + lz * boneMatrices[mOff + 9] + boneMatrices[mOff + 13]);
        sz += w * (lx * boneMatrices[mOff + 2] + ly * boneMatrices[mOff + 6] + lz * boneMatrices[mOff + 10] + boneMatrices[mOff + 14]);

        snx += w * (lnx * boneMatrices[mOff] + lny * boneMatrices[mOff + 4] + lnz * boneMatrices[mOff + 8]);
        sny += w * (lnx * boneMatrices[mOff + 1] + lny * boneMatrices[mOff + 5] + lnz * boneMatrices[mOff + 9]);
        snz += w * (lnx * boneMatrices[mOff + 2] + lny * boneMatrices[mOff + 6] + lnz * boneMatrices[mOff + 10]);
        totalWeight += w;
      }
    }

    if (totalWeight > 1e-4) {
      const invW = 1 / totalWeight;
      lx = sx * invW;
      ly = sy * invW;
      lz = sz * invW;
      lnx = snx * invW;
      lny = sny * invW;
      lnz = snz * invW;
    }
  }

  // Transform position into world space (Babylon row-vector convention: p * M)
  const px = lx * worldMatArr[0] + ly * worldMatArr[4] + lz * worldMatArr[8] + worldMatArr[12];
  const py = lx * worldMatArr[1] + ly * worldMatArr[5] + lz * worldMatArr[9] + worldMatArr[13];
  const pz = lx * worldMatArr[2] + ly * worldMatArr[6] + lz * worldMatArr[10] + worldMatArr[14];

  // Transform normal by inverse-transpose upper-3x3 normal matrix
  let nx = lnx * normMatArr[0] + lny * normMatArr[4] + lnz * normMatArr[8];
  let ny = lnx * normMatArr[1] + lny * normMatArr[5] + lnz * normMatArr[9];
  let nz = lnx * normMatArr[2] + lny * normMatArr[6] + lnz * normMatArr[10];
  const nLen = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (nLen > 1e-6) {
    const inv = 1 / nLen;
    nx *= inv;
    ny *= inv;
    nz *= inv;
  } else {
    nx = 0;
    ny = 1;
    nz = 0;
  }

  let tx = 1;
  let ty = 0;
  let tz = 0;
  let tw = 1;
  if (tanData) {
    const t4 = vi * 4;
    const ltx = tanData[t4];
    const lty = tanData[t4 + 1];
    const ltz = tanData[t4 + 2];
    tw = tanData[t4 + 3];
    tx = ltx * worldMatArr[0] + lty * worldMatArr[4] + ltz * worldMatArr[8];
    ty = ltx * worldMatArr[1] + lty * worldMatArr[5] + ltz * worldMatArr[9];
    tz = ltx * worldMatArr[2] + lty * worldMatArr[6] + ltz * worldMatArr[10];
    const tLen = Math.sqrt(tx * tx + ty * ty + tz * tz);
    if (tLen > 1e-6) {
      const inv = 1 / tLen;
      tx *= inv;
      ty *= inv;
      tz *= inv;
    }
  }

  const uv2Idx = vi * 2;
  const col4Idx = vi * 4;
  return {
    px,
    py,
    pz,
    nx,
    ny,
    nz,
    u: uvData ? uvData[uv2Idx] : 0,
    v: uvData ? uvData[uv2Idx + 1] : 0,
    u2: uv2Data ? uv2Data[uv2Idx] : 0,
    v2: uv2Data ? uv2Data[uv2Idx + 1] : 0,
    r: colorData ? colorData[col4Idx] : 1,
    g: colorData ? colorData[col4Idx + 1] : 1,
    b: colorData ? colorData[col4Idx + 2] : 1,
    a: colorData ? colorData[col4Idx + 3] : 1,
    tx,
    ty,
    tz,
    tw,
  };
}

function copyTriangleFromBuilder(
  src: MeshSideBuilder,
  triIndex: number,
  dst: MeshSideBuilder
): void {
  const b = triIndex * 3;
  const i0 = src.indices[b];
  const i1 = src.indices[b + 1];
  const i2 = src.indices[b + 2];
  const triVerts: readonly [number, number, number] = [i0, i1, i2];
  const outIdx: [number, number, number] = [0, 0, 0];

  for (let k = 0; k < 3; k++) {
    const vi = triVerts[k];
    const newVi = dst.vertexCount++;
    outIdx[k] = newVi;
    const p3 = vi * 3;
    dst.positions.push(src.positions[p3], src.positions[p3 + 1], src.positions[p3 + 2]);
    dst.normals.push(src.normals[p3], src.normals[p3 + 1], src.normals[p3 + 2]);
    if (dst.uvs && src.uvs) {
      const u2 = vi * 2;
      dst.uvs.push(src.uvs[u2], src.uvs[u2 + 1]);
    }
    if (dst.uvs2 && src.uvs2) {
      const u2 = vi * 2;
      dst.uvs2.push(src.uvs2[u2], src.uvs2[u2 + 1]);
    }
    if (dst.colors && src.colors) {
      const c4 = vi * 4;
      dst.colors.push(src.colors[c4], src.colors[c4 + 1], src.colors[c4 + 2], src.colors[c4 + 3]);
    }
    if (dst.tangents && src.tangents) {
      const t4 = vi * 4;
      dst.tangents.push(
        src.tangents[t4],
        src.tangents[t4 + 1],
        src.tangents[t4 + 2],
        src.tangents[t4 + 3]
      );
    }
  }

  dst.indices.push(outIdx[0], outIdx[1], outIdx[2]);
}

/**
 * Connected-component gravity detachment pass on `standingBuilder`.
 * Groups triangles via quantized 3D spatial vertex welding (2 mm grid, handles UV seams)
 * and ensures ONLY geometry physically anchored to the standing lower body/pelvis/legs/feet
 * (or proximal torso for limb cuts) remains standing. Any floating detached hand/forearm/hair
 * island is transferred to `severedBuilder` or spawned as its own independent falling piece.
 */
function reclaimFloatingStandingComponents(
  standingBuilder: MeshSideBuilder,
  severedBuilder: MeshSideBuilder,
  zone: SeverableZoneId,
  planePoint: Vector3,
  severedNormal: Vector3,
  bounds: ModelWorldBounds
): {
  readonly standingBuilder: MeshSideBuilder;
  readonly extraDetachedBuilders: MeshSideBuilder[];
} {
  const triCount = Math.floor(standingBuilder.indices.length / 3);
  if (triCount <= 0) {
    return { standingBuilder, extraDetachedBuilders: [] };
  }

  const { minY, height, scale, centerX } = getBoundsMetrics(bounds);
  const cutY162 = ((planePoint.y - minY) / height) * REFERENCE_CHARACTER_HEIGHT_M;
  const cutAbsX162 = Math.abs((planePoint.x - centerX) / scale);
  const invWeld = 1 / Math.max(0.001, 0.0022 * scale);

  const parent = new Int32Array(triCount);
  for (let t = 0; t < triCount; t++) parent[t] = t;

  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let cur = x;
    while (parent[cur] !== r) {
      const nxt = parent[cur];
      parent[cur] = r;
      cur = nxt;
    }
    return r;
  };

  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const cellToTri = new Map<string, number>();
  const pos = standingBuilder.positions;
  const inds = standingBuilder.indices;

  for (let t = 0; t < triCount; t++) {
    const b = t * 3;
    for (let k = 0; k < 3; k++) {
      const p3 = inds[b + k] * 3;
      const qx = Math.round(pos[p3] * invWeld);
      const qy = Math.round(pos[p3 + 1] * invWeld);
      const qz = Math.round(pos[p3 + 2] * invWeld);
      const key = `${qx},${qy},${qz}`;
      const prev = cellToTri.get(key);
      if (prev === undefined) {
        cellToTri.set(key, t);
      } else {
        union(t, prev);
      }
    }
  }

  interface ComponentInfo {
    readonly tris: number[];
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
    minAbsX162: number;
    maxAbsX162: number;
    maxSignedDist: number;
  }

  const comps = new Map<number, ComponentInfo>();
  const pnx = severedNormal.x;
  const pny = severedNormal.y;
  const pnz = severedNormal.z;
  const ppx = planePoint.x;
  const ppy = planePoint.y;
  const ppz = planePoint.z;

  for (let t = 0; t < triCount; t++) {
    const root = find(t);
    let comp = comps.get(root);
    if (!comp) {
      comp = {
        tris: [],
        minX: Infinity,
        maxX: -Infinity,
        minY: Infinity,
        maxY: -Infinity,
        minZ: Infinity,
        maxZ: -Infinity,
        minAbsX162: Infinity,
        maxAbsX162: 0,
        maxSignedDist: -Infinity,
      };
      comps.set(root, comp);
    }
    comp.tris.push(t);
    const b = t * 3;
    for (let k = 0; k < 3; k++) {
      const p3 = inds[b + k] * 3;
      const x = pos[p3];
      const y = pos[p3 + 1];
      const z = pos[p3 + 2];
      if (x < comp.minX) comp.minX = x;
      if (x > comp.maxX) comp.maxX = x;
      if (y < comp.minY) comp.minY = y;
      if (y > comp.maxY) comp.maxY = y;
      if (z < comp.minZ) comp.minZ = z;
      if (z > comp.maxZ) comp.maxZ = z;
      const absX = Math.abs((x - centerX) / scale);
      if (absX < comp.minAbsX162) comp.minAbsX162 = absX;
      if (absX > comp.maxAbsX162) comp.maxAbsX162 = absX;
      const sd = (x - ppx) * pnx + (y - ppy) * pny + (z - ppz) * pnz;
      if (sd > comp.maxSignedDist) comp.maxSignedDist = sd;
    }
  }

  const unanchoredComps: ComponentInfo[] = [];
  const anchoredComps: ComponentInfo[] = [];

  for (const comp of comps.values()) {
    const compMinY162 = ((comp.minY - minY) / height) * REFERENCE_CHARACTER_HEIGHT_M;
    const compMaxY162 = ((comp.maxY - minY) / height) * REFERENCE_CHARACTER_HEIGHT_M;
    let isAnchored = true;

    if (zone === 'torso_waist') {
      // ONLY geometry anchored to lower pelvis/hips/legs/feet stays standing
      const reachesLowerLegs = compMinY162 < 0.62 && comp.minAbsX162 <= 0.23;
      const insideLowerPelvisCore =
        comp.maxAbsX162 <= 0.225 &&
        compMinY162 < cutY162 - 0.015 &&
        comp.maxSignedDist <= 0.025 * scale;
      isAnchored = reachesLowerLegs || insideLowerPelvisCore;
    } else if (zone === 'neck_head') {
      const isFloatingHeadPiece = compMinY162 >= cutY162 - 0.01 && comp.maxAbsX162 <= 0.14;
      isAnchored = !isFloatingHeadPiece;
    } else if (zone === 'right_arm' || zone === 'left_arm') {
      const sideSign = zone === 'right_arm' ? 1 : -1;
      const compCenterX162 = (((comp.minX + comp.maxX) * 0.5) - centerX) / scale;
      const onCutArmSide = compCenterX162 * sideSign > 0.12;
      if (onCutArmSide && compMinY162 >= 0.56) {
        const reachesProximalBody =
          comp.minAbsX162 < cutAbsX162 - 0.012 || comp.minAbsX162 <= 0.165;
        isAnchored = reachesProximalBody;
      }
    } else if (zone === 'right_leg' || zone === 'left_leg') {
      const sideSign = zone === 'right_leg' ? 1 : -1;
      const compCenterX162 = (((comp.minX + comp.maxX) * 0.5) - centerX) / scale;
      const onCutLegSide = compCenterX162 * sideSign > -0.005;
      if (onCutLegSide && compMaxY162 < cutY162 + 0.015) {
        isAnchored = false;
      }
    }

    if (isAnchored) anchoredComps.push(comp);
    else unanchoredComps.push(comp);
  }

  if (unanchoredComps.length === 0) {
    return { standingBuilder, extraDetachedBuilders: [] };
  }

  // Compute primary severed chunk center to decide whether limb islands join severedBuilder or fall independently
  let sevCx = planePoint.x;
  let sevCy = planePoint.y;
  let sevCz = planePoint.z;
  if (severedBuilder.vertexCount > 0) {
    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (let i = 0; i < severedBuilder.vertexCount; i++) {
      const i3 = i * 3;
      sx += severedBuilder.positions[i3];
      sy += severedBuilder.positions[i3 + 1];
      sz += severedBuilder.positions[i3 + 2];
    }
    sevCx = sx / severedBuilder.vertexCount;
    sevCy = sy / severedBuilder.vertexCount;
    sevCz = sz / severedBuilder.vertexCount;
  }

  const extraDetachedBuilders: MeshSideBuilder[] = [];
  const isLimbZone =
    zone === 'left_arm' || zone === 'right_arm' || zone === 'left_leg' || zone === 'right_leg';

  for (const comp of unanchoredComps) {
    const cx = (comp.minX + comp.maxX) * 0.5;
    const cy = (comp.minY + comp.maxY) * 0.5;
    const cz = (comp.minZ + comp.maxZ) * 0.5;
    const distToSevered = Math.hypot(cx - sevCx, cy - sevCy, cz - sevCz);

    if (isLimbZone && comp.tris.length >= 6 && distToSevered > 0.14 * scale) {
      // Truly separate detached distal island -> falls with gravity as its own piece
      const islandBuilder = createSideBuilder(
        standingBuilder.uvs !== null,
        standingBuilder.uvs2 !== null,
        standingBuilder.colors !== null,
        standingBuilder.tangents !== null
      );
      for (const ti of comp.tris) {
        copyTriangleFromBuilder(standingBuilder, ti, islandBuilder);
      }
      if (islandBuilder.indices.length >= 3) {
        extraDetachedBuilders.push(islandBuilder);
      }
    } else {
      // Attached to the falling upper body / severed limb (e.g. hanging hands/arms/gloves/hair)
      for (const ti of comp.tris) {
        copyTriangleFromBuilder(standingBuilder, ti, severedBuilder);
      }
    }
  }

  // Rebuild compacted standingBuilder strictly from anchored components
  const cleanStanding = createSideBuilder(
    standingBuilder.uvs !== null,
    standingBuilder.uvs2 !== null,
    standingBuilder.colors !== null,
    standingBuilder.tangents !== null
  );
  for (const comp of anchoredComps) {
    for (const ti of comp.tris) {
      copyTriangleFromBuilder(standingBuilder, ti, cleanStanding);
    }
  }

  return { standingBuilder: cleanStanding, extraDetachedBuilders };
}

interface MeshSplitOutput {
  readonly standingBuilder: MeshSideBuilder;
  readonly severedBuilder: MeshSideBuilder;
  readonly extraDetachedBuilders: readonly MeshSideBuilder[];
  readonly capBoundaryPoints: Vector3[];
  readonly hadAnySeveredTriangles: boolean;
  readonly hadAnyStandingTriangles: boolean;
}

function splitMeshByZoneAndPlane(
  sourceMesh: AbstractMesh,
  zone: SeverableZoneId,
  planePoint: Vector3,
  severedNormal: Vector3,
  bounds: ModelWorldBounds
): MeshSplitOutput | null {
  const posData = sourceMesh.getVerticesData(VertexBuffer.PositionKind);
  if (!posData || posData.length < 9) return null;

  const normData = sourceMesh.getVerticesData(VertexBuffer.NormalKind);
  const uvData = sourceMesh.getVerticesData(VertexBuffer.UVKind);
  const uv2Data = sourceMesh.getVerticesData(VertexBuffer.UV2Kind);
  const colorData = sourceMesh.getVerticesData(VertexBuffer.ColorKind);
  const tanData = sourceMesh.getVerticesData(VertexBuffer.TangentKind);

  const rawIndices = sourceMesh.getIndices();
  const vertTotal = Math.floor(posData.length / 3);
  const triCount = rawIndices ? Math.floor(rawIndices.length / 3) : Math.floor(vertTotal / 3);
  if (triCount <= 0) return null;

  sourceMesh.computeWorldMatrix(true);
  const worldMat = sourceMesh.getWorldMatrix();
  const worldMatArr = worldMat.m;
  const det = worldMat.determinant();
  const flipWinding = det < 0;

  // Normal matrix = transpose(invert(worldMat)) handles reflections & non-uniform scales accurately
  const normMat = worldMat.clone();
  normMat.invert();
  normMat.transpose();
  const normMatArr = normMat.m;

  // Optional active skeleton matrices (non-destructive read only)
  let boneMatrices: Float32Array | null = null;
  let matIdxData: ArrayLike<number> | null = null;
  let matWtData: ArrayLike<number> | null = null;
  let matIdxExtraData: ArrayLike<number> | null = null;
  let matWtExtraData: ArrayLike<number> | null = null;

  if (
    sourceMesh.skeleton &&
    sourceMesh.isVerticesDataPresent(VertexBuffer.MatricesIndicesKind) &&
    sourceMesh.isVerticesDataPresent(VertexBuffer.MatricesWeightsKind)
  ) {
    sourceMesh.skeleton.prepare();
    boneMatrices = sourceMesh.skeleton.getTransformMatrices(sourceMesh);
    matIdxData = sourceMesh.getVerticesData(VertexBuffer.MatricesIndicesKind);
    matWtData = sourceMesh.getVerticesData(VertexBuffer.MatricesWeightsKind);
    if (
      sourceMesh.isVerticesDataPresent(VertexBuffer.MatricesIndicesExtraKind) &&
      sourceMesh.isVerticesDataPresent(VertexBuffer.MatricesWeightsExtraKind)
    ) {
      matIdxExtraData = sourceMesh.getVerticesData(VertexBuffer.MatricesIndicesExtraKind);
      matWtExtraData = sourceMesh.getVerticesData(VertexBuffer.MatricesWeightsExtraKind);
    }
  }

  let standingBuilder = createSideBuilder(
    Boolean(uvData),
    Boolean(uv2Data),
    Boolean(colorData),
    Boolean(tanData)
  );
  const severedBuilder = createSideBuilder(
    Boolean(uvData),
    Boolean(uv2Data),
    Boolean(colorData),
    Boolean(tanData)
  );
  const capBoundaryPoints: Vector3[] = [];

  // Cache transformed ClipVertex by source vertex index (handles shared glTF buffers efficiently)
  const vertexCache = new Map<number, ClipVertex>();
  const getVertex = (vi: number): ClipVertex => {
    const cached = vertexCache.get(vi);
    if (cached) return cached;
    const built = buildWorldClipVertex(
      vi,
      posData,
      normData,
      uvData,
      uv2Data,
      colorData,
      tanData,
      boneMatrices,
      matIdxData,
      matWtData,
      matIdxExtraData,
      matWtExtraData,
      worldMatArr,
      normMatArr
    );
    vertexCache.set(vi, built);
    return built;
  };

  const pnx = severedNormal.x;
  const pny = severedNormal.y;
  const pnz = severedNormal.z;
  const ppx = planePoint.x;
  const ppy = planePoint.y;
  const ppz = planePoint.z;
  const centroid = new Vector3();
  const isLimbZone =
    zone === 'left_arm' || zone === 'right_arm' || zone === 'left_leg' || zone === 'right_leg';
  const headOrHairAttached = (zone === 'torso_waist' || zone === 'neck_head') && isHeadOrHairMesh(sourceMesh);
  const { minY, height, scale, centerX } = getBoundsMetrics(bounds);

  for (let t = 0; t < triCount; t++) {
    const base = t * 3;
    const i0 = rawIndices ? rawIndices[base] : base;
    const i1Raw = rawIndices ? rawIndices[base + 1] : base + 1;
    const i2Raw = rawIndices ? rawIndices[base + 2] : base + 2;
    const i1 = flipWinding ? i2Raw : i1Raw;
    const i2 = flipWinding ? i1Raw : i2Raw;

    if (i0 >= vertTotal || i1 >= vertTotal || i2 >= vertTotal) continue;

    const v0 = getVertex(i0);
    const v1 = getVertex(i1);
    const v2 = getVertex(i2);

    // If source mesh had no normals, derive geometric face normal
    if (!normData) {
      const e1x = v1.px - v0.px;
      const e1y = v1.py - v0.py;
      const e1z = v1.pz - v0.pz;
      const e2x = v2.px - v0.px;
      const e2y = v2.py - v0.py;
      const e2z = v2.pz - v0.pz;
      let fnx = e1y * e2z - e1z * e2y;
      let fny = e1z * e2x - e1x * e2z;
      let fnz = e1x * e2y - e1y * e2x;
      const fl = Math.sqrt(fnx * fnx + fny * fny + fnz * fnz);
      if (fl > 1e-8) {
        const inv = 1 / fl;
        fnx *= inv;
        fny *= inv;
        fnz *= inv;
        v0.nx = fnx;
        v0.ny = fny;
        v0.nz = fnz;
        v1.nx = fnx;
        v1.ny = fny;
        v1.nz = fnz;
        v2.nx = fnx;
        v2.ny = fny;
        v2.nz = fnz;
      }
    }

    // Head/Hair meshes fall intact with the upper torso/head (NEVER sliced leaving floating hair tips)
    if (headOrHairAttached) {
      pushTriangleChecked(severedBuilder, v0, v1, v2);
      continue;
    }

    centroid.set(
      (v0.px + v1.px + v2.px) / 3,
      (v0.py + v1.py + v2.py) / 3,
      (v0.pz + v1.pz + v2.pz) / 3
    );

    // Torso-Scoped Plane Guard: exclude A-pose hanging outer arms/hands from waist slicing so
    // they stay 100% attached to the falling upper torso and NEVER float or pollute the waist cap!
    if (zone === 'torso_waist' && isPointInTorsoArmEnvelope(centroid, bounds)) {
      pushTriangleChecked(severedBuilder, v0, v1, v2);
      continue;
    }

    // Neck-Scoped Plane Guard: keep shoulders & arms untouched on standing torso during decapitation
    if (zone === 'neck_head') {
      const cy162 = ((centroid.y - minY) / height) * REFERENCE_CHARACTER_HEIGHT_M;
      const cabsX162 = Math.abs((centroid.x - centerX) / scale);
      if (cabsX162 > 0.125 && cy162 < 1.38) {
        pushTriangleChecked(standingBuilder, v0, v1, v2);
        continue;
      }
    }

    // Limb Zone-Bounded Triangle Guard: keep non-limb triangles 100% untouched on standing side
    if (isLimbZone && !isPointInZoneRegion(centroid, zone, bounds, planePoint)) {
      pushTriangleChecked(standingBuilder, v0, v1, v2);
      continue;
    }

    const d0 = (v0.px - ppx) * pnx + (v0.py - ppy) * pny + (v0.pz - ppz) * pnz;
    const d1 = (v1.px - ppx) * pnx + (v1.py - ppy) * pny + (v1.pz - ppz) * pnz;
    const d2 = (v2.px - ppx) * pnx + (v2.py - ppy) * pny + (v2.pz - ppz) * pnz;

    const s0 = d0 > PLANE_SPLIT_EPSILON ? 1 : d0 < -PLANE_SPLIT_EPSILON ? -1 : 0;
    const s1 = d1 > PLANE_SPLIT_EPSILON ? 1 : d1 < -PLANE_SPLIT_EPSILON ? -1 : 0;
    const s2 = d2 > PLANE_SPLIT_EPSILON ? 1 : d2 < -PLANE_SPLIT_EPSILON ? -1 : 0;

    if (s0 <= 0 && s1 <= 0 && s2 <= 0) {
      pushTriangleChecked(standingBuilder, v0, v1, v2);
      if (s0 === 0) capBoundaryPoints.push(new Vector3(v0.px, v0.py, v0.pz));
      if (s1 === 0) capBoundaryPoints.push(new Vector3(v1.px, v1.py, v1.pz));
      if (s2 === 0) capBoundaryPoints.push(new Vector3(v2.px, v2.py, v2.pz));
    } else if (s0 >= 0 && s1 >= 0 && s2 >= 0) {
      pushTriangleChecked(severedBuilder, v0, v1, v2);
      if (s0 === 0) capBoundaryPoints.push(new Vector3(v0.px, v0.py, v0.pz));
      if (s1 === 0) capBoundaryPoints.push(new Vector3(v1.px, v1.py, v1.pz));
      if (s2 === 0) capBoundaryPoints.push(new Vector3(v2.px, v2.py, v2.pz));
    } else {
      clipTriangleAcrossPlane(
        v0,
        v1,
        v2,
        d0,
        d1,
        d2,
        standingBuilder,
        severedBuilder,
        capBoundaryPoints
      );
    }
  }

  // Connected-component gravity detachment: guarantee ZERO unanchored floating fragments on standing side
  let extraDetachedBuilders: MeshSideBuilder[] = [];
  if (standingBuilder.indices.length >= 3 && (severedBuilder.indices.length >= 3 || zone === 'torso_waist')) {
    const reclaimed = reclaimFloatingStandingComponents(
      standingBuilder,
      severedBuilder,
      zone,
      planePoint,
      severedNormal,
      bounds
    );
    standingBuilder = reclaimed.standingBuilder;
    extraDetachedBuilders = reclaimed.extraDetachedBuilders;
  }

  return {
    standingBuilder,
    severedBuilder,
    extraDetachedBuilders,
    capBoundaryPoints,
    hadAnySeveredTriangles: severedBuilder.indices.length >= 3 || extraDetachedBuilders.length > 0,
    hadAnyStandingTriangles: standingBuilder.indices.length >= 3,
  };
}

/**
 * Instantiates a static Babylon.js `Mesh` from a world-space `MeshSideBuilder`,
 * optionally transforming all vertex positions & normals by `targetMatrix` (e.g. `-COM` or `rigWorldInv`).
 */
function buildMeshFromSideBuilder(
  name: string,
  builder: MeshSideBuilder,
  scene: Scene,
  sourceMesh: AbstractMesh,
  offsetOrTransform: { readonly offset?: Vector3; readonly matrix?: Matrix }
): Mesh {
  const mesh = new Mesh(name, scene);
  const count = builder.vertexCount;
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);

  if (offsetOrTransform.matrix) {
    const m = offsetOrTransform.matrix.m;
    const nm = offsetOrTransform.matrix.clone();
    nm.invert();
    nm.transpose();
    const nArr = nm.m;

    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      const x = builder.positions[i3];
      const y = builder.positions[i3 + 1];
      const z = builder.positions[i3 + 2];
      positions[i3] = x * m[0] + y * m[4] + z * m[8] + m[12];
      positions[i3 + 1] = x * m[1] + y * m[5] + z * m[9] + m[13];
      positions[i3 + 2] = x * m[2] + y * m[6] + z * m[10] + m[14];

      const nx = builder.normals[i3];
      const ny = builder.normals[i3 + 1];
      const nz = builder.normals[i3 + 2];
      let tnx = nx * nArr[0] + ny * nArr[4] + nz * nArr[8];
      let tny = nx * nArr[1] + ny * nArr[5] + nz * nArr[9];
      let tnz = nx * nArr[2] + ny * nArr[6] + nz * nArr[10];
      const nl = Math.sqrt(tnx * tnx + tny * tny + tnz * tnz);
      if (nl > 1e-6) {
        const inv = 1 / nl;
        tnx *= inv;
        tny *= inv;
        tnz *= inv;
      }
      normals[i3] = tnx;
      normals[i3 + 1] = tny;
      normals[i3 + 2] = tnz;
    }
  } else {
    const ox = offsetOrTransform.offset?.x ?? 0;
    const oy = offsetOrTransform.offset?.y ?? 0;
    const oz = offsetOrTransform.offset?.z ?? 0;
    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      positions[i3] = builder.positions[i3] - ox;
      positions[i3 + 1] = builder.positions[i3 + 1] - oy;
      positions[i3 + 2] = builder.positions[i3 + 2] - oz;
      normals[i3] = builder.normals[i3];
      normals[i3 + 1] = builder.normals[i3 + 1];
      normals[i3 + 2] = builder.normals[i3 + 2];
    }
  }

  const vd = new VertexData();
  vd.positions = positions;
  vd.normals = normals;
  vd.indices = new Uint32Array(builder.indices);
  if (builder.uvs) vd.uvs = new Float32Array(builder.uvs);
  if (builder.uvs2) vd.uvs2 = new Float32Array(builder.uvs2);
  if (builder.colors) vd.colors = new Float32Array(builder.colors);
  if (builder.tangents) vd.tangents = new Float32Array(builder.tangents);
  vd.applyToMesh(mesh, false);

  mesh.material = sourceMesh.material;
  mesh.renderingGroupId = sourceMesh.renderingGroupId;
  if (sourceMesh instanceof Mesh) {
    mesh.sideOrientation = sourceMesh.sideOrientation;
  }
  mesh.refreshBoundingInfo(false, false);
  return mesh;
}

// ============================================================================
// Per-Island Spatial Clustering & 3D Organic Anatomical Cross-Section Cap Builder
// ============================================================================

interface Point2D {
  readonly u: number;
  readonly v: number;
}

interface CapFrame {
  readonly centerWorld: Vector3;
  readonly uAxis: Vector3;
  readonly vAxis: Vector3;
  readonly normal: Vector3;
  readonly hull2D: readonly Point2D[];
  readonly radiusU: number;
  readonly radiusV: number;
}

const MAX_CAP_RADII_162: Readonly<Record<SeverSubRegion, { readonly maxU: number; readonly maxV: number }>> = {
  torso_waist: { maxU: 0.145, maxV: 0.105 },
  neck_head: { maxU: 0.062, maxV: 0.062 },
  upper_arm: { maxU: 0.056, maxV: 0.056 },
  forearm: { maxU: 0.046, maxV: 0.046 },
  thigh: { maxU: 0.088, maxV: 0.088 },
  shin: { maxU: 0.062, maxV: 0.062 },
  none: { maxU: 0.10, maxV: 0.08 },
};

/**
 * Spatial-grid BFS clustering of cut-plane intersection points with `clusterRadius <= 5 cm`
 * so separated anatomical contours (e.g. waist vs arm, or two limbs) NEVER merge into one
 * giant cap bridging across empty air.
 */
function clusterBoundaryPointsByProximity(
  points: readonly Vector3[],
  clusterRadius: number
): Vector3[][] {
  const n = points.length;
  if (n === 0) return [];

  const r = Math.max(0.015, clusterRadius);
  const rSq = r * r;
  const invCell = 1 / r;

  const grid = new Map<string, number[]>();
  const keysX = new Int32Array(n);
  const keysY = new Int32Array(n);
  const keysZ = new Int32Array(n);

  for (let i = 0; i < n; i++) {
    const p = points[i];
    const gx = Math.floor(p.x * invCell);
    const gy = Math.floor(p.y * invCell);
    const gz = Math.floor(p.z * invCell);
    keysX[i] = gx;
    keysY[i] = gy;
    keysZ[i] = gz;
    const key = `${gx},${gy},${gz}`;
    let bucket = grid.get(key);
    if (!bucket) {
      bucket = [];
      grid.set(key, bucket);
    }
    bucket.push(i);
  }

  const visited = new Uint8Array(n);
  const clusters: Vector3[][] = [];
  const queue: number[] = [];

  for (let start = 0; start < n; start++) {
    if (visited[start]) continue;
    visited[start] = 1;
    queue.length = 0;
    queue.push(start);
    const cluster: Vector3[] = [];

    for (let head = 0; head < queue.length; head++) {
      const idx = queue[head];
      const p = points[idx];
      cluster.push(p);

      const gx = keysX[idx];
      const gy = keysY[idx];
      const gz = keysZ[idx];

      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const bucket = grid.get(`${gx + dx},${gy + dy},${gz + dz}`);
            if (!bucket) continue;
            for (let b = 0; b < bucket.length; b++) {
              const cand = bucket[b];
              if (visited[cand]) continue;
              const q = points[cand];
              const ddx = p.x - q.x;
              const ddy = p.y - q.y;
              const ddz = p.z - q.z;
              if (ddx * ddx + ddy * ddy + ddz * ddz <= rSq) {
                visited[cand] = 1;
                queue.push(cand);
              }
            }
          }
        }
      }
    }

    clusters.push(cluster);
  }

  return clusters;
}

/**
 * Fits a tight, skin-inset anatomical cross-section contour for a single spatial island
 * of cut-boundary vertices (32-sector percentile radial contour inset ~1.5 mm inside the skin rim).
 */
function buildSingleIslandCapFrame(
  clusterPoints: readonly Vector3[],
  fallbackCenter: Vector3,
  uAxis: Vector3,
  vAxis: Vector3,
  n: Vector3,
  subRegion: SeverSubRegion,
  scale: number
): CapFrame {
  const maxSpec = MAX_CAP_RADII_162[subRegion];
  const maxAllowedU = maxSpec.maxU * scale;
  const maxAllowedV = maxSpec.maxV * scale;
  const defaultRU = Math.min(maxAllowedU, EXPECTED_SECTION_WIDTH_M[subRegion] * 0.42 * scale);
  const defaultRV = Math.min(maxAllowedV, defaultRU * 0.84);
  const skinInsetM = 0.0016 * scale; // ~1.6 mm radial inset so red cap NEVER protrudes past skin rim

  let centerWorld = fallbackCenter.clone();
  let radiusU = defaultRU;
  let radiusV = defaultRV;
  const contour: Point2D[] = [];

  if (clusterPoints.length >= 4) {
    // Compute robust trimmed centroid of the island on the cut plane
    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (const p of clusterPoints) {
      sx += p.x;
      sy += p.y;
      sz += p.z;
    }
    const meanPt = new Vector3(
      sx / clusterPoints.length,
      sy / clusterPoints.length,
      sz / clusterPoints.length
    );

    const rawU: number[] = [];
    const rawV: number[] = [];
    for (const p of clusterPoints) {
      const dx = p.x - meanPt.x;
      const dy = p.y - meanPt.y;
      const dz = p.z - meanPt.z;
      rawU.push(dx * uAxis.x + dy * uAxis.y + dz * uAxis.z);
      rawV.push(dx * vAxis.x + dy * vAxis.y + dz * vAxis.z);
    }

    // Center using bounding midpoint of robust 10th..90th percentile along u and v
    const sortedU = [...rawU].sort((a, b) => a - b);
    const sortedV = [...rawV].sort((a, b) => a - b);
    const loIdx = Math.floor(sortedU.length * 0.08);
    const hiIdx = Math.min(sortedU.length - 1, Math.floor(sortedU.length * 0.92));
    const cu = (sortedU[loIdx] + sortedU[hiIdx]) * 0.5;
    const cv = (sortedV[loIdx] + sortedV[hiIdx]) * 0.5;

    // Snap centerWorld strictly onto the mathematical cut plane
    const planeCenter = meanPt.add(uAxis.scale(cu)).add(vAxis.scale(cv));
    const offPlane = Vector3.Dot(planeCenter.subtract(fallbackCenter), n);
    centerWorld = planeCenter.subtract(n.scale(offPlane));

    // Bin boundary points into 32 angular sectors around (cu, cv) to hug concave & oval anatomy tightly
    const SECTORS = 32;
    const sectorRadii: number[][] = Array.from({ length: SECTORS }, () => []);
    for (let i = 0; i < rawU.length; i++) {
      const u = rawU[i] - cu;
      const v = rawV[i] - cv;
      const r = Math.hypot(u, v);
      if (r < 0.002 * scale) continue;
      // Reject loose outer-cloth outliers beyond 1.12x anatomical cap envelope along direction
      const ang = Math.atan2(v, u);
      const maxDirR = Math.hypot(Math.cos(ang) * maxAllowedU, Math.sin(ang) * maxAllowedV);
      if (r > maxDirR * 1.15) continue;
      const normAng = ang < 0 ? ang + Math.PI * 2 : ang;
      const bin = Math.min(SECTORS - 1, Math.floor((normAng / (Math.PI * 2)) * SECTORS));
      sectorRadii[bin].push(Math.min(r, maxDirR));
    }

    const binR = new Float32Array(SECTORS);
    const populated = new Uint8Array(SECTORS);
    let popCount = 0;
    let avgR = 0;

    for (let s = 0; s < SECTORS; s++) {
      const list = sectorRadii[s];
      if (list.length === 0) continue;
      list.sort((a, b) => a - b);
      // 82nd percentile hugs the true dermis contour tightly without protruding past folds
      const pIdx = Math.min(list.length - 1, Math.floor(list.length * 0.82));
      binR[s] = list[pIdx];
      populated[s] = 1;
      popCount++;
      avgR += binR[s];
    }

    if (popCount >= 4) {
      avgR /= popCount;
      // Smoothly interpolate any empty angular sectors from nearest populated neighbors
      for (let s = 0; s < SECTORS; s++) {
        if (populated[s]) continue;
        let prevDist = 1;
        while (prevDist < SECTORS && !populated[(s - prevDist + SECTORS) % SECTORS]) prevDist++;
        let nextDist = 1;
        while (nextDist < SECTORS && !populated[(s + nextDist) % SECTORS]) nextDist++;
        const rPrev = binR[(s - prevDist + SECTORS) % SECTORS] || avgR;
        const rNext = binR[(s + nextDist) % SECTORS] || avgR;
        const w = prevDist / Math.max(1, prevDist + nextDist);
        binR[s] = rPrev * (1 - w) + rNext * w;
      }

      // 1-pass circular smoothing + 1.6 mm inward skin-rim inset + anatomical clamp
      let maxU = 0.008 * scale;
      let maxV = 0.008 * scale;
      for (let s = 0; s < SECTORS; s++) {
        const prevR = binR[(s - 1 + SECTORS) % SECTORS];
        const curR = binR[s];
        const nextR = binR[(s + 1) % SECTORS];
        const smoothR = prevR * 0.22 + curR * 0.56 + nextR * 0.22;
        const ang = ((s + 0.5) / SECTORS) * Math.PI * 2;
        const cosA = Math.cos(ang);
        const sinA = Math.sin(ang);
        const maxDirR = Math.hypot(cosA * maxAllowedU, sinA * maxAllowedV);
        const clampedR = Math.min(smoothR, maxDirR);
        // Inset ~1.6 mm inside the outer dermis contour so the cap sits neatly inside the skin rim
        const insetR = Math.max(clampedR * 0.55, clampedR - skinInsetM);
        const pu = cosA * insetR;
        const pv = sinA * insetR;
        maxU = Math.max(maxU, Math.abs(pu));
        maxV = Math.max(maxV, Math.abs(pv));
        contour.push({ u: pu, v: pv });
      }
      radiusU = maxU;
      radiusV = maxV;
    }
  }

  // Fallback compact anatomical ellipse if cluster had sparse points
  if (contour.length < 3) {
    const segs = 28;
    const insetRU = Math.max(0.01 * scale, radiusU - skinInsetM);
    const insetRV = Math.max(0.01 * scale, radiusV - skinInsetM);
    for (let i = 0; i < segs; i++) {
      const ang = (i / segs) * Math.PI * 2;
      contour.push({ u: Math.cos(ang) * insetRU, v: Math.sin(ang) * insetRV });
    }
    radiusU = insetRU;
    radiusV = insetRV;
  }

  return {
    centerWorld,
    uAxis,
    vAxis,
    normal: n,
    hull2D: contour,
    radiusU,
    radiusV,
  };
}

/**
 * Clusters cut-boundary points by spatial proximity (`<= 4.8 cm` in model scale) and builds
 * one compact, tightly-fitted `CapFrame` per valid distinct anatomical cross-section island.
 * NEVER bridges empty air across separated body parts.
 */
function buildCrossSectionFramesPerIsland(
  boundaryPoints: readonly Vector3[],
  fallbackCenter: Vector3,
  severedNormal: Vector3,
  zone: SeverableZoneId,
  subRegion: SeverSubRegion,
  scale: number,
  bounds: ModelWorldBounds
): CapFrame[] {
  const n = severedNormal.clone().normalize();
  // Align vAxis with anatomical anterior (+Z) projected onto the cut plane so spine sits at -v
  const anteriorRef = Math.abs(Vector3.Dot(n, Vector3.Forward())) < 0.92 ? Vector3.Forward() : Vector3.Up();
  const vAxis = anteriorRef.subtract(n.scale(Vector3.Dot(anteriorRef, n))).normalize();
  const uAxis = Vector3.Cross(vAxis, n).normalize();

  const { centerX } = getBoundsMetrics(bounds);
  const validPts: Vector3[] = [];
  for (const p of boundaryPoints) {
    if (!isFiniteVec3(p)) continue;
    // Extra safety guard for torso_waist: never let outer arm/hand points enter cap clustering
    if (zone === 'torso_waist' && Math.abs((p.x - centerX) / scale) > 0.21) continue;
    if (zone === 'neck_head' && Math.abs((p.x - centerX) / scale) > 0.12) continue;
    validPts.push(p);
  }

  if (validPts.length < 4) {
    return [buildSingleIslandCapFrame(validPts, fallbackCenter, uAxis, vAxis, n, subRegion, scale)];
  }

  // Spatial proximity clustering strictly <= 5 cm (4.8 cm) in model scale
  const clusterRadius = 0.048 * scale;
  const rawClusters = clusterBoundaryPointsByProximity(validPts, clusterRadius);

  interface ScoredCluster {
    readonly points: Vector3[];
    readonly centroid: Vector3;
    readonly distToAnchor: number;
    readonly span: number;
  }

  const scored: ScoredCluster[] = [];
  for (const pts of rawClusters) {
    if (pts.length < 4) continue;
    let sx = 0;
    let sy = 0;
    let sz = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const p of pts) {
      sx += p.x;
      sy += p.y;
      sz += p.z;
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }
    const span = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
    if (span < 0.014 * scale) continue; // ignore microscopic stray noise clusters

    const centroid = new Vector3(sx / pts.length, sy / pts.length, sz / pts.length);
    const distToAnchor = Vector3.Distance(centroid, fallbackCenter);
    scored.push({ points: pts, centroid, distToAnchor, span });
  }

  if (scored.length === 0) {
    return [buildSingleIslandCapFrame(validPts, fallbackCenter, uAxis, vAxis, n, subRegion, scale)];
  }

  // Sort by closeness to cut anchor (preferring substantial anatomical islands)
  scored.sort((a, b) => {
    const scoreA = a.distToAnchor - Math.min(0.06 * scale, a.points.length * 0.0005 * scale);
    const scoreB = b.distToAnchor - Math.min(0.06 * scale, b.points.length * 0.0005 * scale);
    return scoreA - scoreB;
  });

  // For torso_waist and neck_head, strictly cap ONLY the single primary anatomical core cross-section!
  if (zone === 'torso_waist' || zone === 'neck_head') {
    return [
      buildSingleIslandCapFrame(scored[0].points, fallbackCenter, uAxis, vAxis, n, subRegion, scale),
    ];
  }

  // For limb cuts, build compact caps for up to 2 distinct valid cross-section clusters (never bridging air)
  const frames: CapFrame[] = [];
  const primary = scored[0];
  frames.push(buildSingleIslandCapFrame(primary.points, fallbackCenter, uAxis, vAxis, n, subRegion, scale));

  for (let i = 1; i < scored.length && frames.length < 2; i++) {
    const c = scored[i];
    if (c.points.length >= 10 && c.span >= 0.025 * scale && c.distToAnchor <= 0.16 * scale) {
      frames.push(buildSingleIslandCapFrame(c.points, c.centroid, uAxis, vAxis, n, subRegion, scale));
    }
  }

  return frames;
}

/**
 * Builds a 3D organic-relief cross-section stump cap mesh with 3 concentric surface rings
 * plus a tucked inner bevel collar skirt so it exhibits subtle anatomical flesh thickness
 * and NEVER looks like a razor-flat glossy pancake or protrudes past the outer skin rim.
 */
function buildCrossSectionCapMesh(
  name: string,
  frame: CapFrame,
  outwardNormalSign: 1 | -1,
  material: PBRMaterial,
  scene: Scene,
  worldOffset: Vector3,
  zone: SeverableZoneId,
  transformToParentLocal?: Matrix
): Mesh {
  const capMesh = new Mesh(name, scene);
  const hull = frame.hull2D;
  const ringCount = hull.length;
  const isTorso = zone === 'torso_waist';

  // Ring layout: 0 = center, 1..N = inner fascia ring, 1+N..2N = outer fat shoulder,
  // 1+2N..3N = inset dermis rim, 1+3N..4N = tucked inner collar skirt (gives realistic 3D thickness)
  const totalVerts = 1 + ringCount * 4;
  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);

  const invRU = 1 / Math.max(0.005, frame.radiusU);
  const invRV = 1 / Math.max(0.005, frame.radiusV);
  const avgScale = Math.max(0.025, (frame.radiusU + frame.radiusV) * 0.5);
  const reliefScale = Math.min(0.0032, avgScale * 0.035);

  const writeVertex = (
    idx: number,
    uCoord: number,
    vCoord: number,
    nShift: number,
    uvRadiusScale: number
  ) => {
    const wx =
      frame.centerWorld.x +
      frame.uAxis.x * uCoord +
      frame.vAxis.x * vCoord +
      frame.normal.x * nShift;
    const wy =
      frame.centerWorld.y +
      frame.uAxis.y * uCoord +
      frame.vAxis.y * vCoord +
      frame.normal.y * nShift;
    const wz =
      frame.centerWorld.z +
      frame.uAxis.z * uCoord +
      frame.vAxis.z * vCoord +
      frame.normal.z * nShift;

    const i3 = idx * 3;
    if (transformToParentLocal) {
      const m = transformToParentLocal.m;
      positions[i3] = wx * m[0] + wy * m[4] + wz * m[8] + m[12];
      positions[i3 + 1] = wx * m[1] + wy * m[5] + wz * m[9] + m[13];
      positions[i3 + 2] = wx * m[2] + wy * m[6] + wz * m[10] + m[14];
    } else {
      positions[i3] = wx - worldOffset.x;
      positions[i3 + 1] = wy - worldOffset.y;
      positions[i3 + 2] = wz - worldOffset.z;
    }

    const ang = Math.atan2(vCoord * invRV, uCoord * invRU);
    const uvU = 0.5 + Math.cos(ang) * 0.485 * uvRadiusScale;
    const uvV = 0.5 + Math.sin(ang) * 0.485 * uvRadiusScale;
    uvs[idx * 2] = clamp01(uvU);
    uvs[idx * 2 + 1] = clamp01(uvV);
  };

  // Vertex 0: center (subtle concave visceral core on torso, subtle domed muscle core on limbs)
  const centerShift = outwardNormalSign * (isTorso ? -reliefScale * 0.55 : reliefScale * 0.85);
  writeVertex(0, 0, 0, centerShift, 0);
  uvs[0] = 0.5;
  uvs[1] = 0.5;

  for (let i = 0; i < ringCount; i++) {
    const p = hull[i];
    const theta = (i / ringCount) * Math.PI * 2;
    // Deterministic subtle organic muscle-fascia relief (plus posterior vertebral ridge on torso)
    const muscleWave = Math.sin(theta * 5.0 + 0.6) * 0.45 + Math.cos(theta * 3.0 - 0.4) * 0.35;
    const spineBump = isTorso && p.v < 0 ? Math.max(0, -p.v * invRV - 0.25) * 0.9 : 0;

    const ring1Shift = outwardNormalSign * (reliefScale * (0.45 + 0.32 * muscleWave + spineBump));
    const ring2Shift = outwardNormalSign * (reliefScale * (0.20 + 0.16 * muscleWave));
    const rimShift = outwardNormalSign * (-0.0005);
    const skirtShift = outwardNormalSign * (-Math.min(0.0045, avgScale * 0.06));

    // Ring 1: inner muscle/viscera relief ring (48% radius)
    writeVertex(1 + i, p.u * 0.48, p.v * 0.48, ring1Shift, 0.48);
    // Ring 2: outer muscle/fat fascia shoulder (82% radius)
    writeVertex(1 + ringCount + i, p.u * 0.82, p.v * 0.82, ring2Shift, 0.82);
    // Ring 3: tight skin-inset outer rim (100% of already-inset contour)
    writeVertex(1 + ringCount * 2 + i, p.u, p.v, rimShift, 0.98);
    // Ring 4: tucked inner collar skirt recessed inside the cut body wall (no thin floating saucer edge)
    writeVertex(1 + ringCount * 3 + i, p.u * 0.95, p.v * 0.95, skirtShift, 1.0);
  }

  const indices: number[] = [];
  const pushQuad = (a0: number, b0: number, a1: number, b1: number) => {
    if (outwardNormalSign > 0) {
      indices.push(a0, a1, b1);
      indices.push(a0, b1, b0);
    } else {
      indices.push(a0, b1, a1);
      indices.push(a0, b0, b1);
    }
  };

  for (let i = 0; i < ringCount; i++) {
    const next = (i + 1) % ringCount;
    const r1A = 1 + i;
    const r1B = 1 + next;
    const r2A = 1 + ringCount + i;
    const r2B = 1 + ringCount + next;
    const r3A = 1 + ringCount * 2 + i;
    const r3B = 1 + ringCount * 2 + next;
    const r4A = 1 + ringCount * 3 + i;
    const r4B = 1 + ringCount * 3 + next;

    if (outwardNormalSign > 0) {
      indices.push(0, r1A, r1B);
    } else {
      indices.push(0, r1B, r1A);
    }
    pushQuad(r1A, r1B, r2A, r2B);
    pushQuad(r2A, r2B, r3A, r3B);
    pushQuad(r3A, r3B, r4A, r4B);
  }

  // Compute smooth organic lighting normals directly from the 3D sculpted relief geometry
  VertexData.ComputeNormals(positions, indices, normals);

  const vd = new VertexData();
  vd.positions = positions;
  vd.normals = normals;
  vd.uvs = uvs;
  vd.indices = new Uint32Array(indices);
  vd.applyToMesh(capMesh, false);

  capMesh.material = material;
  capMesh.isPickable = false;
  capMesh.renderingGroupId = 0;
  capMesh.metadata = {
    isDismembermentVisual: true,
    isStumpCap: true,
    severZone: zone,
  };
  capMesh.refreshBoundingInfo(false, false);
  return capMesh;
}

// ============================================================================
// Rigid-Body True Center-of-Mass & Convex Hull Contact Sampler
// ============================================================================

const HULL_SUPPORT_DIRECTIONS: readonly (readonly [number, number, number])[] = [
  [0, 1, 0],             // Crown of head / top
  [0, -1, 0],            // Cut stump bottom
  [1, 0, 0],             // Right hand / extremity
  [-1, 0, 0],            // Left hand / extremity
  [0, 0, 1],             // Anterior chest / nose
  [0, 0, -1],            // Posterior upper back
  [0, 0.71, 0.71],       // Anterior forehead / upper chest
  [0, 0.71, -0.71],      // Posterior occiput / back of head
  [0, -0.71, 0.71],      // Anterior cut waist rim
  [0, -0.71, -0.71],     // Posterior cut lumbar rim
  [0.71, 0.71, 0],       // Right shoulder / deltoid
  [-0.71, 0.71, 0],      // Left shoulder / deltoid
  [0.71, -0.71, 0],      // Right lower hand / elbow
  [-0.71, -0.71, 0],     // Left lower hand / elbow
  [0.58, 0.58, 0.58],    // Right anterior shoulder/head corner
  [-0.58, 0.58, 0.58],   // Left anterior shoulder/head corner
  [0.58, 0.58, -0.58],   // Right posterior shoulder/head corner
  [-0.58, 0.58, -0.58],  // Left posterior shoulder/head corner
  [0.58, -0.58, 0.58],   // Right anterior lower waist / hand
  [-0.58, -0.58, 0.58],  // Left anterior lower waist / hand
  [0.58, -0.58, -0.58],  // Right posterior lower waist / hand
  [-0.58, -0.58, -0.58], // Left posterior lower waist / hand
];

function computeAreaWeightedCOM(builders: readonly MeshSideBuilder[]): Vector3 | null {
  let areaSum = 0;
  let cx = 0;
  let cy = 0;
  let cz = 0;
  let fallbackX = 0;
  let fallbackY = 0;
  let fallbackZ = 0;
  let vertCount = 0;

  for (let b = 0; b < builders.length; b++) {
    const pos = builders[b].positions;
    const inds = builders[b].indices;
    const triCount = Math.floor(inds.length / 3);
    for (let t = 0; t < triCount; t++) {
      const i0 = inds[t * 3] * 3;
      const i1 = inds[t * 3 + 1] * 3;
      const i2 = inds[t * 3 + 2] * 3;
      const x0 = pos[i0];
      const y0 = pos[i0 + 1];
      const z0 = pos[i0 + 2];
      const x1 = pos[i1];
      const y1 = pos[i1 + 1];
      const z1 = pos[i1 + 2];
      const x2 = pos[i2];
      const y2 = pos[i2 + 1];
      const z2 = pos[i2 + 2];

      const e1x = x1 - x0;
      const e1y = y1 - y0;
      const e1z = z1 - z0;
      const e2x = x2 - x0;
      const e2y = y2 - y0;
      const e2z = z2 - z0;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      const area = 0.5 * Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (area > 1e-9 && Number.isFinite(area)) {
        cx += ((x0 + x1 + x2) / 3) * area;
        cy += ((y0 + y1 + y2) / 3) * area;
        cz += ((z0 + z1 + z2) / 3) * area;
        areaSum += area;
      }
    }
    const vc = builders[b].vertexCount;
    for (let i = 0; i < vc; i++) {
      const i3 = i * 3;
      fallbackX += pos[i3];
      fallbackY += pos[i3 + 1];
      fallbackZ += pos[i3 + 2];
    }
    vertCount += vc;
  }

  if (areaSum > 1e-7) {
    return new Vector3(cx / areaSum, cy / areaSum, cz / areaSum);
  }
  if (vertCount >= 3) {
    return new Vector3(fallbackX / vertCount, fallbackY / vertCount, fallbackZ / vertCount);
  }
  return null;
}

/**
 * Samples 8–12 actual extremal convex boundary points from baked world-space vertices
 * relative to `comWorld` (head, shoulders, elbows/hands, chest, back, cut rim), avoiding
 * empty-air AABB ghost corners that cause floating/balancing artifacts.
 */
function sampleBakedConvexHullPoints(
  builders: readonly MeshSideBuilder[],
  comWorld: Vector3,
  worldScale: number
): {
  readonly hullPoints: Vector3[];
  readonly inertiaR2: number;
  readonly flatRestHeight: number;
} {
  const dirCount = HULL_SUPPORT_DIRECTIONS.length;
  const bestDot = new Float64Array(dirCount);
  const bestX = new Float64Array(dirCount);
  const bestY = new Float64Array(dirCount);
  const bestZ = new Float64Array(dirCount);
  bestDot.fill(-Infinity);

  let minLX = Infinity;
  let maxLX = -Infinity;
  let minLY = Infinity;
  let maxLY = -Infinity;
  let minLZ = Infinity;
  let maxLZ = -Infinity;

  const comX = comWorld.x;
  const comY = comWorld.y;
  const comZ = comWorld.z;

  for (let b = 0; b < builders.length; b++) {
    const pos = builders[b].positions;
    const vc = builders[b].vertexCount;
    for (let i = 0; i < vc; i++) {
      const i3 = i * 3;
      const lx = pos[i3] - comX;
      const ly = pos[i3 + 1] - comY;
      const lz = pos[i3 + 2] - comZ;
      if (lx < minLX) minLX = lx;
      if (lx > maxLX) maxLX = lx;
      if (ly < minLY) minLY = ly;
      if (ly > maxLY) maxLY = ly;
      if (lz < minLZ) minLZ = lz;
      if (lz > maxLZ) maxLZ = lz;

      for (let d = 0; d < dirCount; d++) {
        const dir = HULL_SUPPORT_DIRECTIONS[d];
        const dot = lx * dir[0] + ly * dir[1] + lz * dir[2];
        if (dot > bestDot[d]) {
          bestDot[d] = dot;
          bestX[d] = lx;
          bestY[d] = ly;
          bestZ[d] = lz;
        }
      }
    }
  }

  const dedupDistSq = (0.022 * worldScale) * (0.022 * worldScale);
  const hullPoints: Vector3[] = [];
  for (let d = 0; d < dirCount; d++) {
    if (!Number.isFinite(bestDot[d])) continue;
    const px = bestX[d];
    const py = bestY[d];
    const pz = bestZ[d];
    let dup = false;
    for (let k = 0; k < hullPoints.length; k++) {
      const ex = hullPoints[k];
      const dx = ex.x - px;
      const dy = ex.y - py;
      const dz = ex.z - pz;
      if (dx * dx + dy * dy + dz * dz < dedupDistSq) {
        dup = true;
        break;
      }
    }
    if (!dup) {
      hullPoints.push(new Vector3(px, py, pz));
    }
  }

  // Fallback compact 6-point octahedron if mesh was degenerate
  if (hullPoints.length < 4) {
    const r = 0.045 * worldScale;
    hullPoints.push(
      new Vector3(r, 0, 0),
      new Vector3(-r, 0, 0),
      new Vector3(0, r, 0),
      new Vector3(0, -r, 0),
      new Vector3(0, 0, r),
      new Vector3(0, 0, -r)
    );
  }

  let r2Sum = 0;
  for (let i = 0; i < hullPoints.length; i++) {
    r2Sum += hullPoints[i].lengthSquared();
  }
  const avgR2 = r2Sum / hullPoints.length;
  const inertiaR2 = Math.max(
    0.005 * worldScale * worldScale,
    Math.min(0.14 * worldScale * worldScale, avgR2 * 0.62)
  );

  const halfX = Number.isFinite(minLX) ? Math.max(0.02, (maxLX - minLX) * 0.5) : 0.05 * worldScale;
  const halfY = Number.isFinite(minLY) ? Math.max(0.02, (maxLY - minLY) * 0.5) : 0.05 * worldScale;
  const halfZ = Number.isFinite(minLZ) ? Math.max(0.02, (maxLZ - minLZ) * 0.5) : 0.05 * worldScale;
  const flatRestHeight = Math.max(0.025 * worldScale, Math.min(halfX, halfY, halfZ));

  return { hullPoints, inertiaR2, flatRestHeight };
}

// ============================================================================
// DismembermentController
// ============================================================================

/**
 * Manages realistic biomechanical dismemberment, non-destructive multi-mesh splitting,
 * anatomical cross-section stump caps, internal organ clipping, sequential severing,
 * and zero-allocation rigid-body falling physics with 100% lossless `reset()`.
 */
export class DismembermentController {
  private readonly scene: Scene;
  private readonly subjectRig: TransformNode | null;
  private readonly dismembermentRoot: TransformNode;
  private readonly worldScale: number;
  private floorY: number;
  private onSeveredPartHitFloor: SeveredPartHitFloorCallback | null;

  private boundOriginals: AbstractMesh[] = [];
  private boundModelBounds: ModelWorldBounds | null = null;
  private boundOrgansRig: BuiltOrgansRig | null = null;

  // Non-destructive state tracking
  private readonly originalSnapshots = new Map<AbstractMesh, OriginalMeshSnapshot>();
  private readonly standingSplitEntries: StandingMeshEntry[] = [];
  private readonly severedZones = new Set<SeverableZoneId>();
  private readonly activeStumps: ActiveStumpRecord[] = [];
  private readonly severedParts: SeveredRigidBodyPart[] = [];
  private readonly clippedOrganMaterials = new Map<Material, ClippedMaterialRecord>();
  private readonly hiddenOrganSnapshots = new Map<AbstractMesh, HiddenOrganSnapshot>();
  private severCounter = 0;
  private disposed = false;

  // Zero-allocation scratch math objects for update(dt)
  private readonly tmpCorner = new Vector3();
  private readonly tmpContactWorld = new Vector3();
  private readonly tmpTorque = new Vector3();
  private readonly tmpSpinDelta = new Quaternion();

  constructor(scene: Scene, options: DismembermentControllerOptions = {}) {
    this.scene = scene;
    this.subjectRig = options.subjectRig ?? null;
    this.floorY = Number.isFinite(options.floorY) ? (options.floorY as number) : 0;
    this.worldScale =
      options.worldScale !== undefined && Number.isFinite(options.worldScale) && options.worldScale > 0
        ? options.worldScale
        : 1.0;
    this.onSeveredPartHitFloor = options.onSeveredPartHitFloor ?? null;
    this.dismembermentRoot = new TransformNode('dismemberment_world_root', scene);
  }

  /**
   * Registers the active intact character meshes, world bounds, and optional internal organs rig.
   * Calling this automatically resets any prior dismemberment state cleanly.
   */
  bindCharacter(
    characterMeshes: readonly AbstractMesh[],
    modelBounds: ModelWorldBounds,
    organsRig: BuiltOrgansRig | null = null
  ): void {
    this.reset();
    this.boundOriginals = characterMeshes.filter(
      (m) => m && !m.isDisposed() && m.getTotalVertices() > 0 && m.name !== '__root__'
    );
    this.boundModelBounds = {
      min: modelBounds.min.clone(),
      max: modelBounds.max.clone(),
      size: modelBounds.size ? modelBounds.size.clone() : modelBounds.max.subtract(modelBounds.min),
    };
    this.boundOrgansRig = organsRig;
  }

  setFloorY(floorY: number): void {
    if (Number.isFinite(floorY)) this.floorY = floorY;
  }

  setOnSeveredPartHitFloor(callback: SeveredPartHitFloorCallback | null): void {
    this.onSeveredPartHitFloor = callback;
  }

  evaluateEligibility(
    params: Omit<SeverCheckParams, 'modelBounds' | 'alreadySeveredZones'> & {
      readonly modelBounds?: ModelWorldBounds;
    }
  ): SeverEligibilityResult {
    const bounds = params.modelBounds ?? this.boundModelBounds;
    if (!bounds) {
      return {
        eligible: false,
        zone: 'none',
        subRegion: 'none',
        reason: 'No character model bounds bound for dismemberment evaluation.',
        reasonTh: 'ยังไม่ได้กำหนดขอบเขตโมเดลตัวละครสำหรับการประเมินการตัดขาด',
        requiredForceN: null,
        actualForceN: Number.isFinite(params.swingForceN) ? params.swingForceN : 0,
        coverageRatio: 0,
        edgeAlignmentCos: 0,
        normalizedHeight: 0,
        planeAlignmentDot: 0,
      };
    }

    return evaluateSeverEligibility({
      ...params,
      modelBounds: bounds,
      alreadySeveredZones: this.severedZones,
    });
  }

  /**
   * Executes a biomechanical dismemberment split along `(planePoint, planeNormal)`.
   * Original intact `.glb` meshes are NEVER mutated or disposed — they are cleanly hidden
   * and restored 100% by `reset()`.
   */
  sever(params: SeverExecutionParams): SeverExecutionResult | null {
    if (this.disposed) return null;

    const bounds = params.modelBounds ?? this.boundModelBounds;
    if (!bounds) return null;

    if (params.characterMeshes && this.boundOriginals.length === 0) {
      this.boundOriginals = params.characterMeshes.filter(
        (m) => m && !m.isDisposed() && m.getTotalVertices() > 0 && m.name !== '__root__'
      );
      this.boundModelBounds = bounds;
    }
    const organsRig = params.organsRig !== undefined ? params.organsRig : this.boundOrgansRig;

    const eligibility = evaluateSeverEligibility({
      weaponId: params.weaponId,
      swingForceN: params.swingForceN,
      planePoint: params.planePoint,
      planeNormal: params.planeNormal,
      slashDirection: params.slashDirection,
      bladePitchRad: params.bladePitchRad,
      bladePitchDeg: params.bladePitchDeg,
      coverageRatio: params.coverageRatio,
      cutArcPoints: params.cutArcPoints,
      modelBounds: bounds,
      alreadySeveredZones: this.severedZones,
    });

    if (!params.bypassEligibilityCheck && !eligibility.eligible) {
      return null;
    }
    if (eligibility.zone === 'none') {
      return null;
    }

    const zone: SeverableZoneId = eligibility.zone;
    const subRegion: SeverSubRegion = eligibility.subRegion;
    if (this.severedZones.has(zone)) {
      return null;
    }

    const severedNormal = orientSeveredNormal(zone, params.planePoint, params.planeNormal, bounds);
    const { scale } = getBoundsMetrics(bounds);

    // Gather all currently active standing meshes (untouched visible originals + prior standing splits)
    const activeStandingCandidates: { mesh: AbstractMesh; sourceOriginal: AbstractMesh; isExistingSplit: boolean }[] = [];

    for (const orig of this.boundOriginals) {
      if (orig.isDisposed()) continue;
      if (this.originalSnapshots.has(orig)) continue; // already replaced by split meshes
      if (!orig.isVisible) continue;
      if (this.isIgnoredAuxiliaryMesh(orig)) continue;
      activeStandingCandidates.push({ mesh: orig, sourceOriginal: orig, isExistingSplit: false });
    }

    for (const entry of this.standingSplitEntries) {
      if (entry.mesh.isDisposed() || !entry.mesh.isVisible) continue;
      activeStandingCandidates.push({
        mesh: entry.mesh,
        sourceOriginal: entry.sourceOriginal,
        isExistingSplit: true,
      });
    }

    if (activeStandingCandidates.length === 0) {
      return null;
    }

    // Precompute subjectRig inverse transform so standing split meshes stay cleanly parented to subjectRig
    let rigWorldInv: Matrix | undefined;
    if (this.subjectRig && !this.subjectRig.isDisposed()) {
      this.subjectRig.computeWorldMatrix(true);
      rigWorldInv = this.subjectRig.getWorldMatrix().clone();
      rigWorldInv.invert();
    }

    // Split candidate meshes whose bounding boxes can actually intersect the target zone / severed side
    interface PendingSplitItem {
      readonly candidate: { mesh: AbstractMesh; sourceOriginal: AbstractMesh; isExistingSplit: boolean };
      readonly split: MeshSplitOutput;
      readonly isCoreBody: boolean;
    }

    const pendingSplits: PendingSplitItem[] = [];
    const coreBoundaryPoints: Vector3[] = [];
    const allBoundaryPoints: Vector3[] = [];

    for (const cand of activeStandingCandidates) {
      if (!this.meshBoundingBoxMaySever(cand.mesh, zone, params.planePoint, severedNormal, bounds)) {
        continue;
      }

      const split = splitMeshByZoneAndPlane(
        cand.mesh,
        zone,
        params.planePoint,
        severedNormal,
        bounds
      );
      if (!split || !split.hadAnySeveredTriangles) {
        continue;
      }

      const meta = cand.sourceOriginal.metadata as { isCharacterBody?: boolean } | null;
      const isCoreBody = Boolean(meta?.isCharacterBody);
      pendingSplits.push({ candidate: cand, split, isCoreBody });

      for (const bp of split.capBoundaryPoints) {
        allBoundaryPoints.push(bp);
        if (isCoreBody) coreBoundaryPoints.push(bp);
      }
    }

    if (pendingSplits.length === 0) {
      return null;
    }

    // Collect primary severed builders for true area-weighted center of mass & baked hull sampling
    const primarySeveredBuilders: MeshSideBuilder[] = [];
    for (const item of pendingSplits) {
      if (item.split.severedBuilder.indices.length >= 3) {
        primarySeveredBuilders.push(item.split.severedBuilder);
      }
    }

    const comWorld = computeAreaWeightedCOM(primarySeveredBuilders);
    if (!comWorld) {
      return null;
    }

    this.severCounter++;
    const severTag = `sever_${this.severCounter}_${zone}`;

    // Create the rigid-body TransformNode centered strictly at true COM in world space
    const severedRoot = new TransformNode(`${severTag}_root`, this.scene);
    severedRoot.parent = this.dismembermentRoot;
    severedRoot.position.copyFrom(comWorld);
    severedRoot.rotationQuaternion = Quaternion.Identity();

    const newSeveredMeshes: Mesh[] = [];
    const replacedStandingMeshes = new Set<Mesh>();
    const pendingExtraIslands: { readonly builder: MeshSideBuilder; readonly sourceOriginal: AbstractMesh }[] = [];

    for (let idx = 0; idx < pendingSplits.length; idx++) {
      const { candidate, split } = pendingSplits[idx];
      const { mesh: srcMesh, sourceOriginal, isExistingSplit } = candidate;

      // Non-destructively hide original mesh on first split
      if (!isExistingSplit) {
        if (!this.originalSnapshots.has(sourceOriginal)) {
          this.originalSnapshots.set(sourceOriginal, {
            mesh: sourceOriginal,
            wasVisible: sourceOriginal.isVisible,
            wasPickable: sourceOriginal.isPickable,
            originalMaterial: sourceOriginal.material,
          });
        }
        sourceOriginal.isVisible = false;
        sourceOriginal.isPickable = false;
      } else if (srcMesh instanceof Mesh) {
        replacedStandingMeshes.add(srcMesh);
      }

      // Build standing remainder mesh (keeps pickability + metadata so sequential cuts work seamlessly)
      if (split.hadAnyStandingTriangles) {
        const standingMesh = buildMeshFromSideBuilder(
          `${severTag}_standing_${idx}`,
          split.standingBuilder,
          this.scene,
          sourceOriginal,
          rigWorldInv ? { matrix: rigWorldInv } : {}
        );
        if (this.subjectRig && !this.subjectRig.isDisposed()) {
          standingMesh.parent = this.subjectRig;
        } else {
          standingMesh.parent = this.dismembermentRoot;
        }
        const origSnap = this.originalSnapshots.get(sourceOriginal);
        standingMesh.isPickable = origSnap ? origSnap.wasPickable : sourceOriginal.isPickable;
        const origMeta =
          sourceOriginal.metadata && typeof sourceOriginal.metadata === 'object'
            ? (sourceOriginal.metadata as Record<string, unknown>)
            : {};
        standingMesh.metadata = {
          ...origMeta,
          isStandingSplitMesh: true,
        };
        this.standingSplitEntries.push({ mesh: standingMesh, sourceOriginal });
      }

      // Build detached falling mesh centered around true COM (strictly non-pickable)
      if (split.severedBuilder.indices.length >= 3) {
        const severedMesh = buildMeshFromSideBuilder(
          `${severTag}_detached_${idx}`,
          split.severedBuilder,
          this.scene,
          sourceOriginal,
          { offset: comWorld }
        );
        severedMesh.parent = severedRoot;
        severedMesh.isPickable = false;
        severedMesh.metadata = {
          isDismembermentVisual: true,
          isSeveredPart: true,
          severZone: zone,
        };
        newSeveredMeshes.push(severedMesh);
      }

      for (const extraBuilder of split.extraDetachedBuilders) {
        if (extraBuilder.indices.length >= 3) {
          pendingExtraIslands.push({ builder: extraBuilder, sourceOriginal });
        }
      }
    }

    // Dispose superseded intermediate standing split meshes from previous cuts
    if (replacedStandingMeshes.size > 0) {
      for (let i = this.standingSplitEntries.length - 1; i >= 0; i--) {
        const entry = this.standingSplitEntries[i];
        if (replacedStandingMeshes.has(entry.mesh)) {
          if (!entry.mesh.isDisposed()) {
            entry.mesh.material = null; // NEVER dispose shared original character materials
            entry.mesh.dispose(false, false);
          }
          this.standingSplitEntries.splice(i, 1);
        }
      }
    }

    // Migrate any earlier standing stump caps that now belong to the newly severed upper body
    // (e.g. left_arm severed first, then torso_waist bisected -> shoulder stump cap falls with upper torso!)
    if (zone === 'torso_waist' || zone === 'neck_head') {
      severedRoot.computeWorldMatrix(true);
      const severedRootInv = severedRoot.getWorldMatrix().clone();
      severedRootInv.invert();

      const migrateCapToSeveredRoot = (cap: Mesh) => {
        if (cap.isDisposed()) return;
        cap.computeWorldMatrix(true);
        const worldMat = cap.getWorldMatrix().clone();
        const localMat = worldMat.multiply(severedRootInv);
        const pos = new Vector3();
        const rot = new Quaternion();
        const scl = new Vector3();
        localMat.decompose(scl, rot, pos);
        cap.parent = severedRoot;
        cap.position.copyFrom(pos);
        cap.rotationQuaternion = rot;
        cap.scaling.copyFrom(scl);
        cap.isPickable = false;
        newSeveredMeshes.push(cap);
      };

      for (const prevStump of this.activeStumps) {
        if (prevStump.detachedWithParent) continue;
        const isArmStumpOnTorsoCut =
          zone === 'torso_waist' && (prevStump.zone === 'left_arm' || prevStump.zone === 'right_arm');
        const signedD = Vector3.Dot(
          prevStump.stumpWorldPosition.subtract(params.planePoint),
          severedNormal
        );
        if (isArmStumpOnTorsoCut || signedD > PLANE_SPLIT_EPSILON) {
          prevStump.detachedWithParent = true;
          migrateCapToSeveredRoot(prevStump.stumpCapMesh);
          for (const extraCap of prevStump.extraStumpCapMeshes) {
            migrateCapToSeveredRoot(extraCap);
          }
        }
      }
    }

    // Build per-island tight anatomical stump caps (NEVER bridging empty air!)
    const capProfile = getCrossSectionProfile(zone, subRegion);
    const assets = getCrossSectionAssets(this.scene);
    const capMaterial = assets.materials[capProfile];

    const capBoundarySource = coreBoundaryPoints.length >= 4 ? coreBoundaryPoints : allBoundaryPoints;
    const capFrames = buildCrossSectionFramesPerIsland(
      capBoundarySource,
      params.planePoint,
      severedNormal,
      zone,
      subRegion,
      scale,
      bounds
    );
    const capFrame = capFrames[0];

    const standingCapMeshes: Mesh[] = [];
    const severedCapMeshes: Mesh[] = [];

    for (let fIdx = 0; fIdx < capFrames.length; fIdx++) {
      const frame = capFrames[fIdx];
      const suffix = fIdx === 0 ? '' : `_island_${fIdx}`;

      const sCap = buildCrossSectionCapMesh(
        `${severTag}_stump_cap${suffix}`,
        frame,
        1,
        capMaterial,
        this.scene,
        Vector3.Zero(),
        zone,
        rigWorldInv
      );
      if (this.subjectRig && !this.subjectRig.isDisposed()) {
        sCap.parent = this.subjectRig;
      } else {
        sCap.parent = this.dismembermentRoot;
      }
      sCap.isPickable = false;
      standingCapMeshes.push(sCap);

      const dCap = buildCrossSectionCapMesh(
        `${severTag}_severed_cap${suffix}`,
        frame,
        -1,
        capMaterial,
        this.scene,
        comWorld,
        zone
      );
      dCap.parent = severedRoot;
      dCap.isPickable = false;
      severedCapMeshes.push(dCap);
      newSeveredMeshes.push(dCap);
    }

    const standingCapMesh = standingCapMeshes[0];
    const severedCapMesh = severedCapMeshes[0];

    // Hide severed upper internal organs & clip straddling organs cleanly on torso_waist / neck_head
    let clippedOrgans = false;
    let hiddenOrganMeshes: AbstractMesh[] = [];
    if ((zone === 'torso_waist' || zone === 'neck_head') && organsRig) {
      const organRes = this.applyOrganSevering(organsRig, capFrame.centerWorld, severedNormal);
      clippedOrgans = organRes.clippedAny;
      hiddenOrganMeshes = organRes.hiddenMeshes;
    }

    // Compute exact world-space arterial spurt points on the primary standing stump cross-section
    const arterialSpurtPoints = this.computeArterialSpurtPoints(zone, subRegion, capFrame);

    // Register severed zone and active stump record
    this.severedZones.add(zone);
    this.activeStumps.push({
      zone,
      subRegion,
      stumpWorldPosition: capFrame.centerWorld.clone(),
      stumpOutwardNormal: severedNormal.clone(),
      arterialSpurtPoints,
      stumpCapMesh: standingCapMesh,
      extraStumpCapMeshes: standingCapMeshes.slice(1),
      detachedWithParent: false,
    });

    // Sample 8–12 real convex boundary points from actual baked vertices (no empty-air AABB corners!)
    const { hullPoints, inertiaR2, flatRestHeight } = sampleBakedConvexHullPoints(
      primarySeveredBuilders,
      comWorld,
      this.worldScale
    );

    // Compute realistic initial shear separation impulse, angular spin, and topple bias
    const { velocity, angularVelocity, toppleBiasAxis } = this.computeInitialImpulse(
      zone,
      params.slashDirection,
      severedNormal,
      params.swingForceN
    );

    this.severedParts.push({
      zone,
      subRegion,
      root: severedRoot,
      meshes: newSeveredMeshes,
      capMesh: severedCapMesh,
      velocity,
      angularVelocity,
      hullPoints,
      inertiaR2,
      flatRestHeight,
      toppleBiasAxis,
      hasHitFloor: false,
      hasBodyImpactBlood: false,
      settled: false,
      settleTimer: 0,
    });

    // Spawn independent gravity-driven falling bodies for any isolated detached limb islands
    for (let eIdx = 0; eIdx < pendingExtraIslands.length; eIdx++) {
      const extra = pendingExtraIslands[eIdx];
      const extraCom = computeAreaWeightedCOM([extra.builder]);
      if (!extraCom) continue;

      const extraRoot = new TransformNode(`${severTag}_island_${eIdx}_root`, this.scene);
      extraRoot.parent = this.dismembermentRoot;
      extraRoot.position.copyFrom(extraCom);
      extraRoot.rotationQuaternion = Quaternion.Identity();

      const extraMesh = buildMeshFromSideBuilder(
        `${severTag}_island_${eIdx}_mesh`,
        extra.builder,
        this.scene,
        extra.sourceOriginal,
        { offset: extraCom }
      );
      extraMesh.parent = extraRoot;
      extraMesh.isPickable = false;
      extraMesh.metadata = {
        isDismembermentVisual: true,
        isSeveredPart: true,
        severZone: zone,
      };

      const extraHull = sampleBakedConvexHullPoints([extra.builder], extraCom, this.worldScale);
      const extraVel = velocity.scale(0.65);
      extraVel.y = Math.min(extraVel.y, 0.1 * this.worldScale);
      const extraAng = angularVelocity.scale(0.85);

      this.severedParts.push({
        zone,
        subRegion,
        root: extraRoot,
        meshes: [extraMesh],
        capMesh: null,
        velocity: extraVel,
        angularVelocity: extraAng,
        hullPoints: extraHull.hullPoints,
        inertiaR2: extraHull.inertiaR2,
        flatRestHeight: extraHull.flatRestHeight,
        toppleBiasAxis: toppleBiasAxis.clone(),
        hasHitFloor: false,
        hasBodyImpactBlood: true,
        settled: false,
        settleTimer: 0,
      });
    }

    return {
      eligibility,
      zone,
      subRegion,
      stumpWorldPosition: capFrame.centerWorld.clone(),
      stumpOutwardNormal: severedNormal.clone(),
      arterialSpurtPoints,
      severedPartRoot: severedRoot,
      severedPartCenterOfMass: comWorld.clone(),
      stumpCapMesh: standingCapMesh,
      severedCapMesh,
      cutPlanePoint: capFrame.centerWorld.clone(),
      cutPlaneNormal: severedNormal.clone(),
      clippedOrgans,
      hiddenOrganMeshes,
      affectedMeshCount: pendingSplits.length,
    };
  }

  /**
   * Advances multi-point rigid-body falling, floor collision, toppling, and settling physics
   * for all active severed parts. Clamps `dt <= 0.05`, sub-steps when needed, and performs
   * ZERO per-frame heap allocations during steady 60fps simulation.
   */
  update(dt: number): void {
    if (this.disposed || this.severedParts.length === 0) return;

    const clampedDt = Math.max(0, Math.min(MAX_PHYSICS_DT, Number.isFinite(dt) ? dt : 0));
    if (clampedDt <= 1e-6) return;

    const subSteps = clampedDt > 0.022 ? 2 : 1;
    const subDt = clampedDt / subSteps;

    const gravityMag = Math.abs(DEFAULT_GRAVITY_MPS2) * this.worldScale;
    const gravityAcc = -gravityMag;
    const floorY = this.floorY + 0.004 * this.worldScale;
    const minBounceSpeed = 0.34 * this.worldScale;
    const hitCallbackThreshold = 0.24 * this.worldScale;
    const bodyImpactThreshold = 0.68 * this.worldScale;
    const settleLinSpeedSq = (0.032 * this.worldScale) * (0.032 * this.worldScale);
    const settleAngSpeedSq = 0.10 * 0.10;
    const maxAngSpeed = 14.0;
    const maxAngSpeedSq = maxAngSpeed * maxAngSpeed;
    const contactSlop = 0.004 * this.worldScale;

    for (let i = 0; i < this.severedParts.length; i++) {
      const part = this.severedParts[i];
      if (part.settled || part.root.isDisposed()) continue;

      const q = part.root.rotationQuaternion ?? (part.root.rotationQuaternion = Quaternion.Identity());
      const hull = part.hullPoints;
      const hullLen = hull.length;
      const invInertiaR2 = 1 / Math.max(0.004, part.inertiaR2);

      for (let step = 0; step < subSteps; step++) {
        // 1. Gravity & light air drag
        part.velocity.y += gravityAcc * subDt;
        const airDrag = Math.exp(-0.26 * subDt);
        part.velocity.x *= airDrag;
        part.velocity.z *= airDrag;

        // 2. Linear position integration
        part.root.position.x += part.velocity.x * subDt;
        part.root.position.y += part.velocity.y * subDt;
        part.root.position.z += part.velocity.z * subDt;

        // 3. Angular velocity integration onto rotationQuaternion (zero allocations)
        const wx = part.angularVelocity.x;
        const wy = part.angularVelocity.y;
        const wz = part.angularVelocity.z;
        const halfDt = 0.5 * subDt;

        this.tmpSpinDelta.set(
          halfDt * (wx * q.w + wy * q.z - wz * q.y),
          halfDt * (wy * q.w + wz * q.x - wx * q.z),
          halfDt * (wz * q.w + wx * q.y - wy * q.x),
          halfDt * (-wx * q.x - wy * q.y - wz * q.z)
        );
        q.x += this.tmpSpinDelta.x;
        q.y += this.tmpSpinDelta.y;
        q.z += this.tmpSpinDelta.z;
        q.w += this.tmpSpinDelta.w;
        q.normalize();

        // 4. Multi-point hull floor collision evaluation against ALL sampled convex boundary vertices
        const px = part.root.position.x;
        const py = part.root.position.y;
        const pz = part.root.position.z;

        let maxPen = 0;
        let contactCount = 0;
        let sumRx = 0;
        let sumRz = 0;
        let deepestRx = 0;
        let deepestRz = 0;
        let deepestDownSpeed = 0;

        for (let c = 0; c < hullLen; c++) {
          hull[c].rotateByQuaternionToRef(q, this.tmpCorner);
          const wyPt = py + this.tmpCorner.y;
          const pen = floorY - wyPt;
          if (pen > -contactSlop) {
            contactCount++;
            sumRx += this.tmpCorner.x;
            sumRz += this.tmpCorner.z;
            if (pen > maxPen) {
              maxPen = pen;
              deepestRx = this.tmpCorner.x;
              deepestRz = this.tmpCorner.z;
              // Point vertical velocity: (v + w x r).y = vy + (wz * rx - wx * rz)
              const ptVy =
                part.velocity.y +
                (part.angularVelocity.z * this.tmpCorner.x - part.angularVelocity.x * this.tmpCorner.z);
              deepestDownSpeed = -ptVy;
            }
          }
        }

        if (contactCount > 0) {
          // Hard positional projection: NO hull point ever sinks below floorY
          if (maxPen > 0) {
            part.root.position.y += maxPen;
          }

          // Trigger floor blood splatter + expanding floor pool on impact
          const hitWorldX = px + deepestRx;
          const hitWorldZ = pz + deepestRz;
          if (!part.hasHitFloor && deepestDownSpeed >= hitCallbackThreshold) {
            part.hasHitFloor = true;
            const hitDistFromComXZ = Math.hypot(deepestRx, deepestRz);
            // If a peripheral hand/arm tip hit first far from torso COM, allow 1 body-slam pool when torso impacts
            if (part.zone !== 'torso_waist' || hitDistFromComXZ <= 0.22 * this.worldScale) {
              part.hasBodyImpactBlood = true;
            }
            if (this.onSeveredPartHitFloor) {
              this.tmpContactWorld.set(hitWorldX, floorY, hitWorldZ);
              this.onSeveredPartHitFloor(this.tmpContactWorld.clone(), part.zone);
            }
          } else if (
            part.hasHitFloor &&
            !part.hasBodyImpactBlood &&
            deepestDownSpeed >= bodyImpactThreshold &&
            Math.hypot(deepestRx, deepestRz) <= 0.24 * this.worldScale
          ) {
            part.hasBodyImpactBlood = true;
            if (this.onSeveredPartHitFloor) {
              this.tmpContactWorld.set(px, floorY, pz);
              this.onSeveredPartHitFloor(this.tmpContactWorld.clone(), part.zone);
            }
          }

          // Multi-point rigid-body normal impulse & corrective angular torque distribution
          const invContacts = 1 / contactCount;
          for (let c = 0; c < hullLen; c++) {
            hull[c].rotateByQuaternionToRef(q, this.tmpCorner);
            const wyPt = part.root.position.y + this.tmpCorner.y;
            if (floorY - wyPt <= -contactSlop) continue;

            const rx = this.tmpCorner.x;
            const rz = this.tmpCorner.z;
            const ptVy =
              part.velocity.y + (part.angularVelocity.z * rx - part.angularVelocity.x * rz);

            if (ptVy < 0) {
              const e = -ptVy > minBounceSpeed ? FLOOR_RESTITUTION : 0.0;
              const leverSq = rx * rx + rz * rz;
              const denom = 1.0 + leverSq * invInertiaR2;
              const jn = ((-(1.0 + e) * ptVy) / denom) * invContacts;

              part.velocity.y += jn;
              // Exact Babylon-verified rigid-body floor reaction torque: r x (0, jn, 0) = (-rz*jn, 0, +rx*jn)
              part.angularVelocity.x += -rz * jn * invInertiaR2;
              part.angularVelocity.z += rx * jn * invInertiaR2;
            }
          }

          if (part.velocity.y < 0) {
            part.velocity.y = 0;
          }

          // Continuous gravitational toppling torque from average support point so upright bodies
          // topple naturally flat onto back/side/chest instead of balancing on a narrow stump
          const avgRx = sumRx * invContacts;
          const avgRz = sumRz * invContacts;
          const supportOffsetSq = avgRx * avgRx + avgRz * avgRz;
          const comAboveFloor = part.root.position.y - floorY;

          if (supportOffsetSq > 1e-5) {
            const toppleImpulse = gravityMag * subDt * invInertiaR2;
            this.tmpTorque.set(-avgRz * toppleImpulse, 0, avgRx * toppleImpulse);
            part.angularVelocity.addInPlace(this.tmpTorque);
          } else if (contactCount <= 2 && comAboveFloor > part.flatRestHeight * 1.32) {
            // Break unstable dead-center vertical balance gently along slash tilt axis
            const nudge = 2.6 * subDt;
            part.angularVelocity.x += part.toppleBiasAxis.x * nudge;
            part.angularVelocity.z += part.toppleBiasAxis.z * nudge;
          }

          // Realistic damped ground sliding friction & rotational rolling resistance
          const slideRate = contactCount >= 3 ? 11.5 : 8.5;
          const slideFriction = Math.exp(-slideRate * subDt);
          part.velocity.x *= slideFriction;
          part.velocity.z *= slideFriction;

          const spinRate = contactCount >= 3 ? 9.5 : 5.4;
          const spinFriction = Math.exp(-spinRate * subDt);
          part.angularVelocity.scaleInPlace(spinFriction);

          // Safety clamp against extreme corner-impulse angular spikes
          const angSqAfter = part.angularVelocity.lengthSquared();
          if (angSqAfter > maxAngSpeedSq) {
            part.angularVelocity.scaleInPlace(maxAngSpeed / Math.sqrt(angSqAfter));
          }

          // Settle detection: only freeze once flat/supported and motion has decayed naturally
          const linSpeedSq =
            part.velocity.x * part.velocity.x +
            part.velocity.y * part.velocity.y +
            part.velocity.z * part.velocity.z;
          const isStableSupport = contactCount >= 3 || comAboveFloor <= part.flatRestHeight * 1.45;

          if (isStableSupport && linSpeedSq < settleLinSpeedSq && angSqAfter < settleAngSpeedSq) {
            part.settleTimer += subDt;
            if (part.settleTimer >= 0.28) {
              part.velocity.set(0, 0, 0);
              part.angularVelocity.set(0, 0, 0);
              part.settled = true;
              break;
            }
          } else {
            part.settleTimer = 0;
          }
        } else {
          part.settleTimer = 0;
        }
      }
    }
  }

  /**
   * Synchronizes standing split meshes' materials with their original character meshes
   * (useful when X-Ray mode or skin pallor swaps materials on original meshes).
   */
  syncStandingMaterialsFromOriginals(): void {
    for (const entry of this.standingSplitEntries) {
      if (!entry.mesh.isDisposed() && !entry.sourceOriginal.isDisposed()) {
        entry.mesh.material = entry.sourceOriginal.material;
        entry.mesh.visibility = entry.sourceOriginal.visibility;
        entry.mesh.layerMask = entry.sourceOriginal.layerMask;
        entry.mesh.alphaIndex = entry.sourceOriginal.alphaIndex;
      }
    }
  }

  getSeveredZones(): ReadonlySet<SeverableZoneId> {
    return this.severedZones;
  }

  isZoneSevered(zone: SeverableZoneId): boolean {
    return this.severedZones.has(zone);
  }

  hasActiveDismemberment(): boolean {
    return this.severedZones.size > 0;
  }

  getActiveSeveredPartCount(): number {
    return this.severedParts.length;
  }

  getSeveredStumps(): readonly SeveredStumpInfo[] {
    return this.activeStumps.map((s) => ({
      zone: s.zone,
      subRegion: s.subRegion,
      stumpWorldPosition: s.stumpWorldPosition.clone(),
      stumpOutwardNormal: s.stumpOutwardNormal.clone(),
      arterialSpurtPoints: s.arterialSpurtPoints.map((p) => ({
        ...p,
        worldPosition: p.worldPosition.clone(),
        outwardNormal: p.outwardNormal.clone(),
      })),
      stumpCapMesh: s.stumpCapMesh,
      detachedWithParent: s.detachedWithParent,
    }));
  }

  getStumpInfo(zone: SeverableZoneId): SeveredStumpInfo | null {
    const found = this.activeStumps.find((s) => s.zone === zone);
    if (!found) return null;
    return {
      zone: found.zone,
      subRegion: found.subRegion,
      stumpWorldPosition: found.stumpWorldPosition.clone(),
      stumpOutwardNormal: found.stumpOutwardNormal.clone(),
      arterialSpurtPoints: found.arterialSpurtPoints.map((p) => ({
        ...p,
        worldPosition: p.worldPosition.clone(),
        outwardNormal: p.outwardNormal.clone(),
      })),
      stumpCapMesh: found.stumpCapMesh,
      detachedWithParent: found.detachedWithParent,
    };
  }

  /**
   * 100% clean non-destructive reset:
   * - Disposes all generated standing split meshes, severed parts, and stump caps.
   * - Clears temporary `clipPlane = null` on all clipped organ materials.
   * - Restores every original `.glb` character mesh's exact visibility & pickability.
   */
  reset(): void {
    // 1. Restore organ clip planes & mark materials dirty so shader defines recompile cleanly
    for (const rec of this.clippedOrganMaterials.values()) {
      rec.material.clipPlane = rec.previousClipPlane;
      rec.material.markAsDirty(Material.MiscDirtyFlag);
    }
    this.clippedOrganMaterials.clear();

    // 1b. Restore visibility of all hidden upper/severed organ meshes 100%
    for (const snap of this.hiddenOrganSnapshots.values()) {
      if (!snap.mesh.isDisposed()) {
        snap.mesh.isVisible = snap.wasVisible;
      }
    }
    this.hiddenOrganSnapshots.clear();

    // 2. Dispose all severed parts & detached meshes (detach cached/original materials first!)
    for (const part of this.severedParts) {
      for (const m of part.meshes) {
        if (!m.isDisposed()) {
          m.material = null;
          m.dispose(false, false);
        }
      }
      if (part.capMesh && !part.capMesh.isDisposed()) {
        part.capMesh.material = null;
        part.capMesh.dispose(false, false);
      }
      if (!part.root.isDisposed()) {
        part.root.dispose(false, false);
      }
    }
    this.severedParts.length = 0;

    // 3. Dispose all standing stump caps (primary + any per-island secondary caps)
    for (const stump of this.activeStumps) {
      if (!stump.stumpCapMesh.isDisposed()) {
        stump.stumpCapMesh.material = null;
        stump.stumpCapMesh.dispose(false, false);
      }
      for (const extraCap of stump.extraStumpCapMeshes) {
        if (!extraCap.isDisposed()) {
          extraCap.material = null;
          extraCap.dispose(false, false);
        }
      }
    }
    this.activeStumps.length = 0;

    // 4. Dispose all standing split meshes
    for (const entry of this.standingSplitEntries) {
      if (!entry.mesh.isDisposed()) {
        entry.mesh.material = null;
        entry.mesh.dispose(false, false);
      }
    }
    this.standingSplitEntries.length = 0;

    // 5. Restore all hidden original intact meshes 100%
    for (const snap of this.originalSnapshots.values()) {
      if (!snap.mesh.isDisposed()) {
        snap.mesh.isVisible = snap.wasVisible;
        snap.mesh.isPickable = snap.wasPickable;
      }
    }
    this.originalSnapshots.clear();

    this.severedZones.clear();
    this.severCounter = 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.reset();
    this.disposed = true;
    this.boundOriginals = [];
    this.boundModelBounds = null;
    this.boundOrgansRig = null;
    this.onSeveredPartHitFloor = null;
    if (!this.dismembermentRoot.isDisposed()) {
      this.dismembermentRoot.dispose(false, false);
    }
  }

  // ============================================================================
  // Private Helpers
  // ============================================================================

  private isIgnoredAuxiliaryMesh(mesh: AbstractMesh): boolean {
    const meta = mesh.metadata as {
      isSlashVisual?: boolean;
      isStabVisual?: boolean;
      isDismembermentVisual?: boolean;
      isOrgan?: boolean;
    } | null;
    return Boolean(
      meta && (meta.isSlashVisual || meta.isStabVisual || meta.isDismembermentVisual || meta.isOrgan)
    );
  }

  /**
   * Fast AABB culling so meshes completely outside a limb's anatomical zone or completely
   * on the standing side of a cut plane are untouched (zero wasted cloning on mobile WebGL).
   */
  private meshBoundingBoxMaySever(
    mesh: AbstractMesh,
    zone: SeverableZoneId,
    planePoint: Vector3,
    severedNormal: Vector3,
    bounds: ModelWorldBounds
  ): boolean {
    mesh.computeWorldMatrix(true);
    const bb = mesh.getBoundingInfo().boundingBox;
    const minW = bb.minimumWorld;
    const maxW = bb.maximumWorld;

    const { minY, height, scale, centerX } = getBoundsMetrics(bounds);
    const minY162 = ((minW.y - minY) / height) * REFERENCE_CHARACTER_HEIGHT_M;
    const maxY162 = ((maxW.y - minY) / height) * REFERENCE_CHARACTER_HEIGHT_M;
    const minRelX162 = (minW.x - centerX) / scale;
    const maxRelX162 = (maxW.x - centerX) / scale;

    // On torso_waist or neck_head, NEVER skip head/hair meshes or hanging arm/hand/glove meshes
    // even if their AABB lies below planePoint.y — they must fall intact with the upper body!
    if (zone === 'torso_waist') {
      if (isHeadOrHairMesh(mesh)) return true;
      const maxAbsX162 = Math.max(Math.abs(minRelX162), Math.abs(maxRelX162));
      if (maxY162 >= 0.60 && maxAbsX162 > 0.175) return true;
    } else if (zone === 'neck_head') {
      if (isHeadOrHairMesh(mesh)) return true;
    }

    // Maximum signed distance of the 8 world AABB corners along severedNormal
    const px = severedNormal.x >= 0 ? maxW.x : minW.x;
    const py = severedNormal.y >= 0 ? maxW.y : minW.y;
    const pz = severedNormal.z >= 0 ? maxW.z : minW.z;
    const maxSignedDist =
      (px - planePoint.x) * severedNormal.x +
      (py - planePoint.y) * severedNormal.y +
      (pz - planePoint.z) * severedNormal.z;

    if (maxSignedDist <= -0.005) {
      return false;
    }

    if (zone === 'torso_waist' || zone === 'neck_head') {
      return true;
    }

    if (zone === 'right_arm') {
      return maxY162 >= 0.58 && minY162 <= 1.46 && maxRelX162 >= 0.10;
    }
    if (zone === 'left_arm') {
      return maxY162 >= 0.58 && minY162 <= 1.46 && minRelX162 <= -0.10;
    }
    if (zone === 'right_leg') {
      return minY162 <= 0.90 && maxRelX162 >= -0.01;
    }
    return minY162 <= 0.90 && minRelX162 <= 0.01;
  }

  /**
   * Inspects EVERY procedural organ mesh from `organBuilder.ts` on `torso_waist` or `neck_head`:
   * - Any organ lying on the severed/upper side of the cut plane is cleanly hidden so ZERO organs float in mid-air.
   * - Any organ straddling the cut plane receives an oriented Babylon.js `clipPlane` discarding the severed half cleanly.
   * - All hidden visibility states & clipPlanes are restored 100% on `reset()`.
   */
  private applyOrganSevering(
    organsRig: BuiltOrgansRig,
    planePoint: Vector3,
    severedNormal: Vector3
  ): { readonly clippedAny: boolean; readonly hiddenMeshes: AbstractMesh[] } {
    organsRig.organRoot.computeWorldMatrix(true);

    // Inset clip plane 1 mm inside the standing stump so clipped viscera never poke through the stump cap
    const insetPlanePoint = planePoint.subtract(severedNormal.scale(0.001));
    // Babylon.js discards fragments with dot(worldPos, clipPlane) > 0
    const clipPlane = Plane.FromPositionAndNormal(insetPlanePoint, severedNormal);

    let clippedAny = false;
    const hiddenMeshes: AbstractMesh[] = [];
    const nx = severedNormal.x;
    const ny = severedNormal.y;
    const nz = severedNormal.z;
    const px = planePoint.x;
    const py = planePoint.y;
    const pz = planePoint.z;

    const targetVisuals = organsRig.allVisualMeshes ?? organsRig.allOrganMeshes;
    for (const organMesh of targetVisuals) {
      if (!organMesh || organMesh.isDisposed()) continue;

      organMesh.computeWorldMatrix(true);
      organMesh.refreshBoundingInfo(false, false);
      const bb = organMesh.getBoundingInfo().boundingBox;
      const minW = bb.minimumWorld;
      const maxW = bb.maximumWorld;
      const centerW = bb.centerWorld;

      const minCornerX = nx >= 0 ? minW.x : maxW.x;
      const minCornerY = ny >= 0 ? minW.y : maxW.y;
      const minCornerZ = nz >= 0 ? minW.z : maxW.z;
      const minSignedDist =
        (minCornerX - px) * nx + (minCornerY - py) * ny + (minCornerZ - pz) * nz;

      const maxCornerX = nx >= 0 ? maxW.x : minW.x;
      const maxCornerY = ny >= 0 ? maxW.y : minW.y;
      const maxCornerZ = nz >= 0 ? maxW.z : minW.z;
      const maxSignedDist =
        (maxCornerX - px) * nx + (maxCornerY - py) * ny + (maxCornerZ - pz) * nz;

      const centerSignedDist =
        (centerW.x - px) * nx + (centerW.y - py) * ny + (centerW.z - pz) * nz;

      const isFullyOrMostlySevered =
        minSignedDist >= -0.004 || (centerSignedDist > 0.004 && minSignedDist > -0.028);

      if (isFullyOrMostlySevered) {
        if (!this.hiddenOrganSnapshots.has(organMesh)) {
          this.hiddenOrganSnapshots.set(organMesh, {
            mesh: organMesh,
            wasVisible: organMesh.isVisible,
          });
        }
        organMesh.isVisible = false;
        hiddenMeshes.push(organMesh);
        clippedAny = true;
      }

      // Apply clipPlane to any straddling or upper organ material (harmless to lower-only organs where fClipDistance < 0)
      if (maxSignedDist > 0.001 && organMesh.material) {
        const mat = organMesh.material;
        if (!this.clippedOrganMaterials.has(mat)) {
          this.clippedOrganMaterials.set(mat, {
            material: mat,
            previousClipPlane: mat.clipPlane ?? null,
          });
        }
        mat.clipPlane = clipPlane;
        mat.markAsDirty(Material.MiscDirtyFlag);
        clippedAny = true;
      }
    }

    return { clippedAny, hiddenMeshes };
  }

  private computeArterialSpurtPoints(
    zone: SeverableZoneId,
    subRegion: SeverSubRegion,
    frame: CapFrame
  ): ArterialSpurtPoint[] {
    const specs = getArterialVesselSpecs(zone, subRegion);
    const points: ArterialSpurtPoint[] = [];

    for (const s of specs) {
      const worldPos = frame.centerWorld
        .add(frame.uAxis.scale(s.uFrac * frame.radiusU))
        .add(frame.vAxis.scale(s.vFrac * frame.radiusV))
        .add(frame.normal.scale(0.002));

      const outDir = frame.normal
        .add(frame.uAxis.scale(s.angleTiltU))
        .add(frame.vAxis.scale(s.angleTiltV))
        .normalize();

      points.push({
        vesselName: s.name,
        vesselNameTh: s.nameTh,
        worldPosition: worldPos,
        outwardNormal: outDir,
        pressureFactor: s.pressureFactor,
        pulseBpmScale: 1.0,
      });
    }

    return points;
  }

  private computeInitialImpulse(
    zone: SeverableZoneId,
    slashDirection: Vector3,
    severedNormal: Vector3,
    swingForceN: number
  ): {
    readonly velocity: Vector3;
    readonly angularVelocity: Vector3;
    readonly toppleBiasAxis: Vector3;
  } {
    const slashUnit =
      isFiniteVec3(slashDirection) && slashDirection.lengthSquared() > 1e-6
        ? slashDirection.clone().normalize()
        : Vector3.Cross(Vector3.Up(), severedNormal).lengthSquared() > 1e-4
          ? Vector3.Cross(Vector3.Up(), severedNormal).normalize()
          : Vector3.Right();

    // Project slash onto the cut plane for realistic clean shear sliding off the stump
    const shearDir = slashUnit.subtract(severedNormal.scale(Vector3.Dot(slashUnit, severedNormal)));
    if (shearDir.lengthSquared() > 1e-5) {
      shearDir.normalize();
    } else {
      shearDir.copyFrom(slashUnit);
    }

    const forceFactor = Math.max(0.7, Math.min(1.65, (Number.isFinite(swingForceN) ? swingForceN : 900) / 900));

    // Biomechanical mass scaling: torso slides cleanly off waist stump and tilts/topples heavily
    let shearSpeed = 1.15;
    let recoilSpeed = 0.28;
    let liftSpeed = 0.14;
    let spinMag = 3.1;

    if (zone === 'torso_waist') {
      shearSpeed = 0.92;
      recoilSpeed = 0.12;
      liftSpeed = 0.04;
      spinMag = 2.15;
    } else if (zone === 'neck_head') {
      shearSpeed = 1.38;
      recoilSpeed = 0.36;
      liftSpeed = 0.22;
      spinMag = 4.2;
    } else if (zone === 'left_leg' || zone === 'right_leg') {
      shearSpeed = 0.86;
      recoilSpeed = 0.24;
      liftSpeed = 0.08;
      spinMag = 2.1;
    }

    const scale = this.worldScale;
    const velocity = shearDir
      .scale(shearSpeed * forceFactor * scale)
      .add(severedNormal.scale(recoilSpeed * forceFactor * scale));
    velocity.y += liftSpeed * forceFactor * scale;

    // Spin axis tips the severed upper torso/limb cleanly in the slash direction so it topples naturally
    let spinAxis = Vector3.Cross(severedNormal, shearDir);
    if (spinAxis.lengthSquared() < 1e-4) {
      spinAxis = Vector3.Cross(Vector3.Up(), shearDir);
    }
    if (spinAxis.lengthSquared() < 1e-4) {
      spinAxis = Vector3.Right();
    } else {
      spinAxis.normalize();
    }

    // Subtle secondary pitch/roll asymmetry ensures torso topples naturally onto back/side/chest
    const toppleBiasAxis = new Vector3(spinAxis.x, 0, spinAxis.z);
    if (toppleBiasAxis.lengthSquared() < 1e-4) {
      toppleBiasAxis.set(1, 0, 0.35).normalize();
    } else {
      toppleBiasAxis.normalize();
    }

    const angularVelocity = spinAxis.scale(spinMag * forceFactor);
    if (zone === 'torso_waist') {
      // Slight backward/forward tumble bias so upper torso never falls dead-vertical onto flat stump
      angularVelocity.x += (angularVelocity.x >= 0 ? 0.45 : -0.45);
    }

    return { velocity, angularVelocity, toppleBiasAxis };
  }
}
