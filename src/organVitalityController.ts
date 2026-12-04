import {
  AbstractMesh,
  Quaternion,
  Vector3,
} from '@babylonjs/core';
import type { BuiltOrgansRig } from './scene/organBuilder';

/**
 * Shared physiological driver state consumed by {@link OrganVitalityController}.
 */
export interface PhysiologyState {
  bloodLossMl: number;
  bloodLossPct: number | null;
  /** Explicit HR in BPM (null -> derived from blood loss: 72 resting -> ~140 tachycardia). */
  heartRateBpm: number | null;
  /** Explicit RR in breaths/min (null -> derived from shock/pneumothorax: 15 resting -> ~34). */
  respiratoryRate: number | null;
  /** Direct cardiac puncture / fatal myocardial trauma (triggers rapid fade to flatline). */
  heartPunctured: boolean;
  /** Complete cardiac arrest / flatline. */
  cardiacArrest: boolean;
  /** Cardiac tamponade severity (0..1) dampening beat amplitude. */
  cardiacTamponade: number;
  /** Left lung puncture/pneumothorax flag or graded severity (0..1). */
  leftLungPunctured: boolean | number;
  /** Right lung puncture/pneumothorax flag or graded severity (0..1). */
  rightLungPunctured: boolean | number;
  /** True when physiology reaches death/catastrophic arrest (stops breathing, flatlines heart, starts 60-120s GI decay). */
  isDead: boolean;
  /** True when torso_waist dismemberment detaches upper thorax (immediately stops thoracic vitality). */
  upperThoraxSevered: boolean;
  /** Current Time-Lapse minutes (0..30). */
  timeLapseMinutes: number;
  /** Pauses phase progression while preserving valid transforms. */
  paused: boolean;
}

export type OrganVitalityRole =
  | 'ribcage'
  | 'lung_left'
  | 'lung_right'
  | 'lung_trachea'
  | 'heart'
  | 'liver'
  | 'kidney_left'
  | 'kidney_right'
  | 'stomach'
  | 'small_intestine'
  | 'large_intestine'
  | 'spleen'
  | 'aorta';

export interface OrganVitalityOptions {
  isEmbeddedAnatomy?: boolean;
  worldUnitsPerCm?: number;
  restingBreathBpm?: number;
  restingHeartBpm?: number;
  maxTachycardiaBpm?: number;
  cardiacFlatlineFadeSec?: number;
  postMortemGiDecayDurationSec?: number;
}

export interface OrganVitalitySnapshot {
  readonly heartRateBpm: number;
  readonly respiratoryRate: number;
  readonly breathWave: number;
  readonly lubDubPulse: number;
  readonly leftLungCollapse: number;
  readonly rightLungCollapse: number;
  readonly leftLungCompensation: number;
  readonly rightLungCompensation: number;
  readonly giPeristalsisAmplitude: number;
  readonly giPeristalsisSpeed: number;
  readonly isDead: boolean;
  readonly isCardiacFlatline: boolean;
  readonly postMortemElapsedSec: number;
  readonly trackedOrganCount: number;
}

interface VitalityEntry {
  readonly mesh: AbstractMesh;
  readonly role: OrganVitalityRole;
  readonly restPosition: Vector3;
  readonly restRotation: Vector3;
  readonly restQuaternion: Quaternion;
  readonly usesQuaternion: boolean;
  readonly restScaling: Vector3;
  readonly localCentroid: Vector3;
  readonly restParentCentroid: Vector3;
  medialSign: number;
  readonly phaseSeed: number;
  readonly offsetPos: Vector3;
  readonly offsetScale: Vector3;
  readonly offsetRot: Vector3;
}

const TOTAL_BLOOD_VOLUME_ML = 5000;
const MAX_DT_SEC = 0.05;
const DEFAULT_WORLD_UNITS_PER_CM = 0.01;
const DEFAULT_RESTING_BREATH_BPM = 15;
const DEFAULT_RESTING_HEART_BPM = 72;
const DEFAULT_MAX_TACHYCARDIA_BPM = 140;
const DEFAULT_CARDIAC_FLATLINE_FADE_SEC = 4.5;
const DEFAULT_POST_MORTEM_GI_DECAY_SEC = 95;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function isFiniteVec3(v: Vector3 | null | undefined): v is Vector3 {
  return (
    v !== null &&
    v !== undefined &&
    Number.isFinite(v.x) &&
    Number.isFinite(v.y) &&
    Number.isFinite(v.z)
  );
}

function normalizePunctured(flag: boolean | number): number {
  if (typeof flag === 'boolean') {
    return flag ? 0.75 : 0;
  }
  return clamp(flag, 0, 1);
}

function hashStringToPhase(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (((h >>> 0) % 1000) / 1000) * Math.PI * 2;
}

function wrappedPhaseDist(phase01: number, center01: number): number {
  let d = Math.abs(phase01 - center01);
  if (d > 0.5) d = 1 - d;
  return d;
}

/**
 * Asymmetric physiologic respiratory cycle over normalized phase `p` in `[0, 1)`.
 * - Active inhalation (`0.00 .. 0.38`): smooth cosine ramp `0 -> 1`
 * - Passive exhalation (`0.38 .. 0.85`): smoother exponential-like decay `1 -> 0`
 * - End-expiratory resting pause (`0.85 .. 1.00`): `0`
 */
export function evaluateBreathingCycle(phase01: number): number {
  const p = phase01 - Math.floor(phase01);
  if (p < 0.38) {
    const u = p / 0.38;
    return 0.5 - 0.5 * Math.cos(u * Math.PI);
  }
  if (p < 0.85) {
    const u = (p - 0.38) / 0.47;
    return Math.pow(Math.cos(u * Math.PI * 0.5), 1.55);
  }
  return 0;
}

/**
 * S1 systolic peak ("lub") centered at `p = 0.14`.
 */
export function evaluateLubPeak(phase01: number): number {
  const p = phase01 - Math.floor(phase01);
  const d = wrappedPhaseDist(p, 0.14);
  const sigma = 0.058;
  const v = Math.exp(-0.5 * (d / sigma) * (d / sigma));
  return v < 0.004 ? 0 : v;
}

/**
 * S2 diastolic / aortic-pulmonic valve closure peak ("dub") centered at `p = 0.36`.
 */
export function evaluateDubPeak(phase01: number): number {
  const p = phase01 - Math.floor(phase01);
  const d = wrappedPhaseDist(p, 0.36);
  const sigma = 0.048;
  const v = 0.52 * Math.exp(-0.5 * (d / sigma) * (d / sigma));
  return v < 0.004 ? 0 : v;
}

/**
 * Combined dual-peak systolic/diastolic cardiac pulse (`lub-dub`).
 */
export function evaluateLubDubPulse(phase01: number): number {
  return evaluateLubPeak(phase01) + evaluateDubPeak(phase01);
}

/**
 * Smooth shifted exponential post-mortem GI peristalsis amplitude decay over `[60, 120]` seconds.
 * Exact `1` at `t <= 0` and exact `0` at `t >= durationSec` (no abrupt snap-freeze at death).
 */
export function evaluatePostMortemAmplitude(
  postMortemSec: number,
  durationSec = DEFAULT_POST_MORTEM_GI_DECAY_SEC
): number {
  const T = clamp(durationSec, 60, 120);
  if (postMortemSec <= 0) return 1;
  if (postMortemSec >= T) return 0;
  const tau = T * 0.295;
  const floor = Math.exp(-T / tau);
  return clamp((Math.exp(-postMortemSec / tau) - floor) / (1 - floor), 0, 1);
}

/**
 * Smooth shifted exponential post-mortem GI peristalsis speed decay over `[60, 120]` seconds.
 * Exact `1` at `t <= 0` and exact `0` at `t >= durationSec`.
 */
export function evaluatePostMortemSpeed(
  postMortemSec: number,
  durationSec = DEFAULT_POST_MORTEM_GI_DECAY_SEC
): number {
  const T = clamp(durationSec, 60, 120);
  if (postMortemSec <= 0) return 1;
  if (postMortemSec >= T) return 0;
  const tau = T * 0.37;
  const floor = Math.exp(-T / tau);
  return clamp((Math.exp(-postMortemSec / tau) - floor) / (1 - floor), 0, 1);
}

function readSideFromMesh(mesh: AbstractMesh): 'left' | 'right' | null {
  const raw = mesh.metadata;
  if (typeof raw === 'object' && raw !== null) {
    const side = (raw as Record<string, unknown>)['organSide'];
    if (side === 'left' || side === 'right') {
      return side;
    }
  }
  const lower = mesh.name.toLowerCase();
  if (lower.includes('left') || lower.endsWith('_l') || lower.includes('_l_')) {
    return 'left';
  }
  if (lower.includes('right') || lower.endsWith('_r') || lower.includes('_r_')) {
    return 'right';
  }
  return null;
}

/**
 * Procedural organ vitality controller:
 * - Breathing ribcage + bilateral lungs with unilateral pneumothorax collapse & contralateral compensation
 * - Heart dual-peak Lub-Dub pulse with hemorrhagic tachycardia & rapid flatline fade
 * - Diaphragmatic Y shift on liver, kidneys, spleen & stomach synced to breathing
 * - Traveling GI peristalsis on stomach & intestines with 60–120s exponential post-mortem decay
 * - Pure local offsets around cached rest transforms for full ImpactRecoil / X-Ray / Gun / Stab / Sever safety
 */
export class OrganVitalityController {
  private readonly organsRig: BuiltOrgansRig;
  private readonly isEmbeddedAnatomy: boolean;
  private readonly worldUnitsPerCm: number;
  private readonly restingBreathBpm: number;
  private readonly restingHeartBpm: number;
  private readonly maxTachycardiaBpm: number;
  private readonly cardiacFlatlineFadeSec: number;
  private readonly postMortemGiDecayDurationSec: number;

  private readonly entries: VitalityEntry[] = [];
  private readonly entryByMesh = new Map<AbstractMesh, VitalityEntry>();
  private readonly suspendedMeshes = new Set<AbstractMesh>();
  private readonly ribParentCenter = Vector3.Zero();

  private localUnitsPerCm = DEFAULT_WORLD_UNITS_PER_CM;
  private xrayVisible = false;
  private disposed = false;

  private readonly state: PhysiologyState = {
    bloodLossMl: 0,
    bloodLossPct: null,
    heartRateBpm: null,
    respiratoryRate: null,
    heartPunctured: false,
    cardiacArrest: false,
    cardiacTamponade: 0,
    leftLungPunctured: false,
    rightLungPunctured: false,
    isDead: false,
    upperThoraxSevered: false,
    timeLapseMinutes: 0,
    paused: false,
  };

  // Continuous physiological accumulators
  private heartPhase01 = 0;
  private breathPhase01 = 0;
  private breathWaveSmooth = 0;
  private leftCollapseSmooth = 0;
  private rightCollapseSmooth = 0;
  private leftCompSmooth = 0;
  private rightCompSmooth = 0;
  private cardiacFadeElapsedSec = 0;
  private cardiacFlatlined = false;
  private postMortemElapsedSec = 0;
  private giPhaseRad = 0;

  // Cached per-frame telemetry snapshot values
  private lastEffectiveHeartBpm = DEFAULT_RESTING_HEART_BPM;
  private lastEffectiveBreathBpm = DEFAULT_RESTING_BREATH_BPM;
  private lastLubDubPulse = 0;
  private lastGiAmplitude = 1;
  private lastGiSpeed = 1;

  // Pre-allocated scratch math objects (zero allocations during update)
  private readonly tmpWorldCentroid = Vector3.Zero();
  private readonly tmpScaledCentroid = Vector3.Zero();
  private readonly tmpRotatedCentroid = Vector3.Zero();
  private readonly tmpTotalScale = Vector3.Zero();
  private readonly tmpOffsetQuat = new Quaternion();
  private readonly tmpTotalQuat = new Quaternion();

  constructor(organsRig: BuiltOrgansRig, options?: OrganVitalityOptions) {
    this.organsRig = organsRig;
    this.isEmbeddedAnatomy =
      options?.isEmbeddedAnatomy ?? organsRig.isEmbeddedAnatomy === true;
    this.worldUnitsPerCm =
      options?.worldUnitsPerCm !== undefined &&
      Number.isFinite(options.worldUnitsPerCm) &&
      options.worldUnitsPerCm > 0
        ? options.worldUnitsPerCm
        : DEFAULT_WORLD_UNITS_PER_CM;
    this.restingBreathBpm =
      options?.restingBreathBpm !== undefined &&
      Number.isFinite(options.restingBreathBpm) &&
      options.restingBreathBpm > 0
        ? clamp(options.restingBreathBpm, 14, 16)
        : DEFAULT_RESTING_BREATH_BPM;
    this.restingHeartBpm =
      options?.restingHeartBpm !== undefined &&
      Number.isFinite(options.restingHeartBpm) &&
      options.restingHeartBpm > 0
        ? options.restingHeartBpm
        : DEFAULT_RESTING_HEART_BPM;
    this.maxTachycardiaBpm =
      options?.maxTachycardiaBpm !== undefined &&
      Number.isFinite(options.maxTachycardiaBpm) &&
      options.maxTachycardiaBpm >= this.restingHeartBpm
        ? options.maxTachycardiaBpm
        : DEFAULT_MAX_TACHYCARDIA_BPM;
    this.cardiacFlatlineFadeSec =
      options?.cardiacFlatlineFadeSec !== undefined &&
      Number.isFinite(options.cardiacFlatlineFadeSec) &&
      options.cardiacFlatlineFadeSec > 0
        ? options.cardiacFlatlineFadeSec
        : DEFAULT_CARDIAC_FLATLINE_FADE_SEC;
    this.postMortemGiDecayDurationSec =
      options?.postMortemGiDecayDurationSec !== undefined &&
      Number.isFinite(options.postMortemGiDecayDurationSec)
        ? clamp(options.postMortemGiDecayDurationSec, 60, 120)
        : DEFAULT_POST_MORTEM_GI_DECAY_SEC;

    this.lastEffectiveHeartBpm = this.restingHeartBpm;
    this.lastEffectiveBreathBpm = this.restingBreathBpm;

    this.refreshLocalUnitsPerCm();
    this.registerOrgans();
  }

  private refreshLocalUnitsPerCm(): void {
    const worldMat = this.organsRig.organRoot.computeWorldMatrix(true);
    const m = worldMat.m;
    const parentScaleY = Math.hypot(m[4], m[5], m[6]) || 1;
    this.localUnitsPerCm = this.worldUnitsPerCm / Math.max(1e-4, parentScaleY);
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

  private computeMedialSign(role: OrganVitalityRole, restParentCentroid: Vector3): number {
    if (Math.abs(restParentCentroid.x) > 0.002) {
      return -Math.sign(restParentCentroid.x);
    }
    if (role === 'lung_left') {
      return this.isEmbeddedAnatomy ? -1 : 1;
    }
    if (role === 'lung_right') {
      return this.isEmbeddedAnatomy ? 1 : -1;
    }
    return 0;
  }

  private registerOrgans(): void {
    const rootWorldX = this.organsRig.organRoot.getAbsolutePosition().x;
    const seen = new Set<AbstractMesh>();

    const addMesh = (
      mesh: AbstractMesh,
      role: OrganVitalityRole,
      phaseOrderBase: number
    ): void => {
      if (!mesh || mesh.isDisposed() || seen.has(mesh)) return;
      seen.add(mesh);

      const bi = mesh.getBoundingInfo().boundingBox;
      const localCentroid = isFiniteVec3(bi.center) ? bi.center.clone() : Vector3.Zero();
      const usesQuaternion = mesh.rotationQuaternion !== null;
      const restPosition = mesh.position.clone();
      const restRotation = mesh.rotation.clone();
      const restQuaternion =
        usesQuaternion && mesh.rotationQuaternion
          ? mesh.rotationQuaternion.clone()
          : Quaternion.FromEulerVector(restRotation);
      const restScaling = mesh.scaling.clone();
      const restParentCentroid = this.computeParentCentroid(
        restPosition,
        restQuaternion,
        restScaling,
        localCentroid
      );
      const phaseSeed = phaseOrderBase + hashStringToPhase(mesh.name) * 0.45;

      const entry: VitalityEntry = {
        mesh,
        role,
        restPosition,
        restRotation,
        restQuaternion,
        usesQuaternion,
        restScaling,
        localCentroid,
        restParentCentroid,
        medialSign: this.computeMedialSign(role, restParentCentroid),
        phaseSeed,
        offsetPos: Vector3.Zero(),
        offsetScale: new Vector3(1, 1, 1),
        offsetRot: Vector3.Zero(),
      };
      this.entries.push(entry);
      this.entryByMesh.set(mesh, entry);
    };

    // 1. Ribcage (exclude cranial-thoracic composite skull batches on embedded GLB)
    for (const mesh of this.organsRig.organMeshes.ribcage) {
      if (this.isEmbeddedAnatomy && mesh.metadata?.isCompositeCranialThoracic === true) {
        continue;
      }
      addMesh(mesh, 'ribcage', 0);
    }

    // 2. Lungs & Tracheobronchial tree
    for (const mesh of this.organsRig.organMeshes.lungs) {
      const explicitSide = readSideFromMesh(mesh);
      let role: OrganVitalityRole;
      if (explicitSide === 'left') {
        role = 'lung_left';
      } else if (explicitSide === 'right') {
        role = 'lung_right';
      } else if (this.isEmbeddedAnatomy) {
        role = 'lung_trachea';
      } else {
        mesh.computeWorldMatrix(true);
        const worldX = mesh.getBoundingInfo().boundingBox.centerWorld.x;
        role = worldX < rootWorldX ? 'lung_left' : 'lung_right';
      }
      addMesh(mesh, role, 0);
    }

    // 3. Heart & Aorta
    for (const mesh of this.organsRig.organMeshes.heart) {
      addMesh(mesh, 'heart', 0);
    }
    for (const mesh of this.organsRig.organMeshes.aorta) {
      addMesh(mesh, 'aorta', 0);
    }

    // 4. Diaphragm-coupled abdominal organs: Liver, Kidneys, Spleen
    for (const mesh of this.organsRig.organMeshes.liver) {
      addMesh(mesh, 'liver', 0);
    }
    for (const mesh of this.organsRig.organMeshes.kidneys) {
      const explicitSide = readSideFromMesh(mesh);
      let role: OrganVitalityRole;
      if (explicitSide === 'left') {
        role = 'kidney_left';
      } else if (explicitSide === 'right') {
        role = 'kidney_right';
      } else {
        mesh.computeWorldMatrix(true);
        const worldX = mesh.getBoundingInfo().boundingBox.centerWorld.x;
        role = worldX < rootWorldX ? 'kidney_left' : 'kidney_right';
      }
      addMesh(mesh, role, 0);
    }
    for (const mesh of this.organsRig.organMeshes.spleen) {
      addMesh(mesh, 'spleen', 0);
    }

    // 5. GI tract (ordered phase bases for organic traveling peristalsis wave)
    for (const mesh of this.organsRig.organMeshes.stomach) {
      addMesh(mesh, 'stomach', 0.0);
    }
    let siIndex = 0;
    for (const mesh of this.organsRig.organMeshes.duodenum) {
      addMesh(mesh, 'small_intestine', 0.8 + siIndex * 0.4);
      siIndex++;
    }
    for (const mesh of this.organsRig.organMeshes.smallIntestine) {
      addMesh(mesh, 'small_intestine', 1.2 + siIndex * 0.65);
      siIndex++;
    }
    let liIndex = 0;
    for (const mesh of this.organsRig.organMeshes.largeIntestine) {
      addMesh(mesh, 'large_intestine', 2.4 + liIndex * 0.75);
      liIndex++;
    }

    this.recomputeRibParentCenter();
  }

  private recomputeRibParentCenter(): void {
    this.ribParentCenter.set(0, 0, 0);
    let count = 0;
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (entry.role !== 'ribcage') continue;
      this.ribParentCenter.addInPlace(entry.restParentCentroid);
      count++;
    }
    if (count > 0) {
      this.ribParentCenter.scaleInPlace(1 / count);
    }
  }

  public setPhysiologyState(patch: Partial<PhysiologyState>): void {
    if (this.disposed) return;

    if (patch.bloodLossMl !== undefined && Number.isFinite(patch.bloodLossMl)) {
      this.state.bloodLossMl = clamp(patch.bloodLossMl, 0, TOTAL_BLOOD_VOLUME_ML);
    }
    if (patch.bloodLossPct !== undefined) {
      this.state.bloodLossPct =
        patch.bloodLossPct === null || !Number.isFinite(patch.bloodLossPct)
          ? null
          : clamp(patch.bloodLossPct, 0, 100);
    }
    if (patch.heartRateBpm !== undefined) {
      this.state.heartRateBpm =
        patch.heartRateBpm === null || !Number.isFinite(patch.heartRateBpm)
          ? null
          : clamp(patch.heartRateBpm, 0, 260);
    }
    if (patch.respiratoryRate !== undefined) {
      this.state.respiratoryRate =
        patch.respiratoryRate === null || !Number.isFinite(patch.respiratoryRate)
          ? null
          : clamp(patch.respiratoryRate, 0, 60);
    }
    if (patch.heartPunctured !== undefined) {
      this.state.heartPunctured = patch.heartPunctured;
    }
    if (patch.cardiacArrest !== undefined) {
      this.state.cardiacArrest = patch.cardiacArrest;
    }
    if (patch.cardiacTamponade !== undefined && Number.isFinite(patch.cardiacTamponade)) {
      this.state.cardiacTamponade = clamp(patch.cardiacTamponade, 0, 1);
    }
    if (patch.leftLungPunctured !== undefined) {
      this.state.leftLungPunctured = patch.leftLungPunctured;
    }
    if (patch.rightLungPunctured !== undefined) {
      this.state.rightLungPunctured = patch.rightLungPunctured;
    }
    if (patch.isDead !== undefined) {
      this.state.isDead = patch.isDead;
    }
    if (patch.upperThoraxSevered !== undefined) {
      this.state.upperThoraxSevered = patch.upperThoraxSevered;
    }
    if (patch.timeLapseMinutes !== undefined && Number.isFinite(patch.timeLapseMinutes)) {
      this.state.timeLapseMinutes = clamp(patch.timeLapseMinutes, 0, 30);
    }
    if (patch.paused !== undefined) {
      this.state.paused = patch.paused;
    }
  }

  public setXRayVisible(visible: boolean): void {
    if (this.disposed) return;
    this.xrayVisible = visible;
  }

  /**
   * Advances breathing, pneumothorax collapse, Lub-Dub heartbeat, diaphragmatic shift,
   * and GI peristalsis (with 60-120s post-mortem exponential decay) and applies local offsets.
   */
  public update(dt: number): void {
    if (this.disposed || this.entries.length === 0) return;
    if (!Number.isFinite(dt) || dt <= 0) return;

    const clampedDt = Math.min(dt, MAX_DT_SEC);
    const bloodLossPct =
      this.state.bloodLossPct !== null
        ? clamp(this.state.bloodLossPct, 0, 100)
        : clamp((this.state.bloodLossMl / TOTAL_BLOOD_VOLUME_ML) * 100, 0, 100);

    // --- 1. Cardiac Metrics & Rapid Fade-to-Flatline ---
    const lethalCardiacTrigger =
      this.state.heartPunctured ||
      this.state.cardiacArrest ||
      this.state.isDead ||
      this.state.upperThoraxSevered ||
      (this.state.heartRateBpm !== null && this.state.heartRateBpm <= 0) ||
      bloodLossPct >= 52;

    let effectiveHeartBpm = 0;
    let cardiacAmp = 0;

    if (!this.state.paused) {
      if (
        this.state.upperThoraxSevered ||
        (this.state.cardiacArrest &&
          (this.state.heartRateBpm ?? 0) <= 0 &&
          this.state.timeLapseMinutes >= 15)
      ) {
        this.cardiacFadeElapsedSec = this.cardiacFlatlineFadeSec;
        this.cardiacFlatlined = true;
      } else if (lethalCardiacTrigger) {
        this.cardiacFadeElapsedSec = Math.min(
          this.cardiacFlatlineFadeSec,
          this.cardiacFadeElapsedSec + clampedDt
        );
        if (this.cardiacFadeElapsedSec >= this.cardiacFlatlineFadeSec) {
          this.cardiacFlatlined = true;
        }
      } else {
        this.cardiacFadeElapsedSec = 0;
        this.cardiacFlatlined = false;
      }
    }

    if (this.cardiacFlatlined) {
      effectiveHeartBpm = 0;
      cardiacAmp = 0;
    } else if (lethalCardiacTrigger) {
      const fade01 = clamp(1 - this.cardiacFadeElapsedSec / this.cardiacFlatlineFadeSec, 0, 1);
      const fadeCurve = fade01 * fade01;
      const startAgonalBpm =
        this.state.heartRateBpm !== null && this.state.heartRateBpm > 0
          ? clamp(this.state.heartRateBpm, 36, this.maxTachycardiaBpm)
          : 78;
      effectiveHeartBpm = startAgonalBpm * (0.25 + 0.75 * fade01);
      cardiacAmp = fadeCurve;
    } else {
      if (this.state.heartRateBpm !== null) {
        if (bloodLossPct <= 0.1 && this.state.heartRateBpm <= 76) {
          effectiveHeartBpm = this.restingHeartBpm;
        } else {
          effectiveHeartBpm = clamp(this.state.heartRateBpm, 40, this.maxTachycardiaBpm);
        }
      } else {
        const shockProgress = clamp(bloodLossPct / 42, 0, 1);
        const smoothShock = shockProgress * shockProgress * (3 - 2 * shockProgress);
        effectiveHeartBpm =
          this.restingHeartBpm + (this.maxTachycardiaBpm - this.restingHeartBpm) * smoothShock;
      }
      cardiacAmp = 1;
    }

    if (!this.state.paused && effectiveHeartBpm > 0) {
      this.heartPhase01 = (this.heartPhase01 + clampedDt * (effectiveHeartBpm / 60)) % 1;
    }

    const tamponadeDamp = 1 - this.state.cardiacTamponade * 0.72;
    const hypovolemiaDamp = 1 - clamp(bloodLossPct / 70, 0, 0.45);
    const totalCardiacEnvelope = cardiacAmp * tamponadeDamp * hypovolemiaDamp;
    const lub = evaluateLubPeak(this.heartPhase01) * totalCardiacEnvelope;
    const dub = evaluateDubPeak(this.heartPhase01) * totalCardiacEnvelope;
    const arterialPulse =
      effectiveHeartBpm > 0
        ? evaluateLubPeak((this.heartPhase01 + 0.89) % 1) * cardiacAmp * hypovolemiaDamp
        : 0;

    this.lastEffectiveHeartBpm = effectiveHeartBpm;
    this.lastLubDubPulse = lub + dub;

    // --- 2. Respiration & Unilateral Pneumothorax Collapse ---
    const targetLeftCollapse = normalizePunctured(this.state.leftLungPunctured);
    const targetRightCollapse = normalizePunctured(this.state.rightLungPunctured);

    const breathingHalted =
      this.state.upperThoraxSevered ||
      this.state.isDead ||
      this.state.cardiacArrest ||
      this.cardiacFlatlined ||
      (this.state.respiratoryRate !== null && this.state.respiratoryRate <= 0);

    let effectiveBreathBpm = 0;
    if (!breathingHalted) {
      if (this.state.respiratoryRate !== null) {
        if (
          bloodLossPct <= 0.1 &&
          targetLeftCollapse <= 0.01 &&
          targetRightCollapse <= 0.01 &&
          this.state.respiratoryRate <= 16
        ) {
          effectiveBreathBpm = this.restingBreathBpm;
        } else {
          effectiveBreathBpm = clamp(this.state.respiratoryRate, 4, 36);
        }
      } else {
        const shockProgress = clamp(bloodLossPct / 42, 0, 1);
        const pneumoDrive = (targetLeftCollapse + targetRightCollapse) * 0.25;
        const drive = clamp(shockProgress + pneumoDrive, 0, 1);
        effectiveBreathBpm = this.restingBreathBpm + 19 * drive;
      }
    }

    if (!this.state.paused) {
      const collapseLerp = 1 - Math.exp(-clampedDt * 1.85);
      this.leftCollapseSmooth += (targetLeftCollapse - this.leftCollapseSmooth) * collapseLerp;
      this.rightCollapseSmooth += (targetRightCollapse - this.rightCollapseSmooth) * collapseLerp;
      if (this.leftCollapseSmooth < 0.0005 && targetLeftCollapse === 0) this.leftCollapseSmooth = 0;
      if (this.rightCollapseSmooth < 0.0005 && targetRightCollapse === 0) this.rightCollapseSmooth = 0;

      if (!breathingHalted && effectiveBreathBpm > 0) {
        this.breathPhase01 = (this.breathPhase01 + clampedDt * (effectiveBreathBpm / 60)) % 1;
        const targetBreathWave = evaluateBreathingCycle(this.breathPhase01);
        const riseLerp = 1 - Math.exp(-clampedDt * 18);
        this.breathWaveSmooth += (targetBreathWave - this.breathWaveSmooth) * riseLerp;
      } else if (this.state.upperThoraxSevered) {
        this.breathWaveSmooth = 0;
      } else {
        this.breathWaveSmooth *= Math.exp(-clampedDt * 2.6);
        if (this.breathWaveSmooth < 0.001) this.breathWaveSmooth = 0;
      }

      const targetLeftComp = breathingHalted
        ? 0
        : this.rightCollapseSmooth * (1 - this.leftCollapseSmooth);
      const targetRightComp = breathingHalted
        ? 0
        : this.leftCollapseSmooth * (1 - this.rightCollapseSmooth);
      const compLerp = 1 - Math.exp(-clampedDt * 2.2);
      this.leftCompSmooth += (targetLeftComp - this.leftCompSmooth) * compLerp;
      this.rightCompSmooth += (targetRightComp - this.rightCompSmooth) * compLerp;
      if (this.leftCompSmooth < 0.0005 && targetLeftComp === 0) this.leftCompSmooth = 0;
      if (this.rightCompSmooth < 0.0005 && targetRightComp === 0) this.rightCompSmooth = 0;
    }

    this.lastEffectiveBreathBpm = effectiveBreathBpm;

    // --- 3. GI Peristalsis + Post-Mortem Exponential Decay (60-120s) ---
    const postMortemActive =
      this.state.isDead ||
      this.state.cardiacArrest ||
      this.cardiacFlatlined ||
      this.state.upperThoraxSevered;

    let giAmp = 1;
    let giSpeed = 1;

    if (postMortemActive) {
      if (!this.state.paused) {
        this.postMortemElapsedSec += clampedDt;
      }
      giAmp = evaluatePostMortemAmplitude(
        this.postMortemElapsedSec,
        this.postMortemGiDecayDurationSec
      );
      giSpeed = evaluatePostMortemSpeed(
        this.postMortemElapsedSec,
        this.postMortemGiDecayDurationSec
      );
    } else {
      this.postMortemElapsedSec = 0;
      giAmp = 1;
      giSpeed = 1 - clamp(bloodLossPct / 80, 0, 0.25);
    }

    if (!this.state.paused) {
      this.giPhaseRad += clampedDt * giSpeed;
    }

    this.lastGiAmplitude = giAmp;
    this.lastGiSpeed = giSpeed;

    // --- 4. Compute & Apply Local Offsets Per Tracked Organ Mesh ---
    const cm = this.localUnitsPerCm;
    const bw = this.breathWaveSmooth;
    const xrayClampFactor = this.xrayVisible ? 1.0 : 0.35;
    const maxScaleUpper = this.xrayVisible ? 1.08 : 1.015;

    const leftDiaph = clamp(1 - 0.55 * this.leftCollapseSmooth + 0.15 * this.leftCompSmooth, 0.25, 1.15);
    const rightDiaph = clamp(1 - 0.55 * this.rightCollapseSmooth + 0.15 * this.rightCompSmooth, 0.25, 1.15);

    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (entry.mesh.isDisposed()) continue;

      if (this.suspendedMeshes.has(entry.mesh)) {
        entry.offsetPos.set(0, 0, 0);
        entry.offsetScale.set(1, 1, 1);
        entry.offsetRot.set(0, 0, 0);
        continue;
      }

      let posX = 0;
      let posY = 0;
      let posZ = 0;
      let scaleX = 1;
      let scaleY = 1;
      let scaleZ = 1;
      let rotX = 0;
      let rotY = 0;
      let rotZ = 0;

      switch (entry.role) {
        case 'ribcage': {
          if (this.state.upperThoraxSevered) break;
          const baseXZ = this.isEmbeddedAnatomy ? 0.009 : 0.016;
          const baseY = this.isEmbeddedAnatomy ? 0.0035 : 0.008;
          const baseLiftCm = this.isEmbeddedAnatomy ? 0.08 : 0.14;
          const sXZ = 1 + baseXZ * bw * xrayClampFactor;
          const sY = 1 + baseY * bw * xrayClampFactor;
          scaleX = sXZ;
          scaleY = sY;
          scaleZ = sXZ;
          posX = (entry.restParentCentroid.x - this.ribParentCenter.x) * (sXZ - 1);
          posY = (entry.restParentCentroid.y - this.ribParentCenter.y) * (sY - 1) + baseLiftCm * cm * bw * xrayClampFactor;
          posZ = (entry.restParentCentroid.z - this.ribParentCenter.z) * (sXZ - 1);
          break;
        }

        case 'lung_left':
        case 'lung_right': {
          if (this.state.upperThoraxSevered) break;
          const isLeft = entry.role === 'lung_left';
          const collapse = isLeft ? this.leftCollapseSmooth : this.rightCollapseSmooth;
          const comp = isLeft ? this.leftCompSmooth : this.rightCompSmooth;
          const excursionAmp = (1 - 0.85 * collapse) * (1 + 0.32 * comp);
          const hyperinflateBias = 0.015 * comp * xrayClampFactor;

          const baseScaleXZ = (1 - 0.38 * collapse) * (1 + hyperinflateBias);
          const baseScaleY = (1 - 0.28 * collapse) * (1 + hyperinflateBias * 0.7);
          scaleX = baseScaleXZ * (1 + 0.036 * bw * excursionAmp * xrayClampFactor);
          scaleY = baseScaleY * (1 + 0.042 * bw * excursionAmp * xrayClampFactor);
          scaleZ = baseScaleXZ * (1 + 0.032 * bw * excursionAmp * xrayClampFactor);

          posX = entry.medialSign * 0.75 * cm * collapse;
          posY = 0.32 * cm * collapse - 0.14 * cm * bw * excursionAmp * xrayClampFactor;
          posZ = -0.20 * cm * collapse;
          break;
        }

        case 'lung_trachea': {
          if (this.state.upperThoraxSevered) break;
          const sXZ = 1 + 0.010 * bw * xrayClampFactor;
          scaleX = sXZ;
          scaleZ = sXZ;
          posY = -0.06 * cm * bw * xrayClampFactor;
          break;
        }

        case 'heart': {
          if (this.state.upperThoraxSevered) break;
          scaleX = 1 - 0.055 * lub + 0.022 * dub;
          scaleY = 1 - 0.032 * lub + 0.014 * dub;
          scaleZ = 1 - 0.050 * lub + 0.020 * dub;
          rotY = 0.034 * lub - 0.012 * dub;
          rotZ = -0.016 * lub;
          posZ = 0.085 * cm * lub * xrayClampFactor;
          break;
        }

        case 'aorta': {
          if (this.state.upperThoraxSevered) break;
          const pulse = 0.026 * arterialPulse * xrayClampFactor;
          scaleX = 1 + pulse;
          scaleZ = 1 + pulse;
          break;
        }

        case 'liver': {
          posY = -0.40 * cm * bw * rightDiaph * xrayClampFactor;
          rotX = 0.010 * bw * rightDiaph * xrayClampFactor;
          break;
        }

        case 'kidney_left': {
          const leftKidneyDiaph = clamp(1 - 0.45 * this.leftCollapseSmooth + 0.12 * this.leftCompSmooth, 0.3, 1.12);
          posY = -0.24 * cm * bw * leftKidneyDiaph * xrayClampFactor;
          break;
        }

        case 'kidney_right': {
          const rightKidneyDiaph = clamp(1 - 0.45 * this.rightCollapseSmooth + 0.12 * this.rightCompSmooth, 0.3, 1.12);
          posY = -0.24 * cm * bw * rightKidneyDiaph * xrayClampFactor;
          break;
        }

        case 'spleen': {
          posY = -0.18 * cm * bw * leftDiaph * xrayClampFactor;
          break;
        }

        case 'stomach': {
          const w1 = Math.sin(this.giPhaseRad * 0.40 + entry.phaseSeed);
          const w2 = Math.sin(this.giPhaseRad * 0.78 + entry.phaseSeed * 1.6);
          const g = giAmp * xrayClampFactor;
          scaleX = 1 + 0.020 * g * w1;
          scaleY = 1 - 0.015 * g * w1 + 0.008 * g * w2;
          scaleZ = 1 + 0.018 * g * w2;
          posX = 0.055 * cm * g * w1;
          posY = -0.16 * cm * bw * leftDiaph * xrayClampFactor + 0.045 * cm * g * w2;
          rotZ = 0.013 * g * w1;
          break;
        }

        case 'small_intestine': {
          const w1 = Math.sin(this.giPhaseRad * 0.62 + entry.phaseSeed);
          const w2 = Math.cos(this.giPhaseRad * 1.04 + entry.phaseSeed * 1.35);
          const g = giAmp * xrayClampFactor;
          scaleX = 1 + 0.019 * g * w1;
          scaleY = 1 - 0.014 * g * w2;
          scaleZ = 1 + 0.017 * g * w2;
          posX = 0.065 * cm * g * w1;
          posY = 0.050 * cm * g * w2;
          posZ = 0.040 * cm * g * w1;
          rotY = 0.012 * g * w1;
          rotX = 0.008 * g * w2;
          break;
        }

        case 'large_intestine': {
          const w1 = Math.sin(this.giPhaseRad * 0.42 + entry.phaseSeed);
          const w2 = Math.cos(this.giPhaseRad * 0.74 + entry.phaseSeed * 1.35);
          const g = giAmp * xrayClampFactor;
          scaleX = 1 + 0.019 * g * w1;
          scaleY = 1 - 0.014 * g * w2;
          scaleZ = 1 + 0.017 * g * w2;
          posX = 0.065 * cm * g * w1;
          posY = 0.050 * cm * g * w2;
          posZ = 0.040 * cm * g * w1;
          rotY = 0.012 * g * w1;
          rotX = 0.008 * g * w2;
          break;
        }
      }

      scaleX = clamp(scaleX, 0.42, maxScaleUpper);
      scaleY = clamp(scaleY, 0.48, maxScaleUpper);
      scaleZ = clamp(scaleZ, 0.42, maxScaleUpper);

      entry.offsetPos.set(posX, posY, posZ);
      entry.offsetScale.set(scaleX, scaleY, scaleZ);
      entry.offsetRot.set(rotX, rotY, rotZ);

      if (entry.mesh.isVisible) {
        this.applyEntryTransform(entry);
      }
    }
  }

  private applyEntryTransform(entry: VitalityEntry): void {
    this.tmpTotalScale.set(
      entry.restScaling.x * entry.offsetScale.x,
      entry.restScaling.y * entry.offsetScale.y,
      entry.restScaling.z * entry.offsetScale.z
    );

    Quaternion.RotationYawPitchRollToRef(
      entry.offsetRot.y,
      entry.offsetRot.x,
      entry.offsetRot.z,
      this.tmpOffsetQuat
    );
    entry.restQuaternion.multiplyToRef(this.tmpOffsetQuat, this.tmpTotalQuat);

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
      entry.restParentCentroid.x + entry.offsetPos.x - this.tmpRotatedCentroid.x,
      entry.restParentCentroid.y + entry.offsetPos.y - this.tmpRotatedCentroid.y,
      entry.restParentCentroid.z + entry.offsetPos.z - this.tmpRotatedCentroid.z
    );
  }

  /**
   * Zero-allocation read of the current computed vitality offsets for a mesh,
   * allowing {@link OrganPhysicsController} to layer recoil springs cleanly on top.
   */
  public readMeshVitalityOffset(
    mesh: AbstractMesh,
    outPos: Vector3,
    outScale: Vector3,
    outRot: Vector3
  ): boolean {
    if (this.disposed || this.suspendedMeshes.has(mesh)) {
      outPos.set(0, 0, 0);
      outScale.set(1, 1, 1);
      outRot.set(0, 0, 0);
      return false;
    }
    const entry = this.entryByMesh.get(mesh);
    if (!entry) {
      outPos.set(0, 0, 0);
      outScale.set(1, 1, 1);
      outRot.set(0, 0, 0);
      return false;
    }
    outPos.copyFrom(entry.offsetPos);
    outScale.copyFrom(entry.offsetScale);
    outRot.copyFrom(entry.offsetRot);
    return true;
  }

  public getBreathWave(): number {
    return this.breathWaveSmooth;
  }

  public getSnapshot(): OrganVitalitySnapshot {
    return {
      heartRateBpm: this.lastEffectiveHeartBpm,
      respiratoryRate: this.lastEffectiveBreathBpm,
      breathWave: this.breathWaveSmooth,
      lubDubPulse: this.lastLubDubPulse,
      leftLungCollapse: this.leftCollapseSmooth,
      rightLungCollapse: this.rightCollapseSmooth,
      leftLungCompensation: this.leftCompSmooth,
      rightLungCompensation: this.rightCompSmooth,
      giPeristalsisAmplitude: this.lastGiAmplitude,
      giPeristalsisSpeed: this.lastGiSpeed,
      isDead: this.state.isDead || this.state.cardiacArrest || this.cardiacFlatlined,
      isCardiacFlatline: this.cardiacFlatlined,
      postMortemElapsedSec: this.postMortemElapsedSec,
      trackedOrganCount: this.entries.length,
    };
  }

  /**
   * Pauses/zeroes vitality animations on detached/severed organ halves
   * and restores their exact cached rest transforms.
   */
  public suspendOrgans(meshes: readonly AbstractMesh[], upperThoraxSevered = false): void {
    if (this.disposed) return;

    if (upperThoraxSevered) {
      this.state.upperThoraxSevered = true;
      this.state.cardiacArrest = true;
      this.cardiacFadeElapsedSec = this.cardiacFlatlineFadeSec;
      this.cardiacFlatlined = true;
      this.breathWaveSmooth = 0;
      this.leftCompSmooth = 0;
      this.rightCompSmooth = 0;
    }

    for (let i = 0; i < meshes.length; i++) {
      const m = meshes[i];
      this.suspendedMeshes.add(m);
      const entry = this.entryByMesh.get(m);
      if (entry) {
        entry.offsetPos.set(0, 0, 0);
        entry.offsetScale.set(1, 1, 1);
        entry.offsetRot.set(0, 0, 0);
        if (!entry.mesh.isDisposed()) {
          entry.mesh.position.copyFrom(entry.restPosition);
          entry.mesh.scaling.copyFrom(entry.restScaling);
          if (entry.usesQuaternion && entry.mesh.rotationQuaternion) {
            entry.mesh.rotationQuaternion.copyFrom(entry.restQuaternion);
          } else {
            entry.mesh.rotation.copyFrom(entry.restRotation);
          }
        }
      }
    }
  }

  /**
   * Restores every tracked mesh to its exact cached rest transform.
   */
  public restoreRestTransforms(): void {
    if (this.disposed) return;
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      entry.offsetPos.set(0, 0, 0);
      entry.offsetScale.set(1, 1, 1);
      entry.offsetRot.set(0, 0, 0);
      if (entry.mesh.isDisposed()) continue;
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
   * Re-captures rest transforms from current meshes (e.g., after calibration changes).
   */
  public recaptureRestTransforms(): void {
    if (this.disposed) return;
    this.refreshLocalUnitsPerCm();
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

      this.tmpScaledCentroid.set(
        entry.localCentroid.x * entry.restScaling.x,
        entry.localCentroid.y * entry.restScaling.y,
        entry.localCentroid.z * entry.restScaling.z
      );
      this.tmpScaledCentroid.rotateByQuaternionToRef(entry.restQuaternion, this.tmpWorldCentroid);
      entry.restParentCentroid.copyFrom(entry.restPosition).addInPlace(this.tmpWorldCentroid);
      entry.medialSign = this.computeMedialSign(entry.role, entry.restParentCentroid);

      entry.offsetPos.set(0, 0, 0);
      entry.offsetScale.set(1, 1, 1);
      entry.offsetRot.set(0, 0, 0);
    }
    this.recomputeRibParentCenter();
  }

  /**
   * Resets physiological state, post-mortem decay timers, phase accumulators,
   * and restores exact cached rest transforms.
   */
  public reset(): void {
    if (this.disposed) return;

    this.suspendedMeshes.clear();
    this.state.bloodLossMl = 0;
    this.state.bloodLossPct = null;
    this.state.heartRateBpm = null;
    this.state.respiratoryRate = null;
    this.state.heartPunctured = false;
    this.state.cardiacArrest = false;
    this.state.cardiacTamponade = 0;
    this.state.leftLungPunctured = false;
    this.state.rightLungPunctured = false;
    this.state.isDead = false;
    this.state.upperThoraxSevered = false;
    this.state.timeLapseMinutes = 0;
    this.state.paused = false;

    this.heartPhase01 = 0;
    this.breathPhase01 = 0;
    this.breathWaveSmooth = 0;
    this.leftCollapseSmooth = 0;
    this.rightCollapseSmooth = 0;
    this.leftCompSmooth = 0;
    this.rightCompSmooth = 0;
    this.cardiacFadeElapsedSec = 0;
    this.cardiacFlatlined = false;
    this.postMortemElapsedSec = 0;
    this.giPhaseRad = 0;

    this.lastEffectiveHeartBpm = this.restingHeartBpm;
    this.lastEffectiveBreathBpm = this.restingBreathBpm;
    this.lastLubDubPulse = 0;
    this.lastGiAmplitude = 1;
    this.lastGiSpeed = 1;

    this.restoreRestTransforms();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.reset();
    this.entries.length = 0;
    this.entryByMesh.clear();
    this.suspendedMeshes.clear();
    this.disposed = true;
  }
}
