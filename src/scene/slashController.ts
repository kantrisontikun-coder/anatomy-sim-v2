import {
  AbstractMesh, ArcRotateCamera, Color3, Curve3, DynamicTexture, Matrix, Mesh, MeshBuilder,
  Observer, ParticleSystem, type PickingInfo, Quaternion, Ray, Scene, StandardMaterial, TransformNode, Vector3,
} from '@babylonjs/core';
import {
  type DismembermentController,
  getWeaponSeverThresholds,
  MAX_SWING_FORCE_N,
  type SeverableZoneId,
  type SeverExecutionResult,
  type SeverSubRegion,
} from '../dismembermentEngine';
import { meleeAudioEngine } from '../meleeAudioEngine';
import { BLOOD_HEX, BLOOD_PRESETS, bloodColor4 } from './bloodPalette';
import type { BloodSimulationSystem } from './bloodSystem';
import type { BuiltOrgansRig } from './organBuilder';
import {
  type BoneDamageTier,
  computeSlashCutPlane,
  computeUnifiedCutDirection, isFiniteVec3, simulateSlash, SLASH_CM_TO_WORLD, SLASH_WORLD_TO_CM,
  type SlashSimulationResult, type SlashTraumaReport,
} from './slashEngine';
import {
  buildSlashWeapon, getSlashWeaponPreset, type BuiltSlashWeapon, type SlashWeaponId, type SlashWeaponPreset,
} from './slashWeapons';
import type { ReplayScrubberState, SlowMoSpeed } from '../types';
import {
  getBiomechanicalSlicePhaseLabel,
  getMeleePhaseLabel,
  MELEE_REPLAY_DURATIONS_SEC,
  SLASH_REPLAY_PHASES,
  type SlashReplaySnapshot,
} from './meleeReplayTypes';
import {
  attachFallPoseLut,
  buildSlicePlan,
  createIdleSliceFrameState,
  evaluateSliceAt,
  SLICE_PHASE_T,
  type MutableSliceFrameState,
  type SliceFrameState,
  type SlicePlan,
} from './slicePlan';
import type { CommittedOrganDamage, TraumaRegistry } from './traumaRegistry';
import {
  classifyWoundDepthTier,
  disposeWoundMeshSafely,
  getCachedSlashWoundMaterial,
} from './woundMaterials';
import type { SlashKatanaPose } from './weaponModelController';
import { isOpaqueGarmentHit, multiPickFlesh, pickFirstFlesh } from './meshClassifier';
export type { SlashKatanaPose, SliceFrameState, SlicePlan };

export type QuickArcOrientation = 'horizontal' | 'diag_down' | 'diag_up';

export interface SlashUiState {
  readonly drawMode: boolean;
  readonly hasArc: boolean;
  readonly arcLengthCm: number;
  readonly isAnimating: boolean;
  readonly activeQuickArc: QuickArcOrientation;
  readonly presetId: SlashWeaponId;
  readonly dismembermentEnabled: boolean;
  readonly swingForceN: number;
  readonly bladePitchDeg: number;
  readonly canSeverWithCurrentSettings: boolean;
  readonly severHintTh: string | null;
}

export interface SlashCommittedEvent {
  readonly woundId: string;
  readonly result: SlashSimulationResult;
  readonly zOffsetSlot: number;
  readonly severResult: SeverExecutionResult | null;
  readonly wrappedContourPoints?: readonly Vector3[];
  readonly wrappedContourNormals?: readonly Vector3[];
}

export interface SlashSeverExecutedEvent {
  readonly woundId: string;
  readonly severResult: SeverExecutionResult;
  readonly slashResult: SlashSimulationResult;
  readonly zOffsetSlot: number;
}

export interface SlashContactEvent {
  readonly woundId: string;
  readonly result: SlashSimulationResult;
  readonly willSever: boolean;
  readonly slashStartT: number;
}

export interface SlashControllerCallbacks {
  readonly onStateChanged?: (state: SlashUiState) => void;
  readonly onSlashContact?: (event: SlashContactEvent) => void;
  readonly onBeforeSever?: () => void;
  readonly onSlashCommitted?: (event: SlashCommittedEvent) => void;
  readonly onSeverExecuted?: (event: SlashSeverExecutedEvent) => void;
  readonly onSlashCompleted?: (report: SlashTraumaReport) => void;
  readonly onAnimationStateChanged?: (isAnimating: boolean) => void;
  readonly onAutoXRayRequest?: () => void;
  readonly onMessage?: (msg: string) => void;
  readonly onReplayStateChanged?: (state: ReplayScrubberState) => void;
  readonly onLiveProgress?: (progress01: number) => void;
  readonly onKatanaPose?: (pose: SlashKatanaPose | null) => void;
  readonly onSliceFrameState?: (state: Readonly<SliceFrameState>) => void;
  readonly withRestPose?: <T>(fn: () => T) => T;
  /** True while new input must be ignored (e.g. a character model swap is loading) */
  readonly isInputBlocked?: () => boolean;
}

interface PendingSeverPlan {
  readonly zone: SeverableZoneId;
  readonly subRegion: SeverSubRegion;
  readonly planePoint: Vector3;
  readonly planeNormal: Vector3;
  readonly slashDirection: Vector3;
  readonly bladePitchRad: number;
  readonly swingForceN: number;
  readonly weaponId: SlashWeaponId;
  readonly cutArcPoints: readonly Vector3[];
}

const SEVER_ZONE_LABEL_TH: Readonly<Record<SeverableZoneId, string>> = {
  left_arm: 'แขนซ้ายถูกตัดขาดสมบูรณ์ (Left Arm Amputation)',
  right_arm: 'แขนขวาถูกตัดขาดสมบูรณ์ (Right Arm Amputation)',
  left_leg: 'ขาซ้ายถูกตัดขาดสมบูรณ์ (Left Leg Amputation)',
  right_leg: 'ขาขวาถูกตัดขาดสมบูรณ์ (Right Leg Amputation)',
  neck_head: 'ศีรษะและลำคอถูกตัดขาดสมบูรณ์ (Complete Decapitation)',
  torso_waist: 'ลำตัวถูกตัดขาดครึ่งท่อนสมบูรณ์ (Complete Torso Transection)',
};

function enrichReportWithSever(
  base: SlashTraumaReport,
  zone: SeverableZoneId,
  subRegion: SeverSubRegion
): SlashTraumaReport {
  const isInstantFatal = zone === 'torso_waist' || zone === 'neck_head';
  const severedLabelTh = SEVER_ZONE_LABEL_TH[zone];
  const severHemorrhageNote =
    zone === 'torso_waist'
      ? 'ลำตัวถูกตัดขาดครึ่งท่อนสมบูรณ์ — หลอดเลือดแดงใหญ่ช่องท้อง (Aorta), หลอดเลือดดำใหญ่ (IVC), กระดูกสันหลัง และอวัยวะภายในถูกตัดขาดพร้อมกัน เสียชีวิตทันที'
      : zone === 'neck_head'
        ? 'ศีรษะถูกตัดขาดสมบูรณ์ — หลอดเลือดแดงคาโรติดทั้งสองข้าง หลอดลม และไขสันหลังระดับคอขาดทันที'
        : zone === 'left_leg' || zone === 'right_leg'
          ? 'ขาถูกตัดขาดสมบูรณ์พร้อมกระดูกต้นขา/หน้าแข้ง — หลอดเลือดแดงใหญ่ขา (Femoral/Tibial) พุ่งเป็นจังหวะความดันสูง เข้าสู่ภาวะช็อกระดับ III–IV เฉียบพลัน'
          : 'แขนถูกตัดขาดสมบูรณ์พร้อมกระดูกแขน — หลอดเลือดแดงใหญ่แขน (Brachial/Radial) พุ่งเป็นจังหวะ เสียเลือดปริมาณมากระดับ III–IV';

  const severFirstAid = isInstantFatal
    ? [
        'ภาวะบาดเจ็บถึงแก่ชีวิตเฉียบพลัน (Non-Survivable Catastrophic Transection): ไม่สามารถกู้ชีพได้ในภาคสนาม',
        ...base.firstAidAtlsTh,
      ]
    : [
        'รัดสายห้ามเลือด (Tourniquet) เหนือตอแผลที่ถูกตัดขาด 5–8 ซม. ทันทีเพื่อหยุดเลือดแดงใหญ่พุ่ง พร้อมให้สารน้ำ/เลือดทดแทน (Massive Transfusion Protocol)',
        'เก็บรักษาชิ้นส่วนอวัยวะที่ถูกตัดขาดในผ้าก๊อซชุบน้ำเกลือหมาดใส่ถุงปิดสนิทแช่น้ำแข็ง (ห้ามสัมผัสน้ำแข็งโดยตรง) และส่งห้องผ่าตัดฉุกเฉินทันที',
        ...base.firstAidAtlsTh,
      ];

  return {
    ...base,
    woundType: 'Chop Wound',
    woundTypeTh: isInstantFatal
      ? 'แผลตัดขาดลำตัว/ศีรษะสมบูรณ์ (Catastrophic Transection)'
      : 'แผลตัดขาดอวัยวะสมบูรณ์ (Traumatic Amputation)',
    hemorrhageSeverity: 'Massive / Catastrophic',
    hemorrhageSeverityTh: 'รุนแรงวิกฤตถึงชีวิต (Massive / Catastrophic)',
    hemorrhageNotes: [severHemorrhageNote, ...base.hemorrhageNotes],
    triageLevel: isInstantFatal || zone === 'left_leg' || zone === 'right_leg' ? 'black' : 'red',
    triageLabelTh: isInstantFatal
      ? 'ระดับความเร่งด่วนสีดำ (Critical / Fatal) — ตัดขาดลำตัวหรือศีรษะเสียชีวิตทันที'
      : 'ระดับความเร่งด่วนสีแดง/ดำ (Catastrophic Amputation) — ช็อกเสียเลือดระดับ III–IV เฉียบพลัน',
    survivalWindowTh: isInstantFatal
      ? 'เสียชีวิตเฉียบพลันภายในไม่กี่วินาที (Instant Fatal Transection)'
      : 'วิกฤตสูงสุด: 1 – 4 นาที (ต้องรัดสายห้ามเลือด Tourniquet ทันที)',
    firstAidAtlsTh: severFirstAid,
    severedZone: zone,
    severedSubRegion: subRegion,
    severedLabelTh,
  };
}

interface RawArcSample { readonly point: Vector3; readonly normal: Vector3; }
interface ResampledArc { readonly points: Vector3[]; readonly normals: Vector3[]; readonly tangents: Vector3[]; readonly lengthCm: number; }
interface SlashTextureCache { readonly bloodDropletTex: DynamicTexture; }

const PHYSICS_STEP_COUNT = 22;
/** Live cut progress at which the blade cleaves through and the 3D sever executes. */
const SEVER_CUT_PROGRESS = 0.45;
/** Replay progress t at which dismemberment detaches (matches biomechanical rear exit t_exit = 0.74). */
const SEVER_REPLAY_CUT_T = SLICE_PHASE_T.exit;
const MIN_HIT_SPACING_WORLD = 0.005; // 0.5 cm
const MAX_CONTIGUOUS_GAP_WORLD = 0.045; // 4.5 cm air-gap split threshold
const TAP_DRAG_THRESHOLD_PX = 8;
const SLASH_DRAW_ANGLE_RAD = (22 * Math.PI) / 180;
const TRAIL_SAMPLES = 10;

// Cached <= 256x256 procedural DynamicTextures per Scene (NEVER regenerated per slash)
const sceneTexCache = new WeakMap<Scene, SlashTextureCache>();

function buildBloodDropletTexture(scene: Scene): DynamicTexture {
  const tex = new DynamicTexture('slash_blood_droplet_tex', { width: 64, height: 64 }, scene, true);
  const ctx = tex.getContext();
  ctx.clearRect(0, 0, 64, 64);
  // Pure white soft-edged alpha droplet so ParticleSystem color1/color2 tinting NEVER double-darkens
  const g = ctx.createRadialGradient(28, 26, 3, 32, 32, 28);
  g.addColorStop(0.0, 'rgba(255,255,255,1.0)');
  g.addColorStop(0.45, 'rgba(255,255,255,0.95)');
  g.addColorStop(0.78, 'rgba(255,255,255,0.58)');
  g.addColorStop(1.0, 'rgba(255,255,255,0.0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(32, 32, 28, 0, Math.PI * 2);
  ctx.fill();
  tex.hasAlpha = true;
  tex.update();
  return tex;
}

function getSlashTextureCache(scene: Scene): SlashTextureCache {
  const existing = sceneTexCache.get(scene);
  if (existing) return existing;
  const created: SlashTextureCache = {
    bloodDropletTex: buildBloodDropletTexture(scene),
  };
  sceneTexCache.set(scene, created);
  scene.onDisposeObservable.addOnce(() => sceneTexCache.delete(scene));
  return created;
}

/** Outer body predicate via characterLoader.ts metadata (never hardcodes a single "skin" name) */
function isOuterBodyMesh(mesh: AbstractMesh): boolean {
  if (!mesh.isVisible || !mesh.isPickable || mesh.getTotalVertices() <= 0) return false;
  const meta = mesh.metadata as {
    isCharacterBody?: boolean;
    isSlashVisual?: boolean;
    isStabVisual?: boolean;
    isBloodVisual?: boolean;
  } | null;
  return Boolean(
    meta && meta.isCharacterBody && !meta.isSlashVisual && !meta.isStabVisual && !meta.isBloodVisual
  );
}

/**
 * Body-layer garment shell for slash arc sampling: garment texels of the character's own body meshes
 * (`mixed` skin + garment atlases such as Zhezhi's dress / stockings) and clothing meshes the loader filed under the
 * BODY layer (Qingxiao `Up` / `Down Sock` / `Down Pants` / `Down Shoe`, Chisa `Down_Nail`) - garments that ARE the
 * body surface where the GLB models no skin underneath. Loose layers (dresses, sheer sleeves, ribbons: category
 * `clothing`), accessories, hair and cosmetic hulls are never slash surfaces.
 */
function isSlashBodyLayerShell(mesh: AbstractMesh): boolean {
  if (!mesh.isEnabled() || !mesh.isVisible || mesh.getTotalVertices() <= 0) return false;
  const meta = mesh.metadata as {
    isCharacterMesh?: boolean;
    isCharacterBody?: boolean;
    meshClass?: string;
    category?: string;
    surfaceType?: string;
    userHidden?: boolean;
    isSlashVisual?: boolean;
    isStabVisual?: boolean;
    isBloodVisual?: boolean;
    isWoundDecal?: boolean;
  } | null;
  if (!meta || !meta.isCharacterMesh || meta.userHidden) return false;
  if (meta.isSlashVisual || meta.isStabVisual || meta.isBloodVisual || meta.isWoundDecal) return false;
  if (meta.category === 'hair' || meta.surfaceType === 'hair' || /hair|eye/i.test(mesh.name)) return false;
  if (meta.isCharacterBody) return mesh.isPickable;
  return meta.meshClass === 'clothing' && meta.category === 'body' && meta.surfaceType !== 'accessory';
}

/** Internal anatomy (embedded organs / bones) used to tell a front surface from a far (back) wall */
function isSlashAnatomyMesh(mesh: AbstractMesh, organSet: ReadonlySet<AbstractMesh>): boolean {
  if (!mesh.isEnabled() || mesh.getTotalVertices() <= 0) return false;
  if (organSet.has(mesh)) return true;
  const meta = (mesh.metadata ?? {}) as { isOrgan?: boolean; isSkeleton?: boolean; organId?: string };
  return Boolean(meta.isOrgan || meta.isSkeleton || meta.organId);
}

/** True when a pick hit a surface whose outward normal points along the ray (the inside of a far wall). */
function isExitFacingHit(hit: PickingInfo, rayDir: Vector3): boolean {
  const n = hit.getNormal(true);
  return Boolean(n && isFiniteVec3(n) && n.lengthSquared() > 1e-8 && Vector3.Dot(n, rayDir) > 0.05);
}

const ACCESSORY_EXCLUDE_RE = /ribbon|belt|flower|hair|sleeve|legring|star|glass|pin|buckle|accessory/i;

/** Strict bare body/skin predicate that filters out accessories, ribbons, belts & flowers when wrapping contours */
function isBareSkinBodyMesh(mesh: AbstractMesh): boolean {
  if (!isOuterBodyMesh(mesh)) return false;
  const meta = mesh.metadata as { surfaceType?: string; category?: string } | null;
  if (meta?.surfaceType === 'accessory' || meta?.surfaceType === 'hair') return false;
  if (meta?.category === 'hair') return false;
  const matName = mesh.material?.name ?? '';
  if (ACCESSORY_EXCLUDE_RE.test(mesh.name) || ACCESSORY_EXCLUDE_RE.test(matName)) return false;
  return true;
}

/** Interleaves DOUBLESIDE ribbon indices per segment so indexCount reveals front+back progressively in sync. */
function interleaveDoubleSideRibbonIndices(mesh: Mesh, segmentCount: number): number {
  const raw = mesh.getIndices();
  if (!raw || segmentCount <= 0) return 0;
  const expected = segmentCount * 12;
  if (raw.length === expected) {
    const half = segmentCount * 6;
    const out = new Uint32Array(expected);
    for (let s = 0; s < segmentCount; s++) {
      for (let k = 0; k < 6; k++) {
        out[s * 12 + k] = raw[s * 6 + k];
        out[s * 12 + 6 + k] = raw[half + s * 6 + k];
      }
    }
    mesh.setIndices(out);
    return 12;
  }
  return 6;
}

/**
 * Aligns locked local weapon axes (+Z hilt->tip, -Y sharp cutting edge, ±X blade thickness)
 * strictly from the slash arc tangent and inward cut direction:
 * - Blade sweeps smoothly along `tangent` with a 22° draw-cut angle into `cutDir`,
 *   ensuring `-bladeForward * bladeLength` places the hilt/handle cleanly OUTSIDE the body.
 * - Cutting edge (`-Y`) faces strictly INTO the body along `cutDir` (spine `+Y` faces outward).
 */
function alignSlashWeaponHiltAnchored(
  root: TransformNode, contactTipPoint: Vector3, cutDir: Vector3, tangent: Vector3,
  bladeLengthWorld: number, lateralJitterWorld = 0
): void {
  if (!isFiniteVec3(contactTipPoint) || !isFiniteVec3(cutDir) || !isFiniteVec3(tangent)) return;
  const c = cutDir.clone().normalize();
  const t = tangent.clone().normalize();

  // Sweep forward along tangent angled slightly inward so hilt always stays outside the skin surface
  const bladeForward = t.scale(Math.cos(SLASH_DRAW_ANGLE_RAD)).add(c.scale(Math.sin(SLASH_DRAW_ANGLE_RAD)));
  if (bladeForward.lengthSquared() < 1e-6) return;
  bladeForward.normalize();

  // Spine (+Y) faces OUTWARD away from body (-c), so cutting edge (-Y) faces strictly INTO the body (+c)
  const outward = c.scale(-1);
  let ySpine = outward.subtract(bladeForward.scale(Vector3.Dot(outward, bladeForward)));
  if (ySpine.lengthSquared() < 1e-6) {
    ySpine = Vector3.Cross(
      Math.abs(Vector3.Dot(bladeForward, Vector3.Up())) > 0.95 ? Vector3.Right() : Vector3.Up(),
      bladeForward
    );
  }
  ySpine.normalize();

  const xThick = Vector3.Cross(ySpine, bladeForward);
  if (xThick.lengthSquared() < 1e-6) return;
  xThick.normalize();
  const orthoY = Vector3.Cross(bladeForward, xThick).normalize();

  const rotMat = Matrix.Identity();
  Matrix.FromXYZAxesToRef(xThick, orthoY, bladeForward, rotMat);
  if (!root.rotationQuaternion) root.rotationQuaternion = Quaternion.Identity();
  Quaternion.FromRotationMatrixToRef(rotMat, root.rotationQuaternion);

  // HILT ANCHOR: hilt stays cleanly outside body behind start of cut path
  root.position.copyFrom(
    contactTipPoint.subtract(bladeForward.scale(bladeLengthWorld)).add(xThick.scale(lateralJitterWorld))
  );
}

/** Zero-allocation linear interpolation across an array of recorded arc/tangent samples */
function sampleVecToRef(arr: readonly Vector3[], u01: number, out: Vector3): Vector3 {
  const n = arr.length;
  if (n === 0) {
    out.set(0, 0, 0);
    return out;
  }
  if (n === 1) {
    out.copyFrom(arr[0]);
    return out;
  }
  const f = Math.max(0, Math.min(1, u01)) * (n - 1);
  const i0 = Math.min(n - 2, Math.floor(f));
  const t = f - i0;
  Vector3.LerpToRef(arr[i0], arr[i0 + 1], t, out);
  return out;
}

/**
 * Independent committed slash wound container.
 * Persists surface wound ribbon, X-Ray curved slice plane, bone kerf/fracture markers,
 * and blood emitters across subsequent slashes, Clear Arc, and mode switches until FIFO eviction or Reset.
 */
class CommittedSlashWound {
  public readonly woundId: string;
  public readonly result: SlashSimulationResult;
  public readonly rootNode: TransformNode;
  private readonly scene: Scene;
  private readonly bloodSystem: BloodSimulationSystem | null;
  private woundRibbon: Mesh | null = null;
  private sliceRibbon: Mesh | null = null;
  private readonly boneMarkers: Mesh[] = [];
  private activeWeapon: BuiltSlashWeapon | null = null;
  private swingTrailRibbon: Mesh | null = null;
  private readonly ownedParticles: ParticleSystem[] = [];
  private activeObserver: Observer<Scene> | null = null;
  private finalizeFn: (() => void) | null = null;
  private disposed = false;

  constructor(
    scene: Scene,
    parentRig: TransformNode | null,
    woundId: string,
    result: SlashSimulationResult,
    bloodSystem: BloodSimulationSystem | null
  ) {
    this.scene = scene;
    this.woundId = woundId;
    this.result = result;
    this.bloodSystem = bloodSystem;
    this.rootNode = new TransformNode(`slash_committed_${woundId}`, scene);
    if (parentRig) this.rootNode.parent = parentRig;
  }

  setWoundRibbon(mesh: Mesh | null): void {
    this.woundRibbon = mesh;
    if (mesh) { mesh.parent = this.rootNode; mesh.isPickable = false; mesh.metadata = { isSlashVisual: true }; }
  }

  setSliceRibbon(mesh: Mesh | null): void {
    this.sliceRibbon = mesh;
    if (mesh) { mesh.parent = this.rootNode; mesh.isPickable = false; mesh.metadata = { isSlashVisual: true }; }
  }

  addBoneMarker(mesh: Mesh): void {
    mesh.parent = this.rootNode;
    mesh.isPickable = false;
    mesh.metadata = { isSlashVisual: true, revealed: false };
    this.boneMarkers.push(mesh);
  }

  setTransientSwingVisuals(weapon: BuiltSlashWeapon | null, trail: Mesh | null): void {
    this.disposeTransientSwingVisuals();
    this.activeWeapon = weapon;
    if (weapon) weapon.root.parent = this.rootNode;
    this.swingTrailRibbon = trail;
    if (trail) { trail.parent = this.rootNode; trail.isPickable = false; trail.metadata = { isSlashVisual: true }; }
  }

  disposeTransientSwingVisuals(): void {
    if (this.activeWeapon) {
      this.activeWeapon.dispose();
      this.activeWeapon = null;
    }
    if (this.swingTrailRibbon && !this.swingTrailRibbon.isDisposed()) {
      this.swingTrailRibbon.dispose(false, true);
    }
    this.swingTrailRibbon = null;
  }

  trackParticleSystem(ps: ParticleSystem): void {
    this.ownedParticles.push(ps);
  }

  disposeParticleSystem(ps: ParticleSystem): void {
    const idx = this.ownedParticles.indexOf(ps);
    if (idx >= 0) this.ownedParticles.splice(idx, 1);
    if (this.bloodSystem) {
      this.bloodSystem.unregisterBleedingParticleSystem(ps);
    } else {
      ps.emitRate = 0;
      ps.particleTexture = null;
      ps.stop();
      ps.dispose(false);
    }
  }

  setActiveObserver(observer: Observer<Scene> | null, finalizeFn: (() => void) | null): void {
    if (this.activeObserver) this.scene.onBeforeRenderObservable.remove(this.activeObserver);
    this.activeObserver = observer;
    this.finalizeFn = finalizeFn;
  }

  clearActiveObserver(): void {
    if (this.activeObserver) {
      this.scene.onBeforeRenderObservable.remove(this.activeObserver);
      this.activeObserver = null;
    }
    this.finalizeFn = null;
  }

  finalizeImmediately(): void {
    const fn = this.finalizeFn;
    this.clearActiveObserver();
    fn?.();
  }

  setXRayVisualsVisible(enabled: boolean): void {
    if (this.disposed) return;
    if (this.sliceRibbon && !this.sliceRibbon.isDisposed()) this.sliceRibbon.isVisible = enabled;
    for (const m of this.boneMarkers) {
      if (!m.isDisposed()) m.isVisible = enabled && Boolean((m.metadata as { revealed?: boolean } | null)?.revealed);
    }
  }

  private disposeCachedTexMesh(mesh: Mesh | null): void {
    disposeWoundMeshSafely(mesh);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearActiveObserver();
    this.disposeTransientSwingVisuals();
    for (const ps of [...this.ownedParticles]) {
      this.disposeParticleSystem(ps);
    }
    this.ownedParticles.length = 0;
    this.disposeCachedTexMesh(this.woundRibbon);
    this.woundRibbon = null;
    if (this.sliceRibbon && !this.sliceRibbon.isDisposed()) this.sliceRibbon.dispose(false, true);
    this.sliceRibbon = null;
    for (const m of this.boneMarkers) if (!m.isDisposed()) m.dispose(false, true);
    this.boneMarkers.length = 0;
    if (!this.rootNode.isDisposed()) this.rootNode.dispose(false, false);
  }
}

export class SlashController {
  private readonly scene: Scene;
  private readonly canvas: HTMLCanvasElement;
  private readonly camera: ArcRotateCamera;
  private organsRig: BuiltOrgansRig | null;
  private readonly subjectRig: TransformNode | null;
  private readonly getCharacterBounds: () => { min: Vector3; max: Vector3 } | null;
  private readonly callbacks: SlashControllerCallbacks;
  private readonly traumaRegistry: TraumaRegistry | null;
  private readonly bloodSystem: BloodSimulationSystem | null;
  private readonly dismembermentController: DismembermentController | null;

  private enabled = false;
  private drawMode = false;
  private isAnimating = false;
  private xrayEnabled = false;
  private externalKatanaEnabled = true;
  private dismembermentEnabled = true;
  private slashCounter = 0;

  private presetId: SlashWeaponId = 'katana';
  private swingForceN = 900;
  private bladePitchDeg = 0;
  private activeQuickArc: QuickArcOrientation = 'horizontal';

  // Transient unsliced arc preview ONLY (cleared by Clear Arc, new draw, execute, or mode switch)
  private readonly previewRoot: TransformNode;
  private previewMeshes: Mesh[] = [];
  private previewMaterials: StandardMaterial[] = [];
  private ghostWeapon: BuiltSlashWeapon | null = null;
  private rawArc: RawArcSample[] = [];
  private rawCameraViewDir: Vector3 | null = null;
  private quickArcAnchor: { point: Vector3; normal: Vector3; viewDir: Vector3 } | null = null;
  private resampledArc: ResampledArc | null = null;

  // Persistent committed slash wounds (NEVER cleared on Clear Arc, new slash, or mode switch!)
  private readonly committedWounds: CommittedSlashWound[] = [];
  private latestCommitted: CommittedSlashWound | null = null;

  // Pure visual/kinematic slow-motion replay state (single reusable non-pickable weapon, zero per-frame allocations)
  private replaySnapshot: SlashReplaySnapshot | null = null;
  private replayWeapon: BuiltSlashWeapon | null = null;
  private replayWeaponPresetId: SlashWeaponId | null = null;
  private replayWeaponVisible = false;
  private replayStainApplied = false;
  private replayProgress = 0;
  private replayPlaying = false;
  private replaySpeed: SlowMoSpeed = 'ultra';
  private replayObserver: Observer<Scene> | null = null;
  private readonly replayScratchTip = new Vector3();
  private readonly replayScratchTan = new Vector3();
  private readonly replayScratchCutDir = new Vector3();
  private readonly replayScratchTanNorm = new Vector3();
  private readonly replayScratchBladeFwd = new Vector3();
  private readonly replayScratchOutward = new Vector3();
  private readonly replayScratchYSpine = new Vector3();
  private readonly replayScratchXThick = new Vector3();
  private readonly replayScratchOrthoY = new Vector3();
  private readonly replayScratchHiltPos = new Vector3();
  private readonly replayScratchUpAxis = new Vector3(0, 1, 0);
  private readonly replayScratchRightAxis = new Vector3(1, 0, 0);
  private readonly replayScratchRotMat = Matrix.Identity();
  /** Read-only PR 2 shader hook backing state (updated in-place inside applySliceAt, zero allocations) */
  private readonly sliceFrameState: MutableSliceFrameState = createIdleSliceFrameState();

  private isDrawingStroke = false;
  private drawPointerId: number | null = null;
  private lastDrawScreenX = 0;
  private lastDrawScreenY = 0;
  private strokeRuns: RawArcSample[][] = [];
  private activeRun: RawArcSample[] = [];
  private strokeViewDir: Vector3 | null = null;
  private savedTouchAction: string | null = null;

  private readonly orbitPointers = new Map<number, { x: number; y: number }>();
  private orbitDownX = 0;
  private orbitDownY = 0;
  private orbitHadMultiTouch = false;

  private readonly onPointerDownBound: (ev: PointerEvent) => void;
  private readonly onPointerMoveBound: (ev: PointerEvent) => void;
  private readonly onPointerUpBound: (ev: PointerEvent) => void;
  private readonly onPointerCancelBound: (ev: PointerEvent) => void;

  constructor(
    scene: Scene, canvas: HTMLCanvasElement, camera: ArcRotateCamera,
    organsRig: BuiltOrgansRig | null, subjectRig: TransformNode | null,
    getCharacterBounds: () => { min: Vector3; max: Vector3 } | null,
    callbacks: SlashControllerCallbacks = {},
    traumaRegistry: TraumaRegistry | null = null,
    bloodSystem: BloodSimulationSystem | null = null,
    dismembermentController: DismembermentController | null = null
  ) {
    this.scene = scene; this.canvas = canvas; this.camera = camera;
    this.organsRig = organsRig; this.subjectRig = subjectRig;
    this.getCharacterBounds = getCharacterBounds; this.callbacks = callbacks;
    this.traumaRegistry = traumaRegistry;
    this.bloodSystem = bloodSystem;
    this.dismembermentController = dismembermentController;

    this.previewRoot = new TransformNode('slash_preview_root', scene);
    if (subjectRig) this.previewRoot.parent = subjectRig;

    this.onPointerDownBound = (ev) => this.handlePointerDown(ev);
    this.onPointerMoveBound = (ev) => this.handlePointerMove(ev);
    this.onPointerUpBound = (ev) => this.handlePointerEnd(ev, false);
    this.onPointerCancelBound = (ev) => this.handlePointerEnd(ev, true);

    this.canvas.addEventListener('pointerdown', this.onPointerDownBound);
    window.addEventListener('pointermove', this.onPointerMoveBound);
    window.addEventListener('pointerup', this.onPointerUpBound);
    window.addEventListener('pointercancel', this.onPointerCancelBound);
  }

  private restoreCameraControlFailSafe(attachCamera = true): void {
    this.isDrawingStroke = false;
    this.drawPointerId = null;
    if (this.savedTouchAction !== null) {
      this.canvas.style.touchAction = this.savedTouchAction;
      this.savedTouchAction = null;
    }
    if (attachCamera) this.camera.attachControl(this.canvas, true);
  }

  private lockCameraForDraw(): void {
    if (this.savedTouchAction === null) this.savedTouchAction = this.canvas.style.touchAction;
    this.canvas.style.touchAction = 'none';
    this.camera.detachControl();
  }

  private computeSeverReadinessHint(): { readonly canSever: boolean; readonly hintTh: string | null } {
    if (!this.dismembermentEnabled) {
      return { canSever: false, hintTh: null };
    }

    // If a live preview arc exists, check exact biomechanical eligibility on that arc first
    if (this.resampledArc && this.rawCameraViewDir && this.dismembermentController) {
      const pitchRad = (this.bladePitchDeg * Math.PI) / 180;
      const cutDir = computeUnifiedCutDirection(
        this.resampledArc.points,
        this.resampledArc.normals,
        this.resampledArc.tangents,
        this.rawCameraViewDir,
        pitchRad
      );
      if (cutDir) {
        const plane = computeSlashCutPlane(this.resampledArc.points, this.resampledArc.tangents, cutDir);
        if (plane) {
          const check = this.dismembermentController.evaluateEligibility({
            weaponId: this.presetId,
            swingForceN: this.swingForceN,
            planePoint: plane.planePoint,
            planeNormal: plane.planeNormal,
            slashDirection: plane.slashDirection,
            bladePitchRad: pitchRad,
            cutArcPoints: this.resampledArc.points,
          });
          if (check.eligible) {
            const targetHint =
              check.zone === 'torso_waist'
                ? `แรงฟันถึงเกณฑ์ตัดขาดลำตัวได้ (${this.swingForceN} / ${MAX_SWING_FORCE_N} นิวตัน)`
                : check.zone === 'neck_head'
                  ? `แรงฟันถึงเกณฑ์ตัดขาดลำคอได้ (${this.swingForceN} / ${MAX_SWING_FORCE_N} นิวตัน)`
                  : `แรงฟันถึงเกณฑ์ตัดขาดแขน-ขาได้ (${this.swingForceN} / ${MAX_SWING_FORCE_N} นิวตัน)`;
            return { canSever: true, hintTh: targetHint };
          }
          // The previewed arc was evaluated and cannot sever (zone / coverage / plane): never fall through to the
          // generic "force reached" hint, which promised a dismemberment this exact swing will not perform.
          return { canSever: false, hintTh: null };
        }
      }
    }

    // General weapon + force + blade pitch readiness hint (single source of truth from dismembermentEngine)
    const thresh = getWeaponSeverThresholds(this.presetId);
    if (thresh.limbN === null) {
      return { canSever: false, hintTh: null };
    }
    if (Math.abs(this.bladePitchDeg) > thresh.maxPitchDeg) {
      return { canSever: false, hintTh: null };
    }
    if (thresh.torsoN !== null && this.swingForceN >= thresh.torsoN) {
      return {
        canSever: true,
        hintTh: `แรงฟันถึงเกณฑ์ตัดขาดได้ (แขน-ขา / ลำตัว · ${this.swingForceN} / ${MAX_SWING_FORCE_N} นิวตัน)`,
      };
    }
    if (this.swingForceN >= thresh.limbN) {
      return {
        canSever: true,
        hintTh: `แรงฟันถึงเกณฑ์ตัดขาดได้ (แขน-ขา · ${this.swingForceN} / ${MAX_SWING_FORCE_N} นิวตัน)`,
      };
    }
    return { canSever: false, hintTh: null };
  }

  getUiState(): SlashUiState {
    const severReadiness = this.computeSeverReadinessHint();
    return {
      drawMode: this.drawMode, hasArc: this.hasValidArc(),
      arcLengthCm: this.resampledArc ? Math.round(this.resampledArc.lengthCm * 10) / 10 : 0,
      isAnimating: this.isAnimating, activeQuickArc: this.activeQuickArc, presetId: this.presetId,
      dismembermentEnabled: this.dismembermentEnabled,
      swingForceN: this.swingForceN,
      bladePitchDeg: this.bladePitchDeg,
      canSeverWithCurrentSettings: severReadiness.canSever,
      severHintTh: severReadiness.hintTh,
    };
  }

  private emitState(): void {
    this.callbacks.onStateChanged?.(this.getUiState());
  }

  /** Clears ONLY transient unsliced preview dashes, markers, and ghost weapon. NEVER touches committed slashes. */
  private clearPreviewVisualsOnly(): void {
    for (const m of this.previewMeshes) {
      if (!m.isDisposed()) {
        m.material = null;
        m.dispose(false, false);
      }
    }
    this.previewMeshes = [];
    for (const mat of this.previewMaterials) {
      mat.dispose(false, false);
    }
    this.previewMaterials = [];
    if (this.ghostWeapon) {
      this.ghostWeapon.dispose();
      this.ghostWeapon = null;
    }
    if (!this.isAnimating) {
      this.callbacks.onKatanaPose?.(null);
    }
  }

  setExternalKatanaEnabled(enabled: boolean): void {
    this.externalKatanaEnabled = enabled;
    if (enabled) {
      if (this.ghostWeapon && !this.ghostWeapon.root.isDisposed()) {
        this.ghostWeapon.root.setEnabled(false);
      }
      if (this.replayWeapon && !this.replayWeapon.root.isDisposed()) {
        this.replayWeapon.root.setEnabled(false);
      }
      if (this.enabled && this.resampledArc) {
        this.updateGhostWeaponTransform();
      }
    }
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    this.orbitPointers.clear();
    this.orbitHadMultiTouch = false;
    this.drawMode = false;
    this.restoreCameraControlFailSafe();
    if (!enabled) {
      // Finalize any active slash swing cleanly so the committed wound persists across mode switch
      if (this.isAnimating && this.latestCommitted) {
        this.latestCommitted.finalizeImmediately();
      }
      // Cleanly stop replay, hide reusable replay weapon, clear snapshot & reset playback bar
      this.clearReplayState();
      // Clear ONLY transient preview arc & ghost weapon; ALL committed slash wounds & blood PERSIST!
      this.rawArc = [];
      this.rawCameraViewDir = null;
      this.quickArcAnchor = null;
      this.resampledArc = null;
      this.clearPreviewVisualsOnly();
      this.callbacks.onKatanaPose?.(null);
    }
    this.emitState();
  }

  setDrawMode(enabled: boolean): void {
    if (!this.enabled || (enabled && (this.isAnimating || this.isInputBlocked()))) return;
    if (enabled) {
      this.pauseAndHideReplayWeapon();
    }
    this.drawMode = enabled;
    if (enabled) this.lockCameraForDraw();
    else this.restoreCameraControlFailSafe();
    this.emitState();
  }

  setPresetId(id: SlashWeaponId): void {
    if (this.presetId === id) return;
    this.presetId = id;
    if (this.enabled && !this.isAnimating && this.rawArc.length >= 2) this.rebuildClampedPreviewFromRawArc();
    this.emitState();
  }

  setSwingForceN(forceN: number): void {
    if (!Number.isFinite(forceN)) return;
    this.swingForceN = Math.max(80, Math.min(MAX_SWING_FORCE_N, Math.round(forceN)));
    this.emitState();
  }

  setDismembermentEnabled(enabled: boolean): void {
    if (this.dismembermentEnabled === enabled) return;
    this.dismembermentEnabled = enabled;
    this.emitState();
  }

  isDismembermentEnabled(): boolean {
    return this.dismembermentEnabled;
  }

  setBladePitchDeg(deg: number): void {
    if (!Number.isFinite(deg)) return;
    this.bladePitchDeg = Math.max(-45, Math.min(45, Math.round(deg)));
    if (this.enabled && !this.isAnimating && this.resampledArc) this.updateGhostWeaponTransform();
    this.emitState();
  }

  /** Live X-Ray sync for ALL committed slice planes and bone kerf/fracture markers */
  setXRayMode(enabled: boolean): void {
    this.xrayEnabled = enabled;
    for (const w of this.committedWounds) {
      w.setXRayVisualsVisible(enabled);
    }
  }

  setQuickArcOrientation(orientation: QuickArcOrientation): void {
    this.activeQuickArc = orientation;
    if (this.enabled && !this.isAnimating && !this.isInputBlocked()) {
      this.pauseAndHideReplayWeapon();
      if (this.quickArcAnchor) {
        this.projectQuickArcFromAnchor(this.quickArcAnchor.point, this.quickArcAnchor.viewDir, orientation);
      } else {
        this.anchorQuickArcOnVisibleTorso(orientation);
      }
    }
    this.emitState();
  }

  /**
   * Camera-agnostic quick-arc anchor (FPS adapter): picks the outer body along `ray` and projects the
   * existing Horizontal / Diag Down / Diag Up arc there, so `executeSlash()` runs the unchanged SlicePlan pipeline.
   */
  anchorQuickArcFromRay(ray: Ray, orientation: QuickArcOrientation): boolean {
    if (!this.enabled || this.isAnimating || this.isInputBlocked()) return false;
    if (!isFiniteVec3(ray.direction) || ray.direction.lengthSquared() < 1e-8) return false;
    this.pauseAndHideReplayWeapon();
    this.activeQuickArc = orientation;
    const viewDir = ray.direction.clone().normalize();
    const pick = this.runAtRestPose(() => this.pickSlashSurface(ray));
    if (!pick || !pick.hit || !isFiniteVec3(pick.pickedPoint)) return false;
    const rawN = pick.getNormal(true);
    const norm = isFiniteVec3(rawN) && rawN.lengthSquared() > 1e-6 ? rawN.normalize() : viewDir.scale(-1);
    this.quickArcAnchor = { point: pick.pickedPoint.clone(), normal: norm, viewDir };
    this.projectQuickArcFromAnchor(pick.pickedPoint, viewDir, orientation);
    this.emitState();
    return this.hasValidArc();
  }

  /** Automatically centers a Horizontal / Diag Down / Diag Up cut line across the visible torso area */
  private anchorQuickArcOnVisibleTorso(orientation: QuickArcOrientation): void {
    const bounds = this.getCharacterBounds();
    const camPos = this.camera.position.clone();
    if (bounds) {
      const centerX = (bounds.min.x + bounds.max.x) * 0.5;
      const centerZ = (bounds.min.z + bounds.max.z) * 0.5;
      const height = Math.max(0.2, bounds.max.y - bounds.min.y);
      const heightFractions = [0.64, 0.58, 0.70, 0.52];
      for (const frac of heightFractions) {
        const target = new Vector3(centerX, bounds.min.y + height * frac, centerZ);
        const dir = target.subtract(camPos);
        if (dir.lengthSquared() < 1e-6) continue;
        const rayLen = dir.length() + 1.2;
        dir.normalize();
        const pick = this.pickSlashSurface(new Ray(camPos, dir, rayLen));
        if (pick && pick.hit && isFiniteVec3(pick.pickedPoint)) {
          const rawN = pick.getNormal(true);
          const norm = isFiniteVec3(rawN) && rawN.lengthSquared() > 1e-6 ? rawN.normalize() : dir.scale(-1);
          this.quickArcAnchor = { point: pick.pickedPoint.clone(), normal: norm, viewDir: dir };
          this.projectQuickArcFromAnchor(pick.pickedPoint, dir, orientation);
          return;
        }
      }
    }

    // Fallback: center-screen pick ray
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const ray = this.scene.createPickingRay(rect.width * 0.5, rect.height * 0.48, null, this.camera, false);
      if (isFiniteVec3(ray.direction) && ray.direction.lengthSquared() > 1e-8) {
        const pick = this.pickSlashSurface(ray);
        if (pick && pick.hit && isFiniteVec3(pick.pickedPoint)) {
          const rawN = pick.getNormal(true);
          const norm = isFiniteVec3(rawN) && rawN.lengthSquared() > 1e-6 ? rawN.normalize() : ray.direction.scale(-1).normalize();
          const viewDir = ray.direction.clone().normalize();
          this.quickArcAnchor = { point: pick.pickedPoint.clone(), normal: norm, viewDir };
          this.projectQuickArcFromAnchor(pick.pickedPoint, viewDir, orientation);
        }
      }
    }
  }

  /** Clears ONLY the transient unsliced preview line/arc. NEVER disposes committed slash wounds! */
  clearArc(): void {
    if (this.isAnimating) return;
    this.rawArc = [];
    this.rawCameraViewDir = null;
    this.quickArcAnchor = null;
    this.resampledArc = null;
    this.clearPreviewVisualsOnly();
    this.emitState();
  }

  // --- Pure Visual/Kinematic Slow-Motion Replay & Timeline Scrubbing ---

  /** Read-only hook for PR 2 GPU vertex-shader skin indentation plugins. */
  getSliceFrameState(): Readonly<SliceFrameState> {
    return this.sliceFrameState;
  }

  private clearSliceFrameState(): void {
    if (this.sliceFrameState.isActive) {
      this.sliceFrameState.isActive = false;
      this.sliceFrameState.microVibrationOffset = 0;
      this.callbacks.onSliceFrameState?.(this.sliceFrameState);
    }
  }

  getReplayScrubberState(): ReplayScrubberState {
    if (!this.replaySnapshot) {
      return {
        hasShot: false,
        progress: 0,
        playing: false,
        speed: this.replaySpeed,
        phaseLabelTh: 'พร้อมจำลอง',
      };
    }
    const phaseLabelTh = this.replaySnapshot.slicePlan
      ? getBiomechanicalSlicePhaseLabel(this.replaySnapshot.slicePlan, this.replayProgress)
      : getMeleePhaseLabel(this.replaySnapshot.phases, this.replayProgress);
    return {
      hasShot: true,
      progress: this.replayProgress,
      playing: this.replayPlaying,
      speed: this.replaySpeed,
      phaseLabelTh,
    };
  }

  private emitReplayState(): void {
    this.callbacks.onReplayStateChanged?.(this.getReplayScrubberState());
  }

  setReplaySpeed(speed: SlowMoSpeed): void {
    this.replaySpeed = speed;
    this.emitReplayState();
  }

  getReplaySpeed(): SlowMoSpeed {
    return this.replaySpeed;
  }

  setReplayProgress(u01: number): void {
    if (!this.replaySnapshot || this.isAnimating) return;
    this.dismissLivePostSwingVisualsIfAny();
    this.stopReplayObserver();
    this.replayPlaying = false;
    this.replayProgress = Math.max(0, Math.min(1, Number.isFinite(u01) ? u01 : 0));
    if (this.replayProgress >= 0.999) {
      this.restoreSlashReplayVisuals(this.replaySnapshot);
      this.setReplayWeaponVisible(false);
    } else {
      this.applySlashReplayAtProgress(this.replayProgress);
    }
    this.emitReplayState();
  }

  setReplayPlaying(playing: boolean): void {
    if (!this.replaySnapshot || this.isAnimating) return;
    if (!playing) {
      this.stopReplayObserver();
      this.replayPlaying = false;
      if (this.replayProgress >= 0.999) {
        this.restoreSlashReplayVisuals(this.replaySnapshot);
        this.setReplayWeaponVisible(false);
      }
      this.emitReplayState();
      return;
    }
    this.dismissLivePostSwingVisualsIfAny();
    if (this.replayProgress >= 0.995) {
      this.replayProgress = 0;
    }
    this.replayPlaying = true;
    this.applySlashReplayAtProgress(this.replayProgress);
    this.startReplayObserver();
    this.emitReplayState();
  }

  replayLastSlash(): boolean {
    if (!this.replaySnapshot || this.isAnimating) return false;
    this.dismissLivePostSwingVisualsIfAny();
    this.stopReplayObserver();
    this.replayProgress = 0;
    this.replayPlaying = true;
    this.applySlashReplayAtProgress(0);
    this.startReplayObserver();
    this.emitReplayState();
    return true;
  }

  private restoreSlashReplayVisuals(snap: SlashReplaySnapshot): void {
    this.clearSliceFrameState();
    if (!snap.severed) {
      if (snap.woundRibbon && !snap.woundRibbon.isDisposed()) {
        snap.woundRibbon.isVisible = true;
        if (snap.woundRibbon.subMeshes.length > 0) {
          snap.woundRibbon.subMeshes[0].indexCount = snap.woundTotalSegs * snap.woundIdxPerSeg;
        }
      }
      if (snap.sliceRibbon && !snap.sliceRibbon.isDisposed()) {
        snap.sliceRibbon.isVisible = this.xrayEnabled;
        if (snap.sliceRibbon.subMeshes.length > 0) {
          snap.sliceRibbon.subMeshes[0].indexCount = snap.totalSegs * snap.sliceIdxPerSeg;
        }
      }
      for (let i = 0; i < snap.boneMarkers.length; i++) {
        const bm = snap.boneMarkers[i];
        if (!bm.mesh.isDisposed()) {
          bm.mesh.isVisible = this.xrayEnabled;
        }
      }
    } else {
      if (snap.woundRibbon && !snap.woundRibbon.isDisposed()) {
        snap.woundRibbon.isVisible = false;
      }
      if (snap.severId !== null) {
        this.dismembermentController?.endSeverReplay(snap.severId);
      }
    }
    this.bloodSystem?.restoreWoundReplayVisuals(snap.woundId);
  }

  private pauseAndHideReplayWeapon(): void {
    if (!this.replayPlaying && !this.replayWeaponVisible) return;
    this.stopReplayObserver();
    this.replayPlaying = false;
    this.setReplayWeaponVisible(false);
    if (this.replaySnapshot) {
      this.replayProgress = 1;
      this.restoreSlashReplayVisuals(this.replaySnapshot);
      this.emitReplayState();
    }
  }

  clearReplayState(): void {
    this.stopReplayObserver();
    this.clearSliceFrameState();
    const prevSnap = this.replaySnapshot;
    this.replaySnapshot = null;
    this.replayProgress = 0;
    this.replayPlaying = false;
    this.replayStainApplied = false;
    this.setReplayWeaponVisible(false);
    this.callbacks.onKatanaPose?.(null);
    if (prevSnap) {
      this.restoreSlashReplayVisuals(prevSnap);
    }
    this.emitReplayState();
  }

  /** Cleanly finishes any 1.25s post-swing trail fade on latestCommitted so live & replay weapons never overlap */
  private dismissLivePostSwingVisualsIfAny(): void {
    if (!this.isAnimating && this.latestCommitted) {
      this.latestCommitted.finalizeImmediately();
    }
  }

  private ensureReplayWeapon(weaponId: SlashWeaponId): BuiltSlashWeapon {
    if (
      this.replayWeapon &&
      this.replayWeaponPresetId === weaponId &&
      !this.replayWeapon.root.isDisposed()
    ) {
      return this.replayWeapon;
    }
    this.disposeReplayWeapon();
    const preset = getSlashWeaponPreset(weaponId);
    const built = buildSlashWeapon(preset, this.scene, SLASH_CM_TO_WORLD, {
      ghost: false,
      namePrefix: `slash_replay_${weaponId}`,
    });
    if (this.subjectRig) {
      built.root.parent = this.subjectRig;
    }
    // Guarantee every mesh on the reusable replay weapon is strictly non-pickable
    for (const m of built.meshes) {
      m.isPickable = false;
    }
    for (const m of built.root.getChildMeshes(false)) {
      m.isPickable = false;
    }
    built.root.setEnabled(false);
    this.replayWeapon = built;
    this.replayWeaponPresetId = weaponId;
    this.replayWeaponVisible = false;
    this.replayStainApplied = false;
    return built;
  }

  private setReplayWeaponVisible(visible: boolean): void {
    this.replayWeaponVisible = visible;
    if (!visible) {
      this.callbacks.onKatanaPose?.(null);
    }
    if (!this.replayWeapon || this.replayWeapon.root.isDisposed()) return;
    this.replayWeapon.root.setEnabled(!this.externalKatanaEnabled && visible);
  }

  private disposeReplayWeapon(): void {
    if (this.replayWeapon) {
      this.replayWeapon.dispose();
      this.replayWeapon = null;
    }
    this.replayWeaponPresetId = null;
    this.replayWeaponVisible = false;
    this.replayStainApplied = false;
  }

  private stopReplayObserver(): void {
    if (this.replayObserver) {
      this.scene.onBeforeRenderObservable.remove(this.replayObserver);
      this.replayObserver = null;
    }
  }

  private startReplayObserver(): void {
    this.stopReplayObserver();
    this.replayObserver = this.scene.onBeforeRenderObservable.add(() => {
      if (!this.replayPlaying || !this.replaySnapshot) {
        this.stopReplayObserver();
        this.replayPlaying = false;
        this.setReplayWeaponVisible(false);
        return;
      }
      const dtSec = Math.min(this.scene.getEngine().getDeltaTime() / 1000, 0.05);
      const durSec = MELEE_REPLAY_DURATIONS_SEC[this.replaySpeed];
      this.replayProgress = Math.min(1, this.replayProgress + dtSec / durSec);
      this.applySlashReplayAtProgress(this.replayProgress);
      if (this.replayProgress >= 1) {
        this.replayPlaying = false;
        this.stopReplayObserver();
        this.restoreSlashReplayVisuals(this.replaySnapshot);
        // Hide reusable replay weapon cleanly once playback finishes and returns to idle
        this.setReplayWeaponVisible(false);
      }
      this.emitReplayState();
    });
  }

  private activateReplaySnapshot(snapshot: SlashReplaySnapshot): void {
    this.stopReplayObserver();
    this.replaySnapshot = snapshot;
    this.replayProgress = 1;
    this.replayPlaying = false;
    this.replayStainApplied = false;
    this.setReplayWeaponVisible(false);
    this.emitReplayState();
  }

  /**
   * Zero-allocation weapon alignment preserving exact blade pitch (`cutDir` baked with `bladePitchRad`),
   * draw-cut angle, and hilt-anchored placement outside the body.
   */
  private alignReplayWeaponZeroAlloc(
    root: TransformNode,
    contactTipPoint: Vector3,
    cutDir: Vector3,
    tangent: Vector3,
    bladeLengthWorld: number,
    lateralJitterWorld = 0,
    extraDrawAngleRad = 0
  ): void {
    if (!isFiniteVec3(contactTipPoint) || !isFiniteVec3(cutDir) || !isFiniteVec3(tangent)) return;
    const c = this.replayScratchCutDir.copyFrom(cutDir);
    if (c.lengthSquared() < 1e-8) return;
    c.normalize();

    const t = this.replayScratchTanNorm.copyFrom(tangent);
    if (t.lengthSquared() < 1e-8) return;
    t.normalize();

    const drawAngle = SLASH_DRAW_ANGLE_RAD + extraDrawAngleRad;
    const cosDraw = Math.cos(drawAngle);
    const sinDraw = Math.sin(drawAngle);
    const bladeForward = this.replayScratchBladeFwd.set(
      t.x * cosDraw + c.x * sinDraw,
      t.y * cosDraw + c.y * sinDraw,
      t.z * cosDraw + c.z * sinDraw
    );
    if (bladeForward.lengthSquared() < 1e-6) return;
    bladeForward.normalize();

    const outward = this.replayScratchOutward.set(-c.x, -c.y, -c.z);
    const dotOutFwd = Vector3.Dot(outward, bladeForward);
    const ySpine = this.replayScratchYSpine.set(
      outward.x - bladeForward.x * dotOutFwd,
      outward.y - bladeForward.y * dotOutFwd,
      outward.z - bladeForward.z * dotOutFwd
    );
    if (ySpine.lengthSquared() < 1e-6) {
      const upRef = Math.abs(bladeForward.y) > 0.95 ? this.replayScratchRightAxis : this.replayScratchUpAxis;
      Vector3.CrossToRef(upRef, bladeForward, ySpine);
    }
    ySpine.normalize();

    const xThick = this.replayScratchXThick;
    Vector3.CrossToRef(ySpine, bladeForward, xThick);
    if (xThick.lengthSquared() < 1e-6) return;
    xThick.normalize();

    const orthoY = this.replayScratchOrthoY;
    Vector3.CrossToRef(bladeForward, xThick, orthoY);
    orthoY.normalize();

    Matrix.FromXYZAxesToRef(xThick, orthoY, bladeForward, this.replayScratchRotMat);
    if (!root.rotationQuaternion) {
      root.rotationQuaternion = new Quaternion();
    }
    Quaternion.FromRotationMatrixToRef(this.replayScratchRotMat, root.rotationQuaternion);

    this.replayScratchHiltPos.set(
      contactTipPoint.x - bladeForward.x * bladeLengthWorld + xThick.x * lateralJitterWorld,
      contactTipPoint.y - bladeForward.y * bladeLengthWorld + xThick.y * lateralJitterWorld,
      contactTipPoint.z - bladeForward.z * bladeLengthWorld + xThick.z * lateralJitterWorld
    );
    root.position.copyFrom(this.replayScratchHiltPos);
  }

  /**
   * Pure deterministic 4-phase biomechanical slice evaluator: drives BOTH live slow-mo playback and
   * forward/backward/paused timeline scrubbing identically with zero physics drift.
   * Updates `this.sliceFrameState` in-place (read-only hook for PR 2 GPU skin indentation shader).
   */
  applySliceAt(
    t01: number,
    slicePlan: SlicePlan,
    target: {
      readonly weapon: BuiltSlashWeapon;
      readonly bladeLengthWorld: number;
      readonly stainIntensity: number;
      readonly stainContactRatio: number;
      readonly woundId: string;
      readonly severId: number;
      readonly woundRibbon: Mesh | null;
      readonly woundIdxPerSeg: number;
      readonly woundTotalSegs: number;
      readonly katanaPhase: 'lead' | 'cut' | 'follow' | 'replay';
    }
  ): ReturnType<typeof evaluateSliceAt> {
    const sample = evaluateSliceAt(t01, slicePlan, this.sliceFrameState);

    this.alignReplayWeaponZeroAlloc(
      target.weapon.root,
      this.sliceFrameState.bladeEdgeWorld,
      slicePlan.sweepForward,
      this.sliceFrameState.bladeTangentDir,
      target.bladeLengthWorld,
      sample.microVibrationOffset,
      sample.arcSwingAngleRad
    );
    if (this.externalKatanaEnabled) {
      const katPhase =
        target.katanaPhase === 'replay'
          ? 'replay'
          : sample.phase === 'windup'
            ? 'lead'
            : sample.hasClearedExit
              ? 'follow'
              : 'cut';
      this.callbacks.onKatanaPose?.({
        phase: katPhase,
        contactPoint: this.sliceFrameState.bladeEdgeWorld,
        cutDir: slicePlan.sweepForward,
        tangent: this.sliceFrameState.bladeTangentDir,
        arcSwingAngleRad: sample.arcSwingAngleRad,
        lateralJitterWorld: sample.microVibrationOffset,
        visible: true,
      });
    }

    if (sample.bladeStain01 <= 0.001) {
      target.weapon.applyBloodStain(0, 0.08);
    } else {
      target.weapon.applyBloodStain(
        target.stainIntensity * sample.bladeStain01,
        Math.max(0.12, Math.min(1, target.stainContactRatio * (0.2 + 0.8 * sample.bladeStain01)))
      );
    }

    // Progressive crimson incision slit strictly during Phase 2 & 3 (0.22–0.74) while body is 100% intact;
    // hides cleanly at t >= t_exit (0.74) when the 3D recessed cross-section and clipped organs take over.
    if (target.woundRibbon && !target.woundRibbon.isDisposed()) {
      if (t01 < slicePlan.tEntry || sample.hasClearedExit) {
        target.woundRibbon.isVisible = false;
        if (target.woundRibbon.subMeshes.length > 0 && t01 < slicePlan.tEntry) {
          target.woundRibbon.subMeshes[0].indexCount = 0;
        }
      } else {
        target.woundRibbon.isVisible = true;
        if (target.woundRibbon.subMeshes.length > 0) {
          const segs = Math.max(
            1,
            Math.min(target.woundTotalSegs, Math.ceil(sample.incisionReveal01 * target.woundTotalSegs))
          );
          target.woundRibbon.subMeshes[0].indexCount = segs * target.woundIdxPerSeg;
        }
      }
    }

    // Body remains 100% intact until blade clears rear exit at t_exit (~0.74); then inertial hang -> lubricated slide -> tip
    this.dismembermentController?.applySeverReplayProgress(target.severId, t01, slicePlan.tExit);

    // Blood decals/stains along sweep + strict t_aorta arterial jet + dual-side post-exit bleeders
    this.bloodSystem?.syncSlashReplayProgress(target.woundId, t01);
    this.bloodSystem?.syncSliceBleedAt(target.woundId, t01, slicePlan.tAorta, slicePlan.tExit);

    this.callbacks.onSliceFrameState?.(this.sliceFrameState);
    return sample;
  }

  /**
   * Pure kinematic slash replay driven solely by normalized progress t in [0, 1]:
   * - Severing cuts with `slicePlan`: delegated 100% to pure `applySliceAt(t, slicePlan)` (4 biomechanical phases).
   * - Non-sever shallow cuts: legacy 3-phase progressive ribbon reveal.
   */
  private applySlashReplayAtProgress(progress01: number): void {
    const snap = this.replaySnapshot;
    if (!snap || snap.bottomPoints.length < 2 || snap.tangents.length < 2) return;

    const weapon = this.ensureReplayWeapon(snap.weaponId);
    if (!this.replayWeaponVisible) {
      this.setReplayWeaponVisible(true);
    }

    if (snap.slicePlan && snap.severed && snap.severId !== null) {
      this.applySliceAt(progress01, snap.slicePlan, {
        weapon,
        bladeLengthWorld: snap.bladeLengthWorld,
        stainIntensity: snap.stainIntensity,
        stainContactRatio: snap.stainContactRatio,
        woundId: snap.woundId,
        severId: snap.severId,
        woundRibbon: snap.woundRibbon,
        woundIdxPerSeg: snap.woundIdxPerSeg,
        woundTotalSegs: snap.woundTotalSegs,
        katanaPhase: 'replay',
      });
      return;
    }

    const n = snap.bottomPoints.length;
    if (progress01 < 0.25) {
      const u = progress01 / 0.25;
      Vector3.LerpToRef(snap.startLeadTip, snap.bottomPoints[0], u * u, this.replayScratchTip);
      this.alignReplayWeaponZeroAlloc(
        weapon.root,
        this.replayScratchTip,
        snap.cutDir,
        snap.tangents[0],
        snap.bladeLengthWorld
      );
      if (this.externalKatanaEnabled) {
        this.callbacks.onKatanaPose?.({
          phase: 'replay',
          contactPoint: this.replayScratchTip,
          cutDir: snap.cutDir,
          tangent: snap.tangents[0],
          arcSwingAngleRad: 0.34 - 0.16 * (u * u),
          visible: true,
        });
      }
      // Reset blade bloodstain cleanly to 0 when rewinding Slow-Mo before contact
      if (this.replayStainApplied) {
        this.replayStainApplied = false;
      }
      weapon.applyBloodStain(0, 0.08);

      if (!snap.severed) {
        if (snap.woundRibbon && !snap.woundRibbon.isDisposed()) {
          snap.woundRibbon.isVisible = false;
          if (snap.woundRibbon.subMeshes.length > 0) snap.woundRibbon.subMeshes[0].indexCount = 0;
        }
        if (snap.sliceRibbon && !snap.sliceRibbon.isDisposed()) {
          snap.sliceRibbon.isVisible = false;
          if (snap.sliceRibbon.subMeshes.length > 0) snap.sliceRibbon.subMeshes[0].indexCount = 0;
        }
        for (let i = 0; i < snap.boneMarkers.length; i++) {
          const bm = snap.boneMarkers[i];
          if (!bm.mesh.isDisposed()) bm.mesh.isVisible = false;
        }
        for (let i = 0; i < snap.latestBloodMeshes.length; i++) {
          const bm = snap.latestBloodMeshes[i];
          if (!bm.isDisposed()) bm.isVisible = false;
        }
      }
    } else if (progress01 <= 0.75) {
      const u = (progress01 - 0.25) / 0.5;
      sampleVecToRef(snap.bottomPoints, u, this.replayScratchTip);
      sampleVecToRef(snap.tangents, u, this.replayScratchTan);
      if (this.replayScratchTan.lengthSquared() > 1e-8) {
        this.replayScratchTan.normalize();
      }
      this.alignReplayWeaponZeroAlloc(
        weapon.root,
        this.replayScratchTip,
        snap.cutDir,
        this.replayScratchTan,
        snap.bladeLengthWorld
      );
      if (this.externalKatanaEnabled) {
        this.callbacks.onKatanaPose?.({
          phase: 'replay',
          contactPoint: this.replayScratchTip,
          cutDir: snap.cutDir,
          tangent: this.replayScratchTan,
          arcSwingAngleRad: 0.18 * (1 - 2 * u),
          visible: true,
        });
      }
      this.replayStainApplied = true;
      weapon.applyBloodStain(
        snap.stainIntensity * Math.min(1, u * 1.2),
        Math.max(0.12, Math.min(1, snap.stainContactRatio * (0.2 + 0.8 * u)))
      );

      if (!snap.severed) {
        const revealedWoundSegs = Math.max(
          1,
          Math.min(snap.woundTotalSegs, Math.ceil(u * snap.woundTotalSegs))
        );
        const revealedSliceSegs = Math.max(
          1,
          Math.min(snap.totalSegs, Math.ceil(u * snap.totalSegs))
        );
        if (snap.woundRibbon && !snap.woundRibbon.isDisposed()) {
          snap.woundRibbon.isVisible = true;
          if (snap.woundRibbon.subMeshes.length > 0) {
            snap.woundRibbon.subMeshes[0].indexCount = revealedWoundSegs * snap.woundIdxPerSeg;
          }
        }
        if (snap.sliceRibbon && !snap.sliceRibbon.isDisposed()) {
          snap.sliceRibbon.isVisible = this.xrayEnabled;
          if (snap.sliceRibbon.subMeshes.length > 0) {
            snap.sliceRibbon.subMeshes[0].indexCount = revealedSliceSegs * snap.sliceIdxPerSeg;
          }
        }
        const stepCutoff = Math.floor(u * snap.totalSegs);
        for (let i = 0; i < snap.boneMarkers.length; i++) {
          const bm = snap.boneMarkers[i];
          if (!bm.mesh.isDisposed()) {
            bm.mesh.isVisible = this.xrayEnabled && bm.stepIndex <= stepCutoff;
          }
        }
      }
    } else {
      const u = (progress01 - 0.75) / 0.25;
      const eased = 1 - Math.pow(1 - u, 2.2);
      Vector3.LerpToRef(snap.bottomPoints[n - 1], snap.endFollowTip, eased, this.replayScratchTip);
      this.alignReplayWeaponZeroAlloc(
        weapon.root,
        this.replayScratchTip,
        snap.cutDir,
        snap.tangents[n - 1],
        snap.bladeLengthWorld
      );
      if (this.externalKatanaEnabled) {
        this.callbacks.onKatanaPose?.({
          phase: 'replay',
          contactPoint: this.replayScratchTip,
          cutDir: snap.cutDir,
          tangent: snap.tangents[n - 1],
          arcSwingAngleRad: -0.18 - 0.26 * eased,
          visible: true,
        });
      }
      this.replayStainApplied = true;
      weapon.applyBloodStain(snap.stainIntensity, snap.stainContactRatio);

      if (!snap.severed) {
        if (snap.woundRibbon && !snap.woundRibbon.isDisposed()) {
          snap.woundRibbon.isVisible = true;
          if (snap.woundRibbon.subMeshes.length > 0) {
            snap.woundRibbon.subMeshes[0].indexCount = snap.woundTotalSegs * snap.woundIdxPerSeg;
          }
        }
        if (snap.sliceRibbon && !snap.sliceRibbon.isDisposed()) {
          snap.sliceRibbon.isVisible = this.xrayEnabled;
          if (snap.sliceRibbon.subMeshes.length > 0) {
            snap.sliceRibbon.subMeshes[0].indexCount = snap.totalSegs * snap.sliceIdxPerSeg;
          }
        }
        for (let i = 0; i < snap.boneMarkers.length; i++) {
          const bm = snap.boneMarkers[i];
          if (!bm.mesh.isDisposed()) {
            bm.mesh.isVisible = this.xrayEnabled;
          }
        }
      }
    }

    this.bloodSystem?.syncSlashReplayProgress(snap.woundId, progress01);

    // Legacy fallback if a severed snapshot ever lacks a SlicePlan
    if (snap.severed && snap.severId !== null) {
      this.dismembermentController?.applySeverReplayProgress(snap.severId, progress01, SEVER_REPLAY_CUT_T);
      this.bloodSystem?.setWoundParticlesReplayMuted(snap.woundId, progress01 < SEVER_REPLAY_CUT_T);
    }
  }

  /** Full reset invoked ONLY by explicit Reset button or character swap */
  resetSession(): void {
    this.clearReplayState();
    this.drawMode = false;
    // Only hand orbit input back while slash mode owns the camera: a Reset or character swap from
    // firearm aim mode must not re-attach orbit controls (one-finger drags would rotate the view).
    this.restoreCameraControlFailSafe(this.enabled);
    this.isAnimating = false;
    this.callbacks.onAnimationStateChanged?.(false);
    this.rawArc = [];
    this.rawCameraViewDir = null;
    this.quickArcAnchor = null;
    this.resampledArc = null;
    this.clearPreviewVisualsOnly();
    for (const w of this.committedWounds) {
      w.dispose();
    }
    this.committedWounds.length = 0;
    this.latestCommitted = null;
    this.slashCounter = 0;
    this.callbacks.onKatanaPose?.(null);
    this.emitState();
  }

  isEnabled(): boolean { return this.enabled; }
  isDrawMode(): boolean { return this.drawMode; }
  getPresetId(): SlashWeaponId { return this.presetId; }
  getSwingForceN(): number { return this.swingForceN; }
  getBladePitchDeg(): number { return this.bladePitchDeg; }
  getActiveQuickArc(): QuickArcOrientation { return this.activeQuickArc; }
  getLatestReport(): SlashTraumaReport | null { return this.latestCommitted?.result.report ?? null; }
  hasValidArc(): boolean { return this.resampledArc !== null && this.resampledArc.points.length >= 2; }
  getIsAnimating(): boolean { return this.isAnimating; }
  setOrgansRig(rig: BuiltOrgansRig | null): void { this.organsRig = rig; }
  private isInputBlocked(): boolean { return this.callbacks.isInputBlocked?.() ?? false; }

  dispose(): void {
    this.canvas.removeEventListener('pointerdown', this.onPointerDownBound);
    window.removeEventListener('pointermove', this.onPointerMoveBound);
    window.removeEventListener('pointerup', this.onPointerUpBound);
    window.removeEventListener('pointercancel', this.onPointerCancelBound);
    this.resetSession();
    this.disposeReplayWeapon();
    if (!this.previewRoot.isDisposed()) this.previewRoot.dispose(false, false);
  }

  // --- Strict Mode-Guarded Mobile Draw & Quick-Arc Handlers ---

  private handlePointerDown(ev: PointerEvent): void {
    if (!this.enabled || this.isAnimating || this.isInputBlocked()) return;
    if (this.drawMode) {
      if (this.isDrawingStroke) return;
      this.isDrawingStroke = true;
      this.drawPointerId = ev.pointerId;
      this.lastDrawScreenX = ev.clientX;
      this.lastDrawScreenY = ev.clientY;
      this.strokeRuns = [];
      this.activeRun = [];
      this.strokeViewDir = this.camera.getForwardRay(1).direction.clone().normalize();
      this.sampleDrawHitAt(ev.clientX, ev.clientY);
      return;
    }
    if (this.orbitPointers.size === 0) {
      this.orbitDownX = ev.clientX; this.orbitDownY = ev.clientY; this.orbitHadMultiTouch = false;
    }
    this.orbitPointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (this.orbitPointers.size >= 2) this.orbitHadMultiTouch = true;
  }

  private handlePointerMove(ev: PointerEvent): void {
    if (!this.enabled) return;
    if (this.drawMode && this.isDrawingStroke && ev.pointerId === this.drawPointerId) {
      if (Math.hypot(ev.clientX - this.lastDrawScreenX, ev.clientY - this.lastDrawScreenY) < 4) return;
      this.lastDrawScreenX = ev.clientX; this.lastDrawScreenY = ev.clientY;
      this.sampleDrawHitAt(ev.clientX, ev.clientY);
      return;
    }
    if (this.orbitPointers.has(ev.pointerId)) this.orbitPointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
  }

  private handlePointerEnd(ev: PointerEvent, isCancel: boolean): void {
    if (!this.enabled) return;
    if (this.drawMode || this.isDrawingStroke) {
      if (this.isDrawingStroke && ev.pointerId === this.drawPointerId) {
        if (!isCancel) { this.sampleDrawHitAt(ev.clientX, ev.clientY); this.finalizeDrawnStroke(); }
        this.drawMode = false;
        this.restoreCameraControlFailSafe();
        this.emitState();
      } else if (isCancel) {
        this.drawMode = false;
        this.restoreCameraControlFailSafe();
        this.emitState();
      }
      return;
    }
    const wasActive = this.orbitPointers.delete(ev.pointerId);
    if (this.orbitPointers.size > 0) return;
    const allowTap = !isCancel && wasActive && !this.orbitHadMultiTouch && !this.isAnimating;
    this.orbitHadMultiTouch = false;
    if (allowTap && Math.hypot(ev.clientX - this.orbitDownX, ev.clientY - this.orbitDownY) <= TAP_DRAG_THRESHOLD_PX) {
      this.placeQuickArcAtScreenPoint(ev.clientX, ev.clientY);
    }
  }

  private runAtRestPose<T>(fn: () => T): T {
    return this.callbacks.withRestPose ? this.callbacks.withRestPose(fn) : fn();
  }

  /**
   * Outer body surface along `ray` for arc sampling (quick arcs, drawn strokes, FPS anchor).
   * 1. The first FLESH hit when it is the front surface (nothing anatomical in front of it) - unchanged for fully
   *    skinned characters (Chisa, Cantarella).
   * 2. Otherwise the nearest body-layer garment shell in front of the first flesh / anatomy hit: regions modelled
   *    only as a garment (Qingxiao collar / torso `Up`, `Down Sock` legs) or as garment texels of a mixed body mesh
   *    (Zhezhi dress / stockings / collar). Before this, `pickFirstFlesh` found nothing there (no arc, no sever) or
   *    landed on the far wall's inner face behind the anatomy (~0 cm cuts).
   * 3. A flesh hit seen from inside (exit-facing) behind such a shell is a far wall: the shell wins.
   */
  private pickSlashSurface(ray: Ray): PickingInfo | null {
    const dir = ray.direction.clone().normalize();
    const flesh = pickFirstFlesh(this.scene, ray, isOuterBodyMesh);
    const organSet = new Set<AbstractMesh>();
    if (this.organsRig) {
      for (const list of Object.values(this.organsRig.organMeshes)) {
        for (const m of list) if (m && !m.isDisposed()) organSet.add(m);
      }
    }
    let anatomyDist = Infinity;
    for (const h of this.scene.multiPickWithRay(ray, (m) => isSlashAnatomyMesh(m, organSet)) ?? []) {
      if (h.hit && Number.isFinite(h.distance) && h.distance > 0) anatomyDist = Math.min(anatomyDist, h.distance);
    }
    const fleshDist = flesh && flesh.hit && isFiniteVec3(flesh.pickedPoint) ? flesh.distance : Infinity;
    const limit = Math.min(fleshDist, anatomyDist);
    let shell: PickingInfo | null = null;
    for (const h of this.scene.multiPickWithRay(ray, isSlashBodyLayerShell) ?? []) {
      if (!h.hit || !h.pickedMesh || !isFiniteVec3(h.pickedPoint) || !(h.distance > 0)) continue;
      if (h.distance >= limit - 0.002) continue;
      // Sheer / cut-out texels of a body atlas are see-through, not a surface
      if ((h.pickedMesh.metadata as { isCharacterBody?: boolean } | null)?.isCharacterBody && !isOpaqueGarmentHit(h)) continue;
      if (!shell || h.distance < shell.distance) shell = h;
    }
    if (flesh && fleshDist <= anatomyDist) {
      if (!shell || fleshDist - shell.distance < 0.005) return flesh;
      // A garment texel of the body mesh itself in front of the flesh texel IS the outer body surface (mixed atlas:
      // the dress / stockings are painted on the body surface; the flesh texel behind is a far wall or a lining).
      const shellIsBodyAtlas = Boolean((shell.pickedMesh?.metadata as { isCharacterBody?: boolean } | null)?.isCharacterBody);
      // Separate garment meshes: flesh stays the front surface unless it is a far wall seen from inside
      if (!shellIsBodyAtlas && !isExitFacingHit(flesh, dir)) return flesh;
      return shell;
    }
    return shell ?? flesh;
  }

  private sampleDrawHitAt(clientX: number, clientY: number): void {
    const rect = this.canvas.getBoundingClientRect();
    const ray = this.scene.createPickingRay(clientX - rect.left, clientY - rect.top, null, this.camera, false);
    if (!isFiniteVec3(ray.direction) || ray.direction.lengthSquared() < 1e-8) return;
    const pick = this.runAtRestPose(() => this.pickSlashSurface(ray));
    if (!pick || !pick.hit || !isFiniteVec3(pick.pickedPoint)) {
      if (this.activeRun.length > 0) { this.strokeRuns.push(this.activeRun); this.activeRun = []; }
      return;
    }
    const pt = pick.pickedPoint.clone();
    const rawN = pick.getNormal(true);
    const norm = isFiniteVec3(rawN) && rawN.lengthSquared() > 1e-6 ? rawN.normalize() : ray.direction.scale(-1).normalize();
    if (this.activeRun.length > 0) {
      const d = Vector3.Distance(this.activeRun[this.activeRun.length - 1].point, pt);
      if (d < MIN_HIT_SPACING_WORLD) return;
      if (d > MAX_CONTIGUOUS_GAP_WORLD) { this.strokeRuns.push(this.activeRun); this.activeRun = [{ point: pt, normal: norm }]; return; }
    }
    this.activeRun.push({ point: pt, normal: norm });
  }

  private finalizeDrawnStroke(): void {
    if (this.activeRun.length > 0) { this.strokeRuns.push(this.activeRun); this.activeRun = []; }
    let bestRun: RawArcSample[] = [], bestLen = 0;
    for (const run of this.strokeRuns) {
      if (run.length < 2) continue;
      let len = 0;
      for (let i = 1; i < run.length; i++) len += Vector3.Distance(run[i - 1].point, run[i].point);
      if (len > bestLen) { bestLen = len; bestRun = run; }
    }
    if (bestRun.length < 2 || bestLen * SLASH_WORLD_TO_CM < 1.2) {
      this.callbacks.onMessage?.('ลากเส้นฟันไม่โดนลำตัวเพียงพอ — ลองลากข้ามร่างกายอีกครั้ง');
      return;
    }
    this.rawArc = bestRun;
    this.rawCameraViewDir = this.strokeViewDir ?? this.camera.getForwardRay(1).direction.clone().normalize();
    const mid = bestRun[Math.floor(bestRun.length * 0.5)];
    this.quickArcAnchor = { point: mid.point.clone(), normal: mid.normal.clone(), viewDir: this.rawCameraViewDir.clone() };
    this.rebuildClampedPreviewFromRawArc();
  }

  private placeQuickArcAtScreenPoint(clientX: number, clientY: number): void {
    if (this.isInputBlocked()) return;
    const rect = this.canvas.getBoundingClientRect();
    const ray = this.scene.createPickingRay(clientX - rect.left, clientY - rect.top, null, this.camera, false);
    if (!isFiniteVec3(ray.direction) || ray.direction.lengthSquared() < 1e-8) return;
    const pick = this.runAtRestPose(() => this.pickSlashSurface(ray));
    if (!pick || !pick.hit || !isFiniteVec3(pick.pickedPoint)) return;
    const rawN = pick.getNormal(true);
    const norm = isFiniteVec3(rawN) && rawN.lengthSquared() > 1e-6 ? rawN.normalize() : ray.direction.scale(-1).normalize();
    const viewDir = ray.direction.clone().normalize();
    this.quickArcAnchor = { point: pick.pickedPoint.clone(), normal: norm, viewDir };
    this.projectQuickArcFromAnchor(pick.pickedPoint, viewDir, this.activeQuickArc);
  }

  private projectQuickArcFromAnchor(anchorPoint: Vector3, viewDir: Vector3, orientation: QuickArcOrientation): void {
    const spanWorld = 24 * SLASH_CM_TO_WORLD;
    const v = viewDir.clone().normalize();
    const camRight = Vector3.Cross(Math.abs(Vector3.Dot(v, Vector3.Up())) > 0.95 ? Vector3.Right() : Vector3.Up(), v).normalize();
    const camUp = Vector3.Cross(v, camRight).normalize();
    const sweepAxis =
      orientation === 'diag_down' ? camRight.scale(0.76).subtract(camUp.scale(0.65)).normalize()
        : orientation === 'diag_up' ? camRight.scale(0.76).add(camUp.scale(0.65)).normalize()
          : camRight.clone();

    // Each run remembers the sweep parameter of its first/last sample and whether the sample just outside it
    // missed the body (a silhouette edge, refined below) or was split off by an air-gap jump (left as is).
    interface QuickArcRun { samples: RawArcSample[]; u0: number; u1: number; missBefore: boolean; missAfter: boolean }
    const SAMPLE_COUNT = 25;
    const originAt = (u: number): Vector3 => anchorPoint.add(sweepAxis.scale((u - 0.5) * spanWorld)).subtract(v.scale(0.24));
    const sampleAt = (u: number): RawArcSample | null => {
      const pick = this.pickSlashSurface(new Ray(originAt(u), v, 0.59));
      if (!pick || !pick.hit || !isFiniteVec3(pick.pickedPoint)) return null;
      const rawN = pick.getNormal(true);
      const norm = isFiniteVec3(rawN) && rawN.lengthSquared() > 1e-6 ? rawN.normalize() : v.scale(-1);
      return { point: pick.pickedPoint.clone(), normal: norm };
    };

    const runs: QuickArcRun[] = [];
    let currentRun: QuickArcRun | null = null;
    let prevMissed = true;
    let bestRun: QuickArcRun | null = null;
    this.runAtRestPose(() => {
      for (let i = 0; i < SAMPLE_COUNT; i++) {
        const u = i / (SAMPLE_COUNT - 1);
        const sample = sampleAt(u);
        if (!sample) {
          if (currentRun) { currentRun.missAfter = true; runs.push(currentRun); currentRun = null; }
          prevMissed = true;
          continue;
        }
        if (currentRun) {
          const d = Vector3.Distance(currentRun.samples[currentRun.samples.length - 1].point, sample.point);
          if (d < MIN_HIT_SPACING_WORLD) { prevMissed = false; continue; }
          if (d > MAX_CONTIGUOUS_GAP_WORLD) {
            runs.push(currentRun);
            currentRun = { samples: [sample], u0: u, u1: u, missBefore: false, missAfter: false };
            prevMissed = false;
            continue;
          }
          currentRun.samples.push(sample);
          currentRun.u1 = u;
        } else {
          currentRun = { samples: [sample], u0: u, u1: u, missBefore: prevMissed && i > 0, missAfter: false };
        }
        prevMissed = false;
      }
      if (currentRun) runs.push(currentRun);

      let bestScore = -Infinity;
      for (const r of runs) {
        if (r.samples.length < 2) continue;
        let minD = Infinity, len = 0;
        for (let i = 0; i < r.samples.length; i++) {
          minD = Math.min(minD, Vector3.Distance(r.samples[i].point, anchorPoint));
          if (i > 0) len += Vector3.Distance(r.samples[i - 1].point, r.samples[i].point);
        }
        if (len - minD * 2.5 > bestScore) { bestScore = len - minD * 2.5; bestRun = r; }
      }

      // Silhouette-edge refinement: the 1 cm sweep step drops up to ~1 cm at each side of a limb, which is a large
      // share of a 7-10 cm shin / forearm (coverage for dismemberment). Bisect toward the miss to find the real edge.
      const step = 1 / (SAMPLE_COUNT - 1);
      const refineEdge = (inU: number, outU: number, edge: RawArcSample): RawArcSample | null => {
        let lo = inU, hi = outU;
        let best: RawArcSample | null = null;
        for (let k = 0; k < 4; k++) {
          const mid = (lo + hi) * 0.5;
          const s = sampleAt(mid);
          if (s && Vector3.Distance(s.point, edge.point) <= MAX_CONTIGUOUS_GAP_WORLD) { best = s; lo = mid; } else { hi = mid; }
        }
        return best && Vector3.Distance(best.point, edge.point) >= 0.002 ? best : null;
      };
      const chosen = bestRun as QuickArcRun | null;
      if (chosen && chosen.samples.length >= 2) {
        if (chosen.missBefore) {
          const e = refineEdge(chosen.u0, chosen.u0 - step, chosen.samples[0]);
          if (e) chosen.samples.unshift(e);
        }
        if (chosen.missAfter) {
          const e = refineEdge(chosen.u1, chosen.u1 + step, chosen.samples[chosen.samples.length - 1]);
          if (e) chosen.samples.push(e);
        }
      }
    });

    const finalRun = bestRun as QuickArcRun | null;
    if (!finalRun || finalRun.samples.length < 2) {
      this.callbacks.onMessage?.('พื้นที่แคบเกินไปสำหรับแนวฟันด่วน — ลองแตะลำตัวหรือกดวาดเส้นฟัน');
      return;
    }
    const bestSamples = finalRun.samples;
    this.rawArc = bestSamples;
    this.rawCameraViewDir = v;
    this.rebuildClampedPreviewFromRawArc();
  }

  private rebuildClampedPreviewFromRawArc(): void {
    if (this.rawArc.length < 2) return;
    const preset = getSlashWeaponPreset(this.presetId);
    const clamped = this.clampAndResampleArc(this.rawArc, preset.maxContactLengthCm, PHYSICS_STEP_COUNT);
    if (!clamped) return;
    this.resampledArc = clamped;
    this.buildPreviewVisuals(clamped, preset);
    this.emitState();
  }

  private clampAndResampleArc(raw: readonly RawArcSample[], maxContactCm: number, steps: number): ResampledArc | null {
    if (raw.length < 2) return null;
    const cumCm: number[] = [0];
    for (let i = 1; i < raw.length; i++) cumCm.push(cumCm[i - 1] + Vector3.Distance(raw[i - 1].point, raw[i].point) * SLASH_WORLD_TO_CM);
    const totalCm = cumCm[cumCm.length - 1];
    if (!Number.isFinite(totalCm) || totalCm < 0.8) return null;

    const halfSpan = Math.min(totalCm, maxContactCm) * 0.5;
    const startCm = Math.max(0, totalCm * 0.5 - halfSpan);
    const endCm = Math.min(totalCm, totalCm * 0.5 + halfSpan);
    const spanCm = endCm - startCm;
    if (spanCm < 0.8) return null;

    const sampleAt = (distCm: number): RawArcSample => {
      if (distCm <= 0) return raw[0];
      if (distCm >= totalCm) return raw[raw.length - 1];
      let lo = 0, hi = cumCm.length - 1;
      while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (cumCm[mid] <= distCm) lo = mid; else hi = mid; }
      const f = (distCm - cumCm[lo]) / Math.max(1e-5, cumCm[hi] - cumCm[lo]);
      const n = Vector3.Lerp(raw[lo].normal, raw[hi].normal, f);
      return { point: Vector3.Lerp(raw[lo].point, raw[hi].point, f), normal: n.lengthSquared() > 1e-6 ? n.normalize() : raw[lo].normal.clone() };
    };

    const ctrlPts: Vector3[] = [sampleAt(startCm).point];
    for (let i = 0; i < raw.length; i++) if (cumCm[i] > startCm + 0.15 && cumCm[i] < endCm - 0.15) ctrlPts.push(raw[i].point.clone());
    ctrlPts.push(sampleAt(endCm).point);

    const densePts = ctrlPts.length >= 3 ? Curve3.CreateCatmullRomSpline(ctrlPts, 5, false).getPoints() : ctrlPts;
    const denseCum: number[] = [0];
    for (let i = 1; i < densePts.length; i++) denseCum.push(denseCum[i - 1] + Vector3.Distance(densePts[i - 1], densePts[i]));
    const denseTotal = denseCum[denseCum.length - 1];
    if (!Number.isFinite(denseTotal) || denseTotal < 0.008) return null;

    const points: Vector3[] = [], normals: Vector3[] = [], tangents: Vector3[] = [];
    for (let s = 0; s < steps; s++) {
      const frac = s / (steps - 1);
      const targetW = frac * denseTotal;
      let idx = 0;
      while (idx + 1 < denseCum.length && denseCum[idx + 1] < targetW) idx++;
      const nextIdx = Math.min(densePts.length - 1, idx + 1);
      const lf = Math.max(0, Math.min(1, (targetW - denseCum[idx]) / Math.max(1e-6, denseCum[nextIdx] - denseCum[idx])));
      points.push(Vector3.Lerp(densePts[idx], densePts[nextIdx], lf));
      normals.push(sampleAt(startCm + frac * spanCm).normal.clone());
    }
    for (let i = 0; i < points.length; i++) {
      const d = points[Math.min(points.length - 1, i + 1)].subtract(points[Math.max(0, i - 1)]);
      tangents.push(d.lengthSquared() > 1e-8 ? d.normalize() : Vector3.Right());
    }
    return { points, normals, tangents, lengthCm: denseTotal * SLASH_WORLD_TO_CM };
  }

  private buildPreviewVisuals(arc: ResampledArc, preset: SlashWeaponPreset): void {
    this.pauseAndHideReplayWeapon();
    this.clearPreviewVisualsOnly();

    const lifted = arc.points.map((p, i) => p.add(arc.normals[i].scale(0.0038)));

    const registerPreviewMesh = (mesh: Mesh, mat: StandardMaterial) => {
      mesh.material = mat;
      mesh.renderingGroupId = 1;
      mesh.parent = this.previewRoot;
      mesh.isPickable = false;
      mesh.metadata = { isSlashVisual: true };
      this.previewMeshes.push(mesh);
    };

    const makeUnlitMat = (name: string, color: Color3, alpha = 0.96): StandardMaterial => {
      const mat = new StandardMaterial(name, this.scene);
      mat.emissiveColor = color.clone();
      mat.diffuseColor = color.clone();
      mat.disableLighting = true;
      mat.alpha = alpha;
      this.previewMaterials.push(mat);
      return mat;
    };

    // 1. Sleek surface-hugging dashed red/white cut-line
    const dashRedMat = makeUnlitMat('slash_preview_dash_red_mat', new Color3(0.95, 0.14, 0.18), 0.95);
    const dashWhiteMat = makeUnlitMat('slash_preview_dash_white_mat', new Color3(0.98, 0.98, 1.0), 0.94);

    for (let i = 0; i < lifted.length - 1; i++) {
      const p0 = lifted[i];
      const p1 = lifted[i + 1];
      if (Vector3.Distance(p0, p1) < 0.0015) continue;
      const segStart = Vector3.Lerp(p0, p1, 0.12);
      const segEnd = Vector3.Lerp(p0, p1, 0.88);
      const dash = MeshBuilder.CreateTube(
        `slash_preview_dash_${i}`,
        { path: [segStart, segEnd], radius: 0.0018, tessellation: 6 },
        this.scene
      );
      registerPreviewMesh(dash, i % 2 === 0 ? dashRedMat : dashWhiteMat);
    }

    // 2. Start marker (crisp green dot + subtle white halo ring flush on skin)
    const startMat = makeUnlitMat('slash_preview_start_mat', new Color3(0.14, 0.92, 0.44), 0.98);
    const startDot = MeshBuilder.CreateSphere('slash_preview_start_dot', { diameter: 0.0115, segments: 10 }, this.scene);
    startDot.position.copyFrom(lifted[0].add(arc.normals[0].scale(0.001)));
    registerPreviewMesh(startDot, startMat);

    // 3. Direction arrow(s) along the cut line pointing Start -> End
    const arrowMat = makeUnlitMat('slash_preview_arrow_mat', new Color3(1.0, 0.94, 0.82), 0.98);
    const arrowIndices =
      arc.lengthCm > 16
        ? [Math.max(1, Math.floor(lifted.length * 0.34)), Math.min(lifted.length - 2, Math.floor(lifted.length * 0.68))]
        : [Math.max(1, Math.min(lifted.length - 2, Math.floor(lifted.length * 0.5)))];

    for (let aIdx = 0; aIdx < arrowIndices.length; aIdx++) {
      const idx = arrowIndices[aIdx];
      const tan = arc.tangents[idx];
      const arrow = MeshBuilder.CreateCylinder(
        `slash_preview_arrow_${aIdx}`,
        { height: 0.017, diameterTop: 0, diameterBottom: 0.0105, tessellation: 10 },
        this.scene
      );
      const rx = Vector3.Cross(Math.abs(Vector3.Dot(tan, Vector3.Up())) > 0.96 ? Vector3.Right() : Vector3.Up(), tan).normalize();
      const rotMat = Matrix.Identity();
      Matrix.FromXYZAxesToRef(rx, tan, Vector3.Cross(tan, rx).normalize(), rotMat);
      arrow.rotationQuaternion = Quaternion.FromRotationMatrix(rotMat);
      arrow.position.copyFrom(lifted[idx].add(arc.normals[idx].scale(0.002)));
      registerPreviewMesh(arrow, arrowMat);
    }

    // 4. End marker (crisp red dot)
    const endMat = makeUnlitMat('slash_preview_end_mat', new Color3(0.96, 0.16, 0.22), 0.98);
    const lastIdx = lifted.length - 1;
    const endDot = MeshBuilder.CreateSphere('slash_preview_end_dot', { diameter: 0.0115, segments: 10 }, this.scene);
    endDot.position.copyFrom(lifted[lastIdx].add(arc.normals[lastIdx].scale(0.001)));
    registerPreviewMesh(endDot, endMat);

    // 5. Realistic semi-transparent shaded preview weapon with crimson cutting-edge highlight
    this.ghostWeapon = buildSlashWeapon(preset, this.scene, SLASH_CM_TO_WORLD, { ghost: true, namePrefix: `slash_ghost_${preset.id}` });
    this.ghostWeapon.root.parent = this.previewRoot;
    if (this.externalKatanaEnabled) {
      this.ghostWeapon.root.setEnabled(false);
    }
    this.updateGhostWeaponTransform();
  }

  private updateGhostWeaponTransform(): void {
    if (!this.resampledArc || !this.rawCameraViewDir) return;
    const preset = getSlashWeaponPreset(this.presetId);
    const cutDir = computeUnifiedCutDirection(
      this.resampledArc.points, this.resampledArc.normals, this.resampledArc.tangents,
      this.rawCameraViewDir, (this.bladePitchDeg * Math.PI) / 180
    );
    if (!cutDir) return;
    const startNormal = this.resampledArc.normals[0];
    const hoverTipPoint = this.resampledArc.points[0].add(startNormal.scale(0.022));
    if (this.ghostWeapon) {
      alignSlashWeaponHiltAnchored(
        this.ghostWeapon.root,
        hoverTipPoint,
        cutDir,
        this.resampledArc.tangents[0],
        preset.bladeLengthCm * SLASH_CM_TO_WORLD
      );
    }
    if (this.externalKatanaEnabled) {
      this.callbacks.onKatanaPose?.({
        phase: 'preview',
        contactPoint: hoverTipPoint,
        cutDir,
        tangent: this.resampledArc.tangents[0],
        arcSwingAngleRad: 0.24,
        visible: true,
      });
    }
  }

  // --- Pre-Computed Multi-Slash Execution, Incremental Z-Offset Stacking & Blood ---

  executeSlash(): SlashTraumaReport | null {
    if (!this.enabled || this.isAnimating || !this.resampledArc || !this.rawCameraViewDir || this.isInputBlocked()) return null;
    // Stop any previous slow-mo replay, hide replay weapon, and reset playback bar on new attack
    this.clearReplayState();
    const arc = this.resampledArc;
    const viewDir = this.rawCameraViewDir.clone();
    const preset = getSlashWeaponPreset(this.presetId);

    // Clear ONLY transient preview arc & ghost weapon (NEVER dispose previously committed slash wounds!)
    this.clearPreviewVisualsOnly();
    this.rawArc = [];
    this.rawCameraViewDir = null;
    this.quickArcAnchor = null;
    this.resampledArc = null;

    const slot = this.traumaRegistry?.allocateSlot('slash') ?? {
      sequenceNumber: this.slashCounter + 1,
      modeWoundNumber: this.slashCounter + 1,
      zOffset: -2.0 - (this.slashCounter % 30) * 0.18,
      normalLiftSlot: this.slashCounter % 30,
    };
    this.slashCounter = slot.modeWoundNumber;
    const woundId = `slash_${slot.sequenceNumber}`;

    const bladePitchRad = (this.bladePitchDeg * Math.PI) / 180;
    const rawResult = this.runAtRestPose(() =>
      simulateSlash({
        scene: this.scene, organsRig: this.organsRig, arcPoints: arc.points, arcNormals: arc.normals,
        cameraViewDir: viewDir, swingForceN: this.swingForceN, bladePitchRad,
        preset, slashNumber: this.slashCounter, characterBounds: this.getCharacterBounds(),
      })
    );
    if (!rawResult) {
      this.emitState();
      return null;
    }

    // Evaluate realistic biomechanical dismemberment eligibility when toggle is ON
    let severPlan: PendingSeverPlan | null = null;
    if (this.dismembermentEnabled && this.dismembermentController) {
      const cutPlane = computeSlashCutPlane(rawResult.arcPoints, rawResult.tangents, rawResult.cutDir);
      if (cutPlane) {
        const elig = this.runAtRestPose(() =>
          this.dismembermentController!.evaluateEligibility({
            weaponId: preset.id,
            swingForceN: this.swingForceN,
            planePoint: cutPlane.planePoint,
            planeNormal: cutPlane.planeNormal,
            slashDirection: cutPlane.slashDirection,
            bladePitchRad,
            cutArcPoints: rawResult.arcPoints,
          })
        );
        if (elig.eligible && elig.zone !== 'none') {
          severPlan = {
            zone: elig.zone,
            subRegion: elig.subRegion,
            planePoint: cutPlane.planePoint,
            planeNormal: cutPlane.planeNormal,
            slashDirection: cutPlane.slashDirection,
            bladePitchRad,
            swingForceN: this.swingForceN,
            weaponId: preset.id,
            cutArcPoints: rawResult.arcPoints,
          };
        }
      }
    }

    const result: SlashSimulationResult = severPlan
      ? {
          ...rawResult,
          report: enrichReportWithSever(rawResult.report, severPlan.zone, severPlan.subRegion),
          hasMajorVesselOrHeartHit: true,
        }
      : rawResult;

    this.isAnimating = true;
    this.callbacks.onAnimationStateChanged?.(true);
    this.emitState();

    // Build slash wound ribbons, slice plane & parented weapon strictly at exact restPose
    let woundRibbon: Mesh | null = null;
    let woundIdxPerSeg = 6;
    let woundTotalSegs = Math.max(1, result.arcPoints.length - 1);
    let wrappedContourPoints: readonly Vector3[] = result.arcPoints;
    let wrappedContourNormals: readonly Vector3[] = result.arcNormals;
    let sliceRibbon: Mesh | null = null;
    let sliceIdxPerSeg = 6;
    let boneMarkers: { mesh: Mesh; stepIndex: number }[] = [];

    const { committed, weapon, trail } = this.runAtRestPose(() => {
      const builtCommitted = new CommittedSlashWound(this.scene, this.subjectRig, woundId, result, this.bloodSystem);
      const builtWeapon = buildSlashWeapon(preset, this.scene, SLASH_CM_TO_WORLD, { ghost: false, namePrefix: `slash_active_${slot.sequenceNumber}` });
      if (this.externalKatanaEnabled) {
        builtWeapon.root.setEnabled(false);
      }
      const builtTrail = this.buildSwingTrailRibbon(slot.sequenceNumber, result);
      builtCommitted.setTransientSwingVisuals(builtWeapon, builtTrail.mesh);

      // Build progressive crimson incision slit for ALL slashes (for sever cuts it tracks the blade contact
      // front during Phase 2-3 while body is intact, then hides cleanly at t >= t_exit when 3D split opens).
      const builtWound = this.buildWoundRibbon(
        slot.sequenceNumber,
        result,
        slot.zOffset,
        slot.normalLiftSlot
      );
      woundRibbon = builtWound.mesh;
      woundIdxPerSeg = builtWound.indicesPerSeg;
      woundTotalSegs = builtWound.segmentCount;
      wrappedContourPoints = builtWound.contourPoints;
      wrappedContourNormals = builtWound.contourNormals;
      if (woundRibbon && woundRibbon.subMeshes.length > 0) {
        woundRibbon.subMeshes[0].indexCount = 0;
        woundRibbon.isVisible = false;
        builtCommitted.setWoundRibbon(woundRibbon);
      }

      if (!severPlan) {
        const builtSlice = this.buildSliceRibbon(
          slot.sequenceNumber,
          result,
          slot.zOffset
        );
        sliceRibbon = builtSlice.mesh;
        sliceIdxPerSeg = builtSlice.indicesPerSeg;
        if (sliceRibbon && sliceRibbon.subMeshes.length > 0) {
          sliceRibbon.subMeshes[0].indexCount = 0;
          sliceRibbon.isVisible = this.xrayEnabled;
          builtCommitted.setSliceRibbon(sliceRibbon);
        }

        boneMarkers = this.buildBoneImpactMarkers(slot.sequenceNumber, builtCommitted, result);
      }
      return { committed: builtCommitted, weapon: builtWeapon, trail: builtTrail };
    });
    this.committedWounds.push(committed);
    this.latestCommitted = committed;

    const blood = this.createBloodSystems(woundId, slot.sequenceNumber, committed, result);

    // Register into unified TraumaRegistry (up to 30-wound FIFO cap)
    const damagedOrgans: CommittedOrganDamage[] = [];
    const organKeySet = new Set<string>();
    const vesselSet = new Set<string>();
    const boneSet = new Set<string>();
    const boneMarkSet = new Set<'score' | 'kerf' | 'fracture' | 'perforation'>();
    const midArcPt =
      result.arcPoints.length > 0
        ? result.arcPoints[Math.floor(result.arcPoints.length * 0.5)]
        : null;

    for (const s of result.report.damagedStructures) {
      if (s.organId) {
        damagedOrgans.push({
          organId: s.organId,
          hitType: s.worstBoneDamageTier === 'fracture' ? 'fragment' : 'direct',
        });
      }
      const lowerName = s.organName.toLowerCase();
      if (s.organId === 'lungs' || s.tissueClass === 'lung') {
        if (lowerName.includes('left')) organKeySet.add('lung_left');
        else if (lowerName.includes('right')) organKeySet.add('lung_right');
        else if (midArcPt) organKeySet.add(midArcPt.x >= 0 ? 'lung_right' : 'lung_left');
        else organKeySet.add('lungs');
      } else if (s.organId === 'aorta' || s.tissueClass === 'vessel') {
        vesselSet.add(s.organId ?? 'aorta');
      } else if (s.organId === 'ribcage' || s.organId === 'spine' || s.tissueClass === 'bone') {
        boneSet.add(s.organId ?? 'ribcage');
      } else if (s.organId) {
        organKeySet.add(s.organId);
      }
      if (s.worstBoneDamageTier !== 'none') {
        boneMarkSet.add(s.worstBoneDamageTier);
      }
    }
    for (const bf of result.report.boneFindings) {
      boneMarkSet.add(bf.tier);
      const lowerBone = bf.structureName.toLowerCase();
      if (lowerBone.includes('spine') || lowerBone.includes('verteb')) boneSet.add('spine');
      else if (lowerBone.includes('sternum')) boneSet.add('sternum');
      else if (lowerBone.includes('skull') || lowerBone.includes('crani')) boneSet.add('skull');
      else boneSet.add('ribcage');
    }

    let severEstLossMl: number | undefined;
    let severBleedRateMlPerMin: number | undefined;
    if (severPlan) {
      boneMarkSet.add('fracture');
      if (severPlan.zone === 'torso_waist') {
        vesselSet.add('aorta');
        vesselSet.add('vena_cava');
        boneSet.add('spine');
        boneSet.add('ribcage');
        severEstLossMl = 2650;
        severBleedRateMlPerMin = 2400;
      } else if (severPlan.zone === 'neck_head') {
        vesselSet.add('carotid');
        vesselSet.add('jugular');
        boneSet.add('spine');
        organKeySet.add('brain');
        severEstLossMl = 2250;
        severBleedRateMlPerMin = 2100;
      } else if (severPlan.zone === 'left_leg' || severPlan.zone === 'right_leg') {
        vesselSet.add('femoral');
        severEstLossMl = 1520;
        severBleedRateMlPerMin = 720;
      } else {
        vesselSet.add('subclavian');
        severEstLossMl = 1320;
        severBleedRateMlPerMin = 520;
      }
    }

    this.traumaRegistry?.registerWound({
      id: woundId,
      sequenceNumber: slot.sequenceNumber,
      mode: 'slash',
      modeWoundNumber: this.slashCounter,
      timestampIso: result.report.timestampIso,
      labelTh: severPlan ? `ตัดขาด #${this.slashCounter}` : `แผลฟัน #${this.slashCounter}`,
      weaponNameTh: preset.nameTh,
      zOffset: slot.zOffset,
      normalLiftSlot: slot.normalLiftSlot,
      damagedOrgans,
      isArterial: result.hasMajorVesselOrHeartHit || severPlan !== null,
      summaryTh: severPlan
        ? `${preset.shortNameTh} — ${SEVER_ZONE_LABEL_TH[severPlan.zone]}`
        : `${preset.shortNameTh} ยาว ${result.incisionLengthCm.toFixed(1)} × ลึก ${result.maxDepthCm.toFixed(1)} ซม.`,
      depthCm: result.maxDepthCm,
      lengthCm: result.incisionLengthCm,
      isPerforating: severPlan !== null,
      estimatedBloodLossMl: severEstLossMl,
      bleedRateMlPerMin: severBleedRateMlPerMin,
      damagedOrganKeys: Array.from(organKeySet),
      damagedVessels: Array.from(vesselSet),
      damagedBones: Array.from(boneSet),
      boneTraumaMarks: Array.from(boneMarkSet),
      severedZone: severPlan?.zone,
      disposeVisuals: () => {
        const idx = this.committedWounds.indexOf(committed);
        if (idx >= 0) this.committedWounds.splice(idx, 1);
        if (this.latestCommitted === committed) {
          this.latestCommitted =
            this.committedWounds.length > 0
              ? this.committedWounds[this.committedWounds.length - 1]
              : null;
        }
        committed.dispose();
        this.bloodSystem?.removeWoundBlood(woundId);
      },
      setXRayVisible: (enabled) => committed.setXRayVisualsVisible(enabled),
    });

    this.callbacks.onAutoXRayRequest?.();
    this.startSlashAnimation(
      committed,
      slot.normalLiftSlot,
      weapon,
      woundRibbon,
      woundIdxPerSeg,
      woundTotalSegs,
      wrappedContourPoints,
      wrappedContourNormals,
      sliceRibbon,
      sliceIdxPerSeg,
      boneMarkers,
      trail,
      blood,
      severPlan
    );
    return result.report;
  }

  /**
   * Exact Local Cross-Section Radial Contour Sampler (works on Torso, Waist, Neck, Arms & Legs):
   * 1. Casts forward & reverse rays along the slash cut plane to locate local entry P_in & opposite exit P_out
   *    on body/skin meshes ONLY (filtering out ribbons/belts/flowers/accessories & ignoring distant limbs).
   * 2. Computes local cross-section center M = (P_in + P_out)/2 and radius R = dist(P_in, P_out)/2.
   * 3. Casts short inward rays from M + dir * (R + 0.12) toward M across the exact angular arc penetrated
   *    by cutDepth (shallow = front arc; deep = wraps smoothly front -> side -> back all the way to depth/exit).
   * 4. Rejects/smooths sudden radial outlier spikes (belt buckles / seam creases) so the strip hugs bare skin cleanly.
   */
  private sampleWrappedSlashContour(result: SlashSimulationResult): {
    points: Vector3[];
    normals: Vector3[];
    tangents: Vector3[];
    depthWeights: number[];
  } {
    const fallback = (): {
      points: Vector3[];
      normals: Vector3[];
      tangents: Vector3[];
      depthWeights: number[];
    } => {
      const denom = Math.max(1.5, result.preset.maxBaseCutDepthCm);
      return {
        points: result.arcPoints.map((p) => p.clone()),
        normals: result.arcNormals.map((n) => n.clone().normalize()),
        tangents: result.tangents.map((t) => t.clone().normalize()),
        depthWeights: result.actualDepthCm.map((d) => Math.max(0.15, Math.min(1, d / denom))),
      };
    };

    const nOrig = result.arcPoints.length;
    if (nOrig < 2) return fallback();

    const cutPlane = computeSlashCutPlane(result.arcPoints, result.tangents, result.cutDir);
    if (!cutPlane) return fallback();

    const planeNormal = cutPlane.planeNormal.clone().normalize();
    const midIdx = Math.floor(nOrig * 0.5);
    const midPt = result.arcPoints[midIdx];

    // Project cutDir into the cut plane
    const cutDotN = Vector3.Dot(result.cutDir, planeNormal);
    const sweepFwd = result.cutDir.subtract(planeNormal.scale(cutDotN));
    if (sweepFwd.lengthSquared() < 1e-6) return fallback();
    sweepFwd.normalize();

    // Surface tiers, first success wins: bare skin (no ribbons / belts / flowers), any flesh, then the body-layer
    // garment surface (Qingxiao `Up` / `Down Sock`, Zhezhi dress / stocking texels) where the GLB has no skin.
    const fleshTier = (pred: (m: AbstractMesh) => boolean) => (ray: Ray): PickingInfo[] => multiPickFlesh(this.scene, ray, pred);
    const shellTier = (ray: Ray): PickingInfo[] =>
      (this.scene.multiPickWithRay(ray, (m) => isSlashBodyLayerShell(m)) ?? []).filter((h) => h.hit && isOpaqueGarmentHit(h));
    const tiers = [fleshTier(isBareSkinBodyMesh), fleshTier(isOuterBodyMesh), shellTier];
    const attempt = (pickAll: (ray: Ray) => PickingInfo[]): {
      dirs: Vector3[];
      rawPts: (Vector3 | null)[];
      rawNorms: (Vector3 | null)[];
      radii: number[];
      sampleCount: number;
      M: Vector3;
      R: number;
      V: Vector3;
    } | null => {
      const pickNearest = (ray: Ray): PickingInfo | null => {
        let best: PickingInfo | null = null;
        for (const h of pickAll(ray)) if (h.hit && (!best || h.distance < best.distance)) best = h;
        return best;
      };
      const probeStart = midPt.subtract(sweepFwd.scale(0.22));
      const fwdRay = new Ray(probeStart, sweepFwd, 0.78);
      const fwdHits = pickAll(fwdRay)
        .filter((h) => Boolean(h.hit && h.pickedMesh && isFiniteVec3(h.pickedPoint) && h.distance >= 0.01))
        .sort((a, b) => a.distance - b.distance);
      if (fwdHits.length === 0) return null;

      // Find P_in closest to midPt along the forward ray
      let pInHit = fwdHits[0];
      let bestInDist = Vector3.Distance(pInHit.pickedPoint!, midPt);
      for (let i = 1; i < fwdHits.length; i++) {
        const d = Vector3.Distance(fwdHits[i].pickedPoint!, midPt);
        if (d < bestInDist) {
          bestInDist = d;
          pInHit = fwdHits[i];
        }
      }
      if (bestInDist > 0.085) return null;
      const pIn = pInHit.pickedPoint!.clone();

      // Find opposite-side exit P_out via reverse ray (hits exterior back faces reliably on single-sided meshes!)
      // Cap probe distance to 0.40 m so we stay strictly on the local body segment and ignore distant limbs.
      const revOrigin = pIn.add(sweepFwd.scale(0.40));
      const revRay = new Ray(revOrigin, sweepFwd.scale(-1), 0.38);
      const revHits = pickAll(revRay)
        .filter((h) => Boolean(h.hit && h.pickedMesh && isFiniteVec3(h.pickedPoint)))
        .sort((a, b) => a.distance - b.distance);

      // Choose the exit hit closest to pIn along the contiguous segment (thickness 4.5 cm .. 36 cm)
      let pOut: Vector3 | null = null;
      for (let i = revHits.length - 1; i >= 0; i--) {
        const pt = revHits[i].pickedPoint!;
        const thick = Vector3.Dot(pt.subtract(pIn), sweepFwd);
        if (thick >= 0.045 && thick <= 0.36) {
          pOut = pt.clone();
          break;
        }
      }
      // Fallback: check forward multiPick hits past pIn if reverse ray missed
      if (!pOut) {
        for (let i = 0; i < fwdHits.length; i++) {
          const pt = fwdHits[i].pickedPoint!;
          const thick = Vector3.Dot(pt.subtract(pIn), sweepFwd);
          if (thick >= 0.045 && thick <= 0.36) {
            pOut = pt.clone();
          }
        }
      }
      if (!pOut) return null;

      const M = pIn.add(pOut).scale(0.5);
      const R = Vector3.Distance(pIn, pOut) * 0.5;
      if (!Number.isFinite(R) || R < 0.022 || R > 0.22) return null;

      // Build orthonormal basis (U, V) strictly in the cut plane:
      // U points from center M toward entry P_in (angle = 0); V aligns with user's slash sweep direction.
      const U = pIn.subtract(M);
      if (U.lengthSquared() < 1e-8) return null;
      U.normalize();
      const V = Vector3.Cross(planeNormal, U);
      if (V.lengthSquared() < 1e-8) return null;
      V.normalize();

      const primarySweep = result.arcPoints[nOrig - 1].subtract(result.arcPoints[0]);
      if (Vector3.Dot(V, primarySweep) < 0) {
        V.scaleInPlace(-1);
      }

      // Measure drawn front arc angles around M
      const startRel = result.arcPoints[0].subtract(M);
      const endRel = result.arcPoints[nOrig - 1].subtract(M);
      let thetaStart = Math.atan2(Vector3.Dot(startRel, V), Vector3.Dot(startRel, U));
      let thetaEnd = Math.atan2(Vector3.Dot(endRel, V), Vector3.Dot(endRel, U));
      if (thetaStart > thetaEnd) {
        const tmp = thetaStart;
        thetaStart = thetaEnd;
        thetaEnd = tmp;
      }

      // Determine exact angular arc penetrated by cutDepth:
      // Shallow (< 25% thickness) stays on front drawn arc; deeper cuts wrap front -> side -> back!
      const depthWorld = Math.max(0.004, result.maxDepthCm * SLASH_CM_TO_WORLD);
      const penFrac = Math.max(0, Math.min(1, depthWorld / Math.max(0.04, 2 * R)));
      let arcMin = thetaStart;
      let arcMax = thetaEnd;
      if (penFrac >= 0.25) {
        const cosHalf = Math.max(-0.985, Math.min(1, 1 - depthWorld / Math.max(0.025, R)));
        const penHalfAngle = Math.acos(cosHalf);
        const wrapHalf = Math.min(Math.PI * 0.96, Math.max(Math.abs(thetaStart), Math.abs(thetaEnd), penHalfAngle));
        arcMin = -wrapHalf;
        arcMax = wrapHalf;
      }

      const totalArcRad = Math.max(0.25, arcMax - arcMin);
      const sampleCount = Math.max(24, Math.min(46, Math.round((totalArcRad / Math.PI) * 26)));

      const dirs: Vector3[] = [];
      const radii: number[] = new Array<number>(sampleCount).fill(NaN);
      const rawPts: (Vector3 | null)[] = new Array<Vector3 | null>(sampleCount).fill(null);
      const rawNorms: (Vector3 | null)[] = new Array<Vector3 | null>(sampleCount).fill(null);

      const probeStartOffset = R + 0.12;
      const probeLen = R + 0.115;
      let validCount = 0;

      for (let i = 0; i < sampleCount; i++) {
        const frac = i / (sampleCount - 1);
        const theta = arcMin + frac * totalArcRad;
        const cosT = Math.cos(theta);
        const sinT = Math.sin(theta);
        const dir = new Vector3(
          U.x * cosT + V.x * sinT,
          U.y * cosT + V.y * sinT,
          U.z * cosT + V.z * sinT
        ).normalize();
        dirs.push(dir);

        const rayOrigin = M.add(dir.scale(probeStartOffset));
        const inwardRay = new Ray(rayOrigin, dir.scale(-1), probeLen);
        const hit = pickNearest(inwardRay);
        if (hit && hit.hit && isFiniteVec3(hit.pickedPoint)) {
          const pt = hit.pickedPoint;
          const r = Vector3.Dot(pt.subtract(M), dir);
          // Reject hits on distant limbs or wild background geometry
          if (Number.isFinite(r) && r >= R * 0.28 && r <= R * 1.55) {
            radii[i] = r;
            rawPts[i] = pt.clone();
            const hn = hit.getNormal(true);
            if (isFiniteVec3(hn) && hn.lengthSquared() > 1e-6) {
              const nVec = hn.clone().normalize();
              if (Vector3.Dot(nVec, dir) < 0) nVec.scaleInPlace(-1);
              rawNorms[i] = nVec;
            } else {
              rawNorms[i] = dir.clone();
            }
            validCount++;
          }
        }
      }

      if (validCount < Math.max(6, Math.floor(sampleCount * 0.45))) {
        return null;
      }
      return { dirs, rawPts, rawNorms, radii, sampleCount, M, R, V };
    };
    let wrap: ReturnType<typeof attempt> = null;
    for (const tier of tiers) {
      wrap = attempt(tier);
      if (wrap) break;
    }
    if (!wrap) return fallback();
    const { dirs, rawPts, rawNorms, radii, sampleCount, M, R, V } = wrap;

    // Outlier rejection: suppress sudden radial spikes (e.g. belt buckles / clothing folds) using local median
    const cleanRadii = radii.slice();
    const spikeTol = Math.max(0.015, R * 0.2);
    for (let i = 0; i < sampleCount; i++) {
      if (!Number.isFinite(radii[i])) continue;
      const win: number[] = [];
      for (let k = Math.max(0, i - 3); k <= Math.min(sampleCount - 1, i + 3); k++) {
        if (Number.isFinite(radii[k])) win.push(radii[k]);
      }
      if (win.length >= 3) {
        win.sort((a, b) => a - b);
        const med = win[Math.floor(win.length * 0.5)];
        if (Math.abs(radii[i] - med) > spikeTol) {
          cleanRadii[i] = NaN;
          rawPts[i] = null;
        }
      }
    }

    // Linearly interpolate missing / rejected radial samples from nearest valid neighbors
    for (let i = 0; i < sampleCount; i++) {
      if (Number.isFinite(cleanRadii[i])) continue;
      let prev = i - 1;
      while (prev >= 0 && !Number.isFinite(cleanRadii[prev])) prev--;
      let next = i + 1;
      while (next < sampleCount && !Number.isFinite(cleanRadii[next])) next++;
      if (prev >= 0 && next < sampleCount) {
        const w = (i - prev) / (next - prev);
        cleanRadii[i] = cleanRadii[prev] * (1 - w) + cleanRadii[next] * w;
      } else if (prev >= 0) {
        cleanRadii[i] = cleanRadii[prev];
      } else if (next < sampleCount) {
        cleanRadii[i] = cleanRadii[next];
      } else {
        cleanRadii[i] = R;
      }
    }

    // Gentle 1-pass Laplacian radial smoothing (keeps endpoints anchored flush on skin)
    const smoothRadii = cleanRadii.slice();
    for (let i = 1; i < sampleCount - 1; i++) {
      smoothRadii[i] = cleanRadii[i - 1] * 0.2 + cleanRadii[i] * 0.6 + cleanRadii[i + 1] * 0.2;
    }

    const points: Vector3[] = [];
    const normals: Vector3[] = [];
    for (let i = 0; i < sampleCount; i++) {
      const projectedPt = M.add(dirs[i].scale(smoothRadii[i]));
      const origPt = rawPts[i];
      // Blend slightly toward exact hit point when close so the ribbon hugs bare skin tightly
      if (origPt && Vector3.Distance(origPt, projectedPt) < 0.006) {
        points.push(Vector3.Lerp(projectedPt, origPt, 0.55));
      } else {
        points.push(projectedPt);
      }
      normals.push((rawNorms[i] ?? dirs[i]).clone());
    }

    // Smooth outward normals & compute tangents along contour
    const smoothNorms: Vector3[] = [];
    const tangents: Vector3[] = [];
    const depthWeights: number[] = [];
    const maxRefDepth = Math.max(1.5, result.preset.maxBaseCutDepthCm);
    const peakDepthNorm = Math.max(0.2, Math.min(1, result.maxDepthCm / maxRefDepth));

    for (let i = 0; i < sampleCount; i++) {
      const nPrev = normals[Math.max(0, i - 1)];
      const nCur = normals[i];
      const nNext = normals[Math.min(sampleCount - 1, i + 1)];
      const nAvg = nPrev.scale(0.2).add(nCur.scale(0.6)).add(nNext.scale(0.2));
      smoothNorms.push(nAvg.lengthSquared() > 1e-6 ? nAvg.normalize() : dirs[i].clone());

      const tan = points[Math.min(sampleCount - 1, i + 1)].subtract(points[Math.max(0, i - 1)]);
      tangents.push(tan.lengthSquared() > 1e-8 ? tan.normalize() : V.clone());

      const u = i / (sampleCount - 1);
      // Taper depth smoothly toward ends (deepest through center/sides of slash, pointed at ends)
      const bell = Math.pow(Math.sin(u * Math.PI), 0.5);
      depthWeights.push(peakDepthNorm * (0.25 + 0.75 * bell));
    }

    return { points, normals: smoothNorms, tangents, depthWeights };
  }

  private buildWoundRibbon(
    seqNum: number,
    result: SlashSimulationResult,
    _zOffset: number,
    normalLiftSlot: number
  ): {
    mesh: Mesh | null;
    indicesPerSeg: number;
    segmentCount: number;
    contourPoints: Vector3[];
    contourNormals: Vector3[];
  } {
    const wrapped = this.sampleWrappedSlashContour(result);
    const n = wrapped.points.length;
    if (n < 2) {
      return {
        mesh: null,
        indicesPerSeg: 6,
        segmentCount: 0,
        contourPoints: [],
        contourNormals: [],
      };
    }

    const leftPath: Vector3[] = [];
    const rightPath: Vector3[] = [];
    const isChop = result.preset.woundClass === 'chop';
    const hasBoneHit =
      result.boneImpactPoints.length > 0 || result.report.boneFindings.length > 0;
    const hasOrganHit = result.report.damagedStructures.some(
      (s) => s.organId !== null && s.organId !== 'ribcage' && s.organId !== 'spine'
    );
    const { tier, cue } = classifyWoundDepthTier(result.maxDepthCm, hasBoneHit, hasOrganHit);

    // Width multiplier makes the 3 visual depth tiers unmistakably distinct directly on the 3D model
    const tierWidthScale = tier === 'superficial' ? 0.52 : tier === 'moderate' ? 1.0 : 1.38;
    // Skin-hugging +0.002 normal lift + micro slot increment (zero Z-fighting on overlapping cuts)
    const surfaceLift = 0.002 + (normalLiftSlot % 15) * 0.00014;

    for (let i = 0; i < n; i++) {
      const u = i / (n - 1);
      const lifted = wrapped.points[i].add(wrapped.normals[i].scale(surfaceLift));
      let side = Vector3.Cross(wrapped.tangents[i], wrapped.normals[i]);
      if (side.lengthSquared() < 1e-6) {
        side = Vector3.Cross(
          wrapped.tangents[i],
          Math.abs(Vector3.Dot(wrapped.tangents[i], Vector3.Up())) > 0.95 ? Vector3.Right() : Vector3.Up()
        );
      }
      side.normalize();

      // Smooth pointed taper at both ends so ZERO flat rectangular corners poke outside the silhouette
      const endTaper = Math.pow(Math.sin(u * Math.PI), 0.58);
      const depthWeight = wrapped.depthWeights[i];
      const baseHalfW = (isChop ? 0.34 + depthWeight * 0.96 : 0.16 + depthWeight * 0.72) * tierWidthScale;
      const halfW = Math.max(0.0004, baseHalfW * endTaper * SLASH_CM_TO_WORLD);
      leftPath.push(lifted.add(side.scale(halfW)));
      rightPath.push(lifted.subtract(side.scale(halfW)));
    }

    // Single-sided ribbon + material.backFaceCulling = false -> strictly 6 indices per quad segment!
    const ribbon = MeshBuilder.CreateRibbon(
      `slash_wound_ribbon_${seqNum}`,
      { pathArray: [leftPath, rightPath], sideOrientation: Mesh.FRONTSIDE },
      this.scene
    );
    ribbon.material = getCachedSlashWoundMaterial(this.scene, { isChop, tier, cue });
    ribbon.isPickable = false;
    ribbon.renderingGroupId = 0;

    return {
      mesh: ribbon,
      indicesPerSeg: 6,
      segmentCount: n - 1,
      contourPoints: wrapped.points,
      contourNormals: wrapped.normals,
    };
  }

  private buildSliceRibbon(
    seqNum: number,
    result: SlashSimulationResult,
    zOffset: number
  ): { mesh: Mesh | null; indicesPerSeg: number } {
    const n = result.arcPoints.length;
    if (n < 2) return { mesh: null, indicesPerSeg: 6 };
    const ribbon = MeshBuilder.CreateRibbon(
      `slash_xray_slice_${seqNum}`,
      { pathArray: [result.arcPoints.map((p) => p.clone()), result.bottomPoints.map((p) => p.clone())], sideOrientation: Mesh.DOUBLESIDE },
      this.scene
    );
    const indicesPerSeg = interleaveDoubleSideRibbonIndices(ribbon, n - 1);
    const mat = new StandardMaterial(`slash_xray_slice_mat_${seqNum}`, this.scene);
    mat.diffuseColor = new Color3(0.92, 0.08, 0.16);
    mat.emissiveColor = new Color3(0.68, 0.05, 0.1);
    mat.alpha = 0.58;
    mat.backFaceCulling = false;
    mat.zOffset = zOffset * 0.5;
    ribbon.material = mat;
    ribbon.renderingGroupId = 1;
    return { mesh: ribbon, indicesPerSeg };
  }

  private buildBoneImpactMarkers(seqNum: number, committed: CommittedSlashWound, result: SlashSimulationResult): { mesh: Mesh; stepIndex: number }[] {
    return result.boneImpactPoints.map((imp, i) => {
      const isFrac = imp.tier === 'fracture';
      const marker = MeshBuilder.CreatePolyhedron(`slash_bone_marker_${seqNum}_${i}`, { type: 1, size: isFrac ? 0.0085 : 0.006 }, this.scene);
      const mat = new StandardMaterial(`slash_bone_marker_mat_${seqNum}_${i}`, this.scene);
      mat.emissiveColor = isFrac ? new Color3(1.0, 0.36, 0.14) : new Color3(1.0, 0.85, 0.22);
      mat.diffuseColor = mat.emissiveColor.clone();
      mat.disableLighting = true;
      marker.material = mat;
      marker.position.copyFrom(imp.point);
      marker.renderingGroupId = 1;
      marker.isVisible = false;
      committed.addBoneMarker(marker);
      return { mesh: marker, stepIndex: imp.stepIndex };
    });
  }

  private buildSwingTrailRibbon(seqNum: number, result: SlashSimulationResult) {
    const initPt = result.arcPoints[0].subtract(result.cutDir.scale(0.08));
    const outerPts = Array.from({ length: TRAIL_SAMPLES }, () => initPt.clone());
    const innerPts = Array.from({ length: TRAIL_SAMPLES }, () => initPt.clone());
    const mesh = MeshBuilder.CreateRibbon(`slash_swing_trail_${seqNum}`, { pathArray: [outerPts, innerPts], updatable: true, sideOrientation: Mesh.DOUBLESIDE }, this.scene);
    const mat = new StandardMaterial(`slash_swing_trail_mat_${seqNum}`, this.scene);
    mat.emissiveColor = new Color3(0.95, 0.96, 1.0);
    mat.diffuseColor = new Color3(0.85, 0.9, 1.0);
    mat.disableLighting = true;
    mat.alpha = 0.36;
    mat.backFaceCulling = false;
    mesh.material = mat;
    mesh.renderingGroupId = 1;
    return { mesh, mat, outerPts, innerPts };
  }

  /**
   * Lightweight mobile blood particle systems routed through BloodSimulationSystem's
   * global pool (strictly enforcing max 6 active bleeding ParticleSystems & <= 750 total particles).
   */
  private createBloodSystems(
    woundId: string,
    seqNum: number,
    committed: CommittedSlashWound,
    result: SlashSimulationResult
  ) {
    const dropletTex = this.bloodSystem?.getDropletTexture() ?? getSlashTextureCache(this.scene).bloodDropletTex;
    const castOffEmitterPos = result.arcPoints[0].clone();
    const castOff = new ParticleSystem(`slash_blood_castoff_${seqNum}`, 90, this.scene);
    castOff.particleTexture = dropletTex; castOff.emitter = castOffEmitterPos;
    castOff.minSize = 0.006; castOff.maxSize = 0.015; castOff.minLifeTime = 0.24; castOff.maxLifeTime = 0.52;
    castOff.emitRate = 0; castOff.minEmitPower = 0.72; castOff.maxEmitPower = 1.8;
    castOff.gravity = new Vector3(0, -3.2, 0);
    castOff.color1 = bloodColor4(BLOOD_PRESETS.freshFlow.hex, 0.95, 1.3);
    castOff.color2 = bloodColor4(BLOOD_PRESETS.freshFlow.hex, 0.90, 0.85);
    castOff.colorDead = bloodColor4(BLOOD_PRESETS.woundCore.hex, 0.0);
    castOff.blendMode = ParticleSystem.BLENDMODE_STANDARD;
    castOff.start();
    this.bloodSystem?.registerBleedingParticleSystem(castOff, 90, woundId, 'transient');
    committed.trackParticleSystem(castOff);

    const dripEmitterPos = result.arcPoints[0].clone();
    const woundDrips = new ParticleSystem(`slash_blood_drips_${seqNum}`, 105, this.scene);
    woundDrips.particleTexture = dropletTex; woundDrips.emitter = dripEmitterPos;
    woundDrips.minEmitBox = new Vector3(-0.006, -0.004, -0.006); woundDrips.maxEmitBox = new Vector3(0.006, 0.004, 0.006);
    woundDrips.minSize = 0.0065; woundDrips.maxSize = 0.0155; woundDrips.minLifeTime = 0.72; woundDrips.maxLifeTime = 1.6;
    woundDrips.emitRate = 0; woundDrips.direction1 = new Vector3(-0.08, -0.2, -0.08); woundDrips.direction2 = new Vector3(0.08, -0.04, 0.08);
    woundDrips.minEmitPower = 0.06; woundDrips.maxEmitPower = 0.22; woundDrips.gravity = new Vector3(0, -2.0, 0);
    woundDrips.color1 = bloodColor4(BLOOD_PRESETS.freshFlow.hex, 0.95, 1.3);
    woundDrips.color2 = bloodColor4(BLOOD_PRESETS.freshFlow.hex, 0.90, 0.85);
    woundDrips.colorDead = bloodColor4(BLOOD_PRESETS.woundCore.hex, 0.0);
    woundDrips.blendMode = ParticleSystem.BLENDMODE_STANDARD;
    woundDrips.start();
    this.bloodSystem?.registerBleedingParticleSystem(woundDrips, 105, woundId, 'slash_drip');
    committed.trackParticleSystem(woundDrips);

    let arterialSpurt: ParticleSystem | null = null;
    if (result.hasMajorVesselOrHeartHit) {
      const idx = result.majorVesselStepIndex >= 0 ? result.majorVesselStepIndex : Math.floor(result.arcPoints.length * 0.45);
      const outDir = result.arcNormals[idx].clone().normalize();
      arterialSpurt = new ParticleSystem(`slash_blood_arterial_${seqNum}`, 100, this.scene);
      arterialSpurt.particleTexture = dropletTex;
      arterialSpurt.emitter = result.arcPoints[idx].add(outDir.scale(0.004));
      arterialSpurt.minSize = 0.0055; arterialSpurt.maxSize = 0.014; arterialSpurt.minLifeTime = 0.36; arterialSpurt.maxLifeTime = 0.78;
      arterialSpurt.emitRate = 0;
      arterialSpurt.direction1 = outDir.scale(0.95).add(new Vector3(-0.18, 0.16, -0.18));
      arterialSpurt.direction2 = outDir.scale(1.38).add(new Vector3(0.18, 0.48, 0.18));
      arterialSpurt.minEmitPower = 0.82; arterialSpurt.maxEmitPower = 1.65; arterialSpurt.gravity = new Vector3(0, -3.5, 0);
      arterialSpurt.color1 = bloodColor4(BLOOD_HEX.arterial, 0.95, 1.4);
      arterialSpurt.color2 = bloodColor4(BLOOD_HEX.arterial, 0.90, 0.9);
      arterialSpurt.colorDead = bloodColor4(BLOOD_PRESETS.woundCore.hex, 0.0);
      arterialSpurt.blendMode = ParticleSystem.BLENDMODE_STANDARD;
      arterialSpurt.start();
      this.bloodSystem?.registerBleedingParticleSystem(arterialSpurt, 100, woundId, 'slash_arterial', { isArterial: true });
      committed.trackParticleSystem(arterialSpurt);
    }
    return { castOff, woundDrips, arterialSpurt, dripEmitterPos, castOffEmitterPos };
  }

  private startSlashAnimation(
    committed: CommittedSlashWound,
    zOffsetSlot: number,
    weapon: BuiltSlashWeapon,
    woundRibbon: Mesh | null,
    woundIdxPerSeg: number,
    woundTotalSegs: number,
    wrappedContourPoints: readonly Vector3[],
    wrappedContourNormals: readonly Vector3[],
    sliceRibbon: Mesh | null,
    sliceIdxPerSeg: number,
    boneMarkers: { mesh: Mesh; stepIndex: number }[],
    trail: { mesh: Mesh; mat: StandardMaterial; outerPts: Vector3[]; innerPts: Vector3[] },
    blood: { castOff: ParticleSystem; woundDrips: ParticleSystem; arterialSpurt: ParticleSystem | null; dripEmitterPos: Vector3; castOffEmitterPos: Vector3 },
    severPlan: PendingSeverPlan | null
  ): void {
    const result = committed.result;
    const n = result.arcPoints.length;
    const segCount = n - 1;
    const bladeLenW = result.preset.bladeLengthCm * SLASH_CM_TO_WORLD;
    const stainMax = Math.min(1, 0.55 + (result.maxDepthCm / 8) * 0.45);
    const contactRatio = Math.max(0.25, Math.min(1, result.incisionLengthCm / Math.max(6, result.preset.bladeLengthCm)));

    // --- Deterministic Biomechanical SlicePlan path (all severing slashes: torso, neck, limbs) ---
    if (severPlan && this.dismembermentController) {
      this.callbacks.onBeforeSever?.();
      const severRes = this.dismembermentController.sever({
        weaponId: severPlan.weaponId,
        swingForceN: severPlan.swingForceN,
        planePoint: severPlan.planePoint,
        planeNormal: severPlan.planeNormal,
        slashDirection: severPlan.slashDirection,
        bladePitchRad: severPlan.bladePitchRad,
        cutArcPoints: severPlan.cutArcPoints,
        bypassEligibilityCheck: true,
      });

      if (severRes) {
        if (severRes.severedOrganIds.length > 0) {
          this.traumaRegistry?.appendWoundOrganDamage(committed.woundId, severRes.severedOrganIds);
          if (this.organsRig) {
            this.traumaRegistry?.syncAllOrganHighlights(this.organsRig);
          }
        }
        // Release generic non-sever drip/spurt slots so aorta jet + dual-side cut-plane bleeders have full mobile budget
        committed.disposeParticleSystem(blood.woundDrips);
        if (blood.arterialSpurt) committed.disposeParticleSystem(blood.arterialSpurt);

        const charBounds = this.getCharacterBounds() ?? {
          min: new Vector3(-0.35, 0, -0.2),
          max: new Vector3(0.35, 1.62, 0.2),
        };
        const basePlan = buildSlicePlan({
          zone: severRes.zone,
          subRegion: severRes.subRegion,
          cutPlanePoint: severRes.cutPlanePoint,
          cutPlaneNormal: severRes.cutPlaneNormal,
          slashDirection: severPlan.slashDirection,
          cutDir: result.cutDir,
          arcPoints: result.arcPoints,
          modelBounds: charBounds,
          organsRig: this.organsRig,
        });
        const slicePlan = attachFallPoseLut(basePlan, {
          plan: basePlan,
          initialCom: severRes.severedPartCenterOfMass,
          initialRot: Quaternion.Identity(),
          hullPoints: severRes.hullPoints,
          floorY: severRes.floorY,
          flatRestHeight: severRes.flatRestHeight,
          worldScale: severRes.worldScale,
        });

        // Lock the 3D split & clipped organs strictly intact until blade clears rear exit at t_exit (0.74)
        this.dismembermentController.bindDeterministicSlicePlan(
          severRes.severId,
          slicePlan.fallPoseLut,
          slicePlan.tExit
        );

        const isCore = severRes.zone === 'torso_waist' || severRes.zone === 'neck_head';
        // Lower cut-plane stump blood & arterial jets (muted until t >= t_exit)
        this.callbacks.onSeverExecuted?.({
          woundId: committed.woundId,
          severResult: severRes,
          slashResult: result,
          zOffsetSlot,
        });
        // Upper cut-plane active bleeding emitter parented directly to upper glossy vessel stump (or upper cap)
        const upperEmitter = severRes.severedVesselMesh ?? severRes.severedCapMesh;
        if (upperEmitter) {
          this.bloodSystem?.recordSeveredPartBleed({
            woundId: committed.woundId,
            emitterMesh: upperEmitter,
            localDirection: severRes.cutPlaneNormal.scale(-1),
            isCore,
          });
        }
        // Directional high-pressure arterial jet triggered strictly at t >= t_aorta during Phase 3
        this.bloodSystem?.recordSliceAortaJet({
          woundId: committed.woundId,
          worldPosition: slicePlan.aortaWorldPos,
          direction: slicePlan.aortaJetDir,
          isCore,
        });

        if (this.traumaRegistry && this.organsRig) {
          this.traumaRegistry.syncAllOrganHighlights(this.organsRig);
        }
        this.callbacks.onSlashCommitted?.({
          woundId: committed.woundId,
          result,
          zOffsetSlot,
          severResult: severRes,
          wrappedContourPoints,
          wrappedContourNormals,
        });

        const latestCutMeshes: Mesh[] = [];
        if (woundRibbon) latestCutMeshes.push(woundRibbon);
        const recordedSliceSnapshot: SlashReplaySnapshot = {
          kind: 'slash',
          woundId: committed.woundId,
          weaponId: result.preset.id,
          bladeLengthWorld: bladeLenW,
          bladePitchRad: (result.report.bladePitchDeg * Math.PI) / 180,
          cutDir: slicePlan.sweepForward.clone(),
          startLeadTip: slicePlan.windupStartTip.clone(),
          endFollowTip: slicePlan.followThroughTip.clone(),
          arcPoints: result.arcPoints.map((p) => p.clone()),
          bottomPoints: result.bottomPoints.map((p) => p.clone()),
          tangents: result.tangents.map((t) => t.clone()),
          stainIntensity: stainMax,
          stainContactRatio: contactRatio,
          woundRibbon,
          woundIdxPerSeg,
          woundTotalSegs,
          sliceRibbon: null,
          sliceIdxPerSeg,
          totalSegs: segCount,
          boneMarkers: [],
          latestSlashCutMeshes: latestCutMeshes,
          latestBloodMeshes: this.bloodSystem?.getWoundBloodMeshes(committed.woundId) ?? [],
          severed: true,
          severId: severRes.severId,
          slicePlan,
          phases: SLASH_REPLAY_PHASES,
        };

        const applyTarget = {
          weapon,
          bladeLengthWorld: bladeLenW,
          stainIntensity: stainMax,
          stainContactRatio: contactRatio,
          woundId: committed.woundId,
          severId: severRes.severId,
          woundRibbon,
          woundIdxPerSeg,
          woundTotalSegs,
          katanaPhase: 'cut' as const,
        };

        const pushTrailSlice = (tipPt: Vector3, tan: Vector3) => {
          const spinePt = tipPt
            .subtract(slicePlan.sweepForward.scale(Math.min(0.06, bladeLenW * 0.35)))
            .subtract(tan.scale(0.01));
          for (let i = TRAIL_SAMPLES - 1; i > 0; i--) {
            trail.outerPts[i].copyFrom(trail.outerPts[i - 1]);
            trail.innerPts[i].copyFrom(trail.innerPts[i - 1]);
          }
          trail.outerPts[0].copyFrom(tipPt);
          trail.innerPts[0].copyFrom(spinePt);
          if (!trail.mesh.isDisposed()) {
            MeshBuilder.CreateRibbon(
              trail.mesh.name,
              { pathArray: [trail.outerPts, trail.innerPts], instance: trail.mesh },
              this.scene
            );
          }
        };

        const liveDurSec = 1.35;
        let elapsed = 0;
        let contactEmitted = false;
        let aortaAudioPlayed = false;
        let spineAudioPlayed = false;
        let exitAudioPlayed = false;
        let castOffDisposedSlice = false;
        let completedSlice = false;

        const finishSlice = () => {
          if (completedSlice) return;
          completedSlice = true;
          committed.clearActiveObserver();
          this.applySliceAt(1, slicePlan, applyTarget);
          this.clearSliceFrameState();
          this.callbacks.onLiveProgress?.(1);
          if (!castOffDisposedSlice) {
            castOffDisposedSlice = true;
            blood.castOff.emitRate = 0;
            committed.disposeParticleSystem(blood.castOff);
          }
          committed.disposeTransientSwingVisuals();
          this.callbacks.onKatanaPose?.(null);
          this.bloodSystem?.restoreWoundReplayVisuals(committed.woundId);
          this.isAnimating = false;
          this.callbacks.onAnimationStateChanged?.(false);
          this.emitState();
          if (this.enabled) {
            this.activateReplaySnapshot(recordedSliceSnapshot);
          }
          this.callbacks.onSlashCompleted?.(result.report);
        };

        // Frame 0: strictly intact, blade outside torso bounding box, all blood muted
        this.applySliceAt(0, slicePlan, applyTarget);
        this.callbacks.onLiveProgress?.(0);
        meleeAudioEngine.playSwing(result.preset.id, result.report.swingForceN);

        const sliceObserver = this.scene.onBeforeRenderObservable.add(() => {
          const dt = Math.min(this.scene.getEngine().getDeltaTime() / 1000, 0.05);
          elapsed += dt;
          const t = Math.min(1, elapsed / liveDurSec);
          const sample = this.applySliceAt(t, slicePlan, applyTarget);
          this.callbacks.onLiveProgress?.(t);

          pushTrailSlice(this.sliceFrameState.bladeEdgeWorld, this.sliceFrameState.bladeTangentDir);
          trail.mat.alpha = t < slicePlan.tExit ? 0.34 : 0.34 * Math.max(0, 1 - (t - slicePlan.tExit) / 0.18);

          if (!contactEmitted && t >= slicePlan.tEntry) {
            contactEmitted = true;
            this.callbacks.onSlashContact?.({
              woundId: committed.woundId,
              result,
              willSever: true,
              slashStartT: slicePlan.tEntry,
            });
            meleeAudioEngine.playSlashImpact(
              result.preset.id,
              result.maxDepthCm,
              result.report.swingForceN,
              'none'
            );
          }
          if (!aortaAudioPlayed && sample.hasCrossedAorta) {
            aortaAudioPlayed = true;
            meleeAudioEngine.playArterialSpurt(1.0);
          }
          if (!spineAudioPlayed && sample.isCrossingSpine) {
            spineAudioPlayed = true;
            meleeAudioEngine.playBoneImpact('fracture', result.report.swingForceN);
          }
          if (!exitAudioPlayed && sample.hasClearedExit) {
            exitAudioPlayed = true;
            meleeAudioEngine.playSeverImpact(severRes.zone, severPlan.weaponId);
          }

          // Fine cast-off blood spray emitted strictly along blade tip velocity vector during Phase 2 & 3
          if (!castOffDisposedSlice) {
            if (t >= slicePlan.tEntry && t < slicePlan.tExit) {
              const velDir = this.sliceFrameState.bladeTravelDir;
              blood.castOffEmitterPos.copyFrom(this.sliceFrameState.bladeEdgeWorld);
              blood.castOff.direction1 = velDir.scale(0.9).add(new Vector3(-0.18, 0.04, -0.18));
              blood.castOff.direction2 = velDir.scale(1.6).add(new Vector3(0.18, 0.24, 0.18));
              blood.castOff.emitRate = t >= slicePlan.tDrawEnd ? 115 : 70;
            } else {
              blood.castOff.emitRate = 0;
            }
          }

          if (t >= 1) {
            finishSlice();
          }
        });
        committed.setActiveObserver(sliceObserver, finishSlice);
        return;
      }
    }

    const leadDur = 0.18;
    const cutDur = Math.max(0.34, Math.min(0.66, 0.28 + result.incisionLengthCm * 0.011));
    const followDur = 0.24;
    const trailFadeDur = 0.28;

    let phase: 'lead' | 'cut' | 'follow' | 'post' = 'lead';
    let phaseTime = 0, cutProgress = 0, hitStopRem = 0, lastCheckedStep = -1, trailFade = 0, clock = 0, dripCursor = 0;
    let completionEmitted = false;
    let committedEmitted = false;
    let castOffDisposed = false;
    let postElapsed = 0;
    let severTriggered = false;
    let executedSeverResult: SeverExecutionResult | null = null;

    // Procedural melee audio state & entry bone tier detection
    const boneTierRank: Record<BoneDamageTier, number> = { none: 0, score: 1, kerf: 2, fracture: 3 };
    let entryBoneTier: BoneDamageTier = 'none';
    const entryScanMax = Math.min(result.stepBoneTiers.length - 1, 2);
    for (let s = 0; s <= entryScanMax; s++) {
      const t = result.stepBoneTiers[s];
      if (boneTierRank[t] > boneTierRank[entryBoneTier]) {
        entryBoneTier = t;
      }
    }
    let slashImpactAudioPlayed = false;
    let highestBoneRankPlayed = 0;
    let arterialSpurtAudioPlayed = false;

    const sampleVec = (arr: readonly Vector3[], u01: number): Vector3 => {
      const f = Math.max(0, Math.min(1, u01)) * (n - 1);
      const i0 = Math.floor(f), i1 = Math.min(n - 1, i0 + 1);
      return Vector3.Lerp(arr[i0], arr[i1], f - i0);
    };

    const pushTrail = (tipPt: Vector3, tan: Vector3) => {
      const spinePt = tipPt.subtract(result.cutDir.scale(Math.min(0.06, bladeLenW * 0.35))).subtract(tan.scale(0.01));
      for (let i = TRAIL_SAMPLES - 1; i > 0; i--) {
        trail.outerPts[i].copyFrom(trail.outerPts[i - 1]);
        trail.innerPts[i].copyFrom(trail.innerPts[i - 1]);
      }
      trail.outerPts[0].copyFrom(tipPt); trail.innerPts[0].copyFrom(spinePt);
      if (!trail.mesh.isDisposed()) {
        MeshBuilder.CreateRibbon(trail.mesh.name, { pathArray: [trail.outerPts, trail.innerPts], instance: trail.mesh }, this.scene);
      }
    };

    const triggerSeverIfPlanned = () => {
      if (severTriggered || !severPlan || !this.dismembermentController) return;
      severTriggered = true;

      // Snap subjectRig cleanly to rest pose before 3D mesh splitting so severed parts never fight recoil
      this.callbacks.onBeforeSever?.();

      const severRes = this.dismembermentController.sever({
        weaponId: severPlan.weaponId,
        swingForceN: severPlan.swingForceN,
        planePoint: severPlan.planePoint,
        planeNormal: severPlan.planeNormal,
        slashDirection: severPlan.slashDirection,
        bladePitchRad: severPlan.bladePitchRad,
        cutArcPoints: severPlan.cutArcPoints,
        bypassEligibilityCheck: true,
      });

      if (severRes) {
        executedSeverResult = severRes;
        if (severRes.severedOrganIds.length > 0) {
          this.traumaRegistry?.appendWoundOrganDamage(committed.woundId, severRes.severedOrganIds);
          if (this.organsRig) {
            this.traumaRegistry?.syncAllOrganHighlights(this.organsRig);
          }
        }
        // Hide surface wound ribbon & slice ribbon — the real 3D mesh split & clipped organs replace them cleanly
        if (woundRibbon && !woundRibbon.isDisposed()) {
          woundRibbon.isVisible = false;
        }
        if (sliceRibbon && !sliceRibbon.isDisposed()) {
          sliceRibbon.isVisible = false;
        }
        // Release slash's generic drip/spurt particle slots so stump arterial jets have full budget
        blood.woundDrips.emitRate = 0;
        if (blood.arterialSpurt) blood.arterialSpurt.emitRate = 0;

        meleeAudioEngine.playSeverImpact(severRes.zone, severPlan.weaponId);
        if (!arterialSpurtAudioPlayed) {
          arterialSpurtAudioPlayed = true;
          meleeAudioEngine.playArterialSpurt(1.0);
        }
        this.callbacks.onSeverExecuted?.({
          woundId: committed.woundId,
          severResult: severRes,
          slashResult: result,
          zOffsetSlot,
        });
        // Detached piece keeps bleeding from its own cut face (emitter rides on the falling vessel stump / cap)
        const upperEmitter = severRes.severedVesselMesh ?? severRes.severedCapMesh;
        if (upperEmitter) {
          this.bloodSystem?.recordSeveredPartBleed({
            woundId: committed.woundId,
            emitterMesh: upperEmitter,
            localDirection: severRes.cutPlaneNormal.scale(-1),
            isCore: severRes.zone === 'torso_waist' || severRes.zone === 'neck_head',
          });
        }
      } else if (!slashImpactAudioPlayed) {
        // Fallback: if geometry did not split, run normal impact audio cleanly
        slashImpactAudioPlayed = true;
        highestBoneRankPlayed = boneTierRank[entryBoneTier];
        meleeAudioEngine.playSlashImpact(
          result.preset.id,
          result.maxDepthCm,
          result.report.swingForceN,
          entryBoneTier
        );
      }
    };

    const startLeadTip = result.arcPoints[0].subtract(result.tangents[0].scale(0.08)).subtract(result.cutDir.scale(0.11));
    const endFollowTip = result.arcPoints[n - 1].add(result.tangents[n - 1].scale(0.09)).subtract(result.cutDir.scale(0.13));
    let recordedSnapshot: SlashReplaySnapshot | null = null;
    let replayActivated = false;

    const emitCommittedOnce = () => {
      if (committedEmitted) return;
      committedEmitted = true;
      const latestCutMeshes: Mesh[] = [];
      if (woundRibbon) latestCutMeshes.push(woundRibbon);
      if (sliceRibbon) latestCutMeshes.push(sliceRibbon);
      for (let i = 0; i < boneMarkers.length; i++) {
        latestCutMeshes.push(boneMarkers[i].mesh);
      }
      recordedSnapshot = {
        kind: 'slash',
        woundId: committed.woundId,
        weaponId: result.preset.id,
        bladeLengthWorld: bladeLenW,
        bladePitchRad: (result.report.bladePitchDeg * Math.PI) / 180,
        cutDir: result.cutDir.clone(),
        startLeadTip: startLeadTip.clone(),
        endFollowTip: endFollowTip.clone(),
        arcPoints: result.arcPoints.map((p) => p.clone()),
        bottomPoints: result.bottomPoints.map((p) => p.clone()),
        tangents: result.tangents.map((t) => t.clone()),
        stainIntensity: stainMax,
        stainContactRatio: contactRatio,
        woundRibbon,
        woundIdxPerSeg,
        woundTotalSegs,
        sliceRibbon,
        sliceIdxPerSeg,
        totalSegs: segCount,
        boneMarkers,
        latestSlashCutMeshes: latestCutMeshes,
        latestBloodMeshes: [],
        severed: Boolean(executedSeverResult),
        severId: executedSeverResult ? executedSeverResult.severId : null,
        slicePlan: null,
        phases: SLASH_REPLAY_PHASES,
      };
      if (this.traumaRegistry && this.organsRig) {
        this.traumaRegistry.syncAllOrganHighlights(this.organsRig);
      } else if (this.organsRig) {
        for (const s of result.report.damagedStructures) {
          if (s.organId) this.organsRig.setOrganDamageState(s.organId, s.worstBoneDamageTier === 'fracture' ? 'fragment' : 'direct');
        }
      }
      this.callbacks.onSlashCommitted?.({
        woundId: committed.woundId,
        result,
        zOffsetSlot,
        severResult: executedSeverResult,
        wrappedContourPoints,
        wrappedContourNormals,
      });
      recordedSnapshot.latestBloodMeshes = this.bloodSystem?.getWoundBloodMeshes(committed.woundId) ?? [];
    };

    const finalize = () => {
      triggerSeverIfPlanned();
      if (!executedSeverResult) {
        if (woundRibbon && !woundRibbon.isDisposed() && woundRibbon.subMeshes.length > 0) {
          woundRibbon.subMeshes[0].indexCount = woundTotalSegs * woundIdxPerSeg;
        }
        if (sliceRibbon && !sliceRibbon.isDisposed() && sliceRibbon.subMeshes.length > 0) {
          sliceRibbon.subMeshes[0].indexCount = segCount * sliceIdxPerSeg;
          sliceRibbon.isVisible = this.xrayEnabled;
        }
      }
      for (const bm of boneMarkers) {
        if (!bm.mesh.isDisposed()) {
          const meta = bm.mesh.metadata as { isSlashVisual: boolean; revealed?: boolean };
          meta.revealed = true;
          bm.mesh.isVisible = !executedSeverResult && this.xrayEnabled;
        }
      }
      emitCommittedOnce();
      this.callbacks.onLiveProgress?.(1);
      if (!castOffDisposed) {
        castOffDisposed = true;
        committed.disposeParticleSystem(blood.castOff);
      }
      committed.disposeTransientSwingVisuals();
      this.callbacks.onKatanaPose?.(null);
      this.isAnimating = false;
      this.callbacks.onAnimationStateChanged?.(false);
      this.emitState();
      if (this.enabled && !replayActivated && recordedSnapshot) {
        replayActivated = true;
        this.activateReplaySnapshot(recordedSnapshot);
      }
      if (!completionEmitted) {
        completionEmitted = true;
        this.callbacks.onSlashCompleted?.(result.report);
      }
      // Keep persistent drip/arterial emitter position updating cleanly in background for non-sever wounds
      if (!executedSeverResult) {
        this.attachPersistentBloodObserver(committed, blood);
      } else {
        committed.disposeParticleSystem(blood.woundDrips);
        if (blood.arterialSpurt) committed.disposeParticleSystem(blood.arterialSpurt);
      }
    };

    alignSlashWeaponHiltAnchored(weapon.root, startLeadTip, result.cutDir, result.tangents[0], bladeLenW);
    if (this.externalKatanaEnabled) {
      this.callbacks.onKatanaPose?.({
        phase: 'lead',
        contactPoint: startLeadTip,
        cutDir: result.cutDir,
        tangent: result.tangents[0],
        arcSwingAngleRad: 0.34,
        visible: true,
      });
    }
    this.callbacks.onLiveProgress?.(0);

    // Weapon-specific swing whoosh right as the slash motion begins
    meleeAudioEngine.playSwing(result.preset.id, result.report.swingForceN);

    const observer = this.scene.onBeforeRenderObservable.add(() => {
      const dt = Math.min(this.scene.getEngine().getDeltaTime() / 1000, 0.05);
      clock += dt;

      if (cutProgress > 0.05 && !executedSeverResult) {
        const revealedMax = Math.max(0, Math.min(n - 1, Math.floor(cutProgress * (n - 1))));
        dripCursor = (dripCursor + 1) % (revealedMax + 1);
        blood.dripEmitterPos.copyFrom(result.arcPoints[dripCursor].add(result.arcNormals[dripCursor].scale(0.003)));
        const dripScale = Math.min(1, result.maxDepthCm / 7);
        blood.woundDrips.emitRate = phase === 'post' ? 22 + dripScale * 28 : 34 + dripScale * 36;

        if (blood.arterialSpurt) {
          const spurtStep = result.majorVesselStepIndex >= 0 ? result.majorVesselStepIndex : Math.floor(n * 0.45);
          if (revealedMax >= spurtStep) {
            if (!arterialSpurtAudioPlayed) {
              arterialSpurtAudioPlayed = true;
              meleeAudioEngine.playArterialSpurt(0.8);
            }
            const beat = (clock * 1.35) % 1;
            blood.arterialSpurt.emitRate = Math.round((beat < 0.25 ? Math.sin((beat / 0.25) * Math.PI) : 0.08) * 155);
          }
        }
      }

      if (phase === 'lead') {
        phaseTime += dt;
        const u = Math.min(1, phaseTime / leadDur);
        const tip = Vector3.Lerp(startLeadTip, result.bottomPoints[0], u * u);
        alignSlashWeaponHiltAnchored(weapon.root, tip, result.cutDir, result.tangents[0], bladeLenW);
        if (this.externalKatanaEnabled) {
          this.callbacks.onKatanaPose?.({
            phase: 'lead',
            contactPoint: tip,
            cutDir: result.cutDir,
            tangent: result.tangents[0],
            arcSwingAngleRad: 0.34 - 0.16 * (u * u),
            visible: true,
          });
        }
        pushTrail(tip, result.tangents[0]);
        if (u >= 1) {
          phase = 'cut';
          phaseTime = 0;
          this.callbacks.onSlashContact?.({
            woundId: committed.woundId,
            result,
            willSever: Boolean(severPlan),
            slashStartT: 0.25,
          });
          this.callbacks.onLiveProgress?.(0.25);
          // For normal non-sever cuts, play slash impact immediately at blade entry; sever cuts trigger playSeverImpact at cleave
          if (!severPlan && !slashImpactAudioPlayed) {
            slashImpactAudioPlayed = true;
            highestBoneRankPlayed = boneTierRank[entryBoneTier];
            meleeAudioEngine.playSlashImpact(
              result.preset.id,
              result.maxDepthCm,
              result.report.swingForceN,
              entryBoneTier
            );
          }
        } else {
          this.callbacks.onLiveProgress?.(u * 0.25);
        }
        return;
      }

      if (phase === 'cut') {
        if (hitStopRem > 0) {
          hitStopRem = Math.max(0, hitStopRem - dt);
          const jitter = Math.sin(clock * 360) * 0.0026 * (hitStopRem / 0.05);
          const jitterTip = sampleVec(result.bottomPoints, cutProgress);
          const jitterTan = sampleVec(result.tangents, cutProgress).normalize();
          alignSlashWeaponHiltAnchored(weapon.root, jitterTip, result.cutDir, jitterTan, bladeLenW, jitter);
          if (this.externalKatanaEnabled) {
            this.callbacks.onKatanaPose?.({
              phase: 'cut',
              contactPoint: jitterTip,
              cutDir: result.cutDir,
              tangent: jitterTan,
              arcSwingAngleRad: 0.18 * (1 - 2 * cutProgress),
              lateralJitterWorld: jitter,
              visible: true,
            });
          }
          return;
        }
        phaseTime += dt;
        cutProgress = Math.min(1, phaseTime / cutDur);

        // Trigger biomechanical 3D dismemberment right as the blade cleaves across the center of the limb/torso
        if (severPlan && !severTriggered && cutProgress >= SEVER_CUT_PROGRESS) {
          triggerSeverIfPlanned();
          if (executedSeverResult) {
            hitStopRem = 0.045;
          }
        }

        this.callbacks.onLiveProgress?.(0.25 + cutProgress * 0.5);

        const curStep = Math.min(n - 1, Math.floor(cutProgress * (n - 1)));
        for (let s = lastCheckedStep + 1; s <= curStep; s++) {
          const tier = result.stepBoneTiers[s];
          if (!severPlan && tier !== 'none' && boneTierRank[tier] > highestBoneRankPlayed) {
            highestBoneRankPlayed = boneTierRank[tier];
            meleeAudioEngine.playBoneImpact(tier, result.report.swingForceN);
          }
          if (!severPlan && (tier === 'kerf' || tier === 'fracture')) { hitStopRem = 0.05; break; }
        }
        lastCheckedStep = curStep;

        if (!executedSeverResult) {
          const revealedWoundSegs = Math.max(
            0,
            Math.min(woundTotalSegs, Math.ceil(cutProgress * woundTotalSegs))
          );
          const revealedSliceSegs = Math.max(0, Math.min(segCount, Math.ceil(cutProgress * segCount)));
          if (woundRibbon && !woundRibbon.isDisposed() && woundRibbon.subMeshes.length > 0) {
            woundRibbon.subMeshes[0].indexCount = revealedWoundSegs * woundIdxPerSeg;
          }
          if (sliceRibbon && !sliceRibbon.isDisposed() && sliceRibbon.subMeshes.length > 0) {
            sliceRibbon.subMeshes[0].indexCount = revealedSliceSegs * sliceIdxPerSeg;
          }

          for (const bm of boneMarkers) {
            if (bm.stepIndex <= curStep && !bm.mesh.isDisposed()) {
              const meta = bm.mesh.metadata as { isSlashVisual: boolean; revealed?: boolean };
              if (!meta.revealed) { meta.revealed = true; bm.mesh.isVisible = this.xrayEnabled; }
            }
          }
        }
        if (cutProgress >= 0.02) {
          weapon.applyBloodStain(stainMax * Math.min(1, cutProgress * 1.45), contactRatio);
        }

        const tip = sampleVec(result.bottomPoints, cutProgress);
        const skinPt = sampleVec(result.arcPoints, cutProgress);
        const norm = sampleVec(result.arcNormals, cutProgress).normalize();
        const tan = sampleVec(result.tangents, cutProgress).normalize();
        alignSlashWeaponHiltAnchored(weapon.root, tip, result.cutDir, tan, bladeLenW);
        if (this.externalKatanaEnabled) {
          this.callbacks.onKatanaPose?.({
            phase: 'cut',
            contactPoint: tip,
            cutDir: result.cutDir,
            tangent: tan,
            arcSwingAngleRad: 0.18 * (1 - 2 * cutProgress),
            visible: true,
          });
        }
        pushTrail(tip, tan);

        blood.castOffEmitterPos.copyFrom(skinPt.add(norm.scale(0.004)));
        blood.castOff.direction1 = tan.scale(0.85).add(norm.scale(0.45)).add(new Vector3(-0.15, 0.05, -0.15));
        blood.castOff.direction2 = tan.scale(1.25).add(norm.scale(0.85)).add(new Vector3(0.15, 0.25, 0.15));
        blood.castOff.emitRate = (executedSeverResult ? 150 : 95) + Math.min(65, result.maxDepthCm * 6);

        if (cutProgress >= 1) {
          triggerSeverIfPlanned();
          blood.castOff.emitRate = 0;
          emitCommittedOnce();
          phase = 'follow'; phaseTime = 0;
        }
        return;
      }

      if (phase === 'follow') {
        phaseTime += dt;
        const u = Math.min(1, phaseTime / followDur);
        const tip = Vector3.Lerp(result.bottomPoints[n - 1], endFollowTip, 1 - Math.pow(1 - u, 2.2));
        alignSlashWeaponHiltAnchored(weapon.root, tip, result.cutDir, result.tangents[n - 1], bladeLenW);
        if (this.externalKatanaEnabled) {
          this.callbacks.onKatanaPose?.({
            phase: 'follow',
            contactPoint: tip,
            cutDir: result.cutDir,
            tangent: result.tangents[n - 1],
            arcSwingAngleRad: -0.18 - 0.26 * u,
            visible: true,
          });
        }
        pushTrail(tip, result.tangents[n - 1]);
        trail.mat.alpha = 0.36 * (1 - u * 0.5);
        this.callbacks.onLiveProgress?.(0.75 + u * 0.25);
        if (u >= 1) {
          phase = 'post';
          this.callbacks.onKatanaPose?.(null);
          if (!completionEmitted) {
            completionEmitted = true;
            this.isAnimating = false;
            this.callbacks.onAnimationStateChanged?.(false);
            this.emitState();
            if (this.enabled && !replayActivated && recordedSnapshot) {
              replayActivated = true;
              this.activateReplaySnapshot(recordedSnapshot);
            }
            this.callbacks.onSlashCompleted?.(result.report);
          }
        }
        return;
      }

      postElapsed += dt;
      if (trailFade < trailFadeDur) {
        trailFade += dt;
        const f = Math.min(1, trailFade / trailFadeDur);
        trail.mat.alpha = 0.18 * (1 - f);
      }
      if (postElapsed >= 1.25) {
        // Release transient cast-off particle slot & swinging weapon while keeping committed wound + drips!
        committed.clearActiveObserver();
        if (!castOffDisposed) {
          castOffDisposed = true;
          committed.disposeParticleSystem(blood.castOff);
        }
        committed.disposeTransientSwingVisuals();
        this.callbacks.onKatanaPose?.(null);
        if (!executedSeverResult) {
          this.attachPersistentBloodObserver(committed, blood);
        } else {
          committed.disposeParticleSystem(blood.woundDrips);
          if (blood.arterialSpurt) committed.disposeParticleSystem(blood.arterialSpurt);
        }
      }
    });
    committed.setActiveObserver(observer, finalize);
  }

  /** Maintains lightweight drip cursor & arterial beat modulation for a committed slash wound */
  private attachPersistentBloodObserver(
    committed: CommittedSlashWound,
    blood: { woundDrips: ParticleSystem; arterialSpurt: ParticleSystem | null; dripEmitterPos: Vector3 }
  ): void {
    const result = committed.result;
    const n = result.arcPoints.length;
    const dripScale = Math.min(1, result.maxDepthCm / 7);
    let dripCursor = 0;
    let clock = 0;

    const obs = this.scene.onBeforeRenderObservable.add(() => {
      if (this.replaySnapshot?.woundId === committed.woundId && this.replayProgress < 0.28) {
        blood.woundDrips.emitRate = 0;
        if (blood.arterialSpurt) blood.arterialSpurt.emitRate = 0;
        return;
      }
      const dt = Math.min(this.scene.getEngine().getDeltaTime() / 1000, 0.05);
      clock += dt;
      dripCursor = (dripCursor + 1) % n;
      const pt = result.arcPoints[dripCursor];
      const nm = result.arcNormals[dripCursor];
      blood.dripEmitterPos.set(pt.x + nm.x * 0.003, pt.y + nm.y * 0.003, pt.z + nm.z * 0.003);
      blood.woundDrips.emitRate = 22 + dripScale * 26;
      if (blood.arterialSpurt) {
        const beat = (clock * 1.35) % 1;
        blood.arterialSpurt.emitRate = Math.round((beat < 0.25 ? Math.sin((beat / 0.25) * Math.PI) : 0.08) * 150);
      }
    });
    committed.setActiveObserver(obs, null);
  }
}
