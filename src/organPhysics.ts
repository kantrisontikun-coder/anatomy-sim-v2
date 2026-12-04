import {
  AbstractMesh,
  Matrix,
  Node,
  Quaternion,
  TransformNode,
  Vector3,
} from '@babylonjs/core';

/**
 * Anatomical organ classification used to assign physiological animations
 * and biomechanically tuned soft-body spring-damper parameters.
 */
export type OrganPhysicsCategory =
  | 'heart'
  | 'lung_left'
  | 'lung_right'
  | 'liver'
  | 'stomach'
  | 'intestines'
  | 'spleen'
  | 'kidney_left'
  | 'kidney_right'
  | 'diaphragm'
  | 'vessels'
  | 'other';

/**
 * Dynamic physiological state fed into {@link OrganPhysicsController.setPhysiologyState}.
 */
export interface OrganPhysiologyState {
  /** Cumulative blood loss in milliliters (0 .. 5000 mL). */
  bloodLossMl: number;
  /**
   * Optional explicit blood loss percentage (0 .. 100).
   * When provided, takes precedence over deriving percentage from `bloodLossMl`.
   */
  bloodLossPct: number | null;
  /**
   * Optional explicit heart rate override in BPM.
   * Pass `null` to compute BPM automatically from cumulative blood loss (72 -> 145 BPM).
   */
  heartRateBpm: number | null;
  /**
   * Optional explicit respiratory rate override in breaths/min.
   * Pass `null` to compute RR automatically from cumulative blood loss (14 -> 32 /min).
   */
  respiratoryRate: number | null;
  /** Fatal myocardial trauma flag: transitions heart into weak fibrillation then cardiac arrest. */
  heartFatalTrauma: boolean;
  /** Direct ventricular fibrillation state (weak high-frequency chaotic quivering). */
  heartFibrillation: boolean;
  /** Complete cardiac arrest / asystole (stops cardiac contraction & arterial pulse). */
  cardiacArrest: boolean;
  /** Pericardial tamponade severity (0 .. 1), dampening ventricular excursion. */
  cardiacTamponade: number;
  /** Left lung puncture / pneumothorax flag (`boolean`) or graded collapse severity (`0 .. 1`). */
  leftLungPneumothorax: boolean | number;
  /** Right lung puncture / pneumothorax flag (`boolean`) or graded collapse severity (`0 .. 1`). */
  rightLungPneumothorax: boolean | number;
  /** Enables subtle slow GI peristalsis on stomach and intestines (default `true`). */
  peristalsisEnabled: boolean;
  /** Pauses physiological phase progression while keeping transforms valid. */
  paused: boolean;
}

/**
 * Resolved real-time physiological telemetry exposed for inspection or HUD sync.
 */
export interface ResolvedPhysiologySnapshot {
  readonly effectiveBloodLossPct: number;
  readonly effectiveHeartRateBpm: number;
  readonly effectiveRespiratoryRate: number;
  readonly cardiacMode: 'sinus' | 'tachycardia' | 'fibrillation' | 'arrest';
  readonly leftLungCollapse: number;
  readonly rightLungCollapse: number;
}

/**
 * External procedural vitality offset source (e.g. {@link OrganVitalityController})
 * that owns physiological rhythms so {@link OrganPhysicsController} layers recoil springs cleanly on top.
 */
export interface ExternalVitalitySource {
  readMeshVitalityOffset(
    mesh: AbstractMesh,
    outPos: Vector3,
    outScale: Vector3,
    outRot: Vector3
  ): boolean;
  getBreathWave(): number;
}

/**
 * Configuration options for {@link OrganPhysicsController}.
 */
export interface OrganPhysicsOptions {
  /** Scene units per centimeter (default `0.01`, i.e., 1 scene unit = 1 meter = 100 cm). */
  worldUnitsPerCm?: number;
  /** Hard global upper ceiling for organ displacement in cm so organs never clip outside ribcage/skin. */
  maxDisplacementCm?: number;
  /** Include auxiliary soft organs (gallbladder, pancreas, esophagus, etc.) for impact recoil (default `true`). */
  includeAuxiliarySoftOrgans?: boolean;
  /** Duration in seconds of ventricular fibrillation before full arrest after fatal heart trauma (default `6.0`). */
  fatalFibrillationDurationSec?: number;
  /** Optional external vitality controller providing base physiological offsets per mesh. */
  externalVitality?: ExternalVitalitySource | null;
}

interface TissuePhysicsProfile {
  /** Effective mass in kg (scales inertia and impulse velocity response). */
  readonly massKg: number;
  /** Linear restoring spring stiffness (N/m equivalent in local units). */
  readonly linearStiffness: number;
  /** Linear damping ratio (zeta: 0.35 = jiggly soft tissue, 0.85 = heavily damped). */
  readonly linearDampingRatio: number;
  /** Rotational spring stiffness for jiggle wobble around centroid. */
  readonly rotStiffness: number;
  /** Rotational damping ratio. */
  readonly rotDampingRatio: number;
  /** Elastic squash-and-stretch strain spring stiffness. */
  readonly strainStiffness: number;
  /** Elastic squash-and-stretch damping ratio. */
  readonly strainDampingRatio: number;
  /** Hard displacement clamp for this organ in cm. */
  readonly maxDisplacementCm: number;
  /** Hard rotational wobble clamp in radians. */
  readonly maxRotationRad: number;
  /** Hard dynamic spring strain amplitude clamp (fraction of scale, e.g. 0.08 = ±8%). */
  readonly maxStrain: number;
  /** Multiplier for external impact shockwave coupling. */
  readonly impactCoupling: number;
  /** Multiplier for model-motion inertial lag coupling. */
  readonly inertiaCoupling: number;
}

interface TrackedOrganEntry {
  readonly mesh: AbstractMesh;
  readonly category: OrganPhysicsCategory;
  readonly profile: TissuePhysicsProfile;
  readonly phaseSeed: number;
  /** Rest local position. */
  readonly restPosition: Vector3;
  /** Rest local Euler rotation (used when mesh does not use `rotationQuaternion`). */
  readonly restRotation: Vector3;
  /** Rest local quaternion (cloned from `rotationQuaternion` or baked from `restRotation`). */
  readonly restQuaternion: Quaternion;
  /** True if the mesh originally used `rotationQuaternion`. */
  readonly usesQuaternion: boolean;
  /** Rest local scaling. */
  readonly restScaling: Vector3;
  /** Geometry centroid in mesh-local vertex space (critical for offset-baked organ meshes). */
  readonly localCentroid: Vector3;
  /** Rest centroid in parent space: `restPosition + restQuaternion * (localCentroid * restScaling)`. */
  readonly restParentCentroid: Vector3;

  // Per-organ soft-body damped spring-damper states (parent-local space)
  readonly disp: Vector3;
  readonly vel: Vector3;
  readonly rotDisp: Vector3;
  readonly rotVel: Vector3;
  readonly strainDisp: Vector3;
  readonly strainVel: Vector3;
}

const DEFAULT_WORLD_UNITS_PER_CM = 0.01;
const DEFAULT_MAX_DISPLACEMENT_CM = 1.1;
const MAX_DT_SEC = 0.05;
const TOTAL_BLOOD_VOLUME_ML = 5000;
const BASE_HEART_RATE_BPM = 72;
const MAX_SHOCK_HEART_RATE_BPM = 145;
const BASE_RESPIRATORY_RATE = 14;
const MAX_SHOCK_RESPIRATORY_RATE = 32;

const TISSUE_PROFILES: Readonly<Record<OrganPhysicsCategory, TissuePhysicsProfile>> = {
  // Muscular cardiac pump: firm, brisk recoil, moderate damping
  heart: {
    massKg: 0.35,
    linearStiffness: 185,
    linearDampingRatio: 0.52,
    rotStiffness: 150,
    rotDampingRatio: 0.55,
    strainStiffness: 220,
    strainDampingRatio: 0.5,
    maxDisplacementCm: 0.6,
    maxRotationRad: 0.08,
    maxStrain: 0.075,
    impactCoupling: 1.0,
    inertiaCoupling: 0.85,
  },
  // Spongy air-filled elastic parenchyma: compressible, resilient rebound
  lung_left: {
    massKg: 0.45,
    linearStiffness: 115,
    linearDampingRatio: 0.62,
    rotStiffness: 95,
    rotDampingRatio: 0.65,
    strainStiffness: 135,
    strainDampingRatio: 0.56,
    maxDisplacementCm: 0.65,
    maxRotationRad: 0.06,
    maxStrain: 0.09,
    impactCoupling: 1.05,
    inertiaCoupling: 0.72,
  },
  lung_right: {
    massKg: 0.48,
    linearStiffness: 115,
    linearDampingRatio: 0.62,
    rotStiffness: 95,
    rotDampingRatio: 0.65,
    strainStiffness: 135,
    strainDampingRatio: 0.56,
    maxDisplacementCm: 0.65,
    maxRotationRad: 0.06,
    maxStrain: 0.09,
    impactCoupling: 1.05,
    inertiaCoupling: 0.72,
  },
  // Heavy, dense parenchymal organ: high mass, heavy thud, damped rebound
  liver: {
    massKg: 1.45,
    linearStiffness: 280,
    linearDampingRatio: 0.68,
    rotStiffness: 210,
    rotDampingRatio: 0.7,
    strainStiffness: 260,
    strainDampingRatio: 0.64,
    maxDisplacementCm: 0.72,
    maxRotationRad: 0.065,
    maxStrain: 0.065,
    impactCoupling: 0.9,
    inertiaCoupling: 1.1,
  },
  // Hollow muscular viscus: pliable, noticeably jiggly
  stomach: {
    massKg: 0.42,
    linearStiffness: 92,
    linearDampingRatio: 0.4,
    rotStiffness: 80,
    rotDampingRatio: 0.42,
    strainStiffness: 110,
    strainDampingRatio: 0.38,
    maxDisplacementCm: 0.9,
    maxRotationRad: 0.1,
    maxStrain: 0.095,
    impactCoupling: 1.15,
    inertiaCoupling: 1.15,
  },
  // Soft mesenteric coils: lowest stiffness, soft lingering jiggle
  intestines: {
    massKg: 0.62,
    linearStiffness: 78,
    linearDampingRatio: 0.38,
    rotStiffness: 68,
    rotDampingRatio: 0.4,
    strainStiffness: 95,
    strainDampingRatio: 0.36,
    maxDisplacementCm: 0.95,
    maxRotationRad: 0.09,
    maxStrain: 0.095,
    impactCoupling: 1.2,
    inertiaCoupling: 1.2,
  },
  // Compact vascular solid organ under left ribs
  spleen: {
    massKg: 0.22,
    linearStiffness: 155,
    linearDampingRatio: 0.56,
    rotStiffness: 130,
    rotDampingRatio: 0.58,
    strainStiffness: 175,
    strainDampingRatio: 0.52,
    maxDisplacementCm: 0.68,
    maxRotationRad: 0.08,
    maxStrain: 0.075,
    impactCoupling: 1.0,
    inertiaCoupling: 0.95,
  },
  // Retroperitoneal anchored organs: tightly tethered to posterior wall
  kidney_left: {
    massKg: 0.24,
    linearStiffness: 290,
    linearDampingRatio: 0.76,
    rotStiffness: 240,
    rotDampingRatio: 0.78,
    strainStiffness: 280,
    strainDampingRatio: 0.72,
    maxDisplacementCm: 0.38,
    maxRotationRad: 0.045,
    maxStrain: 0.045,
    impactCoupling: 0.72,
    inertiaCoupling: 0.5,
  },
  kidney_right: {
    massKg: 0.24,
    linearStiffness: 290,
    linearDampingRatio: 0.76,
    rotStiffness: 240,
    rotDampingRatio: 0.78,
    strainStiffness: 280,
    strainDampingRatio: 0.72,
    maxDisplacementCm: 0.38,
    maxRotationRad: 0.045,
    maxStrain: 0.045,
    impactCoupling: 0.72,
    inertiaCoupling: 0.5,
  },
  // Muscular thoraco-abdominal partition
  diaphragm: {
    massKg: 0.3,
    linearStiffness: 220,
    linearDampingRatio: 0.7,
    rotStiffness: 180,
    rotDampingRatio: 0.72,
    strainStiffness: 200,
    strainDampingRatio: 0.66,
    maxDisplacementCm: 0.55,
    maxRotationRad: 0.055,
    maxStrain: 0.06,
    impactCoupling: 0.85,
    inertiaCoupling: 0.65,
  },
  // Major fibrous vessels (aorta, vena cava, iliacs): tethered along spine
  vessels: {
    massKg: 0.28,
    linearStiffness: 320,
    linearDampingRatio: 0.78,
    rotStiffness: 260,
    rotDampingRatio: 0.8,
    strainStiffness: 310,
    strainDampingRatio: 0.74,
    maxDisplacementCm: 0.35,
    maxRotationRad: 0.04,
    maxStrain: 0.055,
    impactCoupling: 0.68,
    inertiaCoupling: 0.45,
  },
  // Auxiliary soft organs (pancreas, gallbladder, esophagus, etc.)
  other: {
    massKg: 0.32,
    linearStiffness: 195,
    linearDampingRatio: 0.62,
    rotStiffness: 160,
    rotDampingRatio: 0.64,
    strainStiffness: 190,
    strainDampingRatio: 0.6,
    maxDisplacementCm: 0.55,
    maxRotationRad: 0.06,
    maxStrain: 0.06,
    impactCoupling: 0.85,
    inertiaCoupling: 0.7,
  },
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return value < min ? min : value > max ? max : value;
}

function isFiniteVec3(v: Vector3): boolean {
  return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}

function readOrganMetadata(mesh: AbstractMesh): {
  organId?: string;
  isSkeleton?: boolean;
  isOrgan?: boolean;
  isMembrane?: boolean;
  organSide?: 'left' | 'right';
} {
  const raw: unknown = mesh.metadata;
  if (typeof raw !== 'object' || raw === null) {
    return {};
  }
  const rec = raw as Record<string, unknown>;
  return {
    organId: typeof rec['organId'] === 'string' ? rec['organId'] : undefined,
    isSkeleton: typeof rec['isSkeleton'] === 'boolean' ? rec['isSkeleton'] : undefined,
    isOrgan: typeof rec['isOrgan'] === 'boolean' ? rec['isOrgan'] : undefined,
    isMembrane: typeof rec['isMembrane'] === 'boolean' ? rec['isMembrane'] : undefined,
    organSide:
      rec['organSide'] === 'left' || rec['organSide'] === 'right'
        ? rec['organSide']
        : undefined,
  };
}

function isExcludedMesh(mesh: AbstractMesh): boolean {
  if (mesh.isDisposed() || mesh.getTotalVertices() <= 0) {
    return true;
  }
  const meta = readOrganMetadata(mesh);
  if (meta.isSkeleton || meta.isMembrane) {
    return true;
  }

  const lower = mesh.name.toLowerCase();
  const parentLower = mesh.parent ? mesh.parent.name.toLowerCase() : '';
  const combined = `${lower} ${parentLower} ${(meta.organId ?? '').toLowerCase()}`;

  // Exclude rigid skeleton and non-organ FX/visual overlay meshes
  const excludedTokens = [
    'ribcage',
    'rib_',
    'sternum',
    'clavicle',
    'spine',
    'vertebra',
    'skull',
    'cranium',
    'skeleton',
    'bone',
    'fx_',
    'decal',
    'wound',
    'blood',
    'pleural',
    'tamponade',
    'hemoperitoneum',
    'trail',
    'pin',
    'marker',
    'slash_',
    'stab_',
    'weapon',
    'bullet',
  ];

  for (const token of excludedTokens) {
    if (combined.includes(token)) {
      return true;
    }
  }
  return false;
}

function detectSideFromTextOrCentroid(text: string, centroidX: number): 'left' | 'right' {
  if (
    text.includes('left') ||
    text.endsWith('_l') ||
    text.includes('_l_') ||
    text.includes('sinister')
  ) {
    return 'left';
  }
  if (
    text.includes('right') ||
    text.endsWith('_r') ||
    text.includes('_r_') ||
    text.includes('dexter')
  ) {
    return 'right';
  }
  // Canonical anatomical Babylon LH space: -X = anatomical left, +X = anatomical right
  return centroidX < 0 ? 'left' : 'right';
}

function classifyOrganMesh(
  mesh: AbstractMesh,
  localCentroid: Vector3,
  includeAuxiliary: boolean
): OrganPhysicsCategory | null {
  if (isExcludedMesh(mesh)) {
    return null;
  }

  const meta = readOrganMetadata(mesh);
  const nameLower = mesh.name.toLowerCase();
  const parentLower = mesh.parent ? mesh.parent.name.toLowerCase() : '';
  const metaIdLower = (meta.organId ?? '').toLowerCase();
  const combined = `${nameLower} ${metaIdLower} ${parentLower}`;

  if (combined.includes('heart') || combined.includes('myocard') || combined.includes('cardiac')) {
    return 'heart';
  }
  if (combined.includes('lung') || combined.includes('pulmon')) {
    const side = meta.organSide ?? detectSideFromTextOrCentroid(nameLower, localCentroid.x);
    return side === 'left' ? 'lung_left' : 'lung_right';
  }
  if (combined.includes('diaphragm')) {
    return 'diaphragm';
  }
  if (combined.includes('liver') || combined.includes('hepat')) {
    return 'liver';
  }
  if (combined.includes('stomach') || combined.includes('gastric')) {
    return 'stomach';
  }
  if (
    combined.includes('intestin') ||
    combined.includes('colon') ||
    combined.includes('bowel') ||
    combined.includes('duoden') ||
    combined.includes('appendix') ||
    combined.includes('cecum') ||
    combined.includes('jejun') ||
    combined.includes('ileum') ||
    combined.includes('rectum')
  ) {
    return 'intestines';
  }
  if (combined.includes('spleen') || combined.includes('splen')) {
    return 'spleen';
  }
  if (combined.includes('kidney') || combined.includes('renal')) {
    const side = meta.organSide ?? detectSideFromTextOrCentroid(nameLower, localCentroid.x);
    return side === 'left' ? 'kidney_left' : 'kidney_right';
  }
  if (
    combined.includes('aorta') ||
    combined.includes('iliac') ||
    combined.includes('vessel') ||
    combined.includes('vena_cava') ||
    combined.includes('venacava') ||
    combined.includes('artery') ||
    combined.includes('vein') ||
    combined.includes('carotid') ||
    combined.includes('jugular')
  ) {
    return 'vessels';
  }

  if (
    includeAuxiliary &&
    (meta.isOrgan ||
      combined.includes('organ_') ||
      combined.includes('pancreas') ||
      combined.includes('gallbladder') ||
      combined.includes('bile') ||
      combined.includes('esophagus') ||
      combined.includes('oesophagus') ||
      combined.includes('bladder') ||
      combined.includes('brain'))
  ) {
    return 'other';
  }

  return null;
}

function hashStringToPhase(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1000) / 1000 * Math.PI * 2;
}

function normalizePneumothoraxFlag(flag: boolean | number): number {
  if (typeof flag === 'boolean') {
    return flag ? 1 : 0;
  }
  return clamp(flag, 0, 1);
}

/**
 * Evaluates a realistic asymmetric cardiac contraction waveform over normalized beat phase `p` in `[0, 1)`.
 * - Rapid ventricular systole (`p = 0.00 .. 0.32`) peaking sharply near `p = 0.14`
 * - Subtle dicrotic notch / valve closure inflection (`p = 0.32 .. 0.42`)
 * - Slower diastolic relaxation/refilling (`p = 0.42 .. 0.86`)
 * - Subtle late-diastolic atrial kick (`p = 0.86 .. 0.98`)
 * Returns contraction magnitude in `[0, 1]` where `1` = peak systolic squeeze.
 */
function evaluateCardiacSystoleCurve(phase01: number): number {
  const p = phase01 - Math.floor(phase01);
  if (p < 0.14) {
    // Rapid isovolumetric contraction & early ejection rise
    const u = p / 0.14;
    return u * u * (3 - 2 * u);
  }
  if (p < 0.34) {
    // Late systolic ejection to aortic valve closure
    const u = (p - 0.14) / 0.2;
    return 1.0 - 0.72 * (u * u * (3 - 2 * u));
  }
  if (p < 0.43) {
    // Subtle dicrotic rebound bump
    const u = (p - 0.34) / 0.09;
    return 0.28 + 0.08 * Math.sin(u * Math.PI) - 0.1 * u;
  }
  if (p < 0.86) {
    // Exponential-like passive diastolic relaxation
    const u = (p - 0.43) / 0.43;
    return 0.18 * Math.pow(1 - u, 1.85);
  }
  // Subtle atrial systole ("atrial kick") pre-loading ventricles
  const u = (p - 0.86) / 0.14;
  return 0.08 * Math.sin(u * Math.PI);
}

/**
 * Evaluates a realistic asymmetric respiratory cycle over normalized phase `p` in `[0, 1)`.
 * - Active inhalation (`p = 0.00 .. 0.38`): smooth sinusoidal lung expansion
 * - Passive exhalation (`p = 0.38 .. 0.86`): smoother exponential-like deflation
 * - End-expiratory resting pause (`p = 0.86 .. 1.00`)
 * Returns inflation level in `[0, 1]`.
 */
function evaluateRespirationCurve(phase01: number): number {
  const p = phase01 - Math.floor(phase01);
  if (p < 0.38) {
    const u = p / 0.38;
    return 0.5 - 0.5 * Math.cos(u * Math.PI);
  }
  if (p < 0.86) {
    const u = (p - 0.38) / 0.48;
    return Math.pow(Math.cos(u * Math.PI * 0.5), 1.55);
  }
  return 0;
}

/**
 * Self-contained real-time physiological and soft-body organ physics controller.
 *
 * Pure Babylon.js math with zero external physics engine overhead and zero per-frame
 * heap allocations, engineered for stable 60fps mobile and desktop performance.
 */
export class OrganPhysicsController {
  private readonly entries: TrackedOrganEntry[] = [];
  private readonly worldUnitsPerCm: number;
  private readonly globalMaxDisplacementCm: number;
  private readonly fatalFibrillationDurationSec: number;
  private readonly externalVitality: ExternalVitalitySource | null;

  private readonly state: OrganPhysiologyState = {
    bloodLossMl: 0,
    bloodLossPct: null,
    heartRateBpm: null,
    respiratoryRate: null,
    heartFatalTrauma: false,
    heartFibrillation: false,
    cardiacArrest: false,
    cardiacTamponade: 0,
    leftLungPneumothorax: false,
    rightLungPneumothorax: false,
    peristalsisEnabled: true,
    paused: false,
  };

  // Continuous physiological phase accumulators
  private elapsedSec = 0;
  private heartPhase01 = 0;
  private breathPhase01 = 0;
  private fatalTraumaElapsedSec = 0;
  private leftCollapseSmooth = 0;
  private rightCollapseSmooth = 0;
  private disposed = false;

  private readonly suspendedMeshes = new Set<AbstractMesh>();
  private upperThoraxSevered = false;
  private xrayVisible = false;
  private lastBreathWave = 0;
  private abdominalHidden = false;

  // Pre-allocated scratch math objects (zero GC allocations during update/impulses)
  private readonly tmpWorldCentroid = new Vector3();
  private readonly tmpDir = new Vector3();
  private readonly tmpOffset = new Vector3();
  private readonly tmpRadial = new Vector3();
  private readonly tmpImpulseWorld = new Vector3();
  private readonly tmpImpulseLocal = new Vector3();
  private readonly tmpTorque = new Vector3();
  private readonly tmpInvParentWorld = new Matrix();
  private readonly tmpDynScale = new Vector3();
  private readonly tmpTotalScale = new Vector3();
  private readonly tmpDynRot = new Vector3();
  private readonly tmpDynPos = new Vector3();
  private readonly tmpScaledCentroid = new Vector3();
  private readonly tmpRotatedCentroid = new Vector3();
  private readonly tmpDynQuat = new Quaternion();
  private readonly tmpTotalQuat = new Quaternion();
  private readonly tmpLinearAccel = new Vector3();
  private readonly tmpAngularAccel = new Vector3();
  private readonly tmpTangential = new Vector3();
  private readonly tmpVitalityPos = new Vector3();
  private readonly tmpVitalityScale = new Vector3(1, 1, 1);
  private readonly tmpVitalityRot = new Vector3();

  constructor(
    target: TransformNode | Node | readonly AbstractMesh[],
    options?: OrganPhysicsOptions
  ) {
    this.worldUnitsPerCm =
      options?.worldUnitsPerCm !== undefined &&
      Number.isFinite(options.worldUnitsPerCm) &&
      options.worldUnitsPerCm > 0
        ? options.worldUnitsPerCm
        : DEFAULT_WORLD_UNITS_PER_CM;

    this.globalMaxDisplacementCm =
      options?.maxDisplacementCm !== undefined &&
      Number.isFinite(options.maxDisplacementCm) &&
      options.maxDisplacementCm > 0
        ? options.maxDisplacementCm
        : DEFAULT_MAX_DISPLACEMENT_CM;

    this.fatalFibrillationDurationSec =
      options?.fatalFibrillationDurationSec !== undefined &&
      Number.isFinite(options.fatalFibrillationDurationSec) &&
      options.fatalFibrillationDurationSec >= 0
        ? options.fatalFibrillationDurationSec
        : 6.0;

    this.externalVitality = options?.externalVitality ?? null;

    const includeAuxiliary = options?.includeAuxiliarySoftOrgans ?? true;
    const candidates = this.collectCandidateMeshes(target);
    this.discoverAndRegister(candidates, includeAuxiliary);
  }

  private collectCandidateMeshes(
    target: TransformNode | Node | readonly AbstractMesh[]
  ): AbstractMesh[] {
    if (Array.isArray(target)) {
      return [...target];
    }
    const node = target as Node;
    const list: AbstractMesh[] = [];
    if (node instanceof AbstractMesh) {
      list.push(node);
    }
    const children = node.getChildMeshes(false);
    for (let i = 0; i < children.length; i++) {
      list.push(children[i]);
    }
    return list;
  }

  private discoverAndRegister(meshes: readonly AbstractMesh[], includeAuxiliary: boolean): void {
    const seen = new Set<AbstractMesh>();
    for (let i = 0; i < meshes.length; i++) {
      const mesh = meshes[i];
      if (!mesh || seen.has(mesh)) continue;
      seen.add(mesh);

      const boundingCenter = mesh.getBoundingInfo().boundingBox.center;
      const localCentroid = isFiniteVec3(boundingCenter)
        ? boundingCenter.clone()
        : Vector3.Zero();

      const category = classifyOrganMesh(mesh, localCentroid, includeAuxiliary);
      if (!category) continue;

      const usesQuaternion = mesh.rotationQuaternion !== null;
      const restPosition = mesh.position.clone();
      const restRotation = mesh.rotation.clone();
      const restQuaternion = usesQuaternion && mesh.rotationQuaternion
        ? mesh.rotationQuaternion.clone()
        : Quaternion.FromEulerVector(restRotation);
      const restScaling = mesh.scaling.clone();

      const restParentCentroid = this.computeParentCentroid(
        restPosition,
        restQuaternion,
        restScaling,
        localCentroid
      );

      this.entries.push({
        mesh,
        category,
        profile: TISSUE_PROFILES[category],
        phaseSeed: hashStringToPhase(mesh.name),
        restPosition,
        restRotation,
        restQuaternion,
        usesQuaternion,
        restScaling,
        localCentroid,
        restParentCentroid,
        disp: Vector3.Zero(),
        vel: Vector3.Zero(),
        rotDisp: Vector3.Zero(),
        rotVel: Vector3.Zero(),
        strainDisp: Vector3.Zero(),
        strainVel: Vector3.Zero(),
      });
    }
  }

  private computeParentCentroid(
    pos: Vector3,
    quat: Quaternion,
    scale: Vector3,
    localCentroid: Vector3
  ): Vector3 {
    const scaled = new Vector3(
      localCentroid.x * scale.x,
      localCentroid.y * scale.y,
      localCentroid.z * scale.z
    );
    const rotated = new Vector3();
    scaled.rotateByQuaternionToRef(quat, rotated);
    return pos.add(rotated);
  }

  /**
   * Re-captures rest local transforms from the current mesh transforms (for example,
   * after applying a new character calibration profile) and clears transient spring offsets.
   */
  public recaptureRestTransforms(): void {
    if (this.disposed) return;
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (entry.mesh.isDisposed()) continue;

      entry.restPosition.copyFrom(entry.mesh.position);
      entry.restRotation.copyFrom(entry.mesh.rotation);
      if (entry.mesh.rotationQuaternion) {
        entry.restQuaternion.copyFrom(entry.mesh.rotationQuaternion);
      } else {
        Quaternion.FromEulerAnglesToRef(
          entry.restRotation.x,
          entry.restRotation.y,
          entry.restRotation.z,
          entry.restQuaternion
        );
      }
      entry.restScaling.copyFrom(entry.mesh.scaling);

      const newCentroid = this.computeParentCentroid(
        entry.restPosition,
        entry.restQuaternion,
        entry.restScaling,
        entry.localCentroid
      );
      entry.restParentCentroid.copyFrom(newCentroid);

      entry.disp.set(0, 0, 0);
      entry.vel.set(0, 0, 0);
      entry.rotDisp.set(0, 0, 0);
      entry.rotVel.set(0, 0, 0);
      entry.strainDisp.set(0, 0, 0);
      entry.strainVel.set(0, 0, 0);
    }
  }

  /** Returns total number of discovered and tracked soft-body organ meshes. */
  public getOrganCount(): number {
    return this.entries.length;
  }

  /** Returns the unique set of anatomical categories discovered in the target rig. */
  public getDiscoveredCategories(): OrganPhysicsCategory[] {
    const set = new Set<OrganPhysicsCategory>();
    for (let i = 0; i < this.entries.length; i++) {
      set.add(this.entries[i].category);
    }
    return Array.from(set);
  }

  /**
   * Updates the physiological state driving cardiac rate, arrhythmia/arrest,
   * lung pneumothorax collapse, and GI peristalsis.
   */
  public setPhysiologyState(patch: Partial<OrganPhysiologyState>): void {
    if (this.disposed) return;

    if (patch.bloodLossMl !== undefined) {
      this.state.bloodLossMl = clamp(patch.bloodLossMl, 0, TOTAL_BLOOD_VOLUME_ML);
    }
    if (patch.bloodLossPct !== undefined) {
      this.state.bloodLossPct =
        patch.bloodLossPct === null ? null : clamp(patch.bloodLossPct, 0, 100);
    }
    if (patch.heartRateBpm !== undefined) {
      this.state.heartRateBpm =
        patch.heartRateBpm === null ? null : clamp(patch.heartRateBpm, 0, 260);
    }
    if (patch.respiratoryRate !== undefined) {
      this.state.respiratoryRate =
        patch.respiratoryRate === null ? null : clamp(patch.respiratoryRate, 0, 60);
    }
    if (patch.heartFatalTrauma !== undefined) {
      if (patch.heartFatalTrauma && !this.state.heartFatalTrauma) {
        this.fatalTraumaElapsedSec = 0;
      } else if (!patch.heartFatalTrauma) {
        this.fatalTraumaElapsedSec = 0;
      }
      this.state.heartFatalTrauma = patch.heartFatalTrauma;
    }
    if (patch.heartFibrillation !== undefined) {
      this.state.heartFibrillation = patch.heartFibrillation;
    }
    if (patch.cardiacArrest !== undefined) {
      this.state.cardiacArrest = patch.cardiacArrest;
    }
    if (patch.cardiacTamponade !== undefined) {
      this.state.cardiacTamponade = clamp(patch.cardiacTamponade, 0, 1);
    }
    if (patch.leftLungPneumothorax !== undefined) {
      this.state.leftLungPneumothorax = patch.leftLungPneumothorax;
    }
    if (patch.rightLungPneumothorax !== undefined) {
      this.state.rightLungPneumothorax = patch.rightLungPneumothorax;
    }
    if (patch.peristalsisEnabled !== undefined) {
      this.state.peristalsisEnabled = patch.peristalsisEnabled;
    }
    if (patch.paused !== undefined) {
      this.state.paused = patch.paused;
    }
  }

  /** Returns the current resolved heart rate, respiratory rate, cardiac rhythm mode, and lung collapse state. */
  public getPhysiologyState(): ResolvedPhysiologySnapshot {
    const bloodLossPct = this.computeEffectiveBloodLossPct();
    const { bpm, mode } = this.computeCardiacMetrics(bloodLossPct);
    const rr = this.computeRespiratoryRate(bloodLossPct, mode);
    return {
      effectiveBloodLossPct: bloodLossPct,
      effectiveHeartRateBpm: bpm,
      effectiveRespiratoryRate: rr,
      cardiacMode: mode,
      leftLungCollapse: this.leftCollapseSmooth,
      rightLungCollapse: this.rightCollapseSmooth,
    };
  }

  private computeEffectiveBloodLossPct(): number {
    if (this.state.bloodLossPct !== null) {
      return clamp(this.state.bloodLossPct, 0, 100);
    }
    return clamp((this.state.bloodLossMl / TOTAL_BLOOD_VOLUME_ML) * 100, 0, 100);
  }

  private computeCardiacMetrics(bloodLossPct: number): {
    bpm: number;
    mode: 'sinus' | 'tachycardia' | 'fibrillation' | 'arrest';
  } {
    if (this.state.cardiacArrest) {
      return { bpm: 0, mode: 'arrest' };
    }
    if (this.state.heartFatalTrauma) {
      if (this.fatalTraumaElapsedSec >= this.fatalFibrillationDurationSec) {
        return { bpm: 0, mode: 'arrest' };
      }
      return { bpm: 0, mode: 'fibrillation' };
    }
    if (this.state.heartFibrillation) {
      return { bpm: 0, mode: 'fibrillation' };
    }

    if (this.state.heartRateBpm !== null) {
      const explicitBpm = this.state.heartRateBpm;
      if (explicitBpm <= 0) {
        return { bpm: 0, mode: 'arrest' };
      }
      return {
        bpm: explicitBpm,
        mode: explicitBpm >= 100 ? 'tachycardia' : 'sinus',
      };
    }

    // Exsanguination collapse above 55% blood loss
    if (bloodLossPct >= 58) {
      return { bpm: 0, mode: 'arrest' };
    }

    // Compensatory hemorrhagic tachycardia: 72 BPM (0%) -> 145 BPM (~40-45% ATLS Class IV)
    const shockProgress = clamp(bloodLossPct / 42, 0, 1);
    const smoothShock = shockProgress * shockProgress * (3 - 2 * shockProgress);
    let bpm = BASE_HEART_RATE_BPM + (MAX_SHOCK_HEART_RATE_BPM - BASE_HEART_RATE_BPM) * smoothShock;

    // Terminal agonal decompensation between 48% and 58% blood loss
    if (bloodLossPct > 48) {
      const decomp = clamp((bloodLossPct - 48) / 10, 0, 1);
      bpm = bpm * (1 - 0.65 * decomp);
    }

    return {
      bpm,
      mode: bpm >= 100 ? 'tachycardia' : 'sinus',
    };
  }

  private computeRespiratoryRate(
    bloodLossPct: number,
    cardiacMode: 'sinus' | 'tachycardia' | 'fibrillation' | 'arrest'
  ): number {
    if (this.state.respiratoryRate !== null) {
      return this.state.respiratoryRate;
    }
    if (cardiacMode === 'arrest') {
      return 0;
    }
    if (cardiacMode === 'fibrillation') {
      return 6; // Agonal gasping
    }
    const shockProgress = clamp(bloodLossPct / 42, 0, 1);
    const pneumoDistress =
      (normalizePneumothoraxFlag(this.state.leftLungPneumothorax) +
        normalizePneumothoraxFlag(this.state.rightLungPneumothorax)) *
      0.25;
    const drive = clamp(shockProgress + pneumoDistress, 0, 1);
    return BASE_RESPIRATORY_RATE + (MAX_SHOCK_RESPIRATORY_RATE - BASE_RESPIRATORY_RATE) * drive;
  }

  /**
   * Propagates a ballistic, stab, or slash impact shockwave into organs at or near `worldPoint`.
   *
   * @param worldPoint World-space impact coordinate.
   * @param direction World-space impact travel direction (normalized internally).
   * @param energy Impact energy (gracefully handles both normalized `0.2..5` and Joule `20..3500` scales).
   * @param radiusCm Shockwave propagation radius in cm (default `22` cm).
   */
  public applyImpactImpulse(
    worldPoint: Vector3,
    direction: Vector3,
    energy: number,
    radiusCm = 22
  ): void {
    if (this.disposed || this.entries.length === 0) return;
    if (!isFiniteVec3(worldPoint) || !isFiniteVec3(direction)) return;
    if (!Number.isFinite(energy) || energy <= 0) return;

    const dirLenSq = direction.lengthSquared();
    if (dirLenSq < 1e-10) {
      this.tmpDir.set(0, 0, -1);
    } else {
      direction.scaleToRef(1 / Math.sqrt(dirLenSq), this.tmpDir);
    }

    const safeRadiusCm = clamp(radiusCm, 2, 120);
    const radiusWorld = safeRadiusCm * this.worldUnitsPerCm;
    const invRadius = 1 / radiusWorld;

    // Smooth saturating energy curve: handles normalized (0.5..5) and ballistic Joules (50..3500J) cleanly
    const energyFactor = clamp(0.36 * Math.pow(Math.log1p(energy * 2.0), 0.68), 0.05, 1.65);

    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (entry.mesh.isDisposed()) continue;

      const worldMat = entry.mesh.computeWorldMatrix(false);
      Vector3.TransformCoordinatesToRef(entry.localCentroid, worldMat, this.tmpWorldCentroid);

      this.tmpWorldCentroid.subtractToRef(worldPoint, this.tmpOffset);
      const distWorld = this.tmpOffset.length();
      if (distWorld >= radiusWorld) continue;

      const proximity = 1 - distWorld * invRadius;
      const falloff = proximity * proximity;

      // Radial blast push outward from cavitation center
      if (distWorld > 1e-5) {
        this.tmpOffset.scaleToRef(1 / distWorld, this.tmpRadial);
      } else {
        this.tmpRadial.copyFrom(this.tmpDir);
      }

      // Blend directional penetration momentum (68%) + radial cavitation push (32%)
      this.tmpImpulseWorld.set(
        this.tmpDir.x * 0.68 + this.tmpRadial.x * 0.32,
        this.tmpDir.y * 0.68 + this.tmpRadial.y * 0.32,
        this.tmpDir.z * 0.68 + this.tmpRadial.z * 0.32
      );

      // Convert impulse direction into parent-local coordinate space
      const parentNode = entry.mesh.parent;
      if (parentNode && parentNode instanceof TransformNode) {
        parentNode.computeWorldMatrix(false).invertToRef(this.tmpInvParentWorld);
        Vector3.TransformNormalToRef(
          this.tmpImpulseWorld,
          this.tmpInvParentWorld,
          this.tmpImpulseLocal
        );
      } else {
        this.tmpImpulseLocal.copyFrom(this.tmpImpulseWorld);
      }

      const localLen = this.tmpImpulseLocal.length();
      if (localLen > 1e-6) {
        this.tmpImpulseLocal.scaleInPlace(1 / localLen);
      }

      // Convert physical impulse into velocity jump (inverse-root mass scaling keeps heavy liver weighted)
      const massFactor = 1 / Math.sqrt(Math.max(0.15, entry.profile.massKg));
      const baseSpeedWorld =
        0.13 * this.worldUnitsPerCm * 100 * energyFactor * falloff * entry.profile.impactCoupling * massFactor;
      // Note: 0.13 m/s peak local velocity at energyFactor=1 produces ~0.5–0.9 cm peak crisp recoil

      entry.vel.addInPlaceFromFloats(
        this.tmpImpulseLocal.x * baseSpeedWorld,
        this.tmpImpulseLocal.y * baseSpeedWorld,
        this.tmpImpulseLocal.z * baseSpeedWorld
      );

      // Off-center impact induces realistic rotational wobble (torque = r x F)
      Vector3.CrossToRef(this.tmpRadial, this.tmpDir, this.tmpTorque);
      const rotImpulse = 1.65 * energyFactor * falloff * entry.profile.impactCoupling * massFactor;
      entry.rotVel.addInPlaceFromFloats(
        this.tmpTorque.x * rotImpulse,
        this.tmpTorque.y * rotImpulse,
        this.tmpTorque.z * rotImpulse
      );

      // Volume-preserving elastic squash-and-stretch along local impact axis
      const strainKick = 0.85 * energyFactor * falloff * entry.profile.impactCoupling * massFactor;
      const ax = Math.abs(this.tmpImpulseLocal.x);
      const ay = Math.abs(this.tmpImpulseLocal.y);
      const az = Math.abs(this.tmpImpulseLocal.z);
      entry.strainVel.addInPlaceFromFloats(
        (-ax + 0.5 * (ay + az)) * strainKick,
        (-ay + 0.5 * (ax + az)) * strainKick,
        (-az + 0.5 * (ax + ay)) * strainKick
      );
    }
  }

  /**
   * Injects subtle inertial lag and rotational sway when the character model translates or rotates.
   *
   * @param linearDelta World/model-space linear position delta over `dt`.
   * @param angularDelta Model-space angular Euler delta (radians) over `dt`.
   * @param dt Frame delta time in seconds (clamped to `<= 0.05s`).
   */
  public applyModelMotion(linearDelta: Vector3, angularDelta: Vector3, dt: number): void {
    if (this.disposed || this.entries.length === 0) return;
    if (!Number.isFinite(dt) || dt <= 1e-5) return;
    if (!isFiniteVec3(linearDelta) || !isFiniteVec3(angularDelta)) return;

    const safeDt = Math.min(dt, MAX_DT_SEC);

    // Guard against teleport / character-swap spikes by clamping per-frame delta
    const maxStepLinear = 0.12; // 12 cm per frame cap
    const linLen = linearDelta.length();
    const linScale = linLen > maxStepLinear ? maxStepLinear / linLen : 1;

    const maxStepAng = 0.35; // ~20 deg per frame cap
    const angLen = angularDelta.length();
    const angScale = angLen > maxStepAng ? maxStepAng / angLen : 1;

    // Effective inertial velocity impulse (opposite to model acceleration)
    this.tmpLinearAccel.set(
      -linearDelta.x * linScale * 0.42,
      -linearDelta.y * linScale * 0.42,
      -linearDelta.z * linScale * 0.42
    );
    this.tmpAngularAccel.set(
      -angularDelta.x * angScale * 0.36,
      -angularDelta.y * angScale * 0.36,
      -angularDelta.z * angScale * 0.36
    );

    const dtNorm = safeDt / 0.0166667;
    const invDtNorm = 1 / Math.max(0.4, dtNorm);

    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (entry.mesh.isDisposed()) continue;

      const coupling = entry.profile.inertiaCoupling * invDtNorm;
      const massScale = Math.sqrt(clamp(entry.profile.massKg, 0.2, 2.0));

      // Tangential inertial lag from angular motion: omega x r
      Vector3.CrossToRef(this.tmpAngularAccel, entry.restParentCentroid, this.tmpTangential);

      entry.vel.addInPlaceFromFloats(
        (this.tmpLinearAccel.x + this.tmpTangential.x) * coupling * massScale,
        (this.tmpLinearAccel.y + this.tmpTangential.y) * coupling * massScale,
        (this.tmpLinearAccel.z + this.tmpTangential.z) * coupling * massScale
      );

      entry.rotVel.addInPlaceFromFloats(
        this.tmpAngularAccel.x * coupling * 0.35,
        this.tmpAngularAccel.y * coupling * 0.35,
        this.tmpAngularAccel.z * coupling * 0.35
      );
    }
  }

  /**
   * Advances physiological rhythms and soft-body spring-damper physics by `dt` seconds.
   * Frame-rate independent; `dt` is clamped to `<= 0.05s` to guarantee stability.
   */
  public update(dt: number): void {
    if (this.disposed || this.entries.length === 0) return;
    if (!Number.isFinite(dt) || dt <= 0) return;

    const clampedDt = Math.min(dt, MAX_DT_SEC);

    // Sub-step spring integration when dt > 0.025s for rock-solid unconditional stability
    const subSteps = clampedDt > 0.025 ? 2 : 1;
    const subDt = clampedDt / subSteps;

    if (this.externalVitality) {
      this.lastBreathWave = this.upperThoraxSevered ? 0 : this.externalVitality.getBreathWave();
      for (let i = 0; i < this.entries.length; i++) {
        const entry = this.entries[i];
        if (entry.mesh.isDisposed()) continue;
        if (!entry.mesh.isVisible || this.suspendedMeshes.has(entry.mesh)) continue;

        this.stepOrganSpring(entry, subDt, subSteps);
        this.applyCombinedTransform(entry, 0, 0, 0, this.lastBreathWave);
      }
      return;
    }

    const bloodLossPct = this.computeEffectiveBloodLossPct();
    const { bpm, mode } = this.computeCardiacMetrics(bloodLossPct);
    const rr = this.computeRespiratoryRate(bloodLossPct, mode);

    if (!this.state.paused) {
      this.elapsedSec += clampedDt;

      if (this.state.heartFatalTrauma && !this.state.cardiacArrest) {
        this.fatalTraumaElapsedSec += clampedDt;
      }

      if (bpm > 0) {
        this.heartPhase01 = (this.heartPhase01 + clampedDt * (bpm / 60)) % 1;
      }
      if (rr > 0) {
        this.breathPhase01 = (this.breathPhase01 + clampedDt * (rr / 60)) % 1;
      }

      // Smoothly interpolate pneumothorax collapse state so puncture never snaps abruptly
      const targetLeftCollapse = normalizePneumothoraxFlag(this.state.leftLungPneumothorax);
      const targetRightCollapse = normalizePneumothoraxFlag(this.state.rightLungPneumothorax);
      const collapseLerp = 1 - Math.exp(-clampedDt * 2.2);
      this.leftCollapseSmooth += (targetLeftCollapse - this.leftCollapseSmooth) * collapseLerp;
      this.rightCollapseSmooth += (targetRightCollapse - this.rightCollapseSmooth) * collapseLerp;
    }

    // Evaluate global physiological drivers once per frame
    const tamponadeDamp = 1 - this.state.cardiacTamponade * 0.72;
    const hypovolemiaPulseDamp = 1 - clamp(bloodLossPct / 65, 0, 0.58);

    let cardiacSystole = 0;
    let cardiacTwistRad = 0;
    if (mode === 'fibrillation') {
      // Weak high-frequency irregular ventricular fibrillation quivering (~5.5–8 Hz)
      const fibWave =
        0.5 * Math.sin(this.elapsedSec * 36.0) +
        0.32 * Math.sin(this.elapsedSec * 53.7 + 1.4) +
        0.18 * Math.cos(this.elapsedSec * 71.3 + 0.6);
      const fadeOut =
        this.state.heartFatalTrauma && this.fatalFibrillationDurationSec > 0
          ? clamp(1 - this.fatalTraumaElapsedSec / this.fatalFibrillationDurationSec, 0.15, 1)
          : 1;
      cardiacSystole = fibWave * 0.18 * fadeOut * tamponadeDamp;
      cardiacTwistRad = fibWave * 0.012 * fadeOut;
    } else if (mode === 'sinus' || mode === 'tachycardia') {
      const rawCurve = evaluateCardiacSystoleCurve(this.heartPhase01);
      cardiacSystole = rawCurve * tamponadeDamp * hypovolemiaPulseDamp;
      cardiacTwistRad = rawCurve * 0.036 * tamponadeDamp * hypovolemiaPulseDamp;
    }

    // Arterial pulse wave lags ventricular systole by ~11% of cardiac cycle
    const arterialPulse =
      mode === 'sinus' || mode === 'tachycardia'
        ? evaluateCardiacSystoleCurve((this.heartPhase01 + 0.89) % 1) * hypovolemiaPulseDamp
        : 0;

    // Respiratory cycle wave (0 = end expiration, 1 = peak inspiration); halted when upper thorax is severed
    const breathWave = !this.upperThoraxSevered && rr > 0 ? evaluateRespirationCurve(this.breathPhase01) : 0;
    this.lastBreathWave = breathWave;

    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (entry.mesh.isDisposed()) continue;
      if (!entry.mesh.isVisible || this.suspendedMeshes.has(entry.mesh)) continue;

      this.stepOrganSpring(entry, subDt, subSteps);
      this.applyCombinedTransform(
        entry,
        this.upperThoraxSevered ? 0 : cardiacSystole,
        this.upperThoraxSevered ? 0 : cardiacTwistRad,
        this.upperThoraxSevered ? 0 : arterialPulse,
        breathWave
      );
    }
  }

  private stepOrganSpring(entry: TrackedOrganEntry, subDt: number, subSteps: number): void {
    const p = entry.profile;
    const invMass = 1 / Math.max(0.12, p.massKg);

    // Critical damping coefficients: c = 2 * zeta * sqrt(k * m)
    const linC = 2 * p.linearDampingRatio * Math.sqrt(p.linearStiffness * p.massKg);
    const rotC = 2 * p.rotDampingRatio * Math.sqrt(p.rotStiffness * p.massKg);
    const strC = 2 * p.strainDampingRatio * Math.sqrt(p.strainStiffness * p.massKg);

    const maxDispWorld =
      Math.min(p.maxDisplacementCm, this.globalMaxDisplacementCm) * this.worldUnitsPerCm;
    const maxDispSq = maxDispWorld * maxDispWorld;

    for (let s = 0; s < subSteps; s++) {
      // 1. Linear 3-DOF spring-damper (symplectic Euler)
      const ax = (-p.linearStiffness * entry.disp.x - linC * entry.vel.x) * invMass;
      const ay = (-p.linearStiffness * entry.disp.y - linC * entry.vel.y) * invMass;
      const az = (-p.linearStiffness * entry.disp.z - linC * entry.vel.z) * invMass;

      entry.vel.x += ax * subDt;
      entry.vel.y += ay * subDt;
      entry.vel.z += az * subDt;

      entry.disp.x += entry.vel.x * subDt;
      entry.disp.y += entry.vel.y * subDt;
      entry.disp.z += entry.vel.z * subDt;

      // Hard spherical displacement boundary clamp + outward radial velocity cancellation
      const dispLenSq = entry.disp.lengthSquared();
      if (dispLenSq > maxDispSq && dispLenSq > 1e-12) {
        const dispLen = Math.sqrt(dispLenSq);
        const nx = entry.disp.x / dispLen;
        const ny = entry.disp.y / dispLen;
        const nz = entry.disp.z / dispLen;

        entry.disp.x = nx * maxDispWorld;
        entry.disp.y = ny * maxDispWorld;
        entry.disp.z = nz * maxDispWorld;

        const outwardVel = entry.vel.x * nx + entry.vel.y * ny + entry.vel.z * nz;
        if (outwardVel > 0) {
          entry.vel.x -= nx * outwardVel;
          entry.vel.y -= ny * outwardVel;
          entry.vel.z -= nz * outwardVel;
        }
      }

      // 2. Rotational 3-DOF spring-damper
      const rax = (-p.rotStiffness * entry.rotDisp.x - rotC * entry.rotVel.x) * invMass;
      const ray = (-p.rotStiffness * entry.rotDisp.y - rotC * entry.rotVel.y) * invMass;
      const raz = (-p.rotStiffness * entry.rotDisp.z - rotC * entry.rotVel.z) * invMass;

      entry.rotVel.x += rax * subDt;
      entry.rotVel.y += ray * subDt;
      entry.rotVel.z += raz * subDt;

      entry.rotDisp.x = clamp(entry.rotDisp.x + entry.rotVel.x * subDt, -p.maxRotationRad, p.maxRotationRad);
      entry.rotDisp.y = clamp(entry.rotDisp.y + entry.rotVel.y * subDt, -p.maxRotationRad, p.maxRotationRad);
      entry.rotDisp.z = clamp(entry.rotDisp.z + entry.rotVel.z * subDt, -p.maxRotationRad, p.maxRotationRad);

      // 3. Elastic squash-and-stretch 3-DOF strain spring-damper
      const sax = (-p.strainStiffness * entry.strainDisp.x - strC * entry.strainVel.x) * invMass;
      const say = (-p.strainStiffness * entry.strainDisp.y - strC * entry.strainVel.y) * invMass;
      const saz = (-p.strainStiffness * entry.strainDisp.z - strC * entry.strainVel.z) * invMass;

      entry.strainVel.x += sax * subDt;
      entry.strainVel.y += say * subDt;
      entry.strainVel.z += saz * subDt;

      entry.strainDisp.x = clamp(entry.strainDisp.x + entry.strainVel.x * subDt, -p.maxStrain, p.maxStrain);
      entry.strainDisp.y = clamp(entry.strainDisp.y + entry.strainVel.y * subDt, -p.maxStrain, p.maxStrain);
      entry.strainDisp.z = clamp(entry.strainDisp.z + entry.strainVel.z * subDt, -p.maxStrain, p.maxStrain);
    }

    // Snap microscopic residual energy to exact zero to avoid subnormal jitter
    if (entry.disp.lengthSquared() < 1e-11 && entry.vel.lengthSquared() < 1e-9) {
      entry.disp.set(0, 0, 0);
      entry.vel.set(0, 0, 0);
    }
    if (entry.rotDisp.lengthSquared() < 1e-10 && entry.rotVel.lengthSquared() < 1e-8) {
      entry.rotDisp.set(0, 0, 0);
      entry.rotVel.set(0, 0, 0);
    }
    if (entry.strainDisp.lengthSquared() < 1e-10 && entry.strainVel.lengthSquared() < 1e-8) {
      entry.strainDisp.set(0, 0, 0);
      entry.strainVel.set(0, 0, 0);
    }
  }

  private applyCombinedTransform(
    entry: TrackedOrganEntry,
    cardiacSystole: number,
    cardiacTwistRad: number,
    arterialPulse: number,
    breathWave: number
  ): void {
    // Baseline physiological offsets before combining with spring-damper state
    let physScaleX = 1;
    let physScaleY = 1;
    let physScaleZ = 1;
    let physPosX = 0;
    let physPosY = 0;
    let physPosZ = 0;
    let physRotX = 0;
    let physRotY = 0;
    let physRotZ = 0;

    const cm = this.worldUnitsPerCm;

    if (this.externalVitality) {
      this.externalVitality.readMeshVitalityOffset(
        entry.mesh,
        this.tmpVitalityPos,
        this.tmpVitalityScale,
        this.tmpVitalityRot
      );
      physPosX = this.tmpVitalityPos.x;
      physPosY = this.tmpVitalityPos.y;
      physPosZ = this.tmpVitalityPos.z;
      physScaleX = this.tmpVitalityScale.x;
      physScaleY = this.tmpVitalityScale.y;
      physScaleZ = this.tmpVitalityScale.z;
      physRotX = this.tmpVitalityRot.x;
      physRotY = this.tmpVitalityRot.y;
      physRotZ = this.tmpVitalityRot.z;
    } else {
      switch (entry.category) {
        case 'heart': {
          // Ventricular systolic radial squeeze + slight apical-basal shortening + subtle torsion
          const radialContract = -0.048 * cardiacSystole;
          const axialContract = -0.026 * cardiacSystole;
          physScaleX = 1 + radialContract;
          physScaleY = 1 + axialContract;
          physScaleZ = 1 + radialContract * 0.9;
          physRotY = cardiacTwistRad;
          physRotZ = -cardiacTwistRad * 0.45;
          // Slight apical recoil beat impulse
          physPosZ = 0.08 * cm * cardiacSystole;
          break;
        }

        case 'lung_left':
        case 'lung_right': {
          const isLeft = entry.category === 'lung_left';
          const collapse = isLeft ? this.leftCollapseSmooth : this.rightCollapseSmooth;
          // Excursion diminishes dramatically as pleural air collapses the lung
          const excursionFactor = 1 - 0.84 * collapse;
          const expandLateral = 0.036 * breathWave * excursionFactor;
          const expandVertical = 0.044 * breathWave * excursionFactor;
          const expandAP = 0.032 * breathWave * excursionFactor;

          // Progressive collapse shrinks volume smoothly down toward ~52% around medial hilum
          const collapseScale = 1 - 0.46 * collapse;
          physScaleX = collapseScale * (1 + expandLateral);
          physScaleY = (1 - 0.34 * collapse) * (1 + expandVertical);
          physScaleZ = collapseScale * (1 + expandAP);

          // Medial hilum pull on collapse (right lung is +X so pulls toward -X; left lung is -X so pulls toward +X)
          const medialSign = isLeft ? 1 : -1;
          physPosX = medialSign * 0.95 * cm * collapse;
          physPosY = 0.45 * cm * collapse - 0.14 * cm * breathWave * excursionFactor;
          physPosZ = -0.25 * cm * collapse;
          break;
        }

        case 'diaphragm': {
          // Diaphragm dome descends on inhalation and flattens slightly
          const avgCollapse = 0.5 * (this.leftCollapseSmooth + this.rightCollapseSmooth);
          const effBreath = breathWave * (1 - 0.55 * avgCollapse);
          physPosY = -0.45 * cm * effBreath;
          physScaleY = 1 - 0.08 * effBreath;
          physScaleX = 1 + 0.025 * effBreath;
          physScaleZ = 1 + 0.025 * effBreath;
          // Unilateral pneumothorax tilts the diaphragm asymmetrically
          physRotZ = (this.rightCollapseSmooth - this.leftCollapseSmooth) * 0.045;
          break;
        }

        case 'liver': {
          // Subtle downward respiratory piston motion coupled to right hemidiaphragm
          const rightExcursion = 1 - 0.65 * this.rightCollapseSmooth;
          physPosY = -0.18 * cm * breathWave * rightExcursion;
          physRotX = 0.012 * breathWave * rightExcursion;
          break;
        }

        case 'stomach': {
          // Gentle sub-diaphragmatic respiratory motion + slow gastric peristaltic undulation (~3.3/min)
          const leftExcursion = 1 - 0.65 * this.leftCollapseSmooth;
          physPosY = -0.14 * cm * breathWave * leftExcursion;
          if (this.state.peristalsisEnabled) {
            const t = this.elapsedSec;
            const pWave = Math.sin(t * 0.35 + entry.phaseSeed);
            const pHarmonic = Math.sin(t * 0.72 + entry.phaseSeed * 1.7);
            physScaleX = 1 + 0.018 * pWave;
            physScaleY = 1 - 0.014 * pWave + 0.008 * pHarmonic;
            physScaleZ = 1 + 0.016 * pHarmonic;
            physRotZ = 0.015 * pWave;
          }
          break;
        }

        case 'intestines': {
          if (this.state.peristalsisEnabled) {
            const t = this.elapsedSec;
            const slowWave = Math.sin(t * 0.58 + entry.phaseSeed);
            const travelWave = Math.cos(t * 0.96 + entry.phaseSeed * 1.4);
            physScaleX = 1 + 0.016 * slowWave;
            physScaleY = 1 - 0.012 * travelWave;
            physScaleZ = 1 + 0.015 * travelWave;
            physPosX = 0.05 * cm * slowWave;
            physPosY = 0.04 * cm * travelWave;
            physRotY = 0.014 * slowWave;
            physRotX = 0.01 * travelWave;
          }
          break;
        }

        case 'spleen': {
          const leftExcursion = 1 - 0.65 * this.leftCollapseSmooth;
          physPosY = -0.12 * cm * breathWave * leftExcursion;
          break;
        }

        case 'vessels': {
          // Subtle arterial radial distension synced to delayed systolic pressure wave
          const pulseExpand = 0.032 * arterialPulse;
          physScaleX = 1 + pulseExpand;
          physScaleZ = 1 + pulseExpand;
          break;
        }

        case 'kidney_left':
        case 'kidney_right':
        case 'other': {
          // Minimal retroperitoneal / visceral respiratory coupling
          physPosY = -0.06 * cm * breathWave;
          break;
        }
      }
    }

    // Combine physiological scale with dynamic elastic spring strain.
    // When X-Ray is OFF, strictly clamp expansion & displacement inside torso bounds so viscera
    // (stomach/liver/intestines) can NEVER poke through a slim anime waist.
    const maxScaleUpper = this.xrayVisible ? 1.12 : 1.02;
    this.tmpDynScale.set(
      clamp(physScaleX * (1 + entry.strainDisp.x), 0.38, maxScaleUpper),
      clamp(physScaleY * (1 + entry.strainDisp.y), 0.45, maxScaleUpper),
      clamp(physScaleZ * (1 + entry.strainDisp.z), 0.38, maxScaleUpper)
    );

    this.tmpTotalScale.set(
      entry.restScaling.x * this.tmpDynScale.x,
      entry.restScaling.y * this.tmpDynScale.y,
      entry.restScaling.z * this.tmpDynScale.z
    );

    // Combine physiological + spring rotations around the organ's own centroid
    const rotDamp = this.xrayVisible ? 1.0 : 0.2;
    if (this.externalVitality) {
      this.tmpDynRot.set(
        physRotX + entry.rotDisp.x * rotDamp,
        physRotY + entry.rotDisp.y * rotDamp,
        physRotZ + entry.rotDisp.z * rotDamp
      );
    } else {
      this.tmpDynRot.set(
        (physRotX + entry.rotDisp.x) * rotDamp,
        (physRotY + entry.rotDisp.y) * rotDamp,
        (physRotZ + entry.rotDisp.z) * rotDamp
      );
    }

    Quaternion.RotationYawPitchRollToRef(
      this.tmpDynRot.y,
      this.tmpDynRot.x,
      this.tmpDynRot.z,
      this.tmpDynQuat
    );
    entry.restQuaternion.multiplyToRef(this.tmpDynQuat, this.tmpTotalQuat);

    // Combine physiological + spring linear displacement, respecting strict torso clamp when X-Ray is OFF
    const posDamp = this.xrayVisible ? 1.0 : 0.15;
    if (this.externalVitality) {
      this.tmpDynPos.set(
        physPosX + entry.disp.x * posDamp,
        physPosY + entry.disp.y * posDamp,
        physPosZ + entry.disp.z * posDamp
      );
    } else {
      this.tmpDynPos.set(
        (physPosX + entry.disp.x) * posDamp,
        (physPosY + entry.disp.y) * posDamp,
        (physPosZ + entry.disp.z) * posDamp
      );
    }

    // Pivot-compensated position so scaling/rotation happen around `localCentroid`, NOT mesh origin (0,0,0)
    this.tmpScaledCentroid.set(
      entry.localCentroid.x * this.tmpTotalScale.x,
      entry.localCentroid.y * this.tmpTotalScale.y,
      entry.localCentroid.z * this.tmpTotalScale.z
    );
    this.tmpScaledCentroid.rotateByQuaternionToRef(this.tmpTotalQuat, this.tmpRotatedCentroid);

    const mesh = entry.mesh;
    mesh.scaling.copyFrom(this.tmpTotalScale);

    if (entry.usesQuaternion && mesh.rotationQuaternion) {
      mesh.rotationQuaternion.copyFrom(this.tmpTotalQuat);
    } else {
      this.tmpTotalQuat.toEulerAnglesToRef(mesh.rotation);
    }

    mesh.position.set(
      entry.restParentCentroid.x + this.tmpDynPos.x - this.tmpRotatedCentroid.x,
      entry.restParentCentroid.y + this.tmpDynPos.y - this.tmpRotatedCentroid.y,
      entry.restParentCentroid.z + this.tmpDynPos.z - this.tmpRotatedCentroid.z
    );
  }

  /**
   * Synchronizes organ rendering & soft-body bounds clamping with X-Ray mode.
   * When X-Ray is OFF, internal organs stay strictly clamped inside torso bounds.
   */
  public setXRayVisible(visible: boolean): void {
    if (this.disposed) return;
    this.xrayVisible = visible;
  }

  /**
   * Suspends physiological motion & spring updates for severed/hidden upper organs
   * so severed viscera never drift upward or bob in mid-air after torso/neck dismemberment.
   */
  public suspendOrgans(meshes: readonly AbstractMesh[], pauseUpperThoraxDrift = false): void {
    if (this.disposed) return;
    if (pauseUpperThoraxDrift) {
      this.upperThoraxSevered = true;
    }
    for (let i = 0; i < meshes.length; i++) {
      this.suspendedMeshes.add(meshes[i]);
    }
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (!this.suspendedMeshes.has(entry.mesh)) continue;
      entry.disp.set(0, 0, 0);
      entry.vel.set(0, 0, 0);
      entry.rotDisp.set(0, 0, 0);
      entry.rotVel.set(0, 0, 0);
      entry.strainDisp.set(0, 0, 0);
      entry.strainVel.set(0, 0, 0);
    }
  }

  /**
   * Returns the live evaluated respiratory expansion wave (`0` = end-expiration, `1` = peak inspiration).
   * Returns `0` when upper thorax is severed or respiratory rate drops to 0.
   */
  public getRespirationWave(): number {
    return this.lastBreathWave;
  }

  /**
   * Toggles visibility of internal abdominal organs (`stomach`, `liver`, `spleen`, `intestines`)
   * so torso bisection evisceration never shows duplicate static viscera, while cleanly restoring
   * them when scrubbing Slow-Mo back before the cut (`t < severStartT`) or on Reset.
   */
  public setAbdominalOrgansHidden(hidden: boolean): void {
    if (this.disposed || this.abdominalHidden === hidden) return;
    this.abdominalHidden = hidden;
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (
        entry.category !== 'stomach' &&
        entry.category !== 'liver' &&
        entry.category !== 'spleen' &&
        entry.category !== 'intestines'
      ) {
        continue;
      }
      if (entry.mesh.isDisposed()) continue;
      entry.mesh.isVisible = !hidden;
    }
  }

  /**
   * Resets all physiological state, phase accumulators, and soft-body spring velocities,
   * restoring every tracked organ mesh to its exact initial rest transform.
   */
  public reset(): void {
    if (this.disposed) return;

    this.setAbdominalOrgansHidden(false);
    this.suspendedMeshes.clear();
    this.upperThoraxSevered = false;
    this.lastBreathWave = 0;

    this.state.bloodLossMl = 0;
    this.state.bloodLossPct = null;
    this.state.heartRateBpm = null;
    this.state.respiratoryRate = null;
    this.state.heartFatalTrauma = false;
    this.state.heartFibrillation = false;
    this.state.cardiacArrest = false;
    this.state.cardiacTamponade = 0;
    this.state.leftLungPneumothorax = false;
    this.state.rightLungPneumothorax = false;
    this.state.peristalsisEnabled = true;
    this.state.paused = false;

    this.elapsedSec = 0;
    this.heartPhase01 = 0;
    this.breathPhase01 = 0;
    this.fatalTraumaElapsedSec = 0;
    this.leftCollapseSmooth = 0;
    this.rightCollapseSmooth = 0;

    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      entry.disp.set(0, 0, 0);
      entry.vel.set(0, 0, 0);
      entry.rotDisp.set(0, 0, 0);
      entry.rotVel.set(0, 0, 0);
      entry.strainDisp.set(0, 0, 0);
      entry.strainVel.set(0, 0, 0);

      if (entry.mesh.isDisposed()) continue;
      entry.mesh.isVisible = true;
      entry.mesh.position.copyFrom(entry.restPosition);
      entry.mesh.scaling.copyFrom(entry.restScaling);
      if (entry.usesQuaternion && entry.mesh.rotationQuaternion) {
        entry.mesh.rotationQuaternion.copyFrom(entry.restQuaternion);
      } else {
        entry.mesh.rotation.copyFrom(entry.restRotation);
      }
    }
  }

  /**
   * Restores tracked organ meshes to their rest transforms and releases all internal references.
   */
  public dispose(): void {
    if (this.disposed) return;
    this.reset();
    this.entries.length = 0;
    this.disposed = true;
  }
}
