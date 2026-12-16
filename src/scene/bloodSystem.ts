import {
  AbstractMesh,
  Color3,
  DynamicTexture,
  Matrix,
  Mesh,
  MeshBuilder,
  ParticleSystem,
  PBRMaterial,
  PickingInfo,
  Quaternion,
  Ray,
  Scene,
  StandardMaterial,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import type {
  AnatomicalZoneId,
  GraphicsQualityMode,
  OrganId,
  ShotReport,
  SurfaceType,
  VitalsSnapshot,
} from '../types';
import type { ArterialSpurtPoint, SeverableZoneId } from '../dismembermentEngine';
import { isFiniteVector3, isOuterBodySkinMesh } from './stabEngine';
import { getSharedBloodMaterials } from '../bloodMaterialFactory';
import { StabHemodynamics, computeStabPhaseRevealFrac } from './stabHemodynamics';
import { BLOOD_PRESETS, bloodColor4 } from './bloodPalette';
import { rivuletPreset, SurfaceBloodFlow } from './clothBloodFlow';
import {
  BloodVfxSystem,
  type BloodVfxMetrics,
  type FirearmEntryBloodEvent,
  type FirearmExitBloodEvent,
  type WeaponBladeEmissionState,
} from '../vfx/blood';

/**
 * Layer-2 rivulet sort order on skin (strictly between the Layer-1 contusion halo and the Layer-3 wound opening).
 * Firearm skin decals: halo 240 < rivulets 245 < wound 250. Stab: bruise 200 < rivulets 215 < slit 230.
 */
const SKIN_RIVULET_ALPHA_INDEX = { firearm: 245, stab: 215 } as const;
const SKIN_RIVULET_Z_OFFSET = -4;
const STAB_SLIT_RIM_RADIUS = 0.0085;

const ARTERIAL_ORGANS = new Set<OrganId>(['heart', 'aorta']);
const ARTERIAL_ZONES = new Set<AnatomicalZoneId>([
  'neck',
  'thigh_left',
  'thigh_right',
  'upper_arm_left',
  'upper_arm_right',
  'pelvis_hip',
]);

/** Mobile WebGL caps for active bleeding ParticleSystems across all modes */
export const MAX_ACTIVE_BLEEDING_PARTICLE_SYSTEMS = 6;
export const MAX_TOTAL_BLEEDING_PARTICLES = 750;
/** Embedded blade (tamponade) = 1.0x baseline vs withdrawn blade (loss of tamponade) = 2.0x visibly heavier bleeding */
const STAB_EMBEDDED_RATE_MULT = 1.0;
const STAB_WITHDRAWN_RATE_MULT = 2.0;
const STAB_WITHDRAWAL_SURGE_DURATION_SEC = 2.5;

/** Surface-hugging blood trail tracing constants (model scale: 1.0 = 1m = 100cm) */
const STREAK_SURFACE_EPSILON = 0.0022;
const STREAK_PROBE_OFFSET = 0.018;
const STREAK_MAX_JUMP_WORLD = 0.035; // 3.5 cm max probe snap distance
const STREAK_FLOOR_STOP_Y = 0.025; // Stop cleanly right above ankles/floor
const GRAVITY_DOWN = new Vector3(0, -1, 0);

/** Deep glossy wet crimson particle tint palette paired with pure-white droplet alpha texture */
const PARTICLE_CRIMSON_1 = bloodColor4(BLOOD_PRESETS.freshFlow.hex, 0.96, 1.3);
const PARTICLE_CRIMSON_2 = bloodColor4(BLOOD_PRESETS.freshFlow.hex, 0.92, 0.85);
const PARTICLE_CRIMSON_DEAD = bloodColor4(BLOOD_PRESETS.woundCore.hex, 0.0);

export interface StabBloodInput {
  readonly woundId: string;
  readonly entryPoint: Vector3;
  readonly entryNormal: Vector3;
  readonly entryMeshName: string;
  readonly entryMesh?: AbstractMesh | null;
  readonly exitPoint?: Vector3 | null;
  readonly exitNormal?: Vector3 | null;
  readonly exitMeshName?: string | null;
  readonly exitMesh?: AbstractMesh | null;
  readonly isArterial: boolean;
  readonly isEmbedded: boolean;
  readonly depthCm: number;
  readonly hiltBruise: boolean;
  readonly zOffsetSlot: number;
  /** Organs crossed by the blade (drives withdrawal-phase release severity) */
  readonly hitOrganIds?: readonly OrganId[];
}

export interface SlashBloodInput {
  readonly woundId: string;
  readonly arcPoints: readonly Vector3[];
  readonly arcNormals: readonly Vector3[];
  readonly isArterial: boolean;
  readonly maxDepthCm: number;
  readonly zOffsetSlot: number;
  readonly slashDir?: Vector3;
  readonly swingForceN?: number;
}

export interface DismembermentStumpBloodInput {
  readonly woundId: string;
  readonly zone: SeverableZoneId;
  readonly stumpWorldPosition: Vector3;
  readonly stumpOutwardNormal: Vector3;
  readonly arterialSpurtPoints: readonly ArterialSpurtPoint[];
  readonly zOffsetSlot: number;
  readonly slashDir?: Vector3;
  readonly swingForceN?: number;
}

export interface StabExitBloodInput {
  readonly woundId: string;
  readonly exitPoint: Vector3;
  readonly exitNormal: Vector3;
  readonly exitMeshName: string | null;
  readonly exitMesh?: AbstractMesh | null;
  readonly isArterial: boolean;
  readonly isEmbedded: boolean;
  readonly depthCm: number;
  readonly zOffsetSlot: number;
}

interface AnimatedBloodDroplet {
  mesh: Mesh;
  velocity: Vector3;
  age: number;
  lifetime: number;
  gravity: number;
  baseScale: number;
}

interface PendingSpatterBurst {
  origin: Vector3;
  dir: Vector3;
  count: number;
  spreadRad: number;
  speedBase: number;
  isArterial: boolean;
  radiusBase: number;
  fired: boolean;
  firearmEntryEvent?: FirearmEntryBloodEvent;
  firearmExitEvent?: FirearmExitBloodEvent;
}

interface SkinStreakRibbon {
  readonly mesh: Mesh;
  readonly segmentCount: number;
  readonly indicesPerSeg: number;
  readonly startProgress: number;
  readonly endProgress: number;
}

interface OverhangDropOff {
  readonly pointLocal: Vector3;
  readonly normalLocal: Vector3;
  readonly triggerProgress: number;
  dripTimerSec: number;
}

interface TracedSurfacePath {
  readonly points: Vector3[];
  readonly normals: Vector3[];
  readonly overhangPoint: Vector3 | null;
  readonly overhangNormal: Vector3 | null;
}

interface WoundBloodSite {
  woundId: string;
  sourceMode: 'firearm' | 'stab' | 'slash';
  shotNumber: number;
  appearAtU: number; // 0.35 for firearm entry impact, 0.85 for firearm exit rupture, 0 for stab/slash
  root: TransformNode;
  meshes: Mesh[];
  worldOriginLocal: Vector3; // local to bodyBloodRoot / subjectRig
  normalLocal: Vector3;
  isArterial: boolean;
  isExit: boolean;
  surfaceType: SurfaceType;
  streakRibbons: SkinStreakRibbon[];
  overhangDropOffs: OverhangDropOff[];
  clothStainMesh: Mesh | null;
  clothBaseScale: number;
  clothMaxScale: number;
  hematomaMesh: Mesh | null;
  hematomaIsDecal: boolean;
  hematomaMaxScale: number;
  hematomaIntensity: number;
  pendingSpatter: PendingSpatterBurst | null;
  spurtTimer: number;
  /** Stab hemorrhage state: 1.0x while embedded (tamponade), 2.0x when withdrawn */
  isEmbedded: boolean;
  /** Remaining 2.5s bleeding surge after blade withdrawal */
  withdrawalSurgeRemainingSec: number;
  /** Local dynamic skin drip elongation progress (0..1) driven by live bleeding & surge */
  liveDripProgress: number;
  /** Stab timeline phase gate (0..1 of final surface-blood extent); null = timeline finished */
  timelinePhaseFrac: number | null;
  /** Constant reveal base used while a stab timeline is active (pure f(t), independent of real-time growth) */
  readonly timelineBaseProgress: number;
  /** Firearm + Stab skin rivulets: the shared surface-clamped builder (clothBloodFlow.ts), pure f(progress) */
  readonly flows: SurfaceBloodFlow[];
}

interface ManagedParticleEntry {
  readonly ps: ParticleSystem;
  readonly capacity: number;
  readonly woundId: string;
  readonly role:
    | 'stab_drip'
    | 'stab_arterial'
    | 'slash_drip'
    | 'slash_arterial'
    | 'severed_upper'
    | 'slice_aorta_jet'
    | 'transient';
  readonly isExit: boolean;
  isEmbedded: boolean;
  withdrawalSurgeRemainingSec: number;
  baseEmitRate: number;
  isArterial: boolean;
  replayMuted: boolean;
  /** Seconds since emission (re)started; drives the decaying `severed_upper` bleed */
  ageSec: number;
}

/** Detached upper-half bleed: decays from full rate to zero over this many seconds */
const SEVERED_UPPER_BLEED_DURATION_SEC = 9;

interface ExpandingFloorPool {
  readonly mesh: Mesh;
  currentScale: number;
  readonly targetScale: number;
  readonly growRate: number;
}

interface CachedSkinMaterial {
  readonly kind: 'pbr' | 'standard';
  readonly pbrMat: PBRMaterial | null;
  readonly stdMat: StandardMaterial | null;
  readonly origR: number;
  readonly origG: number;
  readonly origB: number;
}

function isExcludedFromSkinPallor(mesh: AbstractMesh): boolean {
  const meshName = mesh.name.toLowerCase();
  const matName = (mesh.material?.name ?? '').toLowerCase();
  const metaMat =
    mesh.metadata && typeof mesh.metadata === 'object' && 'materialName' in mesh.metadata
      ? String((mesh.metadata as { materialName?: unknown }).materialName ?? '').toLowerCase()
      : '';
  const combined = `${meshName} ${matName} ${metaMat}`;
  return (
    combined.includes('eye') ||
    combined.includes('lash') ||
    combined.includes('brow') ||
    combined.includes('hair') ||
    combined.includes('cloth') ||
    combined.includes('shirt') ||
    combined.includes('pants') ||
    combined.includes('skirt') ||
    combined.includes('short') ||
    combined.includes('shoe') ||
    combined.includes('boot') ||
    combined.includes('sock') ||
    combined.includes('glove') ||
    combined.includes('belt') ||
    combined.includes('bag') ||
    combined.includes('glass') ||
    combined.includes('metal') ||
    combined.includes('star') ||
    combined.includes('mouthin') ||
    combined.includes('tooth') ||
    combined.includes('teeth') ||
    combined.includes('tongue') ||
    combined.includes('organ') ||
    combined.includes('blood') ||
    combined.includes('wound') ||
    combined.includes('dismember') ||
    combined.includes('visceral')
  );
}

function hashSeed(str: string, salt: number): number {
  let h = (2166136261 ^ salt) >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h % 10000) / 1000;
}

/**
 * Interleaves DOUBLESIDE ribbon indices per segment so setting `subMeshes[0].indexCount`
 * reveals front & back faces smoothly segment-by-segment with zero per-frame raycasts.
 */
function interleaveDoubleSideRibbonIndices(mesh: Mesh, segmentCount: number): number {
  const raw = mesh.getIndices();
  if (!raw || segmentCount <= 0) return 6;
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
 * Pure-white soft-edged droplet alpha DynamicTexture (64x64 <= 256x256, cached once).
 * Pure white RGB ensures ParticleSystem color1/color2 tinting NEVER double-darkens droplets.
 */
function createBloodDropletTexture(scene: Scene): DynamicTexture {
  const tex = new DynamicTexture('tex_blood_droplet_shared', { width: 64, height: 64 }, scene, true);
  tex.hasAlpha = true;
  const ctx = tex.getContext() as unknown as CanvasRenderingContext2D;
  ctx.clearRect(0, 0, 64, 64);
  const g = ctx.createRadialGradient(28, 26, 3, 32, 32, 29);
  g.addColorStop(0.0, 'rgba(255, 255, 255, 1.0)');
  g.addColorStop(0.45, 'rgba(255, 255, 255, 0.96)');
  g.addColorStop(0.78, 'rgba(255, 255, 255, 0.62)');
  g.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(32, 32, 29, 0, Math.PI * 2);
  ctx.fill();
  tex.update();
  return tex;
}

/** Rich soaked dark crimson cloth-wicking texture (256x256, cached once) */
function createClothWickingTexture(scene: Scene): DynamicTexture {
  const tex = new DynamicTexture('tex_cloth_wicking', { width: 256, height: 256 }, scene, true);
  tex.hasAlpha = true;
  const ctx = tex.getContext() as unknown as CanvasRenderingContext2D;
  ctx.clearRect(0, 0, 256, 256);

  const cx = 128;
  const cy = 128;
  const lobes = [
    { dx: 0, dy: 0, rx: 98, ry: 92, a: 0.96 },
    { dx: 18, dy: 12, rx: 82, ry: 70, a: 0.84 },
    { dx: -22, dy: 16, rx: 78, ry: 74, a: 0.82 },
    { dx: 6, dy: -22, rx: 72, ry: 64, a: 0.78 },
    { dx: -10, dy: 28, rx: 68, ry: 78, a: 0.84 },
  ];

  for (const l of lobes) {
    const g = ctx.createRadialGradient(cx + l.dx, cy + l.dy, 10, cx + l.dx, cy + l.dy, l.rx);
    g.addColorStop(0.0, `rgba(92, 6, 10, ${l.a})`);
    g.addColorStop(0.56, `rgba(110, 8, 12, ${l.a * 0.92})`);
    g.addColorStop(0.84, `rgba(128, 12, 16, ${l.a * 0.56})`);
    g.addColorStop(1.0, 'rgba(92, 6, 10, 0.0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.ellipse(cx + l.dx, cy + l.dy, l.rx, l.ry, 0.35, 0, Math.PI * 2);
    ctx.fill();
  }

  // Subtle fabric weave fiber grain
  ctx.strokeStyle = 'rgba(54, 4, 7, 0.28)';
  ctx.lineWidth = 1;
  for (let i = 28; i < 228; i += 6) {
    ctx.beginPath();
    ctx.moveTo(28, i);
    ctx.lineTo(228, i);
    ctx.stroke();
  }

  tex.update();
  return tex;
}

/**
 * Forensic 3D Blood Simulation System:
 * - Rich dark wet glossy dielectric crimson blood in all lighting (metallic = 0.0, emissive = Black, mirror-wet clearCoat)
 * - Pre-computed tapered surface-hugging skin contour blood trails (ZERO per-frame raycasts during animation)
 * - Back-spatter (entry mist) & Forward-spatter (exit cone)
 * - Arterial HR-pulsed Spurting vs Venous glossy deep crimson Oozing
 * - Stab Tamponade (1.0x embedded) + 2.5s bleeding surge on withdrawal
 * - World-anchored glossy crimson Ground Blood Pool (y = 0.002), Upper-Torso expanding pool & directional cast-off spatter
 * - 0% idle CPU, 0-draw-call Hypovolemic Skin Pallor tinting (25% -> ATLS Shock Class III–IV)
 *
 * Mobile GPU Safety:
 * - All meshes have isPickable = false & metadata.isBloodVisual = true
 * - Max 6 active bleeding ParticleSystems & <= 750 total particles across all modes
 * - All cached procedural textures <= 256x256 and NEVER disposed on clearAll()
 */
export class BloodSimulationSystem {
  private readonly scene: Scene;
  private readonly bodyBloodRoot: TransformNode;
  private readonly worldBloodRoot: TransformNode;
  private readonly getSurfaceType: (meshName: string) => SurfaceType;
  private readonly onSurgeBloodLossMl?: (deltaMl: number) => void;

  // Owned particle/cloth/bruise textures (created once, <= 256x256, NEVER disposed on shot clear)
  private readonly dropletTex: DynamicTexture;
  private readonly clothTex: DynamicTexture;
  // Shared factory PBR blood materials (NEVER disposed here) + owned slash cloth-wicking material
  private readonly matSkinStreak: PBRMaterial;
  private readonly matSkinStreakArterial: PBRMaterial;
  private readonly matClothStain: StandardMaterial;
  private readonly matBloodPool: PBRMaterial;
  private readonly matCastOffSpatter: PBRMaterial;

  // Ground Blood Pool (legacy disc kept disabled; multi-lobe wet pools rendered by BloodVfxSystem)
  private readonly groundPoolMesh: Mesh;
  /** X-Ray skin shell alpha applied to the skin rivulets */
  private skinShellAlpha = 1;
  /** Stab replay timeline t driving the floor pool deterministically (null = live simulation) */
  private replayPoolT: number | null = null;
  private lastReplaySyncT = -1;

  private readonly woundSites: WoundBloodSite[] = [];
  private readonly droplets: AnimatedBloodDroplet[] = [];
  private readonly activeParticleSystems: ManagedParticleEntry[] = [];
  private readonly severImpactPools: Mesh[] = [];
  private readonly expandingFloorPools: ExpandingFloorPool[] = [];
  private readonly castOffSpatterMeshes: Mesh[] = [];
  /** Stab 3-phase timeline hemodynamics (velocity-stretched glossy droplets) */
  private readonly stabHemo: StabHemodynamics;
  /** Modular 5x forensic/cinema GPU-instanced blood physics, splatter decals, drips & wet pools */
  private readonly vfx: BloodVfxSystem;

  // Hypovolemic skin pallor cache (0% CPU when unchanged, 0 draw calls, exact restore on reset)
  private readonly cachedSkinMaterials: CachedSkinMaterial[] = [];
  private lastAppliedSkinPallor = 0;

  private timeLapseMinutes = 0;
  private graphicsMode: GraphicsQualityMode = 'high';
  private heartPulseAccum = 0;
  private pulseClockSec = 0;
  private latestShotNumber = 0;

  // Pre-allocated scratch vectors for zero-alloc per-frame updates
  private readonly scratchDropOrigin = Vector3.Zero();
  private readonly scratchDropNorm = Vector3.Zero();
  private readonly scratchDownDir = new Vector3(0, -1, 0);

  constructor(
    scene: Scene,
    subjectRig: TransformNode,
    getSurfaceType: (meshName: string) => SurfaceType,
    onSurgeBloodLossMl?: (deltaMl: number) => void
  ) {
    this.scene = scene;
    this.getSurfaceType = getSurfaceType;
    this.onSurgeBloodLossMl = onSurgeBloodLossMl;

    // Body-attached blood (skin trails, cloth wicking, hematomas) moves with subjectRig recoil
    this.bodyBloodRoot = new TransformNode('blood_body_attached_root', scene);
    this.bodyBloodRoot.parent = subjectRig;

    // World-space blood (spatter droplets, arterial jets, ground pool) stays anchored in world space
    this.worldBloodRoot = new TransformNode('blood_world_root', scene);

    this.stabHemo = new StabHemodynamics(scene, this.bodyBloodRoot, this.worldBloodRoot);
    this.vfx = new BloodVfxSystem(scene, this.bodyBloodRoot, this.worldBloodRoot, this.graphicsMode);

    this.dropletTex = createBloodDropletTexture(scene);
    this.clothTex = createClothWickingTexture(scene);

    const bloodMats = getSharedBloodMaterials(scene);

    // 1–3, 6–7. Shared scene-cached PBR blood presets (zero emissive, isolated studio clearcoat)
    this.matSkinStreak = bloodMats.venousOpaqueMat;
    this.matSkinStreakArterial = bloodMats.arterialOpaqueMat;
    this.matBloodPool = bloodMats.pooledAlphaMat;
    this.matCastOffSpatter = bloodMats.splatterAlphaMat;

    // 4. Dark crimson soaked fabric cloth-wicking stain material (zero emissive)
    this.matClothStain = new StandardMaterial('mat_blood_cloth_wicking', scene);
    this.matClothStain.diffuseTexture = this.clothTex;
    this.matClothStain.diffuseTexture.hasAlpha = true;
    this.matClothStain.useAlphaFromDiffuseTexture = true;
    this.matClothStain.diffuseColor = Color3.FromHexString(BLOOD_PRESETS.clothSoak.hex).scale(2.2);
    this.matClothStain.emissiveColor = Color3.Black();
    this.matClothStain.specularColor = new Color3(0.18, 0.04, 0.05);
    this.matClothStain.specularPower = 48;
    this.matClothStain.backFaceCulling = false;
    // Slash-only cloth wicking disc (Firearm + Stab garments use the fabric-wick pipeline in clothBloodFlow.ts)
    this.matClothStain.zOffset = -6;
    this.matClothStain.disableDepthWrite = true;

    this.groundPoolMesh = MeshBuilder.CreateDisc(
      'ground_blood_pool_disc',
      { radius: 0.82, tessellation: 44 },
      scene
    );
    this.groundPoolMesh.rotation.x = Math.PI / 2;
    this.groundPoolMesh.position.set(0, 0.002, 0.02);
    this.groundPoolMesh.material = this.matBloodPool;
    this.groundPoolMesh.isPickable = false;
    this.groundPoolMesh.metadata = { isBloodVisual: true };
    this.groundPoolMesh.setEnabled(false);
    this.groundPoolMesh.parent = this.worldBloodRoot;
  }

  /** Returns shared dark glossy clearcoat floor blood pool material */
  getBloodPoolMaterial(): PBRMaterial {
    return this.matBloodPool;
  }

  notifyEnvironmentChanged(): void {
    this.vfx.notifyEnvironmentChanged();
  }

  setWeaponBladeState(state: WeaponBladeEmissionState | null): void {
    this.vfx.setWeaponBladeState(state);
  }

  getVfxMetrics(): BloodVfxMetrics {
    return this.vfx.getMetrics();
  }

  /**
   * Caches each outer skin material's original albedo/diffuse tint ONCE per character load
   * for zero-CPU, zero-draw-call Hypovolemic Skin Pallor progression (25% -> ATLS Class III–IV).
   */
  bindCharacterSkinMeshes(meshes: readonly AbstractMesh[]): void {
    this.vfx.bindCharacterMeshes(meshes);
    this.restoreOriginalSkinColors();
    this.cachedSkinMaterials.length = 0;
    this.lastAppliedSkinPallor = 0;

    const seen = new Set<object>();
    for (let i = 0; i < meshes.length; i++) {
      const mesh = meshes[i];
      if (!mesh || mesh.isDisposed() || !mesh.material) continue;
      if (this.getSurfaceType(mesh.name) !== 'skin') continue;
      if (isExcludedFromSkinPallor(mesh)) continue;

      const mat = mesh.material;
      if (seen.has(mat)) continue;
      seen.add(mat);

      if (mat instanceof PBRMaterial) {
        const c = mat.albedoColor;
        this.cachedSkinMaterials.push({
          kind: 'pbr',
          pbrMat: mat,
          stdMat: null,
          origR: c.r,
          origG: c.g,
          origB: c.b,
        });
      } else if (mat instanceof StandardMaterial) {
        const c = mat.diffuseColor;
        this.cachedSkinMaterials.push({
          kind: 'standard',
          pbrMat: null,
          stdMat: mat,
          origR: c.r,
          origG: c.g,
          origB: c.b,
        });
      }
    }
  }

  hasBoundSkinMaterials(): boolean {
    return this.cachedSkinMaterials.length > 0;
  }

  /**
   * Shifts cached skin materials subtly cooler/paler (`desaturated cool tint toward ~0.86, 0.88, 0.92`)
   * as cumulative blood loss climbs past 25% into ATLS Shock Class III–IV.
   * Zero allocations, 0 draw calls, and 0% CPU when unchanged.
   */
  updateSkinPallor(vitals: VitalsSnapshot): void {
    const count = this.cachedSkinMaterials.length;
    if (count === 0) return;

    const lossPct = Number.isFinite(vitals.bloodLossPct) ? vitals.bloodLossPct : 0;
    const rawT = lossPct <= 25 ? 0 : (lossPct - 25) / 25;
    const targetPallor = rawT < 0 ? 0 : rawT > 1 ? 1 : rawT;

    if (Math.abs(targetPallor - this.lastAppliedSkinPallor) < 0.002) {
      return;
    }
    this.lastAppliedSkinPallor = targetPallor;

    for (let i = 0; i < count; i++) {
      const entry = this.cachedSkinMaterials[i];
      // Desaturated cool hypovolemic target (~0.86, 0.88, 0.92 relative to original luminance)
      const lum = Math.min(1.0, entry.origR * 0.299 + entry.origG * 0.587 + entry.origB * 0.114);
      const coolR = lum * 0.86;
      const coolG = lum * 0.88;
      const coolB = lum * 0.92;

      const r = entry.origR + (coolR - entry.origR) * targetPallor;
      const g = entry.origG + (coolG - entry.origG) * targetPallor;
      const b = entry.origB + (coolB - entry.origB) * targetPallor;

      if (entry.kind === 'pbr' && entry.pbrMat) {
        entry.pbrMat.albedoColor.set(r, g, b);
      } else if (entry.kind === 'standard' && entry.stdMat) {
        entry.stdMat.diffuseColor.set(r, g, b);
      }
    }
  }

  private restoreOriginalSkinColors(): void {
    for (let i = 0; i < this.cachedSkinMaterials.length; i++) {
      const entry = this.cachedSkinMaterials[i];
      if (entry.kind === 'pbr' && entry.pbrMat) {
        entry.pbrMat.albedoColor.set(entry.origR, entry.origG, entry.origB);
      } else if (entry.kind === 'standard' && entry.stdMat) {
        entry.stdMat.diffuseColor.set(entry.origR, entry.origG, entry.origB);
      }
    }
    this.lastAppliedSkinPallor = 0;
  }

  /** Returns shared 64x64 pure-white soft-edged droplet alpha texture (<= 256x256) */
  getDropletTexture(): DynamicTexture {
    return this.dropletTex;
  }

  /**
   * Registers an active bleeding ParticleSystem under strict mobile WebGL caps:
   * max 6 active bleeding particle systems and <= 750 total particles across all modes.
   * Oldest particle systems are cleanly evicted FIFO without touching wound meshes or cached textures.
   */
  registerBleedingParticleSystem(
    ps: ParticleSystem,
    capacity: number,
    woundId: string,
    role: ManagedParticleEntry['role'],
    opts?: { isEmbedded?: boolean; baseEmitRate?: number; isArterial?: boolean; isExit?: boolean }
  ): void {
    const safeCap = Math.max(10, Math.min(180, Math.round(capacity)));
    const getTotalParticles = (): number =>
      this.activeParticleSystems.reduce((sum, item) => sum + item.capacity, 0);

    while (
      this.activeParticleSystems.length >= MAX_ACTIVE_BLEEDING_PARTICLE_SYSTEMS ||
      (this.activeParticleSystems.length > 0 &&
        getTotalParticles() + safeCap > MAX_TOTAL_BLEEDING_PARTICLES)
    ) {
      const oldest = this.activeParticleSystems.shift();
      if (oldest) {
        this.disposeParticleSystemSafely(oldest.ps);
      }
    }

    this.activeParticleSystems.push({
      ps,
      capacity: safeCap,
      woundId,
      role,
      isExit: opts?.isExit ?? false,
      isEmbedded: opts?.isEmbedded ?? false,
      withdrawalSurgeRemainingSec: 0,
      baseEmitRate: opts?.baseEmitRate ?? ps.emitRate,
      isArterial: opts?.isArterial ?? false,
      replayMuted: false,
      ageSec: 0,
    });
  }

  /**
   * Active bleed from the detached (falling) piece's cut face. `emitterMesh` is the severed cut cap (parented to the
   * falling rigid body), so the emitter rides along with it; `localDirection` is the cap's outward normal in its
   * local space. Counted against the shared bleeding-particle pool and decays to zero over ~9 s.
   */
  recordSeveredPartBleed(input: {
    readonly woundId: string;
    readonly emitterMesh: AbstractMesh;
    readonly localDirection: Vector3;
    readonly isCore: boolean;
  }): void {
    const cap = this.graphicsMode === 'smooth' ? 60 : 100;
    const dir = input.localDirection.clone().normalize();
    const ps = new ParticleSystem(`severed_upper_bleed_${input.woundId}`, cap, this.scene);
    ps.particleTexture = this.dropletTex;
    ps.emitter = input.emitterMesh;
    const box = input.isCore ? 0.05 : 0.02;
    ps.minEmitBox = new Vector3(-box, -box, -box);
    ps.maxEmitBox = new Vector3(box, box, box);
    ps.minSize = 0.005;
    ps.maxSize = 0.013;
    ps.minLifeTime = 0.4;
    ps.maxLifeTime = 0.95;
    const baseRate = (this.graphicsMode === 'smooth' ? 70 : 110) * (input.isCore ? 1 : 0.6);
    ps.emitRate = baseRate;
    ps.direction1 = dir.scale(0.35).add(new Vector3(-0.12, -0.05, -0.12));
    ps.direction2 = dir.scale(0.9).add(new Vector3(0.12, 0.08, 0.12));
    ps.minEmitPower = 0.25;
    ps.maxEmitPower = 0.85;
    ps.gravity = new Vector3(0, -4.1, 0);
    ps.color1 = PARTICLE_CRIMSON_1.clone();
    ps.color2 = PARTICLE_CRIMSON_2.clone();
    ps.colorDead = PARTICLE_CRIMSON_DEAD.clone();
    ps.blendMode = ParticleSystem.BLENDMODE_STANDARD;
    ps.start();
    this.registerBleedingParticleSystem(ps, cap, input.woundId, 'severed_upper', {
      baseEmitRate: baseRate,
      isArterial: false,
    });
  }

  /**
   * Directional high-pressure arterial jet triggered strictly when the blade crosses `t_aorta`
   * during Phase 3 of a biomechanical `SlicePlan`. Mobile-friendly particle cap (45 smooth / 75 high).
   */
  recordSliceAortaJet(input: {
    readonly woundId: string;
    readonly worldPosition: Vector3;
    readonly direction: Vector3;
    readonly isCore: boolean;
  }): void {
    const cap = this.graphicsMode === 'smooth' ? 45 : 75;
    const dir = input.direction.clone();
    if (dir.lengthSquared() < 1e-8) dir.set(0.5, 0.5, 0.7);
    dir.normalize();
    const ps = new ParticleSystem(`slice_aorta_jet_${input.woundId}`, cap, this.scene);
    ps.particleTexture = this.dropletTex;
    ps.emitter = input.worldPosition.clone();
    ps.minEmitBox = new Vector3(-0.008, -0.008, -0.008);
    ps.maxEmitBox = new Vector3(0.008, 0.008, 0.008);
    ps.minSize = 0.004;
    ps.maxSize = 0.011;
    ps.minLifeTime = 0.25;
    ps.maxLifeTime = 0.62;
    const baseRate = (this.graphicsMode === 'smooth' ? 75 : 130) * (input.isCore ? 1 : 0.7);
    ps.emitRate = 0;
    ps.direction1 = dir.scale(1.15).add(new Vector3(-0.18, -0.08, -0.18));
    ps.direction2 = dir.scale(1.85).add(new Vector3(0.18, 0.14, 0.18));
    ps.minEmitPower = 1.45;
    ps.maxEmitPower = 2.85;
    ps.gravity = new Vector3(0, -5.8, 0);
    ps.color1 = PARTICLE_CRIMSON_1.clone();
    ps.color2 = PARTICLE_CRIMSON_2.clone();
    ps.colorDead = PARTICLE_CRIMSON_DEAD.clone();
    ps.blendMode = ParticleSystem.BLENDMODE_STANDARD;
    ps.start();
    this.registerBleedingParticleSystem(ps, cap, input.woundId, 'slice_aorta_jet', {
      baseEmitRate: baseRate,
      isArterial: true,
    });
    const last = this.activeParticleSystems[this.activeParticleSystems.length - 1];
    if (last && last.ps === ps) {
      last.replayMuted = true;
    }
  }

  /**
   * Pure deterministic gate for a biomechanical `SlicePlan` wound:
   * - `slice_aorta_jet`: fires strictly during `t >= tAorta && t < tExit + 0.14` (high-pressure vessel breach).
   * - Stump arterial jets & `severed_upper` (upper cut-plane emitter): muted strictly until `t >= tExit`,
   *   then active on BOTH lower and upper cut planes (resets upper decay cleanly when scrubbed < tExit).
   */
  syncSliceBleedAt(woundId: string, t01: number, tAorta: number, tExit: number): void {
    const t = Math.max(0, Math.min(1, t01));
    for (let i = 0; i < this.activeParticleSystems.length; i++) {
      const psEntry = this.activeParticleSystems[i];
      if (psEntry.woundId !== woundId) continue;
      if (psEntry.role === 'slice_aorta_jet') {
        const active = t >= tAorta && t < Math.min(0.98, tExit + 0.16);
        psEntry.replayMuted = !active;
        if (!active) {
          psEntry.ps.emitRate = 0;
        } else {
          const pulse = 0.75 + 0.25 * Math.sin(t * 95);
          psEntry.ps.emitRate = Math.round(psEntry.baseEmitRate * pulse);
        }
      } else {
        const muted = t < tExit;
        psEntry.replayMuted = muted;
        if (muted) {
          psEntry.ps.emitRate = 0;
          if (psEntry.role === 'severed_upper') psEntry.ageSec = 0;
        }
      }
    }
  }

  /**
   * Replay gate for a severed slash: mutes every particle system of `woundId` (stump jets + detached-piece bleed)
   * before the cut threshold, and restarts the detached-piece decay when the timeline crosses it again.
   */
  setWoundParticlesReplayMuted(woundId: string, muted: boolean): void {
    for (let i = 0; i < this.activeParticleSystems.length; i++) {
      const psEntry = this.activeParticleSystems[i];
      if (psEntry.woundId !== woundId) continue;
      if (muted) {
        psEntry.replayMuted = true;
        psEntry.ps.emitRate = 0;
        if (psEntry.role === 'severed_upper') psEntry.ageSec = 0;
      } else {
        psEntry.replayMuted = false;
      }
    }
  }

  /** Unregisters and safely disposes a specific ParticleSystem (e.g. transient cast-off after cut) */
  unregisterBleedingParticleSystem(ps: ParticleSystem): void {
    const idx = this.activeParticleSystems.findIndex((entry) => entry.ps === ps);
    if (idx >= 0) {
      this.activeParticleSystems.splice(idx, 1);
    }
    this.disposeParticleSystemSafely(ps);
  }

  private disposeParticleSystemSafely(ps: ParticleSystem): void {
    ps.emitRate = 0;
    ps.particleTexture = null;
    ps.stop();
    ps.dispose(false);
  }

  setGraphicsMode(mode: GraphicsQualityMode): void {
    this.graphicsMode = mode;
    this.stabHemo.setGraphicsMode(mode);
    this.vfx.setGraphicsMode(mode);
  }

  setTimeLapseMinutes(minutes: number): void {
    this.timeLapseMinutes = Math.max(0, Math.min(30, minutes));
    this.applyTimeLapseToWoundSites();
  }

  getTimeLapseMinutes(): number {
    return this.timeLapseMinutes;
  }

  /**
   * Synchronizes the latest firearm shot's blood decals, bruises, back-spatter (u >= 0.35),
   * and exit wounds / forward-spatter (u >= 0.85) strictly to the Slow-Mo / Scrubber progress.
   * Committed Stab & Slash blood sites ALWAYS remain visible.
   */
  syncLatestShotProgress(u01: number): void {
    const u = Math.max(0, Math.min(1, u01));
    let anyEnabled = false;

    const timeLapseT01 = Math.pow(Math.min(1, this.timeLapseMinutes / 30), 0.62);
    for (const site of this.woundSites) {
      if (site.sourceMode !== 'firearm' || site.shotNumber < this.latestShotNumber) {
        site.root.setEnabled(true);
        anyEnabled = true;
        if (site.sourceMode === 'firearm' && site.liveDripProgress !== 1) {
          site.liveDripProgress = 1;
          this.applyWoundSiteScale(site, timeLapseT01);
        }
        continue;
      }

      // Firearm rivulet elongation is a pure f(u): meniscus at the rim right after the opening appears, heads
      // reach full length at u = 1 (scrubbing backward / forward is exact; no real-time accumulation)
      const revealStart = site.appearAtU + 0.03;
      const reveal = Math.max(0, Math.min(1, (u - revealStart) / Math.max(0.05, 1 - revealStart)));
      if (reveal !== site.liveDripProgress) {
        site.liveDripProgress = reveal;
        this.applyWoundSiteScale(site, timeLapseT01);
      }

      const shouldShow = u >= site.appearAtU;
      site.root.setEnabled(shouldShow);
      if (shouldShow) {
        anyEnabled = true;
        if (site.pendingSpatter && !site.pendingSpatter.fired) {
          site.pendingSpatter.fired = true;
          const sp = site.pendingSpatter;
          if (sp.firearmExitEvent) {
            this.vfx.emitFirearmExit(sp.firearmExitEvent);
          } else if (sp.firearmEntryEvent) {
            this.vfx.emitFirearmEntry(sp.firearmEntryEvent);
          } else {
            this.spawnSpatterBurst(
              sp.origin,
              sp.dir,
              sp.count,
              sp.spreadRad,
              sp.speedBase,
              sp.isArterial,
              sp.radiusBase
            );
          }
        }
      } else if (site.pendingSpatter) {
        // Re-arm spatter burst when scrubbing backward before impact/exit so replay fires crisply again
        site.pendingSpatter.fired = false;
      }
    }

    if (!anyEnabled) {
      this.groundPoolMesh.setEnabled(false);
    }
  }

  recordShotBlood(report: ShotReport): void {
    const isArterial =
      report.directOrgans.some((id) => ARTERIAL_ORGANS.has(id)) ||
      report.fragmentOrgans.some((id) => ARTERIAL_ORGANS.has(id)) ||
      report.zonesHit.some((z) => ARTERIAL_ZONES.has(z));

    const hitProjectiles = report.projectiles.filter((p) => p.hitCharacter && p.entryPoint);
    if (hitProjectiles.length === 0) return;

    // Ensure all previous wounds remain visible before registering the new shot starting at u = 0
    for (const prevSite of this.woundSites) {
      prevSite.root.setEnabled(true);
      if (prevSite.pendingSpatter) prevSite.pendingSpatter.fired = true;
    }
    this.latestShotNumber = report.shotNumber;

    const primaryEntry = hitProjectiles[0].entryPoint!;
    this.biasPoolCenter(primaryEntry.x, primaryEntry.z);

    const maxSitesThisShot =
      report.weapon.pelletCount > 8
        ? this.graphicsMode === 'smooth'
          ? 3
          : 5
        : report.weapon.pelletCount > 1
          ? this.graphicsMode === 'smooth'
            ? 3
            : 4
          : 1;

    const selected = hitProjectiles.slice(0, maxSitesThisShot);
    const momentumFactor = Math.min(
      2.2,
      Math.max(
        0.55,
        (report.weapon.projectileMassGrams * report.ballistics.impactVelocityMs) / 4800
      )
    );

    const woundId = `firearm_${report.shotNumber}`;
    // Opening radii matching FirearmWoundVisuals (entry core ~ calibre, exit = entry x exit/entry ratio)
    const entryHoleRadius = Math.max(
      0.0035,
      Math.min(0.008, (report.weapon.permanentCavityMm / 1000) * 0.55)
    ) * (report.weapon.pelletCount > 1 && !report.weapon.isSlug ? 0.7 : 1);

    for (let i = 0; i < selected.length; i++) {
      const proj = selected[i];
      const entryPos = new Vector3(proj.entryPoint!.x, proj.entryPoint!.y, proj.entryPoint!.z);
      const entryNorm = proj.entryNormal
        ? new Vector3(proj.entryNormal.x, proj.entryNormal.y, proj.entryNormal.z).normalize()
        : new Vector3(0, 0, 1);
      const hitMeshName = proj.hitMeshNames[0] || report.hitMeshNames[0] || '';
      const surfaceType = this.getSurfaceType(hitMeshName);

      // Deferred Back-spatter burst: fires ONLY when bullet reaches entry skin (u >= 0.35)
      let entrySpatter: PendingSpatterBurst | null = null;
      if (i < 3) {
        const backCount =
          this.graphicsMode === 'smooth'
            ? 3
            : report.forensic.isContactRange || report.weapon.category === 'shotgun'
              ? 8
              : 5;
        entrySpatter = {
          origin: entryPos.add(entryNorm.scale(0.01)),
          dir: entryNorm.clone(),
          count: backCount,
          spreadRad: 0.55,
          speedBase: 0.9 + momentumFactor * 0.4,
          isArterial,
          radiusBase: 0.0042,
          fired: false,
          firearmEntryEvent: {
            woundId,
            position: entryPos.clone(),
            normal: entryNorm.clone(),
            isArterial,
            impactEnergyJ: report.ballistics.impactEnergyPerProjectileJ || report.ballistics.impactEnergyJ,
            isContactRange: report.forensic.isContactRange,
            isShotgun: report.weapon.category === 'shotgun',
            isHighVelocity: report.ballistics.impactVelocityMs >= 650,
          },
        };
      }

      // 1. Entry wound blood site (hidden until u >= 0.35)
      this.createWoundSite({
        woundId,
        sourceMode: 'firearm',
        shotNumber: report.shotNumber,
        appearAtU: 0.35,
        worldPos: entryPos,
        normal: entryNorm,
        isArterial,
        isExit: false,
        surfaceType,
        momentumFactor,
        heavyBruising: report.weapon.isSlug || proj.hitBone || report.weapon.expandsOnImpact,
        pendingSpatter: entrySpatter,
        isEmbedded: false,
        startEnabled: false,
        liftSlot: report.shotNumber % 15,
        rimRadius: entryHoleRadius,
      });

      // 2. Exit wound blood site + Deferred Forward-spatter cone (hidden until u >= 0.85)
      if (proj.isThroughAndThrough && proj.exitPoint) {
        const exitPos = new Vector3(proj.exitPoint.x, proj.exitPoint.y, proj.exitPoint.z);
        const exitNorm = proj.exitNormal
          ? new Vector3(proj.exitNormal.x, proj.exitNormal.y, proj.exitNormal.z).normalize()
          : entryNorm.scale(-1);
        const exitMeshName = proj.hitMeshNames[proj.hitMeshNames.length - 1] || hitMeshName;
        const exitSurface = this.getSurfaceType(exitMeshName);
        const projTravelDir = exitPos.subtract(entryPos);
        if (projTravelDir.lengthSquared() < 1e-6) {
          projTravelDir.copyFrom(exitNorm);
        } else {
          projTravelDir.normalize();
        }

        let exitSpatter: PendingSpatterBurst | null = null;
        if (i < 3) {
          const fwdCount =
            this.graphicsMode === 'smooth'
              ? 6
              : Math.min(18, Math.round(9 + proj.exitToEntryRatio * 2.4));
          exitSpatter = {
            origin: exitPos.add(exitNorm.scale(0.014)),
            dir: exitNorm.clone(),
            count: fwdCount,
            spreadRad: 0.38,
            speedBase: 1.45 + Math.min(1.6, proj.residualVelocityMs / 360),
            isArterial,
            radiusBase: 0.0058,
            fired: false,
            firearmExitEvent: {
              woundId,
              position: exitPos.clone(),
              normal: exitNorm.clone(),
              projectileDir: projTravelDir,
              isArterial,
              residualVelocityMs: proj.residualVelocityMs,
              impactEnergyJ: report.ballistics.impactEnergyPerProjectileJ || report.ballistics.impactEnergyJ,
              exitToEntryRatio: proj.exitToEntryRatio,
              hitBone: proj.hitBone,
            },
          };
        }

        this.createWoundSite({
          woundId,
          sourceMode: 'firearm',
          shotNumber: report.shotNumber,
          appearAtU: 0.85,
          worldPos: exitPos,
          normal: exitNorm,
          isArterial,
          isExit: true,
          surfaceType: exitSurface,
          momentumFactor: Math.min(2.4, momentumFactor * (0.85 + proj.exitToEntryRatio * 0.3)),
          heavyBruising: true,
          pendingSpatter: exitSpatter,
          isEmbedded: false,
          startEnabled: false,
          liftSlot: report.shotNumber % 15,
          rimRadius: Math.min(0.02, entryHoleRadius * Math.max(1.4, Math.min(2.8, proj.exitToEntryRatio)) * 1.3),
        });
      }
    }

    this.pruneExcessWoundSites();
    this.applyTimeLapseToWoundSites();
    this.syncLatestShotProgress(0);
  }

  /**
   * Stab Mode Blood Integration (3-phase hemodynamics, see stabHemodynamics.ts):
   * - Phase 1 entry (t <= 0.30): seam seep only, no spray
   * - Phase 2 tamponade (0.30..0.65): slow skin-hugging trickle + rare slow drops
   * - Phase 3 withdrawal (0.65..1.0): release along the wound normal scaled by organ/vessel severity
   *   (pulsatile bursts for heart / major artery)
   * - Long surface-hugging skin contour blood trails flowing down torso/abdomen/legs + floor blood pool
   */
  recordStabBlood(input: StabBloodInput): void {
    const entryNorm = input.entryNormal.clone().normalize();
    const surfaceType = this.getSurfaceType(input.entryMeshName);
    const depthFactor = Math.max(0.65, Math.min(2.1, input.depthCm / 9));

    this.biasPoolCenter(input.entryPoint.x, input.entryPoint.z);

    // Phase 1 (entry): NO airborne spray at contact. All stab droplets come from the 3-phase timeline
    // (stabHemodynamics) as velocity-stretched glossy droplets; surface seep is gated by timelinePhaseFrac.
    this.stabHemo.registerWound({
      woundId: input.woundId,
      entryPoint: input.entryPoint,
      entryNormal: entryNorm,
      isArterial: input.isArterial,
      depthCm: input.depthCm,
      hitOrganIds: input.hitOrganIds,
    });

    this.vfx.emitStabImpact({
      woundId: input.woundId,
      position: input.entryPoint,
      normal: entryNorm,
      isArterial: input.isArterial,
      isEmbedded: input.isEmbedded,
      isExit: false,
      depthCm: input.depthCm,
    });

    // 2. Surface-hugging entry blood trails / cloth stain + skin-conforming purple hilt bruise decal
    this.createWoundSite({
      woundId: input.woundId,
      sourceMode: 'stab',
      shotNumber: 0,
      appearAtU: 0,
      worldPos: input.entryPoint,
      normal: entryNorm,
      sourceMesh: input.entryMesh ?? null,
      isArterial: input.isArterial,
      isExit: false,
      surfaceType,
      momentumFactor: depthFactor * (input.isEmbedded ? 1.0 : 1.35),
      heavyBruising: input.hiltBruise || input.depthCm >= 6,
      pendingSpatter: null,
      isEmbedded: input.isEmbedded,
      startEnabled: true,
      liftSlot: input.zOffsetSlot,
      // Slit gape/half-length below centre: rivulets start under the slit, which is drawn on top (Layer 3)
      rimRadius: STAB_SLIT_RIM_RADIUS,
    });

    // Optional immediate exit wound if caller passed exitPoint synchronously
    if (input.exitPoint && input.exitNormal) {
      this.recordStabExitBlood({
        woundId: input.woundId,
        exitPoint: input.exitPoint,
        exitNormal: input.exitNormal,
        exitMeshName: input.exitMeshName ?? input.entryMeshName,
        exitMesh: input.exitMesh ?? null,
        isArterial: input.isArterial,
        isEmbedded: input.isEmbedded,
        depthCm: input.depthCm,
        zOffsetSlot: input.zOffsetSlot,
      });
      return;
    }

    this.pruneExcessWoundSites();
    this.applyTimeLapseToWoundSites();
  }

  /**
   * Perforating Exit Wound Blood (e.g., Katana bursting out the back of the torso):
   * - Outward exit blood spray cone on skin breach
   * - Long surface-hugging glossy crimson blood trail flowing down the back toward the legs
   * - Continuous Tamponade-modulated exit blood drips (managed inside global 6-emitter / 750-particle cap)
   */
  recordStabExitBlood(input: StabExitBloodInput): void {
    const exitNorm = input.exitNormal.clone().normalize();
    const exitSurface = this.getSurfaceType(input.exitMeshName ?? '');
    const depthFactor = Math.max(0.75, Math.min(2.2, input.depthCm / 9));

    // No instant exit spray: exit seep/drops/release are emitted by the stab timeline (stabHemodynamics)
    this.stabHemo.registerExit(input.woundId, input.exitPoint, exitNorm);

    this.vfx.emitStabImpact({
      woundId: input.woundId,
      position: input.exitPoint,
      normal: exitNorm,
      isArterial: input.isArterial,
      isEmbedded: input.isEmbedded,
      isExit: true,
      depthCm: input.depthCm,
    });

    // 2. Surface-hugging glossy crimson blood trails trickling down back exit wound
    this.createWoundSite({
      woundId: input.woundId,
      sourceMode: 'stab',
      shotNumber: 0,
      appearAtU: 0,
      worldPos: input.exitPoint,
      normal: exitNorm,
      sourceMesh: input.exitMesh ?? null,
      isArterial: input.isArterial,
      isExit: true,
      surfaceType: exitSurface,
      momentumFactor: depthFactor * 1.25,
      heavyBruising: true,
      pendingSpatter: null,
      isEmbedded: input.isEmbedded,
      startEnabled: true,
      liftSlot: input.zOffsetSlot,
      // Slit gape/half-length below centre: rivulets start under the slit, which is drawn on top (Layer 3)
      rimRadius: STAB_SLIT_RIM_RADIUS,
    });

    this.pruneExcessWoundSites();
    this.applyTimeLapseToWoundSites();
  }

  /**
   * Updates Tamponade state for a committed stab wound.
   * When blade transitions embedded -> withdrawn, triggers an immediate heavy extraction blood gush
   * from BOTH entry and exit wounds followed by visibly heavier 2.0x bleeding across drips, spurts, skin trails & floor pool.
   */
  setStabEmbedded(woundId: string, isEmbedded: boolean): void {
    const bodyWorldMat = this.bodyBloodRoot.getWorldMatrix();
    let triggeredWithdrawal = false;
    for (const site of this.woundSites) {
      if (site.woundId !== woundId) continue;
      const wasEmbedded = site.isEmbedded;
      site.isEmbedded = isEmbedded;

      if (wasEmbedded && !isEmbedded) {
        site.withdrawalSurgeRemainingSec = STAB_WITHDRAWAL_SURGE_DURATION_SEC;
        Vector3.TransformCoordinatesToRef(site.worldOriginLocal, bodyWorldMat, this.scratchDropOrigin);
        Vector3.TransformNormalToRef(site.normalLocal, bodyWorldMat, this.scratchDropNorm);
        this.scratchDropNorm.normalize();
        this.vfx.emitStabWithdrawal(
          woundId,
          this.scratchDropOrigin,
          this.scratchDropNorm,
          site.isArterial
        );
        triggeredWithdrawal = true;
      } else if (isEmbedded) {
        site.withdrawalSurgeRemainingSec = 0;
      }
    }
    if (!triggeredWithdrawal) {
      this.vfx.setStabEmbeddedState(woundId, isEmbedded);
    }

    for (const psEntry of this.activeParticleSystems) {
      if (psEntry.woundId !== woundId) continue;
      const wasEmbedded = psEntry.isEmbedded;
      psEntry.isEmbedded = isEmbedded;
      if (wasEmbedded && !isEmbedded) {
        psEntry.withdrawalSurgeRemainingSec = STAB_WITHDRAWAL_SURGE_DURATION_SEC;
      } else if (isEmbedded) {
        psEntry.withdrawalSurgeRemainingSec = 0;
      }
    }
  }

  /**
   * Slash Mode Blood Integration:
   * Creates spatter bursts, long surface-hugging glossy crimson skin drip trails along the full
   * curved slash contour (including side & back on deep wrapped cuts), and tight skin-clamped
   * splatter micro-dots (zero floating spheres in mid-air).
   */
  recordSlashBlood(input: SlashBloodInput): void {
    const n = input.arcPoints.length;
    if (n < 2) return;

    const midIdx = Math.floor(n * 0.45);
    const midPt = input.arcPoints[midIdx];
    this.biasPoolCenter(midPt.x, midPt.z);

    // Place 2–4 skin-hugging gravity drip trails spanning the full curved contour (front, side & back on deep cuts)
    const sampleIndices =
      n >= 24
        ? [
            Math.floor(n * 0.16),
            Math.floor(n * 0.40),
            Math.floor(n * 0.64),
            Math.floor(n * 0.84),
          ]
        : n >= 10
          ? [Math.floor(n * 0.22), Math.floor(n * 0.50), Math.floor(n * 0.78)]
          : n >= 5
            ? [Math.floor(n * 0.35), Math.floor(n * 0.65)]
            : [midIdx];
    const momentum = Math.max(0.75, Math.min(2.1, input.maxDepthCm / 5.5));

    // Wide directional cast-off arc + sustained laceration bleeding via BloodVfxSystem
    const derivedSlashDir =
      input.slashDir && input.slashDir.lengthSquared() > 1e-6
        ? input.slashDir.clone().normalize()
        : input.arcPoints[n - 1].subtract(input.arcPoints[0]).normalize();
    this.vfx.emitSlashCastOff({
      woundId: input.woundId,
      arcPoints: input.arcPoints,
      arcNormals: input.arcNormals,
      slashDir: derivedSlashDir,
      swingForceN: input.swingForceN ?? 840,
      maxDepthCm: input.maxDepthCm,
      isArterial: input.isArterial,
    });

    const denom = Math.max(1, n - 1);
    for (const idx of sampleIndices) {
      // Exact normalized sweep progress in [0.25, 0.75] when the blade tip passes this point
      const appearAtU = 0.25 + (idx / denom) * 0.5;
      this.createWoundSite({
        woundId: input.woundId,
        sourceMode: 'slash',
        shotNumber: 0,
        appearAtU,
        worldPos: input.arcPoints[idx],
        normal: input.arcNormals[idx],
        isArterial: input.isArterial,
        isExit: false,
        surfaceType: 'skin',
        momentumFactor: momentum,
        heavyBruising: false,
        pendingSpatter: null,
        isEmbedded: false,
        startEnabled: true,
        liftSlot: input.zOffsetSlot,
        addSkinSplatterDots: true,
      });
    }

    this.pruneExcessWoundSites();
    this.applyTimeLapseToWoundSites();
  }

  /** Returns all non-disposed blood meshes strictly belonging to a single committed woundId */
  getWoundBloodMeshes(woundId: string): Mesh[] {
    const out: Mesh[] = [];
    for (let i = 0; i < this.woundSites.length; i++) {
      const site = this.woundSites[i];
      if (site.woundId !== woundId) continue;
      for (let j = 0; j < site.meshes.length; j++) {
        const m = site.meshes[j];
        if (!m.isDisposed()) {
          out.push(m);
        }
      }
    }
    return out;
  }

  private setWoundSiteMeshesVisible(site: WoundBloodSite, visible: boolean): void {
    site.root.setEnabled(visible);
    for (let i = 0; i < site.meshes.length; i++) {
      const m = site.meshes[i];
      if (!m.isDisposed()) {
        m.isVisible = visible;
        if (!visible) {
          m.visibility = 0;
        }
      }
    }
  }

  private applyReplayRevealToSite(site: WoundBloodSite, reveal01: number): void {
    const t01 = Math.pow(Math.min(1, this.timeLapseMinutes / 30), 0.62);
    const floorMin = site.sourceMode === 'stab' || site.sourceMode === 'slash' ? 0.48 : 0.35;
    const fullTarget = Math.max(t01, site.liveDripProgress, floorMin);
    const clampedReveal = Math.max(0.05, Math.min(1, reveal01));
    const effective = fullTarget * clampedReveal;
    for (const f of site.flows) f.apply(effective);

    for (let i = 0; i < site.meshes.length; i++) {
      const m = site.meshes[i];
      if (!m.isDisposed() && m !== site.hematomaMesh) {
        m.visibility = Math.min(1, 0.25 + 0.75 * clampedReveal);
      }
    }

    for (let i = 0; i < site.streakRibbons.length; i++) {
      const streak = site.streakRibbons[i];
      if (streak.mesh.isDisposed() || streak.mesh.subMeshes.length === 0) continue;
      const span = Math.max(0.05, streak.endProgress - streak.startProgress);
      const localU = Math.max(0, Math.min(1, (effective - streak.startProgress) / span));
      if (localU <= 0.005) {
        streak.mesh.subMeshes[0].indexCount = 0;
      } else {
        const revealedSegs = Math.max(
          1,
          Math.min(streak.segmentCount, Math.ceil(localU * streak.segmentCount))
        );
        streak.mesh.subMeshes[0].indexCount = revealedSegs * streak.indicesPerSeg;
      }
    }

    if (site.clothStainMesh && !site.clothStainMesh.isDisposed()) {
      const curSize =
        site.clothBaseScale * (0.35 + 0.65 * clampedReveal) +
        (site.clothMaxScale - site.clothBaseScale) * effective;
      site.clothStainMesh.scaling.set(curSize, curSize * 1.08, 1);
    }

    if (site.hematomaMesh && !site.hematomaMesh.isDisposed()) {
      site.hematomaMesh.isVisible = true;
      // CRITICAL: Never animate scaling on CreateDecal meshes (vertices sit in world/source-mesh space!)
      if (!site.hematomaIsDecal) {
        const curSize = site.hematomaMaxScale * (0.45 + 0.55 * clampedReveal);
        site.hematomaMesh.scaling.set(curSize, curSize, 1);
      }
      site.hematomaMesh.visibility = clampedReveal * site.hematomaIntensity;
    }
  }

  /**
   * Synchronizes ONLY the specified stab wound's blood streaks/bruise/droplets to replay progress t in [0, 1].
   * NEVER touches or hides earlier persistent wounds from previous attacks.
   * Surface blood follows the 3-phase gate (computeStabPhaseRevealFrac); droplets come from stabHemodynamics.
   */
  syncStabReplayProgress(
    woundId: string,
    progress01: number,
    exitProgress: number,
    penetrationEndT = 0.75,
    withdrawnInTimeline = penetrationEndT < 0.725
  ): void {
    const t = Math.max(0, Math.min(1, progress01));
    const withdrawn = withdrawnInTimeline;
    const timeLapseT01 = Math.pow(Math.min(1, this.timeLapseMinutes / 30), 0.62);

    // Rewind / scrub jump: drop airborne droplets spawned after the new t (they re-spawn on forward play)
    if (this.lastReplaySyncT >= 0 && (t < this.lastReplaySyncT - 1e-4 || t - this.lastReplaySyncT > 0.06)) {
      this.clearAirborneDroplets();
    }
    this.lastReplaySyncT = t;
    this.replayPoolT = t;

    for (let i = 0; i < this.woundSites.length; i++) {
      const site = this.woundSites[i];
      if (site.woundId !== woundId) continue;

      const threshold = site.isExit ? exitProgress : 0.25;
      if (t < threshold) {
        site.timelinePhaseFrac = 0;
        this.setWoundSiteMeshesVisible(site, false);
      } else {
        // 3-phase stab hemodynamics: seam seep -> tamponade trickle -> withdrawal release (pure f(t))
        this.setWoundSiteMeshesVisible(site, true);
        site.timelinePhaseFrac = computeStabPhaseRevealFrac(t, threshold, withdrawn, penetrationEndT);
        this.applyWoundSiteScale(site, timeLapseT01);
        for (let j = 0; j < site.meshes.length; j++) {
          const m = site.meshes[j];
          if (!m.isDisposed()) {
            m.isVisible = true;
            m.visibility = m === site.hematomaMesh ? site.hematomaIntensity : 1.0;
          }
        }
      }
    }

    this.stabHemo.sync(woundId, t, withdrawn, exitProgress);

    for (let i = 0; i < this.activeParticleSystems.length; i++) {
      const psEntry = this.activeParticleSystems[i];
      if (psEntry.woundId !== woundId) continue;
      const threshold = psEntry.isExit ? exitProgress : 0.28;
      const shouldMute = t < threshold;
      psEntry.replayMuted = shouldMute;
      if (shouldMute) {
        psEntry.ps.emitRate = 0;
      }
    }
  }

  /**
   * Synchronizes ONLY the specified slash wound's blood trails/particles to replay progress t in [0, 1].
   * Progressively reveals blood along the sweep path [0.25, 0.75] without touching earlier wounds.
   */
  syncSlashReplayProgress(woundId: string, progress01: number): void {
    const t = Math.max(0, Math.min(1, progress01));
    const timeLapseT01 = Math.pow(Math.min(1, this.timeLapseMinutes / 30), 0.62);

    for (let i = 0; i < this.woundSites.length; i++) {
      const site = this.woundSites[i];
      if (site.woundId !== woundId) continue;

      if (t < 0.25) {
        this.setWoundSiteMeshesVisible(site, false);
      } else if (t <= 0.75) {
        const appearAt = Math.max(0.25, Math.min(0.74, site.appearAtU > 0 ? site.appearAtU : 0.28));
        if (t < appearAt) {
          this.setWoundSiteMeshesVisible(site, false);
        } else {
          this.setWoundSiteMeshesVisible(site, true);
          const span = Math.max(0.08, Math.min(0.22, 0.75 - appearAt));
          this.applyReplayRevealToSite(site, (t - appearAt) / span);
        }
      } else {
        this.setWoundSiteMeshesVisible(site, true);
        this.applyWoundSiteScale(site, timeLapseT01);
        for (let j = 0; j < site.meshes.length; j++) {
          const m = site.meshes[j];
          if (!m.isDisposed()) {
            m.isVisible = true;
            m.visibility = 1.0;
          }
        }
      }
    }

    for (let i = 0; i < this.activeParticleSystems.length; i++) {
      const psEntry = this.activeParticleSystems[i];
      if (psEntry.woundId !== woundId) continue;
      const shouldMute = t < 0.28;
      psEntry.replayMuted = shouldMute;
      if (shouldMute) {
        psEntry.ps.emitRate = 0;
      }
    }
  }

  private clearAirborneDroplets(): void {
    for (const d of this.droplets) {
      d.mesh.dispose(false, false);
    }
    this.droplets.length = 0;
  }

  /** Restores a wound's blood sites and particles to their final t = 1 visible state */
  restoreWoundReplayVisuals(woundId: string): void {
    this.replayPoolT = null;
    this.lastReplaySyncT = -1;
    const timeLapseT01 = Math.pow(Math.min(1, this.timeLapseMinutes / 30), 0.62);
    for (let i = 0; i < this.woundSites.length; i++) {
      const site = this.woundSites[i];
      if (site.woundId !== woundId) continue;
      site.timelinePhaseFrac = null;
      this.setWoundSiteMeshesVisible(site, true);
      this.applyWoundSiteScale(site, timeLapseT01);
      for (let j = 0; j < site.meshes.length; j++) {
        const m = site.meshes[j];
        if (!m.isDisposed()) {
          m.isVisible = true;
          m.visibility = m === site.hematomaMesh ? site.hematomaIntensity : 1.0;
        }
      }
    }
    for (let i = 0; i < this.activeParticleSystems.length; i++) {
      const psEntry = this.activeParticleSystems[i];
      if (psEntry.woundId !== woundId) continue;
      if (psEntry.role === 'slice_aorta_jet') {
        psEntry.replayMuted = true;
        psEntry.ps.emitRate = 0;
      } else {
        psEntry.replayMuted = false;
      }
    }
    this.stabHemo.finishTimeline(woundId);
  }

  /**
   * Live stab thrust / delayed withdrawal: drives the SAME pure f(t) 3-phase hemodynamics as replay scrubbing
   * (surface seep/trickle gate + deterministic droplet events). At t >= 1 the timeline gate is released and
   * realtime bleeding (tamponade/surge, overhang drips, pulsatile spurts) continues from the final state.
   */
  syncStabLiveProgress(
    woundId: string,
    progress01: number,
    withdrawn: boolean,
    exitProgress: number,
    penetrationEndT: number,
    gateSurface = true
  ): void {
    if (!this.stabHemo.hasWound(woundId)) return;
    const t = Math.max(0, Math.min(1, progress01));
    const timeLapseT01 = Math.pow(Math.min(1, this.timeLapseMinutes / 30), 0.62);
    const done = t >= 0.999;
    for (let i = 0; i < this.woundSites.length && gateSurface; i++) {
      const site = this.woundSites[i];
      if (site.woundId !== woundId) continue;
      if (done) {
        site.timelinePhaseFrac = null;
      } else {
        const threshold = site.isExit ? Math.min(exitProgress, t) : 0.25;
        site.timelinePhaseFrac = computeStabPhaseRevealFrac(t, threshold, withdrawn, penetrationEndT);
      }
      this.applyWoundSiteScale(site, timeLapseT01);
    }
    this.stabHemo.sync(woundId, t, withdrawn, exitProgress);
  }

  /**
   * Dismemberment Stump Blood Integration:
   * - High-pressure pulsing arterial spurts attached directly to severed stump vessels
   * - Immediate heavy spatter burst outward along stump normal
   * - Long gravity skin-hugging blood trails running down the standing body below the stump rim
   */
  recordDismembermentStumpBlood(input: DismembermentStumpBloodInput): void {
    const stumpPos = input.stumpWorldPosition;
    const stumpNorm = input.stumpOutwardNormal.clone().normalize();
    this.biasPoolCenter(stumpPos.x, stumpPos.z);

    // Modular 5x gore dismemberment showpiece (cast-off fan, mist cloud, pulsatile multi-vessel jets, wet floor pools)
    this.vfx.emitDismemberment({
      woundId: input.woundId,
      zone: input.zone,
      stumpWorldPosition: stumpPos,
      stumpOutwardNormal: stumpNorm,
      arterialSpurtPoints: input.arterialSpurtPoints,
      slashDir: input.slashDir ?? stumpNorm,
      swingForceN: input.swingForceN ?? 1000,
    });

    // 1. High-energy initial arterial spray burst outward from severed stump
    this.spawnSpatterBurst(
      stumpPos.add(stumpNorm.scale(0.01)),
      stumpNorm.add(new Vector3(0, 0.22, 0)).normalize(),
      this.graphicsMode === 'smooth' ? 12 : 24,
      0.62,
      input.zone === 'torso_waist' || input.zone === 'neck_head' ? 2.15 : 1.75,
      true,
      0.0058
    );

    // 2. Pulsing arterial ParticleSystems attached to primary severed stump vessels
    const maxJets = this.graphicsMode === 'smooth' ? 1 : 2;
    const spurtList =
      input.arterialSpurtPoints.length > 0
        ? input.arterialSpurtPoints.slice(0, maxJets)
        : [
            {
              vesselName: 'Major Stump Artery',
              vesselNameTh: 'หลอดเลือดแดงใหญ่บริเวณตอแผล',
              worldPosition: stumpPos.clone(),
              outwardNormal: stumpNorm.clone(),
              pressureFactor: 0.92,
              pulseBpmScale: 1.0,
            },
          ];

    const jetCap = this.graphicsMode === 'smooth' ? 75 : 120;
    for (let i = 0; i < spurtList.length; i++) {
      const sp = spurtList[i];
      const jetDir = sp.outwardNormal.clone().normalize();
      const ps = new ParticleSystem(`dismember_arterial_${input.woundId}_${i}`, jetCap, this.scene);
      ps.particleTexture = this.dropletTex;
      ps.emitter = sp.worldPosition.add(jetDir.scale(0.004));
      ps.minEmitBox = new Vector3(-0.004, -0.004, -0.004);
      ps.maxEmitBox = new Vector3(0.004, 0.004, 0.004);
      ps.minSize = 0.006;
      ps.maxSize = 0.016;
      ps.minLifeTime = 0.36;
      ps.maxLifeTime = 0.88;
      const baseRate = Math.round((this.graphicsMode === 'smooth' ? 95 : 145) * sp.pressureFactor);
      ps.emitRate = baseRate;
      ps.direction1 = jetDir.scale(0.95).add(new Vector3(-0.18, 0.14, -0.18));
      ps.direction2 = jetDir.scale(1.48).add(new Vector3(0.18, 0.44, 0.18));
      ps.minEmitPower = 0.95 * sp.pressureFactor;
      ps.maxEmitPower = 2.05 * sp.pressureFactor;
      ps.gravity = new Vector3(0, -4.1, 0);
      ps.color1 = PARTICLE_CRIMSON_1.clone();
      ps.color2 = PARTICLE_CRIMSON_2.clone();
      ps.colorDead = PARTICLE_CRIMSON_DEAD.clone();
      ps.blendMode = ParticleSystem.BLENDMODE_STANDARD;
      ps.start();

      this.registerBleedingParticleSystem(ps, jetCap, input.woundId, 'stab_arterial', {
        isEmbedded: false,
        baseEmitRate: baseRate,
        isArterial: true,
      });
      const latestPs = this.activeParticleSystems[this.activeParticleSystems.length - 1];
      if (latestPs && latestPs.ps === ps) {
        // Initial residual-pressure surge keeps gushing dramatically for 3.2s even if instant arrest occurs
        latestPs.withdrawalSurgeRemainingSec = 3.2;
      }
    }

    // 3. Long gravity skin-hugging blood trails cascading down from the lower rim of the standing stump
    const ref = Math.abs(Vector3.Dot(stumpNorm, Vector3.Forward())) < 0.9 ? Vector3.Forward() : Vector3.Right();
    const uAxis = Vector3.Cross(ref, stumpNorm).normalize();
    const vAxis = Vector3.Cross(stumpNorm, uAxis).normalize();
    const rimRadius = input.zone === 'torso_waist' ? 0.10 : input.zone === 'neck_head' ? 0.045 : 0.04;
    const trailAngles = input.zone === 'torso_waist' ? [0, Math.PI * 0.5, Math.PI, Math.PI * 1.5] : [0, Math.PI];

    for (let t = 0; t < trailAngles.length; t++) {
      const ang = trailAngles[t];
      const radial = uAxis.scale(Math.cos(ang)).add(vAxis.scale(Math.sin(ang)));
      const trailOrigin = stumpPos
        .add(radial.scale(rimRadius))
        .subtract(stumpNorm.scale(0.014));
      this.createWoundSite({
        woundId: input.woundId,
        sourceMode: 'slash',
        shotNumber: 0,
        appearAtU: 0,
        worldPos: trailOrigin,
        normal: radial.normalize(),
        isArterial: true,
        isExit: false,
        surfaceType: 'skin',
        momentumFactor: 2.35,
        heavyBruising: false,
        pendingSpatter: null,
        isEmbedded: false,
        startEnabled: true,
        liftSlot: input.zOffsetSlot + t,
      });
    }

    // 4. Directional Cast-Off Blood Spatter streaks on floorY aligned with slashDir
    if (input.zone === 'torso_waist' || input.slashDir) {
      this.spawnDirectionalCastOffSpatter(
        stumpPos,
        input.slashDir ?? stumpNorm,
        input.swingForceN ?? 1000,
        input.zone === 'torso_waist'
      );
    }

    this.pruneExcessWoundSites();
    this.applyTimeLapseToWoundSites();
  }

  /**
   * Spawns directional cast-off blood spatter streaks on `floorY` aligned with horizontal `slashDir`,
   * scaled by swing force so heavy cleaves leave distinct fan-like directional floor spatter.
   */
  private spawnDirectionalCastOffSpatter(
    origin: Vector3,
    slashDir: Vector3,
    swingForceN: number,
    isTorsoBisection: boolean
  ): void {
    const maxCastOff = this.graphicsMode === 'smooth' ? 8 : 16;
    let dx = slashDir.x;
    let dz = slashDir.z;
    const hLen = Math.hypot(dx, dz);
    if (hLen < 1e-4) {
      dx = 0.25;
      dz = 0.97;
    } else {
      dx /= hLen;
      dz /= hLen;
    }

    const baseYaw = Math.atan2(dx, dz);
    const forceT = Math.max(0, Math.min(1, (swingForceN - 650) / 850));
    const streakCount = isTorsoBisection
      ? this.graphicsMode === 'smooth'
        ? 3
        : 5
      : this.graphicsMode === 'smooth'
        ? 2
        : 3;

    for (let i = 0; i < streakCount; i++) {
      while (this.castOffSpatterMeshes.length >= maxCastOff) {
        const oldest = this.castOffSpatterMeshes.shift();
        if (oldest && !oldest.isDisposed()) {
          oldest.material = null;
          oldest.dispose(false, false);
        }
      }

      const spreadFrac = streakCount > 1 ? i / (streakCount - 1) - 0.5 : 0;
      const fanAngle = spreadFrac * 0.62 + (i % 2 === 0 ? 0.05 : -0.05);
      const yaw = baseYaw + fanAngle;
      const dirX = Math.sin(yaw);
      const dirZ = Math.cos(yaw);

      const length = (isTorsoBisection ? 0.44 : 0.30) + forceT * 0.38 + (i % 3) * 0.08;
      const width = (isTorsoBisection ? 0.14 : 0.10) + (i % 2) * 0.035;
      const forwardDist = 0.28 + forceT * 0.26 + i * 0.11;

      const plane = MeshBuilder.CreatePlane(
        `cast_off_spatter_${Date.now()}_${i}`,
        { width, height: length },
        this.scene
      );
      plane.rotation.x = Math.PI / 2;
      plane.rotation.y = yaw;
      plane.position.set(
        origin.x + dirX * forwardDist,
        0.0172 + (this.castOffSpatterMeshes.length % 16) * 0.00018,
        origin.z + dirZ * forwardDist
      );
      plane.alphaIndex = 13;
      plane.material = this.matCastOffSpatter;
      plane.isPickable = false;
      plane.metadata = { isBloodVisual: true, isCastOffSpatter: true };
      plane.parent = this.worldBloodRoot;
      this.castOffSpatterMeshes.push(plane);
    }
  }

  /**
   * Spawns a radial wet blood splash & persistent glossy dark-crimson floor splatter pool
   * at the exact world contact position where a severed limb or torso strikes the floor.
   * On `torso_waist` bisection, the Upper-Torso Floor Blood Pool expands smoothly beneath the fallen cut.
   */
  spawnSeveredFloorImpactBlood(worldPos: Vector3, zone: SeverableZoneId): void {
    this.vfx.emitSeveredFloorImpact(worldPos, zone);
    const floorOrigin = new Vector3(worldPos.x, Math.max(0.012, worldPos.y + 0.012), worldPos.z);

    // 1. Radial low-angle floor splash droplets
    this.spawnSpatterBurst(
      floorOrigin,
      new Vector3(0, 0.32, 0).normalize(),
      this.graphicsMode === 'smooth' ? 8 : 16,
      1.28,
      zone === 'torso_waist' ? 1.55 : 1.15,
      true,
      0.0052
    );

    // 2. Persistent glossy dark-crimson floor splatter puddle under the fallen severed part
    const maxPools = this.graphicsMode === 'smooth' ? 5 : 8;
    while (this.severImpactPools.length >= maxPools) {
      const oldest = this.severImpactPools.shift();
      if (oldest && !oldest.isDisposed()) {
        oldest.material = null;
        oldest.dispose(false, false);
      }
    }

    const isTorso = zone === 'torso_waist';
    const poolRadius = isTorso
      ? 0.52
      : zone === 'left_leg' || zone === 'right_leg'
        ? 0.32
        : 0.25;
    const pool = MeshBuilder.CreateDisc(
      `sever_floor_pool_${Date.now()}_${this.severImpactPools.length}`,
      { radius: poolRadius, tessellation: 28 },
      this.scene
    );
    pool.rotation.x = Math.PI / 2;
    pool.rotation.z = ((this.severImpactPools.length * 1.6180339) % 1) * Math.PI * 2;
    pool.position.set(
      worldPos.x,
      0.0168 + this.severImpactPools.length * 0.00025,
      worldPos.z
    );
    pool.alphaIndex = 11;
    pool.material = this.matBloodPool;
    pool.isPickable = false;
    pool.metadata = { isBloodVisual: true, isSeverFloorPool: true };
    pool.parent = this.worldBloodRoot;
    this.severImpactPools.push(pool);

    if (isTorso) {
      // Expand Upper-Torso Floor Blood Pool smoothly beneath the fallen upper torso's waist cut
      const initScale = 0.24;
      pool.scaling.set(initScale, initScale, 1);
      this.expandingFloorPools.push({
        mesh: pool,
        currentScale: initScale,
        targetScale: 1.0,
        growRate: 0.42,
      });
    }
  }

  /**
   * Creates a controllable glossy floor blood stain disc reusing the shared floor pool material.
   * Starts hidden (`isVisible = false`) so the caller (e.g. VisceralPhysicsEngine) can toggle
   * visibility deterministically at an organ's exact baked floor-impact frame during Slow-Mo scrubbing.
   */
  createOrganFloorStain(worldPos: Vector3, radius: number, staggerIndex = 0): Mesh {
    const safeRadius = Math.max(0.035, Math.min(0.45, radius));
    const stain = MeshBuilder.CreateDisc(
      `visceral_floor_stain_${Date.now()}_${staggerIndex}`,
      { radius: safeRadius, tessellation: 20 },
      this.scene
    );
    stain.rotation.x = Math.PI / 2;
    stain.rotation.z = ((staggerIndex * 1.6180339) % 1) * Math.PI * 2;
    stain.position.set(
      worldPos.x,
      0.0176 + (staggerIndex % 24) * 0.00022,
      worldPos.z
    );
    stain.alphaIndex = 13;
    stain.material = this.matBloodPool;
    stain.isPickable = false;
    stain.isVisible = false;
    stain.metadata = { isBloodVisual: true, isVisceralFloorStain: true };
    stain.parent = this.worldBloodRoot;
    return stain;
  }

  /** Disposes blood sites & particle systems belonging to a single FIFO-evicted wound */
  removeWoundBlood(woundId: string): void {
    this.vfx.removeWound(woundId);
    this.stabHemo.removeWound(woundId);
    for (let i = this.woundSites.length - 1; i >= 0; i--) {
      const site = this.woundSites[i];
      if (site.woundId !== woundId) continue;
      this.disposeWoundSite(site);
      this.woundSites.splice(i, 1);
    }
    for (let i = this.activeParticleSystems.length - 1; i >= 0; i--) {
      if (this.activeParticleSystems[i].woundId !== woundId) continue;
      this.disposeParticleSystemSafely(this.activeParticleSystems[i].ps);
      this.activeParticleSystems.splice(i, 1);
    }
  }

  /** Disposes every mesh, rivulet (own material + root) and the root of one blood site. */
  private disposeWoundSite(site: WoundBloodSite): void {
    for (const m of site.meshes) {
      if (!m.isDisposed()) m.dispose(false, false);
    }
    for (const f of site.flows) f.dispose();
    site.flows.length = 0;
    if (!site.root.isDisposed()) site.root.dispose(true, false);
  }

  /** X-Ray outer-shell opacity: skin rivulets fade exactly like the skin they run on (never toggles X-Ray). */
  setOuterShellAlpha(skinAlpha: number): void {
    this.skinShellAlpha = Math.max(0, Math.min(1, skinAlpha));
    for (const site of this.woundSites) {
      for (const f of site.flows) f.setShellAlpha(this.skinShellAlpha);
    }
  }

  private biasPoolCenter(x: number, z: number): void {
    this.vfx.biasPoolCenter(x, z);
  }

  private pruneExcessWoundSites(): void {
    // Allow up to 36 blood sites (matching 30-wound registry including entry+exit pairs)
    const maxWoundSites = this.graphicsMode === 'smooth' ? 24 : 36;
    while (this.woundSites.length > maxWoundSites) {
      const oldest = this.woundSites.shift();
      if (oldest) this.disposeWoundSite(oldest);
    }
  }

  /**
   * Computes a fallback inward ray direction toward the local torso or leg axis
   * so contour tracing follows rounded waist, hip, chest, and thigh curvatures smoothly.
   */
  private computeFallbackAxisDir(probeOrigin: Vector3, currentSurface: Vector3): Vector3 | null {
    // Arms (lateral outside torso above pelvis) rely strictly on -normal
    if (currentSurface.y > 0.82 && Math.abs(currentSurface.x) > 0.20) {
      return null;
    }
    let axisX = 0;
    let axisZ = 0.01;
    if (currentSurface.y <= 0.78) {
      // Lower body: pull gently toward nearest leg centerline
      axisX = currentSurface.x >= 0 ? Math.max(0.065, currentSurface.x * 0.72) : Math.min(-0.065, currentSurface.x * 0.72);
      axisZ = currentSurface.z * 0.25;
    }
    const target = new Vector3(axisX, probeOrigin.y, axisZ);
    const dir = target.subtract(probeOrigin);
    if (dir.lengthSquared() < 1e-6) return null;
    return dir.normalize();
  }

  /**
   * Picks the nearest valid outer-skin surface point within <= 3.5 cm of `targetPredict`
   * along a short probe ray, strictly rejecting organs, bones, weapons, decals, and blood.
   */
  private pickNearestSkinPoint(
    probeOrigin: Vector3,
    rayDir: Vector3,
    rayLen: number,
    targetPredict: Vector3,
    prevY: number
  ): { point: Vector3; normal: Vector3 | null } | null {
    const ray = new Ray(probeOrigin, rayDir, rayLen);
    const hits = this.scene.multiPickWithRay(ray, isOuterBodySkinMesh) ?? [];

    let bestHit: PickingInfo | null = null;
    let bestDist = Infinity;

    for (const h of hits) {
      if (!h || !h.hit || !h.pickedMesh || !isFiniteVector3(h.pickedPoint)) continue;
      if (h.pickedPoint.y > prevY + 0.004) continue; // Never climb upward
      const snapDist = Vector3.Distance(h.pickedPoint, targetPredict);
      if (snapDist > STREAK_MAX_JUMP_WORLD) continue;
      if (snapDist < bestDist) {
        bestDist = snapDist;
        bestHit = h;
      }
    }

    if (!bestHit || !isFiniteVector3(bestHit.pickedPoint)) {
      return null;
    }

    const rawNorm = bestHit.getNormal(true);
    const validNorm =
      isFiniteVector3(rawNorm) && rawNorm.lengthSquared() > 1e-6 ? rawNorm.normalize() : null;
    return {
      point: bestHit.pickedPoint.clone(),
      normal: validNorm,
    };
  }

  /**
   * Pre-computes a step-by-step skin-hugging gravity drip path in world space (ZERO per-frame raycasts).
   * - Follows local gravity tangent on skin with ±8% deterministic organic meander
   * - Snaps each step strictly to outer skin/body meshes (<= 3.5 cm probe window)
   * - Terminates smoothly at steep overhangs (e.g. underside of bust/ribcage) and reports exact drop-off point
   */
  private traceSurfaceBloodPath(
    startWorldPos: Vector3,
    startWorldNormal: Vector3,
    maxSteps: number,
    stepDistWorld: number,
    seed: number,
    streakZOffset: number
  ): TracedSurfacePath {
    const startNorm = startWorldNormal.clone().normalize();
    const liftDist = STREAK_SURFACE_EPSILON + streakZOffset;
    const points: Vector3[] = [startWorldPos.add(startNorm.scale(liftDist))];
    const normals: Vector3[] = [startNorm.clone()];

    let p = startWorldPos.clone();
    let normal = startNorm.clone();
    let overhangPoint: Vector3 | null = null;
    let overhangNormal: Vector3 | null = null;

    for (let step = 1; step <= maxSteps; step++) {
      if (p.y <= STREAK_FLOOR_STOP_Y) {
        break;
      }

      const gDotN = Vector3.Dot(GRAVITY_DOWN, normal);
      const tangentDown = GRAVITY_DOWN.subtract(normal.scale(gDotN));

      // Steep underside overhang (facing mostly downward, e.g., under bust/chin): terminate cleanly
      if (gDotN > 0.72 || tangentDown.lengthSquared() < 0.04) {
        overhangPoint = p.add(normal.scale(liftDist));
        overhangNormal = normal.clone();
        break;
      }
      tangentDown.normalize();

      // Deterministic ±8% sideways meander for natural organic trickle path
      const sideRaw = Vector3.Cross(normal, tangentDown);
      const moveDir = tangentDown.clone();
      if (sideRaw.lengthSquared() > 1e-6) {
        sideRaw.normalize();
        const meander =
          Math.sin(step * 0.58 + seed * 3.17) * 0.055 +
          Math.cos(step * 1.14 + seed * 1.93) * 0.025;
        moveDir.addInPlace(sideRaw.scale(meander)).normalize();
      }

      const targetPredict = p.add(moveDir.scale(stepDistWorld));
      const probeOrigin = targetPredict.add(normal.scale(STREAK_PROBE_OFFSET));
      const inwardDir = normal.scale(-1);

      let hit = this.pickNearestSkinPoint(
        probeOrigin,
        inwardDir,
        STREAK_PROBE_OFFSET + STREAK_MAX_JUMP_WORLD,
        targetPredict,
        p.y
      );

      // Fallback short ray toward local torso/leg axis for tighter curved contours (waist, ribs, thighs)
      if (!hit) {
        const axisDir = this.computeFallbackAxisDir(probeOrigin, p);
        if (axisDir) {
          hit = this.pickNearestSkinPoint(
            probeOrigin,
            axisDir,
            STREAK_PROBE_OFFSET + STREAK_MAX_JUMP_WORLD + 0.015,
            targetPredict,
            p.y
          );
        }
      }

      if (!hit) {
        // Reached an overhang edge where no skin sits directly below within 3.5 cm
        overhangPoint = p.add(normal.scale(liftDist));
        overhangNormal = normal.clone();
        break;
      }

      let nextNormal = hit.normal ?? normal.clone();
      if (Vector3.Dot(nextNormal, normal) < 0) {
        nextNormal = nextNormal.scale(-1);
      }

      // Guard against abrupt > 95 deg geometry seam folds by ending cleanly as an overhang
      if (Vector3.Dot(nextNormal, normal) < -0.1) {
        overhangPoint = p.add(normal.scale(liftDist));
        overhangNormal = normal.clone();
        break;
      }

      // Gentle normal smoothing keeps the flat ribbon lying flush without harsh triangle kinks
      const smoothedNormal = normal.scale(0.25).add(nextNormal.scale(0.75));
      if (smoothedNormal.lengthSquared() > 1e-6) {
        smoothedNormal.normalize();
      } else {
        smoothedNormal.copyFrom(normal);
      }

      const liftedPoint = hit.point.add(smoothedNormal.scale(liftDist));
      if (Vector3.Distance(liftedPoint, points[points.length - 1]) < 0.0015) {
        break;
      }

      points.push(liftedPoint);
      normals.push(smoothedNormal);
      p = hit.point;
      normal = smoothedNormal;
    }

    return { points, normals, overhangPoint, overhangNormal };
  }

  /**
   * Builds a surface-oriented flat blood ribbon (`MeshBuilder.CreateRibbon`) lying flush
   * along each pre-computed point's local normal, tapering from a pooled wound crown to
   * a small glossy teardrop bead tip, ready for zero-raycast `subMeshes[0].indexCount` animation.
   */
  private buildSkinStreakRibbon(opts: {
    name: string;
    pathWorld: TracedSurfacePath;
    invBodyWorldMat: Matrix;
    parent: TransformNode;
    isArterial: boolean;
    baseWidthWorld: number;
    seed: number;
    startProgress: number;
    endProgress: number;
  }): SkinStreakRibbon | null {
    const n = opts.pathWorld.points.length;
    if (n < 2) return null;

    const localPts: Vector3[] = [];
    const localNorms: Vector3[] = [];
    for (let i = 0; i < n; i++) {
      localPts.push(Vector3.TransformCoordinates(opts.pathWorld.points[i], opts.invBodyWorldMat));
      const ln = Vector3.TransformNormal(opts.pathWorld.normals[i], opts.invBodyWorldMat);
      localNorms.push(ln.lengthSquared() > 1e-6 ? ln.normalize() : new Vector3(0, 0, 1));
    }

    const leftPath: Vector3[] = [];
    const rightPath: Vector3[] = [];

    for (let i = 0; i < n; i++) {
      const u = i / (n - 1);
      const prev = localPts[Math.max(0, i - 1)];
      const next = localPts[Math.min(n - 1, i + 1)];
      const flowDir = next.subtract(prev);
      if (flowDir.lengthSquared() < 1e-8) {
        flowDir.set(0, -1, 0);
      } else {
        flowDir.normalize();
      }

      let side = Vector3.Cross(localNorms[i], flowDir);
      if (side.lengthSquared() < 1e-6) {
        side = Vector3.Cross(
          Math.abs(Vector3.Dot(flowDir, Vector3.Right())) > 0.9 ? Vector3.Forward() : Vector3.Right(),
          flowDir
        );
      }
      side.normalize();

      // Natural gravity-drip taper: wider dark pooled root -> slender narrowing trickle -> delicate teardrop tip
      const crownBoost = u < 0.16 ? 1.0 + 0.72 * Math.pow(1 - u / 0.16, 1.6) : 1.0;
      const bodyTaper = 0.86 - 0.58 * Math.pow(u, 0.65);
      const organicRipple = 1.0 + 0.16 * Math.sin(u * 21.0 + opts.seed * 4.3);
      let tipProfile = 1.0;
      if (u > 0.88) {
        const tipT = (u - 0.88) / 0.12; // 0..1 at end
        tipProfile =
          tipT < 0.52
            ? 1.0 + 0.34 * Math.sin((tipT / 0.52) * Math.PI)
            : Math.max(0.08, 1.0 - ((tipT - 0.52) / 0.48) * 0.92);
      }

      const halfWidth = Math.max(
        0.0008,
        opts.baseWidthWorld * 0.5 * crownBoost * bodyTaper * organicRipple * tipProfile
      );

      leftPath.push(localPts[i].add(side.scale(halfWidth)));
      rightPath.push(localPts[i].subtract(side.scale(halfWidth)));
    }

    const ribbon = MeshBuilder.CreateRibbon(
      opts.name,
      {
        pathArray: [leftPath, rightPath],
        sideOrientation: Mesh.DOUBLESIDE,
      },
      this.scene
    );
    const segmentCount = n - 1;
    const indicesPerSeg = interleaveDoubleSideRibbonIndices(ribbon, segmentCount);

    ribbon.material = opts.isArterial ? this.matSkinStreakArterial : this.matSkinStreak;
    ribbon.isPickable = false;
    ribbon.metadata = { isBloodVisual: true };
    ribbon.parent = opts.parent;
    ribbon.renderingGroupId = 0;

    if (ribbon.subMeshes.length > 0) {
      ribbon.subMeshes[0].indexCount = Math.min(segmentCount, 2) * indicesPerSeg;
    }

    return {
      mesh: ribbon,
      segmentCount,
      indicesPerSeg,
      startProgress: opts.startProgress,
      endProgress: opts.endProgress,
    };
  }

  /**
   * Casts a single vertical gravity drop ray from an overhang edge to check if blood
   * falls onto lower body skin (e.g. from bust underside onto abdomen/waist/thighs).
   */
  private findOverhangLandingPoint(overhangPointWorld: Vector3): { point: Vector3; normal: Vector3 } | null {
    if (overhangPointWorld.y <= 0.14) return null;
    const start = overhangPointWorld.add(new Vector3(0, -0.009, 0));
    const dropRay = new Ray(start, GRAVITY_DOWN, 0.46);
    const hits = (this.scene.multiPickWithRay(dropRay, isOuterBodySkinMesh) ?? [])
      .filter(
        (h): h is PickingInfo =>
          Boolean(h && h.hit && h.pickedMesh && isFiniteVector3(h.pickedPoint) && h.distance > 0.012)
      )
      .sort((a, b) => a.distance - b.distance);

    const first = hits[0];
    if (!first || !isFiniteVector3(first.pickedPoint)) return null;

    const rawNorm = first.getNormal(true);
    const norm =
      isFiniteVector3(rawNorm) && rawNorm.lengthSquared() > 1e-6
        ? rawNorm.normalize()
        : new Vector3(0, 0, 1);
    return {
      point: first.pickedPoint.clone(),
      normal: norm,
    };
  }

  private createWoundSite(opts: {
    woundId: string;
    sourceMode: 'firearm' | 'stab' | 'slash';
    shotNumber: number;
    appearAtU: number;
    worldPos: Vector3;
    normal: Vector3;
    sourceMesh?: AbstractMesh | null;
    isArterial: boolean;
    isExit: boolean;
    surfaceType: SurfaceType;
    momentumFactor: number;
    heavyBruising: boolean;
    pendingSpatter: PendingSpatterBurst | null;
    isEmbedded: boolean;
    startEnabled: boolean;
    liftSlot: number;
    addSkinSplatterDots?: boolean;
    /** Radius (m) of the wound opening: rivulets start just below its lower rim */
    rimRadius?: number;
  }): void {
    const siteId = `blood_site_${opts.woundId}_${Math.floor(Math.random() * 10000)}`;
    const root = new TransformNode(siteId, this.scene);
    root.parent = this.bodyBloodRoot;
    const meshes: Mesh[] = [];

    this.bodyBloodRoot.computeWorldMatrix(true);
    const invBodyWorldMat = Matrix.Invert(this.bodyBloodRoot.getWorldMatrix());

    const nWorld = opts.normal.clone().normalize();
    const liftExtra = (opts.liftSlot % 15) * 0.00014;
    const posWorld = opts.worldPos.add(nWorld.scale(0.0028 + liftExtra));

    const posLocal = Vector3.TransformCoordinates(posWorld, invBodyWorldMat);
    const nLocalRaw = Vector3.TransformNormal(nWorld, invBodyWorldMat);
    const nLocal = nLocalRaw.lengthSquared() > 1e-6 ? nLocalRaw.normalize() : nWorld.clone();

    // Tangent alignment for flat cloth stain / hematoma decals
    let downTangentLocal = GRAVITY_DOWN.subtract(nLocal.scale(Vector3.Dot(GRAVITY_DOWN, nLocal)));
    if (downTangentLocal.lengthSquared() < 0.001) {
      downTangentLocal = new Vector3(0, 0, -1);
    } else {
      downTangentLocal.normalize();
    }
    const upTangentLocal = downTangentLocal.scale(-1);
    const makeAlignedQuat = (): Quaternion => Quaternion.FromLookDirectionRH(nLocal, upTangentLocal);

    const streakRibbons: SkinStreakRibbon[] = [];
    const overhangDropOffs: OverhangDropOff[] = [];
    let clothStainMesh: Mesh | null = null;
    let clothBaseScale = 0.032;
    let clothMaxScale = 0.135;
    const hematomaMesh: Mesh | null = null;
    const hematomaIsDecal = false;
    const hematomaMaxScale = 0.085;
    const hematomaIntensity = opts.heavyBruising ? 0.92 : 0.56;
    const flows: SurfaceBloodFlow[] = [];

    // ---- Firearm + Stab: ONE shared rivulet path (clothBloodFlow.SurfaceBloodFlow) ----
    // The wound opening + contusion halo are owned by the wound decal layers (FirearmWoundVisuals /
    // stabDecalLayers) and garment soak + garment rivulets by the fabric pipeline (ballisticsEngine.buildClothSoak /
    // StabDecalLayerSet), so this site builds NO flat cloth disc, NO flat hematoma plane and NO legacy ribbon:
    // only slender skin rivulets from the wound's LOWER rim (Layer 2), and none at all for garment hits.
    if (opts.sourceMode === 'firearm' || opts.sourceMode === 'stab') {
      if (opts.surfaceType !== 'cloth') {
        const sev = Math.max(
          0,
          Math.min(
            1,
            0.18 +
              Math.max(0, opts.momentumFactor - 0.55) * 0.24 +
              (opts.isArterial ? 0.3 : 0) +
              (opts.isExit ? 0.12 : 0)
          )
        );
        const lowDetail = this.graphicsMode === 'smooth';
        const preset = rivuletPreset(opts.isExit ? 'exit' : 'entry', sev, lowDetail);
        const holeRadius = Math.max(0.004, Math.min(0.022, opts.rimRadius ?? (opts.isExit ? 0.009 : 0.005)));
        const flowSeed = hashSeed(
          `${opts.woundId}_${opts.isExit ? 'exit' : 'entry'}_flow`,
          Math.round((opts.worldPos.x + opts.worldPos.y * 3 + opts.worldPos.z * 7) * 1000)
        );
        const flow = new SurfaceBloodFlow({
          scene: this.scene,
          name: `${siteId}_rivulet`,
          origin: opts.worldPos,
          normal: nWorld,
          // Streams emerge strictly BELOW the lower rim of the opening (never over the wound centre)
          rimRadius: holeRadius * 1.35,
          seed: flowSeed * 0.001 + (opts.isExit ? 17 : 0),
          severity: sev,
          streamCount: preset.streamCount,
          maxLength: preset.maxLength,
          baseWidth: preset.baseWidth,
          start: 0,
          end: 1,
          alphaIndex: SKIN_RIVULET_ALPHA_INDEX[opts.sourceMode],
          zOffset: SKIN_RIVULET_Z_OFFSET,
          lowDetail,
        });
        flow.setParent(root);
        flow.setShellAlpha(this.skinShellAlpha);
        flows.push(flow);
      }
      root.setEnabled(opts.startEnabled);
      const initialLive = opts.sourceMode === 'firearm' ? 0 : opts.isEmbedded ? 0.48 : 0.62;
      this.woundSites.push({
        woundId: opts.woundId,
        sourceMode: opts.sourceMode,
        shotNumber: opts.shotNumber,
        appearAtU: opts.appearAtU,
        root,
        meshes,
        worldOriginLocal: posLocal,
        normalLocal: nLocal,
        isArterial: opts.isArterial,
        isExit: opts.isExit,
        surfaceType: opts.surfaceType,
        streakRibbons,
        overhangDropOffs,
        clothStainMesh: null,
        clothBaseScale,
        clothMaxScale,
        hematomaMesh: null,
        hematomaIsDecal: false,
        hematomaMaxScale,
        hematomaIntensity,
        pendingSpatter: opts.pendingSpatter,
        spurtTimer: 0,
        isEmbedded: opts.isEmbedded,
        withdrawalSurgeRemainingSec: 0,
        liveDripProgress: initialLive,
        timelinePhaseFrac: opts.sourceMode === 'stab' ? 0 : null,
        timelineBaseProgress: initialLive,
        flows,
      });
      return;
    }

    if (opts.surfaceType === 'cloth') {
      // Cloth Wicking Stain: realistic anatomical fabric soak disc (strictly clamped <= 7.2 cm diameter
      // so high-energy rifle hits on shorts/pants/hips NEVER balloon into a giant 25–30 cm dark-red disc!)
      const stain = MeshBuilder.CreatePlane(`${siteId}_cloth_stain`, { size: 1 }, this.scene);
      stain.material = this.matClothStain;
      stain.isPickable = false;
      stain.metadata = { isBloodVisual: true };
      stain.parent = root;
      stain.position.copyFrom(posLocal.add(nLocal.scale(0.0012)));
      stain.rotationQuaternion = makeAlignedQuat();
      const rawBase = (opts.isExit ? 0.024 : 0.018) * (0.85 + Math.min(1.5, opts.momentumFactor) * 0.14);
      const rawMax = (opts.isExit ? 0.056 : 0.044) * (0.85 + Math.min(1.5, opts.momentumFactor) * 0.18);
      clothBaseScale = Math.min(0.028, rawBase);
      clothMaxScale = Math.min(0.072, rawMax);
      stain.scaling.set(clothBaseScale, clothBaseScale, 1);
      stain.visibility = 0.78;
      clothStainMesh = stain;
      meshes.push(stain);
    }

    // Trace pre-computed surface-hugging blood trails along outer skin/body contours (down to the legs!)
    const seed = hashSeed(
      `${opts.woundId}_${opts.isExit ? 'exit' : 'entry'}`,
      Math.round((opts.worldPos.x + opts.worldPos.y + opts.worldPos.z) * 1000)
    );
    // Legacy ribbon path below is Slash-only (Firearm + Stab returned above via SurfaceBloodFlow)
    const isHeavyFlow = true;
    const primaryMaxSteps =
      this.graphicsMode === 'smooth'
        ? isHeavyFlow
          ? 44
          : 26
        : isHeavyFlow
          ? 68
          : 40;
    const primaryStepWorld = isHeavyFlow ? 0.0115 : 0.0105; // ~1.05–1.15 cm per step
    const primaryWidth = opts.isExit ? 0.0145 : opts.isArterial ? 0.0125 : 0.0105;

    const primaryPath = this.traceSurfaceBloodPath(
      opts.worldPos,
      nWorld,
      primaryMaxSteps,
      primaryStepWorld,
      seed,
      liftExtra
    );

    // If primary trail stops at an overhang (e.g. bust underside), check for lower skin landing to continue down to legs
    let continuationPath: TracedSurfacePath | null = null;
    if (primaryPath.overhangPoint && primaryPath.overhangNormal) {
      const overhangLocal = Vector3.TransformCoordinates(primaryPath.overhangPoint, invBodyWorldMat);
      const overhangNormLocal = Vector3.TransformNormal(primaryPath.overhangNormal, invBodyWorldMat);
      if (overhangNormLocal.lengthSquared() > 1e-6) overhangNormLocal.normalize();

      const landing = this.findOverhangLandingPoint(primaryPath.overhangPoint);
      if (landing) {
        const contSteps = this.graphicsMode === 'smooth' ? 34 : 54;
        continuationPath = this.traceSurfaceBloodPath(
          landing.point,
          landing.normal,
          contSteps,
          0.0115,
          seed + 4.7,
          liftExtra + 0.0001
        );
      }

      const upperFraction = continuationPath
        ? Math.max(
            0.22,
            Math.min(
              0.68,
              primaryPath.points.length /
                Math.max(2, primaryPath.points.length + continuationPath.points.length)
            )
          )
        : 0.92;

      overhangDropOffs.push({
        pointLocal: overhangLocal,
        normalLocal: overhangNormLocal,
        triggerProgress: upperFraction * 0.92,
        dripTimerSec: 0,
      });

      const primaryRibbon = this.buildSkinStreakRibbon({
        name: `${siteId}_streak_primary`,
        pathWorld: primaryPath,
        invBodyWorldMat,
        parent: root,
        isArterial: opts.isArterial,
        baseWidthWorld: primaryWidth,
        seed,
        startProgress: 0.0,
        endProgress: upperFraction,
      });
      if (primaryRibbon) {
        streakRibbons.push(primaryRibbon);
        meshes.push(primaryRibbon.mesh);
      }

      if (continuationPath && continuationPath.points.length >= 2) {
        const contRibbon = this.buildSkinStreakRibbon({
          name: `${siteId}_streak_lower_leg`,
          pathWorld: continuationPath,
          invBodyWorldMat,
          parent: root,
          isArterial: opts.isArterial,
          baseWidthWorld: primaryWidth * 0.86,
          seed: seed + 4.7,
          startProgress: upperFraction * 0.95,
          endProgress: 1.0,
        });
        if (contRibbon) {
          streakRibbons.push(contRibbon);
          meshes.push(contRibbon.mesh);
        }

        if (continuationPath.overhangPoint && continuationPath.overhangNormal) {
          const lowerDropLocal = Vector3.TransformCoordinates(
            continuationPath.overhangPoint,
            invBodyWorldMat
          );
          const lowerDropNormLocal = Vector3.TransformNormal(
            continuationPath.overhangNormal,
            invBodyWorldMat
          );
          if (lowerDropNormLocal.lengthSquared() > 1e-6) lowerDropNormLocal.normalize();
          overhangDropOffs.push({
            pointLocal: lowerDropLocal,
            normalLocal: lowerDropNormLocal,
            triggerProgress: 0.94,
            dripTimerSec: 0,
          });
        }
      }
    } else {
      const primaryRibbon = this.buildSkinStreakRibbon({
        name: `${siteId}_streak_primary`,
        pathWorld: primaryPath,
        invBodyWorldMat,
        parent: root,
        isArterial: opts.isArterial,
        baseWidthWorld: primaryWidth,
        seed,
        startProgress: 0.0,
        endProgress: 1.0,
      });
      if (primaryRibbon) {
        streakRibbons.push(primaryRibbon);
        meshes.push(primaryRibbon.mesh);
      }
    }

    // Secondary organic satellite trickle (15–20 steps) on high quality for multi-stream realism
    if (this.graphicsMode === 'high' && opts.surfaceType !== 'cloth') {
      const sideSign = seed % 2 >= 1 ? 1 : -1;
      const gDotN = Vector3.Dot(GRAVITY_DOWN, nWorld);
      const downTanW = GRAVITY_DOWN.subtract(nWorld.scale(gDotN));
      const sideAxisW =
        downTanW.lengthSquared() > 0.01
          ? Vector3.Cross(nWorld, downTanW.normalize())
          : Vector3.Right();
      if (sideAxisW.lengthSquared() > 1e-6) {
        sideAxisW.normalize();
        const satPredict = opts.worldPos.add(sideAxisW.scale(sideSign * 0.0085));
        const satProbe = satPredict.add(nWorld.scale(STREAK_PROBE_OFFSET));
        const satHit = this.pickNearestSkinPoint(
          satProbe,
          nWorld.scale(-1),
          STREAK_PROBE_OFFSET + STREAK_MAX_JUMP_WORLD,
          satPredict,
          opts.worldPos.y + 0.01
        );
        if (satHit) {
          const satNorm =
            satHit.normal && Vector3.Dot(satHit.normal, nWorld) > 0 ? satHit.normal : nWorld;
          const satPath = this.traceSurfaceBloodPath(
            satHit.point,
            satNorm,
            18,
            0.0095,
            seed + 11.3,
            liftExtra + 0.00018
          );
          const satRibbon = this.buildSkinStreakRibbon({
            name: `${siteId}_streak_satellite`,
            pathWorld: satPath,
            invBodyWorldMat,
            parent: root,
            isArterial: opts.isArterial,
            baseWidthWorld: primaryWidth * 0.62,
            seed: seed + 11.3,
            startProgress: 0.14,
            endProgress: 0.88,
          });
          if (satRibbon) {
            streakRibbons.push(satRibbon);
            meshes.push(satRibbon.mesh);
          }
        }
      }
    }

    // Skin-clamped blood splatter micro-dots along slash contours (flush on skin — zero floating spheres!)
    if (opts.addSkinSplatterDots) {
      const dotCount = this.graphicsMode === 'smooth' ? 2 : 3;
      const gDotN = Vector3.Dot(GRAVITY_DOWN, nWorld);
      const downTanW = GRAVITY_DOWN.subtract(nWorld.scale(gDotN));
      const tanA =
        downTanW.lengthSquared() > 0.005
          ? downTanW.normalize()
          : new Vector3(0, -1, 0);
      const tanB = Vector3.Cross(nWorld, tanA);
      if (tanB.lengthSquared() > 1e-6) {
        tanB.normalize();
        for (let d = 0; d < dotCount; d++) {
          const ang = (seed * 3.7 + d * 2.15) % (Math.PI * 2);
          const dist = 0.011 + ((seed * 13 + d * 7) % 10) * 0.0022;
          const predict = opts.worldPos
            .add(tanA.scale(Math.cos(ang) * dist))
            .add(tanB.scale(Math.sin(ang) * dist));
          const probe = predict.add(nWorld.scale(STREAK_PROBE_OFFSET));
          const hit = this.pickNearestSkinPoint(
            probe,
            nWorld.scale(-1),
            STREAK_PROBE_OFFSET + 0.025,
            predict,
            opts.worldPos.y + 0.035
          );
          if (!hit) continue;
          let dotNorm = hit.normal ?? nWorld;
          if (Vector3.Dot(dotNorm, nWorld) < 0) dotNorm = dotNorm.scale(-1);
          if (Vector3.Dot(dotNorm, nWorld) < 0.25) continue;

          const dotLocalPos = Vector3.TransformCoordinates(
            hit.point.add(dotNorm.scale(0.0017 + liftExtra)),
            invBodyWorldMat
          );
          const dotLocalNormRaw = Vector3.TransformNormal(dotNorm, invBodyWorldMat);
          const dotLocalNorm =
            dotLocalNormRaw.lengthSquared() > 1e-6 ? dotLocalNormRaw.normalize() : nLocal;
          let dotUp = GRAVITY_DOWN.scale(-1).subtract(
            dotLocalNorm.scale(Vector3.Dot(GRAVITY_DOWN.scale(-1), dotLocalNorm))
          );
          if (dotUp.lengthSquared() < 1e-5) dotUp = upTangentLocal;
          else dotUp.normalize();

          const dotDia = 0.0042 + ((d + Math.floor(seed)) % 3) * 0.0018;
          const dot = MeshBuilder.CreateDisc(
            `${siteId}_skin_dot_${d}`,
            { radius: dotDia * 0.5, tessellation: 8 },
            this.scene
          );
          dot.material = this.matCastOffSpatter;
          dot.isPickable = false;
          dot.metadata = { isBloodVisual: true };
          dot.parent = root;
          dot.position.copyFrom(dotLocalPos);
          dot.rotationQuaternion = Quaternion.FromLookDirectionRH(dotLocalNorm, dotUp);
          dot.renderingGroupId = 0;
          meshes.push(dot);
        }
      }
    }

    // Contusion halos: firearm -> FirearmWoundVisuals (conformal decal), stab -> stabDecalLayers (skin bruise).

    root.setEnabled(opts.startEnabled);

    this.woundSites.push({
      woundId: opts.woundId,
      sourceMode: opts.sourceMode,
      shotNumber: opts.shotNumber,
      appearAtU: opts.appearAtU,
      root,
      meshes,
      worldOriginLocal: posLocal,
      normalLocal: nLocal,
      isArterial: opts.isArterial,
      isExit: opts.isExit,
      surfaceType: opts.surfaceType,
      streakRibbons,
      overhangDropOffs,
      clothStainMesh,
      clothBaseScale,
      clothMaxScale,
      hematomaMesh,
      hematomaIsDecal,
      hematomaMaxScale,
      hematomaIntensity,
      pendingSpatter: opts.pendingSpatter,
      spurtTimer: 0,
      isEmbedded: opts.isEmbedded,
      withdrawalSurgeRemainingSec: 0,
      liveDripProgress: opts.isEmbedded ? 0.48 : 0.62,
      timelinePhaseFrac: null,
      timelineBaseProgress: opts.isEmbedded ? 0.48 : 0.62,
      flows,
    });
  }

  private spawnSpatterBurst(
    origin: Vector3,
    dir: Vector3,
    count: number,
    spreadRad: number,
    speedBase: number,
    isArterial: boolean,
    radiusBase: number
  ): void {
    this.vfx.emitGenericSpatterBurst(
      origin,
      dir,
      count,
      spreadRad,
      speedBase,
      isArterial,
      radiusBase
    );
  }

  private applyWoundSiteScale(site: WoundBloodSite, timeLapseT01: number): void {
    const floorMin = site.sourceMode === 'stab' || site.sourceMode === 'slash' ? 0.48 : 0;
    // While a stab timeline is active the base is a constant -> surface blood is a pure f(t) when scrubbing
    const base = site.timelinePhaseFrac !== null ? site.timelineBaseProgress : site.liveDripProgress;
    const effectiveT01 = Math.max(timeLapseT01, base, floorMin) * (site.timelinePhaseFrac ?? 1);
    for (const f of site.flows) f.apply(effectiveT01);

    // Progressive zero-raycast downward blood trickle animation via subMeshes[0].indexCount
    for (const streak of site.streakRibbons) {
      if (streak.mesh.isDisposed() || streak.mesh.subMeshes.length === 0) continue;
      const span = Math.max(0.05, streak.endProgress - streak.startProgress);
      const localU = Math.max(0, Math.min(1, (effectiveT01 - streak.startProgress) / span));
      if (localU <= 0.005) {
        streak.mesh.subMeshes[0].indexCount = 0;
      } else {
        const revealedSegs = Math.max(
          1,
          Math.min(streak.segmentCount, Math.ceil(localU * streak.segmentCount))
        );
        streak.mesh.subMeshes[0].indexCount = revealedSegs * streak.indicesPerSeg;
      }
    }

    if (site.clothStainMesh && !site.clothStainMesh.isDisposed()) {
      const curSize =
        site.clothBaseScale + (site.clothMaxScale - site.clothBaseScale) * effectiveT01;
      site.clothStainMesh.scaling.set(curSize, curSize * 1.08, 1);
    }

    if (site.hematomaMesh && !site.hematomaMesh.isDisposed()) {
      if (site.sourceMode === 'stab') {
        // Keep stab purple hilt bruise 100% visible (never shrink or fade at t > 0.75!)
        site.hematomaMesh.isVisible = true;
        if (!site.hematomaIsDecal) {
          const curSize = site.hematomaMaxScale * (0.92 + 0.08 * timeLapseT01);
          site.hematomaMesh.scaling.set(curSize, curSize, 1);
        }
        site.hematomaMesh.visibility = site.hematomaIntensity;
      } else {
        if (!site.hematomaIsDecal) {
          const curSize = site.hematomaMaxScale * (0.34 + 0.66 * timeLapseT01);
          site.hematomaMesh.scaling.set(curSize, curSize, 1);
        }
        site.hematomaMesh.visibility = (0.18 + 0.72 * timeLapseT01) * site.hematomaIntensity;
      }
    }
  }

  private applyTimeLapseToWoundSites(): void {
    const t01 = Math.pow(Math.min(1, this.timeLapseMinutes / 30), 0.62);
    for (const site of this.woundSites) {
      this.applyWoundSiteScale(site, t01);
    }
  }

  update(dt: number, currentVitals: VitalsSnapshot): void {
    this.pulseClockSec += dt;
    this.stabHemo.update(dt);

    // 1. Update airborne spatter, arterial jet, and overhang gravity drip droplets
    for (let i = this.droplets.length - 1; i >= 0; i--) {
      const d = this.droplets[i];
      d.age += dt;
      if (d.age >= d.lifetime || d.mesh.position.y <= 0.004) {
        d.mesh.dispose(false, false);
        this.droplets.splice(i, 1);
        continue;
      }
      d.velocity.y -= d.gravity * dt;
      d.mesh.position.addInPlace(d.velocity.scale(dt));
      const fade = Math.max(0.18, 1 - d.age / d.lifetime);
      d.mesh.scaling.set(fade * 0.78, fade * 1.5, fade * 0.78);
    }

    // 2. Update Stab Tamponade (1.0x embedded vs 2.0x withdrawn) + 2.5s Withdrawal Surge
    const timeLapseT01 = Math.pow(Math.min(1, this.timeLapseMinutes / 30), 0.62);
    const beatsPerSec = Math.max(0.5, currentVitals.hrBpm / 60);
    const beatPhase = (this.pulseClockSec * beatsPerSec) % 1;
    const systolicPulse = beatPhase < 0.25 ? Math.sin((beatPhase / 0.25) * Math.PI) : 0.08;

    for (const psEntry of this.activeParticleSystems) {
      if (psEntry.replayMuted) {
        psEntry.ps.emitRate = 0;
        continue;
      }
      if (psEntry.role === 'severed_upper') {
        psEntry.ageSec += dt;
        const remain = Math.max(0, 1 - psEntry.ageSec / SEVERED_UPPER_BLEED_DURATION_SEC);
        // Residual ooze with a faint pulse while the heart still beats, fading smoothly to zero
        const pulse = currentVitals.hrBpm > 10 ? 0.7 + 0.3 * systolicPulse : 0.85;
        psEntry.ps.emitRate = Math.round(psEntry.baseEmitRate * Math.pow(remain, 1.4) * pulse);
        continue;
      }
      if (psEntry.role === 'stab_drip' || psEntry.role === 'stab_arterial') {
        if (psEntry.withdrawalSurgeRemainingSec > 0) {
          psEntry.withdrawalSurgeRemainingSec = Math.max(0, psEntry.withdrawalSurgeRemainingSec - dt);
        }
        const tamponadeMult = psEntry.isEmbedded
          ? STAB_EMBEDDED_RATE_MULT
          : STAB_WITHDRAWN_RATE_MULT;
        const surgeMult =
          psEntry.withdrawalSurgeRemainingSec > 0
            ? 1.0 + 1.8 * (psEntry.withdrawalSurgeRemainingSec / STAB_WITHDRAWAL_SURGE_DURATION_SEC)
            : 1.0;

        if (psEntry.role === 'stab_drip') {
          psEntry.ps.emitRate = Math.round(psEntry.baseEmitRate * tamponadeMult * surgeMult);
        } else {
          // Pulsatile arterial spurt synced to live HR + 1x/2x Tamponade/Surge modulation
          const bpScale = Math.max(0.28, Math.min(1.3, currentVitals.bpSys / 115));
          if (currentVitals.hrBpm > 10) {
            psEntry.ps.emitRate = Math.round(
              psEntry.baseEmitRate * systolicPulse * bpScale * tamponadeMult * surgeMult
            );
          } else if (psEntry.withdrawalSurgeRemainingSec > 0) {
            // Residual vascular pressure continues spurting briefly right after catastrophic transection
            const decay01 = Math.min(1, psEntry.withdrawalSurgeRemainingSec / 3.2);
            psEntry.ps.emitRate = Math.round(psEntry.baseEmitRate * decay01 * (0.45 + 0.55 * systolicPulse));
          } else {
            psEntry.ps.emitRate = 0;
          }
        }
      }
    }

    const bodyWorldMat = this.bodyBloodRoot.getWorldMatrix();

    for (const site of this.woundSites) {
      if (!site.root.isEnabled()) continue;
      if (site.sourceMode === 'stab' || site.sourceMode === 'slash' || site.sourceMode === 'firearm') {
        const tamponadeMult =
          site.sourceMode === 'stab'
            ? site.isEmbedded
              ? STAB_EMBEDDED_RATE_MULT
              : STAB_WITHDRAWN_RATE_MULT
            : 1.0;
        let surgeBoost = 1.0;
        if (site.withdrawalSurgeRemainingSec > 0) {
          site.withdrawalSurgeRemainingSec = Math.max(0, site.withdrawalSurgeRemainingSec - dt);
          surgeBoost = 3.2;
          // Feed accelerated real-time surge blood loss into cumulative vitals & floor blood pool during 2.5s window
          const surgeMlPerSec = site.isArterial ? 65 : 28;
          this.onSurgeBloodLossMl?.(surgeMlPerSec * dt);
        }
        const maxLive = site.sourceMode === 'stab' && site.isEmbedded ? 0.68 : 1.0;
        const deterministic = site.sourceMode === 'firearm' || site.timelinePhaseFrac !== null;
        if (!deterministic && site.liveDripProgress < maxLive) {
          const baseGrowth = site.sourceMode === 'firearm' ? 0.075 : 0.115;
          site.liveDripProgress = Math.min(
            maxLive,
            site.liveDripProgress + dt * baseGrowth * tamponadeMult * surgeBoost
          );
          this.applyWoundSiteScale(site, timeLapseT01);
        }

        // Emit periodic gravity drip droplets from overhang edges once the blood trail reaches them
        // (stab wounds mid-timeline are driven only by the deterministic t schedule)
        const effectiveT01 = Math.max(timeLapseT01, site.liveDripProgress);
        const stabTimelineBusy =
          site.sourceMode === 'stab' && this.stabHemo.isTimelineActive(site.woundId);
        if (site.overhangDropOffs.length > 0 && currentVitals.hrBpm > 0 && !stabTimelineBusy) {
          const dripInterval =
            site.sourceMode === 'stab' && site.isEmbedded
              ? 1.15
              : site.isArterial
                ? 0.42
                : 0.68;
          for (const dropOff of site.overhangDropOffs) {
            if (effectiveT01 < dropOff.triggerProgress) continue;
            dropOff.dripTimerSec += dt;
            if (dropOff.dripTimerSec >= dripInterval) {
              dropOff.dripTimerSec = 0;
              Vector3.TransformCoordinatesToRef(dropOff.pointLocal, bodyWorldMat, this.scratchDropOrigin);
              if (site.sourceMode === 'stab' && this.stabHemo.hasWound(site.woundId)) {
                this.stabHemo.spawnRealtime(
                  this.scratchDropOrigin,
                  this.scratchDownDir,
                  1,
                  0.08,
                  0.12,
                  false,
                  0.0038,
                  site.woundId
                );
              } else {
                this.spawnSpatterBurst(
                  this.scratchDropOrigin,
                  this.scratchDownDir,
                  1,
                  0.08,
                  0.18,
                  site.isArterial,
                  0.0044
                );
              }
            }
          }
        }
      }
    }

    const hasVisibleWound =
      this.woundSites.some((s) => s.root.isEnabled()) ||
      this.activeParticleSystems.length > 0 ||
      this.severImpactPools.length > 0 ||
      this.castOffSpatterMeshes.length > 0;

    // 3. Rhythmic Arterial Spurting droplets synced to live HR (ONLY from visible/impacted wounds)
    if (hasVisibleWound && currentVitals.hrBpm > 10) {
      this.heartPulseAccum += dt * beatsPerSec;
      const shouldPulse = this.heartPulseAccum >= 1.0;
      if (shouldPulse) {
        this.heartPulseAccum %= 1.0;
        const bpFactor = Math.max(0.28, Math.min(1.25, currentVitals.bpSys / 115));
        const maxArterialEmitters = this.graphicsMode === 'smooth' ? 1 : 3;
        let emitted = 0;

        for (let i = this.woundSites.length - 1; i >= 0 && emitted < maxArterialEmitters; i--) {
          const site = this.woundSites[i];
          if (!site.isArterial || !site.root.isEnabled()) continue;
          const tamponadeMult =
            site.sourceMode === 'stab'
              ? site.isEmbedded
                ? STAB_EMBEDDED_RATE_MULT
                : STAB_WITHDRAWN_RATE_MULT
              : 1.0;
          if (site.sourceMode === 'stab' && site.isEmbedded && Math.random() > 0.55) continue;
          if (site.sourceMode === 'stab' && this.stabHemo.isTimelineActive(site.woundId)) continue;

          Vector3.TransformCoordinatesToRef(site.worldOriginLocal, bodyWorldMat, this.scratchDropOrigin);
          Vector3.TransformNormalToRef(site.normalLocal, bodyWorldMat, this.scratchDropNorm);
          this.scratchDropNorm.normalize();
          this.scratchDropOrigin.addInPlaceFromFloats(
            this.scratchDropNorm.x * 0.008,
            this.scratchDropNorm.y * 0.008,
            this.scratchDropNorm.z * 0.008
          );
          this.scratchDropNorm.y += 0.25;
          this.scratchDropNorm.normalize();

          const surgeScale = site.withdrawalSurgeRemainingSec > 0 ? 1.65 : 1.0;
          const jetCount =
            this.graphicsMode === 'smooth'
              ? 2
              : site.withdrawalSurgeRemainingSec > 0 || (!site.isEmbedded && site.sourceMode === 'stab')
                ? 5
                : 3;
          const jetSpeed =
            (0.85 + 1.05 * bpFactor) * Math.min(1.45, tamponadeMult * 0.85) * surgeScale;
          if (site.sourceMode === 'stab' && this.stabHemo.hasWound(site.woundId)) {
            // Subtle pulsatile jet scaled by organ/vessel severity (velocity-stretched glossy droplets)
            const sev = this.stabHemo.getSeverity(site.woundId);
            this.stabHemo.spawnRealtime(
              this.scratchDropOrigin,
              this.scratchDropNorm,
              Math.max(1, Math.round(jetCount * (0.5 + 0.5 * sev))),
              0.16,
              jetSpeed * (0.45 + 0.35 * sev),
              true,
              0.0038,
              site.woundId
            );
          } else {
            this.spawnSpatterBurst(
              this.scratchDropOrigin,
              this.scratchDropNorm,
              jetCount,
              0.18,
              jetSpeed,
              true,
              0.0048
            );
          }
          emitted++;
        }
      }
    }

    // 4. Advance modular 5x GPU-instanced BloodVfxSystem (3-layer physics, surface splatter, drips & multi-lobe wet pools)
    this.groundPoolMesh.setEnabled(false);
    this.vfx.setReplayPoolT(this.replayPoolT);
    this.vfx.update(dt, currentVitals, hasVisibleWound);

    // 5. Smoothly expand fallen Upper-Torso Floor Blood Pool(s) (zero alloc)
    for (let i = this.expandingFloorPools.length - 1; i >= 0; i--) {
      const ep = this.expandingFloorPools[i];
      if (ep.mesh.isDisposed()) {
        this.expandingFloorPools.splice(i, 1);
        continue;
      }
      ep.currentScale = Math.min(ep.targetScale, ep.currentScale + dt * ep.growRate);
      ep.mesh.scaling.set(ep.currentScale, ep.currentScale, 1);
      if (ep.currentScale >= ep.targetScale - 0.001) {
        this.expandingFloorPools.splice(i, 1);
      }
    }
  }

  /** Clean session reset: disposes all dynamic wound streaks, droplets, cast-off spatters, and particle systems; restores skin pallor */
  clearAll(): void {
    this.vfx.clearAll();
    this.stabHemo.clearAll();
    for (const d of this.droplets) {
      d.mesh.material = null;
      d.mesh.dispose(false, false);
    }
    this.droplets.length = 0;

    for (const entry of this.activeParticleSystems) {
      this.disposeParticleSystemSafely(entry.ps);
    }
    this.activeParticleSystems.length = 0;

    for (const pool of this.severImpactPools) {
      if (!pool.isDisposed()) {
        pool.material = null;
        pool.dispose(false, false);
      }
    }
    this.severImpactPools.length = 0;
    this.expandingFloorPools.length = 0;

    for (const spatter of this.castOffSpatterMeshes) {
      if (!spatter.isDisposed()) {
        spatter.material = null;
        spatter.dispose(false, false);
      }
    }
    this.castOffSpatterMeshes.length = 0;

    for (const site of this.woundSites) this.disposeWoundSite(site);
    this.woundSites.length = 0;

    this.restoreOriginalSkinColors();

    this.latestShotNumber = 0;
    this.timeLapseMinutes = 0;
    this.replayPoolT = null;
    this.lastReplaySyncT = -1;
    this.heartPulseAccum = 0;
    this.groundPoolMesh.setEnabled(false);
  }

  /** Full teardown for scene disposal: frees owned meshes, cloth/hematoma materials, textures, and roots without disposing shared factory materials */
  dispose(): void {
    this.clearAll();
    this.vfx.dispose();
    this.stabHemo.dispose();
    this.cachedSkinMaterials.length = 0;
    if (!this.groundPoolMesh.isDisposed()) {
      this.groundPoolMesh.material = null;
      this.groundPoolMesh.dispose(false, false);
    }
    this.matClothStain.dispose(false, false);
    this.dropletTex.dispose();
    this.clothTex.dispose();
    if (!this.bodyBloodRoot.isDisposed()) this.bodyBloodRoot.dispose(false, false);
    if (!this.worldBloodRoot.isDisposed()) this.worldBloodRoot.dispose(false, false);
  }
}
