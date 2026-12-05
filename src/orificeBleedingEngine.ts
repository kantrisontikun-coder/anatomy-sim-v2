import {
  AbstractMesh,
  Color3,
  DynamicTexture,
  Matrix,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  PickingInfo,
  Quaternion,
  Ray,
  Scene,
  TransformNode,
  Vector3,
  VertexBuffer,
  VertexData,
} from '@babylonjs/core';
import type { SeverableZoneId } from './dismembermentEngine';
import type { SlashSimulationResult } from './scene/slashEngine';
import type { StabSimulationResult } from './scene/stabEngine';
import type {
  AnatomicalZoneId,
  CharacterId,
  GraphicsQualityMode,
  OrganId,
  ShotReport,
  SimulatorMode,
  SlowMoSpeed,
  VitalsSnapshot,
} from './types';
import { applyWetSurfaceOptics, getSharedBloodMaterials } from './bloodMaterialFactory';
import { isFleshHit } from './scene/meshClassifier';
import { BLOOD_PRESETS } from './scene/bloodPalette';
import { createSeededRng, seedFromString } from './scene/stabHemodynamics';
import { computeDecalAngleForSlit } from './scene/bladeBuilder';

// ============================================================================
// Public Types & Clinical Metadata
// ============================================================================

export type FacialOrificeId =
  | 'mouth_center'
  | 'mouth_left'
  | 'mouth_right'
  | 'nostril_left'
  | 'nostril_right'
  | 'ear_left'
  | 'ear_right'
  | 'eye_left'
  | 'eye_right';

export type OrificeBloodKind = 'frothy' | 'arterial' | 'venous_gi' | 'coagulopathic';

export type OrificeSyndromeId =
  | 'hemoptysis'
  | 'hematemesis'
  | 'epistaxis'
  | 'otorrhagia'
  | 'hemolacria'
  | 'atls_class4_coagulopathy';

export interface OrificeSyndromeSummary {
  readonly id: OrificeSyndromeId;
  readonly labelEn: string;
  readonly labelTh: string;
  readonly bloodKind: OrificeBloodKind;
  readonly severity01: number;
  readonly orifices: readonly FacialOrificeId[];
}

export interface OrificeChannelState {
  readonly id: FacialOrificeId;
  readonly active: boolean;
  readonly reveal01: number;
  readonly intensity01: number;
  readonly bloodKind: OrificeBloodKind;
}

export interface OrificeBleedingStateSnapshot {
  readonly bound: boolean;
  readonly headDetached: boolean;
  readonly atlsClass4Active: boolean;
  readonly atlsShockFactor: number;
  readonly activeEventCount: number;
  readonly syndromes: readonly OrificeSyndromeSummary[];
  readonly channels: readonly OrificeChannelState[];
}

// ============================================================================
// Constants & Tuning Parameters (1 scene unit = 1 m = 100 cm)
// ============================================================================

const ALL_ORIFICE_IDS: readonly FacialOrificeId[] = [
  'mouth_center',
  'mouth_left',
  'mouth_right',
  'nostril_left',
  'nostril_right',
  'ear_left',
  'ear_right',
  'eye_left',
  'eye_right',
];

const MOUTH_ORIFICES: ReadonlySet<FacialOrificeId> = new Set([
  'mouth_center',
  'mouth_left',
  'mouth_right',
]);

const GRAVITY_DOWN = new Vector3(0, -1, 0);

/** Fine facial contour tracing parameters (sub-centimeter scale for nose/lips/eyelids/ears) */
const FACE_SURFACE_LIFT = 0.0014; // 1.4 mm above skin prevents Z-fighting without visible gap
const FACE_PROBE_OFFSET = 0.014; // 1.4 cm outward probe start
const FACE_MAX_SNAP_DIST = 0.019; // 1.9 cm max jump so trails never teleport across nose/chin gaps
const FACE_TRACE_STEP = 0.0042; // 4.2 mm step resolution for crisp cheek/lip/chin curves

/** Slow-Mo time dilation multipliers for airborne droplets & pulsatile flow */
const SLOW_MO_TIME_SCALE: Readonly<Record<SlowMoSpeed, number>> = {
  normal: 1.0,
  slow: 0.30,
  ultra: 0.14,
};

/** Stab withdrawal surge timing (matches bloodSystem.ts / vitalsSimulator.ts) */
const STAB_WITHDRAWAL_SURGE_SEC = 2.5;
const MAX_LEDGER_EVENTS = 28;

const BLOOD_KIND_PRIORITY: Readonly<Record<OrificeBloodKind, number>> = {
  coagulopathic: 1,
  venous_gi: 2,
  arterial: 3,
  frothy: 4,
};

const SYNDROME_LABELS: Readonly<
  Record<OrificeSyndromeId, { readonly en: string; readonly th: string }>
> = {
  hemoptysis: {
    en: 'Hemoptysis (Frothy Pulmonary Bleed)',
    th: 'กระอักเลือดเป็นฟอง (Hemoptysis • ปอด/ทางเดินหายใจ)',
  },
  hematemesis: {
    en: 'Hematemesis (Upper GI Bleed)',
    th: 'อาเจียนเป็นเลือดคล้ำ (Hematemesis • ทางเดินอาหารส่วนต้น)',
  },
  epistaxis: {
    en: 'Epistaxis (Nasal Hemorrhage)',
    th: 'เลือดกำเดาไหล (Epistaxis)',
  },
  otorrhagia: {
    en: 'Otorrhagia (Basilar Skull / Ear Bleed)',
    th: 'เลือดออกหู (Otorrhagia • ฐานกะโหลกร้าว/แรงดันสมอง)',
  },
  hemolacria: {
    en: 'Hemolacria (Orbital / Conjunctival Bleed)',
    th: 'เลือดออกตา (Hemolacria • เบ้าตา/เยื่อบุตา)',
  },
  atls_class4_coagulopathy: {
    en: 'ATLS Class IV Coagulopathic Orifice Oozing',
    th: 'เลือดซึมจากทวารใบหน้า (ATLS Class IV • ภาวะช็อกรุนแรง/แข็งตัวผิดปกติ)',
  },
};

// ============================================================================
// Internal Data Structures
// ============================================================================

interface TracedFacePath {
  readonly pointsWorld: Vector3[];
  readonly normalsWorld: Vector3[];
  readonly overhangWorld: Vector3 | null;
  readonly overhangNormalWorld: Vector3 | null;
}

interface OrificeRibbonVisual {
  readonly mesh: Mesh;
  readonly segmentCount: number;
  readonly indicesPerSeg: number;
  readonly startProgress: number;
  readonly endProgress: number;
}

interface OrificeAnchorRig {
  readonly id: FacialOrificeId;
  readonly root: TransformNode;
  readonly anchorLocal: Vector3;
  readonly normalLocal: Vector3;
  readonly poolDisc: Mesh;
  readonly poolMaxScale: number;
  readonly frothDisc: Mesh | null;
  readonly frothMaxScale: number;
  readonly primaryRibbon: OrificeRibbonVisual | null;
  readonly satelliteRibbon: OrificeRibbonVisual | null;
  readonly overhangLocal: Vector3 | null;
  readonly overhangTriggerProgress: number;
  dripTimerSec: number;
  lastAppliedReveal: number;
  lastAppliedKind: OrificeBloodKind;
  lastAppliedIntensity: number;
}

interface OrificeContribution {
  readonly intensity: number; // 0..1
  readonly bloodKind: OrificeBloodKind;
}

interface PendingOrificeBurst {
  readonly orifices: readonly FacialOrificeId[];
  readonly bloodKind: OrificeBloodKind;
  readonly count: number;
  readonly speedBase: number;
  readonly spreadRad: number;
  fired: boolean;
}

interface OrificeTraumaEvent {
  readonly id: string;
  readonly mode: SimulatorMode;
  readonly appearAtU: number;
  fullRevealU: number;
  isLatestInMode: boolean;
  isEmbedded: boolean;
  withdrawalSurgeRemainingSec: number;
  liveGrowthProgress: number; // 0..1 organic post-impact elongation
  readonly contributions: Partial<Record<FacialOrificeId, OrificeContribution>>;
  readonly syndromes: readonly OrificeSyndromeId[];
  readonly pendingBurst: PendingOrificeBurst | null;
}

interface AirborneOrificeDroplet {
  readonly mesh: Mesh;
  readonly sourceEventId: string | null;
  readonly velocity: Vector3;
  age: number;
  readonly lifetime: number;
  readonly gravity: number;
  readonly baseRadius: number;
  /** Pre-raycast landing on the outer chest/clothing shell (stab hemoptysis); null = free fall */
  readonly impact: DropletSurfaceImpact | null;
}

interface DropletSurfaceImpact {
  readonly age: number;
  readonly point: Vector3;
  readonly normal: Vector3;
  /** Unit in-surface direction of travel at impact (stain elongation axis) */
  readonly tangent: Vector3;
  readonly tangentialSpeed: number;
  readonly isCloth: boolean;
  /** Outer body / clothing mesh actually struck (CreateDecal target) */
  readonly mesh: AbstractMesh;
}

/** Surface-hugging gravity trickle running down the chest / dress from a heavy mouth-drop stain */
interface MouthStainTrickle {
  readonly mesh: Mesh;
  /** Cumulative arc length (m) at the END of each ribbon segment */
  readonly cumLen: readonly number[];
  readonly indicesPerSeg: number;
  /** Arc length the trickle is still flowing toward (grows when more drops feed the same stain) */
  targetLen: number;
  shownLen: number;
}

interface MouthBloodStain {
  /** CreateDecal mesh (child of the struck mesh) or flush-disc fallback instance (child of subjectRig) */
  readonly mesh: AbstractMesh;
  readonly sourceEventId: string | null;
  readonly isCloth: boolean;
  /** Impact point in subjectRig space (used to merge repeated drips onto the same spot) */
  readonly localPoint: Vector3;
  readonly worldPoint: Vector3;
  readonly worldNormal: Vector3;
  readonly seed: number;
  feedCount: number;
  trickle: MouthStainTrickle | null;
}

/** Max mouth-droplet surface stains alive at once (FIFO) */
const MAX_MOUTH_STAINS_HIGH = 28;
const MAX_MOUTH_STAINS_SMOOTH = 14;
/** Max chest/dress gravity trickles alive at once */
const MAX_MOUTH_TRICKLES_HIGH = 12;
const MAX_MOUTH_TRICKLES_SMOOTH = 6;
/** Ignore surface hits in the first 1.2 cm of flight (lips / chin at the emission point) */
const STAIN_MIN_TRAVEL = 0.012;
const STAIN_SURFACE_LIFT = 0.0009;
/** A new drop landing this close to an existing stain feeds it (longer trickle) instead of a new decal */
const STAIN_MERGE_RADIUS = 0.013;
/** Real gravity for colliding mouth / chin drops (m/s^2; time-dilated by Slow-Mo like every droplet) */
const MOUTH_DROP_GRAVITY = 9.81;
/** Render order above gun cloth soak (230-234) and stab decals (200-220) */
const MOUTH_TRICKLE_ALPHA_INDEX = 236;
const MOUTH_STAIN_ALPHA_INDEX = 238;
/** Surface walk for trickles: step length, max arc length, ray offset along the normal */
const TRICKLE_STEP = 0.0075;
const TRICKLE_MAX_LEN = 0.13;
const TRICKLE_PROBE_OFFSET = 0.014;
/** Meshes that must never catch mouth blood (hair, floating ribbons / pendants, eyes, mouth interior) */
const NON_CATCH_NAME_RE =
  /hair|piaodai|ribbon|pendant|tassel|alpha band|band\b|star|horn|eye|lash|brow|teeth|tooth|tongue|outline|shadow/i;

function createStainSplatTexture(scene: Scene): DynamicTexture {
  // Irregular wet impact splat; elongation / leading lobes point along +U (canvas +x) = direction of travel
  const size = 128;
  const tex = new DynamicTexture('tex_mouth_blood_stain_splat', { width: size, height: size }, scene, true);
  const ctx = tex.getContext() as CanvasRenderingContext2D;
  ctx.clearRect(0, 0, size, size);
  const rng = createSeededRng(0x5a1a7);
  const blob = (cx: number, cy: number, r: number, a: number) => {
    const g = ctx.createRadialGradient(cx, cy, r * 0.12, cx, cy, r);
    g.addColorStop(0, `rgba(255,255,255,${a})`);
    g.addColorStop(0.7, `rgba(255,255,255,${a * 0.93})`);
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
  };
  // Lobed core (irregular rim)
  blob(58, 64, 30, 1);
  for (let i = 0; i < 9; i++) {
    const a = (i / 9) * Math.PI * 2 + rng() * 0.5;
    const d = 18 + rng() * 9;
    blob(58 + Math.cos(a) * d, 64 + Math.sin(a) * d * 0.85, 9 + rng() * 8, 0.9);
  }
  // Leading tongue + satellite micro-drops along travel (+x)
  blob(86, 63, 13, 0.95);
  blob(102, 65, 7, 0.9);
  blob(114, 61, 4, 0.85);
  blob(119, 70, 2.6, 0.8);
  for (let i = 0; i < 5; i++) {
    const a = (rng() - 0.5) * 1.6;
    const d = 40 + rng() * 18;
    blob(58 + Math.cos(a) * d, 64 + Math.sin(a) * d, 1.6 + rng() * 2.2, 0.8);
  }
  tex.hasAlpha = true;
  tex.update(false);
  return tex;
}

interface ModeReplayState {
  progress: number;
  playing: boolean;
  speed: SlowMoSpeed;
}

interface FaceAnchorSpec {
  readonly id: FacialOrificeId;
  readonly worldPos: Vector3;
  readonly worldNormal: Vector3;
  readonly baseWidthWorld: number;
  readonly poolMaxScale: number;
  readonly maxSteps: number;
  readonly meanderBias: number;
  readonly seed: number;
  readonly buildSatellite: boolean;
}

// ============================================================================
// Pure Utility Helpers
// ============================================================================

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function isFiniteVec(v: Vector3 | null | undefined): v is Vector3 {
  return (
    v !== null &&
    v !== undefined &&
    Number.isFinite(v.x) &&
    Number.isFinite(v.y) &&
    Number.isFinite(v.z)
  );
}

/**
 * Interleaves DOUBLESIDE ribbon triangle indices per longitudinal segment so
 * `subMeshes[0].indexCount = revealedSegs * indicesPerSeg` smoothly reveals
 * both front & back faces with zero per-frame raycasts or geometry rebuilds.
 */
function interleaveDoubleSideIndices(mesh: Mesh, segmentCount: number): number {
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
 * Cached 64x64 aerated pinkish-white micro-bubble froth texture (<= 256x256)
 * used over the lips/mouth during pulmonary hemoptysis to distinguish frothy
 * oxygenated airway blood from dark venous GI hematemesis.
 */
function createFrothyHemoptysisTexture(scene: Scene): DynamicTexture {
  const tex = new DynamicTexture('tex_orifice_froth_foam', { width: 64, height: 64 }, scene, true);
  tex.hasAlpha = true;
  const ctx = tex.getContext() as unknown as CanvasRenderingContext2D;
  ctx.clearRect(0, 0, 64, 64);

  const base = ctx.createRadialGradient(32, 32, 4, 32, 32, 28);
  base.addColorStop(0.0, 'rgba(245, 170, 178, 0.72)');
  base.addColorStop(0.65, 'rgba(232, 132, 142, 0.48)');
  base.addColorStop(1.0, 'rgba(118, 8, 12, 0.0)');
  ctx.fillStyle = base;
  ctx.beginPath();
  ctx.arc(32, 32, 28, 0, Math.PI * 2);
  ctx.fill();

  // Aerated micro-bubbles
  const bubbles: readonly [number, number, number][] = [
    [24, 24, 4.2],
    [38, 22, 3.6],
    [32, 34, 4.8],
    [20, 36, 3.0],
    [43, 35, 3.4],
    [29, 44, 2.8],
    [37, 43, 2.5],
    [28, 28, 2.2],
    [41, 28, 2.0],
    [22, 30, 2.1],
    [34, 26, 2.4],
    [16, 32, 2.0],
    [47, 31, 1.8],
  ];
  for (const [bx, by, br] of bubbles) {
    const bg = ctx.createRadialGradient(bx - br * 0.25, by - br * 0.25, 0.4, bx, by, br);
    bg.addColorStop(0.0, 'rgba(255, 244, 246, 0.95)');
    bg.addColorStop(0.6, 'rgba(255, 210, 216, 0.72)');
    bg.addColorStop(1.0, 'rgba(118, 8, 12, 0.0)');
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.arc(bx, by, br, 0, Math.PI * 2);
    ctx.fill();
  }

  tex.update();
  return tex;
}

function addOrificeContrib(
  map: Partial<Record<FacialOrificeId, OrificeContribution>>,
  id: FacialOrificeId,
  intensity: number,
  bloodKind: OrificeBloodKind
): void {
  const clamped = clamp01(intensity);
  if (clamped <= 0.01) return;
  const existing = map[id];
  if (!existing) {
    map[id] = { intensity: clamped, bloodKind };
    return;
  }
  const nextIntensity = Math.min(1, Math.max(existing.intensity, clamped) + Math.min(existing.intensity, clamped) * 0.2);
  const nextKind =
    BLOOD_KIND_PRIORITY[bloodKind] > BLOOD_KIND_PRIORITY[existing.bloodKind] && clamped >= existing.intensity * 0.65
      ? bloodKind
      : existing.bloodKind;
  map[id] = { intensity: nextIntensity, bloodKind: nextKind };
}

/** Dental arch + nasal cartilage bounds from real 3D anatomy meshes (Z-Anatomy naming/materials). */
function resolveFacialAnatomyLandmarks(
  anatomyMeshes: readonly AbstractMesh[],
  getBounds: (m: AbstractMesh) => { min: Vector3; max: Vector3 }
): { teeth: { min: Vector3; max: Vector3 } | null; nose: { min: Vector3; max: Vector3 } | null } {
  const FRONT_TOOTH_RE = /incisor|canine/i;
  const NOSE_RE = /alar_cartilage|alar cartilage|nasal_cartilage|septal_cartilage/i;
  const union = (list: AbstractMesh[]) => {
    if (list.length === 0) return null;
    const min = new Vector3(Infinity, Infinity, Infinity);
    const max = new Vector3(-Infinity, -Infinity, -Infinity);
    for (const m of list) {
      m.computeWorldMatrix(true);
      m.refreshBoundingInfo(false, false);
      const b = getBounds(m);
      min.minimizeInPlace(b.min);
      max.maximizeInPlace(b.max);
    }
    return Number.isFinite(min.x) && Number.isFinite(max.x) ? { min, max } : null;
  };
  const live = anatomyMeshes.filter((m) => !m.isDisposed() && m.getTotalVertices() > 0);
  const nameOf = (m: AbstractMesh) => `${m.name} ${m.parent?.name ?? ''}`;
  let teethList = live.filter((m) => FRONT_TOOTH_RE.test(nameOf(m)));
  if (teethList.length === 0) {
    // Unnamed dentition (e.g. Chisa `Organ_Object_80` with material "Teeth"): use small tooth meshes only
    teethList = live.filter((m) => {
      if (!/^teeth/i.test((m.material?.name ?? '').trim())) return false;
      const b = getBounds(m);
      return b.max.y - b.min.y < 0.08 && b.max.x - b.min.x < 0.09;
    });
  }
  const noseList = live.filter((m) => NOSE_RE.test(nameOf(m)));
  return { teeth: union(teethList), nose: union(noseList) };
}

function isExcludedFacialSubMesh(mesh: AbstractMesh): boolean {
  const matName = ((mesh.metadata?.materialName as string | undefined) ?? mesh.material?.name ?? '').toLowerCase();
  const nodeName = mesh.name.toLowerCase();
  const combined = `${matName} ${nodeName}`;
  return (
    combined.includes('eye') ||
    combined.includes('lash') ||
    combined.includes('brow') ||
    combined.includes('mouthin') ||
    combined.includes('mouthtooth') ||
    combined.includes('noseline') ||
    combined.includes('facial') ||
    combined.includes('hair') ||
    combined.includes('cloth') ||
    combined.includes('glass') ||
    combined.includes('star') ||
    combined.includes('bag') ||
    combined.includes('belt') ||
    combined.includes('shoe') ||
    combined.includes('glove') ||
    combined.includes('pants') ||
    matName === 'material'
  );
}

// ============================================================================
// Standalone Slow-Mo-Synchronized Facial Orifice Bleeding Engine
// ============================================================================

/**
 * Standalone, Slow-Mo-Synchronized 3D Facial Orifice Bleeding Engine.
 *
 * Models clinically accurate facial orifice hemorrhage across all 4 trauma pathways:
 *  1. Firearm (`ShotReport`): Ballistic cavitation, basilar skull fracture otorrhagia/epistaxis/hemolacria,
 *     pulmonary frothy hemoptysis, upper-GI hematemesis — synced to exact projectile organ-hit progress `u`.
 *  2. Stab (`StabSimulationResult`): Penetrating airway/lung/GI/cranial/neck orifice bleeding with
 *     Tamponade (1.0x embedded) vs Withdrawal Surge (1.8x + fresh gush) & Slow-Mo scrub sync.
 *  3. Slash (`SlashSimulationResult` + `SeverableZoneId`): Deep cervical/thoracic/abdominal/facial
 *     incised & chop hemorrhage + automatic head-detachment guard on `neck_head` / `torso_waist` severing.
 *  4. ATLS Shock Class IV (`VitalsSnapshot.atlsClass === 4`): Reversible Trauma-Induced Coagulopathy
 *     (TIC/DIC) & terminal agonal mucosal oozing from mouth corners, nostrils, and conjunctivae.
 *
 * Mobile WebGL & Performance Safety:
 *  - Fixed 9-orifice visual rig pre-traced ONCE on `bindCharacter()` -> ZERO per-frame raycasts,
 *    ZERO ribbon Z-fighting across unlimited cumulative wounds, ZERO extra `ParticleSystem` instances.
 *  - Cached procedural textures <= 64x128 NEVER disposed on `reset()`.
 *  - All meshes marked `isPickable = false` and `metadata = { isBloodVisual: true, isOrificeBloodVisual: true }`.
 */
export class OrificeBleedingEngine {
  private readonly scene: Scene;
  private readonly subjectRig: TransformNode;
  private readonly bodyRoot: TransformNode;
  private readonly worldRoot: TransformNode;

  // Cached procedural froth texture (created once, <= 64x64, NEVER disposed on reset)
  private readonly frothTex: DynamicTexture;

  // Shared PBR wet-blood materials from bloodMaterialFactory (owned by scene bundle; NEVER disposed here)
  private readonly matStreakFrothy: PBRMaterial;
  private readonly matStreakArterial: PBRMaterial;
  private readonly matStreakVenousGi: PBRMaterial;
  private readonly matStreakCoagulopathic: PBRMaterial;

  private readonly matPoolFrothy: PBRMaterial;
  private readonly matPoolArterial: PBRMaterial;
  private readonly matPoolVenousGi: PBRMaterial;
  private readonly matPoolCoagulopathic: PBRMaterial;
  private readonly matFrothOverlay: PBRMaterial;
  private readonly matHeadFloorPool: PBRMaterial;

  private readonly matDropFrothy: PBRMaterial;
  private readonly matDropArterial: PBRMaterial;
  private readonly matDropVenousGi: PBRMaterial;
  private readonly matDropCoagulopathic: PBRMaterial;

  // Character-bound 9-orifice visual rigs + pre-traced lateral cheek trickles (rebuilt only on bindCharacter)
  private readonly orificeRigs = new Map<FacialOrificeId, OrificeAnchorRig>();
  private readonly facialTraceMeshes = new Set<AbstractMesh>();
  /** Outer flesh + clothing shell meshes that catch falling mouth droplets (stab hemoptysis) */
  private readonly surfaceCatchMeshes = new Set<AbstractMesh>();
  private readonly surfaceCatchPredicate = (m: AbstractMesh): boolean =>
    this.surfaceCatchMeshes.has(m) &&
    m.isEnabled() &&
    m.isVisible &&
    !(m.metadata as { userHidden?: boolean } | null)?.userHidden;
  private readonly stainTex: DynamicTexture;
  private readonly matStainSkin: PBRMaterial;
  private readonly matStainCloth: PBRMaterial;
  private readonly stainBaseSkin: Mesh;
  private readonly stainBaseCloth: Mesh;
  private readonly mouthStains: MouthBloodStain[] = [];
  private readonly matTrickleSkin: PBRMaterial;
  private readonly matTrickleCloth: PBRMaterial;
  private stainSeq = 0;
  private chinDripSeq = 0;
  private shellAlphaSkin = 1;
  private shellAlphaCloth = 1;
  private readonly scratchStainQuat = new Quaternion();
  private cheekTrickleLeft: OrificeRibbonVisual | null = null;
  private cheekTrickleRight: OrificeRibbonVisual | null = null;
  private characterBounds: { min: Vector3; max: Vector3; size: Vector3 } | null = null;
  private bound = false;

  // Event ledger & airborne droplets
  private readonly events: OrificeTraumaEvent[] = [];
  private readonly droplets: AirborneOrificeDroplet[] = [];
  private eventSeq = 0;

  // Replay & physiological state
  private activeReplayMode: SimulatorMode = 'firearm';
  private readonly modeReplayState: Record<SimulatorMode, ModeReplayState> = {
    firearm: { progress: 1, playing: false, speed: 'slow' },
    stab: { progress: 1, playing: false, speed: 'ultra' },
    slash: { progress: 1, playing: false, speed: 'ultra' },
  };
  private timeLapseMinutes = 0;
  private graphicsMode: GraphicsQualityMode = 'high';
  private headDetached = false;
  private attachedSeveredNode: TransformNode | null = null;
  private attachedSeverZone: SeverableZoneId | null = null;
  private stopStandingVerticalDrips = false;
  private severedPartLanded = false;
  private severedLandedSettled = false;
  private fallenCheekSide: 'left' | 'right' = 'right';
  private fallenCheekProgress = 0;
  private headSideFloorPool: Mesh | null = null;
  private headSidePoolScale = 0;
  private bisectionEventId: string | null = null;
  private prevMouthWorldY = 0;
  private settleStableSec = 0;

  private currentShockFactor = 0;
  private atlsClass4Active = false;
  private pulseClockSec = 0;

  // Scratch vectors & matrices (ZERO per-frame heap allocations in update loop)
  private readonly scratchWorldPos = Vector3.Zero();
  private readonly scratchWorldNorm = Vector3.Zero();
  private readonly scratchDir = Vector3.Zero();
  private readonly scratchU = Vector3.Zero();
  private readonly scratchV = Vector3.Zero();
  private readonly scratchRefUp = new Vector3(0, 1, 0);
  private readonly scratchRefRight = new Vector3(1, 0, 0);
  private readonly scratchInvMat = new Matrix();
  private readonly scratchLocalDown = Vector3.Zero();
  private readonly scratchSideWorld = Vector3.Zero();

  // Cached latest per-orifice evaluation for O(1) snapshot inspection
  private readonly channelReveal = new Map<FacialOrificeId, number>();
  private readonly channelIntensity = new Map<FacialOrificeId, number>();
  private readonly channelKind = new Map<FacialOrificeId, OrificeBloodKind>();

  constructor(scene: Scene, subjectRig: TransformNode) {
    this.scene = scene;
    this.subjectRig = subjectRig;

    // Body-attached facial blood follows subjectRig (and re-parents to severedUpperNode/severedHeadNode on sever)
    this.bodyRoot = new TransformNode('orifice_bleeding_body_root', scene);
    this.bodyRoot.parent = subjectRig;

    // World-space falling chin drips, frothy cough droplets, and fallen head-side blood pool
    this.worldRoot = new TransformNode('orifice_bleeding_world_root', scene);

    this.frothTex = createFrothyHemoptysisTexture(scene);
    const bloodMats = getSharedBloodMaterials(scene);

    // Volumetric 3D mouth/nose/ear/eye trails & drips use shared opaque arterial/venous PBR presets
    this.matStreakFrothy = bloodMats.arterialOpaqueMat;
    this.matStreakArterial = bloodMats.arterialOpaqueMat;
    this.matStreakVenousGi = bloodMats.venousOpaqueMat;
    this.matStreakCoagulopathic = bloodMats.venousOpaqueMat;

    // Orifice meniscus wells & fallen head-side floor pool use shared Beer-Lambert pooledAlphaMat
    this.matPoolFrothy = bloodMats.pooledAlphaMat;
    this.matPoolArterial = bloodMats.pooledAlphaMat;
    this.matPoolVenousGi = bloodMats.pooledAlphaMat;
    this.matPoolCoagulopathic = bloodMats.pooledAlphaMat;
    this.matHeadFloorPool = bloodMats.pooledAlphaMat;

    // Droplet sphere materials use shared opaque arterial/venous presets
    this.matDropFrothy = bloodMats.arterialOpaqueMat;
    this.matDropArterial = bloodMats.arterialOpaqueMat;
    this.matDropVenousGi = bloodMats.venousOpaqueMat;
    this.matDropCoagulopathic = bloodMats.venousOpaqueMat;

    // Frothy hemoptysis oral micro-bubble foam overlay (owned by this engine)
    this.matFrothOverlay = new PBRMaterial('mat_orifice_froth_overlay', scene);
    this.matFrothOverlay.albedoTexture = this.frothTex;
    this.matFrothOverlay.useAlphaFromAlbedoTexture = true;
    this.matFrothOverlay.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
    this.matFrothOverlay.albedoColor = Color3.White();
    applyWetSurfaceOptics(this.matFrothOverlay, scene, {
      roughness: 0.16,
      clearCoatIntensity: 0.85,
      clearCoatRoughness: 0.06,
    });
    this.matFrothOverlay.backFaceCulling = false;
    this.matFrothOverlay.forceDepthWrite = false;
    this.matFrothOverlay.zOffset = -5.4;

    for (const id of ALL_ORIFICE_IDS) {
      this.channelReveal.set(id, 0);
      this.channelIntensity.set(id, 0);
      this.channelKind.set(id, 'arterial');
    }

    // Small glossy wet blood stains where falling mouth droplets land on the chest skin / clothing.
    // GPU instances of one disc per material (skin vs cloth alpha follow X-Ray shell opacity separately).
    this.stainTex = createStainSplatTexture(scene);
    const makeStainMat = (name: string): PBRMaterial => {
      const m = new PBRMaterial(name, scene);
      m.albedoTexture = this.stainTex;
      m.useAlphaFromAlbedoTexture = true;
      m.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
      applyWetSurfaceOptics(m, scene, {
        hexColor: BLOOD_PRESETS.freshFlow.hex,
        roughness: 0.12,
        clearCoatIntensity: 1.0,
        clearCoatRoughness: 0.035,
      });
      m.alpha = 0.95;
      m.backFaceCulling = false;
      m.disableDepthWrite = true;
      // Decal layer hierarchy: bruise (-2) < wound slit (-4) < blood stain/trail (-6)
      m.zOffset = -6;
      return m;
    };
    this.matStainSkin = makeStainMat('mat_mouth_blood_stain_skin');
    this.matStainCloth = makeStainMat('mat_mouth_blood_stain_cloth');
    const makeStainBase = (name: string, mat: PBRMaterial): Mesh => {
      const disc = MeshBuilder.CreateDisc(name, { radius: 1, tessellation: 10 }, scene);
      disc.material = mat;
      disc.isPickable = false;
      disc.isVisible = false;
      disc.parent = subjectRig;
      disc.metadata = { isBloodVisual: true, isOrificeBloodVisual: true };
      return disc;
    };
    this.stainBaseSkin = makeStainBase('mouth_stain_src_skin', this.matStainSkin);
    this.stainBaseCloth = makeStainBase('mouth_stain_src_cloth', this.matStainCloth);

    // Glossy surface-hugging trickles running down the chest / dress from heavy mouth-drop stains
    const makeTrickleMat = (name: string, hex: string): PBRMaterial => {
      const m = new PBRMaterial(name, scene);
      m.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
      applyWetSurfaceOptics(m, scene, {
        hexColor: hex,
        roughness: 0.1,
        clearCoatIntensity: 1.0,
        clearCoatRoughness: 0.03,
      });
      m.alpha = 0.93;
      m.backFaceCulling = false;
      m.disableDepthWrite = true;
      m.zOffset = -6;
      return m;
    };
    this.matTrickleSkin = makeTrickleMat('mat_mouth_blood_trickle_skin', BLOOD_PRESETS.freshFlow.hex);
    this.matTrickleCloth = makeTrickleMat('mat_mouth_blood_trickle_cloth', BLOOD_PRESETS.clothSoak.hex);
  }

  /** X-Ray sync: stains on skin / clothing fade exactly like the outer shell they sit on. */
  setOuterShellAlpha(skinAlpha: number, clothAlpha: number): void {
    this.shellAlphaSkin = Math.max(0, Math.min(1, skinAlpha));
    this.shellAlphaCloth = Math.max(0, Math.min(1, clothAlpha));
    this.matStainSkin.alpha = 0.95 * this.shellAlphaSkin;
    this.matStainCloth.alpha = 0.95 * this.shellAlphaCloth;
    this.matTrickleSkin.alpha = 0.93 * this.shellAlphaSkin;
    this.matTrickleCloth.alpha = 0.93 * this.shellAlphaCloth;
  }

  // ==========================================================================
  // Character Binding & Sub-Millimeter Facial Landmark Detection
  // ==========================================================================

  /**
   * Discovers all 9 facial orifice anchors on the active character model, snaps
   * them flush to the 3D face mesh via one-time raycasts, and pre-computes
   * surface-hugging cheek/philtrum/chin/neck trickle ribbons (ZERO per-frame raycasts).
   */
  bindCharacter(
    meshes: readonly AbstractMesh[],
    worldBounds: { min: Vector3; max: Vector3; size: Vector3 },
    _characterId?: CharacterId,
    anatomyMeshes: readonly AbstractMesh[] = []
  ): void {
    this.disposeOrificeRigs();
    this.facialTraceMeshes.clear();
    this.surfaceCatchMeshes.clear();
    this.clearMouthStains();
    // Outermost visible body skin AND clothing torsos (e.g. Qingxiao `UNKNOWN_Up`) catch mouth blood;
    // hair, floating ribbons / pendants, eyes, mouth interior, organs and VFX never do.
    for (const m of meshes) {
      const meta = (m.metadata ?? {}) as {
        meshClass?: string;
        category?: string;
        isCharacterMesh?: boolean;
        isBloodVisual?: boolean;
        isWoundDecal?: boolean;
        materialName?: string;
      };
      if (!meta.isCharacterMesh || meta.isBloodVisual || meta.isWoundDecal || meta.category === 'hair') continue;
      if (meta.meshClass !== 'flesh' && meta.meshClass !== 'mixed' && meta.meshClass !== 'clothing') continue;
      if (m.getTotalVertices() <= 0) continue;
      const names = `${m.name} ${meta.materialName ?? ''} ${m.material?.name ?? ''}`;
      if (NON_CATCH_NAME_RE.test(names) && !/unknown_up/i.test(names)) continue;
      this.surfaceCatchMeshes.add(m);
    }
    this.characterBounds = {
      min: worldBounds.min.clone(),
      max: worldBounds.max.clone(),
      size: worldBounds.size.clone(),
    };

    // Helper: on shared-VertexBuffer MMD GLBs (e.g. lynae.glb), getBoundingInfo().boundingBox
    // spans the entire 1.62m body for every primitive. Compute true per-primitive indexed world bounds
    // when a face/eye/nose/mouth mesh's raw AABB height exceeds 0.36m.
    const boundsCache = new Map<AbstractMesh, { min: Vector3; max: Vector3 }>();
    const getPrimitiveBounds = (m: AbstractMesh): { min: Vector3; max: Vector3 } => {
      const cached = boundsCache.get(m);
      if (cached) return cached;
      const bb = m.getBoundingInfo().boundingBox;
      const rawH = bb.maximumWorld.y - bb.minimumWorld.y;
      if (rawH <= 0.36) {
        const res = { min: bb.minimumWorld.clone(), max: bb.maximumWorld.clone() };
        boundsCache.set(m, res);
        return res;
      }
      const positions = m.getVerticesData(VertexBuffer.PositionKind);
      const indices = m.getIndices();
      if (positions && indices && indices.length > 0) {
        const worldMat = m.getWorldMatrix();
        const mn = new Vector3(Infinity, Infinity, Infinity);
        const mx = new Vector3(-Infinity, -Infinity, -Infinity);
        const tmpLocal = Vector3.Zero();
        const tmpWorld = Vector3.Zero();
        const maxVertIdx = Math.floor(positions.length / 3);
        for (let i = 0; i < indices.length; i++) {
          const vi = indices[i];
          if (vi < 0 || vi >= maxVertIdx) continue;
          const base = vi * 3;
          tmpLocal.set(positions[base], positions[base + 1], positions[base + 2]);
          Vector3.TransformCoordinatesToRef(tmpLocal, worldMat, tmpWorld);
          if (tmpWorld.x < mn.x) mn.x = tmpWorld.x;
          if (tmpWorld.y < mn.y) mn.y = tmpWorld.y;
          if (tmpWorld.z < mn.z) mn.z = tmpWorld.z;
          if (tmpWorld.x > mx.x) mx.x = tmpWorld.x;
          if (tmpWorld.y > mx.y) mx.y = tmpWorld.y;
          if (tmpWorld.z > mx.z) mx.z = tmpWorld.z;
        }
        if (Number.isFinite(mn.x) && Number.isFinite(mx.x)) {
          const res = { min: mn, max: mx };
          boundsCache.set(m, res);
          return res;
        }
      }
      const fallback = { min: bb.minimumWorld.clone(), max: bb.maximumWorld.clone() };
      boundsCache.set(m, fallback);
      return fallback;
    };

    // 1. Identify outer facial + upper-body skin meshes (strictly excluding eyes/lashes/mouth-interior/hair/cloth)
    let primaryFaceMesh: AbstractMesh | null = null;
    let bestFaceScore = -1;

    const eyeMeshes: AbstractMesh[] = [];
    const noseMeshes: AbstractMesh[] = [];
    const mouthMeshes: AbstractMesh[] = [];

    for (const m of meshes) {
      if (m.isDisposed() || m.getTotalVertices() <= 0) continue;
      m.computeWorldMatrix(true);
      m.refreshBoundingInfo(false, false);

      const meta = (m.metadata && typeof m.metadata === 'object' ? m.metadata : {}) as {
        category?: string;
        surfaceType?: string;
        isCharacterBody?: boolean;
        materialName?: string;
        meshClass?: string;
      };
      const matLow = (meta.materialName ?? m.material?.name ?? '').toLowerCase();

      if (matLow.includes('eye') && !matLow.includes('brow') && !matLow.includes('lash')) {
        eyeMeshes.push(m);
      } else if (matLow.includes('noseline') || matLow.includes('nose')) {
        noseMeshes.push(m);
      } else if (matLow.includes('mouthtooth') || matLow.includes('mouthin') || matLow.includes('mouth')) {
        mouthMeshes.push(m);
      }

      if (meta.isCharacterBody && !isExcludedFacialSubMesh(m)) {
        // Any pure-flesh mesh living in the head region (top ~22% of the body) also qualifies, so
        // GLBs without semantic face material names (e.g. Zhezhi `char_zhezhi_04`) bind automatically.
        const bbW = m.getBoundingInfo().boundingBox;
        const isHeadRegionFlesh =
          meta.meshClass === 'flesh' &&
          bbW.minimumWorld.y >= worldBounds.max.y - worldBounds.size.y * 0.22;
        const isFaceCandidate =
          meta.category === 'face' ||
          matLow === 'face' ||
          matLow.includes('face_nevus') ||
          isHeadRegionFlesh;
        const pb = isFaceCandidate
          ? getPrimitiveBounds(m)
          : {
              min: m.getBoundingInfo().boundingBox.minimumWorld,
              max: m.getBoundingInfo().boundingBox.maximumWorld,
            };
        const size = pb.max.subtract(pb.min);
        const vol = Math.max(0, size.x) * Math.max(0, size.y) * Math.max(0, size.z);

        // Candidate for primary face skin mesh (e.g. Face_Nevus on char1, Face on lynae)
        if (isFaceCandidate && size.y <= 0.36) {
          const score = vol * 10000 + (m.getIndices()?.length ?? m.getTotalVertices()) * 0.002;
          if (score > bestFaceScore) {
            bestFaceScore = score;
            primaryFaceMesh = m;
          }
          // Skip tiny inner-face patch meshes (< 6cm wide) from contour tracing
          if (size.x >= 0.06 && size.y >= 0.06) {
            this.facialTraceMeshes.add(m);
          }
        } else if (meta.surfaceType === 'skin' || pb.max.y >= worldBounds.max.y * 0.72) {
          this.facialTraceMeshes.add(m);
        }
      }
    }

    if (primaryFaceMesh) {
      this.facialTraceMeshes.add(primaryFaceMesh);
    }

    // 2. Measure face bounding box (with anatomical fallback if model lacks dedicated face mesh)
    let faceMin: Vector3;
    let faceMax: Vector3;
    if (primaryFaceMesh) {
      const pb = getPrimitiveBounds(primaryFaceMesh);
      faceMin = pb.min.clone();
      faceMax = pb.max.clone();
    } else {
      const h = Math.max(1.2, worldBounds.size.y);
      const cx = (worldBounds.min.x + worldBounds.max.x) * 0.5;
      const cz = (worldBounds.min.z + worldBounds.max.z) * 0.5;
      faceMin = new Vector3(cx - 0.078, worldBounds.max.y - h * 0.145, cz - 0.04);
      faceMax = new Vector3(cx + 0.078, worldBounds.max.y - h * 0.055, cz + 0.05);
    }

    const faceW = Math.max(0.11, faceMax.x - faceMin.x);
    const faceH = Math.max(0.11, faceMax.y - faceMin.y);
    const faceD = Math.max(0.06, faceMax.z - faceMin.z);
    const faceCenterX = (faceMin.x + faceMax.x) * 0.5;
    const faceFrontZ = faceMax.z;

    // 3. Detect exact nose tip via frontal midline raycast sweep (+Z -> -Z)
    let noseTipY = faceMin.y + faceH * 0.345;
    let noseTipZ = faceFrontZ;

    if (noseMeshes.length > 0) {
      let nMinY = Infinity;
      let nMaxY = -Infinity;
      let nMaxZ = -Infinity;
      for (const nm of noseMeshes) {
        const pb = getPrimitiveBounds(nm);
        if (pb.max.y - pb.min.y > 0.12) continue;
        nMinY = Math.min(nMinY, pb.min.y);
        nMaxY = Math.max(nMaxY, pb.max.y);
        nMaxZ = Math.max(nMaxZ, pb.max.z);
      }
      if (Number.isFinite(nMinY) && Number.isFinite(nMaxY)) {
        noseTipY = (nMinY + nMaxY) * 0.5;
        noseTipZ = nMaxZ;
      }
    } else if (primaryFaceMesh) {
      const sweepStartY = faceMin.y + faceH * 0.16;
      const sweepEndY = faceMin.y + faceH * 0.50;
      const samples = 24;
      let bestZ = -Infinity;
      let bestY = noseTipY;
      for (let i = 0; i <= samples; i++) {
        const sy = sweepStartY + (i / samples) * (sweepEndY - sweepStartY);
        const hit = this.pickFaceMeshSurface(
          new Vector3(faceCenterX, sy, faceFrontZ + 0.05),
          new Vector3(0, 0, -1),
          0.14,
          primaryFaceMesh
        );
        if (hit && hit.point.z > bestZ) {
          bestZ = hit.point.z;
          bestY = hit.point.y;
        }
      }
      if (Number.isFinite(bestZ)) {
        // Stylised faces barely protrude at the nose; keep the sweep result inside the
        // anthropometric nose band (24-38% of face height) or fall back to the proportional default.
        const rel = (bestY - faceMin.y) / faceH;
        if (rel >= 0.24 && rel <= 0.38) {
          noseTipY = bestY;
          noseTipZ = bestZ;
        }
      }
    }

    // 4. Detect exact eye lower-lid Y & horizontal offset from eye sub-meshes when available
    let eyeBottomY = faceMin.y + faceH * 0.435;
    let eyeOffsetX = faceW * 0.155;
    if (eyeMeshes.length > 0) {
      let eMinY = Infinity;
      let eMaxX = 0;
      for (const em of eyeMeshes) {
        const pb = getPrimitiveBounds(em);
        if (pb.max.y - pb.min.y > 0.12) continue;
        eMinY = Math.min(eMinY, pb.min.y);
        eMaxX = Math.max(eMaxX, Math.abs(pb.max.x - faceCenterX), Math.abs(pb.min.x - faceCenterX));
      }
      if (Number.isFinite(eMinY) && eMinY > faceMin.y && eMinY < faceMax.y) {
        eyeBottomY = eMinY - 0.0016;
      }
      if (eMaxX > 0.015 && eMaxX < faceW * 0.45) {
        // Place hemolacria tear origin at inner-to-mid lower lid margin where tears overflow
        eyeOffsetX = eMaxX * 0.56;
      }
    }

    // 5. Detect exact mouth opening Y & corner half-width from mouth sub-meshes when available
    let mouthY = Math.max(faceMin.y + faceH * 0.15, noseTipY - faceH * 0.155);
    let mouthCornerX = faceW * 0.092;
    if (mouthMeshes.length > 0) {
      let mMinY = Infinity;
      let mMaxY = -Infinity;
      let mHalfX = 0;
      for (const mm of mouthMeshes) {
        const pb = getPrimitiveBounds(mm);
        const w = pb.max.x - pb.min.x;
        // Prefer teeth/lips width over deep inner-cavity width
        if (w > 0.008 && w < 0.045) {
          mMinY = Math.min(mMinY, pb.min.y);
          mMaxY = Math.max(mMaxY, pb.max.y);
          mHalfX = Math.max(mHalfX, w * 0.5);
        }
      }
      if (Number.isFinite(mMinY) && Number.isFinite(mMaxY)) {
        const candY = (mMinY + mMaxY) * 0.5 - 0.0015;
        if (candY > faceMin.y + faceH * 0.10 && candY < noseTipY - faceH * 0.08) {
          mouthY = candY;
        }
      }
      if (mHalfX >= 0.008 && mHalfX <= 0.024) {
        mouthCornerX = Math.max(0.011, Math.min(0.017, mHalfX * 0.92));
      }
    }

    // 5b. Dynamic landmarks from the real 3D skull/jaw/teeth/nasal cartilage (any character)
    const anatomy = resolveFacialAnatomyLandmarks(anatomyMeshes, getPrimitiveBounds);
    let faceCenterXAdj = faceCenterX;
    if (anatomy.teeth) {
      const t = anatomy.teeth;
      const teethCx = (t.min.x + t.max.x) * 0.5;
      const teethCy = (t.min.y + t.max.y) * 0.5;
      // Accept only when the dentition sits in the lower third of the measured face (guards skulls
      // that do not match stylised face proportions, e.g. teeth at the anime eye line)
      const teethRel = (teethCy - faceMin.y) / faceH;
      const insideFace =
        teethCx > faceMin.x && teethCx < faceMax.x && teethRel >= 0.08 && teethRel <= 0.3;
      if (insideFace) {
        faceCenterXAdj = teethCx;
        if (mouthMeshes.length === 0) {
          mouthY = teethCy;
          const halfW = (t.max.x - t.min.x) * 0.5;
          mouthCornerX = Math.max(0.011, Math.min(0.017, halfW * 0.6));
        }
      }
    }
    if (anatomy.nose && noseMeshes.length === 0) {
      const n = anatomy.nose;
      const ny = (n.min.y + n.max.y) * 0.5;
      if (ny > mouthY && ny < faceMax.y) {
        noseTipY = ny;
        noseTipZ = Math.max(noseTipZ, n.max.z);
      }
    } else if (anatomy.teeth && noseMeshes.length === 0 && !primaryFaceMesh) {
      // No nose geometry at all: place the nose by head proportion above the dental arch
      noseTipY = mouthY + Math.max(0.012, (faceMax.y - mouthY) * 0.16);
    }
    if (noseTipY <= mouthY + 0.006) {
      noseTipY = mouthY + Math.max(0.012, faceH * 0.12);
    }

    const nostrilY = Math.max(mouthY + faceH * 0.06, noseTipY - faceH * 0.058);
    const nostrilOffsetX = Math.max(0.0055, Math.min(0.0085, faceW * 0.044));

    const earY = Math.min(faceMax.y - faceH * 0.22, noseTipY + faceH * 0.06);
    const earCandidateZs = [
      faceMin.z + faceD * 0.24,
      faceMin.z + faceD * 0.34,
      faceMin.z + faceD * 0.44,
    ];

    // 6. Snap every orifice anchor onto the actual 3D face mesh surface
    // Note Babylon left-handed space: +Z = front, +X = anatomical right, -X = anatomical left
    const snapFront = (
      x: number,
      y: number,
      fallbackZ: number,
      fallbackNormal: Vector3
    ): { pos: Vector3; norm: Vector3 } => {
      const hit = this.pickFaceMeshSurface(
        new Vector3(x, y, faceFrontZ + 0.055),
        new Vector3(0, 0, -1),
        0.16,
        primaryFaceMesh
      );
      if (hit) {
        return { pos: hit.point, norm: hit.normal };
      }
      return {
        pos: new Vector3(x, y, fallbackZ),
        norm: fallbackNormal.clone().normalize(),
      };
    };

    const snapEar = (sideSign: 1 | -1): { pos: Vector3; norm: Vector3 } => {
      let bestHit: { point: Vector3; normal: Vector3 } | null = null;
      let bestAbsX = -1;
      for (const ez of earCandidateZs) {
        const origin = new Vector3(faceCenterX + sideSign * (faceW * 0.5 + 0.045), earY, ez);
        const dir = new Vector3(-sideSign, 0, 0);
        const hit = this.pickFaceMeshSurface(origin, dir, faceW * 0.55, primaryFaceMesh);
        if (hit && Math.abs(hit.point.x - faceCenterX) > bestAbsX) {
          bestAbsX = Math.abs(hit.point.x - faceCenterX);
          bestHit = hit;
        }
      }
      if (bestHit) {
        return { pos: bestHit.point, norm: bestHit.normal };
      }
      return {
        pos: new Vector3(faceCenterX + sideSign * (faceW * 0.44), earY, earCandidateZs[1]),
        norm: new Vector3(sideSign * 0.92, -0.05, 0.38).normalize(),
      };
    };

    const mouthCenterSnap = snapFront(faceCenterXAdj, mouthY, noseTipZ - 0.015, new Vector3(0, -0.08, 1));
    const mouthLeftSnap = snapFront(
      faceCenterXAdj - mouthCornerX,
      mouthY + 0.001,
      noseTipZ - 0.018,
      new Vector3(-0.22, -0.06, 0.97)
    );
    const mouthRightSnap = snapFront(
      faceCenterXAdj + mouthCornerX,
      mouthY + 0.001,
      noseTipZ - 0.018,
      new Vector3(0.22, -0.06, 0.97)
    );
    const nostrilLeftSnap = snapFront(
      faceCenterXAdj - nostrilOffsetX,
      nostrilY,
      noseTipZ - 0.008,
      new Vector3(-0.18, -0.22, 0.96)
    );
    const nostrilRightSnap = snapFront(
      faceCenterXAdj + nostrilOffsetX,
      nostrilY,
      noseTipZ - 0.008,
      new Vector3(0.18, -0.22, 0.96)
    );
    const eyeLeftSnap = snapFront(
      faceCenterX - eyeOffsetX,
      eyeBottomY,
      noseTipZ - 0.022,
      new Vector3(-0.28, -0.05, 0.96)
    );
    const eyeRightSnap = snapFront(
      faceCenterX + eyeOffsetX,
      eyeBottomY,
      noseTipZ - 0.022,
      new Vector3(0.28, -0.05, 0.96)
    );
    const earLeftSnap = snapEar(-1);
    const earRightSnap = snapEar(1);

    const anchorSpecs: readonly FaceAnchorSpec[] = [
      {
        id: 'mouth_center',
        worldPos: mouthCenterSnap.pos,
        worldNormal: mouthCenterSnap.norm,
        baseWidthWorld: 0.0068,
        poolMaxScale: 0.0155,
        maxSteps: 34,
        meanderBias: 0.0,
        seed: 1.31,
        buildSatellite: true,
      },
      {
        id: 'mouth_left',
        worldPos: mouthLeftSnap.pos,
        worldNormal: mouthLeftSnap.norm,
        baseWidthWorld: 0.0046,
        poolMaxScale: 0.0095,
        maxSteps: 30,
        meanderBias: -0.045,
        seed: 2.74,
        buildSatellite: false,
      },
      {
        id: 'mouth_right',
        worldPos: mouthRightSnap.pos,
        worldNormal: mouthRightSnap.norm,
        baseWidthWorld: 0.0046,
        poolMaxScale: 0.0095,
        maxSteps: 30,
        meanderBias: 0.045,
        seed: 3.92,
        buildSatellite: false,
      },
      {
        id: 'nostril_left',
        worldPos: nostrilLeftSnap.pos,
        worldNormal: nostrilLeftSnap.norm,
        baseWidthWorld: 0.0038,
        poolMaxScale: 0.0072,
        maxSteps: 26,
        meanderBias: -0.03,
        seed: 5.18,
        buildSatellite: false,
      },
      {
        id: 'nostril_right',
        worldPos: nostrilRightSnap.pos,
        worldNormal: nostrilRightSnap.norm,
        baseWidthWorld: 0.0038,
        poolMaxScale: 0.0072,
        maxSteps: 26,
        meanderBias: 0.03,
        seed: 6.45,
        buildSatellite: false,
      },
      {
        id: 'ear_left',
        worldPos: earLeftSnap.pos,
        worldNormal: earLeftSnap.norm,
        baseWidthWorld: 0.0048,
        poolMaxScale: 0.0092,
        maxSteps: 32,
        meanderBias: 0.02,
        seed: 8.12,
        buildSatellite: true,
      },
      {
        id: 'ear_right',
        worldPos: earRightSnap.pos,
        worldNormal: earRightSnap.norm,
        baseWidthWorld: 0.0048,
        poolMaxScale: 0.0092,
        maxSteps: 32,
        meanderBias: -0.02,
        seed: 9.63,
        buildSatellite: true,
      },
      {
        id: 'eye_left',
        worldPos: eyeLeftSnap.pos,
        worldNormal: eyeLeftSnap.norm,
        baseWidthWorld: 0.0030,
        poolMaxScale: 0.0068,
        maxSteps: 24,
        meanderBias: -0.025,
        seed: 11.27,
        buildSatellite: false,
      },
      {
        id: 'eye_right',
        worldPos: eyeRightSnap.pos,
        worldNormal: eyeRightSnap.norm,
        baseWidthWorld: 0.0030,
        poolMaxScale: 0.0068,
        maxSteps: 24,
        meanderBias: 0.025,
        seed: 12.84,
        buildSatellite: false,
      },
    ];

    this.bodyRoot.computeWorldMatrix(true);
    const invBodyWorld = Matrix.Invert(this.bodyRoot.getWorldMatrix());

    for (const spec of anchorSpecs) {
      const rig = this.buildOrificeRig(spec, invBodyWorld);
      this.orificeRigs.set(spec.id, rig);
    }

    // Pre-trace subtle left & right side-of-cheek gravity trickles (hidden until fallen torso/head lands)
    const leftCheekPath = this.traceLateralCheekPath(mouthLeftSnap.pos, mouthLeftSnap.norm, -1, 18, 17.3);
    this.cheekTrickleLeft = this.buildFacialRibbon({
      name: 'orifice_fallen_cheek_left',
      path: leftCheekPath,
      invBodyWorld,
      parent: this.bodyRoot,
      baseWidthWorld: 0.0054,
      seed: 17.3,
      startProgress: 0.0,
      endProgress: 1.0,
    });
    const rightCheekPath = this.traceLateralCheekPath(mouthRightSnap.pos, mouthRightSnap.norm, 1, 18, 21.7);
    this.cheekTrickleRight = this.buildFacialRibbon({
      name: 'orifice_fallen_cheek_right',
      path: rightCheekPath,
      invBodyWorld,
      parent: this.bodyRoot,
      baseWidthWorld: 0.0054,
      seed: 21.7,
      startProgress: 0.0,
      endProgress: 1.0,
    });

    this.bound = true;
    this.recomputeAllOrificeVisuals(true);
  }

  /**
   * Traces a fine surface-hugging lateral trickle from a mouth corner across the cheek toward the
   * temple/ear line so a fallen resting head exhibits a realistic side-of-cheek gravity trickle.
   */
  private traceLateralCheekPath(
    startWorldPos: Vector3,
    startWorldNormal: Vector3,
    sideSign: -1 | 1,
    maxSteps: number,
    seed: number
  ): TracedFacePath {
    const startNorm = startWorldNormal.clone().normalize();
    const lift = FACE_SURFACE_LIFT + 0.00045;
    const pointsWorld: Vector3[] = [startWorldPos.add(startNorm.scale(lift))];
    const normalsWorld: Vector3[] = [startNorm.clone()];

    // Lateral gravity direction when head rests on its side (outward along +/-X, slightly posterior -Z)
    const lateralPull = new Vector3(sideSign * 0.92, -0.10, -0.36).normalize();
    let p = startWorldPos.clone();
    let normal = startNorm.clone();

    for (let step = 1; step <= maxSteps; step++) {
      const dotN = Vector3.Dot(lateralPull, normal);
      const tangent = lateralPull.subtract(normal.scale(dotN));
      if (tangent.lengthSquared() < 0.03) break;
      tangent.normalize();

      const perp = Vector3.Cross(normal, tangent);
      const moveDir = tangent.clone();
      if (perp.lengthSquared() > 1e-6) {
        perp.normalize();
        const wobble = Math.sin(step * 0.65 + seed) * 0.06;
        moveDir.addInPlace(perp.scale(wobble)).normalize();
      }

      const predict = p.add(moveDir.scale(FACE_TRACE_STEP));
      const probeOrigin = predict.add(normal.scale(FACE_PROBE_OFFSET));
      const ray = new Ray(probeOrigin, normal.scale(-1), FACE_PROBE_OFFSET + FACE_MAX_SNAP_DIST);
      const hits = this.scene.multiPickWithRay(ray, (m) => this.facialTraceMeshes.has(m)) ?? [];
      let best: PickingInfo | null = null;
      let bestDist = Infinity;
      for (const h of hits) {
        if (!h || !h.hit || !h.pickedMesh || !isFiniteVec(h.pickedPoint)) continue;
        const d = Vector3.Distance(h.pickedPoint, predict);
        if (d > FACE_MAX_SNAP_DIST) continue;
        if (d < bestDist) {
          bestDist = d;
          best = h;
        }
      }
      if (!best || !isFiniteVec(best.pickedPoint)) break;

      let nextNorm = best.getNormal(true);
      if (!isFiniteVec(nextNorm) || nextNorm.lengthSquared() < 1e-6) {
        nextNorm = normal.clone();
      } else {
        nextNorm = nextNorm.normalize();
        if (Vector3.Dot(nextNorm, normal) < 0) nextNorm.scaleInPlace(-1);
      }
      const smoothed = normal.scale(0.3).add(nextNorm.scale(0.7));
      if (smoothed.lengthSquared() > 1e-6) smoothed.normalize();
      else smoothed.copyFrom(normal);

      const lifted = best.pickedPoint.add(smoothed.scale(lift));
      if (Vector3.Distance(lifted, pointsWorld[pointsWorld.length - 1]) < 0.001) break;
      pointsWorld.push(lifted);
      normalsWorld.push(smoothed);
      p = best.pickedPoint.clone();
      normal = smoothed;
    }

    if (pointsWorld.length < 2) {
      for (let i = 1; i <= 5; i++) {
        pointsWorld.push(pointsWorld[0].add(lateralPull.scale(i * 0.0055)));
        normalsWorld.push(startNorm.clone());
      }
    }

    return { pointsWorld, normalsWorld, overhangWorld: null, overhangNormalWorld: null };
  }

  private pickFaceMeshSurface(
    origin: Vector3,
    dir: Vector3,
    length: number,
    preferredFaceMesh: AbstractMesh | null
  ): { point: Vector3; normal: Vector3 } | null {
    const ray = new Ray(origin, dir, length);
    const pred = (m: AbstractMesh): boolean => {
      if (preferredFaceMesh && m === preferredFaceMesh) return true;
      return this.facialTraceMeshes.has(m);
    };
    const hits = this.scene.multiPickWithRay(ray, pred) ?? [];
    let best: PickingInfo | null = null;
    let bestDist = Infinity;
    for (const h of hits) {
      if (!h || !h.hit || !h.pickedMesh || !isFiniteVec(h.pickedPoint)) continue;
      if (preferredFaceMesh && best?.pickedMesh === preferredFaceMesh && h.pickedMesh !== preferredFaceMesh) {
        continue;
      }
      const isBetterPreferred =
        preferredFaceMesh !== null &&
        h.pickedMesh === preferredFaceMesh &&
        best?.pickedMesh !== preferredFaceMesh;
      if (isBetterPreferred || h.distance < bestDist) {
        bestDist = h.distance;
        best = h;
      }
    }
    if (!best || !isFiniteVec(best.pickedPoint)) return null;
    let norm = best.getNormal(true);
    if (!isFiniteVec(norm) || norm.lengthSquared() < 1e-6) {
      norm = dir.scale(-1);
    } else {
      norm = norm.normalize();
      if (Vector3.Dot(norm, dir) > 0) {
        norm.scaleInPlace(-1);
      }
    }
    return { point: best.pickedPoint.clone(), normal: norm };
  }

  private pickNearestFacialTracePoint(
    probeOrigin: Vector3,
    rayDir: Vector3,
    rayLen: number,
    predict: Vector3,
    prevY: number
  ): { point: Vector3; normal: Vector3 | null } | null {
    const ray = new Ray(probeOrigin, rayDir, rayLen);
    const hits = this.scene.multiPickWithRay(ray, (m) => this.facialTraceMeshes.has(m)) ?? [];
    let bestHit: PickingInfo | null = null;
    let bestDist = Infinity;
    for (const h of hits) {
      if (!h || !h.hit || !h.pickedMesh || !isFiniteVec(h.pickedPoint)) continue;
      if (h.pickedPoint.y > prevY + 0.002) continue;
      const dist = Vector3.Distance(h.pickedPoint, predict);
      if (dist > FACE_MAX_SNAP_DIST) continue;
      if (dist < bestDist) {
        bestDist = dist;
        bestHit = h;
      }
    }
    if (!bestHit || !isFiniteVec(bestHit.pickedPoint)) return null;
    const rawNorm = bestHit.getNormal(true);
    const validNorm =
      isFiniteVec(rawNorm) && rawNorm.lengthSquared() > 1e-6 ? rawNorm.normalize() : null;
    return { point: bestHit.pickedPoint.clone(), normal: validNorm };
  }

  /**
   * Pre-computes a fine-resolution (4.2 mm/step) surface-hugging facial contour
   * blood trail from an orifice down the philtrum/lips/cheeks/chin/jawline.
   * Runs ONCE during `bindCharacter()` — zero per-frame raycasts.
   */
  private traceFacialContourPath(
    startWorldPos: Vector3,
    startWorldNormal: Vector3,
    maxSteps: number,
    seed: number,
    meanderBias: number,
    extraLift = 0
  ): TracedFacePath {
    const startNorm = startWorldNormal.clone().normalize();
    const lift = FACE_SURFACE_LIFT + extraLift;
    const pointsWorld: Vector3[] = [startWorldPos.add(startNorm.scale(lift))];
    const normalsWorld: Vector3[] = [startNorm.clone()];

    let p = startWorldPos.clone();
    let normal = startNorm.clone();
    let overhangWorld: Vector3 | null = null;
    let overhangNormalWorld: Vector3 | null = null;

    // Stop cleanly near collarbones so facial trails never cross down onto torso clothing
    const floorStopY = this.characterBounds
      ? this.characterBounds.min.y + this.characterBounds.size.y * 0.72
      : 1.18;

    for (let step = 1; step <= maxSteps; step++) {
      if (p.y <= floorStopY) break;

      const gDotN = Vector3.Dot(GRAVITY_DOWN, normal);
      const tangentDown = GRAVITY_DOWN.subtract(normal.scale(gDotN));
      if (gDotN > 0.78 || tangentDown.lengthSquared() < 0.04) {
        overhangWorld = p.add(normal.scale(lift));
        overhangNormalWorld = normal.clone();
        break;
      }
      tangentDown.normalize();

      const sideRaw = Vector3.Cross(normal, tangentDown);
      const moveDir = tangentDown.clone();
      if (sideRaw.lengthSquared() > 1e-6) {
        sideRaw.normalize();
        const organic =
          meanderBias +
          Math.sin(step * 0.62 + seed * 2.71) * 0.055 +
          Math.cos(step * 1.18 + seed * 1.63) * 0.025;
        moveDir.addInPlace(sideRaw.scale(organic)).normalize();
      }

      const predict = p.add(moveDir.scale(FACE_TRACE_STEP));
      const probeOrigin = predict.add(normal.scale(FACE_PROBE_OFFSET));
      const inwardDir = normal.scale(-1);

      let hit = this.pickNearestFacialTracePoint(
        probeOrigin,
        inwardDir,
        FACE_PROBE_OFFSET + FACE_MAX_SNAP_DIST,
        predict,
        p.y
      );

      // Gentle inward-to-head-center fallback for curved jawlines, chins & lateral necks
      if (!hit) {
        const headAxis = new Vector3(0, probeOrigin.y, -0.006);
        const axisDir = headAxis.subtract(probeOrigin);
        if (axisDir.lengthSquared() > 1e-6) {
          axisDir.normalize();
          hit = this.pickNearestFacialTracePoint(
            probeOrigin,
            axisDir,
            FACE_PROBE_OFFSET + FACE_MAX_SNAP_DIST + 0.008,
            predict,
            p.y
          );
        }
      }

      if (!hit) {
        overhangWorld = p.add(normal.scale(lift));
        overhangNormalWorld = normal.clone();
        break;
      }

      let nextNorm = hit.normal ?? normal.clone();
      if (Vector3.Dot(nextNorm, normal) < 0) {
        nextNorm = nextNorm.scale(-1);
      }
      if (Vector3.Dot(nextNorm, normal) < 0.05) {
        // Sharp chin/jawline fold -> clean gravity overhang drop-off point!
        overhangWorld = p.add(normal.scale(lift));
        overhangNormalWorld = normal.clone();
        break;
      }

      const smoothed = normal.scale(0.28).add(nextNorm.scale(0.72));
      if (smoothed.lengthSquared() > 1e-6) smoothed.normalize();
      else smoothed.copyFrom(normal);

      const lifted = hit.point.add(smoothed.scale(lift));
      if (Vector3.Distance(lifted, pointsWorld[pointsWorld.length - 1]) < 0.001) {
        break;
      }

      pointsWorld.push(lifted);
      normalsWorld.push(smoothed);
      p = hit.point;
      normal = smoothed;
    }

    // Fallback straight-down 3-point micro-trail if facial mesh lacked geometry under the anchor
    if (pointsWorld.length < 2) {
      const down = GRAVITY_DOWN.subtract(startNorm.scale(Vector3.Dot(GRAVITY_DOWN, startNorm)));
      if (down.lengthSquared() > 1e-4) down.normalize();
      else down.set(0, -1, 0);
      for (let i = 1; i <= 4; i++) {
        pointsWorld.push(pointsWorld[0].add(down.scale(i * 0.006)));
        normalsWorld.push(startNorm.clone());
      }
    }

    return { pointsWorld, normalsWorld, overhangWorld, overhangNormalWorld };
  }

  private buildFacialRibbon(opts: {
    name: string;
    path: TracedFacePath;
    invBodyWorld: Matrix;
    parent: TransformNode;
    baseWidthWorld: number;
    seed: number;
    startProgress: number;
    endProgress: number;
  }): OrificeRibbonVisual | null {
    const n = opts.path.pointsWorld.length;
    if (n < 2) return null;

    const localPts: Vector3[] = [];
    const localNorms: Vector3[] = [];
    for (let i = 0; i < n; i++) {
      localPts.push(Vector3.TransformCoordinates(opts.path.pointsWorld[i], opts.invBodyWorld));
      const ln = Vector3.TransformNormal(opts.path.normalsWorld[i], opts.invBodyWorld);
      localNorms.push(ln.lengthSquared() > 1e-6 ? ln.normalize() : new Vector3(0, 0, 1));
    }

    const leftPath: Vector3[] = [];
    const rightPath: Vector3[] = [];

    for (let i = 0; i < n; i++) {
      const u = i / (n - 1);
      const prev = localPts[Math.max(0, i - 1)];
      const next = localPts[Math.min(n - 1, i + 1)];
      const flowDir = next.subtract(prev);
      if (flowDir.lengthSquared() < 1e-8) flowDir.set(0, -1, 0);
      else flowDir.normalize();

      let side = Vector3.Cross(localNorms[i], flowDir);
      if (side.lengthSquared() < 1e-6) {
        side = Vector3.Cross(
          Math.abs(Vector3.Dot(flowDir, Vector3.Right())) > 0.9 ? Vector3.Forward() : Vector3.Right(),
          flowDir
        );
      }
      side.normalize();

      // Wider pooled meniscus at orifice -> natural organic taper -> glossy teardrop bead tip
      const crownBoost = u < 0.16 ? 1.0 + 0.52 * Math.pow(1 - u / 0.16, 1.4) : 1.0;
      const bodyTaper = 0.92 - 0.36 * Math.pow(u, 0.78);
      const ripple = 1.0 + 0.12 * Math.sin(u * 16.0 + opts.seed * 3.9);
      let tipProfile = 1.0;
      if (u > 0.86) {
        const tipT = (u - 0.86) / 0.14;
        tipProfile =
          tipT < 0.55
            ? 1.0 + 0.34 * Math.sin((tipT / 0.55) * Math.PI)
            : Math.max(0.2, 1.0 - ((tipT - 0.55) / 0.45) * 0.8);
      }

      const halfWidth = Math.max(
        0.00085,
        opts.baseWidthWorld * 0.5 * crownBoost * bodyTaper * ripple * tipProfile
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
    const indicesPerSeg = interleaveDoubleSideIndices(ribbon, segmentCount);
    ribbon.material = this.matStreakArterial;
    ribbon.isPickable = false;
    ribbon.isVisible = false;
    ribbon.metadata = { isBloodVisual: true, isOrificeBloodVisual: true };
    ribbon.parent = opts.parent;
    ribbon.renderingGroupId = 0;

    if (ribbon.subMeshes.length > 0) {
      ribbon.subMeshes[0].indexCount = 0;
    }

    return {
      mesh: ribbon,
      segmentCount,
      indicesPerSeg,
      startProgress: opts.startProgress,
      endProgress: opts.endProgress,
    };
  }

  private buildOrificeRig(spec: FaceAnchorSpec, invBodyWorld: Matrix): OrificeAnchorRig {
    const root = new TransformNode(`orifice_rig_${spec.id}`, this.scene);
    root.parent = this.bodyRoot;

    const anchorWorldLifted = spec.worldPos.add(spec.worldNormal.scale(FACE_SURFACE_LIFT + 0.0004));
    const anchorLocal = Vector3.TransformCoordinates(anchorWorldLifted, invBodyWorld);
    const nLocalRaw = Vector3.TransformNormal(spec.worldNormal, invBodyWorld);
    const normalLocal = nLocalRaw.lengthSquared() > 1e-6 ? nLocalRaw.normalize() : new Vector3(0, 0, 1);

    let upTangent = GRAVITY_DOWN.scale(-1).subtract(
      normalLocal.scale(Vector3.Dot(GRAVITY_DOWN.scale(-1), normalLocal))
    );
    if (upTangent.lengthSquared() < 1e-4) upTangent = new Vector3(0, 0, 1);
    else upTangent.normalize();
    const alignedQuat = Quaternion.FromLookDirectionRH(normalLocal, upTangent);

    // 1. Orifice opening well / meniscus disc
    const poolDisc = MeshBuilder.CreateDisc(
      `orifice_pool_${spec.id}`,
      { radius: 0.5, tessellation: 14 },
      this.scene
    );
    poolDisc.material = this.matPoolArterial;
    poolDisc.isPickable = false;
    poolDisc.isVisible = false;
    poolDisc.metadata = { isBloodVisual: true, isOrificeBloodVisual: true };
    poolDisc.parent = root;
    poolDisc.position.copyFrom(anchorLocal);
    poolDisc.rotationQuaternion = alignedQuat.clone();
    poolDisc.scaling.set(0.001, 0.001, 1);
    poolDisc.renderingGroupId = 0;

    // 2. Frothy hemoptysis foam overlay disc (for oral orifices)
    let frothDisc: Mesh | null = null;
    const frothMaxScale = spec.poolMaxScale * 1.18;
    if (MOUTH_ORIFICES.has(spec.id)) {
      frothDisc = MeshBuilder.CreateDisc(
        `orifice_froth_${spec.id}`,
        { radius: 0.5, tessellation: 14 },
        this.scene
      );
      frothDisc.material = this.matFrothOverlay;
      frothDisc.isPickable = false;
      frothDisc.isVisible = false;
      frothDisc.metadata = { isBloodVisual: true, isOrificeBloodVisual: true };
      frothDisc.parent = root;
      frothDisc.position.copyFrom(anchorLocal.add(normalLocal.scale(0.00055)));
      frothDisc.rotationQuaternion = alignedQuat.clone();
      frothDisc.scaling.set(0.001, 0.001, 1);
      frothDisc.renderingGroupId = 0;
    }

    // 3. Primary pre-traced surface-hugging facial blood ribbon
    const primaryPath = this.traceFacialContourPath(
      spec.worldPos,
      spec.worldNormal,
      spec.maxSteps,
      spec.seed,
      spec.meanderBias,
      0
    );
    const primaryRibbon = this.buildFacialRibbon({
      name: `orifice_ribbon_primary_${spec.id}`,
      path: primaryPath,
      invBodyWorld,
      parent: root,
      baseWidthWorld: spec.baseWidthWorld,
      seed: spec.seed,
      startProgress: 0.08,
      endProgress: 1.0,
    });

    // 4. Optional fine satellite trickle (mouth_center, ear_left, ear_right) for multi-stream realism
    let satelliteRibbon: OrificeRibbonVisual | null = null;
    if (spec.buildSatellite) {
      const sideSign = spec.id === 'ear_left' ? 1 : -1;
      const gDotN = Vector3.Dot(GRAVITY_DOWN, spec.worldNormal);
      const downTan = GRAVITY_DOWN.subtract(spec.worldNormal.scale(gDotN));
      const sideAxis =
        downTan.lengthSquared() > 1e-4
          ? Vector3.Cross(spec.worldNormal, downTan.normalize())
          : Vector3.Right();
      if (sideAxis.lengthSquared() > 1e-6) {
        sideAxis.normalize();
        const satPredict = spec.worldPos.add(sideAxis.scale(sideSign * 0.0048));
        const satProbe = satPredict.add(spec.worldNormal.scale(FACE_PROBE_OFFSET));
        const satHit = this.pickNearestFacialTracePoint(
          satProbe,
          spec.worldNormal.scale(-1),
          FACE_PROBE_OFFSET + FACE_MAX_SNAP_DIST,
          satPredict,
          spec.worldPos.y + 0.006
        );
        if (satHit) {
          const satNorm =
            satHit.normal && Vector3.Dot(satHit.normal, spec.worldNormal) > 0
              ? satHit.normal
              : spec.worldNormal;
          const satPath = this.traceFacialContourPath(
            satHit.point,
            satNorm,
            Math.round(spec.maxSteps * 0.68),
            spec.seed + 7.4,
            spec.meanderBias + sideSign * 0.05,
            0.00018
          );
          satelliteRibbon = this.buildFacialRibbon({
            name: `orifice_ribbon_sat_${spec.id}`,
            path: satPath,
            invBodyWorld,
            parent: root,
            baseWidthWorld: spec.baseWidthWorld * 0.64,
            seed: spec.seed + 7.4,
            startProgress: 0.28,
            endProgress: 0.96,
          });
        }
      }
    }

    const overhangLocal = primaryPath.overhangWorld
      ? Vector3.TransformCoordinates(primaryPath.overhangWorld, invBodyWorld)
      : null;

    return {
      id: spec.id,
      root,
      anchorLocal,
      normalLocal,
      poolDisc,
      poolMaxScale: spec.poolMaxScale,
      frothDisc,
      frothMaxScale,
      primaryRibbon,
      satelliteRibbon,
      overhangLocal,
      overhangTriggerProgress: 0.78,
      dripTimerSec: 0,
      lastAppliedReveal: -1,
      lastAppliedKind: 'arterial',
      lastAppliedIntensity: -1,
    };
  }

  // ==========================================================================
  // Trauma Recording: Firearm, Stab, Slash & Dismemberment
  // ==========================================================================

  private finalizePreviousEventsInMode(mode: SimulatorMode): void {
    for (let i = 0; i < this.events.length; i++) {
      const ev = this.events[i];
      if (ev.mode === mode && ev.isLatestInMode) {
        ev.isLatestInMode = false;
        if (ev.pendingBurst) ev.pendingBurst.fired = true;
      }
    }
  }

  private pushTraumaEvent(event: OrificeTraumaEvent): void {
    this.events.push(event);
    while (this.events.length > MAX_LEDGER_EVENTS) {
      this.events.shift();
    }
  }

  /**
   * Records a Firearm impact and derives physiologically accurate facial orifice
   * hemorrhage synchronized to exact projectile penetration progress `u ∈ [0, 1]`.
   */
  recordFirearmTrauma(report: ShotReport): void {
    this.finalizePreviousEventsInMode('firearm');
    this.activeReplayMode = 'firearm';
    this.modeReplayState.firearm.progress = 0;

    const contributions: Partial<Record<FacialOrificeId, OrificeContribution>> = {};
    const syndromeSet = new Set<OrificeSyndromeId>();

    // Energy & weapon severity scaling
    const energyFactor = Math.max(
      0.7,
      Math.min(
        1.5,
        (report.weapon.category === 'rifle'
          ? 1.25
          : report.weapon.category === 'shotgun'
            ? 1.22
            : 0.96) * (report.weapon.bleedingMult ?? 1.0)
      )
    );

    // Side bias from primary hit (+X = anatomical right, -X = anatomical left)
    const hitX = report.primaryHitWorldPos?.x ?? 0;
    const rightBias = hitX > 0.015 ? 1.15 : hitX < -0.015 ? 0.82 : 1.0;
    const leftBias = hitX < -0.015 ? 1.15 : hitX > 0.015 ? 0.82 : 1.0;

    // Collect organ impacts by severity tier
    const organTier = new Map<OrganId, number>();
    const setTier = (id: OrganId, tier: number) => {
      organTier.set(id, Math.max(organTier.get(id) ?? 0, tier));
    };
    for (const id of report.directOrgans) setTier(id, 1.0);
    for (const id of report.fragmentOrgans) setTier(id, 0.72);
    for (const id of report.shockwaveOrgans) setTier(id, 0.44);

    const zones = new Set<AnatomicalZoneId>(report.zonesHit);

    // Track earliest relevant organ normalizedDepth for exact Slow-Mo sync
    let earliestNormDepth = 1.0;
    const trackOrganDepth = (targetId: OrganId) => {
      for (const step of report.organPathSteps) {
        if (step.organId === targetId) {
          earliestNormDepth = Math.min(earliestNormDepth, clamp01(step.normalizedDepth));
        }
      }
    };

    // 1. Brain / Basilar Skull / ICP Blast -> Otorrhagia, Epistaxis, Hemolacria, Oral Bleed
    const brainSev = organTier.get('brain') ?? 0;
    if (brainSev > 0) {
      trackOrganDepth('brain');
      const isDirect = brainSev >= 0.7;
      const bKind: OrificeBloodKind = isDirect ? 'arterial' : 'venous_gi';
      const base = Math.min(1, brainSev * energyFactor);
      addOrificeContrib(contributions, 'ear_left', base * 0.95 * leftBias, bKind);
      addOrificeContrib(contributions, 'ear_right', base * 0.95 * rightBias, bKind);
      addOrificeContrib(contributions, 'nostril_left', base * 0.92 * leftBias, bKind);
      addOrificeContrib(contributions, 'nostril_right', base * 0.92 * rightBias, bKind);
      addOrificeContrib(contributions, 'mouth_center', base * 0.82, bKind);
      addOrificeContrib(contributions, 'mouth_left', base * 0.76 * leftBias, bKind);
      addOrificeContrib(contributions, 'mouth_right', base * 0.76 * rightBias, bKind);
      if (isDirect || energyFactor >= 1.1) {
        addOrificeContrib(contributions, 'eye_left', base * 0.78 * leftBias, 'arterial');
        addOrificeContrib(contributions, 'eye_right', base * 0.78 * rightBias, 'arterial');
        syndromeSet.add('hemolacria');
      }
      syndromeSet.add('otorrhagia');
      syndromeSet.add('epistaxis');
    }

    // 2. Direct Head/Face Zone Hit (maxillofacial / nasal / orbital / temporal)
    if (zones.has('head_face')) {
      earliestNormDepth = Math.min(earliestNormDepth, 0.08);
      const base = Math.min(1, 0.74 * energyFactor);
      addOrificeContrib(contributions, 'nostril_left', base * 0.90 * leftBias, 'arterial');
      addOrificeContrib(contributions, 'nostril_right', base * 0.90 * rightBias, 'arterial');
      addOrificeContrib(contributions, 'mouth_center', base * 0.85, 'arterial');
      addOrificeContrib(contributions, 'mouth_left', base * 0.72 * leftBias, 'arterial');
      addOrificeContrib(contributions, 'mouth_right', base * 0.72 * rightBias, 'arterial');
      addOrificeContrib(contributions, 'ear_left', base * 0.52 * leftBias, 'arterial');
      addOrificeContrib(contributions, 'ear_right', base * 0.52 * rightBias, 'arterial');
      if (energyFactor >= 1.05 || Math.abs(hitX) <= 0.048) {
        addOrificeContrib(contributions, 'eye_left', base * 0.58 * leftBias, 'arterial');
        addOrificeContrib(contributions, 'eye_right', base * 0.58 * rightBias, 'arterial');
        syndromeSet.add('hemolacria');
      }
      syndromeSet.add('epistaxis');
      syndromeSet.add('otorrhagia');
    }

    // 3. Lungs -> Frothy Pulmonary Hemoptysis (+ retrograde nasal overflow on severe hits)
    const lungSev = organTier.get('lungs') ?? 0;
    if (lungSev > 0) {
      trackOrganDepth('lungs');
      const base = Math.min(1, lungSev * energyFactor);
      addOrificeContrib(contributions, 'mouth_center', base * 0.96, 'frothy');
      addOrificeContrib(contributions, 'mouth_left', base * 0.84 * leftBias, 'frothy');
      addOrificeContrib(contributions, 'mouth_right', base * 0.84 * rightBias, 'frothy');
      if (lungSev >= 0.7) {
        addOrificeContrib(contributions, 'nostril_left', base * 0.52, 'frothy');
        addOrificeContrib(contributions, 'nostril_right', base * 0.52, 'frothy');
        syndromeSet.add('epistaxis');
      }
      syndromeSet.add('hemoptysis');
    }

    // 4. Neck (Trachea / Larynx / Pharynx / Carotid) -> Severe Airway Hemoptysis + Nasal Bleed
    if (zones.has('neck')) {
      earliestNormDepth = Math.min(earliestNormDepth, 0.12);
      const base = Math.min(1, 0.86 * energyFactor);
      addOrificeContrib(contributions, 'mouth_center', base * 0.94, 'frothy');
      addOrificeContrib(contributions, 'mouth_left', base * 0.84 * leftBias, 'frothy');
      addOrificeContrib(contributions, 'mouth_right', base * 0.84 * rightBias, 'frothy');
      addOrificeContrib(contributions, 'nostril_left', base * 0.46, 'arterial');
      addOrificeContrib(contributions, 'nostril_right', base * 0.46, 'arterial');
      syndromeSet.add('hemoptysis');
      syndromeSet.add('epistaxis');
    }

    // 5. Heart / Aorta -> Acute Pulmonary Congestion / Massive Hemoptysis
    const cardiacSev = Math.max(organTier.get('heart') ?? 0, organTier.get('aorta') ?? 0);
    if (cardiacSev >= 0.6) {
      if (organTier.has('heart')) trackOrganDepth('heart');
      if (organTier.has('aorta')) trackOrganDepth('aorta');
      const base = Math.min(1, cardiacSev * energyFactor);
      addOrificeContrib(contributions, 'mouth_center', base * 0.88, 'frothy');
      addOrificeContrib(contributions, 'mouth_left', base * 0.80, 'frothy');
      addOrificeContrib(contributions, 'mouth_right', base * 0.80, 'frothy');
      addOrificeContrib(contributions, 'nostril_left', base * 0.44, 'arterial');
      addOrificeContrib(contributions, 'nostril_right', base * 0.44, 'arterial');
      syndromeSet.add('hemoptysis');
    }

    // 6. Upper GI (Esophagus / Stomach / Duodenum) -> Dark Venous Hematemesis
    const giSev = Math.max(
      organTier.get('esophagus') ?? 0,
      organTier.get('stomach') ?? 0,
      organTier.get('duodenum') ?? 0
    );
    if (giSev > 0) {
      if (organTier.has('esophagus')) trackOrganDepth('esophagus');
      if (organTier.has('stomach')) trackOrganDepth('stomach');
      if (organTier.has('duodenum')) trackOrganDepth('duodenum');
      const base = Math.min(1, giSev * energyFactor);
      addOrificeContrib(contributions, 'mouth_center', base * 0.88, 'venous_gi');
      addOrificeContrib(contributions, 'mouth_left', base * 0.78, 'venous_gi');
      addOrificeContrib(contributions, 'mouth_right', base * 0.78, 'venous_gi');
      syndromeSet.add('hematemesis');
    }

    // 7. Severe Hepatic / Splenic / Ribcage Contusion secondary trickle
    const hepaticSev = Math.max(organTier.get('liver') ?? 0, organTier.get('spleen') ?? 0);
    if (hepaticSev >= 0.7 && giSev === 0) {
      if (organTier.has('liver')) trackOrganDepth('liver');
      if (organTier.has('spleen')) trackOrganDepth('spleen');
      const base = Math.min(0.62, hepaticSev * 0.52 * energyFactor);
      addOrificeContrib(contributions, 'mouth_left', base * leftBias, 'venous_gi');
      addOrificeContrib(contributions, 'mouth_right', base * rightBias, 'venous_gi');
      syndromeSet.add('hematemesis');
    }
    const ribSev = organTier.get('ribcage') ?? 0;
    if (ribSev >= 0.7 && lungSev === 0 && energyFactor >= 1.05) {
      trackOrganDepth('ribcage');
      const sideOrifice: FacialOrificeId = hitX >= 0 ? 'mouth_right' : 'mouth_left';
      addOrificeContrib(contributions, sideOrifice, 0.36, 'frothy');
      syndromeSet.add('hemoptysis');
    }

    if (Object.keys(contributions).length === 0) {
      // No direct facial-orifice-triggering organ hit on this shot (ATLS Class IV may still trigger later)
      this.recomputeAllOrificeVisuals(false);
      return;
    }

    // Map exact organ normalizedDepth onto Firearm Slow-Mo penetration phase [0.35, 0.77]
    const depthOffset = earliestNormDepth <= 0.99 ? earliestNormDepth * 0.38 : 0.05;
    const appearAtU = Math.max(0.35, Math.min(0.74, 0.35 + depthOffset));

    const pendingBurst = this.buildPendingBurst(contributions, energyFactor);
    const id = `firearm_orifice_${report.shotNumber}_${++this.eventSeq}`;
    this.pushTraumaEvent({
      id,
      mode: 'firearm',
      appearAtU,
      fullRevealU: 0.85,
      isLatestInMode: true,
      isEmbedded: false,
      withdrawalSurgeRemainingSec: 0,
      liveGrowthProgress: 0.24,
      contributions,
      syndromes: Array.from(syndromeSet),
      pendingBurst,
    });

    this.recomputeAllOrificeVisuals(false);
  }

  /**
   * Records a penetrating Stab wound with Tamponade awareness and Slow-Mo timeline sync.
   */
  recordStabTrauma(woundId: string, result: StabSimulationResult, isEmbedded: boolean): void {
    this.finalizePreviousEventsInMode('stab');
    this.activeReplayMode = 'stab';
    this.modeReplayState.stab.progress = 1;
    this.modeReplayState.stab.playing = false;

    const contributions: Partial<Record<FacialOrificeId, OrificeContribution>> = {};
    const syndromeSet = new Set<OrificeSyndromeId>();

    const depthFactor = Math.max(0.55, Math.min(1.45, result.actualDepthCm / 10));
    const perfBoost = result.isPerforating ? 1.22 : 1.0;
    const severityScale = Math.min(1.45, depthFactor * perfBoost);

    const hitX = result.entryPoint.x;
    const rightBias = hitX > 0.015 ? 1.15 : hitX < -0.015 ? 0.82 : 1.0;
    const leftBias = hitX < -0.015 ? 1.15 : hitX > 0.015 ? 0.82 : 1.0;

    const hitOrgans = new Set<OrganId>();
    let earliestDepthRatio = 1.0;
    let tracheaHit = false;
    const maxDepth = Math.max(1, result.actualDepthCm);
    for (const s of result.report.penetratedStructures) {
      if (s.isBoneStopImpact) continue;
      const label = `${s.name} ${s.meshName}`.toLowerCase();
      if (label.includes('trachea') || label.includes('bronch') || label.includes('larynx')) {
        tracheaHit = true;
        earliestDepthRatio = Math.min(earliestDepthRatio, clamp01(s.entryDepthCm / maxDepth));
      }
      if (s.organId) {
        hitOrgans.add(s.organId);
        earliestDepthRatio = Math.min(earliestDepthRatio, clamp01(s.entryDepthCm / maxDepth));
      }
    }
    // Stab mouth bleeding (hemoptysis / hematemesis) ONLY when the internal hit registers the airway,
    // heart, or upper GI tract. Every other stab (incl. head/neck/ribcage/liver) never bleeds from the mouth.
    const airwayOrHeartHit = hitOrgans.has('lungs') || hitOrgans.has('heart') || tracheaHit;
    const upperGiHit = hitOrgans.has('stomach') || hitOrgans.has('esophagus');

    const region = this.classifyHeightRegion(result.entryPoint.y);

    // 1. Cranial / Brain / Facial Stab
    if (hitOrgans.has('brain') || region === 'head_face') {
      const isBrain = hitOrgans.has('brain');
      const base = Math.min(1, (isBrain ? 0.92 : 0.72) * severityScale);
      addOrificeContrib(contributions, 'nostril_left', base * 0.90 * leftBias, 'arterial');
      addOrificeContrib(contributions, 'nostril_right', base * 0.90 * rightBias, 'arterial');
      addOrificeContrib(contributions, 'ear_left', base * (isBrain ? 0.88 : 0.48) * leftBias, 'arterial');
      addOrificeContrib(contributions, 'ear_right', base * (isBrain ? 0.88 : 0.48) * rightBias, 'arterial');
      if (isBrain) {
        addOrificeContrib(contributions, 'eye_left', base * 0.68 * leftBias, 'arterial');
        addOrificeContrib(contributions, 'eye_right', base * 0.68 * rightBias, 'arterial');
        syndromeSet.add('hemolacria');
      }
      syndromeSet.add('epistaxis');
      syndromeSet.add('otorrhagia');
      if (region === 'head_face') earliestDepthRatio = Math.min(earliestDepthRatio, 0.12);
    }

    // 2. Airway (lungs / trachea) / Heart -> Frothy Hemoptysis
    if (airwayOrHeartHit) {
      const isDirectAirway = hitOrgans.has('lungs') || tracheaHit;
      const base = Math.min(1, (isDirectAirway ? 0.88 : 0.82) * severityScale);
      addOrificeContrib(contributions, 'mouth_center', base * 0.94, 'frothy');
      addOrificeContrib(contributions, 'mouth_left', base * 0.84 * leftBias, 'frothy');
      addOrificeContrib(contributions, 'mouth_right', base * 0.84 * rightBias, 'frothy');
      if (base >= 0.68) {
        addOrificeContrib(contributions, 'nostril_left', base * 0.46, 'frothy');
        addOrificeContrib(contributions, 'nostril_right', base * 0.46, 'frothy');
        syndromeSet.add('epistaxis');
      }
      syndromeSet.add('hemoptysis');
    }

    // 3. Upper GI (stomach / esophagus) -> Venous Hematemesis (mouth bleeding)
    if (upperGiHit) {
      const base = Math.min(1, 0.82 * severityScale);
      addOrificeContrib(contributions, 'mouth_center', base * 0.86, 'venous_gi');
      addOrificeContrib(contributions, 'mouth_left', base * 0.78, 'venous_gi');
      addOrificeContrib(contributions, 'mouth_right', base * 0.78, 'venous_gi');
      syndromeSet.add('hematemesis');
    }

    if (Object.keys(contributions).length === 0) {
      this.recomputeAllOrificeVisuals(false);
      return;
    }

    const penEndT = isEmbedded ? 0.75 : 0.70;
    const appearAtU = Math.max(
      0.27,
      Math.min(penEndT - 0.10, 0.25 + (earliestDepthRatio <= 0.99 ? earliestDepthRatio : 0.18) * (penEndT - 0.28))
    );

    const pendingBurst = this.buildPendingBurst(contributions, severityScale);
    if (pendingBurst && !this.headDetached) {
      // Live stab puncture occurs right at blade contact -> fire immediate expulsion burst!
      pendingBurst.fired = true;
      this.fireOrificeBurst(pendingBurst, woundId, 1.0, true);
    }

    this.pushTraumaEvent({
      id: woundId,
      mode: 'stab',
      appearAtU,
      fullRevealU: penEndT,
      isLatestInMode: true,
      isEmbedded,
      withdrawalSurgeRemainingSec: 0,
      liveGrowthProgress: isEmbedded ? 0.42 : 0.58,
      contributions,
      syndromes: Array.from(syndromeSet),
      pendingBurst,
    });

    this.recomputeAllOrificeVisuals(false);
  }

  /**
   * Synchronizes blade Tamponade vs Withdrawal surge for a committed stab wound.
   * Removing an embedded blade triggers a 2.5s loss-of-tamponade surge & oral/nasal gush.
   */
  setStabEmbedded(woundId: string, isEmbedded: boolean): void {
    for (let i = 0; i < this.events.length; i++) {
      const ev = this.events[i];
      if (ev.id !== woundId || ev.mode !== 'stab') continue;
      const wasEmbedded = ev.isEmbedded;
      ev.isEmbedded = isEmbedded;
      if (!isEmbedded) {
        ev.fullRevealU = 0.70; // Matches StabReplaySnapshot.penetrationEndT on withdrawn replay
      }
      if (wasEmbedded && !isEmbedded) {
        ev.withdrawalSurgeRemainingSec = STAB_WITHDRAWAL_SURGE_SEC;
        if (ev.pendingBurst && !this.headDetached) {
          this.fireOrificeBurst(ev.pendingBurst, ev.id, 1.35);
        }
      } else if (isEmbedded) {
        ev.withdrawalSurgeRemainingSec = 0;
      }
    }
    this.recomputeAllOrificeVisuals(false);
  }

  /**
   * Records a Slash or Chop wound synchronized to the curved sweep timeline `[0.25, 0.75]`.
   */
  recordSlashTrauma(woundId: string, result: SlashSimulationResult, severed = false): void {
    if (severed && this.headDetached) {
      this.recomputeAllOrificeVisuals(false);
      return;
    }

    this.finalizePreviousEventsInMode('slash');
    this.activeReplayMode = 'slash';
    this.modeReplayState.slash.progress = 1;
    this.modeReplayState.slash.playing = false;

    const contributions: Partial<Record<FacialOrificeId, OrificeContribution>> = {};
    const syndromeSet = new Set<OrificeSyndromeId>();

    const hitOrgans = new Set<OrganId>();
    for (const s of result.report.damagedStructures) {
      if (s.organId) hitOrgans.add(s.organId);
    }

    const midPt =
      result.arcPoints.length > 0
        ? result.arcPoints[Math.floor(result.arcPoints.length * 0.5)]
        : null;
    const hitX = midPt?.x ?? 0;
    const rightBias = hitX > 0.015 ? 1.15 : hitX < -0.015 ? 0.82 : 1.0;
    const leftBias = hitX < -0.015 ? 1.15 : hitX > 0.015 ? 0.82 : 1.0;

    const depthScale = Math.max(0.55, Math.min(1.45, result.maxDepthCm / 5.5));
    const chopBoost = result.report.woundType === 'Chop Wound' ? 1.18 : 1.0;
    const severityScale = Math.min(1.45, depthScale * chopBoost);

    const region = midPt ? this.classifyHeightRegion(midPt.y) : 'torso';

    // 1. Cranial / Facial Slash or Chop
    if (hitOrgans.has('brain') || (region === 'head_face' && result.maxDepthCm >= 1.4)) {
      const isBrain = hitOrgans.has('brain');
      const base = Math.min(1, (isBrain ? 0.94 : 0.76) * severityScale);
      addOrificeContrib(contributions, 'nostril_left', base * 0.88 * leftBias, 'arterial');
      addOrificeContrib(contributions, 'nostril_right', base * 0.88 * rightBias, 'arterial');
      addOrificeContrib(contributions, 'mouth_center', base * 0.84, 'arterial');
      addOrificeContrib(contributions, 'mouth_left', base * 0.78 * leftBias, 'arterial');
      addOrificeContrib(contributions, 'mouth_right', base * 0.78 * rightBias, 'arterial');
      addOrificeContrib(contributions, 'ear_left', base * (isBrain ? 0.88 : 0.54) * leftBias, 'arterial');
      addOrificeContrib(contributions, 'ear_right', base * (isBrain ? 0.88 : 0.54) * rightBias, 'arterial');
      if (isBrain || result.maxDepthCm >= 3.2) {
        addOrificeContrib(contributions, 'eye_left', base * 0.65 * leftBias, 'arterial');
        addOrificeContrib(contributions, 'eye_right', base * 0.65 * rightBias, 'arterial');
        syndromeSet.add('hemolacria');
      }
      syndromeSet.add('epistaxis');
      syndromeSet.add('otorrhagia');
    }

    // 2. Deep Neck / Throat Slash (Trachea/Carotid) OR Lungs / Heart / Aorta Slash -> Frothy Hemoptysis
    if (
      (region === 'neck' && result.maxDepthCm >= 1.6) ||
      hitOrgans.has('lungs') ||
      hitOrgans.has('heart') ||
      hitOrgans.has('aorta')
    ) {
      const base = Math.min(1, (region === 'neck' ? 0.94 : 0.86) * severityScale);
      addOrificeContrib(contributions, 'mouth_center', base * 0.95, 'frothy');
      addOrificeContrib(contributions, 'mouth_left', base * 0.86 * leftBias, 'frothy');
      addOrificeContrib(contributions, 'mouth_right', base * 0.86 * rightBias, 'frothy');
      if (base >= 0.65) {
        addOrificeContrib(contributions, 'nostril_left', base * 0.48, 'frothy');
        addOrificeContrib(contributions, 'nostril_right', base * 0.48, 'frothy');
        syndromeSet.add('epistaxis');
      }
      syndromeSet.add('hemoptysis');
    }

    // 3. Deep Upper-GI / Abdominal Viscera Slash -> Hematemesis (mouth bleeding)
    if (hitOrgans.has('esophagus') || hitOrgans.has('stomach') || hitOrgans.has('duodenum')) {
      const base = Math.min(1, 0.84 * severityScale);
      addOrificeContrib(contributions, 'mouth_center', base * 0.86, 'venous_gi');
      addOrificeContrib(contributions, 'mouth_left', base * 0.78, 'venous_gi');
      addOrificeContrib(contributions, 'mouth_right', base * 0.78, 'venous_gi');
      syndromeSet.add('hematemesis');
    } else if ((hitOrgans.has('liver') || hitOrgans.has('spleen')) && result.maxDepthCm >= 3.0) {
      const base = Math.min(0.84, 0.70 * severityScale);
      addOrificeContrib(contributions, 'mouth_center', base * 0.80, 'venous_gi');
      addOrificeContrib(contributions, 'mouth_left', base * 0.76 * leftBias, 'venous_gi');
      addOrificeContrib(contributions, 'mouth_right', base * 0.76 * rightBias, 'venous_gi');
      syndromeSet.add('hematemesis');
    } else if (
      result.maxDepthCm >= 3.5 &&
      (hitOrgans.has('pancreas') ||
        hitOrgans.has('gallbladder') ||
        hitOrgans.has('smallIntestine') ||
        hitOrgans.has('largeIntestine'))
    ) {
      const base = Math.min(0.76, 0.62 * severityScale);
      addOrificeContrib(contributions, 'mouth_center', base * 0.74, 'venous_gi');
      addOrificeContrib(contributions, 'mouth_left', base * 0.70 * leftBias, 'venous_gi');
      addOrificeContrib(contributions, 'mouth_right', base * 0.70 * rightBias, 'venous_gi');
      syndromeSet.add('hematemesis');
    }

    if (Object.keys(contributions).length === 0) {
      this.recomputeAllOrificeVisuals(false);
      return;
    }

    const totalSteps = Math.max(1, result.arcPoints.length - 1);
    const stepFrac =
      result.majorVesselStepIndex >= 0 ? clamp01(result.majorVesselStepIndex / totalSteps) : 0.24;
    const appearAtU = Math.max(0.27, Math.min(0.62, 0.25 + stepFrac * 0.42));

    const pendingBurst = this.buildPendingBurst(contributions, severityScale);
    if (pendingBurst && !this.headDetached) {
      pendingBurst.fired = true;
      this.fireOrificeBurst(pendingBurst, woundId);
    }

    this.pushTraumaEvent({
      id: woundId,
      mode: 'slash',
      appearAtU,
      fullRevealU: 0.75,
      isLatestInMode: true,
      isEmbedded: false,
      withdrawalSurgeRemainingSec: 0,
      liveGrowthProgress: 0.55,
      contributions,
      syndromes: Array.from(syndromeSet),
      pendingBurst,
    });

    this.recomputeAllOrificeVisuals(false);
  }

  /**
   * Handles complete biomechanical dismemberment.
   * - On `torso_waist` bisection: re-parents all facial orifice rigs (`bodyRoot`) directly to
   *   `severedUpperNode`, stops old standing vertical chin-to-floor drips, and automatically
   *   triggers severe Hemoptysis/Hematemesis (mouth) + Epistaxis (nose) synchronized with Slow-Mo.
   * - On `neck_head` decapitation: attaches active facial orifice rigs to `severedHeadNode`
   *   (or hides standing face blood cleanly if no severed node is provided).
   */
  recordDismemberment(
    zone: SeverableZoneId,
    severedNode?: TransformNode | null,
    woundId?: string,
    severedOrganIds?: readonly OrganId[]
  ): void {
    if (zone !== 'neck_head' && zone !== 'torso_waist') return;

    this.headDetached = true;
    this.stopStandingVerticalDrips = true;
    this.clearAirborneDroplets();

    // Detach any prior floor pool / cheek trickle state before attaching to new severed node
    this.disposeHeadSideFloorPool();
    this.severedPartLanded = false;
    this.severedLandedSettled = false;
    this.fallenCheekProgress = 0;
    this.headSidePoolScale = 0;
    this.settleStableSec = 0;

    if (severedNode && !severedNode.isDisposed()) {
      this.reparentBodyRootPreservingWorld(severedNode);
      this.attachedSeveredNode = severedNode;
      this.attachedSeverZone = zone;
    } else {
      this.attachedSeveredNode = null;
      this.attachedSeverZone = null;
    }

    const severOrgans = new Set<OrganId>(severedOrganIds ?? []);

    if (zone === 'torso_waist' && this.attachedSeveredNode) {
      // Trigger severe Hemoptysis + Hematemesis (mouth) + Epistaxis (nose) automatically on bisection
      this.finalizePreviousEventsInMode('slash');
      this.activeReplayMode = 'slash';
      this.modeReplayState.slash.progress = 1;
      this.modeReplayState.slash.playing = false;

      const contributions: Partial<Record<FacialOrificeId, OrificeContribution>> = {};
      addOrificeContrib(contributions, 'mouth_center', 0.96, 'frothy');
      addOrificeContrib(contributions, 'mouth_left', 0.92, 'venous_gi');
      addOrificeContrib(contributions, 'mouth_right', 0.92, 'venous_gi');
      addOrificeContrib(contributions, 'nostril_left', 0.86, 'arterial');
      addOrificeContrib(contributions, 'nostril_right', 0.86, 'arterial');

      const syndromes = new Set<OrificeSyndromeId>(['hemoptysis', 'hematemesis', 'epistaxis']);
      if (severOrgans.has('lungs') || severOrgans.has('esophagus')) {
        addOrificeContrib(contributions, 'mouth_center', 1.0, 'frothy');
        syndromes.add('hemoptysis');
      }
      if (
        severOrgans.has('stomach') ||
        severOrgans.has('liver') ||
        severOrgans.has('spleen') ||
        severOrgans.has('smallIntestine') ||
        severOrgans.has('largeIntestine')
      ) {
        addOrificeContrib(contributions, 'mouth_left', 0.96, 'venous_gi');
        addOrificeContrib(contributions, 'mouth_right', 0.96, 'venous_gi');
        syndromes.add('hematemesis');
      }

      const evId = woundId ?? `torso_bisection_orifice_${++this.eventSeq}`;
      this.bisectionEventId = evId;

      this.pushTraumaEvent({
        id: evId,
        mode: 'slash',
        appearAtU: 0.52,
        fullRevealU: 0.78,
        isLatestInMode: true,
        isEmbedded: false,
        withdrawalSurgeRemainingSec: 0,
        liveGrowthProgress: 0.68,
        contributions,
        syndromes: Array.from(syndromes),
        pendingBurst: null,
      });
    } else if (zone === 'neck_head' && this.attachedSeveredNode && (this.events.length === 0 || severOrgans.size > 0)) {
      // Oral/nasal bleeding on severed head reinforced by severed real 3D organs
      const contributions: Partial<Record<FacialOrificeId, OrificeContribution>> = {};
      addOrificeContrib(contributions, 'mouth_center', 0.84, 'frothy');
      addOrificeContrib(contributions, 'mouth_left', 0.78, 'arterial');
      addOrificeContrib(contributions, 'mouth_right', 0.78, 'arterial');
      addOrificeContrib(contributions, 'nostril_left', 0.68, 'arterial');
      addOrificeContrib(contributions, 'nostril_right', 0.68, 'arterial');

      const syndromes = new Set<OrificeSyndromeId>(['epistaxis', 'hemoptysis']);
      if (severOrgans.has('brain')) {
        addOrificeContrib(contributions, 'ear_left', 0.78, 'arterial');
        addOrificeContrib(contributions, 'ear_right', 0.78, 'arterial');
        addOrificeContrib(contributions, 'eye_left', 0.56, 'arterial');
        addOrificeContrib(contributions, 'eye_right', 0.56, 'arterial');
        syndromes.add('otorrhagia');
        syndromes.add('hemolacria');
      }
      if (severOrgans.has('esophagus')) {
        syndromes.add('hematemesis');
      }

      const evId = woundId ?? `neck_sever_orifice_${++this.eventSeq}`;
      this.bisectionEventId = evId;
      this.pushTraumaEvent({
        id: evId,
        mode: 'slash',
        appearAtU: 0.52,
        fullRevealU: 0.78,
        isLatestInMode: true,
        isEmbedded: false,
        withdrawalSurgeRemainingSec: 0,
        liveGrowthProgress: 0.58,
        contributions,
        syndromes: Array.from(syndromes),
        pendingBurst: null,
      });
    }

    this.recomputeAllOrificeVisuals(true);
  }

  /** Called by scene manager when a severed upper torso or head strikes `floorY`. */
  notifySeveredPartLanded(zone: SeverableZoneId, _landingPosWorld?: Vector3): void {
    if (this.attachedSeverZone === zone && this.attachedSeveredNode) {
      this.severedPartLanded = true;
    }
  }

  /**
   * Commits the latest mode's replay state to final `u = 1.0` so switching modes or starting a new
   * attack while Slow-Mo is paused NEVER leaves committed orifice bleeding hidden.
   */
  commitLatestToFinal(): void {
    this.finalizePreviousEventsInMode('firearm');
    this.finalizePreviousEventsInMode('stab');
    this.finalizePreviousEventsInMode('slash');
    this.modeReplayState.firearm.progress = 1;
    this.modeReplayState.firearm.playing = false;
    this.modeReplayState.stab.progress = 1;
    this.modeReplayState.stab.playing = false;
    this.modeReplayState.slash.progress = 1;
    this.modeReplayState.slash.playing = false;
    this.recomputeAllOrificeVisuals(true);
    this.syncFallenCheekAndPoolVisuals();
  }

  private canRenderFacialBlood(): boolean {
    if (!this.headDetached) return true;
    return this.attachedSeveredNode !== null && !this.attachedSeveredNode.isDisposed();
  }

  private reparentBodyRootPreservingWorld(targetParent: TransformNode): void {
    if (this.bodyRoot.isDisposed() || targetParent.isDisposed()) return;
    this.bodyRoot.computeWorldMatrix(true);
    targetParent.computeWorldMatrix(true);
    const invTarget = Matrix.Invert(targetParent.getWorldMatrix());
    const relMat = this.bodyRoot.getWorldMatrix().multiply(invTarget);
    const scl = new Vector3();
    const rot = new Quaternion();
    const pos = new Vector3();
    relMat.decompose(scl, rot, pos);
    this.bodyRoot.parent = targetParent;
    this.bodyRoot.position.copyFrom(pos);
    this.bodyRoot.rotationQuaternion = rot;
    this.bodyRoot.scaling.copyFrom(scl);
  }

  private restoreBodyRootToSubjectRig(): void {
    if (this.bodyRoot.isDisposed()) return;
    this.bodyRoot.parent = this.subjectRig;
    this.bodyRoot.position.set(0, 0, 0);
    this.bodyRoot.rotationQuaternion = null;
    this.bodyRoot.rotation.set(0, 0, 0);
    this.bodyRoot.scaling.set(1, 1, 1);
  }

  private disposeHeadSideFloorPool(): void {
    if (this.headSideFloorPool && !this.headSideFloorPool.isDisposed()) {
      this.headSideFloorPool.material = null;
      this.headSideFloorPool.dispose(false, false);
    }
    this.headSideFloorPool = null;
  }

  private getBisectionReplayGate(): number {
    if (!this.bisectionEventId) return 1.0;
    for (let i = 0; i < this.events.length; i++) {
      if (this.events[i].id === this.bisectionEventId) {
        return this.getEventReplayGate(this.events[i]);
      }
    }
    return 1.0;
  }

  private syncFallenCheekAndPoolVisuals(): void {
    const canShow =
      this.bound &&
      this.attachedSeveredNode !== null &&
      !this.attachedSeveredNode.isDisposed() &&
      this.severedLandedSettled;
    const gate = canShow ? this.getBisectionReplayGate() : 0;
    const active = canShow && gate > 0.015;

    const showLeft = active && this.fallenCheekSide === 'left';
    const showRight = active && this.fallenCheekSide === 'right';
    const reveal = clamp01(this.fallenCheekProgress * gate);

    this.applyRibbonReveal(this.cheekTrickleLeft, showLeft, reveal, this.matStreakVenousGi);
    this.applyRibbonReveal(this.cheekTrickleRight, showRight, reveal, this.matStreakVenousGi);

    if (this.headSideFloorPool && !this.headSideFloorPool.isDisposed()) {
      const poolVisible = active && this.headSidePoolScale > 0.02;
      this.headSideFloorPool.isVisible = poolVisible;
      if (poolVisible) {
        const s = Math.max(0.18, this.headSidePoolScale * gate);
        this.headSideFloorPool.scaling.set(s, s * 0.88, 1);
      }
    }
  }

  // ==========================================================================
  // Slow-Mo Playback, Scrubbing, Time-Lapse & Graphics Controls
  // ==========================================================================

  /**
   * Synchronizes the latest attack's facial orifice bleeding deterministically to
   * normalized Slow-Mo timeline progress `progress01 ∈ [0, 1]` across Firearm, Stab, and Slash.
   * Earlier committed wounds remain 100% visible and untouched.
   */
  syncReplayProgress(
    mode: SimulatorMode,
    progress01: number,
    playing?: boolean,
    speed?: SlowMoSpeed
  ): void {
    const u = clamp01(progress01);
    this.activeReplayMode = mode;
    const st = this.modeReplayState[mode];
    const prevU = st.progress;
    st.progress = u;
    if (playing !== undefined) st.playing = playing;
    if (speed !== undefined) st.speed = speed;

    // Check latest event in this mode for burst firing / rewind re-arming
    for (let i = 0; i < this.events.length; i++) {
      const ev = this.events[i];
      if (ev.mode !== mode || !ev.isLatestInMode) continue;

      if (u < ev.appearAtU) {
        // Rewound before impact -> re-arm expulsion burst and clear droplets from this event
        if (ev.pendingBurst && ev.pendingBurst.fired) {
          ev.pendingBurst.fired = false;
        }
        if (prevU >= ev.appearAtU) {
          this.clearDropletsForEvent(ev.id);
        }
      } else if (ev.pendingBurst && !ev.pendingBurst.fired && !this.stopStandingVerticalDrips) {
        ev.pendingBurst.fired = true;
        this.fireOrificeBurst(ev.pendingBurst, ev.id);
      }
    }

    this.recomputeAllOrificeVisuals(false);
    this.syncFallenCheekAndPoolVisuals();
  }

  setTimeLapseMinutes(minutes: number): void {
    this.timeLapseMinutes = Math.max(0, Math.min(30, Number.isFinite(minutes) ? minutes : 0));
    this.recomputeAllOrificeVisuals(false);
  }

  setGraphicsMode(mode: GraphicsQualityMode): void {
    this.graphicsMode = mode;
    this.recomputeAllOrificeVisuals(true);
  }

  // ==========================================================================
  // Per-Frame Update (Slow-Mo Time Dilation, ATLS Class IV, Fallen Head Landing)
  // ==========================================================================

  update(dtRaw: number, currentVitals: VitalsSnapshot, instant = false): void {
    if (!this.bound) return;
    const dt = Math.max(0, Math.min(dtRaw, 0.1));

    // Determine whether we are actively scrubbing/replaying in Slow-Mo
    const activeState = this.modeReplayState[this.activeReplayMode];
    const isMidReplay = activeState.progress < 0.995;
    const isPausedMidReplay = isMidReplay && !activeState.playing;
    const effectiveTimeScale = isPausedMidReplay
      ? 0
      : isMidReplay
        ? SLOW_MO_TIME_SCALE[activeState.speed]
        : 1.0;
    const simDt = dt * effectiveTimeScale;

    this.pulseClockSec += simDt;

    // 1. Update airborne orifice droplets (frothy spray & chin gravity drips) with Slow-Mo time dilation
    if (simDt > 0) {
      for (let i = this.droplets.length - 1; i >= 0; i--) {
        const d = this.droplets[i];
        d.age += simDt;
        if (d.impact && d.age >= d.impact.age) {
          // Landed on the chest skin / clothing: leave a glossy stain on the exact hit surface
          this.spawnMouthStain(d.impact, d.baseRadius, d.sourceEventId);
          if (!d.mesh.isDisposed()) d.mesh.dispose(false, false);
          this.droplets.splice(i, 1);
          continue;
        }
        if (d.age >= d.lifetime || d.mesh.position.y <= 0.004) {
          if (!d.mesh.isDisposed()) d.mesh.dispose(false, false);
          this.droplets.splice(i, 1);
          continue;
        }
        d.velocity.y -= d.gravity * simDt;
        d.mesh.position.addInPlaceFromFloats(
          d.velocity.x * simDt,
          d.velocity.y * simDt,
          d.velocity.z * simDt
        );
        const lifeFrac = Math.max(0.2, 1 - d.age / d.lifetime);
        d.mesh.scaling.set(lifeFrac * 0.8, lifeFrac * 1.45, lifeFrac * 0.8);
      }
      this.updateStainTrickles(simDt);
    }

    const canRender = this.canRenderFacialBlood();

    // 2. Evaluate ATLS Shock Class IV state (reversible with Time-Lapse & gated on pre-impact Slow-Mo)
    const gatePreImpact = this.isPreImpactCleanFrame();
    const class4Target =
      canRender && !gatePreImpact && currentVitals.atlsClass === 4
        ? this.computeAtlsClass4Severity(currentVitals)
        : 0;

    // Fast tracking when scrubbing Time-Lapse or exiting Class IV, smooth ramp during live play
    const prevShock = this.currentShockFactor;
    if (instant) {
      this.currentShockFactor = class4Target;
    } else {
      const shockLerp = Math.min(1, dt * (class4Target > this.currentShockFactor ? 3.2 : 6.0));
      this.currentShockFactor += (class4Target - this.currentShockFactor) * shockLerp;
      if (Math.abs(this.currentShockFactor - class4Target) < 0.004) {
        this.currentShockFactor = class4Target;
      }
    }
    this.atlsClass4Active = this.currentShockFactor > 0.02;

    // 3. Advance live post-impact trickle growth & stab withdrawal surge
    let anyGrowthChanged = Math.abs(this.currentShockFactor - prevShock) > 0.001;
    if (simDt > 0 && canRender) {
      for (let i = 0; i < this.events.length; i++) {
        const ev = this.events[i];
        const gate = this.getEventReplayGate(ev);
        if (gate <= 0.01) continue;

        let surgeMult = 1.0;
        if (ev.withdrawalSurgeRemainingSec > 0) {
          ev.withdrawalSurgeRemainingSec = Math.max(0, ev.withdrawalSurgeRemainingSec - simDt);
          surgeMult = 2.4;
        }
        const tamponadeMult = ev.mode === 'stab' ? (ev.isEmbedded ? 1.0 : 1.8) : 1.0;
        const maxLive = ev.mode === 'stab' && ev.isEmbedded ? 0.72 : 1.0;
        if (ev.liveGrowthProgress < maxLive) {
          ev.liveGrowthProgress = Math.min(
            maxLive,
            ev.liveGrowthProgress + simDt * 0.095 * tamponadeMult * surgeMult
          );
          anyGrowthChanged = true;
        }
      }
    }

    if (anyGrowthChanged) {
      this.recomputeAllOrificeVisuals(false);
    }

    // 4a. Standing vertical chin/jaw overhang gravity drips (STOPPED automatically on torso_waist / neck_head)
    if (simDt > 0 && !this.stopStandingVerticalDrips && canRender) {
      this.bodyRoot.computeWorldMatrix(false);
      const bodyWorld = this.bodyRoot.getWorldMatrix();

      const hrFactor = currentVitals.hrBpm > 10 ? Math.max(0.45, Math.min(1.6, currentVitals.hrBpm / 75)) : 0.35;
      const rrCyclesPerSec = Math.max(0.18, Math.min(0.8, currentVitals.rrPerMin / 60));
      const breathWave = 0.5 + 0.5 * Math.sin(this.pulseClockSec * rrCyclesPerSec * Math.PI * 2);

      for (const rig of this.orificeRigs.values()) {
        const reveal = this.channelReveal.get(rig.id) ?? 0;
        const intensity = this.channelIntensity.get(rig.id) ?? 0;
        const kind = this.channelKind.get(rig.id) ?? 'arterial';

        // Subtle frothy lip foam breathing pulse on active hemoptysis
        if (rig.frothDisc && rig.frothDisc.isVisible && !rig.frothDisc.isDisposed()) {
          const pulseScale = rig.frothMaxScale * Math.min(1, reveal * 1.15) * (0.90 + 0.14 * breathWave);
          rig.frothDisc.scaling.set(pulseScale, pulseScale * 0.86, 1);
        }

        // Overhang gravity drip off chin/jaw once trickle reaches tip
        if (rig.overhangLocal && reveal >= rig.overhangTriggerProgress && intensity >= 0.32) {
          const baseInterval =
            kind === 'frothy' ? 0.85 : kind === 'arterial' ? 0.95 : kind === 'venous_gi' ? 1.25 : 1.75;
          const interval = baseInterval / (0.65 + 0.55 * intensity * hrFactor);
          rig.dripTimerSec += simDt;
          if (rig.dripTimerSec >= interval) {
            rig.dripTimerSec = 0;
            Vector3.TransformCoordinatesToRef(rig.overhangLocal, bodyWorld, this.scratchWorldPos);
            // Chin drip tip: falls under real gravity with a slight seeded scatter, nudged back toward the
            // torso so it strikes the collarbone / chest / dress (Gun + Stab share this path)
            const eventId = this.getLatestEventIdForMode(this.activeReplayMode);
            const dripRng = createSeededRng(seedFromString(eventId ?? `chin_${rig.id}`, ++this.chinDripSeq));
            this.computeTorsoInwardWorld(this.scratchSideWorld);
            this.scratchDir.set(0, -1, 0).addInPlace(this.scratchSideWorld.scale(0.12)).normalize();
            this.spawnDropletBurst(
              this.scratchWorldPos,
              this.scratchDir,
              1,
              0.1,
              0.12,
              kind,
              0.0028,
              eventId,
              dripRng,
              true
            );
          }
        }
      }
    }

    // 4b. Fallen upper-torso / severed-head landing: subtle side-of-cheek gravity trickle + head-side floor pool
    if (this.attachedSeveredNode && !this.attachedSeveredNode.isDisposed()) {
      const mouthRig = this.orificeRigs.get('mouth_center');
      if (mouthRig) {
        this.bodyRoot.computeWorldMatrix(false);
        const bodyWorld = this.bodyRoot.getWorldMatrix();
        Vector3.TransformCoordinatesToRef(mouthRig.anchorLocal, bodyWorld, this.scratchWorldPos);
        const mouthY = this.scratchWorldPos.y;

        if (!this.severedLandedSettled) {
          const isLowEnough = this.severedPartLanded ? mouthY <= 0.32 : mouthY <= 0.24;
          if (isLowEnough) {
            const dy = Math.abs(mouthY - this.prevMouthWorldY);
            if (dy < 0.003 || instant) {
              this.settleStableSec += instant ? 0.5 : dt;
            } else {
              this.settleStableSec = 0;
            }
            if (this.settleStableSec >= 0.14) {
              this.severedLandedSettled = true;
              // Determine which cheek side faces the floor using world gravity in bodyRoot local space
              bodyWorld.invertToRef(this.scratchInvMat);
              Vector3.TransformNormalToRef(GRAVITY_DOWN, this.scratchInvMat, this.scratchLocalDown);
              this.fallenCheekSide = this.scratchLocalDown.x < 0 ? 'left' : 'right';

              // Spawn small glossy dark-crimson head-side floor blood pool beside resting fallen head
              if (!this.headSideFloorPool) {
                const sideSign = this.fallenCheekSide === 'left' ? -1 : 1;
                this.scratchDir.set(sideSign, 0, 0);
                Vector3.TransformNormalToRef(this.scratchDir, bodyWorld, this.scratchSideWorld);
                const sideHorizLen = Math.hypot(this.scratchSideWorld.x, this.scratchSideWorld.z);
                const offX = sideHorizLen > 1e-4 ? (this.scratchSideWorld.x / sideHorizLen) * 0.055 : 0.04;
                const offZ = sideHorizLen > 1e-4 ? (this.scratchSideWorld.z / sideHorizLen) * 0.055 : 0.04;

                const pool = MeshBuilder.CreateDisc(
                  `orifice_head_side_pool_${++this.eventSeq}`,
                  { radius: 0.115, tessellation: 24 },
                  this.scene
                );
                pool.rotation.x = Math.PI / 2;
                pool.position.set(
                  this.scratchWorldPos.x + offX,
                  0.0033,
                  this.scratchWorldPos.z + offZ
                );
                pool.material = this.matHeadFloorPool;
                pool.isPickable = false;
                pool.isVisible = false;
                pool.metadata = { isBloodVisual: true, isOrificeBloodVisual: true };
                pool.parent = this.worldRoot;
                this.headSideFloorPool = pool;
              }
            }
          }
          this.prevMouthWorldY = mouthY;
        }

        if (this.severedLandedSettled) {
          let changed = false;
          if (this.fallenCheekProgress < 1) {
            this.fallenCheekProgress = instant
              ? 1
              : Math.min(1, this.fallenCheekProgress + (simDt > 0 ? simDt : dt) * 0.65);
            changed = true;
          }
          if (this.headSidePoolScale < 1) {
            this.headSidePoolScale = instant
              ? 1
              : Math.min(1, this.headSidePoolScale + (simDt > 0 ? simDt : dt) * 0.48);
            changed = true;
          }
          if (changed || instant) {
            this.syncFallenCheekAndPoolVisuals();
          }
        }
      }
    }
  }

  // ==========================================================================
  // Visual State Evaluation (O(9) Constant Time, Zero Z-Fighting)
  // ==========================================================================

  private computeAtlsClass4Severity(vitals: VitalsSnapshot): number {
    // Base 0.45 at 40% loss -> 1.0 at >=52% loss or agonal arrest (statusColor === 'black' / HR <= 45)
    const lossRamp = clamp01((vitals.bloodLossPct - 39) / 14);
    const arrestBoost = vitals.statusColor === 'black' || vitals.hrBpm <= 45 ? 0.35 : 0;
    return clamp01(0.42 + lossRamp * 0.58 + arrestBoost);
  }

  /**
   * Returns true if the ONLY recorded trauma in the current session is an un-impacted
   * latest replay frame (`u < appearAtU`), preventing ATLS Class IV from appearing at `u = 0`
   * before the bullet/blade even contacts the character.
   */
  private isPreImpactCleanFrame(): boolean {
    const modeState = this.modeReplayState[this.activeReplayMode];
    if (modeState.progress >= 0.995) return false;

    let hasCommittedPrior = false;
    let hasLatestBeforeImpact = false;
    for (let i = 0; i < this.events.length; i++) {
      const ev = this.events[i];
      if (ev.mode === this.activeReplayMode && ev.isLatestInMode) {
        if (modeState.progress < ev.appearAtU) {
          hasLatestBeforeImpact = true;
        }
      } else {
        hasCommittedPrior = true;
      }
    }

    if (hasLatestBeforeImpact && !hasCommittedPrior) return true;

    // Also gate pure ATLS Class IV when total events === 0 and latest firearm/melee shot is before contact
    const contactThreshold = this.activeReplayMode === 'firearm' ? 0.35 : 0.25;
    if (this.events.length === 0 && modeState.progress < contactThreshold) {
      return true;
    }
    return false;
  }

  private getEventReplayGate(ev: OrificeTraumaEvent): number {
    if (!ev.isLatestInMode || ev.mode !== this.activeReplayMode) {
      return 1.0;
    }
    const u = this.modeReplayState[ev.mode].progress;
    if (u < ev.appearAtU) return 0;
    if (u >= ev.fullRevealU) return 1.0;
    const span = Math.max(0.05, ev.fullRevealU - ev.appearAtU);
    return clamp01((u - ev.appearAtU) / span);
  }

  private recomputeAllOrificeVisuals(force: boolean): void {
    if (!this.bound) return;

    const timeLapseT01 = Math.pow(Math.min(1, this.timeLapseMinutes / 30), 0.62);
    const canRender = this.canRenderFacialBlood();

    for (const id of ALL_ORIFICE_IDS) {
      let bestReveal = 0;
      let bestIntensity = 0;
      let bestKind: OrificeBloodKind = 'arterial';
      let bestKindScore = 0;

      if (canRender) {
        // 1. Accumulate trauma-specific events (Firearm, Stab, Slash, Torso Bisection)
        for (let i = 0; i < this.events.length; i++) {
          const ev = this.events[i];
          const contrib = ev.contributions[id];
          if (!contrib) continue;

          const replayGate = this.getEventReplayGate(ev);
          if (replayGate <= 0.001) continue;

          const targetGrowth = Math.max(timeLapseT01, ev.liveGrowthProgress, 0.28);
          const effectiveReveal = clamp01(targetGrowth * replayGate * (0.55 + 0.45 * contrib.intensity));
          const effectiveIntensity = clamp01(contrib.intensity * (0.4 + 0.6 * replayGate));

          if (effectiveReveal > bestReveal) bestReveal = effectiveReveal;
          if (effectiveIntensity > bestIntensity) bestIntensity = effectiveIntensity;

          const score = BLOOD_KIND_PRIORITY[contrib.bloodKind] * 0.55 + effectiveIntensity;
          if (score > bestKindScore) {
            bestKindScore = score;
            bestKind = contrib.bloodKind;
          }
        }

        // 2. Blend ATLS Shock Class IV coagulopathic orifice oozing (reversible!)
        if (this.currentShockFactor > 0.01) {
          const shockWeight = this.getAtlsClass4OrificeWeight(id, this.currentShockFactor);
          if (shockWeight > 0.01) {
            const shockReveal = clamp01(
              shockWeight * Math.max(0.45, 0.55 + 0.45 * timeLapseT01)
            );
            if (shockReveal > bestReveal) bestReveal = shockReveal;
            if (shockWeight > bestIntensity) bestIntensity = shockWeight;
            if (bestKindScore === 0) {
              bestKind = 'coagulopathic';
              bestKindScore = 0.5;
            }
          }
        }
      }

      this.channelReveal.set(id, bestReveal);
      this.channelIntensity.set(id, bestIntensity);
      this.channelKind.set(id, bestKind);

      const rig = this.orificeRigs.get(id);
      if (rig) {
        this.applyRigVisualState(rig, bestReveal, bestIntensity, bestKind, force);
      }
    }
  }

  private getAtlsClass4OrificeWeight(id: FacialOrificeId, shock01: number): number {
    switch (id) {
      case 'mouth_left':
      case 'mouth_right':
        return shock01 * 0.88;
      case 'nostril_left':
      case 'nostril_right':
        return shock01 * 0.72;
      case 'mouth_center':
        return shock01 >= 0.55 ? clamp01((shock01 - 0.45) / 0.55) * 0.68 : 0;
      case 'eye_left':
      case 'eye_right':
        return shock01 >= 0.62 ? clamp01((shock01 - 0.58) / 0.42) * 0.54 : 0;
      case 'ear_left':
      case 'ear_right':
        return 0; // Otorrhagia is reserved for cranial/basilar skull trauma, not pure systemic shock
    }
  }

  private getMaterialsForKind(kind: OrificeBloodKind): {
    streak: PBRMaterial;
    pool: PBRMaterial;
    drop: PBRMaterial;
  } {
    switch (kind) {
      case 'frothy':
        return {
          streak: this.matStreakFrothy,
          pool: this.matPoolFrothy,
          drop: this.matDropFrothy,
        };
      case 'venous_gi':
        return {
          streak: this.matStreakVenousGi,
          pool: this.matPoolVenousGi,
          drop: this.matDropVenousGi,
        };
      case 'coagulopathic':
        return {
          streak: this.matStreakCoagulopathic,
          pool: this.matPoolCoagulopathic,
          drop: this.matDropCoagulopathic,
        };
      case 'arterial':
      default:
        return {
          streak: this.matStreakArterial,
          pool: this.matPoolArterial,
          drop: this.matDropArterial,
        };
    }
  }

  private applyRigVisualState(
    rig: OrificeAnchorRig,
    reveal01: number,
    intensity01: number,
    kind: OrificeBloodKind,
    force: boolean
  ): void {
    if (
      !force &&
      Math.abs(rig.lastAppliedReveal - reveal01) < 0.003 &&
      Math.abs(rig.lastAppliedIntensity - intensity01) < 0.003 &&
      rig.lastAppliedKind === kind
    ) {
      return;
    }

    rig.lastAppliedReveal = reveal01;
    rig.lastAppliedIntensity = intensity01;
    rig.lastAppliedKind = kind;

    const visible = reveal01 > 0.012 && this.canRenderFacialBlood();
    const mats = this.getMaterialsForKind(kind);

    // 1. Orifice opening pool / meniscus disc
    if (!rig.poolDisc.isDisposed()) {
      rig.poolDisc.isVisible = visible;
      if (visible) {
        if (rig.poolDisc.material !== mats.pool) rig.poolDisc.material = mats.pool;
        const poolRamp = Math.min(1, reveal01 * 2.4);
        const s = rig.poolMaxScale * (0.35 + 0.65 * poolRamp) * (0.72 + 0.28 * intensity01);
        rig.poolDisc.scaling.set(s, s * 0.84, 1);
        rig.poolDisc.visibility = Math.min(1, 0.35 + 0.65 * poolRamp);
      } else {
        rig.poolDisc.visibility = 0;
      }
    }

    // 2. Frothy oral foam overlay (only when mouth has active pulmonary hemoptysis)
    if (rig.frothDisc && !rig.frothDisc.isDisposed()) {
      const showFroth = visible && kind === 'frothy' && intensity01 >= 0.30;
      rig.frothDisc.isVisible = showFroth;
      if (showFroth) {
        const frothRamp = Math.min(1, reveal01 * 1.9);
        const s = rig.frothMaxScale * (0.4 + 0.6 * frothRamp) * (0.78 + 0.22 * intensity01);
        rig.frothDisc.scaling.set(s, s * 0.86, 1);
        rig.frothDisc.visibility = Math.min(0.92, 0.3 + 0.62 * frothRamp * intensity01);
      } else {
        rig.frothDisc.visibility = 0;
      }
    }

    // 3. Surface-hugging trickle ribbons (progressive zero-raycast subMeshes[0].indexCount reveal)
    // On fallen severed head, cap standing vertical chin-down streaks slightly shorter so cheek gravity dominates
    const streakReveal = this.stopStandingVerticalDrips ? Math.min(reveal01, 0.58) : reveal01;
    this.applyRibbonReveal(rig.primaryRibbon, visible, streakReveal, mats.streak);
    const allowSat = visible && this.graphicsMode === 'high' && intensity01 >= 0.58;
    this.applyRibbonReveal(rig.satelliteRibbon, allowSat, streakReveal, mats.streak);
  }

  private applyRibbonReveal(
    ribbon: OrificeRibbonVisual | null,
    visible: boolean,
    reveal01: number,
    mat: PBRMaterial
  ): void {
    if (!ribbon || ribbon.mesh.isDisposed() || ribbon.mesh.subMeshes.length === 0) return;
    if (!visible) {
      ribbon.mesh.isVisible = false;
      ribbon.mesh.subMeshes[0].indexCount = 0;
      return;
    }
    const span = Math.max(0.05, ribbon.endProgress - ribbon.startProgress);
    const localU = clamp01((reveal01 - ribbon.startProgress) / span);
    if (localU <= 0.006) {
      ribbon.mesh.isVisible = false;
      ribbon.mesh.subMeshes[0].indexCount = 0;
      return;
    }
    if (ribbon.mesh.material !== mat) ribbon.mesh.material = mat;
    ribbon.mesh.isVisible = true;
    ribbon.mesh.visibility = Math.min(1, 0.32 + 0.68 * Math.min(1, localU * 2.5));
    const segs = Math.max(1, Math.min(ribbon.segmentCount, Math.ceil(localU * ribbon.segmentCount)));
    ribbon.mesh.subMeshes[0].indexCount = segs * ribbon.indicesPerSeg;
  }

  // ==========================================================================
  // Expulsion Bursts & Airborne Droplet Pool (Zero Extra ParticleSystems)
  // ==========================================================================

  private buildPendingBurst(
    contributions: Partial<Record<FacialOrificeId, OrificeContribution>>,
    severityScale: number
  ): PendingOrificeBurst | null {
    const mouth = contributions.mouth_center ?? contributions.mouth_left ?? contributions.mouth_right;
    if (mouth && mouth.intensity >= 0.55) {
      const isFrothy = mouth.bloodKind === 'frothy';
      return {
        orifices: ['mouth_center'],
        bloodKind: mouth.bloodKind,
        count: this.graphicsMode === 'smooth' ? 4 : isFrothy ? 9 : 6,
        speedBase: (isFrothy ? 0.68 : 0.42) * Math.min(1.4, severityScale),
        spreadRad: isFrothy ? 0.52 : 0.36,
        fired: false,
      };
    }

    const noseOrEar: FacialOrificeId[] = [];
    if ((contributions.nostril_left?.intensity ?? 0) >= 0.65) noseOrEar.push('nostril_left');
    if ((contributions.nostril_right?.intensity ?? 0) >= 0.65) noseOrEar.push('nostril_right');
    if ((contributions.ear_left?.intensity ?? 0) >= 0.72) noseOrEar.push('ear_left');
    if ((contributions.ear_right?.intensity ?? 0) >= 0.72) noseOrEar.push('ear_right');
    if (noseOrEar.length > 0) {
      return {
        orifices: noseOrEar,
        bloodKind: 'arterial',
        count: this.graphicsMode === 'smooth' ? 2 : 4,
        speedBase: 0.48 * Math.min(1.4, severityScale),
        spreadRad: 0.38,
        fired: false,
      };
    }
    return null;
  }

  private fireOrificeBurst(
    burst: PendingOrificeBurst,
    eventId: string,
    boost = 1.0,
    fromStab?: boolean
  ): void {
    if (!this.bound || this.headDetached) return;
    this.bodyRoot.computeWorldMatrix(true);
    const bodyWorld = this.bodyRoot.getWorldMatrix();

    const perOrificeCount = Math.max(1, Math.round((burst.count * boost) / burst.orifices.length));
    // Gun + Stab mouth bleed: deterministic (seeded per event) burst + chest/clothing surface collision
    const isStab = fromStab ?? this.events.some((ev) => ev.id === eventId && ev.mode === 'stab');
    const rng = createSeededRng(seedFromString(eventId, Math.round(boost * 100)));
    for (const id of burst.orifices) {
      const rig = this.orificeRigs.get(id);
      if (!rig) continue;
      Vector3.TransformCoordinatesToRef(rig.anchorLocal, bodyWorld, this.scratchWorldPos);
      Vector3.TransformNormalToRef(rig.normalLocal, bodyWorld, this.scratchWorldNorm);
      if (this.scratchWorldNorm.lengthSquared() < 1e-6) this.scratchWorldNorm.set(0, 0, 1);
      else this.scratchWorldNorm.normalize();

      // Slight downward bias so cough/oral mist arcs realistically forward-downward.
      // Stab hemoptysis: weak expulsion that spills over the lip and falls onto the chest/clothing.
      this.scratchDir
        .copyFrom(this.scratchWorldNorm)
        .addInPlaceFromFloats(0, isStab ? -0.85 : -0.18, 0)
        .normalize();

      this.spawnDropletBurst(
        this.scratchWorldPos.add(this.scratchWorldNorm.scale(0.004)),
        this.scratchDir,
        perOrificeCount,
        isStab ? burst.spreadRad * 0.7 : burst.spreadRad,
        burst.speedBase * boost * (isStab ? 0.4 : 1),
        burst.bloodKind,
        burst.bloodKind === 'frothy' ? 0.0034 : 0.0029,
        eventId,
        rng,
        true
      );
    }
  }

  private spawnDropletBurst(
    origin: Vector3,
    dir: Vector3,
    count: number,
    spreadRad: number,
    speedBase: number,
    bloodKind: OrificeBloodKind,
    radiusBase: number,
    sourceEventId: string | null,
    rng: () => number = Math.random,
    collideWithShell = false
  ): void {
    const maxDroplets = this.graphicsMode === 'smooth' ? 14 : 28;
    const mat = this.getMaterialsForKind(bloodKind).drop;

    const dNorm = dir.clone().normalize();
    const ref = Math.abs(dNorm.y) < 0.9 ? this.scratchRefUp : this.scratchRefRight;
    Vector3.CrossToRef(dNorm, ref, this.scratchU);
    this.scratchU.normalize();
    Vector3.CrossToRef(dNorm, this.scratchU, this.scratchV);
    this.scratchV.normalize();

    for (let i = 0; i < count; i++) {
      while (this.droplets.length >= maxDroplets) {
        const oldest = this.droplets.shift();
        if (oldest && !oldest.mesh.isDisposed()) {
          oldest.mesh.dispose(false, false);
        }
      }

      const ang = rng() * Math.PI * 2;
      const cone = (0.12 + rng() * 0.88) * spreadRad;
      const sinC = Math.sin(cone);
      const velDir = new Vector3(
        dNorm.x + this.scratchU.x * Math.cos(ang) * sinC + this.scratchV.x * Math.sin(ang) * sinC,
        dNorm.y + this.scratchU.y * Math.cos(ang) * sinC + this.scratchV.y * Math.sin(ang) * sinC,
        dNorm.z + this.scratchU.z * Math.cos(ang) * sinC + this.scratchV.z * Math.sin(ang) * sinC
      ).normalize();

      const speed = speedBase * (0.45 + rng() * 0.85);
      const radius = radiusBase * (0.68 + rng() * 0.78);
      const lifetime = 0.38 + rng() * 0.36;
      const velocity = velDir.scale(speed);
      const gravity = collideWithShell ? MOUTH_DROP_GRAVITY : 4.6;
      let impact: DropletSurfaceImpact | null = null;
      if (collideWithShell) {
        impact = this.predictShellImpact(origin, velocity, gravity, lifetime);
        if (!impact) {
          // Missed the body (falling into empty air in front of it): nudge slightly back toward the torso plane
          this.computeTorsoInwardWorld(this.scratchSideWorld);
          if (this.scratchSideWorld.lengthSquared() > 0.5) {
            for (const nudge of [0.07, 0.14, 0.24]) {
              const vx = velocity.x + this.scratchSideWorld.x * nudge;
              const vz = velocity.z + this.scratchSideWorld.z * nudge;
              impact = this.predictShellImpact(origin, new Vector3(vx, velocity.y, vz), gravity, lifetime);
              if (impact) {
                velocity.set(vx, velocity.y, vz);
                break;
              }
            }
          }
        }
      }

      const mesh = MeshBuilder.CreateSphere(
        `orifice_drop_${Date.now()}_${i}`,
        { diameter: radius * 2, segments: 4 },
        this.scene
      );
      mesh.position.copyFrom(origin);
      mesh.material = mat;
      mesh.isPickable = false;
      mesh.metadata = { isBloodVisual: true, isOrificeBloodVisual: true };
      mesh.parent = this.worldRoot;

      this.droplets.push({
        mesh,
        sourceEventId,
        velocity,
        age: 0,
        lifetime,
        gravity,
        baseRadius: radius,
        impact,
      });
    }
  }

  private classifyHeightRegion(worldY: number): 'head_face' | 'neck' | 'torso' {
    const minY = this.characterBounds?.min.y ?? 0;
    const h = Math.max(1.2, this.characterBounds?.size.y ?? 1.62);
    const normY = (worldY - minY) / h;
    if (normY >= 0.845) return 'head_face';
    if (normY >= 0.785) return 'neck';
    return 'torso';
  }

  private clearDropletsForEvent(eventId: string): void {
    for (let i = this.droplets.length - 1; i >= 0; i--) {
      if (this.droplets[i].sourceEventId !== eventId) continue;
      if (!this.droplets[i].mesh.isDisposed()) {
        this.droplets[i].mesh.dispose(false, false);
      }
      this.droplets.splice(i, 1);
    }
    // Rewind before impact: stains left by this event's droplets are removed too (re-land on forward play)
    this.clearMouthStains(eventId);
  }

  private getLatestEventIdForMode(mode: SimulatorMode): string | null {
    for (let i = this.events.length - 1; i >= 0; i--) {
      const ev = this.events[i];
      if (ev.mode === mode && ev.isLatestInMode) return ev.id;
    }
    return null;
  }

  /** Horizontal world direction from the face toward the torso plane (= -face forward) */
  private computeTorsoInwardWorld(out: Vector3): Vector3 {
    const rig = this.orificeRigs.get('mouth_center');
    if (rig) {
      this.bodyRoot.computeWorldMatrix(false);
      Vector3.TransformNormalToRef(rig.normalLocal, this.bodyRoot.getWorldMatrix(), out);
      out.y = 0;
      const len = Math.hypot(out.x, out.z);
      if (len > 1e-4) return out.scaleInPlace(-1 / len);
    }
    return out.set(0, 0, 0);
  }

  /**
   * Predicts where a ballistic mouth droplet first meets the outer chest skin / clothing shell.
   * 3 chord raycasts per droplet ONCE at spawn (no per-frame raycasts) -> mobile friendly.
   */
  private predictShellImpact(
    origin: Vector3,
    velocity: Vector3,
    gravity: number,
    lifetime: number
  ): DropletSurfaceImpact | null {
    if (this.surfaceCatchMeshes.size === 0) return null;
    const speed = Math.max(0.05, velocity.length());
    const t0 = Math.min(lifetime * 0.2, STAIN_MIN_TRAVEL / speed);
    const posAt = (t: number, out: Vector3): Vector3 =>
      out.set(
        origin.x + velocity.x * t,
        origin.y + velocity.y * t - 0.5 * gravity * t * t,
        origin.z + velocity.z * t
      );
    const segments = 6;
    const a = new Vector3();
    const b = new Vector3();
    const dir = new Vector3();
    const ray = new Ray(a, dir, 1);
    let ta = t0;
    posAt(ta, a);
    for (let k = 1; k <= segments; k++) {
      const tb = t0 + ((lifetime - t0) * k) / segments;
      posAt(tb, b);
      b.subtractToRef(a, dir);
      const len = dir.length();
      if (len > 1e-5) {
        dir.scaleInPlace(1 / len);
        ray.origin.copyFrom(a);
        ray.direction.copyFrom(dir);
        ray.length = len;
        // Chin/lip contact is already covered by the facial trickle ribbons: catch on neck/chest/clothing only
        let hit: PickingInfo | null = null;
        const hits = this.scene.multiPickWithRay(ray, this.surfaceCatchPredicate) ?? [];
        for (const h of hits) {
          if (!h.hit || !h.pickedPoint || this.classifyHeightRegion(h.pickedPoint.y) === 'head_face') continue;
          if (!hit || h.distance < hit.distance) hit = h;
        }
        if (hit?.hit && hit.pickedPoint && hit.pickedMesh) {
          const normal = hit.getNormal(true, true) ?? dir.scale(-1);
          if (Vector3.Dot(normal, dir) > 0) normal.scaleInPlace(-1); // face the incoming droplet
          normal.normalize();
          const tHit = ta + (tb - ta) * Math.min(1, hit.distance / len);
          // Velocity at impact projected onto the surface plane = stain elongation axis
          const v = new Vector3(velocity.x, velocity.y - gravity * tHit, velocity.z);
          const tangent = v.subtract(normal.scale(Vector3.Dot(v, normal)));
          const tangentialSpeed = tangent.length();
          if (tangentialSpeed > 1e-4) tangent.scaleInPlace(1 / tangentialSpeed);
          else {
            tangent.set(0, -1, 0).subtractInPlace(normal.scale(-normal.y));
            if (tangent.lengthSquared() < 1e-6) tangent.set(1, 0, 0);
            tangent.normalize();
          }
          const meshClass = (hit.pickedMesh.metadata as { meshClass?: string } | null)?.meshClass;
          const isCloth = meshClass === 'clothing' || (meshClass === 'mixed' && !isFleshHit(hit));
          return {
            age: tHit,
            point: hit.pickedPoint.clone(),
            normal,
            tangent,
            tangentialSpeed,
            isCloth,
            mesh: hit.pickedMesh,
          };
        }
      }
      a.copyFrom(b);
      ta = tb;
    }
    return null;
  }

  /**
   * Mouth drop strikes the collarbone / chest / dress: irregular glossy wet stain (CreateDecal on the struck
   * outer mesh, flush-disc fallback when the decal is empty) + a gravity trickle from heavier hits.
   * A drop landing on an existing stain feeds it (its trickle flows further down) instead of stacking decals.
   */
  private spawnMouthStain(impact: DropletSurfaceImpact, dropRadius: number, sourceEventId: string | null): void {
    this.subjectRig.computeWorldMatrix(true);
    this.subjectRig.getWorldMatrix().invertToRef(this.scratchInvMat);
    const localPoint = Vector3.TransformCoordinates(impact.point, this.scratchInvMat);
    const heaviness = (dropRadius / 0.003) * (1 + Math.min(0.6, impact.tangentialSpeed * 0.35));

    for (let i = this.mouthStains.length - 1; i >= 0; i--) {
      const st = this.mouthStains[i];
      if (st.isCloth !== impact.isCloth || st.mesh.isDisposed()) continue;
      if (Vector3.DistanceSquared(st.localPoint, localPoint) > STAIN_MERGE_RADIUS * STAIN_MERGE_RADIUS) continue;
      st.feedCount += 1;
      if (st.trickle) {
        st.trickle.targetLen = Math.min(
          st.trickle.cumLen[st.trickle.cumLen.length - 1],
          st.trickle.targetLen + 0.012 + 0.012 * heaviness
        );
      } else {
        st.trickle = this.buildStainTrickle(st, 0.028 + 0.014 * st.feedCount);
      }
      return;
    }

    const maxStains = this.graphicsMode === 'smooth' ? MAX_MOUTH_STAINS_SMOOTH : MAX_MOUTH_STAINS_HIGH;
    while (this.mouthStains.length >= maxStains) {
      const oldest = this.mouthStains.shift();
      if (oldest) this.disposeMouthStain(oldest);
    }

    const seq = this.stainSeq++;
    const seed = seedFromString(sourceEventId ?? 'mouth_stain', seq);
    const rng = createSeededRng(seed);
    const r =
      dropRadius * (2.2 + Math.min(1.0, impact.tangentialSpeed * 0.6)) * (impact.isCloth ? 1.3 : 1) * (0.9 + rng() * 0.3);
    const stretch = 1 + Math.min(1.1, impact.tangentialSpeed * 0.9);
    const mat = impact.isCloth ? this.matStainCloth : this.matStainSkin;
    const name = `mouth_blood_stain_${seq}`;

    let mesh: AbstractMesh | null = null;
    if (impact.mesh && !impact.mesh.isDisposed()) {
      let decal: Mesh | null = null;
      try {
        impact.mesh.computeWorldMatrix(true);
        decal = MeshBuilder.CreateDecal(name, impact.mesh, {
          position: impact.point.clone(),
          normal: impact.normal.clone(),
          size: new Vector3(2 * r * stretch, 2 * r, Math.max(0.012, r * 1.6)),
          // +U (splat leading lobes) along the in-surface direction of travel
          angle: computeDecalAngleForSlit(impact.normal, impact.tangent),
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
      if (decal) {
        decal.material = mat;
        decal.isPickable = false;
        decal.alphaIndex = MOUTH_STAIN_ALPHA_INDEX;
        decal.metadata = { isBloodVisual: true, isOrificeBloodVisual: true };
        mesh = decal;
      }
    }
    if (!mesh) {
      // Surface-patch fallback: flush disc instance on the hit point (parented to the body, follows recoil)
      const base = impact.isCloth ? this.stainBaseCloth : this.stainBaseSkin;
      const inst = base.createInstance(name);
      inst.parent = this.subjectRig;
      inst.isPickable = false;
      inst.alphaIndex = MOUTH_STAIN_ALPHA_INDEX;
      inst.metadata = { isBloodVisual: true, isOrificeBloodVisual: true };
      this.scratchWorldPos.copyFrom(impact.point).addInPlace(impact.normal.scale(STAIN_SURFACE_LIFT));
      Vector3.TransformCoordinatesToRef(this.scratchWorldPos, this.scratchInvMat, inst.position);
      Vector3.TransformNormalToRef(impact.normal, this.scratchInvMat, this.scratchWorldNorm);
      this.scratchWorldNorm.normalize();
      Vector3.TransformNormalToRef(impact.tangent, this.scratchInvMat, this.scratchDir);
      this.scratchDir.normalize();
      // Disc lies in local XY: +Z = surface normal, +X = direction of travel (up = normal x travel)
      Vector3.CrossToRef(this.scratchWorldNorm, this.scratchDir, this.scratchU);
      Quaternion.FromLookDirectionLHToRef(this.scratchWorldNorm, this.scratchU, this.scratchStainQuat);
      inst.rotationQuaternion = this.scratchStainQuat.clone();
      inst.scaling.set(r * stretch, r, 1);
      mesh = inst;
    }

    const stain: MouthBloodStain = {
      mesh,
      sourceEventId,
      isCloth: impact.isCloth,
      localPoint,
      worldPoint: impact.point.clone(),
      worldNormal: impact.normal.clone(),
      seed,
      feedCount: 1,
      trickle: null,
    };
    // Heavier chest / dress hits run down under gravity right away; lighter ones once fed by more drops
    if (heaviness >= 0.95 || rng() < 0.3) {
      stain.trickle = this.buildStainTrickle(stain, 0.022 + 0.03 * Math.min(1.5, heaviness));
    }
    this.mouthStains.push(stain);
  }

  /**
   * Pre-walks a surface-hugging path straight down the chest / cleavage / dress contour from the stain
   * (gravity projected onto the local tangent plane, re-snapped to the outer surface each step with one
   * short inward ray). Built ONCE; growth is a progressive `subMeshes[0].indexCount` reveal (no per-frame rays).
   */
  private buildStainTrickle(stain: MouthBloodStain, initialLen: number): MouthStainTrickle | null {
    const maxTrickles = this.graphicsMode === 'smooth' ? MAX_MOUTH_TRICKLES_SMOOTH : MAX_MOUTH_TRICKLES_HIGH;
    let alive = 0;
    for (const st of this.mouthStains) if (st.trickle) alive++;
    if (alive >= maxTrickles || this.surfaceCatchMeshes.size === 0) return null;

    const rng = createSeededRng(stain.seed ^ 0x7c1e);
    const pts: Vector3[] = [stain.worldPoint.clone()];
    const nrms: Vector3[] = [stain.worldNormal.clone()];
    const p = stain.worldPoint.clone();
    const n = stain.worldNormal.clone();
    const prevDir = new Vector3(0, -1, 0);
    const g = new Vector3();
    const side = new Vector3();
    const probe = new Vector3();
    const ray = new Ray(new Vector3(), new Vector3(), TRICKLE_PROBE_OFFSET * 2.6);
    const maxSteps = Math.ceil(TRICKLE_MAX_LEN / TRICKLE_STEP);
    const wobbleAmp = stain.isCloth ? 0.22 : 0.32;

    for (let k = 0; k < maxSteps; k++) {
      // Gravity projected onto the surface tangent plane
      const dn = -n.y;
      g.set(-n.x * dn, -1 - n.y * dn, -n.z * dn);
      const gLen = g.length();
      if (gLen < 0.18) break; // near-horizontal ledge: blood pools here
      g.scaleInPlace(1 / gLen);
      Vector3.CrossToRef(n, g, side);
      side.normalize();
      // Organic meander: mostly gravity, some inertia, a little seeded sideways wobble
      g.scaleInPlace(0.72).addInPlace(prevDir.scale(0.28)).addInPlace(side.scale((rng() - 0.5) * wobbleAmp));
      g.normalize();

      probe.copyFrom(p).addInPlace(g.scale(TRICKLE_STEP)).addInPlace(n.scale(TRICKLE_PROBE_OFFSET));
      ray.origin.copyFrom(probe);
      ray.direction.copyFrom(n).scaleInPlace(-1);
      const hit = this.scene.pickWithRay(ray, this.surfaceCatchPredicate);
      if (!hit?.hit || !hit.pickedPoint) break; // surface curves away (under the bust / hem): drips off here
      const hp = hit.pickedPoint;
      if (hp.y > p.y - TRICKLE_STEP * 0.12) break; // not running downhill any more
      const hn = hit.getNormal(true, true);
      if (hn) {
        if (Vector3.Dot(hn, n) < 0) hn.scaleInPlace(-1);
        hn.normalize();
        n.copyFrom(hn);
      }
      prevDir.copyFrom(hp).subtractInPlace(p).normalize();
      p.copyFrom(hp);
      pts.push(p.clone());
      nrms.push(n.clone());
    }
    if (pts.length < 3) return null;

    // Ribbon in subjectRig space (follows recoil), lifted off the surface, tapering toward the tip
    this.subjectRig.computeWorldMatrix(true);
    this.subjectRig.getWorldMatrix().invertToRef(this.scratchInvMat);
    const count = pts.length;
    const positions: number[] = [];
    const uvs: number[] = [];
    const cumLen: number[] = [];
    let total = 0;
    const w0 = (stain.isCloth ? 0.0042 : 0.0036) * (0.85 + rng() * 0.3);
    const tang = new Vector3();
    const wpos = new Vector3();
    const lpos = new Vector3();
    for (let i = 0; i < count; i++) {
      if (i > 0) {
        total += Vector3.Distance(pts[i], pts[i - 1]);
        cumLen.push(total);
      }
      const a = pts[Math.max(0, i - 1)];
      const b = pts[Math.min(count - 1, i + 1)];
      b.subtractToRef(a, tang);
      Vector3.CrossToRef(nrms[i], tang, side);
      if (side.lengthSquared() < 1e-10) side.set(1, 0, 0);
      side.normalize();
      const f = i / (count - 1);
      // Taper + slight width pulse; small bead swell right at the tip
      const w = w0 * (1 - 0.45 * f) * (0.88 + 0.24 * rng()) * (i === count - 1 ? 0.55 : i === count - 2 ? 1.15 : 1);
      for (const sgn of [-1, 1]) {
        wpos.copyFrom(pts[i]).addInPlace(nrms[i].scale(STAIN_SURFACE_LIFT * 1.2)).addInPlace(side.scale(sgn * w * 0.5));
        Vector3.TransformCoordinatesToRef(wpos, this.scratchInvMat, lpos);
        positions.push(lpos.x, lpos.y, lpos.z);
        uvs.push(sgn < 0 ? 0 : 1, f);
      }
    }
    const indices: number[] = [];
    for (let i = 0; i < count - 1; i++) {
      const v = i * 2;
      indices.push(v, v + 2, v + 1, v + 1, v + 2, v + 3);
    }
    const normals: number[] = [];
    VertexData.ComputeNormals(positions, indices, normals);
    const vd = new VertexData();
    vd.positions = positions;
    vd.indices = indices;
    vd.normals = normals;
    vd.uvs = uvs;
    const mesh = new Mesh(`mouth_blood_trickle_${this.stainSeq++}`, this.scene);
    vd.applyToMesh(mesh, false);
    mesh.parent = this.subjectRig;
    mesh.material = stain.isCloth ? this.matTrickleCloth : this.matTrickleSkin;
    mesh.isPickable = false;
    mesh.alphaIndex = MOUTH_TRICKLE_ALPHA_INDEX;
    mesh.metadata = { isBloodVisual: true, isOrificeBloodVisual: true };
    if (mesh.subMeshes.length > 0) mesh.subMeshes[0].indexCount = 0;
    return {
      mesh,
      cumLen,
      indicesPerSeg: 6,
      targetLen: Math.min(total, initialLen),
      shownLen: 0,
    };
  }

  /** Viscous gravity flow: trickles creep toward their target length (Slow-Mo dilated; frozen while paused). */
  private updateStainTrickles(simDt: number): void {
    for (const st of this.mouthStains) {
      const tr = st.trickle;
      if (!tr || tr.mesh.isDisposed() || tr.mesh.subMeshes.length === 0) continue;
      const gap = tr.targetLen - tr.shownLen;
      if (gap <= 1e-5) continue;
      // Fast initial run (~4 cm/s), slowing as the film thins (min ~6 mm/s)
      tr.shownLen += Math.min(gap, simDt * Math.max(0.006, Math.min(0.04, gap * 1.6)));
      let segs = 0;
      while (segs < tr.cumLen.length && tr.cumLen[segs] <= tr.shownLen + 1e-6) segs++;
      tr.mesh.subMeshes[0].indexCount = segs * tr.indicesPerSeg;
    }
  }

  private disposeMouthStain(st: MouthBloodStain): void {
    if (!st.mesh.isDisposed()) st.mesh.dispose(false, false);
    if (st.trickle && !st.trickle.mesh.isDisposed()) st.trickle.mesh.dispose(false, false);
    st.trickle = null;
  }

  private clearMouthStains(eventId?: string): void {
    for (let i = this.mouthStains.length - 1; i >= 0; i--) {
      const st = this.mouthStains[i];
      if (eventId !== undefined && st.sourceEventId !== eventId) continue;
      this.disposeMouthStain(st);
      this.mouthStains.splice(i, 1);
    }
  }

  private clearAirborneDroplets(): void {
    for (let i = 0; i < this.droplets.length; i++) {
      if (!this.droplets[i].mesh.isDisposed()) {
        this.droplets[i].mesh.dispose(false, false);
      }
    }
    this.droplets.length = 0;
  }

  // ==========================================================================
  // Read-Only Clinical State Inspection
  // ==========================================================================

  /**
   * Returns a read-only clinical snapshot of active facial bleeding syndromes
   * and per-orifice reveal/intensity states (useful for HUD badges, reports, or debugging).
   */
  getStateSnapshot(): OrificeBleedingStateSnapshot {
    const canRender = this.canRenderFacialBlood();
    const channels: OrificeChannelState[] = [];
    for (const id of ALL_ORIFICE_IDS) {
      const reveal01 = this.channelReveal.get(id) ?? 0;
      const intensity01 = this.channelIntensity.get(id) ?? 0;
      const bloodKind = this.channelKind.get(id) ?? 'arterial';
      channels.push({
        id,
        active: reveal01 > 0.012 && canRender,
        reveal01,
        intensity01,
        bloodKind,
      });
    }

    const syndromeMap = new Map<
      OrificeSyndromeId,
      { severity: number; bloodKind: OrificeBloodKind; orifices: Set<FacialOrificeId> }
    >();

    if (canRender) {
      for (const ev of this.events) {
        const gate = this.getEventReplayGate(ev);
        if (gate <= 0.01) continue;
        for (const syn of ev.syndromes) {
          let entry = syndromeMap.get(syn);
          if (!entry) {
            entry = {
              severity: 0,
              bloodKind: syn === 'hemoptysis' ? 'frothy' : syn === 'hematemesis' ? 'venous_gi' : 'arterial',
              orifices: new Set<FacialOrificeId>(),
            };
            syndromeMap.set(syn, entry);
          }
          for (const [oid, c] of Object.entries(ev.contributions) as [
            FacialOrificeId,
            OrificeContribution,
          ][]) {
            entry.severity = Math.max(entry.severity, clamp01(c.intensity * gate));
            entry.orifices.add(oid);
          }
        }
      }

      if (this.atlsClass4Active) {
        const class4Orifices = new Set<FacialOrificeId>([
          'mouth_left',
          'mouth_right',
          'nostril_left',
          'nostril_right',
        ]);
        if (this.currentShockFactor >= 0.55) class4Orifices.add('mouth_center');
        if (this.currentShockFactor >= 0.62) {
          class4Orifices.add('eye_left');
          class4Orifices.add('eye_right');
        }
        syndromeMap.set('atls_class4_coagulopathy', {
          severity: this.currentShockFactor,
          bloodKind: 'coagulopathic',
          orifices: class4Orifices,
        });
      }
    }

    const syndromes: OrificeSyndromeSummary[] = [];
    for (const [id, data] of syndromeMap.entries()) {
      syndromes.push({
        id,
        labelEn: SYNDROME_LABELS[id].en,
        labelTh: SYNDROME_LABELS[id].th,
        bloodKind: data.bloodKind,
        severity01: data.severity,
        orifices: Array.from(data.orifices),
      });
    }

    return {
      bound: this.bound,
      headDetached: this.headDetached,
      atlsClass4Active: this.atlsClass4Active,
      atlsShockFactor: this.currentShockFactor,
      activeEventCount: this.events.length,
      syndromes,
      channels,
    };
  }

  // ==========================================================================
  // Clean Session Reset & Full Disposal
  // ==========================================================================

  /**
   * Resets all trauma events, ATLS Class IV oozing, airborne droplets, head-side blood pool,
   * and re-parents `bodyRoot` cleanly back to `subjectRig` while preserving character-bound rigs,
   * shared materials, and cached textures.
   */
  reset(): void {
    // Re-parent bodyRoot back to subjectRig FIRST so subsequent severedNode disposal never destroys orifice rigs
    this.restoreBodyRootToSubjectRig();
    this.disposeHeadSideFloorPool();

    this.events.length = 0;
    this.clearAirborneDroplets();
    this.clearMouthStains();
    this.headDetached = false;
    this.attachedSeveredNode = null;
    this.attachedSeverZone = null;
    this.stopStandingVerticalDrips = false;
    this.severedPartLanded = false;
    this.severedLandedSettled = false;
    this.fallenCheekProgress = 0;
    this.headSidePoolScale = 0;
    this.bisectionEventId = null;
    this.prevMouthWorldY = 0;
    this.settleStableSec = 0;

    this.timeLapseMinutes = 0;
    this.currentShockFactor = 0;
    this.atlsClass4Active = false;
    this.pulseClockSec = 0;
    this.modeReplayState.firearm.progress = 1;
    this.modeReplayState.firearm.playing = false;
    this.modeReplayState.stab.progress = 1;
    this.modeReplayState.stab.playing = false;
    this.modeReplayState.slash.progress = 1;
    this.modeReplayState.slash.playing = false;

    for (const rig of this.orificeRigs.values()) {
      rig.dripTimerSec = 0;
    }
    this.chinDripSeq = 0;
    this.syncFallenCheekAndPoolVisuals();
    this.recomputeAllOrificeVisuals(true);
  }

  private disposeOrificeRigs(): void {
    this.restoreBodyRootToSubjectRig();
    this.disposeHeadSideFloorPool();

    if (this.cheekTrickleLeft && !this.cheekTrickleLeft.mesh.isDisposed()) {
      this.cheekTrickleLeft.mesh.material = null;
      this.cheekTrickleLeft.mesh.dispose(false, false);
    }
    this.cheekTrickleLeft = null;

    if (this.cheekTrickleRight && !this.cheekTrickleRight.mesh.isDisposed()) {
      this.cheekTrickleRight.mesh.material = null;
      this.cheekTrickleRight.mesh.dispose(false, false);
    }
    this.cheekTrickleRight = null;

    for (const rig of this.orificeRigs.values()) {
      if (!rig.poolDisc.isDisposed()) {
        rig.poolDisc.material = null;
        rig.poolDisc.dispose(false, false);
      }
      if (rig.frothDisc && !rig.frothDisc.isDisposed()) {
        rig.frothDisc.material = null;
        rig.frothDisc.dispose(false, false);
      }
      if (rig.primaryRibbon && !rig.primaryRibbon.mesh.isDisposed()) {
        rig.primaryRibbon.mesh.material = null;
        rig.primaryRibbon.mesh.dispose(false, false);
      }
      if (rig.satelliteRibbon && !rig.satelliteRibbon.mesh.isDisposed()) {
        rig.satelliteRibbon.mesh.material = null;
        rig.satelliteRibbon.mesh.dispose(false, false);
      }
      if (!rig.root.isDisposed()) {
        rig.root.dispose(true, false);
      }
    }
    this.orificeRigs.clear();
    this.bound = false;
  }

  /** Full teardown for scene disposal: frees owned rigs, droplets, froth overlay, and roots without disposing shared factory materials. */
  dispose(): void {
    this.reset();
    this.disposeOrificeRigs();
    this.facialTraceMeshes.clear();

    this.matFrothOverlay.reflectionTexture = null;
    this.matFrothOverlay.albedoTexture = null;
    this.matFrothOverlay.dispose(false, false);
    this.frothTex.dispose();

    this.clearMouthStains();
    this.stainBaseSkin.dispose(false, false);
    this.stainBaseCloth.dispose(false, false);
    for (const m of [this.matStainSkin, this.matStainCloth, this.matTrickleSkin, this.matTrickleCloth]) {
      m.reflectionTexture = null; // shared studio cube: never disposed here
      m.albedoTexture = null;
      m.dispose(false, false);
    }
    this.stainTex.dispose();
    this.surfaceCatchMeshes.clear();

    if (!this.bodyRoot.isDisposed()) this.bodyRoot.dispose(false, false);
    if (!this.worldRoot.isDisposed()) this.worldRoot.dispose(false, false);
  }
}
