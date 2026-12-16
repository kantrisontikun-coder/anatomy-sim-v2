import {
  AbstractMesh,
  Camera,
  Color3,
  GlowLayer,
  Matrix,
  Mesh,
  MeshBuilder,
  type PickingInfo,
  PointLight,
  Ray,
  Scene,
  StandardMaterial,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import {
  buildShotReport,
  classifyBodyZone,
  ORGAN_MEDICAL_DATA,
} from '../data/medicalData';
import { computeBallisticsAtDistance } from '../data/weapons';
import { FirearmWoundVisuals, type SkinSurfaceTarget } from '../firearmExitWoundVisuals';
import type {
  BoneFragmentResult,
  GraphicsQualityMode,
  OrganHitRecord,
  OrganId,
  ProjectileResult,
  ReplayScrubberState,
  ShotReport,
  SlowMoSpeed,
  Vec3Config,
  WeaponSpec,
} from '../types';
import { resolveOrganIdAtWorldPoint } from './embeddedOrganMapper';
import type { BuiltOrgansRig } from './organBuilder';
import type { CommittedOrganDamage, TraumaRegistry } from './traumaRegistry';
import { isOpaqueGarmentHit, multiPickFlesh, pickFirstFlesh } from './meshClassifier';
import {
  LOOSE_ACCESSORY_NAME_RE,
  isLooseAccessoryMesh,
  isValidBodyHitMesh,
  measureDecalFootprintRadius,
  normalizeDecalScaleFactor,
} from './decalWorldSize';
import {
  buildGunKillCamTargets,
  type GunShotTimeline,
  type KillCamAmmoCategory,
  type KillCamWoundTarget,
} from './killCamTargets';
import {
  BULLET_EXIT_T,
  BULLET_IMPACT_T,
  BulletDeformationRig,
  createBulletKinematics,
  resolveAmmoCategory,
  sampleBulletKinematics,
  sampleBulletState,
  type BulletKinematics,
} from './bulletDeformation';
import { computeOuterShellAlpha } from './stabDecalLayers';
import { computeGravityDecalAngle, FabricWickStain, rivuletPreset, SurfaceBloodFlow } from './clothBloodFlow';
import { BULLET_XRAY_OFF_GROUP, ProjectileVisualAssets } from './projectileVisuals';

/** Render order for gun cloth soak layers: after X-Ray faded shells (100/110) and stab stains (<= 220) */
const GUN_CLOTH_ALPHA_INDEX = { soak: 232, flow: 234 } as const;

const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);
const smooth01 = (v: number): number => {
  const x = clamp01(v);
  return x * x * (3 - 2 * x);
};

/** Deterministic hash -> [0, 1) (same shot / pellet / slot always yields the same value) */
function hash01(a: number, b: number, c: number): number {
  const x = Math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.5453;
  return x - Math.floor(x);
}

interface ShellMeta {
  isCharacterMesh?: boolean;
  meshClass?: string;
  category?: string;
  userHidden?: boolean;
  isBloodVisual?: boolean;
  isWoundDecal?: boolean;
}

/** Outer character shell (clothing / mixed / flesh, no hair/eyes) - identical to the stab garment-shell rule */
function isOuterShellMesh(m: AbstractMesh): boolean {
  if (!m.isEnabled() || !m.isVisible || m.getTotalVertices() <= 0) return false;
  const meta = (m.metadata ?? {}) as ShellMeta;
  if (!meta.isCharacterMesh || meta.userHidden || meta.isBloodVisual || meta.isWoundDecal) return false;
  if (meta.category === 'hair' || /hair|eye/i.test(m.name)) return false;
  return meta.meshClass === 'clothing' || meta.meshClass === 'mixed' || meta.meshClass === 'flesh';
}

/** Loose accessories / VFX that must never count as an exit surface (belts, straps, ribbons, pendants, ...) */
const LOOSE_ACCESSORY_RE = LOOSE_ACCESSORY_NAME_RE;

/**
 * Exit-solver shell: solid outer body meshes (`isCharacterBody`) AND clothing-only garment shells
 * (`isOuterShellMesh`, same rule as the Qingxiao / Zhezhi garment-shell entry). Strictly excludes hair, loose
 * accessories, VFX, internal organs and bones.
 */
function isExitShellMesh(m: AbstractMesh): boolean {
  if (!m.isEnabled() || !m.isVisible || m.getTotalVertices() <= 0) return false;
  const meta = (m.metadata ?? {}) as ShellMeta & {
    isCharacterBody?: boolean;
    isOrgan?: boolean;
    isSkeleton?: boolean;
    organId?: string;
  };
  if (meta.isOrgan || meta.isSkeleton || meta.organId || meta.isBloodVisual || meta.isWoundDecal || meta.userHidden) {
    return false;
  }
  if (meta.category === 'hair' || meta.category === 'accessory' || LOOSE_ACCESSORY_RE.test(m.name)) return false;
  return Boolean(meta.isCharacterBody) || isOuterShellMesh(m);
}

/** Slab ray/AABB test -> far distance along `dir` (from `origin`) or null when missed / behind `minT` */
function rayAabbFarT(origin: Vector3, dir: Vector3, min: Vector3, max: Vector3, minT: number): number | null {
  let tNear = -Infinity;
  let tFar = Infinity;
  const o = [origin.x, origin.y, origin.z];
  const d = [dir.x, dir.y, dir.z];
  const lo = [min.x, min.y, min.z];
  const hi = [max.x, max.y, max.z];
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-9) {
      if (o[i] < lo[i] || o[i] > hi[i]) return null;
      continue;
    }
    let t1 = (lo[i] - o[i]) / d[i];
    let t2 = (hi[i] - o[i]) / d[i];
    if (t1 > t2) [t1, t2] = [t2, t1];
    tNear = Math.max(tNear, t1);
    tFar = Math.min(tFar, t2);
    if (tNear > tFar) return null;
  }
  return tFar > minT ? tFar : null;
}

/** Exit-solver tuning (metres) */
const EXIT_DEDUP_EPS = 0.004; // merge forward/reverse hits of the same surface (~0.4 cm)
const EXIT_MIN_THICKNESS = 0.006; // thinnest pierced volume still treated as a real exit (~0.6 cm)
const EXIT_GARMENT_HUG = 0.025; // clothing layer hugging the exit skin is crossed together with it
const EXIT_MAX_THICKNESS = 0.42; // single contiguous body segment can never be thicker than this

interface BodyExitSolution {
  dExit: number;
  point: Vector3;
  normal: Vector3;
}

interface PiercedMeshRef {
  mesh: AbstractMesh;
  subMeshId: number;
}

const SPEED_DURATIONS_SEC: Record<SlowMoSpeed, number> = {
  normal: 0.4,
  slow: 2.0,
  ultra: 4.0,
};

interface SprayDroplet {
  mesh: Mesh;
  dir: Vector3;
  speed: number;
  h: number;
}

interface BoneFragmentVisual {
  origin: Vector3;
  end: Vector3;
  dir: Vector3;
  length: number;
  shardMesh: Mesh;
  trailMesh: Mesh;
}

interface PinItem {
  el: HTMLDivElement;
  worldPos: Vector3;
  appearAtU: number;
}

interface AnimatedPelletVisual {
  muzzleOrigin: Vector3;
  entry: Vector3;
  deflectionPoint: Vector3 | null;
  deflectFrac: number;
  end: Vector3;
  exitOut: Vector3;
  airDir: Vector3;
  tissueDir: Vector3;
  seg2Dir: Vector3;
  seg1Length: number;
  seg2Length: number;
  channelLength: number;
  isThroughAndThrough: boolean;
  isRetained: boolean;
  isRifle: boolean;
  isJhp: boolean;
  isShotgun: boolean;
  bulletRoot: TransformNode;
  bulletCore: Mesh;
  jhpPetals: Mesh[];
  haloMesh: Mesh | null;
  seeThroughBulletMesh: Mesh | null;
  seeThroughPathMesh: Mesh | null;
  seeThroughPathMesh2: Mesh | null;
  caliberRadius: number;
  bulletLength: number;
  overviewScaleCap: number;
  machPeakAlpha: number;
  exitTravelDist: number;
  hasSubcutaneousBullet: boolean;
  airTracerMesh: Mesh;
  channelMesh: Mesh;
  channelMesh2: Mesh | null;
  /** Timeline wants the channel shown; actual visibility = wanted && X-Ray (internal = X-Ray only) */
  channelShown: boolean;
  channel2Shown: boolean;
  postExitTailMesh: Mesh | null;
  entryMarker: TransformNode;
  exitMarker: TransformNode | null;
  tempCavityMesh: Mesh | null;
  tempCavityTargetRadius: number;
  tempCavityHalfLen: number;
  sprayDroplets: SprayDroplet[];
  boneShards: BoneFragmentVisual[];
  snowstormMeshes: Mesh[];
  machConeMesh: Mesh | null;
  entryRippleMesh: Mesh | null;
  exitTentMesh: Mesh | null;
  yawStartFrac: number;
  organHits: OrganHitRecord[];
  /** Organ-driven bleed severity 0..1 (scales exit mist + cloth soak) */
  bleedSeverity: number;
  /** Soaked-cloth decals (parented to the garment mesh via localMode -> disposed explicitly) */
  clothSoaks: ClothSoakVisual[];
  /** Surface-hugging gravity blood streams running down dress -> skirt -> legs (body-attached) */
  clothFlows: SurfaceBloodFlow[];
  /** Wet crimson smear shell over the bullet nose (child of bulletCore), shown once the exit is breached */
  tipSmearMesh: Mesh | null;
  /** High-speed directional exit mist trailing the bullet along the exit vector */
  exitMist: ExitMistDroplet[];
  exitMistCone: Mesh | null;
  pelletIndex: number;
  /** Frozen path used by both the bullet mesh placement and the Kill-Cam bullet sampler (zero drift) */
  kinematics: BulletKinematics;
  /** Deterministic spin / deformation / fragmentation (null for secondary shotgun pellets) */
  deformRig: BulletDeformationRig | null;
}

interface ClothSoakVisual {
  mesh: Mesh;
  /** Fabric-wick stain: own canvas + wet PBR, radial wicking = threshold repaint over u (never mesh scaling) */
  stain: FabricWickStain;
  startU: number;
  endU: number;
}

interface ExitMistDroplet {
  mesh: Mesh;
  dir: Vector3;
  /** fraction of the bullet's post-exit travel this droplet reaches (lags behind the bullet) */
  reach: number;
  drop: number;
  baseScale: number;
}

interface ShotVisualRecord {
  shotNumber: number;
  root: TransformNode;
  bodyRoot: TransformNode;
  pellets: AnimatedPelletVisual[];
  pins: PinItem[];
  progress: number; // 0..1
  duration: number;
  playing: boolean;
  ammo: KillCamAmmoCategory;
  /** Tracked projectile (center pellet for shotgun spreads) */
  primaryPellet: AnimatedPelletVisual | null;
  /** Per-shot occluded X-Ray-OFF heat-silhouette materials (disposed with the shot) */
  matSeeThroughBullet: StandardMaterial;
  matSeeThroughPath: StandardMaterial;
}

function toVec3Config(v: Vector3): Vec3Config {
  return {
    x: Math.round(v.x * 10000) / 10000,
    y: Math.round(v.y * 10000) / 10000,
    z: Math.round(v.z * 10000) / 10000,
  };
}

function distancePointToAabb(p: Vector3, min: Vector3, max: Vector3): number {
  const dx = Math.max(min.x - p.x, 0, p.x - max.x);
  const dy = Math.max(min.y - p.y, 0, p.y - max.y);
  const dz = Math.max(min.z - p.z, 0, p.z - max.z);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** Aligns a TransformNode's +Y axis along a unit vector direction */
function alignUpAxis(node: TransformNode, targetDir: Vector3): void {
  const dir = targetDir.clone().normalize();
  const up = Vector3.Up();
  const dot = Vector3.Dot(up, dir);
  if (dot > 0.9995) {
    node.rotationQuaternion = null;
    node.rotation.set(0, 0, 0);
    return;
  }
  if (dot < -0.9995) {
    node.rotationQuaternion = null;
    node.rotation.set(Math.PI, 0, 0);
    return;
  }
  const axis = Vector3.Cross(up, dir).normalize();
  const angle = Math.acos(Math.max(-1, Math.min(1, dot)));
  node.rotationQuaternion = null;
  node.rotation.set(0, 0, 0);
  node.rotate(axis, angle);
}

export interface BallisticsEngineHooks {
  onPenetrationAutoXRay?: (progress01: number) => void;
  onScrubberStateChanged?: (state: ReplayScrubberState) => void;
}

export class BallisticsEngine {
  private readonly scene: Scene;
  private organsRig: BuiltOrgansRig;
  private readonly hooks: BallisticsEngineHooks;
  private readonly traumaRegistry: TraumaRegistry | null;
  private readonly shotsRoot: TransformNode;
  private readonly bodyShotsRoot: TransformNode;
  private readonly muzzleFlashLight: PointLight;
  private readonly pinsOverlayEl: HTMLDivElement;

  private readonly shotVisuals: ShotVisualRecord[] = [];
  /** Forensic entry/exit/retained wound renderer (replaces the legacy symmetric star exit decal) */
  private readonly woundVisuals: FirearmWoundVisuals;
  private readonly projectileAssets: ProjectileVisualAssets;
  private readonly shotHistory: ShotReport[] = [];
  private shotCounter = 0;
  private slowMoSpeed: SlowMoSpeed = 'slow'; // Default 2.0s Slow-Mo so users see every phase clearly
  private graphicsMode: GraphicsQualityMode = 'high';
  private pinsVisible = true;
  private flashTimer = 0;
  private autoXRayTriggeredForLatest = false;
  private xrayEnabled = false;
  private xrayInteriorFactor = 0;
  private xrayGhostFactor = 1;
  private readonly scratchLerpPos = new Vector3();

  // Shared materials (NEVER disposed on clearAllShots!)
  private readonly matChannel: StandardMaterial;
  private readonly matTempCavity: StandardMaterial;
  private readonly matBoneShard: StandardMaterial;
  private readonly matBoneTrail: StandardMaterial;
  private readonly matLeadSnowstorm: StandardMaterial;
  private readonly matSkinRipple: StandardMaterial;
  private readonly matSkinTent: StandardMaterial;
  private readonly matTipSmear: StandardMaterial;
  /** X-Ray outer-shell (cloth) opacity multiplier applied to the cloth soak / drip materials */
  private clothShellAlpha = 1;
  /** Garment-shell entry mesh per pellet index for the shot being traced (clothing-only torsos) */
  private readonly shellEntryMeshes = new Map<number, AbstractMesh>();
  /** Underlying body-skin entry hit per pellet (always resolved via pass-through multi-pick when skin exists) */
  private readonly skinEntryHits = new Map<number, SkinSurfaceTarget>();

  constructor(
    scene: Scene,
    organsRig: BuiltOrgansRig,
    _glowLayer: GlowLayer,
    hooks: BallisticsEngineHooks = {},
    subjectRig?: TransformNode,
    traumaRegistry: TraumaRegistry | null = null
  ) {
    this.scene = scene;
    this.organsRig = organsRig;
    this.hooks = hooks;
    this.traumaRegistry = traumaRegistry;

    // Preserve scene depth buffer into BULLET_XRAY_OFF_GROUP so occluded heat silhouettes pass Constants.GREATER
    this.scene.setRenderingAutoClearDepthStencil(BULLET_XRAY_OFF_GROUP, false, false, false);
    this.projectileAssets = new ProjectileVisualAssets(scene);

    // World-space shot root (air trails, bullet flight, airborne spatter)
    this.shotsRoot = new TransformNode('ballistics_shots_root', scene);
    // Body-attached shot root parented to subjectRig so decals/channels/retained bullets lock 100% to recoil!
    this.bodyShotsRoot = new TransformNode('ballistics_body_shots_root', scene);
    if (subjectRig) {
      this.bodyShotsRoot.parent = subjectRig;
    }

    // Retina HTML overlay container for [เข้า] / [ออก] / [ฝังใน] pins
    const existingOverlay = document.getElementById('ballistics-pins-overlay');
    if (existingOverlay) existingOverlay.remove();
    this.pinsOverlayEl = document.createElement('div');
    this.pinsOverlayEl.id = 'ballistics-pins-overlay';
    this.pinsOverlayEl.className = 'ballistics-pins-overlay';
    (document.getElementById('app') || document.body).appendChild(this.pinsOverlayEl);

    this.muzzleFlashLight = new PointLight('ballistics_muzzle_flash', new Vector3(0, 1.2, 1.5), scene);
    this.muzzleFlashLight.diffuse = new Color3(1.0, 0.78, 0.42);
    this.muzzleFlashLight.intensity = 0;
    this.muzzleFlashLight.range = 4.2;

    // Crisp semi-translucent wound channel (X-Ray only; zero scene-wide glowLayer)
    this.matChannel = new StandardMaterial('mat_ballistics_channel', scene);
    this.matChannel.diffuseColor = new Color3(0.72, 0.08, 0.14);
    this.matChannel.emissiveColor = new Color3(0.32, 0.03, 0.06);
    this.matChannel.specularColor = new Color3(0.6, 0.25, 0.25);
    this.matChannel.alpha = 0;
    this.matChannel.backFaceCulling = false;

    this.woundVisuals = new FirearmWoundVisuals(scene);

    this.matTempCavity = new StandardMaterial('mat_ballistics_temp_cavity', scene);
    this.matTempCavity.diffuseColor = new Color3(0.98, 0.62, 0.18);
    this.matTempCavity.emissiveColor = new Color3(0.62, 0.34, 0.06);
    this.matTempCavity.alpha = 0;
    this.matTempCavity.backFaceCulling = false;
    this.matTempCavity.disableDepthWrite = true;

    this.matBoneShard = new StandardMaterial('mat_ballistics_bone_shard', scene);
    this.matBoneShard.diffuseColor = new Color3(0.96, 0.93, 0.84);
    this.matBoneShard.emissiveColor = new Color3(0.65, 0.6, 0.46);
    this.matBoneShard.specularColor = new Color3(1, 1, 0.95);

    this.matBoneTrail = new StandardMaterial('mat_ballistics_bone_trail', scene);
    this.matBoneTrail.emissiveColor = new Color3(0.95, 0.86, 0.68);
    this.matBoneTrail.diffuseColor = new Color3(0.95, 0.86, 0.68);
    this.matBoneTrail.alpha = 0.58;
    this.matBoneTrail.disableLighting = true;

    this.matLeadSnowstorm = new StandardMaterial('mat_ballistics_snowstorm', scene);
    this.matLeadSnowstorm.diffuseColor = new Color3(0.86, 0.88, 0.94);
    this.matLeadSnowstorm.emissiveColor = new Color3(0.75, 0.78, 0.88);
    this.matLeadSnowstorm.disableLighting = true;

    // Phase 4: Slow-Mo Skin Kinetic Ripple & Exit Skin Tenting materials
    this.matSkinRipple = new StandardMaterial('mat_ballistics_skin_ripple', scene);
    this.matSkinRipple.emissiveColor = new Color3(1.0, 0.62, 0.48);
    this.matSkinRipple.diffuseColor = new Color3(1.0, 0.62, 0.48);
    this.matSkinRipple.alpha = 0.22;
    this.matSkinRipple.disableLighting = true;
    this.matSkinRipple.disableDepthWrite = true;

    this.matSkinTent = new StandardMaterial('mat_ballistics_skin_tent', scene);
    this.matSkinTent.diffuseColor = new Color3(0.88, 0.66, 0.58);
    this.matSkinTent.emissiveColor = new Color3(0.1, 0.04, 0.03);
    this.matSkinTent.alpha = 0.42;
    this.matSkinTent.backFaceCulling = false;

    this.matTipSmear = new StandardMaterial('mat_gun_tip_smear', scene);
    this.matTipSmear.diffuseColor = new Color3(0.42, 0.02, 0.04);
    this.matTipSmear.emissiveColor = new Color3(0.2, 0.0, 0.02);
    this.matTipSmear.specularColor = new Color3(1, 0.7, 0.7);
    this.matTipSmear.specularPower = 128;
    this.matTipSmear.alpha = 0.62;
    this.matTipSmear.disableDepthWrite = true;
  }

  setGraphicsMode(mode: GraphicsQualityMode): void {
    this.graphicsMode = mode;
  }

  setSlowMoSpeed(speed: SlowMoSpeed): void {
    this.slowMoSpeed = speed;
    const last = this.getLatestVisual();
    if (last) {
      last.duration = SPEED_DURATIONS_SEC[speed];
    }
    this.emitScrubberState();
  }

  getSlowMoSpeed(): SlowMoSpeed {
    return this.slowMoSpeed;
  }

  setOrgansRig(rig: BuiltOrgansRig): void {
    this.organsRig = rig;
  }

  setPinsVisible(visible: boolean): void {
    this.pinsVisible = visible;
    this.pinsOverlayEl.classList.toggle('hidden', !visible);
  }

  isPinsVisible(): boolean {
    return this.pinsVisible;
  }

  getShotCount(): number {
    return this.shotHistory.length;
  }

  getLatestReport(): ShotReport | null {
    return this.shotHistory.length > 0 ? this.shotHistory[this.shotHistory.length - 1] : null;
  }

  /** Kill-Cam playback dt multiplier (speed only; progress -> pose mapping f(t) is unchanged) */
  private playbackTimeScale = 1;

  setPlaybackTimeScale(scale: number): void {
    this.playbackTimeScale = Number.isFinite(scale) ? Math.max(0.05, Math.min(1, scale)) : 1;
  }

  /** Read-only Kill-Cam targets for every accumulated shot that struck the character */
  getKillCamTargets(): KillCamWoundTarget[] {
    const timelines = new Map<number, GunShotTimeline>();
    for (const sv of this.shotVisuals) {
      const primary = sv.primaryPellet;
      const kin = primary ? primary.kinematics : null;
      timelines.set(sv.shotNumber, {
        progress: sv.progress,
        playing: sv.playing,
        ammo: sv.ammo,
        sampleAt: kin ? (t: number) => sampleBulletState(kin, t) : undefined,
      });
    }
    return buildGunKillCamTargets(this.shotHistory, timelines);
  }

  private getLatestVisual(): ShotVisualRecord | null {
    return this.shotVisuals.length > 0 ? this.shotVisuals[this.shotVisuals.length - 1] : null;
  }

  getScrubberState(): ReplayScrubberState {
    const last = this.getLatestVisual();
    if (!last) {
      return {
        hasShot: false,
        progress: 0,
        playing: false,
        speed: this.slowMoSpeed,
        phaseLabelTh: 'พร้อมจำลอง',
      };
    }
    const u = last.progress;
    const phaseLabelTh =
      u < 0.35
        ? '1/3 พุ่งผ่านอากาศ'
        : u < 0.85
          ? '2/3 เจาะทะลุอวัยวะ'
          : '3/3 ทะลุออก / หยุดฝังใน';
    return {
      hasShot: true,
      progress: u,
      playing: last.playing,
      speed: this.slowMoSpeed,
      phaseLabelTh,
    };
  }

  setXRayMode(enabled: boolean, opacity?: number): void {
    this.xrayEnabled = enabled;
    this.woundVisuals.setXRayVisible(enabled);
    // Cloth soak / drips fade with the X-Ray garment shell opacity (same rule as stab cloth stains);
    // skin wound decals with the skin shell; internal cavities/channels appear ONLY when X-Ray makes skin translucent,
    // while the X-Ray-OFF heat-silhouette proxy crossfades smoothly down to 0 so there is zero double-brightening.
    const shell = computeOuterShellAlpha(enabled, opacity ?? (enabled ? 0.28 : 1));
    this.clothShellAlpha = shell.cloth;
    this.woundVisuals.setShellAlpha(shell.skin);
    const skinTranslucency = enabled ? clamp01(1 - shell.skin) : 0;
    this.xrayInteriorFactor = enabled ? smooth01(skinTranslucency / 0.25) : 0;
    this.xrayGhostFactor = enabled ? smooth01((shell.skin - 0.5) / 0.48) : 1;
    this.matChannel.alpha = 0.52 * this.xrayInteriorFactor;
    this.matTempCavity.alpha = 0.2 * this.xrayInteriorFactor;
    for (let i = 0; i < this.shotVisuals.length; i++) {
      this.syncShotXRayVisuals(this.shotVisuals[i]);
    }
  }

  private syncShotXRayVisuals(sv: ShotVisualRecord): void {
    const showInterior = this.xrayEnabled && this.xrayInteriorFactor > 0.01;
    const showGhost = this.xrayGhostFactor > 0.01;
    const u = sv.progress;

    this.applyShotSeeThroughMaterials(sv, u, showGhost);

    for (let j = 0; j < sv.pellets.length; j++) {
      const p = sv.pellets[j];
      for (const soak of p.clothSoaks) soak.stain.setShellAlpha(this.clothShellAlpha);
      for (const f of p.clothFlows) f.setShellAlpha(this.clothShellAlpha);

      if (!p.channelMesh.isDisposed()) p.channelMesh.isVisible = showInterior && p.channelShown;
      if (p.channelMesh2 && !p.channelMesh2.isDisposed()) p.channelMesh2.isVisible = showInterior && p.channel2Shown;

      const sample = sampleBulletKinematics(p.kinematics, u);
      this.applyPelletTempCavity(p, u, sample.penetration, sample.pos, showInterior);
      const inTissue = u >= BULLET_IMPACT_T;
      const hideBodyMeshes = p.isRetained && p.hasSubcutaneousBullet && showInterior && u >= BULLET_EXIT_T;

      if (p.boneShards.length > 0) {
        if (!inTissue || !showInterior) {
          for (const sh of p.boneShards) {
            if (!sh.shardMesh.isDisposed()) sh.shardMesh.isVisible = false;
            if (!sh.trailMesh.isDisposed()) sh.trailMesh.isVisible = false;
          }
        } else {
          const shardRawT = (sample.penetration - p.deflectFrac) / Math.max(0.08, 1 - p.deflectFrac);
          const shardT = clamp01(shardRawT * 1.25);
          for (const sh of p.boneShards) {
            const vis = u >= BULLET_EXIT_T || shardT > 0.01;
            if (!sh.shardMesh.isDisposed()) sh.shardMesh.isVisible = vis;
            if (!sh.trailMesh.isDisposed()) sh.trailMesh.isVisible = vis;
          }
        }
      }

      for (const fl of p.snowstormMeshes) {
        if (fl.isDisposed()) continue;
        const appearAt = (fl.metadata?.appearFrac as number) ?? 0.4;
        fl.isVisible = showInterior && inTissue && (u >= BULLET_EXIT_T || sample.penetration >= appearAt);
      }

      if (p.deformRig) {
        p.deformRig.apply(u, showInterior, hideBodyMeshes);
      } else if (!p.bulletCore.isDisposed()) {
        p.bulletCore.isVisible = !hideBodyMeshes;
      }

      this.applyBulletAdaptiveScale(p, u);
      this.applyPelletSeeThrough(p, u, sample.penetration, sample.pos, showGhost);
    }
  }

  private emitScrubberState(): void {
    this.hooks.onScrubberStateChanged?.(this.getScrubberState());
  }

  /** Interactive frame-by-frame scrubbing (0..1) on the latest shot */
  setPlaybackProgress(u01: number): void {
    const last = this.getLatestVisual();
    if (!last) return;
    last.progress = Math.max(0, Math.min(1, u01));
    last.playing = false;
    this.applyShotAtProgress(last, last.progress, true);
    this.emitScrubberState();
  }

  setPlaybackPlaying(playing: boolean): void {
    const last = this.getLatestVisual();
    if (!last) return;
    if (playing && last.progress >= 0.995) {
      last.progress = 0;
    }
    last.duration = SPEED_DURATIONS_SEC[this.slowMoSpeed];
    last.playing = playing;
    this.emitScrubberState();
  }

  replayLastShot(): boolean {
    const last = this.getLatestVisual();
    if (!last) return false;
    last.progress = 0;
    last.duration = SPEED_DURATIONS_SEC[this.slowMoSpeed];
    last.playing = true;
    this.autoXRayTriggeredForLatest = false;
    this.applyShotAtProgress(last, 0, true);
    this.emitScrubberState();
    return true;
  }

  /**
   * Fires weapon along baseRay (or 8-pellet spread cone for 12-gauge buckshot).
   * Projectiles visually launch from `muzzleOrigin` (3D weapon barrel tip) to exact raycast hit points!
   */
  fireRay(
    baseRay: Ray,
    weapon: WeaponSpec,
    distanceMeters: number,
    muzzleOrigin?: Vector3,
    options?: { readonly measureDistance?: boolean }
  ): ShotReport | null {
    // Where the aim line meets the body: converts the physical pellet pattern into ray angles from the
    // actual ray origin (orbit camera or FPS eye), and gives the true firing range when it is measured.
    const needsAimPick = weapon.pelletCount > 1 || Boolean(options?.measureDistance);
    const aimPick = needsAimPick
      ? pickFirstFlesh(this.scene, new Ray(baseRay.origin, baseRay.direction.clone().normalize(), 12), isValidBodyHitMesh)
      : null;
    const aimPoint = aimPick?.hit && aimPick.pickedPoint ? aimPick.pickedPoint : null;
    let firingDistanceM = distanceMeters;
    if (options?.measureDistance && aimPoint) {
      // FPS: the shooter physically stands at this range (muzzle -> entry), not at the Inspect slider value
      firingDistanceM = Vector3.Distance(muzzleOrigin ?? baseRay.origin, aimPoint);
    }
    const ballistics = computeBallisticsAtDistance(weapon, firingDistanceM);
    const aimDistM = aimPoint
      ? Vector3.Distance(baseRay.origin, aimPoint)
      : Math.max(0.3, Math.min(4, firingDistanceM));
    const rays = this.buildPelletRays(baseRay, weapon, ballistics.patternRadiusM, aimDistM);

    // Ensure organ world bounds are fresh
    this.organsRig.organRoot.computeWorldMatrix(true);
    for (const m of this.organsRig.allOrganMeshes) {
      m.computeWorldMatrix(true);
      m.refreshBoundingInfo(false, false);
    }

    const projectileResults: ProjectileResult[] = [];
    let anyHit = false;
    this.shellEntryMeshes.clear();
    this.skinEntryHits.clear();

    for (let i = 0; i < rays.length; i++) {
      const res = this.traceSingleProjectile(rays[i], i, weapon, ballistics);
      projectileResults.push(res);
      if (res.hitCharacter) anyHit = true;
    }

    if (!anyHit) {
      return null;
    }

    // Freeze any previous shot at u=1 so its organs stay highlighted
    const prevLatest = this.getLatestVisual();
    if (prevLatest && prevLatest.progress < 1) {
      prevLatest.progress = 1;
      prevLatest.playing = false;
      this.applyShotAtProgress(prevLatest, 1, false);
    }

    this.shotCounter++;
    const report = buildShotReport(this.shotCounter, weapon, ballistics, projectileResults);
    this.shotHistory.push(report);

    this.autoXRayTriggeredForLatest = false;
    this.spawnShotVisuals(report, baseRay, muzzleOrigin);

    // Muzzle flash light pulse
    const flashPos = muzzleOrigin ? muzzleOrigin.clone() : baseRay.origin.add(baseRay.direction.scale(0.55));
    this.muzzleFlashLight.position.copyFrom(flashPos);
    this.muzzleFlashLight.intensity = weapon.category === 'pistol' ? 2.0 : 3.4;
    this.flashTimer = 0.14;

    this.emitScrubberState();
    return report;
  }

  /**
   * Pellet rays from `baseRay.origin` whose cone covers the PHYSICAL pattern radius (`patternRadiusM`, at the
   * firing range) on the surface `aimDistM` along the aim ray — independent of where the viewing camera sits.
   */
  private buildPelletRays(baseRay: Ray, weapon: WeaponSpec, patternRadiusM: number, aimDistM: number): Ray[] {
    const baseDir = baseRay.direction.clone().normalize();
    if (weapon.pelletCount <= 1 || patternRadiusM <= 1e-4) {
      return [new Ray(baseRay.origin.clone(), baseDir, 12)];
    }

    const refUp = Math.abs(baseDir.y) > 0.9 ? new Vector3(1, 0, 0) : Vector3.Up();
    const right = Vector3.Cross(refUp, baseDir).normalize();
    const up = Vector3.Cross(baseDir, right).normalize();

    const maxTan = patternRadiusM / Math.max(0.05, aimDistM);
    const rays: Ray[] = [];

    for (let i = 0; i < weapon.pelletCount; i++) {
      let rFrac = 0;
      let theta = 0;
      if (i === 0) {
        rFrac = 0.06 + Math.random() * 0.10;
        theta = Math.random() * Math.PI * 2;
      } else {
        const ringSlot = (i - 1) / (weapon.pelletCount - 1);
        theta = ringSlot * Math.PI * 2 + (Math.random() - 0.5) * 0.42;
        rFrac = 0.36 + Math.random() * 0.64;
      }
      const offsetR = rFrac * maxTan;
      const d = baseDir
        .add(right.scale(Math.cos(theta) * offsetR))
        .add(up.scale(Math.sin(theta) * offsetR))
        .normalize();
      rays.push(new Ray(baseRay.origin.clone(), d, 12));
    }
    return rays;
  }

  private computeExitRatio(weapon: WeaponSpec, hitBone: boolean): number {
    const boost = weapon.exitScaleBoost ?? 1.0;
    if (weapon.ammoId === 'rifle_ap') {
      // Steel-core Armor-Piercing: clean narrow exit (1.3x – 1.7x)
      return Number((hitBone ? 1.7 : 1.3).toFixed(1));
    }
    if (weapon.isSlug) {
      // 12G Foster Slug: massive cavitary exit (3.6x – 5.0x)
      return Number(Math.min(5.0, (hitBone ? 4.8 : 3.8)).toFixed(1));
    }
    if (weapon.category === 'rifle') {
      // High-velocity 5.56 / 7.62 FMJ or SP: 3.0x – 5.0x with yaw/bone shatter
      const base = (weapon.id === 'm24_762' ? 3.4 : 2.9) * Math.min(1.28, boost);
      return Number(Math.min(5.0, hitBone ? base + 0.85 : base).toFixed(1));
    }
    if (hitBone) {
      const base = weapon.expandsOnImpact || weapon.id === 'colt_m1911' ? 3.2 : 2.7;
      return Number(Math.min(4.2, base * Math.min(1.2, boost)).toFixed(1));
    }
    if (weapon.expandsOnImpact || weapon.id === 'colt_m1911') {
      return Number(Math.min(3.2, (weapon.expandsOnImpact ? 2.5 : 2.2) * Math.min(1.15, boost)).toFixed(1));
    }
    return Number(Math.max(1.3, (weapon.category === 'shotgun' ? 1.8 : 1.6) * boost).toFixed(1));
  }

  private traceSingleProjectile(
    ray: Ray,
    pelletIndex: number,
    weapon: WeaponSpec,
    ballistics: ReturnType<typeof computeBallisticsAtDistance>
  ): ProjectileResult {
    const maxLen = 12;
    const dir = ray.direction.clone().normalize();
    const fwdRay = new Ray(ray.origin.clone(), dir, maxLen);

    // Valid body surfaces only: hair / accessories / hidden / decal / cut-cap meshes never produce an entry
    // (prevents hit markers floating on hair strands, ribbons or straps in front of the body)
    const bodyPredicate = isValidBodyHitMesh;
    const organPredicate = (m: AbstractMesh): boolean => Boolean(m.metadata?.isOrgan);

    const bodyFwdHits = multiPickFlesh(this.scene, fwdRay, bodyPredicate)
      .filter((h) => h.hit && h.pickedPoint)
      .sort((a, b) => a.distance - b.distance);

    const organFwdHitsRaw = (this.scene.multiPickWithRay(fwdRay, organPredicate) || [])
      .filter((h) => h.hit && h.pickedPoint)
      .sort((a, b) => a.distance - b.distance);

    if (bodyFwdHits.length === 0 && organFwdHitsRaw.length === 0) {
      return {
        pelletIndex,
        hitCharacter: false,
        entryPoint: null,
        entryNormal: null,
        exitPoint: null,
        exitNormal: null,
        endPoint: null,
        deflectionPoint: null,
        deflectionAngleDeg: 0,
        boneFragments: [],
        isThroughAndThrough: false,
        isRetained: false,
        penetrationUsedCm: 0,
        maxPenetrationCm: ballistics.effectivePenetrationCm,
        trackLengthCm: 0,
        exitToEntryRatio: 1,
        residualVelocityMs: 0,
        hitBone: false,
        organHits: [],
        fallbackZone: null,
        hitMeshNames: [],
      };
    }

    const hitMeshNames: string[] = [];
    // Garment-shell fallback (same strategy as StabController.pickGarmentShellEntry): if internal anatomy is hit
    // BEFORE any flesh, the torso there is only an outer garment shell (Qingxiao `UNKNOWN_Up`): enter through the
    // innermost shell hugging the anatomy instead of the far back wall / the first organ.
    const shellEntryHit = this.pickGarmentShellEntry(fwdRay, bodyFwdHits[0]);
    if (shellEntryHit?.pickedMesh) this.shellEntryMeshes.set(pelletIndex, shellEntryHit.pickedMesh);
    const primaryEntryHit = shellEntryHit ?? (bodyFwdHits.length > 0 ? bodyFwdHits[0] : organFwdHitsRaw[0]);
    const entryPoint = primaryEntryHit.pickedPoint!.clone();
    const entryNormal = primaryEntryHit.getNormal(true)?.clone() || dir.scale(-1);
    const dEntry = primaryEntryHit.distance;
    if (bodyFwdHits.length > 0) {
      const skinHit = bodyFwdHits[0];
      const skinMesh = skinHit.pickedMesh;
      const skinPoint = skinHit.pickedPoint;
      if (skinMesh && skinPoint && Math.abs(skinHit.distance - dEntry) <= 0.12) {
        const skinNormal = skinHit.getNormal(true)?.clone() || dir.scale(-1);
        if (skinNormal.lengthSquared() < 1e-8) skinNormal.copyFrom(dir).scaleInPlace(-1);
        else skinNormal.normalize();
        this.skinEntryHits.set(pelletIndex, {
          mesh: skinMesh,
          point: skinPoint.clone(),
          normal: skinNormal,
        });
      }
    }
    if (primaryEntryHit.pickedMesh?.name) {
      hitMeshNames.push(primaryEntryHit.pickedMesh.name);
    }

    interface OrganSpan {
      organId: OrganId;
      dStart: number;
      dEnd: number;
      entryPt: Vector3;
      meshName: string;
    }

    const collectOrganSpans = (
      segOrigin: Vector3,
      segDir: Vector3,
      segLen: number,
      preFwdHits?: ReturnType<Scene['multiPickWithRay']>
    ): OrganSpan[] => {
      const fHits = (
        preFwdHits ?? this.scene.multiPickWithRay(new Ray(segOrigin, segDir, segLen), organPredicate) ?? []
      )
        .filter((h) => h.hit && h.pickedPoint)
        .sort((a, b) => a.distance - b.distance);

      const rOrigin = segOrigin.add(segDir.scale(segLen));
      const rHits = (
        this.scene.multiPickWithRay(new Ray(rOrigin, segDir.scale(-1), segLen), organPredicate) ?? []
      ).filter((h) => h.hit && h.pickedPoint);

      const revExitMap = new Map<AbstractMesh, number>();
      for (const h of rHits) {
        if (!h.pickedMesh) continue;
        const exitD = segLen - h.distance;
        const existing = revExitMap.get(h.pickedMesh);
        if (existing === undefined || exitD > existing) {
          revExitMap.set(h.pickedMesh, exitD);
        }
      }

      const map = new Map<OrganId, OrganSpan>();
      for (const h of fHits) {
        if (!h.pickedMesh || !h.pickedPoint) continue;
        const organId = resolveOrganIdAtWorldPoint(h.pickedMesh, h.pickedPoint.y);
        if (!organId) continue;
        const dStart = h.distance;
        const revExit = revExitMap.get(h.pickedMesh) ?? dStart + 0.025;
        const dEnd = Math.max(dStart + 0.015, revExit);

        const prev = map.get(organId);
        if (!prev) {
          map.set(organId, {
            organId,
            dStart,
            dEnd,
            entryPt: h.pickedPoint.clone(),
            meshName: h.pickedMesh.name,
          });
        } else {
          prev.dStart = Math.min(prev.dStart, dStart);
          prev.dEnd = Math.max(prev.dEnd, dEnd);
        }
      }
      return Array.from(map.values()).sort((a, b) => a.dStart - b.dStart);
    };

    // Meshes actually pierced at the entry (entry shell + the flesh directly under it): used ONLY for the
    // non-watertight bounding-box safety net (never the wide full-character T-pose bounds).
    const piercedMeshes: PiercedMeshRef[] = [];
    const addPierced = (h: PickingInfo | undefined): void => {
      if (!h?.pickedMesh || !isExitShellMesh(h.pickedMesh)) return;
      if (piercedMeshes.some((r) => r.mesh === h.pickedMesh && r.subMeshId === h.subMeshId)) return;
      piercedMeshes.push({ mesh: h.pickedMesh, subMeshId: h.subMeshId });
    };
    addPierced(primaryEntryHit);
    for (const h of bodyFwdHits) {
      if (h.distance - dEntry > 0.06) break;
      addPierced(h);
    }

    const findBodyExit = (segOrigin: Vector3, segDir: Vector3, minDist: number, segLen: number): BodyExitSolution =>
      this.solveBodyExit(segOrigin, segDir, minDist, segLen, piercedMeshes);

    // Initial straight exit surface (dual-direction surface-crossing solver)
    let bodyExit = findBodyExit(ray.origin, dir, dEntry, maxLen);
    // Segment the current `bodyExit.dExit` is measured on (re-pointed after a bone deflection)
    let exitSegOrigin = ray.origin.clone();
    let exitSegDir = dir.clone();
    const sortedSpans = collectOrganSpans(ray.origin, dir, maxLen, organFwdHitsRaw);

    // Penetration stepping with Bone Deflection (3-18 deg) + Secondary Raycast + Bone Shards
    const dragMult = weapon.expandsOnImpact ? 1.42 : 1.0;
    const maxPenCm = ballistics.effectivePenetrationCm;
    let penLeftCm = maxPenCm;
    let cursorD = dEntry;
    let stoppedPoint: Vector3 | null = null;
    let hitBone = false;
    let deflectionPoint: Vector3 | null = null;
    let deflectionAngleDeg = 0;
    let finalDir = dir.clone();
    const boneFragments: BoneFragmentResult[] = [];
    const rawDirectHits: { organId: OrganId; entryPt: Vector3; depthM: number }[] = [];
    const rawFragmentHits: { organId: OrganId; entryPt: Vector3; depthM: number }[] = [];
    const directSet = new Set<OrganId>();

    for (const span of sortedSpans) {
      // Invariant: drag / lodging only inside [entry, bodyExitDist] - never past the exit surface into open air
      if (span.dStart >= bodyExit.dExit) break;

      if (span.dStart > cursorD) {
        const gapCm = (span.dStart - cursorD) * 100;
        const gapCost = gapCm * 1.0 * dragMult;
        if (penLeftCm <= gapCost) {
          const frac = gapCost > 1e-6 ? Math.max(0, Math.min(1, penLeftCm / gapCost)) : 0;
          const stopD = cursorD + (span.dStart - cursorD) * frac;
          stoppedPoint = ray.origin.add(dir.scale(stopD));
          penLeftCm = 0;
          break;
        }
        penLeftCm -= gapCost;
        cursorD = span.dStart;
      }

      directSet.add(span.organId);
      hitMeshNames.push(span.meshName);
      const isBoneOrgan = span.organId === 'ribcage' || span.organId === 'spine';
      if (isBoneOrgan) hitBone = true;
      rawDirectHits.push({
        organId: span.organId,
        entryPt: span.entryPt,
        depthM: Math.max(0.005, span.dStart - dEntry),
      });

      const effectiveEnd = Math.min(bodyExit.dExit, Math.max(cursorD + 0.012, Math.min(span.dEnd, bodyExit.dExit)));
      const thicknessCm = (effectiveEnd - cursorD) * 100;
      const baseResistance = ORGAN_MEDICAL_DATA[span.organId].tissueResistance;
      const resistance = isBoneOrgan
        ? Math.max(1.0, baseResistance * (weapon.boneResistanceMult ?? 1.0))
        : baseResistance;
      // Extra cortical bone impact resistance (strongly reduced for steel-core AP!)
      const boneImpactExtra = isBoneOrgan ? 2.2 * (weapon.boneResistanceMult ?? 1.0) : 0;
      const organCost = thicknessCm * resistance * dragMult + boneImpactExtra;

      if (penLeftCm <= organCost) {
        const frac = organCost > 1e-6 ? Math.max(0.15, Math.min(1, penLeftCm / organCost)) : 0.15;
        const stopD = Math.min(bodyExit.dExit - 0.004, cursorD + (effectiveEnd - cursorD) * frac);
        stoppedPoint = ray.origin.add(dir.scale(stopD));
        penLeftCm = 0;
        break;
      }

      penLeftCm -= organCost;
      cursorD = effectiveEnd;

      // FIRST bone impact with remaining energy -> Deflect realistically (AP barely deflects!) + Secondary Raycast + Bone Shards!
      const deflMult = weapon.deflectionMult ?? 1.0;
      if (isBoneOrgan && !deflectionPoint && penLeftCm > 1.5 && deflMult >= 0.25) {
        deflectionPoint = span.entryPt.clone();
        const seg1DistM = Math.max(0.01, Vector3.Distance(entryPoint, deflectionPoint));

        // Realistic bone deflection angle bounded cleanly (rifles 3°–11°, pistols/shotgun 5°–16°, scaled by ammo)
        const rawDeg =
          (weapon.category === 'rifle'
            ? 3.5 + Math.random() * 7.5
            : 5.5 + Math.random() * 10.5) * deflMult;
        deflectionAngleDeg = Number(Math.max(2, Math.min(20, rawDeg)).toFixed(1));
        const deflectRad = (deflectionAngleDeg * Math.PI) / 180;

        // Build perpendicular basis around incoming ray for deflection & bone shard cone
        const refUp = Math.abs(dir.y) > 0.9 ? new Vector3(1, 0, 0) : Vector3.Up();
        const perp1 = Vector3.Cross(refUp, dir).normalize();
        const perp2 = Vector3.Cross(dir, perp1).normalize();
        const azimuth = Math.random() * Math.PI * 2;
        const deflectAxis = perp1.scale(Math.cos(azimuth)).add(perp2.scale(Math.sin(azimuth))).normalize();

        finalDir = dir
          .scale(Math.cos(deflectRad))
          .add(deflectAxis.scale(Math.sin(deflectRad)))
          .normalize();

        // Spawn 2–3 secondary bone fragment shards (4–9 cm) when impact energy is sufficient!
        // Per-projectile energy: one 00-buck / birdshot pellet carries 1/8 – 1/24 of the shot's total energy
        if (ballistics.impactEnergyPerProjectileJ >= 360) {
          const shardCount = ballistics.impactEnergyPerProjectileJ >= 900 ? 3 : 2;
          const softOrganPredicate = (m: AbstractMesh): boolean => {
            if (!m.metadata?.isOrgan) return false;
            const oId = m.metadata.organId as OrganId | undefined;
            return oId !== 'ribcage' && oId !== 'spine';
          };

          for (let s = 0; s < shardCount; s++) {
            const shardAz = azimuth + Math.PI * 0.45 + (s / shardCount) * Math.PI * 2 + (Math.random() - 0.5) * 0.35;
            const shardAngleRad = ((14 + Math.random() * 20) * Math.PI) / 180;
            const shardPerp = perp1.scale(Math.cos(shardAz)).add(perp2.scale(Math.sin(shardAz))).normalize();
            const shardDir = finalDir
              .scale(Math.cos(shardAngleRad))
              .add(shardPerp.scale(Math.sin(shardAngleRad)))
              .normalize();
            const shardLenM = 0.04 + Math.random() * 0.05; // 4 – 9 cm
            const shardOrigin = deflectionPoint.add(shardDir.scale(0.004));
            const shardHits = (
              this.scene.multiPickWithRay(new Ray(shardOrigin, shardDir, shardLenM), softOrganPredicate) ?? []
            )
              .filter((h) => h.hit && h.pickedPoint && h.distance <= shardLenM)
              .sort((a, b) => a.distance - b.distance);

            let shardEnd = shardOrigin.add(shardDir.scale(shardLenM));
            let hitOrganId: OrganId | null = null;
            if (shardHits.length > 0 && shardHits[0].pickedMesh && shardHits[0].pickedPoint) {
              const resolvedShardId = resolveOrganIdAtWorldPoint(
                shardHits[0].pickedMesh,
                shardHits[0].pickedPoint.y
              );
              hitOrganId =
                resolvedShardId === 'ribcage' || resolvedShardId === 'spine'
                  ? null
                  : resolvedShardId;
              shardEnd = shardHits[0].pickedPoint.add(shardDir.scale(0.012));
              if (hitOrganId) {
                rawFragmentHits.push({
                  organId: hitOrganId,
                  entryPt: shardHits[0].pickedPoint.clone(),
                  depthM: seg1DistM + shardHits[0].distance,
                });
              }
            }

            boneFragments.push({
              origin: toVec3Config(deflectionPoint),
              end: toVec3Config(shardEnd),
              lengthCm: Number((Vector3.Distance(deflectionPoint, shardEnd) * 100).toFixed(1)),
              hitOrganId,
            });
          }
        }

        // Secondary Raycast along deflected direction starting just past bone impact
        const secStart = deflectionPoint.add(finalDir.scale(0.008));
        const secMaxLen = 2.0;
        // Post-deflection re-solve: exit crossings from the deflection point along the NEW direction
        const secExit = findBodyExit(secStart, finalDir, 0.004, secMaxLen);
        bodyExit = secExit;
        exitSegOrigin = secStart.clone();
        exitSegDir = finalDir.clone();

        const secSpans = collectOrganSpans(secStart, finalDir, secMaxLen);
        let secCursor = 0;

        for (const sSpan of secSpans) {
          if (sSpan.dStart >= secExit.dExit) break;
          if (directSet.has(sSpan.organId)) continue;

          if (sSpan.dStart > secCursor) {
            const gapCm = (sSpan.dStart - secCursor) * 100;
            const gapCost = gapCm * 1.0 * dragMult;
            if (penLeftCm <= gapCost) {
              const frac = gapCost > 1e-6 ? Math.max(0, Math.min(1, penLeftCm / gapCost)) : 0;
              const stopSecD = secCursor + (sSpan.dStart - secCursor) * frac;
              stoppedPoint = secStart.add(finalDir.scale(stopSecD));
              penLeftCm = 0;
              break;
            }
            penLeftCm -= gapCost;
            secCursor = sSpan.dStart;
          }

          directSet.add(sSpan.organId);
          hitMeshNames.push(sSpan.meshName);
          rawDirectHits.push({
            organId: sSpan.organId,
            entryPt: sSpan.entryPt,
            depthM: seg1DistM + sSpan.dStart,
          });

          const secEffEnd = Math.min(secExit.dExit, Math.max(secCursor + 0.012, Math.min(sSpan.dEnd, secExit.dExit)));
          const secThickCm = (secEffEnd - secCursor) * 100;
          const secRes = ORGAN_MEDICAL_DATA[sSpan.organId].tissueResistance;
          const secCost = secThickCm * secRes * dragMult;

          if (penLeftCm <= secCost) {
            const frac = secCost > 1e-6 ? Math.max(0.15, Math.min(1, penLeftCm / secCost)) : 0.15;
            const stopSecD = Math.min(secExit.dExit - 0.004, secCursor + (secEffEnd - secCursor) * frac);
            stoppedPoint = secStart.add(finalDir.scale(stopSecD));
            penLeftCm = 0;
            break;
          }

          penLeftCm -= secCost;
          secCursor = secEffEnd;
        }

        // Remaining soft tissue from last deflected organ to deflected body exit
        if (stoppedPoint === null && secCursor < secExit.dExit) {
          const remCm = (secExit.dExit - secCursor) * 100;
          const remCost = remCm * 1.0 * dragMult;
          if (penLeftCm < remCost) {
            const frac = remCost > 1e-6 ? Math.max(0.05, Math.min(1, penLeftCm / remCost)) : 0.05;
            const stopSecD = Math.min(secExit.dExit - 0.004, secCursor + (secExit.dExit - secCursor) * frac);
            stoppedPoint = secStart.add(finalDir.scale(stopSecD));
            penLeftCm = 0;
          } else {
            penLeftCm -= remCost;
          }
        }

        // Deflected secondary path completely replaces the rest of the straight path
        break;
      }
    }

    // Remaining soft tissue along straight path (only if NOT deflected)
    if (!deflectionPoint && stoppedPoint === null && cursorD < bodyExit.dExit) {
      const remCm = (bodyExit.dExit - cursorD) * 100;
      const remCost = remCm * 1.0 * dragMult;
      if (penLeftCm < remCost) {
        const frac = remCost > 1e-6 ? Math.max(0.05, Math.min(1, penLeftCm / remCost)) : 0.05;
        const stopD = Math.min(bodyExit.dExit - 0.004, cursorD + (bodyExit.dExit - cursorD) * frac);
        stoppedPoint = ray.origin.add(dir.scale(stopD));
        penLeftCm = 0;
      } else {
        penLeftCm -= remCost;
      }
    }

    // Invariant: a projectile is lodged ONLY when it stops strictly inside solid tissue (d < bodyExitDist);
    // reaching the exit surface always means through-and-through with a valid exitPoint.
    if (stoppedPoint !== null) {
      const stopD = Vector3.Dot(stoppedPoint.subtract(exitSegOrigin), exitSegDir);
      if (stopD >= bodyExit.dExit - 1e-4) stoppedPoint = null;
    }
    const isRetained = stoppedPoint !== null;
    const isThroughAndThrough = !isRetained;
    const endPoint = isRetained ? stoppedPoint! : bodyExit.point.clone();

    // True physical path length (sum of seg1 + seg2 if deflected!)
    const seg1LenM = deflectionPoint
      ? Math.max(0.008, Vector3.Distance(entryPoint, deflectionPoint))
      : Math.max(0.012, Vector3.Distance(entryPoint, endPoint));
    const seg2LenM = deflectionPoint
      ? Math.max(0.006, Vector3.Distance(deflectionPoint, endPoint))
      : 0;
    const trackLenM = Math.max(0.012, seg1LenM + seg2LenM);
    const trackLengthCm = Number((trackLenM * 100).toFixed(1));

    const directHits: OrganHitRecord[] = rawDirectHits.map((dh) => ({
      organId: dh.organId,
      hitType: 'direct',
      entryPoint: toVec3Config(dh.entryPt),
      distanceFromRayCm: 0,
      depthFromEntryCm: Number((dh.depthM * 100).toFixed(1)),
      normalizedTrackT: Math.max(0.05, Math.min(0.95, dh.depthM / trackLenM)),
    }));

    const fragmentSet = new Set<OrganId>();
    const fragmentHits: OrganHitRecord[] = [];
    for (const fh of rawFragmentHits) {
      if (directSet.has(fh.organId) || fragmentSet.has(fh.organId)) continue;
      fragmentSet.add(fh.organId);
      fragmentHits.push({
        organId: fh.organId,
        hitType: 'fragment',
        entryPoint: toVec3Config(fh.entryPt),
        distanceFromRayCm: Number((Math.max(0.01, fh.depthM - seg1LenM) * 100).toFixed(1)),
        depthFromEntryCm: Number((fh.depthM * 100).toFixed(1)),
        normalizedTrackT: Math.max(0.08, Math.min(0.96, fh.depthM / trackLenM)),
      });
    }

    // Temporary Cavity / Shockwave check along bent or straight path for high-velocity rifles
    const allOrganHits: OrganHitRecord[] = [...directHits, ...fragmentHits];
    if (ballistics.effectiveTempCavityCm >= 2.0) {
      const radiusM = ballistics.effectiveTempCavityCm / 100;
      const sampleCount = 12;
      const samples: { pt: Vector3; t: number }[] = [];
      const splitT = deflectionPoint ? seg1LenM / trackLenM : 1;
      for (let s = 1; s < sampleCount; s++) {
        const t = s / sampleCount;
        let pt: Vector3;
        if (deflectionPoint && t > splitT) {
          const localT = (t - splitT) / Math.max(0.01, 1 - splitT);
          pt = Vector3.Lerp(deflectionPoint, endPoint, localT);
        } else if (deflectionPoint) {
          const localT = t / Math.max(0.01, splitT);
          pt = Vector3.Lerp(entryPoint, deflectionPoint, localT);
        } else {
          pt = Vector3.Lerp(entryPoint, endPoint, t);
        }
        samples.push({ pt, t });
      }

      for (const [organKey, meshes] of Object.entries(this.organsRig.organMeshes)) {
        const organId = organKey as OrganId;
        if (directSet.has(organId) || fragmentSet.has(organId)) continue;

        let minDistM = Infinity;
        let closestSample = samples[Math.floor(samples.length / 2)];

        for (const m of meshes) {
          const isCompositeRib =
            organId === 'ribcage' && m.metadata?.isCompositeCranialThoracic === true;
          const bb = m.getBoundingInfo().boundingBox;
          const bbMin = bb.minimumWorld;
          const bbMax = bb.maximumWorld;
          for (const sp of samples) {
            if (isCompositeRib && (sp.pt.y > 1.385 || sp.pt.y < 1.07)) continue;
            const d = distancePointToAabb(sp.pt, bbMin, bbMax);
            if (d < minDistM) {
              minDistM = d;
              closestSample = sp;
            }
          }
        }

        if (minDistM <= radiusM) {
          allOrganHits.push({
            organId,
            hitType: 'shockwave',
            entryPoint: toVec3Config(closestSample.pt),
            distanceFromRayCm: Number((minDistM * 100).toFixed(1)),
            depthFromEntryCm: Number((closestSample.t * trackLenM * 100).toFixed(1)),
            normalizedTrackT: closestSample.t,
          });
        }
      }
    }

    const exitToEntryRatio = isThroughAndThrough ? this.computeExitRatio(weapon, hitBone) : 1.0;
    const residualVelocityMs = isThroughAndThrough
      ? Math.round(ballistics.impactVelocityMs * Math.sqrt(Math.max(0.08, penLeftCm / Math.max(1, maxPenCm))))
      : 0;

    const fallbackZone = allOrganHits.length === 0 ? classifyBodyZone(toVec3Config(entryPoint)) : null;

    return {
      pelletIndex,
      hitCharacter: true,
      entryPoint: toVec3Config(entryPoint),
      entryNormal: toVec3Config(entryNormal),
      exitPoint: isThroughAndThrough ? toVec3Config(bodyExit.point) : null,
      exitNormal: isThroughAndThrough ? toVec3Config(bodyExit.normal) : null,
      endPoint: toVec3Config(endPoint),
      deflectionPoint: deflectionPoint ? toVec3Config(deflectionPoint) : null,
      deflectionAngleDeg,
      boneFragments,
      isThroughAndThrough,
      isRetained,
      penetrationUsedCm: Number((maxPenCm - penLeftCm).toFixed(1)),
      maxPenetrationCm: maxPenCm,
      trackLengthCm,
      exitToEntryRatio,
      residualVelocityMs,
      hitBone,
      organHits: allOrganHits,
      fallbackZone,
      hitMeshNames,
    };
  }

  /**
   * Dual-direction surface-crossing exit solver (every gun, every pellet, straight AND post-deflection paths).
   *
   * Collects ALL outer-shell crossings on the actual projectile line `segOrigin + d * segDir` with a forward AND a
   * reverse `multiPickWithRay` (reverse cast from `segLen` back toward the origin), so single-sided backfaces and
   * cross-mesh exits (upper -> lower torso) are always caught. Hits are projected on `d = dot(p - origin, dir)`,
   * deduplicated (~0.4 cm) and walked from the inside out (depth starts at 1 = inside the pierced volume):
   * a surface whose normal faces along the travel leaves a volume, one facing against it enters one. The first
   * crossing bringing depth to 0 is the exit of the contiguous pierced body volume; a clothing layer hugging it
   * (<= 2.5 cm) is crossed with it. An open-air gap is NEVER spanned toward a T-pose arm / hand / loose skirt.
   * Safety net (non-watertight GLB, no exit polygons): far side of the pierced mesh's own (sub-mesh) AABB, capped
   * before the next entering surface and by a realistic single-segment body thickness.
   */
  private solveBodyExit(
    segOrigin: Vector3,
    segDir: Vector3,
    minDist: number,
    segLen: number,
    pierced: readonly PiercedMeshRef[]
  ): BodyExitSolution {
    const dirN = segDir.clone().normalize();
    const minD = minDist + EXIT_MIN_THICKNESS;
    const maxD = minDist + EXIT_MAX_THICKNESS;

    interface Crossing {
      d: number;
      point: Vector3;
      normal: Vector3 | null;
      /** +1 leaves a volume, -1 enters one, 0 = orientation unknown (degenerate normal) */
      sense: number;
      isGarment: boolean;
    }
    const raw: Crossing[] = [];
    const push = (h: PickingInfo): void => {
      if (!h.hit || !h.pickedPoint || !h.pickedMesh) return;
      const d = Vector3.Dot(h.pickedPoint.subtract(segOrigin), dirN);
      if (!(d > minD) || d > minDist + segLen) return;
      const n = h.getNormal(true, true);
      const nd = n ? Vector3.Dot(n, dirN) : 0;
      raw.push({
        d,
        point: h.pickedPoint.clone(),
        normal: n ? n.clone() : null,
        sense: nd > 0.04 ? 1 : nd < -0.04 ? -1 : 0,
        isGarment: (h.pickedMesh.metadata as ShellMeta | undefined)?.meshClass === 'clothing',
      });
    };
    for (const h of this.scene.multiPickWithRay(new Ray(segOrigin, dirN, segLen), isExitShellMesh) ?? []) push(h);
    const revOrigin = segOrigin.add(dirN.scale(segLen));
    for (const h of this.scene.multiPickWithRay(new Ray(revOrigin, dirN.scale(-1), segLen), isExitShellMesh) ?? []) {
      push(h);
    }
    raw.sort((a, b) => a.d - b.d);

    // Deduplicate forward/reverse hits of the same surface (prefer the one with a known orientation)
    const xs: Crossing[] = [];
    for (const c of raw) {
      const prev = xs[xs.length - 1];
      if (prev && c.d - prev.d < EXIT_DEDUP_EPS) {
        if (prev.sense === 0 && c.sense !== 0) xs[xs.length - 1] = c;
        continue;
      }
      xs.push(c);
    }

    const solution = (d: number, c: Crossing | null): BodyExitSolution => {
      let normal = c?.normal ?? dirN.clone();
      if (Vector3.Dot(normal, dirN) < 0) normal = normal.scale(-1);
      return { dExit: d, point: c ? c.point.clone() : segOrigin.add(dirN.scale(d)), normal: normal.normalize() };
    };

    // Walk the crossings from inside the pierced volume
    let depth = 1;
    let exitIdx = -1;
    for (let i = 0; i < xs.length; i++) {
      const c = xs[i];
      if (c.d > maxD) break;
      // Unknown orientation: alternate by parity (inside -> leave, outside -> enter)
      const sense = c.sense !== 0 ? c.sense : depth > 0 ? 1 : -1;
      if (sense > 0) {
        depth = Math.max(0, depth - 1);
        if (depth === 0) {
          exitIdx = i;
          break;
        }
      } else {
        depth++;
      }
    }

    // Inconsistent normals (nested / flipped shells): first leaving surface followed by an open-air gap
    if (exitIdx < 0) {
      for (let i = 0; i < xs.length && xs[i].d <= maxD; i++) {
        if (xs[i].sense < 0) continue;
        const next = xs[i + 1];
        if (!next || next.d > maxD || (next.sense < 0 && next.d - xs[i].d > EXIT_GARMENT_HUG)) {
          exitIdx = i;
          break;
        }
      }
    }

    if (exitIdx >= 0) {
      // A clothing layer hugging the exit skin is pierced together with it (dress back over flesh back)
      let exitD = xs[exitIdx].d;
      for (let j = exitIdx + 1; j < xs.length; j++) {
        const c = xs[j];
        if (c.d - exitD > EXIT_GARMENT_HUG) break;
        if (c.isGarment && c.sense >= 0) {
          exitIdx = j;
          exitD = c.d;
        }
      }
      return solution(exitD, xs[exitIdx]);
    }

    // Non-watertight safety net: far side of ONLY the pierced mesh(es) bounds, never past the next entering
    // surface (air gap to an arm / skirt) nor a realistic single-segment thickness.
    let capD = maxD;
    for (const c of xs) {
      if (c.sense < 0) {
        capD = Math.min(capD, c.d - 0.004);
        break;
      }
    }
    let bboxD: number | null = null;
    for (const ref of pierced) {
      if (ref.mesh.isDisposed()) continue;
      const sub = ref.mesh.subMeshes?.[ref.subMeshId];
      const bb = (sub ?? ref.mesh).getBoundingInfo().boundingBox;
      const far = rayAabbFarT(segOrigin, dirN, bb.minimumWorld, bb.maximumWorld, minD);
      if (far !== null) bboxD = bboxD === null ? far : Math.max(bboxD, far);
    }
    const fallbackD = Math.max(minD, Math.min(capD, bboxD ?? minDist + 0.14));
    return solution(fallbackD, null);
  }

  /**
   * Mirror of `StabController.pickGarmentShellEntry`: returns the innermost outer shell (clothing / mixed / flesh
   * character mesh, no hair) hit in front of the first internal-anatomy hit, ONLY when that anatomy lies in front of
   * the first flesh hit (i.e. the body there is a garment-only shell); otherwise null.
   */
  private pickGarmentShellEntry(pickRay: Ray, firstFlesh: PickingInfo | undefined): PickingInfo | null {
    const organSet = new Set<AbstractMesh>();
    for (const list of Object.values(this.organsRig.organMeshes)) {
      for (const m of list) if (m && !m.isDisposed()) organSet.add(m);
    }
    const isAnatomy = (m: AbstractMesh): boolean => {
      if (!m.isEnabled() || m.getTotalVertices() <= 0) return false;
      if (organSet.has(m)) return true;
      const meta = (m.metadata ?? {}) as { isOrgan?: boolean; isSkeleton?: boolean; organId?: string };
      return Boolean(meta.isOrgan || meta.isSkeleton || meta.organId);
    };
    let firstAnatomyDist = Infinity;
    for (const h of this.scene.multiPickWithRay(pickRay, isAnatomy) ?? []) {
      if (h.hit && Number.isFinite(h.distance) && h.distance > 0) firstAnatomyDist = Math.min(firstAnatomyDist, h.distance);
    }
    if (!Number.isFinite(firstAnatomyDist)) return null;
    if (firstFlesh && firstFlesh.distance <= firstAnatomyDist) return null;

    let best: PickingInfo | null = null;
    const isBodyShell = (m: AbstractMesh): boolean => isOuterShellMesh(m) && !isLooseAccessoryMesh(m);
    for (const h of this.scene.multiPickWithRay(pickRay, isBodyShell) ?? []) {
      if (!h.hit || !h.pickedMesh || !h.pickedPoint || !(h.distance > 0)) continue;
      // Skip sheer / transparent garment texels so they never intercept bullets meant for bare skin behind
      if (!isOpaqueGarmentHit(h, 0.5)) continue;
      if (h.distance >= firstAnatomyDist) continue;
      // Shell must hug the body (<= 6 cm outside the anatomy): skips floating sleeves/ribbons/accessories
      if (firstAnatomyDist - h.distance > 0.06) continue;
      if (!best || h.distance > best.distance) best = h;
    }
    return best;
  }

  /** Organ-driven bleed severity 0..1 (vascular organs bleed hardest) */
  private computeGunBleedSeverity(weapon: WeaponSpec, organHits: OrganHitRecord[]): number {
    const weights: Record<string, number> = {
      heart: 1.0,
      aorta: 1.0,
      lungs: 0.72,
      liver: 0.74,
      spleen: 0.7,
      kidneys: 0.66,
      brain: 0.6,
    };
    let sev = 0.28;
    for (const oh of organHits) {
      const w = weights[oh.organId as string] ?? 0.45;
      sev = Math.max(sev, oh.hitType === 'shockwave' ? w * 0.55 : w);
    }
    if (weapon.category === 'rifle' || weapon.isSlug) sev *= 1.18;
    return Math.max(0.2, Math.min(1, sev));
  }

  /** Projects one soaked-cloth decal on a garment mesh; optionally falls back to a flush surface patch */
  private projectClothSoak(
    name: string,
    mesh: AbstractMesh,
    point: Vector3,
    normal: Vector3,
    size: number,
    angle: number,
    mat: StandardMaterial | FabricWickStain['material'],
    fallbackParent: TransformNode,
    allowFallbackPlane = true
  ): Mesh | null {
    const build = (s: number): Mesh | null => {
      let built: Mesh | null = null;
      try {
        mesh.computeWorldMatrix(true);
        built = MeshBuilder.CreateDecal(name, mesh, {
          position: point.clone(),
          normal: normal.clone(),
          size: new Vector3(s, s, Math.max(0.02, size * 0.5)),
          angle,
          cullBackFaces: true,
          localMode: true,
        });
      } catch {
        built = null;
      }
      if (built && built.getTotalVertices() === 0) {
        built.dispose(false, false);
        built = null;
      }
      return built;
    };
    let decal: Mesh | null = build(size);
    if (decal && normal.lengthSquared() > 1e-8) {
      // World-space size normalization so garment soaks match skin decals whatever the sub-mesh's scale
      const n = normal.clone().normalize();
      const sizeFix = normalizeDecalScaleFactor(measureDecalFootprintRadius(decal, point, n), size, size);
      if (sizeFix !== 1) {
        const fixed = build(size * sizeFix);
        if (fixed) {
          decal.dispose(false, false);
          decal = fixed;
        }
      }
    }
    if (!decal) {
      if (!allowFallbackPlane) return null;
      // Fallback surface patch: flush square lifted 1.6 mm along the outward garment normal (texture is soft-edged)
      const marker = new TransformNode(`${name}_mk`, this.scene);
      marker.parent = fallbackParent;
      marker.position.copyFrom(point).addInPlace(normal.scale(0.0016));
      alignUpAxis(marker, normal);
      decal = MeshBuilder.CreatePlane(`${name}_patch`, { size }, this.scene);
      decal.rotation.x = Math.PI / 2;
      decal.rotation.y = angle;
      decal.parent = marker;
      // Disposing the patch must also free its marker
      decal.onDisposeObservable.addOnce(() => {
        if (!marker.isDisposed()) marker.dispose();
      });
    }
    decal.material = mat;
    decal.isPickable = false;
    decal.alphaIndex = GUN_CLOTH_ALPHA_INDEX.soak;
    decal.metadata = { isBloodVisual: true, isWoundDecal: true, isGunClothSoak: true };
    decal.isVisible = false;
    return decal;
  }

  /**
   * Soaks opaque garment layers crossed near entry/exit:
   * - Sheer / transparent garment texels (alpha < 0.5) are skipped completely so bare skin wounds underneath stay crisp.
   * - Opaque clothing layered over bare skin gets a tight localized bullet-hole stain (3.4–5.2 cm) rather than an
   *   oversized blurry soak; clothing-only torsos (no underlying skin) keep the full capillary fabric-wick stain.
   */
  private buildClothSoak(
    shotNumber: number,
    pelletIndex: number,
    pelletOrder: number,
    entry: Vector3,
    tissueDir: Vector3,
    end: Vector3,
    exitDir: Vector3,
    isThroughAndThrough: boolean,
    exitRatio: number,
    severity: number,
    isHeavy: boolean,
    bodyParent: TransformNode,
    soaks: ClothSoakVisual[],
    flows: SurfaceBloodFlow[]
  ): void {
    const shellEntryMesh = this.shellEntryMeshes.get(pelletIndex) ?? null;
    const hasUnderlyingEntrySkin = this.skinEntryHits.has(pelletIndex);
    const isGarment = (m: AbstractMesh): boolean => {
      if (!isOuterShellMesh(m)) return false;
      const cls = (m.metadata as ShellMeta).meshClass;
      return cls === 'clothing' || m === shellEntryMesh;
    };

    const sites: { mesh: AbstractMesh; point: Vector3; normal: Vector3; isExit: boolean; outermost: boolean }[] = [];
    const collect = (origin: Vector3, dir: Vector3, len: number, isExit: boolean): void => {
      const hits = (this.scene.multiPickWithRay(new Ray(origin, dir, len), isGarment) ?? [])
        .filter((h) => h.hit && h.pickedMesh && h.pickedPoint && isOpaqueGarmentHit(h, 0.5))
        .sort((a, b) => (isExit ? b.distance - a.distance : a.distance - b.distance));
      const seen = new Set<AbstractMesh>();
      for (const h of hits) {
        if (seen.has(h.pickedMesh!) || seen.size >= 2) continue;
        seen.add(h.pickedMesh!);
        const n = h.getNormal(true)?.normalize() ?? dir.scale(isExit ? 1 : -1);
        // Outward: against travel at entry, along travel at exit
        if (isExit ? Vector3.Dot(n, dir) < 0 : Vector3.Dot(n, dir) > 0) n.scaleInPlace(-1);
        sites.push({ mesh: h.pickedMesh!, point: h.pickedPoint!.clone(), normal: n, isExit, outermost: seen.size === 1 });
      }
    };
    // Entry window: 8 cm outside -> 2.5 cm inside the entry; exit window: 2.5 cm inside -> 8 cm outside the exit
    collect(entry.subtract(tissueDir.scale(0.08)), tissueDir, 0.105, false);
    if (isThroughAndThrough) collect(end.subtract(exitDir.scale(0.025)), exitDir, 0.105, true);

    const sev = Math.max(0, Math.min(1, severity));
    const smooth = this.graphicsMode === 'smooth';
    sites.forEach((site, sIdx) => {
      const r = hash01(shotNumber, pelletIndex, sIdx + 1);
      const exitScale = site.isExit ? Math.min(1.6, 0.85 + exitRatio * 0.3) : 1;
      const tightOverlay = !site.isExit && hasUnderlyingEntrySkin && shellEntryMesh === null;
      // Tight localized stain (3.4–5.2 cm) when opaque waist/trim cloth sits over bare skin;
      // full fabric-wick stain (10–20 cm) for clothing-only torso shells.
      const extent = tightOverlay
        ? Math.min(0.052, (0.034 + 0.014 * sev) * (0.92 + 0.16 * r))
        : Math.min(0.2, (0.1 + 0.07 * sev) * exitScale * (0.9 + 0.2 * r));
      const tag = `gun_cloth_${shotNumber}_${pelletIndex}_${sIdx}`;
      // Torn fabric hole ~ bullet calibre (+ everted flaps on exit), in canvas half-extent units
      const tearRadius = Math.min(0.22, (0.006 + 0.006 * (isHeavy ? 1 : 0)) / (extent * 0.5)) * (site.isExit ? 1.3 : 1);
      // Layer 1 (soak, translucent) with the crisp torn hole painted as its opaque core; streams (Layer 2) start
      // strictly below the hole so the opening always stays readable
      const stain = new FabricWickStain(this.scene, tag, smooth ? 96 : 144, -3, {
        seed: shotNumber * 31.7 + pelletIndex * 5.3 + sIdx * 1.9,
        severity: tightOverlay ? Math.min(0.45, sev * 0.6) : sev,
        tearRadius,
        isExit: site.isExit,
      });
      stain.setShellAlpha(this.clothShellAlpha);
      const angle = computeGravityDecalAngle(site.normal, r * Math.PI * 2);
      const mesh = this.projectClothSoak(
        tag,
        site.mesh,
        site.point,
        site.normal,
        extent,
        angle,
        stain.material,
        bodyParent,
        !tightOverlay
      );
      if (!mesh) {
        stain.dispose();
        return;
      }
      // Wicking front: entry soaks from penetration onward; exit only once the exit is breached (u >= 0.85)
      soaks.push({ mesh, stain, startU: site.isExit ? 0.86 : 0.37, endU: 1.0 });

      // Gravity streams only from full garment shells (skip on tight waist-trim overlays over bare skin)
      if (tightOverlay || !site.outermost || pelletOrder >= (smooth ? 1 : 2)) return;
      const preset = rivuletPreset(site.isExit ? 'exit' : 'entry', sev, smooth);
      const tearWorld = tearRadius * extent * 0.5 * (site.isExit ? 1.35 : 1);
      flows.push(
        new SurfaceBloodFlow({
          scene: this.scene,
          name: `${tag}_flow`,
          origin: site.point,
          normal: site.normal,
          rimRadius: Math.max(tearWorld * 1.8, extent * (0.32 + 0.22 * sev) * 0.3),
          seed: shotNumber * 13.1 + pelletIndex * 2.7 + sIdx,
          severity: sev,
          streamCount: preset.streamCount,
          // Heavy (rifle / slug / severe organ) wounds streak further down the dress, across the skirt onto the legs
          maxLength: preset.maxLength * (isHeavy ? 1.25 : 1),
          baseWidth: preset.baseWidth * 1.15,
          start: site.isExit ? 0.9 + 0.03 * r : 0.5 + 0.06 * r,
          end: 1.0,
          alphaIndex: GUN_CLOTH_ALPHA_INDEX.flow,
          zOffset: -4,
          lowDetail: smooth,
        })
      );
      const flow = flows[flows.length - 1];
      flow.setParent(bodyParent);
      flow.setShellAlpha(this.clothShellAlpha);
    });
  }


  /** Builds the post-exit high-speed crimson mist wisps, open-ended exit plume, and bullet-tip wet smear */
  private buildExitBlood(
    shotNumber: number,
    pelletIndex: number,
    pelletOrder: number,
    exitDir: Vector3,
    severity: number,
    isHeavy: boolean,
    bulletCore: Mesh,
    shotRoot: TransformNode,
    mist: ExitMistDroplet[]
  ): { cone: Mesh | null; smear: Mesh | null } {
    // Wet crimson smear: thin shell hugging the bullet nose (+Y = travel), inherits yaw/tumble from the core
    bulletCore.computeWorldMatrix(true);
    const ext = bulletCore.getBoundingInfo().boundingBox.extendSize;
    const radial = Math.max(0.0014, Math.max(ext.x, ext.z)) * 1.12;
    const axial = Math.max(0.002, ext.y);
    const smear = MeshBuilder.CreateSphere(`gun_tip_smear_${shotNumber}_${pelletIndex}`, { diameter: 1, segments: 10 }, this.scene);
    smear.material = this.matTipSmear;
    smear.parent = bulletCore;
    smear.position.y = axial * 0.42;
    smear.scaling.set(radial * 2, axial * 1.32, radial * 2);
    smear.isPickable = false;
    smear.isVisible = false;

    const smooth = this.graphicsMode === 'smooth';
    if (pelletOrder >= (smooth ? 1 : 3)) {
      return { cone: null, smear };
    }

    const refUp = Math.abs(exitDir.y) > 0.9 ? new Vector3(1, 0, 0) : Vector3.Up();
    const right = Vector3.Cross(refUp, exitDir).normalize();
    const up = Vector3.Cross(exitDir, right).normalize();
    const baseCount = (isHeavy ? 14 : 9) + Math.round(12 * severity);
    const count = smooth ? Math.max(5, Math.floor(baseCount / 2)) : baseCount;
    const halfAngle = (isHeavy ? 0.2 : 0.14) + 0.08 * severity;
    for (let i = 0; i < count; i++) {
      const h1 = hash01(shotNumber, pelletIndex, i * 3 + 101);
      const h2 = hash01(shotNumber, pelletIndex, i * 3 + 102);
      const h3 = hash01(shotNumber, pelletIndex, i * 3 + 103);
      const ang = h1 * Math.PI * 2;
      const spread = Math.sqrt(h2) * Math.tan(halfAngle);
      const dir = exitDir
        .add(right.scale(Math.cos(ang) * spread))
        .add(up.scale(Math.sin(ang) * spread))
        .normalize();
      const baseScale = (0.0015 + 0.0026 * h3) * (0.85 + 0.35 * severity);
      const m = MeshBuilder.CreateCylinder(
        `gun_exit_mist_${shotNumber}_${pelletIndex}_${i}`,
        { height: 1, diameterTop: 0.35, diameterBottom: 1.0, tessellation: 6, cap: Mesh.NO_CAP },
        this.scene
      );
      m.material = this.projectileAssets.matExitMistWisp;
      m.parent = shotRoot;
      m.isPickable = false;
      m.isVisible = false;
      alignUpAxis(m, dir);
      mist.push({ mesh: m, dir, reach: 0.4 + 0.55 * h2 * h3 + 0.12 * h1, drop: 0.018 + 0.045 * h3, baseScale });
    }

    const cone = this.projectileAssets.buildExitPlumeMesh(
      `gun_exit_mist_cone_${shotNumber}_${pelletIndex}`,
      shotRoot,
      smooth
    );
    alignUpAxis(cone, exitDir);
    cone.metadata = { halfAngle };
    return { cone, smear };
  }

  /** Deterministic f(u) for cloth soak, outer drips, bullet-tip smear and exit mist (scrub-safe both ways) */
  private applyBloodExtras(p: AnimatedPelletVisual, u: number): void {
    for (const s of p.clothSoaks) {
      if (s.mesh.isDisposed()) continue;
      // Radial wicking: canvas threshold over u (sqrt-like fast-then-slow capillary spread), never mesh scaling
      const x = Math.max(0, Math.min(1, (u - s.startU) / Math.max(0.01, s.endU - s.startU)));
      const soak = u < s.startU ? 0 : 0.04 + 0.96 * (1 - Math.pow(1 - x, 1.7));
      s.mesh.isVisible = s.stain.setSoak(soak);
    }
    for (const f of p.clothFlows) f.apply(u);

    // Exit breach: strictly t >= BULLET_EXIT_T on a through-and-through track
    const exitT = p.isThroughAndThrough ? (u - BULLET_EXIT_T) / (1 - BULLET_EXIT_T) : -1;
    const breached = exitT >= 0 && u < 0.99;
    if (p.tipSmearMesh && !p.tipSmearMesh.isDisposed()) {
      p.tipSmearMesh.isVisible = breached;
      if (breached) p.tipSmearMesh.visibility = Math.min(1, 0.35 + exitT * 4) * (0.55 + 0.35 * p.bleedSeverity);
    }
    for (const m of p.exitMist) {
      if (m.mesh.isDisposed()) continue;
      if (!breached || exitT < 0.01 || exitT >= 0.52) {
        m.mesh.isVisible = false;
        continue;
      }
      const distScale = p.exitTravelDist * m.reach;
      const travel = distScale * Math.pow(exitT, 0.85);
      const w = m.baseScale * (1.15 + exitT * 2.2);
      const len = m.baseScale * (7.5 - 3.2 * exitT);
      m.mesh.isVisible = true;
      m.mesh.position.set(
        p.end.x + m.dir.x * travel,
        p.end.y + m.dir.y * travel - m.drop * exitT * exitT,
        p.end.z + m.dir.z * travel
      );
      const dTravel = distScale * 0.85 * Math.pow(Math.max(0.02, exitT), -0.15);
      this.scratchLerpPos.set(
        m.dir.x * dTravel,
        m.dir.y * dTravel - 2 * m.drop * exitT,
        m.dir.z * dTravel
      );
      if (this.scratchLerpPos.lengthSquared() > 1e-8) {
        alignUpAxis(m.mesh, this.scratchLerpPos);
      }
      m.mesh.scaling.set(w, len, w);
      m.mesh.visibility = Math.pow(Math.max(0, 1 - exitT / 0.52), 1.35) * (0.42 + 0.28 * p.bleedSeverity);
    }
    if (p.exitMistCone && !p.exitMistCone.isDisposed()) {
      const showCone = breached && exitT > 0.01 && exitT < 0.48;
      p.exitMistCone.isVisible = showCone;
      if (showCone) {
        const len = Math.max(0.01, p.exitTravelDist * exitT * 0.85);
        const halfAngle = (p.exitMistCone.metadata?.halfAngle as number) ?? 0.16;
        const diam = Math.max(0.008, 2 * Math.tan(halfAngle) * len);
        p.exitMistCone.scaling.set(diam, len, diam);
        p.exitMistCone.position.copyFrom(p.end);
        // Fast-dissipating translucent exit mist: peaks right after breach and clears cleanly by exitT 0.48
        p.exitMistCone.visibility = Math.sin((exitT / 0.48) * Math.PI) * (0.48 + 0.3 * p.bleedSeverity);
      }
    }
  }

  /** Builds a tapered semi-translucent wound channel ribbon (pinched smoothly to zero at both ends so nothing clips skin) */
  private buildTaperedChannelMesh(
    name: string,
    weapon: WeaponSpec,
    isThroughAndThrough: boolean,
    exitRatio: number,
    parent: TransformNode,
    chordLength: number
  ): Mesh {
    const entryR = Math.max(0.0038, (weapon.permanentCavityMm / 1000) * 0.42);
    const rings = 14;
    const radial = 12;
    const pathArray: Vector3[][] = [];
    // Strictly inside [entry, exit]: y spans [inset, 1 - inset], radius is chord-capped, and both ends pinch to 0
    const chord = Math.max(0.002, chordLength);
    const inset = Math.min(0.14, Math.max(0.04, 0.006 / chord));
    const maxR = Math.min(0.018, Math.max(0.0015, chord * 0.11));

    for (let i = 0; i <= rings; i++) {
      const t = i / rings; // 0 = entry end, 1 = far end (both strictly inside chord)
      let radiusFactor = 1.0;
      if (isThroughAndThrough) {
        const belly = weapon.highVelocityYaw ? 0.75 * Math.sin(t * Math.PI) : 0.25 * Math.sin(t * Math.PI);
        const exitFlare = Math.pow(t, 1.45) * (Math.min(2.6, exitRatio) - 1.0);
        radiusFactor = 1.0 + belly + exitFlare;
      } else {
        const expand = weapon.expandsOnImpact ? 0.72 * Math.sin(Math.pow(t, 0.75) * Math.PI) : 0.28 * Math.sin(t * Math.PI);
        const stopTaper = t > 0.88 ? Math.max(0.35, 1 - (t - 0.88) * 5) : 1.0;
        radiusFactor = (1.0 + expand) * stopTaper;
      }

      const endEnv = smooth01(t / 0.22) * smooth01((1 - t) / 0.22);
      const r = Math.min(maxR, entryR * radiusFactor) * endEnv;
      const y = inset + t * (1 - 2 * inset);
      const ring: Vector3[] = [];
      for (let j = 0; j <= radial; j++) {
        const a = (j / radial) * Math.PI * 2;
        ring.push(new Vector3(Math.cos(a) * r, y, Math.sin(a) * r));
      }
      pathArray.push(ring);
    }

    const mesh = MeshBuilder.CreateRibbon(
      name,
      {
        pathArray,
        closeArray: false,
        closePath: false,
        sideOrientation: Mesh.DOUBLESIDE,
      },
      this.scene
    );
    mesh.material = this.matChannel;
    mesh.parent = parent;
    mesh.isPickable = false;
    return mesh;
  }

  private createPinElement(text: string, variant: 'entry' | 'exit' | 'retained'): HTMLDivElement {
    const el = document.createElement('div');
    el.className = `ballistic-pin pin-${variant}`;
    el.textContent = text;
    el.style.opacity = '0';
    this.pinsOverlayEl.appendChild(el);
    return el;
  }

  private spawnShotVisuals(
    report: ShotReport,
    baseRay: Ray,
    muzzleOrigin?: Vector3
  ): void {
    // Snap the previous shot's wounds to t = 1.0 so they never vanish when a new shot is fired
    this.woundVisuals.commitLatestToFinal();
    // Finalize any earlier in-progress shot and free its transient flight meshes
    for (let i = 0; i < this.shotVisuals.length; i++) {
      const prevSv = this.shotVisuals[i];
      if (prevSv.playing || prevSv.progress < 1) {
        prevSv.playing = false;
        prevSv.progress = 1;
        this.applyShotAtProgress(prevSv, 1, false);
      }
      this.disposeTransientFlightMeshes(prevSv);
    }

    const shotRoot = new TransformNode(`shot_visual_${report.shotNumber}`, this.scene);
    shotRoot.parent = this.shotsRoot;

    const bodyShotRoot = new TransformNode(`shot_body_visual_${report.shotNumber}`, this.scene);
    bodyShotRoot.parent = this.bodyShotsRoot;

    const { bulletMat: matSeeThroughBullet, pathMat: matSeeThroughPath } =
      this.projectileAssets.createSeeThroughMaterialPair(report.shotNumber);

    const pellets: AnimatedPelletVisual[] = [];
    const pins: PinItem[] = [];
    const weapon = report.weapon;
    const baseDir = baseRay.direction.clone().normalize();
    const isContact = report.forensic.isContactRange;

    const hitProjectiles = report.projectiles.filter((p) => p.hitCharacter && p.entryPoint && p.endPoint);

    // Zero-Kink Sightline Alignment: compute a collinear air-flight origin strictly along the camera picking ray
    const airFlightDist = isContact
      ? 0.22
      : Math.min(1.05, Math.max(0.42, report.ballistics.distanceMeters * 0.28));
    const primaryEntryPt =
      hitProjectiles.length > 0 && hitProjectiles[0].entryPoint
        ? new Vector3(
            hitProjectiles[0].entryPoint.x,
            hitProjectiles[0].entryPoint.y,
            hitProjectiles[0].entryPoint.z
          )
        : null;
    const shotgunApex =
      weapon.pelletCount > 1 && primaryEntryPt
        ? primaryEntryPt.subtract(baseDir.scale(airFlightDist))
        : null;
    const hasValidMuzzle =
      muzzleOrigin !== undefined &&
      Number.isFinite(muzzleOrigin.x) &&
      Number.isFinite(muzzleOrigin.y) &&
      Number.isFinite(muzzleOrigin.z);

    const rangeTier = report.forensic.rangeTier;
    const maxDetailedPellets =
      this.graphicsMode === 'smooth'
        ? weapon.ammoId === 'shotgun_birdshot'
          ? 6
          : 8
        : weapon.ammoId === 'shotgun_birdshot'
          ? 10
          : 12;

    // Tracked (primary) projectile: the pellet closest to the aim axis (single-projectile weapons => 0)
    const ammoCategory = resolveAmmoCategory(weapon);
    let primaryIdx = 0;
    if (hitProjectiles.length > 1) {
      let best = -Infinity;
      hitProjectiles.forEach((proj, i) => {
        const v = new Vector3(proj.entryPoint!.x, proj.entryPoint!.y, proj.entryPoint!.z).subtract(baseRay.origin);
        const len = v.length();
        const dot = len > 1e-6 && Number.isFinite(len) ? Vector3.Dot(v, baseDir) / len : -Infinity;
        if (dot > best) {
          best = dot;
          primaryIdx = i;
        }
      });
    }

    hitProjectiles.forEach((proj, idx) => {
      const isDetailed = idx < maxDetailedPellets;
      const isPrimaryPellet = idx === primaryIdx;
      const entry = new Vector3(proj.entryPoint!.x, proj.entryPoint!.y, proj.entryPoint!.z);
      const end = new Vector3(proj.endPoint!.x, proj.endPoint!.y, proj.endPoint!.z);
      const deflectionPoint = proj.deflectionPoint
        ? new Vector3(proj.deflectionPoint.x, proj.deflectionPoint.y, proj.deflectionPoint.z)
        : null;

      const seg1Vec = deflectionPoint ? deflectionPoint.subtract(entry) : end.subtract(entry);
      const seg1Length = Math.max(0.002, seg1Vec.length());
      const tissueDir = seg1Vec.lengthSquared() > 1e-6 ? seg1Vec.normalize() : baseDir.clone();

      const seg2Vec = deflectionPoint ? end.subtract(deflectionPoint) : Vector3.Zero();
      const seg2Length = deflectionPoint ? Math.max(0.002, seg2Vec.length()) : 0;
      const seg2Dir =
        deflectionPoint && seg2Vec.lengthSquared() > 1e-6 ? seg2Vec.normalize() : tissueDir.clone();

      const channelLength = Math.max(0.002, seg1Length + seg2Length);
      const deflectFrac = deflectionPoint ? Math.max(0.08, Math.min(0.92, seg1Length / channelLength)) : 1.0;
      const yawStartFrac =
        weapon.highVelocityYaw && (weapon.yawDepthCm ?? 0) > 0
          ? Math.max(0.12, Math.min(0.82, ((weapon.yawDepthCm ?? 10.5) / 100) / channelLength))
          : 1.5;

      let boneFrac: number | null = null;
      if (proj.hitBone) {
        if (deflectionPoint && isDetailed) {
          boneFrac = deflectFrac;
        } else {
          const boneHit = proj.organHits.find(
            (oh) =>
              (oh.organId === 'ribcage' || oh.organId === 'spine') &&
              (oh.hitType === 'direct' || oh.hitType === 'fragment')
          );
          boneFrac = boneHit ? Math.max(0.08, Math.min(0.9, boneHit.normalizedTrackT)) : 0.35;
        }
      }

      // Launch bullet & air tracer directly from the 3D weapon muzzle_point when valid
      const useMuzzleOrigin =
        hasValidMuzzle && Vector3.DistanceSquared(muzzleOrigin!, entry) > 0.0016;
      const startMuzzle = useMuzzleOrigin
        ? muzzleOrigin!.clone()
        : shotgunApex
          ? shotgunApex.clone()
          : entry.subtract(tissueDir.scale(airFlightDist));
      const airVec = entry.subtract(startMuzzle);
      const airDir = airVec.lengthSquared() > 1e-6 ? airVec.normalize() : tissueDir.clone();
      const exitTravelDist =
        0.24 + 0.22 * clamp01(proj.residualVelocityMs / Math.max(1, report.ballistics.impactVelocityMs));
      const exitOut = end.add(seg2Dir.scale(exitTravelDist));

      // 1. Caliber-accurate metallic PBR Bullet + tight halo + occluded X-Ray-OFF heat proxy
      const builtBullet = this.projectileAssets.buildBulletModel(
        weapon,
        `bullet_${report.shotNumber}_${proj.pelletIndex}`,
        shotRoot,
        isDetailed ? matSeeThroughBullet : null,
        isDetailed
      );
      const {
        root: bulletRoot,
        core: bulletCore,
        jhpPetals,
        haloMesh,
        seeThroughMesh: seeThroughBulletMesh,
        caliberRadius,
        bulletLength,
        overviewScaleCap,
      } = builtBullet;
      bulletRoot.position.copyFrom(startMuzzle);
      alignUpAxis(bulletRoot, airDir);

      // 1a. Deterministic non-linear bullet kinematics + deformation / helical wake rig (pure f(u))
      const kinematics = createBulletKinematics({
        muzzle: startMuzzle,
        entry,
        deflection: deflectionPoint && isDetailed ? deflectionPoint : null,
        deflectFrac,
        end,
        exitOut,
        airDir,
        tissueDir,
        seg2Dir,
        isRetained: proj.isRetained,
        isThroughAndThrough: proj.isThroughAndThrough,
        impactVelocityMs: report.ballistics.impactVelocityMs,
        residualVelocityMs: proj.residualVelocityMs,
        hitBone: proj.hitBone,
        boneFrac,
        expandsOnImpact: weapon.expandsOnImpact,
        isRifle: weapon.category === 'rifle',
      });
      const deformRig =
        ammoCategory !== 'shotgun' || isPrimaryPellet
          ? new BulletDeformationRig({
              scene: this.scene,
              category: ammoCategory,
              kinematics,
              bulletRoot,
              bulletCore,
              jhpPetals,
              fragmentParent: shotRoot,
              jacketMaterial: this.projectileAssets.matCopperPBR,
              leadMaterial: this.projectileAssets.matLeadPBR,
              caliberRadius,
              bulletLength,
              muzzleVelocityMs: report.ballistics.impactVelocityMs,
              isSlug: Boolean(weapon.isSlug),
              helicalWakeMaterial: this.projectileAssets.matHelicalWake,
              seed: report.shotNumber * 7919 + proj.pelletIndex * 104729 + 17,
              hitBone: proj.hitBone,
              yawStartFrac,
              isPrimary: isPrimaryPellet,
            })
          : null;

      // 1b. Velocity-accurate Fresnel Mach Shock Cone (none for subsonic .45 ACP, wide shimmer for 9mm, crisp supersonic cone for rifles)
      let machConeMesh: Mesh | null = null;
      let machPeakAlpha = 0;
      if (isPrimaryPellet) {
        const machSpec = this.projectileAssets.buildMachCone(
          `mach_cone_${report.shotNumber}`,
          report.ballistics.impactVelocityMs,
          caliberRadius,
          this.graphicsMode === 'smooth'
        );
        if (machSpec) {
          machConeMesh = machSpec.mesh;
          machPeakAlpha = machSpec.peakAlpha;
          machConeMesh.parent = bulletRoot;
          machConeMesh.position.set(0, bulletLength * 0.45, 0);
        }
      }

      // 2. Sleek Tapering Luminous Air Flight Tracer (world space)
      const airTracerMesh = MeshBuilder.CreateCylinder(
        `air_tracer_${report.shotNumber}_${proj.pelletIndex}`,
        {
          height: 1,
          diameterTop: Math.max(0.0014, caliberRadius * 0.55),
          diameterBottom: 0.0005,
          tessellation: 8,
          cap: Mesh.NO_CAP,
        },
        this.scene
      );
      airTracerMesh.material = this.projectileAssets.matTracer;
      airTracerMesh.parent = shotRoot;
      airTracerMesh.isPickable = false;
      airTracerMesh.isVisible = false;
      alignUpAxis(airTracerMesh, airDir);

      // 2b. Occluded X-Ray-OFF directional path core (body-attached)
      let seeThroughPathMesh: Mesh | null = null;
      let seeThroughPathMesh2: Mesh | null = null;
      if (isDetailed) {
        seeThroughPathMesh = MeshBuilder.CreateCylinder(
          `xrayoff_path_${report.shotNumber}_${proj.pelletIndex}`,
          { height: 1, diameterTop: 0.0022, diameterBottom: 0.0028, tessellation: 8 },
          this.scene
        );
        seeThroughPathMesh.material = matSeeThroughPath;
        seeThroughPathMesh.renderingGroupId = BULLET_XRAY_OFF_GROUP;
        seeThroughPathMesh.parent = bodyShotRoot;
        seeThroughPathMesh.isPickable = false;
        seeThroughPathMesh.isVisible = false;

        if (deflectionPoint) {
          seeThroughPathMesh2 = MeshBuilder.CreateCylinder(
            `xrayoff_path2_${report.shotNumber}_${proj.pelletIndex}`,
            { height: 1, diameterTop: 0.0022, diameterBottom: 0.0028, tessellation: 8 },
            this.scene
          );
          seeThroughPathMesh2.material = matSeeThroughPath;
          seeThroughPathMesh2.renderingGroupId = BULLET_XRAY_OFF_GROUP;
          seeThroughPathMesh2.parent = bodyShotRoot;
          seeThroughPathMesh2.isPickable = false;
          seeThroughPathMesh2.isVisible = false;
        }
      }

      // 3. Tapered Semi-Translucent Permanent Wound Channel (body-attached -> moves with subjectRig!)
      const channelMesh = this.buildTaperedChannelMesh(
        `channel_${report.shotNumber}_${proj.pelletIndex}`,
        weapon,
        deflectionPoint ? false : proj.isThroughAndThrough,
        deflectionPoint ? 1.4 : proj.exitToEntryRatio,
        bodyShotRoot,
        seg1Length
      );
      channelMesh.position.copyFrom(entry);
      alignUpAxis(channelMesh, tissueDir);
      channelMesh.scaling.set(1, 0.001, 1);
      channelMesh.isVisible = false;

      let channelMesh2: Mesh | null = null;
      if (deflectionPoint && isDetailed) {
        channelMesh2 = this.buildTaperedChannelMesh(
          `channel2_${report.shotNumber}_${proj.pelletIndex}`,
          weapon,
          proj.isThroughAndThrough,
          proj.exitToEntryRatio,
          bodyShotRoot,
          seg2Length
        );
        channelMesh2.position.copyFrom(deflectionPoint);
        alignUpAxis(channelMesh2, seg2Dir);
        channelMesh2.scaling.set(1, 0.001, 1);
        channelMesh2.isVisible = false;
      }

      // 4. Procedural Forensic Entry Wound Decal (body-attached -> moves with subjectRig!)
      const entryMarker = new TransformNode(`entry_mk_${report.shotNumber}_${proj.pelletIndex}`, this.scene);
      entryMarker.parent = bodyShotRoot;
      const eNorm = proj.entryNormal
        ? new Vector3(proj.entryNormal.x, proj.entryNormal.y, proj.entryNormal.z).normalize()
        : tissueDir.scale(-1);
      entryMarker.position.copyFrom(entry).addInPlace(eNorm.scale(0.0032));
      alignUpAxis(entryMarker, eNorm);

      const entryBaseDiam = Math.max(
        weapon.ammoId === 'shotgun_birdshot' ? 0.012 : 0.018,
        Math.min(0.026, (weapon.permanentCavityMm / 1000) * 2.2)
      );
      const rawEntryDecalSize =
        rangeTier === 'contact'
          ? entryBaseDiam * 1.65
          : rangeTier === 'close'
            ? entryBaseDiam * 1.45
            : rangeTier === 'intermediate'
              ? entryBaseDiam * 1.25
              : entryBaseDiam;
      const entryDecalSize = Math.min(0.036, rawEntryDecalSize);
      entryMarker.setEnabled(false);

      // 4b. Subtle Slow-Mo Skin Kinetic Ripple at Entry (High graphics mode only, tight diameter so zero slim-torso protrusion)
      let entryRippleMesh: Mesh | null = null;
      if (this.graphicsMode === 'high' && isPrimaryPellet) {
        entryRippleMesh = MeshBuilder.CreateTorus(
          `entry_ripple_${report.shotNumber}`,
          { diameter: 0.022, thickness: 0.0016, tessellation: 20 },
          this.scene
        );
        entryRippleMesh.material = this.matSkinRipple;
        entryRippleMesh.parent = entryMarker;
        entryRippleMesh.position.y = 0.0022;
        entryRippleMesh.isPickable = false;
        entryRippleMesh.isVisible = false;
      }

      // 4c. Forensic wounds: asymmetric exit decal + rim fragments, close-range ENTRY fouling,
      // and near-exit subcutaneous bulge + X-Ray-only retained bullet (timeline driven by setShotProgress)
      const woundResult = isDetailed
        ? this.woundVisuals.spawnWound({
            shotId: report.shotNumber,
            pelletIndex: proj.pelletIndex,
            isPrimaryPellet,
            weapon,
            distanceMeters: report.ballistics.distanceMeters,
            hitBone: proj.hitBone,
            residualVelocityMs: proj.residualVelocityMs,
            isThroughAndThrough: proj.isThroughAndThrough,
            isRetained: proj.isRetained,
            entryPoint: entry,
            entryNormal: eNorm,
            entryDirection: tissueDir,
            entrySkinOverride: this.skinEntryHits.get(proj.pelletIndex) ?? null,
            exitPoint: proj.isThroughAndThrough && proj.exitPoint ? end : null,
            exitNormal:
              proj.isThroughAndThrough && proj.exitNormal
                ? new Vector3(proj.exitNormal.x, proj.exitNormal.y, proj.exitNormal.z).normalize()
                : null,
            exitDirection: seg2Dir,
            retainedEnd: proj.isRetained ? end : null,
            trackLengthCm: proj.trackLengthCm,
            bodyParent: bodyShotRoot,
            entryDiameter: entryDecalSize,
            impactEnergy01: Math.max(
              0,
              Math.min(
                1,
                (0.5 * (weapon.projectileMassGrams / 1000) * report.ballistics.impactVelocityMs ** 2) / 2400
              )
            ),
          })
        : null;

      // 5. Exit Wound Marker + Post-Exit Tracer + Velocity-Stretched Teardrop Spray
      let exitMarker: TransformNode | null = null;
      let exitTentMesh: Mesh | null = null;
      let postExitTailMesh: Mesh | null = null;
      const sprayDroplets: SprayDroplet[] = [];
      const boneShards: BoneFragmentVisual[] = [];
      const snowstormMeshes: Mesh[] = [];

      if (proj.isThroughAndThrough && proj.exitPoint && isDetailed) {
        exitMarker = new TransformNode(`exit_mk_${report.shotNumber}_${proj.pelletIndex}`, this.scene);
        exitMarker.parent = bodyShotRoot;
        const xNorm = proj.exitNormal
          ? new Vector3(proj.exitNormal.x, proj.exitNormal.y, proj.exitNormal.z).normalize()
          : seg2Dir.clone();
        exitMarker.position.copyFrom(end).addInPlace(xNorm.scale(0.0038));
        alignUpAxis(exitMarker, xNorm);

        const exitDiam = Math.min(0.052, entryBaseDiam * Math.min(2.6, proj.exitToEntryRatio) * 1.12);
        exitMarker.setEnabled(false);

        // 5a. Exit rupture eversion micro-mound (strictly gated to t >= BULLET_EXIT_T)
        if (this.graphicsMode === 'high' && isPrimaryPellet) {
          exitTentMesh = MeshBuilder.CreateCylinder(
            `exit_tent_${report.shotNumber}`,
            {
              height: 0.005,
              diameterTop: Math.max(0.007, exitDiam * 0.28),
              diameterBottom: Math.max(0.022, exitDiam * 0.72),
              tessellation: 14,
            },
            this.scene
          );
          exitTentMesh.material = this.matSkinTent;
          exitTentMesh.parent = bodyShotRoot;
          exitTentMesh.position.copyFrom(end).addInPlace(xNorm.scale(0.0032));
          alignUpAxis(exitTentMesh, xNorm);
          exitTentMesh.isPickable = false;
          exitTentMesh.isVisible = false;
        }

        // Sleek Post-Exit Luminous Tracer Streak (world space)
        postExitTailMesh = MeshBuilder.CreateCylinder(
          `post_exit_tail_${report.shotNumber}_${proj.pelletIndex}`,
          {
            height: 1,
            diameterTop: Math.max(0.0014, caliberRadius * 0.5),
            diameterBottom: 0.0005,
            tessellation: 8,
            cap: Mesh.NO_CAP,
          },
          this.scene
        );
        postExitTailMesh.material = this.projectileAssets.matTracer;
        postExitTailMesh.parent = shotRoot;
        postExitTailMesh.isPickable = false;
        postExitTailMesh.position.copyFrom(end);
        alignUpAxis(postExitTailMesh, seg2Dir);
        postExitTailMesh.isVisible = false;

        // Post-exit velocity-stretched crimson teardrops (never solid round balls)
        if (idx < (this.graphicsMode === 'smooth' ? 1 : 3)) {
          const refUp = Math.abs(seg2Dir.y) > 0.9 ? new Vector3(1, 0, 0) : Vector3.Up();
          const spRight = Vector3.Cross(refUp, seg2Dir).normalize();
          const spUp = Vector3.Cross(seg2Dir, spRight).normalize();
          const baseDrops = weapon.category === 'rifle' || weapon.isSlug ? 10 : 6;
          const dropletCount = this.graphicsMode === 'smooth' ? Math.max(3, Math.floor(baseDrops / 2)) : baseDrops;
          for (let d = 0; d < dropletCount; d++) {
            const ang = (d / dropletCount) * Math.PI * 2 + d * 0.4;
            const spread = 0.14 + (d % 4) * 0.11;
            const dDir = seg2Dir
              .add(spRight.scale(Math.cos(ang) * spread))
              .add(spUp.scale(Math.sin(ang) * spread))
              .normalize();
            const h = hash01(report.shotNumber, proj.pelletIndex, d * 7 + 19);
            const drop = this.projectileAssets.buildExitTeardropMesh(
              `spray_${report.shotNumber}_${proj.pelletIndex}_${d}`,
              shotRoot
            );
            sprayDroplets.push({ mesh: drop, dir: dDir, speed: 0.2 + (d % 5) * 0.055, h });
          }
        }
      }

      // 5b. Secondary Bone Fragment Shards (body-attached, X-Ray only)
      if (isDetailed) {
        proj.boneFragments.forEach((frag, fIdx) => {
          const fOrig = new Vector3(frag.origin.x, frag.origin.y, frag.origin.z);
          const fEnd = new Vector3(frag.end.x, frag.end.y, frag.end.z);
          const fVec = fEnd.subtract(fOrig);
          const fLen = Math.max(0.015, fVec.length());
          const fDir = fVec.lengthSquared() > 1e-6 ? fVec.normalize() : seg2Dir.clone();

          const shardMesh = MeshBuilder.CreateBox(
            `bone_shard_${report.shotNumber}_${proj.pelletIndex}_${fIdx}`,
            { width: 0.005, height: 0.011, depth: 0.0035 },
            this.scene
          );
          shardMesh.material = this.matBoneShard;
          shardMesh.parent = bodyShotRoot;
          shardMesh.isPickable = false;
          shardMesh.isVisible = false;
          shardMesh.position.copyFrom(fOrig);
          alignUpAxis(shardMesh, fDir);

          const trailMesh = MeshBuilder.CreateCylinder(
            `bone_trail_${report.shotNumber}_${proj.pelletIndex}_${fIdx}`,
            { height: 1, diameterTop: 0.0014, diameterBottom: 0.0026, tessellation: 6 },
            this.scene
          );
          trailMesh.material = this.matBoneTrail;
          trailMesh.parent = bodyShotRoot;
          trailMesh.isPickable = false;
          trailMesh.isVisible = false;
          trailMesh.position.copyFrom(fOrig);
          alignUpAxis(trailMesh, fDir);

          boneShards.push({
            origin: fOrig,
            end: fEnd,
            dir: fDir,
            length: fLen,
            shardMesh,
            trailMesh,
          });
        });
      }

      // 5c. Lead Snowstorm Metallic Micro-Fragments (body-attached, X-Ray only)
      if (weapon.fragmentsOnImpact && isPrimaryPellet) {
        const refUp = Math.abs(tissueDir.y) > 0.9 ? new Vector3(1, 0, 0) : Vector3.Up();
        const sRight = Vector3.Cross(refUp, tissueDir).normalize();
        const sUp = Vector3.Cross(tissueDir, sRight).normalize();
        const rawCount = weapon.ammoId === 'pistol_frangible' ? 10 : 7;
        const fleckCount = this.graphicsMode === 'smooth' ? Math.max(4, Math.floor(rawCount / 2)) : rawCount;
        for (let k = 0; k < fleckCount; k++) {
          const fracAlong =
            weapon.ammoId === 'pistol_frangible'
              ? 0.2 + (k / fleckCount) * 0.72
              : Math.min(0.92, Math.max(0.35, yawStartFrac) + (k / fleckCount) * 0.45);
          const radialSpread = (weapon.ammoId === 'pistol_frangible' ? 0.028 : 0.022) * (0.4 + (k % 4) * 0.25);
          const ang = k * 2.39996;
          const centerPt = Vector3.Lerp(entry, end, fracAlong);
          const pos = centerPt
            .add(sRight.scale(Math.cos(ang) * radialSpread))
            .add(sUp.scale(Math.sin(ang) * radialSpread));
          const fleck = MeshBuilder.CreateBox(
            `snowstorm_${report.shotNumber}_${k}`,
            { width: 0.0038, height: 0.0046, depth: 0.0028 },
            this.scene
          );
          fleck.material = this.matLeadSnowstorm;
          fleck.parent = bodyShotRoot;
          fleck.isPickable = false;
          fleck.isVisible = false;
          fleck.position.copyFrom(pos);
          fleck.rotation.set(k * 0.8, k * 1.1, k * 0.5);
          fleck.metadata = { appearFrac: fracAlong };
          snowstormMeshes.push(fleck);
        }
      }

      // 6. C1-Smooth Fusiform Temporary Cavity Spindle (strictly X-Ray only, zero-clamped at both poles)
      let tempCavityMesh: Mesh | null = null;
      const chordDist = Vector3.Distance(entry, end);
      const tempCavityTargetRadius = Math.min(
        0.042,
        report.ballistics.effectiveTempCavityCm / 100,
        Math.max(0.003, chordDist * 0.28)
      );
      const tempCavityHalfLen = Math.max(
        0.002,
        Math.min(chordDist * 0.44, Math.max(0.024, channelLength * 0.44))
      );

      if (report.ballistics.effectiveTempCavityCm >= 2.0 && isDetailed) {
        tempCavityMesh = this.projectileAssets.buildTempCavitySpindle(
          `temp_cavity_${report.shotNumber}_${proj.pelletIndex}`,
          bodyShotRoot,
          this.matTempCavity,
          this.graphicsMode === 'smooth'
        );
        tempCavityMesh.position.copyFrom(Vector3.Lerp(entry, end, 0.5));
        alignUpAxis(tempCavityMesh, tissueDir);
        tempCavityMesh.scaling.set(0.001, 0.001, 0.001);
        tempCavityMesh.isVisible = false;
      }

      // 7. Crisp Retina HTML Pins (attach to primary projectile so mobile screen stays uncluttered!)
      if (isPrimaryPellet) {
        pins.push({
          el: this.createPinElement(
            hitProjectiles.length > 1 ? `เข้า (×${hitProjectiles.length})` : 'เข้า',
            'entry'
          ),
          worldPos: entry.clone(),
          appearAtU: BULLET_IMPACT_T,
        });
        if (proj.isThroughAndThrough && proj.exitPoint) {
          pins.push({
            el: this.createPinElement(`ออก • ใหญ่กว่าเข้า ${proj.exitToEntryRatio.toFixed(1)}×`, 'exit'),
            worldPos: end.clone(),
            appearAtU: BULLET_EXIT_T,
          });
        } else if (proj.isRetained) {
          pins.push({
            el: this.createPinElement(`ฝังใน • ลึก ${proj.trackLengthCm.toFixed(1)} ซม.`, 'retained'),
            worldPos: end.clone(),
            appearAtU: BULLET_EXIT_T,
          });
        }
      }

      // 5d. Clothing-only torsos / dresses: soaked cloth decals + outer drips, exit mist + bullet-tip smear
      const bleedSeverity = this.computeGunBleedSeverity(weapon, proj.organHits);
      const clothSoaks: ClothSoakVisual[] = [];
      const clothFlows: SurfaceBloodFlow[] = [];
      const exitMist: ExitMistDroplet[] = [];
      let tipSmearMesh: Mesh | null = null;
      let exitMistCone: Mesh | null = null;
      if (isDetailed && idx < (this.graphicsMode === 'smooth' ? 3 : 6)) {
        this.buildClothSoak(
          report.shotNumber,
          proj.pelletIndex,
          idx,
          entry,
          tissueDir,
          end,
          seg2Dir,
          proj.isThroughAndThrough,
          proj.exitToEntryRatio,
          bleedSeverity,
          weapon.category === 'rifle' || Boolean(weapon.isSlug),
          bodyShotRoot,
          clothSoaks,
          clothFlows
        );
      }
      if (proj.isThroughAndThrough && proj.exitPoint && isDetailed) {
        const exitBlood = this.buildExitBlood(
          report.shotNumber,
          proj.pelletIndex,
          idx,
          seg2Dir,
          bleedSeverity,
          weapon.category === 'rifle' || Boolean(weapon.isSlug),
          bulletCore,
          shotRoot,
          exitMist
        );
        tipSmearMesh = exitBlood.smear;
        exitMistCone = exitBlood.cone;
      }

      pellets.push({
        muzzleOrigin: startMuzzle,
        entry,
        deflectionPoint,
        deflectFrac,
        end,
        exitOut,
        airDir,
        tissueDir,
        seg2Dir,
        seg1Length,
        seg2Length,
        channelLength,
        isThroughAndThrough: proj.isThroughAndThrough,
        isRetained: proj.isRetained,
        isRifle: weapon.category === 'rifle',
        isJhp: weapon.expandsOnImpact,
        isShotgun: weapon.category === 'shotgun' && !weapon.isSlug,
        bulletRoot,
        bulletCore,
        jhpPetals,
        haloMesh,
        seeThroughBulletMesh,
        seeThroughPathMesh,
        seeThroughPathMesh2,
        caliberRadius,
        bulletLength,
        overviewScaleCap,
        machPeakAlpha,
        exitTravelDist,
        hasSubcutaneousBullet: Boolean(woundResult?.hasSubcutaneousBullet),
        airTracerMesh,
        channelMesh,
        channelMesh2,
        postExitTailMesh,
        entryMarker,
        exitMarker,
        tempCavityMesh,
        tempCavityTargetRadius,
        channelShown: false,
        channel2Shown: false,
        tempCavityHalfLen,
        sprayDroplets,
        boneShards,
        snowstormMeshes,
        machConeMesh,
        entryRippleMesh,
        exitTentMesh,
        yawStartFrac,
        organHits: proj.organHits,
        bleedSeverity,
        clothSoaks,
        clothFlows,
        tipSmearMesh,
        exitMist,
        exitMistCone,
        pelletIndex: proj.pelletIndex,
        kinematics,
        deformRig,
      });
    });

    const record: ShotVisualRecord = {
      shotNumber: report.shotNumber,
      root: shotRoot,
      bodyRoot: bodyShotRoot,
      pellets,
      pins,
      progress: 0,
      duration: SPEED_DURATIONS_SEC[this.slowMoSpeed],
      playing: true,
      ammo: ammoCategory,
      primaryPellet: pellets[primaryIdx] ?? pellets[0] ?? null,
      matSeeThroughBullet,
      matSeeThroughPath,
    };

    this.shotVisuals.push(record);

    if (this.traumaRegistry) {
      const slot = this.traumaRegistry.allocateSlot('firearm');
      const damagedOrgans: CommittedOrganDamage[] = [
        ...report.directOrgans.map((organId) => ({ organId, hitType: 'direct' as const })),
        ...report.fragmentOrgans.map((organId) => ({ organId, hitType: 'fragment' as const })),
        ...report.shockwaveOrgans.map((organId) => ({ organId, hitType: 'shockwave' as const })),
      ];
      const organKeySet = new Set<string>();
      const vesselSet = new Set<string>();
      const boneSet = new Set<string>();
      const boneMarkSet = new Set<'score' | 'kerf' | 'fracture' | 'perforation'>();

      for (const proj of report.projectiles) {
        if (!proj.hitCharacter) continue;
        for (const oh of proj.organHits) {
          if (oh.organId === 'lungs') {
            organKeySet.add(oh.entryPoint.x >= 0 ? 'lung_right' : 'lung_left');
          } else if (oh.organId === 'aorta') {
            vesselSet.add('aorta');
          } else if (oh.organId === 'ribcage' || oh.organId === 'spine') {
            boneSet.add(oh.organId);
            if (oh.hitType === 'direct' || oh.hitType === 'fragment') {
              boneMarkSet.add(report.boneFragmentCount > 0 ? 'fracture' : 'perforation');
            }
          } else {
            organKeySet.add(oh.organId);
          }
        }
      }
      if (report.directOrgans.includes('brain')) {
        boneSet.add('skull');
        boneMarkSet.add('perforation');
      }
      if (report.zonesHit.includes('neck')) {
        vesselSet.add('carotid');
      }

      this.traumaRegistry.registerWound({
        id: `firearm_${report.shotNumber}`,
        sequenceNumber: slot.sequenceNumber,
        mode: 'firearm',
        modeWoundNumber: report.shotNumber,
        timestampIso: report.timestampIso,
        labelTh: `รอยกระสุน #${report.shotNumber}`,
        weaponNameTh: report.weapon.name,
        zOffset: slot.zOffset,
        normalLiftSlot: slot.normalLiftSlot,
        damagedOrgans,
        isArterial:
          report.directOrgans.includes('heart') ||
          report.directOrgans.includes('aorta') ||
          report.zonesHit.includes('neck'),
        summaryTh: `${report.weapon.shortName} · ลึก ${report.maxDepthCm.toFixed(1)} ซม.`,
        depthCm: report.maxDepthCm,
        isPerforating: report.throughAndThroughCount > 0,
        entryZone: report.zonesHit[0],
        damagedOrganKeys: Array.from(organKeySet),
        damagedVessels: Array.from(vesselSet),
        damagedBones: Array.from(boneSet),
        boneTraumaMarks: Array.from(boneMarkSet),
        hasCavitationOrFragments:
          Boolean(report.weapon.highVelocityYaw) ||
          Boolean(report.weapon.fragmentsOnImpact) ||
          report.boneFragmentCount > 0 ||
          report.ballistics.effectiveTempCavityCm >= 4.0,
        disposeVisuals: () => {
          this.disposeSingleShotVisual(record);
        },
      });
    }

    this.applyShotAtProgress(record, 0, true);
  }

  /** Camera-distance adaptive scale (~1.05x in close Bullet-Chase, capped ~1.25-1.48x in overview) + halo attenuation */
  private applyBulletAdaptiveScale(p: AnimatedPelletVisual, u: number): void {
    if (!p.bulletRoot.isEnabled()) return;
    const cam = this.scene.activeCamera;
    const camDist = cam ? Vector3.Distance(cam.globalPosition, p.bulletRoot.position) : 2.0;
    const farFrac = smooth01((camDist - 0.16) / 0.85);
    const visScale = 1.05 + farFrac * (p.overviewScaleCap - 1.05);
    p.bulletRoot.scaling.setAll(visScale);
    if (p.machConeMesh && !p.machConeMesh.isDisposed()) {
      const inv = 1 / Math.max(0.5, visScale);
      p.machConeMesh.scaling.setAll(inv);
    }
    if (p.haloMesh && !p.haloMesh.isDisposed()) {
      const closeAtten = 0.28 + 0.72 * smooth01((camDist - 0.08) / 0.32);
      let phaseScale = 1.0;
      if (p.isRetained && u >= BULLET_EXIT_T) {
        const coolT = smooth01((u - BULLET_EXIT_T) / (1 - BULLET_EXIT_T));
        phaseScale = 1.0 - 0.78 * coolT;
      } else if (u >= BULLET_IMPACT_T) {
        phaseScale = 0.72;
      }
      const vis = closeAtten * phaseScale;
      const showInterior = this.xrayEnabled && this.xrayInteriorFactor > 0.01;
      const insideOpaqueBody =
        !showInterior && u >= BULLET_IMPACT_T + 0.015 && (u < BULLET_EXIT_T || p.isRetained);
      const hideForSub = p.isRetained && p.hasSubcutaneousBullet && this.xrayEnabled && u >= BULLET_EXIT_T;
      p.haloMesh.isVisible = vis > 0.02 && !hideForSub && !insideOpaqueBody;
      p.haloMesh.visibility = vis;
    }
  }

  /** Crossfades & cools per-shot X-Ray-OFF occluded heat-silhouette materials deterministically */
  private applyShotSeeThroughMaterials(sv: ShotVisualRecord, u: number, showGhost: boolean): void {
    const bulletMat = sv.matSeeThroughBullet;
    const pathMat = sv.matSeeThroughPath;
    if (u < BULLET_IMPACT_T || !showGhost) {
      bulletMat.alpha = 0;
      pathMat.alpha = 0;
      return;
    }
    if (u < BULLET_EXIT_T) {
      bulletMat.emissiveColor.set(1.0, 0.52, 0.13);
      bulletMat.alpha = 0.52 * this.xrayGhostFactor;
      pathMat.emissiveColor.set(1.0, 0.42, 0.11);
      pathMat.alpha = 0.26 * this.xrayGhostFactor;
      return;
    }
    const anyRetained = sv.pellets.some((pl) => pl.isRetained);
    const coolT = smooth01((u - BULLET_EXIT_T) / (1 - BULLET_EXIT_T));
    if (anyRetained) {
      bulletMat.emissiveColor.set(1.0 - 0.24 * coolT, 0.52 - 0.38 * coolT, 0.13 - 0.07 * coolT);
      bulletMat.alpha = (0.52 - 0.1 * coolT) * this.xrayGhostFactor;
      pathMat.emissiveColor.set(1.0 - 0.42 * coolT, 0.42 - 0.32 * coolT, 0.11 - 0.06 * coolT);
      pathMat.alpha = (0.26 - 0.14 * coolT) * this.xrayGhostFactor;
    } else {
      const fadeOut = 1 - smooth01((u - BULLET_EXIT_T) / 0.11);
      bulletMat.alpha = 0;
      pathMat.emissiveColor.set(1.0 - 0.35 * coolT, 0.42 - 0.28 * coolT, 0.11 - 0.05 * coolT);
      pathMat.alpha = 0.26 * fadeOut * this.xrayGhostFactor;
    }
  }

  /** Positions, aligns, and clamps the X-Ray-only fusiform temporary cavity spindle along the active tissue span */
  private applyPelletTempCavity(
    p: AnimatedPelletVisual,
    u: number,
    pen: number,
    curPos: Vector3,
    showInterior: boolean
  ): void {
    if (!p.tempCavityMesh || p.tempCavityMesh.isDisposed()) return;
    if (!showInterior || u < BULLET_IMPACT_T || u >= 0.96) {
      p.tempCavityMesh.isVisible = false;
      return;
    }

    const targetEnd = u < BULLET_EXIT_T ? curPos : p.end;
    const spanVec = targetEnd.subtract(p.entry);
    const curSpan = spanVec.length();
    if (curSpan < 0.003 || spanVec.lengthSquared() < 1e-6) {
      p.tempCavityMesh.isVisible = false;
      return;
    }

    alignUpAxis(p.tempCavityMesh, spanVec);

    let halfLen: number;
    let r: number;
    let vis: number;
    if (u < BULLET_EXIT_T) {
      halfLen = Math.max(0.002, curSpan * 0.44);
      const wavePulse = Math.sin(pen * Math.PI) * 0.55 + pen * 0.65;
      const radialEnv = smooth01(pen / 0.18) * smooth01((1 - pen * 0.85) / 0.22);
      r = Math.min(p.tempCavityTargetRadius * wavePulse * radialEnv, halfLen * 0.72);
      vis = 1.0;
    } else {
      const fade = Math.max(0, 1 - (u - BULLET_EXIT_T) / 0.11);
      halfLen = Math.min(p.tempCavityHalfLen, curSpan * 0.44);
      r = Math.min(p.tempCavityTargetRadius * fade, halfLen * 0.72);
      vis = fade;
    }

    const visible = r > 0.0004 && vis > 0.01;
    p.tempCavityMesh.isVisible = visible;
    if (!visible) return;
    Vector3.LerpToRef(p.entry, targetEnd, 0.5, this.scratchLerpPos);
    p.tempCavityMesh.position.copyFrom(this.scratchLerpPos);
    p.tempCavityMesh.scaling.set(r, halfLen, r);
    p.tempCavityMesh.visibility = vis;
  }

  /** Positions & gates one projectile's occluded heat proxy + directional path core strictly inside [tEntry, tExit/tStop] */
  private applyPelletSeeThrough(
    p: AnimatedPelletVisual,
    u: number,
    pen: number,
    curPos: Vector3,
    showGhost: boolean
  ): void {
    const bulletProxy = p.seeThroughBulletMesh;
    const path1 = p.seeThroughPathMesh;
    const path2 = p.seeThroughPathMesh2;

    if (u < BULLET_IMPACT_T || !showGhost) {
      if (bulletProxy && !bulletProxy.isDisposed()) bulletProxy.isVisible = false;
      if (path1 && !path1.isDisposed()) path1.isVisible = false;
      if (path2 && !path2.isDisposed()) path2.isVisible = false;
      return;
    }

    if (u < BULLET_EXIT_T) {
      if (bulletProxy && !bulletProxy.isDisposed()) {
        bulletProxy.isVisible = u >= BULLET_IMPACT_T + 0.005;
      }
      if (path1 && !path1.isDisposed()) {
        path1.visibility = 1;
        if (path2 && !path2.isDisposed()) path2.visibility = 1;
        const insetIn = Math.min(0.004, p.seg1Length * 0.2);
        const start1 = p.entry.add(p.tissueDir.scale(insetIn));
        if (p.deflectionPoint && path2 && !path2.isDisposed()) {
          if (pen <= p.deflectFrac) {
            const len1 = Vector3.Distance(start1, curPos);
            const show1 = len1 > 0.004 && Vector3.Dot(curPos.subtract(start1), p.tissueDir) > 0;
            path1.isVisible = show1;
            if (show1) {
              Vector3.LerpToRef(start1, curPos, 0.5, this.scratchLerpPos);
              path1.position.copyFrom(this.scratchLerpPos);
              alignUpAxis(path1, p.tissueDir);
              path1.scaling.set(1, len1, 1);
            }
            path2.isVisible = false;
          } else {
            const len1 = Vector3.Distance(start1, p.deflectionPoint);
            path1.isVisible = len1 > 0.004;
            if (path1.isVisible) {
              Vector3.LerpToRef(start1, p.deflectionPoint, 0.5, this.scratchLerpPos);
              path1.position.copyFrom(this.scratchLerpPos);
              alignUpAxis(path1, p.tissueDir);
              path1.scaling.set(1, len1, 1);
            }
            const len2 = Vector3.Distance(p.deflectionPoint, curPos);
            path2.isVisible = len2 > 0.004;
            if (path2.isVisible) {
              Vector3.LerpToRef(p.deflectionPoint, curPos, 0.5, this.scratchLerpPos);
              path2.position.copyFrom(this.scratchLerpPos);
              alignUpAxis(path2, p.seg2Dir);
              path2.scaling.set(1, len2, 1);
            }
          }
        } else {
          const segEnd = p.deflectionPoint && pen > p.deflectFrac ? p.deflectionPoint : curPos;
          const len1 = Vector3.Distance(start1, segEnd);
          const show1 = len1 > 0.004 && Vector3.Dot(segEnd.subtract(start1), p.tissueDir) > 0;
          path1.isVisible = show1;
          if (show1) {
            Vector3.LerpToRef(start1, segEnd, 0.5, this.scratchLerpPos);
            path1.position.copyFrom(this.scratchLerpPos);
            alignUpAxis(path1, p.tissueDir);
            path1.scaling.set(1, len1, 1);
          }
          if (path2 && !path2.isDisposed()) path2.isVisible = false;
        }
      }
      return;
    }

    // Phase 3 (u >= BULLET_EXIT_T): exit hides bullet proxy immediately; retained keeps cooling ember silhouette
    if (p.isThroughAndThrough) {
      if (bulletProxy && !bulletProxy.isDisposed()) bulletProxy.isVisible = false;
      const exitFade = 1 - smooth01((u - BULLET_EXIT_T) / 0.11);
      const showPath = u < 0.96 && exitFade > 0.01;
      if (!showPath) {
        if (path1 && !path1.isDisposed()) path1.isVisible = false;
        if (path2 && !path2.isDisposed()) path2.isVisible = false;
        return;
      }
      if (path1 && !path1.isDisposed()) {
        path1.visibility = exitFade;
        if (path2 && !path2.isDisposed()) path2.visibility = exitFade;
        const insetIn = Math.min(0.004, p.seg1Length * 0.2);
        const start1 = p.entry.add(p.tissueDir.scale(insetIn));
        if (p.deflectionPoint && path2 && !path2.isDisposed()) {
          const len1 = Vector3.Distance(start1, p.deflectionPoint);
          path1.isVisible = len1 > 0.004;
          if (path1.isVisible) {
            Vector3.LerpToRef(start1, p.deflectionPoint, 0.5, this.scratchLerpPos);
            path1.position.copyFrom(this.scratchLerpPos);
            alignUpAxis(path1, p.tissueDir);
            path1.scaling.set(1, len1, 1);
          }
          const insetOut = Math.min(0.004, p.seg2Length * 0.2);
          const end2 = p.end.subtract(p.seg2Dir.scale(insetOut));
          const len2 = Vector3.Distance(p.deflectionPoint, end2);
          path2.isVisible = len2 > 0.004 && Vector3.Dot(end2.subtract(p.deflectionPoint), p.seg2Dir) > 0;
          if (path2.isVisible) {
            Vector3.LerpToRef(p.deflectionPoint, end2, 0.5, this.scratchLerpPos);
            path2.position.copyFrom(this.scratchLerpPos);
            alignUpAxis(path2, p.seg2Dir);
            path2.scaling.set(1, len2, 1);
          }
        } else {
          const insetOut = Math.min(0.004, p.seg1Length * 0.2);
          const end1 = (p.deflectionPoint ?? p.end).subtract(p.tissueDir.scale(insetOut));
          const len1 = Vector3.Distance(start1, end1);
          path1.isVisible = len1 > 0.004 && Vector3.Dot(end1.subtract(start1), p.tissueDir) > 0;
          if (path1.isVisible) {
            Vector3.LerpToRef(start1, end1, 0.5, this.scratchLerpPos);
            path1.position.copyFrom(this.scratchLerpPos);
            alignUpAxis(path1, p.tissueDir);
            path1.scaling.set(1, len1, 1);
          }
          if (path2 && !path2.isDisposed()) path2.isVisible = false;
        }
      }
      return;
    }

    // Retained ("ฝังใน"): keep glowing proxy + faint path visible as it cools to dim ember red
    if (bulletProxy && !bulletProxy.isDisposed()) bulletProxy.isVisible = true;
    if (path1 && !path1.isDisposed()) {
      path1.visibility = 1;
      if (path2 && !path2.isDisposed()) path2.visibility = 1;
      const insetIn = Math.min(0.004, p.seg1Length * 0.2);
      const start1 = p.entry.add(p.tissueDir.scale(insetIn));
      if (p.deflectionPoint && path2 && !path2.isDisposed()) {
        const len1 = Vector3.Distance(start1, p.deflectionPoint);
        path1.isVisible = len1 > 0.004;
        if (path1.isVisible) {
          Vector3.LerpToRef(start1, p.deflectionPoint, 0.5, this.scratchLerpPos);
          path1.position.copyFrom(this.scratchLerpPos);
          alignUpAxis(path1, p.tissueDir);
          path1.scaling.set(1, len1, 1);
        }
        const len2 = Vector3.Distance(p.deflectionPoint, p.end);
        path2.isVisible = len2 > 0.004;
        if (path2.isVisible) {
          Vector3.LerpToRef(p.deflectionPoint, p.end, 0.5, this.scratchLerpPos);
          path2.position.copyFrom(this.scratchLerpPos);
          alignUpAxis(path2, p.seg2Dir);
          path2.scaling.set(1, len2, 1);
        }
      } else {
        const end1 = p.deflectionPoint ?? p.end;
        const len1 = Vector3.Distance(start1, end1);
        path1.isVisible = len1 > 0.004 && Vector3.Dot(end1.subtract(start1), p.tissueDir) > 0;
        if (path1.isVisible) {
          Vector3.LerpToRef(start1, end1, 0.5, this.scratchLerpPos);
          path1.position.copyFrom(this.scratchLerpPos);
          alignUpAxis(path1, p.tissueDir);
          path1.scaling.set(1, len1, 1);
        }
        if (path2 && !path2.isDisposed()) path2.isVisible = false;
      }
    }
  }

  /** Frees transient flight/spray/cavity meshes from finalized earlier shots while keeping wound/channel/lodged bullets */
  private disposeTransientFlightMeshes(sv: ShotVisualRecord): void {
    for (const p of sv.pellets) {
      if (p.machConeMesh && !p.machConeMesh.isDisposed()) p.machConeMesh.dispose(false, false);
      p.machConeMesh = null;
      if (!p.airTracerMesh.isDisposed()) p.airTracerMesh.dispose(false, false);
      if (p.postExitTailMesh && !p.postExitTailMesh.isDisposed()) p.postExitTailMesh.dispose(false, false);
      p.postExitTailMesh = null;
      if (p.entryRippleMesh && !p.entryRippleMesh.isDisposed()) p.entryRippleMesh.dispose(false, false);
      p.entryRippleMesh = null;
      if (p.exitTentMesh && !p.exitTentMesh.isDisposed()) p.exitTentMesh.dispose(false, false);
      p.exitTentMesh = null;
      if (p.tempCavityMesh && !p.tempCavityMesh.isDisposed()) p.tempCavityMesh.dispose(false, false);
      p.tempCavityMesh = null;
      for (const dr of p.sprayDroplets) {
        if (!dr.mesh.isDisposed()) dr.mesh.dispose(false, false);
      }
      p.sprayDroplets.length = 0;
      for (const m of p.exitMist) {
        if (!m.mesh.isDisposed()) m.mesh.dispose(false, false);
      }
      p.exitMist.length = 0;
      if (p.exitMistCone && !p.exitMistCone.isDisposed()) p.exitMistCone.dispose(false, false);
      p.exitMistCone = null;
      if (p.isThroughAndThrough) {
        if (p.haloMesh && !p.haloMesh.isDisposed()) p.haloMesh.dispose(false, false);
        p.haloMesh = null;
        if (p.tipSmearMesh && !p.tipSmearMesh.isDisposed()) p.tipSmearMesh.dispose(false, false);
        p.tipSmearMesh = null;
        if (p.seeThroughBulletMesh && !p.seeThroughBulletMesh.isDisposed()) p.seeThroughBulletMesh.dispose(false, false);
        p.seeThroughBulletMesh = null;
        if (p.seeThroughPathMesh && !p.seeThroughPathMesh.isDisposed()) p.seeThroughPathMesh.dispose(false, false);
        p.seeThroughPathMesh = null;
        if (p.seeThroughPathMesh2 && !p.seeThroughPathMesh2.isDisposed()) p.seeThroughPathMesh2.dispose(false, false);
        p.seeThroughPathMesh2 = null;
      }
      p.deformRig?.disposeTransientFlight();
    }
  }

  private disposeSingleShotVisual(sv: ShotVisualRecord): void {
    const idx = this.shotVisuals.indexOf(sv);
    if (idx >= 0) this.shotVisuals.splice(idx, 1);
    this.woundVisuals.releaseShot(sv.shotNumber);
    for (const p of sv.pellets) {
      for (const soak of p.clothSoaks) {
        if (!soak.mesh.isDisposed()) soak.mesh.dispose(false, false);
        soak.stain.dispose();
      }
      p.clothSoaks.length = 0;
      for (const f of p.clothFlows) f.dispose();
      p.clothFlows.length = 0;
      for (const m of p.exitMist) {
        if (!m.mesh.isDisposed()) m.mesh.dispose(false, false);
      }
      p.exitMist.length = 0;
      for (const dr of p.sprayDroplets) {
        if (!dr.mesh.isDisposed()) dr.mesh.dispose(false, false);
      }
      p.sprayDroplets.length = 0;
      if (p.exitMistCone && !p.exitMistCone.isDisposed()) p.exitMistCone.dispose(false, false);
      if (p.tipSmearMesh && !p.tipSmearMesh.isDisposed()) p.tipSmearMesh.dispose(false, false);
      if (p.haloMesh && !p.haloMesh.isDisposed()) p.haloMesh.dispose(false, false);
      if (p.seeThroughBulletMesh && !p.seeThroughBulletMesh.isDisposed()) p.seeThroughBulletMesh.dispose(false, false);
      if (p.seeThroughPathMesh && !p.seeThroughPathMesh.isDisposed()) p.seeThroughPathMesh.dispose(false, false);
      if (p.seeThroughPathMesh2 && !p.seeThroughPathMesh2.isDisposed()) p.seeThroughPathMesh2.dispose(false, false);
      if (p.machConeMesh && !p.machConeMesh.isDisposed()) p.machConeMesh.dispose(false, false);
      if (!p.airTracerMesh.isDisposed()) p.airTracerMesh.dispose(false, false);
      if (p.postExitTailMesh && !p.postExitTailMesh.isDisposed()) p.postExitTailMesh.dispose(false, false);
      if (p.tempCavityMesh && !p.tempCavityMesh.isDisposed()) p.tempCavityMesh.dispose(false, false);
      p.deformRig?.dispose();
      p.deformRig = null;
    }

    if (!sv.root.isDisposed()) sv.root.dispose(false, false);
    if (!sv.bodyRoot.isDisposed()) sv.bodyRoot.dispose(false, false);
    sv.matSeeThroughBullet.dispose(false, false);
    sv.matSeeThroughPath.dispose(false, false);
    for (const pin of sv.pins) {
      pin.el.remove();
    }
  }

  /**
   * Deterministically renders a shot at normalized timeline progress u ∈ [0, 1]:
   *   0.00 – 0.35 : Air Flight from muzzle -> entry wound (velocity-scaled Fresnel Mach cone + helical wake + tapering tracer)
   *   0.35 – 0.85 : Non-linear Tissue Penetration -> X-Ray-gated cavity/channels, X-Ray-OFF heat silhouette, bone step-drop, JHP bloom
   *   0.85 – 1.00 : Terminal Exit (Exit Decal + Stretched Teardrop Spray + Plume) OR Cooling Embedded Bullet ("ฝังใน")
   */
  private applyShotAtProgress(
    sv: ShotVisualRecord,
    u: number,
    isLatestShot: boolean
  ): void {
    // Deterministic wound reveal (entry fouling / exit decal / fragments / subcutaneous bulge / X-Ray bullet)
    this.woundVisuals.setShotProgress(sv.shotNumber, u);

    const showInterior = this.xrayEnabled && this.xrayInteriorFactor > 0.01;
    const showGhost = this.xrayGhostFactor > 0.01;
    this.applyShotSeeThroughMaterials(sv, u, showGhost);

    // Re-sync progressive organ highlights for the latest shot while preserving earlier shots AND Stab/Slash wounds
    if (isLatestShot) {
      this.organsRig.clearAllDamageHighlights();
      this.traumaRegistry?.syncAllOrganHighlights(this.organsRig, 'firearm');
      for (const prevSv of this.shotVisuals) {
        if (prevSv === sv) continue;
        for (const p of prevSv.pellets) {
          for (const oh of p.organHits) {
            this.organsRig.setOrganDamageState(oh.organId, oh.hitType);
          }
        }
      }
      if (u >= BULLET_IMPACT_T) {
        const tissueT = Math.min(1, (u - BULLET_IMPACT_T) / (BULLET_EXIT_T - BULLET_IMPACT_T));
        for (const p of sv.pellets) {
          const sample = sampleBulletKinematics(p.kinematics, u);
          for (const oh of p.organHits) {
            if (sample.penetration >= oh.normalizedTrackT * 0.92) {
              this.organsRig.setOrganDamageState(oh.organId, oh.hitType);
            }
          }
        }
        if (!this.autoXRayTriggeredForLatest) {
          this.autoXRayTriggeredForLatest = true;
          this.hooks.onPenetrationAutoXRay?.(tissueT);
        }
      }
    }

    for (const p of sv.pellets) {
      const sample = sampleBulletKinematics(p.kinematics, u);
      const curPos = sample.pos;
      const curDir = sample.dir;
      const pen = sample.penetration;
      const trailMaxLen = p.isRifle ? 0.42 : 0.22;

      if (u < BULLET_IMPACT_T) {
        // PHASE 1: Air flight -> skin entry
        p.bulletRoot.setEnabled(true);
        p.bulletRoot.position.copyFrom(curPos);
        p.bulletCore.rotation.x = 0;
        alignUpAxis(p.bulletRoot, p.airDir);

        if (p.machConeMesh && !p.machConeMesh.isDisposed()) {
          const showMach = u > 0.012 && u < BULLET_IMPACT_T - 0.005;
          p.machConeMesh.isVisible = showMach;
          if (showMach) {
            p.machConeMesh.visibility =
              p.machPeakAlpha *
              smooth01(u / 0.05) *
              smooth01((BULLET_IMPACT_T - u) / 0.035);
          }
        }

        if (!p.airTracerMesh.isDisposed()) {
          const distFromMuzzle = Vector3.Distance(p.muzzleOrigin, curPos);
          const airLen = Math.min(trailMaxLen, distFromMuzzle);
          p.airTracerMesh.isVisible = airLen > 0.012;
          if (p.airTracerMesh.isVisible) {
            p.airTracerMesh.scaling.set(1, airLen, 1);
            p.airTracerMesh.position.set(
              curPos.x - p.airDir.x * airLen * 0.5,
              curPos.y - p.airDir.y * airLen * 0.5,
              curPos.z - p.airDir.z * airLen * 0.5
            );
            p.airTracerMesh.visibility = 0.85;
          }
        }

        p.entryMarker.setEnabled(false);
        if (p.entryRippleMesh && !p.entryRippleMesh.isDisposed()) p.entryRippleMesh.isVisible = false;
        if (p.exitTentMesh && !p.exitTentMesh.isDisposed()) p.exitTentMesh.isVisible = false;
        p.channelMesh.isVisible = false;
        if (p.channelMesh2) p.channelMesh2.isVisible = false;
        p.exitMarker?.setEnabled(false);
        if (p.postExitTailMesh && !p.postExitTailMesh.isDisposed()) p.postExitTailMesh.isVisible = false;
        if (p.tempCavityMesh && !p.tempCavityMesh.isDisposed()) p.tempCavityMesh.isVisible = false;
        for (const dr of p.sprayDroplets) {
          if (!dr.mesh.isDisposed()) dr.mesh.isVisible = false;
        }
        for (const sh of p.boneShards) {
          if (!sh.shardMesh.isDisposed()) sh.shardMesh.isVisible = false;
          if (!sh.trailMesh.isDisposed()) sh.trailMesh.isVisible = false;
        }
        for (const fl of p.snowstormMeshes) {
          if (!fl.isDisposed()) fl.isVisible = false;
        }
      } else if (u < BULLET_EXIT_T) {
        // PHASE 2: Non-linear tissue penetration
        if (p.machConeMesh && !p.machConeMesh.isDisposed()) p.machConeMesh.isVisible = false;

        // Smooth air tracer entry follow-through (slides into entry skin over u in [0.35, 0.43])
        if (!p.airTracerMesh.isDisposed()) {
          const fullAirLen = Vector3.Distance(p.muzzleOrigin, p.entry);
          const followThroughEnd = BULLET_IMPACT_T + 0.08;
          if (u < followThroughEnd && fullAirLen > 0.02) {
            const remainFrac = Math.max(0, 1 - (u - BULLET_IMPACT_T) / 0.08);
            const len = Math.min(trailMaxLen, fullAirLen) * remainFrac;
            p.airTracerMesh.isVisible = len > 0.008;
            if (p.airTracerMesh.isVisible) {
              p.airTracerMesh.scaling.set(1, len, 1);
              p.airTracerMesh.position.set(
                p.entry.x - p.airDir.x * len * 0.5,
                p.entry.y - p.airDir.y * len * 0.5,
                p.entry.z - p.airDir.z * len * 0.5
              );
              p.airTracerMesh.visibility = remainFrac * 0.85;
            }
          } else {
            p.airTracerMesh.isVisible = false;
          }
        }

        // Tight Slow-Mo Entry Skin Kinetic Ripple (u in 0.35..0.45)
        if (p.entryRippleMesh && !p.entryRippleMesh.isDisposed()) {
          const rippleU = (u - BULLET_IMPACT_T) / 0.1;
          if (rippleU > 0 && rippleU < 1) {
            p.entryRippleMesh.isVisible = true;
            const rs = 0.4 + rippleU * 0.9;
            p.entryRippleMesh.scaling.set(rs, 1, rs);
            p.entryRippleMesh.visibility = 1 - rippleU;
          } else {
            p.entryRippleMesh.isVisible = false;
          }
        }

        // Strictly gated: NO exit skin tenting / effects before t >= BULLET_EXIT_T
        if (p.exitTentMesh && !p.exitTentMesh.isDisposed()) p.exitTentMesh.isVisible = false;

        if (p.deflectionPoint && p.channelMesh2) {
          if (pen <= p.deflectFrac) {
            const localT = pen / Math.max(0.01, p.deflectFrac);
            p.channelMesh.isVisible = true;
            p.channelMesh.scaling.set(1, Math.max(0.001, p.seg1Length * localT), 1);
            p.channelMesh2.isVisible = false;
          } else {
            const localT = (pen - p.deflectFrac) / Math.max(0.01, 1 - p.deflectFrac);
            p.channelMesh.isVisible = true;
            p.channelMesh.scaling.set(1, p.seg1Length, 1);
            p.channelMesh2.isVisible = true;
            p.channelMesh2.scaling.set(1, Math.max(0.001, p.seg2Length * localT), 1);
          }
        } else {
          p.channelMesh.isVisible = true;
          p.channelMesh.scaling.set(1, Math.max(0.001, p.seg1Length * pen), 1);
        }

        // Animate bone fragment shards bursting out right after bone strike (X-Ray only)
        if (p.boneShards.length > 0) {
          const shardRawT = (pen - p.deflectFrac) / Math.max(0.08, 1 - p.deflectFrac);
          const shardT = Math.max(0, Math.min(1, shardRawT * 1.25));
          for (const sh of p.boneShards) {
            if (shardT <= 0.01) {
              if (!sh.shardMesh.isDisposed()) sh.shardMesh.isVisible = false;
              if (!sh.trailMesh.isDisposed()) sh.trailMesh.isVisible = false;
            } else {
              const sPos = Vector3.Lerp(sh.origin, sh.end, shardT);
              if (!sh.shardMesh.isDisposed()) {
                sh.shardMesh.isVisible = showInterior;
                sh.shardMesh.position.copyFrom(sPos);
                sh.shardMesh.rotation.y = shardT * 10;
              }
              if (!sh.trailMesh.isDisposed()) {
                sh.trailMesh.isVisible = showInterior;
                const tLen = Math.max(0.004, sh.length * shardT);
                sh.trailMesh.scaling.set(1, tLen, 1);
                sh.trailMesh.position.copyFrom(Vector3.Lerp(sh.origin, sPos, 0.5));
              }
            }
          }
        }

        // Reveal Lead Snowstorm micro-fragments progressively (X-Ray only)
        for (const fl of p.snowstormMeshes) {
          if (fl.isDisposed()) continue;
          const appearAt = (fl.metadata?.appearFrac as number) ?? 0.4;
          fl.isVisible = showInterior && pen >= appearAt;
        }

        p.entryMarker.setEnabled(true);
        p.bulletRoot.setEnabled(true);
        p.bulletRoot.position.copyFrom(curPos);
        alignUpAxis(p.bulletRoot, curDir);
        if (p.isRifle) {
          if (pen > p.yawStartFrac && !p.deformRig) {
            const yawT = Math.min(1, (pen - p.yawStartFrac) / Math.max(0.15, 1 - p.yawStartFrac));
            p.bulletCore.rotation.x = Math.sin(yawT * Math.PI * 0.72) * (Math.PI * 0.48);
          } else {
            p.bulletCore.rotation.x = 0;
          }
        }

        p.exitMarker?.setEnabled(false);
        if (p.postExitTailMesh && !p.postExitTailMesh.isDisposed()) p.postExitTailMesh.isVisible = false;
        for (const dr of p.sprayDroplets) {
          if (!dr.mesh.isDisposed()) dr.mesh.isVisible = false;
        }
      } else {
        // PHASE 3: Terminal Exit OR Cooling Embedded Bullet ("ฝังใน")
        const t = (u - BULLET_EXIT_T) / (1 - BULLET_EXIT_T);
        const isSettled = u >= 0.99;
        if (p.machConeMesh && !p.machConeMesh.isDisposed()) p.machConeMesh.isVisible = false;
        if (p.entryRippleMesh && !p.entryRippleMesh.isDisposed()) p.entryRippleMesh.isVisible = false;
        p.entryMarker.setEnabled(true);
        if (p.deflectionPoint && p.channelMesh2) {
          p.channelMesh.isVisible = true;
          p.channelMesh.scaling.set(1, p.seg1Length, 1);
          p.channelMesh2.isVisible = true;
          p.channelMesh2.scaling.set(1, p.seg2Length, 1);
        } else {
          p.channelMesh.isVisible = true;
          p.channelMesh.scaling.set(1, p.seg1Length, 1);
        }

        for (const sh of p.boneShards) {
          if (!sh.shardMesh.isDisposed()) {
            sh.shardMesh.isVisible = showInterior;
            sh.shardMesh.position.copyFrom(sh.end);
          }
          if (!sh.trailMesh.isDisposed()) {
            sh.trailMesh.isVisible = showInterior;
            sh.trailMesh.scaling.set(1, sh.length, 1);
            Vector3.LerpToRef(sh.origin, sh.end, 0.5, this.scratchLerpPos);
            sh.trailMesh.position.copyFrom(this.scratchLerpPos);
          }
        }
        for (const fl of p.snowstormMeshes) {
          if (!fl.isDisposed()) fl.isVisible = showInterior;
        }

        if (!p.airTracerMesh.isDisposed()) p.airTracerMesh.isVisible = false;

        if (p.isThroughAndThrough) {
          if (p.exitTentMesh && !p.exitTentMesh.isDisposed()) {
            const tentU = (u - BULLET_EXIT_T) / 0.04;
            const showTent = tentU >= 0 && tentU < 1;
            p.exitTentMesh.isVisible = showTent;
            if (showTent) {
              p.exitTentMesh.scaling.set(1 + 0.2 * tentU, Math.max(0.05, 1 - tentU), 1 + 0.2 * tentU);
              p.exitTentMesh.visibility = Math.max(0, 1 - tentU);
            }
          }

          p.exitMarker?.setEnabled(true);
          p.bulletRoot.setEnabled(!isSettled);
          if (!isSettled) {
            p.bulletRoot.position.copyFrom(curPos);
            alignUpAxis(p.bulletRoot, p.seg2Dir);
          }

          if (p.postExitTailMesh && !p.postExitTailMesh.isDisposed()) {
            const showTail = !isSettled && t < 0.62;
            p.postExitTailMesh.isVisible = showTail;
            if (showTail) {
              const curDist = Vector3.Distance(p.end, curPos);
              const len = Math.min(0.24, Math.max(0.001, curDist));
              p.postExitTailMesh.scaling.set(1, len, 1);
              p.postExitTailMesh.position.set(
                curPos.x - p.seg2Dir.x * len * 0.5,
                curPos.y - p.seg2Dir.y * len * 0.5,
                curPos.z - p.seg2Dir.z * len * 0.5
              );
              p.postExitTailMesh.visibility = Math.max(0, 1 - t / 0.62);
            }
          }

          for (const dr of p.sprayDroplets) {
            if (dr.mesh.isDisposed()) continue;
            const showDrop = t > 0.01 && t < 0.58 && !isSettled;
            dr.mesh.isVisible = showDrop;
            if (showDrop) {
              const speedScale = dr.speed * (p.exitTravelDist / 0.36);
              const travel = speedScale * Math.pow(t, 0.72);
              dr.mesh.position.set(
                p.end.x + dr.dir.x * travel,
                p.end.y + dr.dir.y * travel - 0.04 * t * t,
                p.end.z + dr.dir.z * travel
              );
              const dTravel = speedScale * 0.72 * Math.pow(Math.max(0.02, t), -0.28);
              this.scratchLerpPos.set(
                dr.dir.x * dTravel,
                dr.dir.y * dTravel - 0.08 * t,
                dr.dir.z * dTravel
              );
              if (this.scratchLerpPos.lengthSquared() > 1e-8) {
                alignUpAxis(dr.mesh, this.scratchLerpPos);
              }
              const streakLen = (0.014 + 0.022 * dr.h) * (1.3 - 0.55 * t);
              const thick = (0.0014 + 0.0014 * dr.h) * (0.95 - 0.45 * t);
              dr.mesh.scaling.set(thick, streakLen, thick);
              dr.mesh.visibility = Math.pow(Math.max(0, 1 - t / 0.58), 1.35);
            }
          }
        } else {
          // Retained bullet ("ฝังใน"): remains at p.end so X-Ray ON and X-Ray OFF cooling ember silhouette stay exact
          if (p.exitTentMesh && !p.exitTentMesh.isDisposed()) p.exitTentMesh.isVisible = false;
          if (p.postExitTailMesh && !p.postExitTailMesh.isDisposed()) p.postExitTailMesh.isVisible = false;
          for (const dr of p.sprayDroplets) {
            if (!dr.mesh.isDisposed()) dr.mesh.isVisible = false;
          }
          p.bulletRoot.setEnabled(true);
          p.bulletRoot.position.copyFrom(p.end);
          alignUpAxis(p.bulletRoot, p.seg2Dir);
        }
      }

      this.applyPelletTempCavity(p, u, pen, curPos, showInterior);

      // Internal wound channel is X-Ray only (stays hidden, never peeks through skin, when X-Ray is off)
      p.channelShown = p.channelMesh.isVisible;
      p.channel2Shown = p.channelMesh2 !== null && p.channelMesh2.isVisible;
      if (!showInterior) {
        p.channelMesh.isVisible = false;
        if (p.channelMesh2) p.channelMesh2.isVisible = false;
      }

      this.applyBulletAdaptiveScale(p, u);

      const hideBodyMeshes = p.isRetained && p.hasSubcutaneousBullet && showInterior && u >= BULLET_EXIT_T;
      if (p.deformRig) {
        p.deformRig.apply(u, showInterior, hideBodyMeshes);
      } else if (!p.bulletCore.isDisposed()) {
        p.bulletCore.isVisible = !hideBodyMeshes;
      }

      this.applyPelletSeeThrough(p, u, pen, curPos, showGhost);
      this.applyBloodExtras(p, u);
    }
  }

  /** Snaps the latest shot (and its wounds) to u = 1.0 and stops playback — used when switching simulator modes/weapons */
  commitLatestShotToFinal(): void {
    this.woundVisuals.commitLatestToFinal();
    const last = this.getLatestVisual();
    if (!last || last.progress >= 1) return;
    last.progress = 1;
    last.playing = false;
    this.applyShotAtProgress(last, 1, true);
    this.emitScrubberState();
  }

  clearAllShots(): void {
    for (const sv of [...this.shotVisuals]) {
      this.disposeSingleShotVisual(sv);
    }
    this.shotVisuals.length = 0;
    this.woundVisuals.reset();
    this.shotHistory.length = 0;
    this.shotCounter = 0;
    this.autoXRayTriggeredForLatest = false;
    this.organsRig.clearAllDamageHighlights();
    this.emitScrubberState();
  }

  /** Full teardown on scene disposal: disposes every shot, shared material, texture, light, and DOM pin overlay */
  dispose(): void {
    this.clearAllShots();
    this.projectileAssets.dispose();
    this.woundVisuals.dispose();
    for (const mat of [
      this.matChannel,
      this.matTempCavity,
      this.matBoneShard,
      this.matBoneTrail,
      this.matLeadSnowstorm,
      this.matSkinRipple,
      this.matSkinTent,
      this.matTipSmear,
    ]) {
      mat.dispose(false, false);
    }
    this.muzzleFlashLight.dispose();
    if (!this.shotsRoot.isDisposed()) this.shotsRoot.dispose(false, false);
    if (!this.bodyShotsRoot.isDisposed()) this.bodyShotsRoot.dispose(false, false);
    this.pinsOverlayEl.remove();
  }

  /** Projects crisp Retina HTML pins ([เข้า], [ออก], [ฝังใน]) cleanly inside screen bounds */
  updateScreenPins(camera: Camera, canvas: HTMLCanvasElement): void {
    if (!this.pinsVisible || this.shotVisuals.length === 0) return;

    const vw = canvas.clientWidth;
    const vh = canvas.clientHeight;
    if (vw <= 0 || vh <= 0) return;

    const viewport = camera.viewport.toGlobal(vw, vh);
    const transformMat = this.scene.getTransformMatrix();
    const identity = Matrix.Identity();

    const marginX = 8;
    const topSafe = 104;
    const bottomSafe = 112;

    const visiblePins: { el: HTMLDivElement; x: number; y: number; h: number }[] = [];

    for (const sv of this.shotVisuals) {
      for (const pin of sv.pins) {
        if (sv.progress < pin.appearAtU) {
          pin.el.style.opacity = '0';
          continue;
        }
        const proj = Vector3.Project(pin.worldPos, identity, transformMat, viewport);
        if (proj.z < 0 || proj.z > 1) {
          pin.el.style.opacity = '0';
          continue;
        }

        const w = pin.el.offsetWidth || 96;
        const h = pin.el.offsetHeight || 22;
        const isEntry = pin.el.classList.contains('pin-entry');
        const rawX = isEntry ? proj.x - w - 10 : proj.x + 10;
        const rawY = proj.y - h * 0.5;

        const x = Math.max(marginX, Math.min(vw - w - marginX, rawX));
        const y = Math.max(topSafe, Math.min(vh - bottomSafe - h, rawY));
        visiblePins.push({ el: pin.el, x, y, h });
      }
    }

    visiblePins.sort((a, b) => a.y - b.y);
    for (let i = 1; i < visiblePins.length; i++) {
      const prev = visiblePins[i - 1];
      const cur = visiblePins[i];
      if (Math.abs(cur.x - prev.x) < 110 && cur.y - prev.y < prev.h + 4) {
        cur.y = Math.min(vh - bottomSafe - cur.h, prev.y + prev.h + 4);
      }
    }

    for (const vp of visiblePins) {
      vp.el.style.opacity = '1';
      vp.el.style.transform = `translate3d(${vp.x.toFixed(1)}px, ${vp.y.toFixed(1)}px, 0)`;
    }
  }

  update(dt: number, totalTimeSec: number): void {
    // Muzzle flash light decay
    if (this.flashTimer > 0) {
      this.flashTimer = Math.max(0, this.flashTimer - dt);
      this.muzzleFlashLight.intensity = (this.flashTimer / 0.14) * 2.6;
    }

    // Pulse damaged organs
    this.organsRig.updateDamagePulse(totalTimeSec);

    let latestUpdated = false;
    const latest = this.getLatestVisual();

    for (const sv of this.shotVisuals) {
      const isLatest = sv === latest;

      if (sv.playing) {
        sv.progress = Math.min(1, sv.progress + (dt * this.playbackTimeScale) / Math.max(0.1, sv.duration));
        this.applyShotAtProgress(sv, sv.progress, isLatest);
        if (sv.progress >= 1) {
          sv.playing = false;
        }
        if (isLatest) latestUpdated = true;
      } else {
        // Keep transient cavitation hidden once settled & refresh camera-distance adaptive bullet scaling
        for (const p of sv.pellets) {
          if (sv.progress >= 0.96 && p.tempCavityMesh && !p.tempCavityMesh.isDisposed() && p.tempCavityMesh.isVisible) {
            p.tempCavityMesh.isVisible = false;
          }
          if (p.bulletRoot.isEnabled()) {
            this.applyBulletAdaptiveScale(p, sv.progress);
          }
        }
      }
    }

    if (latestUpdated) {
      this.emitScrubberState();
    }
  }
}
