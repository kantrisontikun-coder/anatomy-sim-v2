import {
  AbstractMesh,
  Camera,
  Color3,
  DynamicTexture,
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
import { FirearmWoundVisuals } from '../firearmExitWoundVisuals';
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
import { multiPickFlesh } from './meshClassifier';
import { buildGunKillCamTargets, type GunShotTimeline, type KillCamWoundTarget } from './killCamTargets';
import { computeOuterShellAlpha } from './stabDecalLayers';

/** Render order for gun cloth soak layers: after X-Ray faded shells (100/110) and stab stains (<= 220) */
const GUN_CLOTH_ALPHA_INDEX = { halo: 230, core: 232, drip: 234 } as const;

/** Deterministic hash -> [0, 1) (same shot / pellet / slot always yields the same value) */
function hash01(a: number, b: number, c: number): number {
  const x = Math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.5453;
  return x - Math.floor(x);
}

function smooth01(x: number): number {
  const c = Math.max(0, Math.min(1, x));
  return c * c * (3 - 2 * c);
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
const LOOSE_ACCESSORY_RE =
  /hair|eye|lash|brow|belt|strap|ribbon|pendant|tassel|chain|necklace|earring|jewel|ornament|accessor|tie_|sash|vfx|_fx|fx_|particle|decal|blood/i;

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

/** Procedural soaked-fabric blood blot (irregular wicking edge, darker saturated core) */
function createClothSoakTexture(name: string, halo: boolean, scene: Scene): DynamicTexture {
  const size = 256;
  const tex = new DynamicTexture(name, { width: size, height: size }, scene, true);
  tex.hasAlpha = true;
  const ctx = tex.getContext() as CanvasRenderingContext2D;
  const c = size / 2;
  ctx.clearRect(0, 0, size, size);
  const lobes = 11;
  ctx.beginPath();
  for (let i = 0; i <= 64; i++) {
    const a = (i / 64) * Math.PI * 2;
    let r = 0.36;
    for (let k = 0; k < lobes; k++) {
      r += 0.035 * Math.sin(a * (k + 2) + k * 1.7) / (k + 1);
    }
    const rr = r * size * (halo ? 1.08 : 0.92);
    const x = c + Math.cos(a) * rr;
    const y = c + Math.sin(a) * rr;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  const g = ctx.createRadialGradient(c, c, 4, c, c, size * 0.48);
  if (halo) {
    g.addColorStop(0, 'rgba(92, 6, 10, 0.62)');
    g.addColorStop(0.7, 'rgba(110, 10, 14, 0.46)');
    g.addColorStop(1, 'rgba(120, 18, 20, 0.0)');
  } else {
    g.addColorStop(0, 'rgba(38, 0, 2, 0.98)');
    g.addColorStop(0.45, 'rgba(78, 2, 6, 0.94)');
    g.addColorStop(0.85, 'rgba(104, 6, 10, 0.78)');
    g.addColorStop(1, 'rgba(120, 12, 14, 0.2)');
  }
  ctx.fillStyle = g;
  ctx.fill();
  // Darker wicking rim (dried capillary edge) for the halo layer
  if (halo) {
    ctx.strokeStyle = 'rgba(70, 4, 8, 0.55)';
    ctx.lineWidth = 3;
    ctx.stroke();
  }
  tex.update();
  return tex;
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
  airTracerMesh: Mesh;
  channelMesh: Mesh;
  channelMesh2: Mesh | null;
  postExitTailMesh: Mesh | null;
  entryMarker: TransformNode;
  exitMarker: TransformNode | null;
  retainedMarker: TransformNode | null;
  retainedBeacon: Mesh | null;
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
  /** Outer blood drips running down the soaked garment (body-attached) */
  clothDrips: ClothDripVisual[];
  /** Wet crimson smear shell over the bullet nose (child of bulletCore), shown once the exit is breached */
  tipSmearMesh: Mesh | null;
  /** High-speed directional exit mist trailing the bullet along the exit vector */
  exitMist: ExitMistDroplet[];
  exitMistCone: Mesh | null;
}

interface ClothSoakVisual {
  mesh: Mesh;
  startU: number;
  endU: number;
  maxVis: number;
}

interface ClothDripVisual {
  streak: Mesh;
  bead: Mesh;
  origin: Vector3;
  dir: Vector3;
  maxLen: number;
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

/** Builds a procedural forensic Entry Wound texture (4 tiers: distant clean, intermediate stippling, close soot+stippling, contact gas-torn stellate) */
function createEntryWoundTexture(
  name: string,
  mode: 'clean' | 'intermediate' | 'close' | 'contact',
  scene: Scene
): DynamicTexture {
  const size = 256;
  const tex = new DynamicTexture(name, { width: size, height: size }, scene, true);
  tex.hasAlpha = true;
  const ctx = tex.getContext() as CanvasRenderingContext2D;
  const cx = size / 2;
  const cy = size / 2;
  ctx.clearRect(0, 0, size, size);

  // Dense black soot halo for close (0.1–0.5m) and contact (<=0.1m) range ONLY
  if (mode === 'close' || mode === 'contact') {
    const sootGrad = ctx.createRadialGradient(cx, cy, 18, cx, cy, size * 0.48);
    sootGrad.addColorStop(0, mode === 'contact' ? 'rgba(10, 8, 8, 0.95)' : 'rgba(16, 12, 12, 0.78)');
    sootGrad.addColorStop(0.55, mode === 'contact' ? 'rgba(24, 16, 14, 0.58)' : 'rgba(28, 20, 18, 0.30)');
    sootGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = sootGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, size * 0.48, 0, Math.PI * 2);
    ctx.fill();
  }

  // Gunpowder stippling/tattooing dots (intermediate 0.5–1.5m, close, and contact)
  if (mode === 'intermediate' || mode === 'close' || mode === 'contact') {
    const dotCount = mode === 'contact' ? 95 : mode === 'close' ? 75 : 52;
    for (let i = 0; i < dotCount; i++) {
      const ang = (i * 2.39996) % (Math.PI * 2);
      const rad = (mode === 'intermediate' ? 34 : 26) + ((i * 37) % 86);
      ctx.fillStyle = i % 3 === 0 ? 'rgba(14, 10, 10, 0.84)' : 'rgba(110, 24, 18, 0.62)';
      ctx.beginPath();
      ctx.arc(cx + Math.cos(ang) * rad, cy + Math.sin(ang) * rad, 1.1 + (i % 3) * 0.55, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Contact-range gas-torn stellate tears radiating from entry
  if (mode === 'contact') {
    ctx.strokeStyle = 'rgba(120, 14, 20, 0.95)';
    ctx.lineCap = 'round';
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2 + 0.25;
      ctx.lineWidth = 7;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(a) * 62, cy + Math.sin(a) * 62);
      ctx.stroke();
    }
  }

  // Abrasion Collar (dark crimson bruised margin snugly around the round hole)
  const collarGrad = ctx.createRadialGradient(cx, cy, 24, cx, cy, 56);
  collarGrad.addColorStop(0, 'rgba(130, 18, 26, 0.96)');
  collarGrad.addColorStop(0.55, 'rgba(176, 36, 36, 0.82)');
  collarGrad.addColorStop(0.85, 'rgba(210, 82, 46, 0.32)');
  collarGrad.addColorStop(1, 'rgba(210, 82, 46, 0)');
  ctx.fillStyle = collarGrad;
  ctx.beginPath();
  ctx.arc(cx, cy, 56, 0, Math.PI * 2);
  ctx.fill();

  // Smooth circular dark entrance defect + faint bullet wipe rim
  ctx.fillStyle = '#0c0506';
  ctx.beginPath();
  ctx.arc(cx, cy, 27, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = 'rgba(255, 118, 56, 0.85)';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(cx, cy, 31, 0, Math.PI * 2);
  ctx.stroke();

  tex.update();
  return tex;
}

export interface BallisticsEngineHooks {
  onPenetrationAutoXRay?: (progress01: number) => void;
  onScrubberStateChanged?: (state: ReplayScrubberState) => void;
}

export class BallisticsEngine {
  private readonly scene: Scene;
  private organsRig: BuiltOrgansRig;
  private readonly glowLayer: GlowLayer;
  private readonly hooks: BallisticsEngineHooks;
  private readonly traumaRegistry: TraumaRegistry | null;
  private readonly shotsRoot: TransformNode;
  private readonly bodyShotsRoot: TransformNode;
  private readonly muzzleFlashLight: PointLight;
  private readonly pinsOverlayEl: HTMLDivElement;

  private readonly shotVisuals: ShotVisualRecord[] = [];
  /** Forensic entry/exit/retained wound renderer (replaces the legacy symmetric star exit decal) */
  private readonly woundVisuals: FirearmWoundVisuals;
  private readonly shotHistory: ShotReport[] = [];
  private shotCounter = 0;
  private slowMoSpeed: SlowMoSpeed = 'slow'; // Default 2.0s Slow-Mo so users see every phase clearly
  private graphicsMode: GraphicsQualityMode = 'high';
  private pinsVisible = true;
  private flashTimer = 0;
  private autoXRayTriggeredForLatest = false;
  private xrayEnabled = false;
  private readonly scratchLerpPos = new Vector3();

  // Shared materials (NEVER disposed on clearAllShots!)
  private readonly matBulletCopper: StandardMaterial;
  private readonly matBulletLead: StandardMaterial;
  private readonly matAirTracer: StandardMaterial;
  private readonly matChannel: StandardMaterial;
  private readonly matPostExitTail: StandardMaterial;
  private readonly matBloodSpray: StandardMaterial;
  private readonly matEntryClean: StandardMaterial;
  private readonly matEntryIntermediate: StandardMaterial;
  private readonly matEntryClose: StandardMaterial;
  private readonly matEntryContact: StandardMaterial;
  private readonly matRetained: StandardMaterial;
  private readonly matRetainedBeacon: StandardMaterial;
  private readonly matTempCavity: StandardMaterial;
  private readonly matBoneShard: StandardMaterial;
  private readonly matBoneTrail: StandardMaterial;
  private readonly matLeadSnowstorm: StandardMaterial;
  private readonly matMachCone: StandardMaterial;
  private readonly matSkinRipple: StandardMaterial;
  private readonly matSkinTent: StandardMaterial;
  private readonly matClothSoakCore: StandardMaterial;
  private readonly matClothSoakHalo: StandardMaterial;
  private readonly matClothDrip: StandardMaterial;
  private readonly matTipSmear: StandardMaterial;
  private readonly matExitMist: StandardMaterial;
  private readonly matExitMistCone: StandardMaterial;
  /** X-Ray outer-shell (cloth) opacity multiplier applied to the cloth soak / drip materials */
  private clothShellAlpha = 1;
  /** Garment-shell entry mesh per pellet index for the shot being traced (clothing-only torsos) */
  private readonly shellEntryMeshes = new Map<number, AbstractMesh>();

  constructor(
    scene: Scene,
    organsRig: BuiltOrgansRig,
    glowLayer: GlowLayer,
    hooks: BallisticsEngineHooks = {},
    subjectRig?: TransformNode,
    traumaRegistry: TraumaRegistry | null = null
  ) {
    this.scene = scene;
    this.organsRig = organsRig;
    this.glowLayer = glowLayer;
    this.hooks = hooks;
    this.traumaRegistry = traumaRegistry;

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

    // 3D Bullet & FX materials
    this.matBulletCopper = new StandardMaterial('mat_ballistics_copper', scene);
    this.matBulletCopper.diffuseColor = new Color3(0.92, 0.62, 0.28);
    this.matBulletCopper.emissiveColor = new Color3(0.65, 0.36, 0.1);
    this.matBulletCopper.specularColor = new Color3(1, 0.88, 0.68);

    this.matBulletLead = new StandardMaterial('mat_ballistics_lead', scene);
    this.matBulletLead.diffuseColor = new Color3(0.68, 0.72, 0.78);
    this.matBulletLead.emissiveColor = new Color3(0.42, 0.48, 0.56);
    this.matBulletLead.specularColor = new Color3(0.95, 0.95, 1.0);

    this.matAirTracer = new StandardMaterial('mat_ballistics_air_tracer', scene);
    this.matAirTracer.emissiveColor = new Color3(1.0, 0.82, 0.42);
    this.matAirTracer.diffuseColor = new Color3(1.0, 0.82, 0.42);
    this.matAirTracer.alpha = 0.48;
    this.matAirTracer.disableLighting = true;

    // Crisp semi-translucent wound channel (NOT added to glowLayer so zero pink bloom wash!)
    this.matChannel = new StandardMaterial('mat_ballistics_channel', scene);
    this.matChannel.diffuseColor = new Color3(0.72, 0.08, 0.14);
    this.matChannel.emissiveColor = new Color3(0.32, 0.03, 0.06);
    this.matChannel.specularColor = new Color3(0.6, 0.25, 0.25);
    this.matChannel.alpha = 0.52;
    this.matChannel.backFaceCulling = false;

    this.matPostExitTail = new StandardMaterial('mat_ballistics_post_exit', scene);
    this.matPostExitTail.emissiveColor = new Color3(0.98, 0.26, 0.32);
    this.matPostExitTail.diffuseColor = new Color3(0.98, 0.26, 0.32);
    this.matPostExitTail.alpha = 0.62;
    this.matPostExitTail.disableLighting = true;

    this.matBloodSpray = new StandardMaterial('mat_ballistics_spray', scene);
    this.matBloodSpray.diffuseColor = new Color3(0.76, 0.04, 0.1);
    this.matBloodSpray.emissiveColor = new Color3(0.45, 0.02, 0.06);
    this.matBloodSpray.alpha = 0.85;

    // Forensic procedural decal materials
    const makeDecalMat = (name: string, tex: DynamicTexture): StandardMaterial => {
      const m = new StandardMaterial(name, scene);
      m.diffuseTexture = tex;
      m.emissiveTexture = tex;
      m.useAlphaFromDiffuseTexture = true;
      m.backFaceCulling = false;
      m.disableLighting = true;
      return m;
    };

    this.matEntryClean = makeDecalMat('mat_decal_entry_clean', createEntryWoundTexture('tex_entry_clean', 'clean', scene));
    this.matEntryIntermediate = makeDecalMat(
      'mat_decal_entry_intermediate',
      createEntryWoundTexture('tex_entry_intermediate', 'intermediate', scene)
    );
    this.matEntryClose = makeDecalMat('mat_decal_entry_close', createEntryWoundTexture('tex_entry_close', 'close', scene));
    this.matEntryContact = makeDecalMat('mat_decal_entry_contact', createEntryWoundTexture('tex_entry_contact', 'contact', scene));
    this.woundVisuals = new FirearmWoundVisuals(scene);

    this.matRetained = new StandardMaterial('mat_ballistics_retained', scene);
    this.matRetained.diffuseColor = new Color3(0.98, 0.72, 0.22);
    this.matRetained.emissiveColor = new Color3(0.68, 0.42, 0.08);
    this.matRetained.specularColor = new Color3(1, 0.9, 0.6);

    this.matRetainedBeacon = new StandardMaterial('mat_ballistics_retained_beacon', scene);
    this.matRetainedBeacon.emissiveColor = new Color3(1.0, 0.78, 0.18);
    this.matRetainedBeacon.diffuseColor = new Color3(1.0, 0.78, 0.18);
    this.matRetainedBeacon.alpha = 0.82;
    this.matRetainedBeacon.disableLighting = true;

    this.matTempCavity = new StandardMaterial('mat_ballistics_temp_cavity', scene);
    this.matTempCavity.diffuseColor = new Color3(0.98, 0.62, 0.18);
    this.matTempCavity.emissiveColor = new Color3(0.62, 0.34, 0.06);
    this.matTempCavity.alpha = 0.2;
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

    this.matMachCone = new StandardMaterial('mat_ballistics_mach_cone', scene);
    this.matMachCone.emissiveColor = new Color3(0.76, 0.92, 1.0);
    this.matMachCone.diffuseColor = new Color3(0.76, 0.92, 1.0);
    this.matMachCone.alpha = 0.18;
    this.matMachCone.backFaceCulling = false;
    this.matMachCone.disableLighting = true;
    this.matMachCone.disableDepthWrite = true;

    // Phase 4: Slow-Mo Skin Kinetic Ripple & Exit Skin Tenting materials
    this.matSkinRipple = new StandardMaterial('mat_ballistics_skin_ripple', scene);
    this.matSkinRipple.emissiveColor = new Color3(1.0, 0.62, 0.48);
    this.matSkinRipple.diffuseColor = new Color3(1.0, 0.62, 0.48);
    this.matSkinRipple.alpha = 0.34;
    this.matSkinRipple.disableLighting = true;
    this.matSkinRipple.disableDepthWrite = true;

    this.matSkinTent = new StandardMaterial('mat_ballistics_skin_tent', scene);
    this.matSkinTent.diffuseColor = new Color3(0.86, 0.52, 0.46);
    this.matSkinTent.emissiveColor = new Color3(0.32, 0.08, 0.08);
    this.matSkinTent.alpha = 0.56;
    this.matSkinTent.backFaceCulling = false;

    // Gun cloth soak (dress) + outer drips: alpha-blended, never write depth, drawn after faded X-Ray shells
    const makeSoakMat = (name: string, tex: DynamicTexture): StandardMaterial => {
      const m = new StandardMaterial(name, scene);
      m.diffuseTexture = tex;
      m.useAlphaFromDiffuseTexture = true;
      m.emissiveColor = new Color3(0.16, 0.0, 0.01);
      m.specularColor = new Color3(0.32, 0.12, 0.12);
      m.specularPower = 48;
      m.backFaceCulling = false;
      m.disableDepthWrite = true;
      m.zOffset = -6;
      return m;
    };
    this.matClothSoakCore = makeSoakMat('mat_gun_cloth_soak_core', createClothSoakTexture('tex_gun_cloth_soak_core', false, scene));
    this.matClothSoakHalo = makeSoakMat('mat_gun_cloth_soak_halo', createClothSoakTexture('tex_gun_cloth_soak_halo', true, scene));

    this.matClothDrip = new StandardMaterial('mat_gun_cloth_drip', scene);
    this.matClothDrip.diffuseColor = new Color3(0.36, 0.01, 0.03);
    this.matClothDrip.emissiveColor = new Color3(0.14, 0.0, 0.01);
    this.matClothDrip.specularColor = new Color3(0.9, 0.55, 0.55);
    this.matClothDrip.specularPower = 96;
    this.matClothDrip.alpha = 0.92;
    this.matClothDrip.disableDepthWrite = true;

    this.matTipSmear = new StandardMaterial('mat_gun_tip_smear', scene);
    this.matTipSmear.diffuseColor = new Color3(0.42, 0.02, 0.04);
    this.matTipSmear.emissiveColor = new Color3(0.2, 0.0, 0.02);
    this.matTipSmear.specularColor = new Color3(1, 0.7, 0.7);
    this.matTipSmear.specularPower = 128;
    this.matTipSmear.alpha = 0.62;
    this.matTipSmear.disableDepthWrite = true;

    this.matExitMist = new StandardMaterial('mat_gun_exit_mist', scene);
    this.matExitMist.diffuseColor = new Color3(0.55, 0.03, 0.05);
    this.matExitMist.emissiveColor = new Color3(0.32, 0.01, 0.03);
    this.matExitMist.specularColor = new Color3(0.6, 0.3, 0.3);
    this.matExitMist.alpha = 0.85;
    this.matExitMist.disableDepthWrite = true;

    this.matExitMistCone = new StandardMaterial('mat_gun_exit_mist_cone', scene);
    this.matExitMistCone.diffuseColor = new Color3(0.6, 0.05, 0.07);
    this.matExitMistCone.emissiveColor = new Color3(0.36, 0.02, 0.04);
    this.matExitMistCone.alpha = 0.16;
    this.matExitMistCone.backFaceCulling = false;
    this.matExitMistCone.disableLighting = true;
    this.matExitMistCone.disableDepthWrite = true;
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
      timelines.set(sv.shotNumber, { progress: sv.progress, playing: sv.playing });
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
    // Cloth soak / drips fade with the X-Ray garment shell opacity (same rule as stab cloth stains)
    this.clothShellAlpha = computeOuterShellAlpha(enabled, opacity ?? (enabled ? 0.28 : 1)).cloth;
    this.matClothSoakCore.alpha = this.clothShellAlpha;
    this.matClothSoakHalo.alpha = this.clothShellAlpha;
    this.matClothDrip.alpha = 0.92 * this.clothShellAlpha;
    for (let i = 0; i < this.shotVisuals.length; i++) {
      const sv = this.shotVisuals[i];
      const showTempCavity = enabled && sv.progress >= 0.35 && sv.progress < 0.98;
      for (let j = 0; j < sv.pellets.length; j++) {
        const p = sv.pellets[j];
        if (p.tempCavityMesh && !p.tempCavityMesh.isDisposed()) {
          p.tempCavityMesh.isVisible = showTempCavity;
        }
      }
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
    muzzleOrigin?: Vector3
  ): ShotReport | null {
    const ballistics = computeBallisticsAtDistance(weapon, distanceMeters);
    const rays = this.buildPelletRays(baseRay, weapon, ballistics.effectiveSpreadDeg);

    // Ensure organ world bounds are fresh
    this.organsRig.organRoot.computeWorldMatrix(true);
    for (const m of this.organsRig.allOrganMeshes) {
      m.computeWorldMatrix(true);
      m.refreshBoundingInfo(false, false);
    }

    const projectileResults: ProjectileResult[] = [];
    let anyHit = false;
    this.shellEntryMeshes.clear();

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

  private buildPelletRays(baseRay: Ray, weapon: WeaponSpec, spreadDeg: number): Ray[] {
    const baseDir = baseRay.direction.clone().normalize();
    if (weapon.pelletCount <= 1 || spreadDeg <= 0.01) {
      return [new Ray(baseRay.origin.clone(), baseDir, 12)];
    }

    const refUp = Math.abs(baseDir.y) > 0.9 ? new Vector3(1, 0, 0) : Vector3.Up();
    const right = Vector3.Cross(refUp, baseDir).normalize();
    const up = Vector3.Cross(baseDir, right).normalize();

    const maxTan = Math.tan((spreadDeg * Math.PI) / 180);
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

    const bodyPredicate = (m: AbstractMesh): boolean =>
      Boolean(m.metadata?.isCharacterBody) && m.isVisible;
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
        if (ballistics.impactEnergyJ >= 360) {
          const shardCount = ballistics.impactEnergyJ >= 900 ? 3 : 2;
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
    for (const h of this.scene.multiPickWithRay(pickRay, isOuterShellMesh) ?? []) {
      if (!h.hit || !h.pickedMesh || !h.pickedPoint || !(h.distance > 0)) continue;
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

  /** Projects one soaked-cloth decal on a garment mesh; falls back to a flush surface patch if CreateDecal is empty */
  private projectClothSoak(
    name: string,
    mesh: AbstractMesh,
    point: Vector3,
    normal: Vector3,
    size: number,
    angle: number,
    halo: boolean,
    fallbackParent: TransformNode
  ): Mesh | null {
    const mat = halo ? this.matClothSoakHalo : this.matClothSoakCore;
    let decal: Mesh | null = null;
    try {
      mesh.computeWorldMatrix(true);
      decal = MeshBuilder.CreateDecal(name, mesh, {
        position: point.clone(),
        normal: normal.clone(),
        size: new Vector3(size, size, Math.max(0.02, size * 0.6)),
        angle,
        cullBackFaces: true,
        localMode: true,
      });
    } catch {
      decal = null;
    }
    if (decal && decal.getTotalVertices() === 0) {
      decal.dispose(false, false);
      decal = null;
    }
    if (!decal) {
      // Fallback surface patch: flush disc lifted 1.5 mm along the outward garment normal
      const marker = new TransformNode(`${name}_mk`, this.scene);
      marker.parent = fallbackParent;
      marker.position.copyFrom(point).addInPlace(normal.scale(halo ? 0.0014 : 0.0018));
      alignUpAxis(marker, normal);
      decal = MeshBuilder.CreateDisc(`${name}_patch`, { radius: size * 0.5, tessellation: 28 }, this.scene);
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
    decal.alphaIndex = halo ? GUN_CLOTH_ALPHA_INDEX.halo : GUN_CLOTH_ALPHA_INDEX.core;
    decal.metadata = { isBloodVisual: true, isWoundDecal: true, isGunClothSoak: true };
    decal.isVisible = false;
    decal.visibility = 0;
    return decal;
  }

  /**
   * Soaks every garment layer the bullet line crosses near the entry and exit (outer dress first), plus 1-3 outer
   * blood drips running down from each soak. All timing is pre-baked -> pure f(u) in `applyBloodExtras`.
   */
  private buildClothSoak(
    shotNumber: number,
    pelletIndex: number,
    entry: Vector3,
    tissueDir: Vector3,
    end: Vector3,
    exitDir: Vector3,
    isThroughAndThrough: boolean,
    exitRatio: number,
    severity: number,
    bodyParent: TransformNode,
    soaks: ClothSoakVisual[],
    drips: ClothDripVisual[]
  ): void {
    const shellEntryMesh = this.shellEntryMeshes.get(pelletIndex) ?? null;
    const isGarment = (m: AbstractMesh): boolean => {
      if (!isOuterShellMesh(m)) return false;
      const cls = (m.metadata as ShellMeta).meshClass;
      return cls === 'clothing' || m === shellEntryMesh;
    };

    const sites: { mesh: AbstractMesh; point: Vector3; normal: Vector3; isExit: boolean }[] = [];
    const collect = (origin: Vector3, dir: Vector3, len: number, isExit: boolean): void => {
      const hits = (this.scene.multiPickWithRay(new Ray(origin, dir, len), isGarment) ?? [])
        .filter((h) => h.hit && h.pickedMesh && h.pickedPoint)
        .sort((a, b) => (isExit ? b.distance - a.distance : a.distance - b.distance));
      const seen = new Set<AbstractMesh>();
      for (const h of hits) {
        if (seen.has(h.pickedMesh!) || seen.size >= 2) continue;
        seen.add(h.pickedMesh!);
        const n = h.getNormal(true)?.normalize() ?? dir.scale(isExit ? 1 : -1);
        // Outward: against travel at entry, along travel at exit
        if (isExit ? Vector3.Dot(n, dir) < 0 : Vector3.Dot(n, dir) > 0) n.scaleInPlace(-1);
        sites.push({ mesh: h.pickedMesh!, point: h.pickedPoint!.clone(), normal: n, isExit });
      }
    };
    // Entry window: 8 cm outside -> 2.5 cm inside the entry; exit window: 2.5 cm inside -> 8 cm outside the exit
    collect(entry.subtract(tissueDir.scale(0.08)), tissueDir, 0.105, false);
    if (isThroughAndThrough) collect(end.subtract(exitDir.scale(0.025)), exitDir, 0.105, true);

    const down = new Vector3(0, -1, 0);
    sites.forEach((site, sIdx) => {
      const r = hash01(shotNumber, pelletIndex, sIdx + 1);
      const base = site.isExit ? 0.05 * Math.min(2.2, 0.8 + exitRatio * 0.35) : 0.042;
      const coreSize = Math.min(0.13, base * (0.75 + 0.6 * severity) * (0.9 + 0.2 * r));
      const haloSize = Math.min(0.2, coreSize * 1.75);
      const angle = r * Math.PI * 2;
      const tag = `gun_cloth_${shotNumber}_${pelletIndex}_${sIdx}`;
      // Entry soaks from penetration onward; exit soaks only once the exit is breached (u >= 0.85)
      const coreStart = site.isExit ? 0.86 : 0.37;
      const coreEnd = site.isExit ? 0.93 : 0.62;
      const haloStart = site.isExit ? 0.9 : 0.55;
      const core = this.projectClothSoak(`${tag}_core`, site.mesh, site.point, site.normal, coreSize, angle, false, bodyParent);
      if (core) soaks.push({ mesh: core, startU: coreStart, endU: coreEnd, maxVis: 0.96 });
      const halo = this.projectClothSoak(`${tag}_halo`, site.mesh, site.point, site.normal, haloSize, angle + 0.9, true, bodyParent);
      if (halo) soaks.push({ mesh: halo, startU: haloStart, endU: 1.0, maxVis: 0.8 });

      // Outer drips: gravity projected on the garment tangent plane
      const nDot = Vector3.Dot(down, site.normal);
      const tangentDown = down.subtract(site.normal.scale(nDot));
      if (tangentDown.lengthSquared() < 0.04) return; // near-horizontal fabric: blood pools, no run
      tangentDown.normalize();
      const dripCount = severity > 0.7 ? 3 : severity > 0.45 ? 2 : 1;
      for (let d = 0; d < dripCount; d++) {
        const rr = hash01(shotNumber, pelletIndex * 7 + d, sIdx + 11);
        const side = Vector3.Cross(site.normal, tangentDown).normalize();
        const origin = site.point
          .add(side.scale((rr - 0.5) * coreSize * 0.7))
          .add(tangentDown.scale(coreSize * 0.3))
          .add(site.normal.scale(0.0025));
        const dir = tangentDown.add(side.scale((rr - 0.5) * 0.18)).normalize();
        const streak = MeshBuilder.CreateCylinder(
          `${tag}_drip_${d}`,
          { height: 1, diameterTop: 0.0042, diameterBottom: 0.0028, tessellation: 8 },
          this.scene
        );
        streak.material = this.matClothDrip;
        streak.parent = bodyParent;
        streak.isPickable = false;
        streak.isVisible = false;
        streak.alphaIndex = GUN_CLOTH_ALPHA_INDEX.drip;
        alignUpAxis(streak, dir.scale(-1));
        const bead = MeshBuilder.CreateSphere(`${tag}_bead_${d}`, { diameter: 0.0062, segments: 6 }, this.scene);
        bead.material = this.matClothDrip;
        bead.parent = bodyParent;
        bead.isPickable = false;
        bead.isVisible = false;
        bead.alphaIndex = GUN_CLOTH_ALPHA_INDEX.drip;
        bead.scaling.set(0.85, 1.25, 0.85);
        alignUpAxis(bead, dir);
        const start = (site.isExit ? 0.9 : 0.6) + rr * 0.06;
        drips.push({
          streak,
          bead,
          origin,
          dir,
          maxLen: (0.035 + 0.06 * severity) * (0.7 + 0.5 * rr),
          startU: start,
          endU: 1.0,
        });
      }
    });
  }

  /** Builds the post-exit high-speed blood mist cone + droplets and the bullet-tip wet smear */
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
    const radial = Math.max(0.002, Math.max(ext.x, ext.z)) * 1.14;
    const axial = Math.max(0.002, ext.y);
    const smear = MeshBuilder.CreateSphere(`gun_tip_smear_${shotNumber}_${pelletIndex}`, { diameter: 1, segments: 10 }, this.scene);
    smear.material = this.matTipSmear;
    smear.parent = bulletCore;
    smear.position.y = axial * 0.42;
    smear.scaling.set(radial * 2, axial * 1.35, radial * 2);
    smear.isPickable = false;
    smear.isVisible = false;

    if (pelletOrder >= (this.graphicsMode === 'smooth' ? 1 : 3)) {
      return { cone: null, smear };
    }

    const refUp = Math.abs(exitDir.y) > 0.9 ? new Vector3(1, 0, 0) : Vector3.Up();
    const right = Vector3.Cross(refUp, exitDir).normalize();
    const up = Vector3.Cross(exitDir, right).normalize();
    const baseCount = (isHeavy ? 16 : 10) + Math.round(14 * severity);
    const count = this.graphicsMode === 'smooth' ? Math.max(6, Math.floor(baseCount / 2)) : baseCount;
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
      const baseScale = (0.0018 + 0.0034 * h3) * (0.85 + 0.4 * severity);
      const m = MeshBuilder.CreateSphere(`gun_exit_mist_${shotNumber}_${pelletIndex}_${i}`, { diameter: 1, segments: 4 }, this.scene);
      m.material = this.matExitMist;
      m.parent = shotRoot;
      m.isPickable = false;
      m.isVisible = false;
      alignUpAxis(m, dir);
      mist.push({ mesh: m, dir, reach: 0.38 + 0.55 * h2 * h3 + 0.12 * h1, drop: 0.02 + 0.05 * h3, baseScale });
    }

    const cone = MeshBuilder.CreateCylinder(
      `gun_exit_mist_cone_${shotNumber}_${pelletIndex}`,
      { height: 1, diameterTop: 1, diameterBottom: 0.12, tessellation: 18 },
      this.scene
    );
    cone.material = this.matExitMistCone;
    cone.parent = shotRoot;
    cone.isPickable = false;
    cone.isVisible = false;
    alignUpAxis(cone, exitDir);
    cone.metadata = { halfAngle };
    return { cone, smear };
  }

  /** Deterministic f(u) for cloth soak, outer drips, bullet-tip smear and exit mist (scrub-safe both ways) */
  private applyBloodExtras(p: AnimatedPelletVisual, u: number): void {
    for (const s of p.clothSoaks) {
      if (s.mesh.isDisposed()) continue;
      const k = smooth01((u - s.startU) / Math.max(0.01, s.endU - s.startU));
      s.mesh.isVisible = k > 0.001;
      s.mesh.visibility = k * s.maxVis;
    }
    for (const d of p.clothDrips) {
      const k = smooth01((u - d.startU) / Math.max(0.01, d.endU - d.startU));
      const show = k > 0.01;
      d.streak.isVisible = show;
      d.bead.isVisible = show;
      if (!show) continue;
      const len = Math.max(0.002, d.maxLen * k);
      d.streak.scaling.set(1, len, 1);
      d.streak.position.set(
        d.origin.x + d.dir.x * len * 0.5,
        d.origin.y + d.dir.y * len * 0.5,
        d.origin.z + d.dir.z * len * 0.5
      );
      d.bead.position.set(d.origin.x + d.dir.x * len, d.origin.y + d.dir.y * len, d.origin.z + d.dir.z * len);
    }

    // Exit breach: t >= exitT (u >= 0.85) on a through-and-through track
    const exitT = p.isThroughAndThrough ? (u - 0.85) / 0.15 : -1;
    const breached = exitT >= 0 && u < 0.99;
    if (p.tipSmearMesh) {
      p.tipSmearMesh.isVisible = breached;
      if (breached) p.tipSmearMesh.visibility = Math.min(1, 0.35 + exitT * 4) * (0.55 + 0.35 * p.bleedSeverity);
    }
    for (const m of p.exitMist) {
      if (!breached || exitT < 0.01) {
        m.mesh.isVisible = false;
        continue;
      }
      // Bullet post-exit travel matches PHASE 3: end -> exitOut (0.36 m) linearly in exitT
      const travel = 0.36 * exitT * m.reach;
      const sc = m.baseScale * (1 + exitT * 1.6);
      m.mesh.isVisible = true;
      m.mesh.position.set(
        p.end.x + m.dir.x * travel,
        p.end.y + m.dir.y * travel - m.drop * exitT * exitT,
        p.end.z + m.dir.z * travel
      );
      m.mesh.scaling.set(sc, sc * (2.6 - 1.2 * exitT), sc);
      m.mesh.visibility = Math.max(0, 1 - exitT * 0.9) * (0.6 + 0.4 * p.bleedSeverity);
    }
    if (p.exitMistCone) {
      const showCone = breached && exitT > 0.01;
      p.exitMistCone.isVisible = showCone;
      if (showCone) {
        const len = Math.max(0.01, 0.36 * exitT * 0.88);
        const halfAngle = (p.exitMistCone.metadata?.halfAngle as number) ?? 0.16;
        const diam = Math.max(0.006, 2 * Math.tan(halfAngle) * len);
        p.exitMistCone.scaling.set(diam, len, diam);
        p.exitMistCone.position.set(
          p.end.x + p.seg2Dir.x * len * 0.5,
          p.end.y + p.seg2Dir.y * len * 0.5,
          p.end.z + p.seg2Dir.z * len * 0.5
        );
        p.exitMistCone.visibility = Math.sin(Math.min(1, exitT) * Math.PI) * (0.7 + 0.3 * p.bleedSeverity);
      }
    }
  }

  /** Builds a weapon-accurate 3D bullet model (Round Nose, expanding JHP with petals, pointed Spitzer rifle, or spherical buckshot) */
  private buildBulletModel(
    weapon: WeaponSpec,
    namePrefix: string,
    parent: TransformNode
  ): { root: TransformNode; core: Mesh; jhpPetals: Mesh[] } {
    const root = new TransformNode(`${namePrefix}_root`, this.scene);
    root.parent = parent;
    const jhpPetals: Mesh[] = [];

    if (weapon.category === 'shotgun') {
      if (weapon.isSlug) {
        // Massive 12-Gauge 1-oz Rifled Lead Slug
        const slug = MeshBuilder.CreateCylinder(
          `${namePrefix}_slug`,
          { height: 0.028, diameterTop: 0.020, diameterBottom: 0.022, tessellation: 14 },
          this.scene
        );
        slug.material = this.matBulletLead;
        slug.parent = root;
        slug.isPickable = false;
        this.glowLayer.addIncludedOnlyMesh(slug);
        return { root, core: slug, jhpPetals };
      }
      // Spherical Buckshot (0.017m) or fine Birdshot (0.010m) lead pellet
      const diam = weapon.ammoId === 'shotgun_birdshot' ? 0.010 : 0.017;
      const sphere = MeshBuilder.CreateSphere(
        `${namePrefix}_pellet`,
        { diameter: diam, segments: weapon.ammoId === 'shotgun_birdshot' ? 6 : 12 },
        this.scene
      );
      sphere.material = this.matBulletLead;
      sphere.parent = root;
      sphere.isPickable = false;
      if (weapon.ammoId !== 'shotgun_birdshot') {
        this.glowLayer.addIncludedOnlyMesh(sphere);
      }
      return { root, core: sphere, jhpPetals };
    }

    if (weapon.category === 'rifle') {
      // Pointed elongated Spitzer rifle projectile (spins around local Y axis!)
      const diam = weapon.id === 'm24_762' ? 0.018 : 0.014;
      const bodyLen = weapon.id === 'm24_762' ? 0.036 : 0.030;
      const tipLen = weapon.id === 'm24_762' ? 0.026 : 0.022;

      const body = MeshBuilder.CreateCylinder(
        `${namePrefix}_body`,
        { diameterTop: diam, diameterBottom: diam * 0.88, height: bodyLen, tessellation: 12 },
        this.scene
      );
      body.position.y = -tipLen * 0.35;
      body.material = this.matBulletCopper;
      body.parent = root;
      body.isPickable = false;

      const tip = MeshBuilder.CreateCylinder(
        `${namePrefix}_tip`,
        { diameterTop: 0.0015, diameterBottom: diam, height: tipLen, tessellation: 12 },
        this.scene
      );
      tip.position.y = bodyLen * 0.5 + tipLen * 0.15;
      tip.material = this.matBulletCopper;
      tip.parent = root;
      tip.isPickable = false;

      this.glowLayer.addIncludedOnlyMesh(body);
      this.glowLayer.addIncludedOnlyMesh(tip);
      return { root, core: body, jhpPetals };
    }

    if (weapon.expandsOnImpact) {
      // 9mm JHP: Copper hollow-point core + 6 articulated expansion petals that mushroom open in tissue!
      const core = MeshBuilder.CreateCylinder(
        `${namePrefix}_jhp_core`,
        { diameterTop: 0.015, diameterBottom: 0.016, height: 0.022, tessellation: 14 },
        this.scene
      );
      core.material = this.matBulletCopper;
      core.parent = root;
      core.isPickable = false;
      this.glowLayer.addIncludedOnlyMesh(core);

      for (let i = 0; i < 6; i++) {
        const ang = (i / 6) * Math.PI * 2;
        const petal = MeshBuilder.CreateBox(
          `${namePrefix}_petal_${i}`,
          { width: 0.0055, height: 0.012, depth: 0.0028 },
          this.scene
        );
        petal.position.set(Math.cos(ang) * 0.006, 0.009, Math.sin(ang) * 0.006);
        petal.rotation.y = -ang + Math.PI / 2;
        petal.material = this.matBulletCopper;
        petal.parent = root;
        petal.isPickable = false;
        jhpPetals.push(petal);
      }
      return { root, core, jhpPetals };
    }

    // 9mm FMJ / .45 ACP Round Nose copper bullet
    const diam = weapon.id === 'colt_m1911' ? 0.021 : 0.016;
    const h = weapon.id === 'colt_m1911' ? 0.026 : 0.024;
    const core = MeshBuilder.CreateCylinder(
      `${namePrefix}_rn_body`,
      { diameterTop: diam * 0.94, diameterBottom: diam, height: h * 0.65, tessellation: 14 },
      this.scene
    );
    core.material = this.matBulletCopper;
    core.parent = root;
    core.isPickable = false;

    const nose = MeshBuilder.CreateSphere(
      `${namePrefix}_rn_nose`,
      { diameter: diam * 0.94, segments: 12 },
      this.scene
    );
    nose.position.y = h * 0.32;
    nose.material = this.matBulletCopper;
    nose.parent = root;
    nose.isPickable = false;

    this.glowLayer.addIncludedOnlyMesh(core);
    this.glowLayer.addIncludedOnlyMesh(nose);
    return { root, core, jhpPetals };
  }

  /** Builds a tapered semi-translucent wound channel ribbon (narrow entry -> cavity profile -> wider exit or tapered stop) */
  private buildTaperedChannelMesh(
    name: string,
    weapon: WeaponSpec,
    isThroughAndThrough: boolean,
    exitRatio: number,
    parent: TransformNode
  ): Mesh {
    const entryR = Math.max(0.0038, (weapon.permanentCavityMm / 1000) * 0.42);
    const rings = 14;
    const radial = 12;
    const pathArray: Vector3[][] = [];

    for (let i = 0; i <= rings; i++) {
      const t = i / rings; // 0 = entry (local y=0), 1 = end (local y=1)
      let radiusFactor = 1.0;
      if (isThroughAndThrough) {
        const belly = weapon.highVelocityYaw ? 0.75 * Math.sin(t * Math.PI) : 0.25 * Math.sin(t * Math.PI);
        const exitFlare = Math.pow(t, 1.45) * (Math.min(2.6, exitRatio) - 1.0);
        radiusFactor = 1.0 + belly + exitFlare;
      } else {
        // Retained bullet (e.g. JHP): widens as bullet expands then tapers cleanly at stop
        const expand = weapon.expandsOnImpact ? 0.72 * Math.sin(Math.pow(t, 0.75) * Math.PI) : 0.28 * Math.sin(t * Math.PI);
        const stopTaper = t > 0.88 ? Math.max(0.35, 1 - (t - 0.88) * 5) : 1.0;
        radiusFactor = (1.0 + expand) * stopTaper;
      }

      const r = entryR * radiusFactor;
      const ring: Vector3[] = [];
      for (let j = 0; j <= radial; j++) {
        const a = (j / radial) * Math.PI * 2;
        ring.push(new Vector3(Math.cos(a) * r, t, Math.sin(a) * r));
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
    // Finalize any earlier in-progress shot so rapid multi-shots NEVER leave transient VFX frozen mid-flight
    for (let i = 0; i < this.shotVisuals.length; i++) {
      const prevSv = this.shotVisuals[i];
      if (prevSv.playing || prevSv.progress < 1) {
        prevSv.playing = false;
        prevSv.progress = 1;
        this.applyShotAtProgress(prevSv, 1, false);
      }
    }

    const shotRoot = new TransformNode(`shot_visual_${report.shotNumber}`, this.scene);
    shotRoot.parent = this.shotsRoot;

    const bodyShotRoot = new TransformNode(`shot_body_visual_${report.shotNumber}`, this.scene);
    bodyShotRoot.parent = this.bodyShotsRoot;

    const pellets: AnimatedPelletVisual[] = [];
    const pins: PinItem[] = [];
    const weapon = report.weapon;
    const baseDir = baseRay.direction.clone().normalize();
    const isContact = report.forensic.isContactRange;

    const hitProjectiles = report.projectiles.filter((p) => p.hitCharacter && p.entryPoint && p.endPoint);

    // Zero-Kink Sightline Alignment: compute a collinear air-flight origin strictly along the camera picking ray
    // so bullets fly straight through entry -> internal path -> exit without kinking at the skin!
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
    const isSupersonic = report.ballistics.impactVelocityMs > 343;
    const maxDetailedPellets =
      this.graphicsMode === 'smooth'
        ? weapon.ammoId === 'shotgun_birdshot'
          ? 6
          : 8
        : weapon.ammoId === 'shotgun_birdshot'
          ? 10
          : 12;

    hitProjectiles.forEach((proj, idx) => {
      const isDetailed = idx < maxDetailedPellets;
      const entry = new Vector3(proj.entryPoint!.x, proj.entryPoint!.y, proj.entryPoint!.z);
      const end = new Vector3(proj.endPoint!.x, proj.endPoint!.y, proj.endPoint!.z);
      const deflectionPoint = proj.deflectionPoint
        ? new Vector3(proj.deflectionPoint.x, proj.deflectionPoint.y, proj.deflectionPoint.z)
        : null;

      const seg1Vec = deflectionPoint ? deflectionPoint.subtract(entry) : end.subtract(entry);
      // Channel lengths are the TRUE geometric lengths (no inflation): the red wound channel is clipped strictly to
      // [entryPoint, exitPoint/endPoint] and never protrudes into open air on thin / grazing shots.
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
      const exitOut = end.add(seg2Dir.scale(0.36));

      // 1. Weapon-specific 3D Bullet (world space)
      const { root: bulletRoot, core: bulletCore, jhpPetals } = this.buildBulletModel(
        weapon,
        `bullet_${report.shotNumber}_${proj.pelletIndex}`,
        shotRoot
      );
      bulletRoot.position.copyFrom(startMuzzle);
      alignUpAxis(bulletRoot, airDir);

      // 1b. Faint Supersonic Mach Shock Cone (> 343 m/s) attached to primary projectile during air flight
      let machConeMesh: Mesh | null = null;
      if (isSupersonic && idx === 0 && this.graphicsMode === 'high') {
        machConeMesh = MeshBuilder.CreateCylinder(
          `mach_cone_${report.shotNumber}`,
          { diameterTop: 0.004, diameterBottom: 0.095, height: 0.14, tessellation: 14 },
          this.scene
        );
        machConeMesh.material = this.matMachCone;
        machConeMesh.parent = bulletRoot;
        machConeMesh.position.y = -0.055;
        machConeMesh.isPickable = false;
        machConeMesh.isVisible = false;
      }

      // 2. Crisp Air Flight Tracer Wake (world space)
      const airTracerMesh = MeshBuilder.CreateCylinder(
        `air_tracer_${report.shotNumber}_${proj.pelletIndex}`,
        { height: 1, diameterTop: 0.0028, diameterBottom: 0.0012, tessellation: 8 },
        this.scene
      );
      airTracerMesh.material = this.matAirTracer;
      airTracerMesh.parent = shotRoot;
      airTracerMesh.isPickable = false;
      airTracerMesh.isVisible = false;
      alignUpAxis(airTracerMesh, airDir);

      // 3. Tapered Semi-Translucent Permanent Wound Channel (body-attached -> moves with subjectRig!)
      const channelMesh = this.buildTaperedChannelMesh(
        `channel_${report.shotNumber}_${proj.pelletIndex}`,
        weapon,
        deflectionPoint ? false : proj.isThroughAndThrough,
        deflectionPoint ? 1.4 : proj.exitToEntryRatio,
        bodyShotRoot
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
          bodyShotRoot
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
      if (isDetailed) {
        const entryDisc = MeshBuilder.CreateDisc(
          `entry_decal_${report.shotNumber}_${proj.pelletIndex}`,
          { radius: entryDecalSize * 0.5, tessellation: 24 },
          this.scene
        );
        entryDisc.rotation.x = Math.PI / 2;
        entryDisc.material =
          rangeTier === 'contact'
            ? this.matEntryContact
            : rangeTier === 'close'
              ? this.matEntryClose
              : rangeTier === 'intermediate'
                ? this.matEntryIntermediate
                : this.matEntryClean;
        entryDisc.parent = entryMarker;
        entryDisc.isPickable = false;
      }
      entryMarker.setEnabled(false);

      // 4b. Phase 4 Slow-Mo Skin Kinetic Ripple at Entry (High graphics mode only)
      let entryRippleMesh: Mesh | null = null;
      if (this.graphicsMode === 'high' && idx === 0) {
        entryRippleMesh = MeshBuilder.CreateTorus(
          `entry_ripple_${report.shotNumber}`,
          { diameter: 0.036, thickness: 0.0032, tessellation: 24 },
          this.scene
        );
        entryRippleMesh.material = this.matSkinRipple;
        entryRippleMesh.parent = entryMarker;
        entryRippleMesh.position.y = 0.0025;
        entryRippleMesh.isPickable = false;
        entryRippleMesh.isVisible = false;
      }

      // 4c. Forensic wounds: asymmetric exit decal + rim fragments, close-range ENTRY fouling,
      // and near-exit subcutaneous bulge + X-Ray-only retained bullet (timeline driven by setShotProgress)
      const woundResult = isDetailed
        ? this.woundVisuals.spawnWound({
            shotId: report.shotNumber,
            pelletIndex: proj.pelletIndex,
            isPrimaryPellet: idx === 0,
            weapon,
            distanceMeters: report.ballistics.distanceMeters,
            hitBone: proj.hitBone,
            residualVelocityMs: proj.residualVelocityMs,
            isThroughAndThrough: proj.isThroughAndThrough,
            isRetained: proj.isRetained,
            entryPoint: entry,
            entryNormal: eNorm,
            entryDirection: tissueDir,
            exitPoint: proj.isThroughAndThrough && proj.exitPoint ? end : null,
            exitNormal:
              proj.isThroughAndThrough && proj.exitNormal
                ? new Vector3(proj.exitNormal.x, proj.exitNormal.y, proj.exitNormal.z).normalize()
                : null,
            exitDirection: seg2Dir,
            retainedEnd: proj.isRetained ? end : null,
            trackLengthCm: proj.trackLengthCm,
            bodyParent: bodyShotRoot,
          })
        : null;

      // 5. Exit Wound Decal + Post-Exit Tail + Blood Spray OR Deformed Retained Bullet
      let exitMarker: TransformNode | null = null;
      let exitTentMesh: Mesh | null = null;
      let postExitTailMesh: Mesh | null = null;
      let retainedMarker: TransformNode | null = null;
      let retainedBeacon: Mesh | null = null;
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

        // Anatomically bounded exit wound diameter (clearly larger than entry, capped <= 5.2 cm)
        const exitDiam = Math.min(0.052, entryBaseDiam * Math.min(2.6, proj.exitToEntryRatio) * 1.12);
        // Exit wound visuals are rendered by FirearmWoundVisuals (asymmetric forensic decals) — no legacy disc here
        exitMarker.setEnabled(false);

        // 5a. Phase 4 Slow-Mo Skin Tenting bulge right before exit rupture (High graphics mode only)
        if (this.graphicsMode === 'high' && idx === 0) {
          exitTentMesh = MeshBuilder.CreateCylinder(
            `exit_tent_${report.shotNumber}`,
            {
              height: 0.022,
              diameterTop: 0.005,
              diameterBottom: Math.max(0.036, exitDiam * 0.92),
              tessellation: 16,
            },
            this.scene
          );
          exitTentMesh.material = this.matSkinTent;
          exitTentMesh.parent = bodyShotRoot;
          exitTentMesh.position.copyFrom(end).addInPlace(xNorm.scale(0.004));
          alignUpAxis(exitTentMesh, xNorm);
          exitTentMesh.isPickable = false;
          exitTentMesh.isVisible = false;
        }

        // Post-Exit Trajectory Tail (world space)
        postExitTailMesh = MeshBuilder.CreateCylinder(
          `post_exit_tail_${report.shotNumber}_${proj.pelletIndex}`,
          { height: 1, diameterTop: 0.0018, diameterBottom: 0.0052, tessellation: 10 },
          this.scene
        );
        postExitTailMesh.material = this.matPostExitTail;
        postExitTailMesh.parent = shotRoot;
        postExitTailMesh.isPickable = false;
        postExitTailMesh.position.copyFrom(end);
        alignUpAxis(postExitTailMesh, seg2Dir);
        postExitTailMesh.isVisible = false;

        // Post-exit outward blood/tissue mist spray droplets (world space, capped for mobile FPS)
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
            const drop = MeshBuilder.CreateSphere(
              `spray_${report.shotNumber}_${proj.pelletIndex}_${d}`,
              { diameter: 0.0055 + (d % 3) * 0.002, segments: 6 },
              this.scene
            );
            drop.material = this.matBloodSpray;
            drop.parent = shotRoot;
            drop.isPickable = false;
            drop.isVisible = false;
            sprayDroplets.push({ mesh: drop, dir: dDir, speed: 0.18 + (d % 5) * 0.055 });
          }
        }
      } else if (proj.isRetained && isDetailed && !woundResult?.hasSubcutaneousBullet) {
        // Deformed / Mushroomed Retained Bullet embedded at exact stopping point (body-attached!)
        retainedMarker = new TransformNode(`retained_mk_${report.shotNumber}_${proj.pelletIndex}`, this.scene);
        retainedMarker.parent = bodyShotRoot;
        retainedMarker.position.copyFrom(end);
        alignUpAxis(retainedMarker, seg2Dir);

        const deformedHead = MeshBuilder.CreateCylinder(
          `retained_slug_${report.shotNumber}_${proj.pelletIndex}`,
          {
            height: weapon.expandsOnImpact ? 0.015 : 0.020,
            diameterTop: weapon.isSlug ? 0.028 : weapon.expandsOnImpact ? 0.024 : 0.016,
            diameterBottom: weapon.isSlug ? 0.022 : 0.013,
            tessellation: 14,
          },
          this.scene
        );
        deformedHead.material = this.matRetained;
        deformedHead.parent = retainedMarker;
        deformedHead.isPickable = false;
        this.glowLayer.addIncludedOnlyMesh(deformedHead);

        retainedBeacon = MeshBuilder.CreateTorus(
          `retained_beacon_${report.shotNumber}_${proj.pelletIndex}`,
          { diameter: 0.036, thickness: 0.0028, tessellation: 24 },
          this.scene
        );
        retainedBeacon.material = this.matRetainedBeacon;
        retainedBeacon.parent = retainedMarker;
        retainedBeacon.isPickable = false;
        retainedMarker.setEnabled(false);
      }

      // 5b. Secondary Bone Fragment Shards (body-attached!)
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

      // 5c. Lead Snowstorm Metallic Micro-Fragments (body-attached!)
      if (weapon.fragmentsOnImpact && idx === 0) {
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

      // 6. Real-Time Rifle / Slug Temporary Cavity Shockwave Mesh (X-Ray only & transient!)
      let tempCavityMesh: Mesh | null = null;
      const tempCavityTargetRadius = Math.min(0.055, report.ballistics.effectiveTempCavityCm / 100);
      // Axially clipped to [entry, end]: the cavity ellipsoid never extends past exitPoint into open air
      const tempCavityHalfLen = Math.max(
        0.002,
        Math.min(Vector3.Distance(entry, end) * 0.5, Math.max(0.032, channelLength * 0.48))
      );

      if (report.ballistics.effectiveTempCavityCm >= 2.0 && isDetailed) {
        tempCavityMesh = MeshBuilder.CreateSphere(
          `temp_cavity_${report.shotNumber}_${proj.pelletIndex}`,
          { diameter: 2, segments: 18 },
          this.scene
        );
        tempCavityMesh.material = this.matTempCavity;
        tempCavityMesh.parent = bodyShotRoot;
        tempCavityMesh.isPickable = false;
        tempCavityMesh.position.copyFrom(Vector3.Lerp(entry, end, 0.5));
        alignUpAxis(tempCavityMesh, tissueDir);
        tempCavityMesh.scaling.set(0.001, 0.001, 0.001);
        tempCavityMesh.isVisible = false;
      }

      // 7. Crisp Retina HTML Pins (attach to primary projectile so mobile screen stays uncluttered!)
      if (idx === 0) {
        pins.push({
          el: this.createPinElement(
            hitProjectiles.length > 1 ? `เข้า (×${hitProjectiles.length})` : 'เข้า',
            'entry'
          ),
          worldPos: entry.clone(),
          appearAtU: 0.35,
        });
        if (proj.isThroughAndThrough && proj.exitPoint) {
          pins.push({
            el: this.createPinElement(`ออก • ใหญ่กว่าเข้า ${proj.exitToEntryRatio.toFixed(1)}×`, 'exit'),
            worldPos: end.clone(),
            appearAtU: 0.85,
          });
        } else if (proj.isRetained) {
          pins.push({
            el: this.createPinElement(`ฝังใน • ลึก ${proj.trackLengthCm.toFixed(1)} ซม.`, 'retained'),
            worldPos: end.clone(),
            appearAtU: 0.85,
          });
        }
      }

      // 5c. Clothing-only torsos / dresses: soaked cloth decals + outer drips, exit mist + bullet-tip smear
      const bleedSeverity = this.computeGunBleedSeverity(weapon, proj.organHits);
      const clothSoaks: ClothSoakVisual[] = [];
      const clothDrips: ClothDripVisual[] = [];
      const exitMist: ExitMistDroplet[] = [];
      let tipSmearMesh: Mesh | null = null;
      let exitMistCone: Mesh | null = null;
      if (isDetailed && idx < (this.graphicsMode === 'smooth' ? 3 : 6)) {
        this.buildClothSoak(
          report.shotNumber,
          proj.pelletIndex,
          entry,
          tissueDir,
          end,
          seg2Dir,
          proj.isThroughAndThrough,
          proj.exitToEntryRatio,
          bleedSeverity,
          bodyShotRoot,
          clothSoaks,
          clothDrips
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
        airTracerMesh,
        channelMesh,
        channelMesh2,
        postExitTailMesh,
        entryMarker,
        exitMarker,
        retainedMarker,
        retainedBeacon,
        tempCavityMesh,
        tempCavityTargetRadius,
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
        clothDrips,
        tipSmearMesh,
        exitMist,
        exitMistCone,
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

  private disposeSingleShotVisual(sv: ShotVisualRecord): void {
    const idx = this.shotVisuals.indexOf(sv);
    if (idx >= 0) this.shotVisuals.splice(idx, 1);
    this.woundVisuals.releaseShot(sv.shotNumber);
    // Cloth soak decals live under the garment mesh (localMode), not under the shot roots: free them explicitly
    for (const p of sv.pellets) {
      for (const soak of p.clothSoaks) {
        if (!soak.mesh.isDisposed()) soak.mesh.dispose(false, false);
      }
      p.clothSoaks.length = 0;
      for (const d of p.clothDrips) {
        if (!d.streak.isDisposed()) d.streak.dispose(false, false);
        if (!d.bead.isDisposed()) d.bead.dispose(false, false);
      }
      p.clothDrips.length = 0;
      for (const m of p.exitMist) {
        if (!m.mesh.isDisposed()) m.mesh.dispose(false, false);
      }
      p.exitMist.length = 0;
      if (p.exitMistCone && !p.exitMistCone.isDisposed()) p.exitMistCone.dispose(false, false);
      if (p.tipSmearMesh && !p.tipSmearMesh.isDisposed()) p.tipSmearMesh.dispose(false, false);
    }

    if (!sv.root.isDisposed()) {
      for (const childMesh of sv.root.getChildMeshes(false)) {
        if (childMesh instanceof Mesh) {
          this.glowLayer.removeIncludedOnlyMesh(childMesh);
        }
      }
      sv.root.dispose(false, false);
    }
    if (!sv.bodyRoot.isDisposed()) {
      for (const childMesh of sv.bodyRoot.getChildMeshes(false)) {
        if (childMesh instanceof Mesh) {
          this.glowLayer.removeIncludedOnlyMesh(childMesh);
        }
      }
      sv.bodyRoot.dispose(false, false);
    }
    for (const pin of sv.pins) {
      pin.el.remove();
    }
  }

  /**
   * Deterministically renders a shot at normalized timeline progress u ∈ [0, 1]:
   *   0.00 – 0.35 : Air Flight from collinear sightline -> entry wound (Supersonic Mach cone + shotgun cone!)
   *   0.35 – 0.85 : Tissue Penetration -> auto X-Ray, tapered (or deflected 2-segment) channel, Rifle Yaw/Tumble, JHP/SP bloom, Snowstorm, bone shards!
   *   0.85 – 1.00 : Terminal Exit (Exit Decal + Post-Exit Tail + Blood Spray) OR Retained Deformed Bullet!
   */
  private applyShotAtProgress(
    sv: ShotVisualRecord,
    u: number,
    isLatestShot: boolean
  ): void {
    // Deterministic wound reveal (entry fouling / exit decal / fragments / subcutaneous bulge / X-Ray bullet)
    this.woundVisuals.setShotProgress(sv.shotNumber, u);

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
      if (u >= 0.35) {
        const tissueT = Math.min(1, (u - 0.35) / 0.50);
        for (const p of sv.pellets) {
          for (const oh of p.organHits) {
            if (tissueT >= oh.normalizedTrackT * 0.92) {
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
      if (u < 0.35) {
        // PHASE 1: Air flight -> skin entry
        const t = u / 0.35;
        const curPos = Vector3.Lerp(p.muzzleOrigin, p.entry, t);
        p.bulletRoot.setEnabled(true);
        p.bulletRoot.position.copyFrom(curPos);
        p.bulletCore.rotation.x = 0;
        alignUpAxis(p.bulletRoot, p.airDir);
        if (p.isRifle) {
          p.bulletRoot.rotate(p.airDir, u * 45);
        }
        this.applyJhpExpansion(p, 0);
        if (p.machConeMesh) p.machConeMesh.isVisible = t > 0.05 && t < 0.96;

        const airLen = Math.max(0.005, Vector3.Distance(p.muzzleOrigin, curPos));
        p.airTracerMesh.isVisible = airLen > 0.015;
        p.airTracerMesh.scaling.set(1, airLen, 1);
        p.airTracerMesh.position.copyFrom(Vector3.Lerp(p.muzzleOrigin, curPos, 0.5));

        p.entryMarker.setEnabled(false);
        if (p.entryRippleMesh) p.entryRippleMesh.isVisible = false;
        if (p.exitTentMesh) p.exitTentMesh.isVisible = false;
        p.channelMesh.isVisible = false;
        if (p.channelMesh2) p.channelMesh2.isVisible = false;
        p.exitMarker?.setEnabled(false);
        p.retainedMarker?.setEnabled(false);
        if (p.postExitTailMesh) p.postExitTailMesh.isVisible = false;
        if (p.tempCavityMesh) p.tempCavityMesh.isVisible = false;
        for (const dr of p.sprayDroplets) dr.mesh.isVisible = false;
        for (const sh of p.boneShards) {
          sh.shardMesh.isVisible = false;
          sh.trailMesh.isVisible = false;
        }
        for (const fl of p.snowstormMeshes) fl.isVisible = false;
      } else if (u < 0.85) {
        // PHASE 2: Tissue penetration
        const t = (u - 0.35) / 0.50;
        const easedT = p.isRetained ? 1 - Math.pow(1 - t, 1.55) : t;
        if (p.machConeMesh) p.machConeMesh.isVisible = false;

        // Phase 4: Slow-Mo Entry Skin Kinetic Ripple (u in 0.35..0.54)
        if (p.entryRippleMesh) {
          const rippleU = (u - 0.35) / 0.19;
          if (rippleU > 0 && rippleU < 1) {
            p.entryRippleMesh.isVisible = true;
            const rs = 0.4 + rippleU * 2.4;
            p.entryRippleMesh.scaling.set(rs, 1, rs);
            p.entryRippleMesh.visibility = 1 - rippleU;
          } else {
            p.entryRippleMesh.isVisible = false;
          }
        }

        // Phase 4: Slow-Mo Exit Skin Tenting bulge right before exit rupture (u in 0.74..0.85)
        if (p.exitTentMesh) {
          const tentU = (u - 0.74) / 0.11;
          if (tentU > 0 && tentU <= 1) {
            p.exitTentMesh.isVisible = true;
            p.exitTentMesh.scaling.set(0.7 + 0.4 * tentU, 0.25 + 1.25 * tentU, 0.7 + 0.4 * tentU);
          } else {
            p.exitTentMesh.isVisible = false;
          }
        }

        let curPos: Vector3;
        let curDir: Vector3;
        if (p.deflectionPoint && p.channelMesh2) {
          if (easedT <= p.deflectFrac) {
            const localT = easedT / Math.max(0.01, p.deflectFrac);
            curPos = Vector3.Lerp(p.entry, p.deflectionPoint, localT);
            curDir = p.tissueDir;
            p.channelMesh.isVisible = true;
            p.channelMesh.scaling.set(1, Math.max(0.001, p.seg1Length * localT), 1);
            p.channelMesh2.isVisible = false;
          } else {
            const localT = (easedT - p.deflectFrac) / Math.max(0.01, 1 - p.deflectFrac);
            curPos = Vector3.Lerp(p.deflectionPoint, p.end, localT);
            curDir = p.seg2Dir;
            p.channelMesh.isVisible = true;
            p.channelMesh.scaling.set(1, p.seg1Length, 1);
            p.channelMesh2.isVisible = true;
            p.channelMesh2.scaling.set(1, Math.max(0.001, p.seg2Length * localT), 1);
          }
        } else {
          curPos = Vector3.Lerp(p.entry, p.end, easedT);
          curDir = p.tissueDir;
          p.channelMesh.isVisible = true;
          // seg1Length == channelLength without deflection; a deflected low-detail pellet (no channel2) stops at the
          // deflection point instead of drawing seg2 along seg1's direction out of the body
          p.channelMesh.scaling.set(1, Math.max(0.001, p.seg1Length * easedT), 1);
        }

        // Animate bone fragment shards bursting out right after bone strike!
        if (p.boneShards.length > 0) {
          const shardRawT = (easedT - p.deflectFrac) / Math.max(0.08, 1 - p.deflectFrac);
          const shardT = Math.max(0, Math.min(1, shardRawT * 1.25));
          for (const sh of p.boneShards) {
            if (shardT <= 0.01) {
              sh.shardMesh.isVisible = false;
              sh.trailMesh.isVisible = false;
            } else {
              const sPos = Vector3.Lerp(sh.origin, sh.end, shardT);
              sh.shardMesh.isVisible = true;
              sh.shardMesh.position.copyFrom(sPos);
              sh.shardMesh.rotation.y = shardT * 10;
              sh.trailMesh.isVisible = true;
              const tLen = Math.max(0.004, sh.length * shardT);
              sh.trailMesh.scaling.set(1, tLen, 1);
              sh.trailMesh.position.copyFrom(Vector3.Lerp(sh.origin, sPos, 0.5));
            }
          }
        }

        // Reveal Lead Snowstorm micro-fragments progressively as projectile passes their depth
        for (const fl of p.snowstormMeshes) {
          const appearAt = (fl.metadata?.appearFrac as number) ?? 0.4;
          fl.isVisible = easedT >= appearAt;
        }

        const fullAirLen = Vector3.Distance(p.muzzleOrigin, p.entry);
        p.airTracerMesh.isVisible = p.isShotgun && fullAirLen > 0.02;
        if (p.airTracerMesh.isVisible) {
          p.airTracerMesh.scaling.set(0.65, fullAirLen, 0.65);
          p.airTracerMesh.position.copyFrom(Vector3.Lerp(p.muzzleOrigin, p.entry, 0.5));
        }

        p.entryMarker.setEnabled(true);
        p.bulletRoot.setEnabled(true);
        p.bulletRoot.position.copyFrom(curPos);
        alignUpAxis(p.bulletRoot, curDir);
        if (p.isRifle) {
          // Rifle Yaw/Tumble after penetrating yawStartFrac (~10–12cm for FMJ, ~5cm for SP)!
          if (easedT > p.yawStartFrac) {
            const yawT = Math.min(1, (easedT - p.yawStartFrac) / Math.max(0.15, 1 - p.yawStartFrac));
            p.bulletCore.rotation.x = Math.sin(yawT * Math.PI * 0.72) * (Math.PI * 0.48);
          } else {
            p.bulletCore.rotation.x = 0;
          }
          p.bulletRoot.rotate(curDir, u * 45);
        }
        if (p.isJhp) {
          this.applyJhpExpansion(p, Math.min(1, easedT * 1.15));
        }

        if (p.tempCavityMesh) {
          const showCavity = this.xrayEnabled;
          p.tempCavityMesh.isVisible = showCavity;
          if (showCavity) {
            const wavePulse = Math.sin(t * Math.PI) * 0.55 + t * 0.72;
            const r = Math.max(0.004, p.tempCavityTargetRadius * wavePulse);
            const halfLen = Math.max(
              0.002,
              Math.min(Vector3.Distance(p.entry, curPos) * 0.5, Math.max(0.012, p.channelLength * easedT * 0.48))
            );
            Vector3.LerpToRef(p.entry, curPos, 0.5, this.scratchLerpPos);
            p.tempCavityMesh.position.copyFrom(this.scratchLerpPos);
            p.tempCavityMesh.scaling.set(r, halfLen, r);
            p.tempCavityMesh.visibility = 1.0;
          }
        }

        p.exitMarker?.setEnabled(false);
        p.retainedMarker?.setEnabled(false);
        if (p.postExitTailMesh) p.postExitTailMesh.isVisible = false;
        for (const dr of p.sprayDroplets) dr.mesh.isVisible = false;
      } else {
        // PHASE 3: Terminal Exit OR Embedded Retained Bullet
        const t = (u - 0.85) / 0.15;
        const isSettled = u >= 0.99;
        if (p.machConeMesh) p.machConeMesh.isVisible = false;
        if (p.entryRippleMesh) p.entryRippleMesh.isVisible = false;
        if (p.exitTentMesh) p.exitTentMesh.isVisible = false;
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
          sh.shardMesh.isVisible = true;
          sh.shardMesh.position.copyFrom(sh.end);
          sh.trailMesh.isVisible = true;
          sh.trailMesh.scaling.set(1, sh.length, 1);
          Vector3.LerpToRef(sh.origin, sh.end, 0.5, this.scratchLerpPos);
          sh.trailMesh.position.copyFrom(this.scratchLerpPos);
        }
        for (const fl of p.snowstormMeshes) fl.isVisible = true;

        p.airTracerMesh.isVisible = false;

        if (p.isThroughAndThrough) {
          p.exitMarker?.setEnabled(true);
          Vector3.LerpToRef(p.end, p.exitOut, t, this.scratchLerpPos);
          p.bulletRoot.setEnabled(!isSettled);
          if (!isSettled) {
            p.bulletRoot.position.copyFrom(this.scratchLerpPos);
            alignUpAxis(p.bulletRoot, p.seg2Dir);
            if (p.isRifle) {
              p.bulletRoot.rotate(p.seg2Dir, u * 45);
            }
          }

          if (p.postExitTailMesh) {
            p.postExitTailMesh.isVisible = !isSettled;
            if (!isSettled) {
              const tailLen = Math.max(0.02, 0.32 * Math.min(1, 0.25 + t * 0.85));
              p.postExitTailMesh.scaling.set(1, tailLen, 1);
              p.postExitTailMesh.position.set(
                p.end.x + p.seg2Dir.x * tailLen * 0.5,
                p.end.y + p.seg2Dir.y * tailLen * 0.5,
                p.end.z + p.seg2Dir.z * tailLen * 0.5
              );
              p.postExitTailMesh.visibility = Math.max(0, 1 - t);
            }
          }

          for (const dr of p.sprayDroplets) {
            const showDrop = t > 0.02 && !isSettled;
            dr.mesh.isVisible = showDrop;
            if (showDrop) {
              const travel = dr.speed * Math.pow(t, 0.72);
              dr.mesh.position.set(
                p.end.x + dr.dir.x * travel,
                p.end.y + dr.dir.y * travel - 0.045 * t * t,
                p.end.z + dr.dir.z * travel
              );
              const sc = Math.max(0.25, 1.15 - t * 0.75);
              dr.mesh.scaling.setAll(sc);
              dr.mesh.visibility = Math.max(0, 1 - t);
            }
          }
        } else {
          p.bulletRoot.setEnabled(false);
          p.retainedMarker?.setEnabled(true);
        }

        // Temporary stretch cavity is strictly transient & X-Ray-only: fades out and hides cleanly at u >= 0.98
        if (p.tempCavityMesh) {
          const showCavity = this.xrayEnabled && u < 0.98;
          p.tempCavityMesh.isVisible = showCavity;
          if (showCavity) {
            const fade = Math.max(0, 1 - (u - 0.85) / 0.13);
            const r = Math.max(0.004, p.tempCavityTargetRadius * (0.25 + 0.75 * fade));
            Vector3.LerpToRef(p.entry, p.end, 0.5, this.scratchLerpPos);
            p.tempCavityMesh.position.copyFrom(this.scratchLerpPos);
            p.tempCavityMesh.scaling.set(r, p.tempCavityHalfLen, r);
            p.tempCavityMesh.visibility = fade;
          }
        }
      }

      this.applyBloodExtras(p, u);
    }
  }

  /** Animates 9mm JHP mushroom expansion petals flaring outward inside tissue */
  private applyJhpExpansion(p: AnimatedPelletVisual, amount01: number): void {
    if (!p.isJhp || p.jhpPetals.length === 0) return;
    const expand = Math.max(0, Math.min(1, amount01));
    p.bulletCore.scaling.set(1 + 0.55 * expand, 1 - 0.28 * expand, 1 + 0.55 * expand);
    p.jhpPetals.forEach((petal, i) => {
      const ang = (i / p.jhpPetals.length) * Math.PI * 2;
      const rad = 0.006 + 0.0065 * expand;
      petal.position.set(Math.cos(ang) * rad, 0.009 - 0.003 * expand, Math.sin(ang) * rad);
      petal.rotation.x = 1.25 * expand;
    });
  }

  /** Snaps the latest shot (and its wounds) to u = 1.0 and stops playback — used when switching simulator modes mid-replay */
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
        // Offset Entry pins slightly left, Exit/Retained slightly right for clear visual separation
        const isEntry = pin.el.classList.contains('pin-entry');
        const rawX = isEntry ? proj.x - w - 10 : proj.x + 10;
        const rawY = proj.y - h * 0.5;

        const x = Math.max(marginX, Math.min(vw - w - marginX, rawX));
        const y = Math.max(topSafe, Math.min(vh - bottomSafe - h, rawY));
        visiblePins.push({ el: pin.el, x, y, h });
      }
    }

    // Gentle de-overlap among active pins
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

    // Subtle idle pulse on retained bullet beacon rings (transient tempCavity stays hidden once settled!)
    const beaconPulse = 0.85 + 0.25 * Math.sin(totalTimeSec * 5.2);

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
      } else if (sv.progress >= 0.99) {
        // Idle animations once settled: keep transient cavitation hidden cleanly
        for (const p of sv.pellets) {
          if (p.retainedBeacon && p.retainedMarker?.isEnabled()) {
            p.retainedBeacon.scaling.setAll(beaconPulse);
          }
          if (p.tempCavityMesh && p.tempCavityMesh.isVisible) {
            p.tempCavityMesh.isVisible = false;
          }
        }
      }
    }

    if (latestUpdated) {
      this.emitScrubberState();
    }
  }
}
