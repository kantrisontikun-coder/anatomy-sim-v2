import {
  Color3,
  DynamicTexture,
  Matrix,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  Quaternion,
  Scene,
  TransformNode,
  Vector3,
  VertexBuffer,
} from '@babylonjs/core';
import type {
  DismembermentController,
  ModelWorldBounds,
  SeverableZoneId,
  SeverExecutionResult,
} from './dismembermentEngine';
import type { OrganPhysicsController } from './organPhysics';
import type { BloodSimulationSystem } from './scene/bloodSystem';
import type { SlashSimulationResult } from './scene/slashEngine';
import type { StabSimulationResult } from './scene/stabEngine';
import type { ShotReport, SimulatorMode } from './types';
import { applyWetSurfaceOptics, getSharedBloodMaterials } from './bloodMaterialFactory';

// ============================================================================
// Constants & Strict 60fps Mobile Budget Caps
// ============================================================================

const BAKE_STEPS = 84; // 84 fixed substeps @ 60Hz = 1.40s full spill/tumble/coil motion
const BAKE_DT = 1 / 60;
const GRAVITY_Y = -9.81;
const VERLET_ITERATIONS = 5;
const RIGID_RESTITUTION = 0.16;

const MAX_BOWEL_OMENTUM_LOOPS = 7; // Fits 3–4 lower chains + 2 upper-torso chains cleanly
const MAX_TENDON_STRANDS = 6;
const MAX_RIGID_CHUNKS = 12;

const DEFAULT_SEVER_SLASH_START_T = 0.52;
const DEFAULT_FIREARM_START_T = 0.50;
const DEFAULT_STAB_WITHDRAW_START_T = 0.72;

const LIVE_SPILL_DURATION_SEC = 1.25;
const MANUAL_WITHDRAW_DURATION_SEC = 0.70;

const BOWEL_NODES_BISECTION = 22; // 20–24 nodes for organic curvature & 3D floor coiling
const BOWEL_NODES_UPPER_DRAPE = 12;
const BOWEL_NODES_EVISCERATION = 16;
const OMENTUM_NODES = 8;
const TENDON_NODES = 6;
const ARTERIAL_ARC_NODES = 12;

const COLLIDER_CLEARANCE_MARGIN = 0.035; // Clears belt, shorts, and outer skin with ZERO clipping
const ENABLE_LEGACY_MELEE_VISCERAL_PROPS: boolean = false;

// Thai forensic findings (deduplicated into CumulativeTraumaAnalyzer)
const FINDING_TORSO_BISECTION_TH =
  'ลำตัวขาดครึ่งท่อนร่วมกับภาวะไส้ทะลักและอวัยวะในช่องท้องหลุดออกนอกร่างกาย (Complete Torso Bisection with Evisceration)';
const FINDING_ABDOMINAL_SLASH_EVISCERATION_TH =
  'ภาวะลำไส้ทะลักออกนอกผนังหน้าท้องจากแผลฟันลึก (Traumatic Bowel Evisceration)';
const FINDING_STAB_OMENTUM_TH =
  'พบเยื่อแขวนไขมันช่องท้อง (Omentum) ปลิ้นออกทางปากแผลหลังชักใบมีดออก (Omental Protrusion Post-Withdrawal)';
const FINDING_GUNSHOT_ABDOMEN_EXIT_TH =
  'พบชิ้นเนื้อเยื่อช่องท้องและเยื่อบุลำไส้ฉีกกระเด็นออกทางแผลทางออกพลังงานสูง (High-Velocity Abdominal Exit Tissue Ejection)';
const FINDING_CHEST_SLASH_RIB_LUNG_TH =
  'พบปลายกระดูกซี่โครงหักโผล่ในปากแผลร่วมกับเนื้อปอดเปิดเผยต่ออากาศภายนอก (Open Chest Wound with Rib Fracture & Exposed Lung)';
const FINDING_LIMB_SEVER_STUMP_TH =
  'พบหน้าตัดแกนกระดูกและเส้นเอ็น/หลอดเลือดฉีกขาดห้อยบริเวณตอแขนขา (Exposed Limb Bone Stump & Avulsed Tendons)';
const FINDING_NECK_TRACHEA_CAROTID_TH =
  'พบวงแหวนกระดูกอ่อนหลอดลมและหลอดอาหารฉีกขาดร่วมกับเลือดแดงพุ่งเป็นเส้นโค้ง (Tracheal Cartilage & Carotid Arterial Spray)';
const FINDING_CRANIAL_BRAIN_EJECTION_TH =
  'พบเศษกระดูกกะโหลกและเนื้อสมองกระเด็นออกตามแนวแรงกระแทกพลังงานสูง (Cranial Bone & Brain Parenchyma Ejection)';

// ============================================================================
// Public Options & Types
// ============================================================================

export interface VisceralPhysicsOptions {
  readonly scene: Scene;
  readonly subjectRig: TransformNode | null;
  readonly dismembermentController: DismembermentController | null;
  readonly organPhysics: OrganPhysicsController | null;
  readonly bloodSystem: BloodSimulationSystem | null;
  readonly floorY?: number;
  readonly characterBounds?: ModelWorldBounds | null;
}

export interface VisceralDismembermentTrigger {
  readonly woundId: string;
  readonly severResult: SeverExecutionResult;
  readonly slashResult: SlashSimulationResult;
  readonly cutY?: number;
  readonly swingForceN?: number;
  readonly slashDir?: Vector3;
  readonly severedUpperNode?: TransformNode | null;
}

export interface VisceralSlashTrigger {
  readonly woundId: string;
  readonly result: SlashSimulationResult;
  readonly wrappedContourPoints?: readonly Vector3[];
  readonly wrappedContourNormals?: readonly Vector3[];
}

export interface VisceralStabTrigger {
  readonly woundId: string;
  readonly result: StabSimulationResult;
  readonly isEmbedded: boolean;
}

// ============================================================================
// Internal Data Structures (Zero-Alloc Runtime Playback)
// ============================================================================

interface AnalyticCapsule {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  radiusTop: number;
  radiusBottom: number;
}

interface EllipticalPelvisShell {
  cx: number;
  cz: number;
  minY: number;
  maxY: number;
  rx: number;
  rz: number;
}

type VerletCategory = 'bowel_omentum' | 'tendon';

interface BakedMesenteryRibbon {
  readonly nodeCount: number;
  readonly framesLeft: Float32Array; // (BAKE_STEPS + 1) * nodeCount * 3
  readonly framesRight: Float32Array; // (BAKE_STEPS + 1) * nodeCount * 3
  readonly leftScratch: Vector3[];
  readonly rightScratch: Vector3[];
  readonly pathArrayScratch: [Vector3[], Vector3[]];
  readonly mesh: Mesh;
  readonly ribbonUpdateOpts: {
    pathArray: Vector3[][];
    instance: Mesh;
  };
  lastAppliedU: number;
  disposed: boolean;
}

interface BakedVerletChain {
  readonly id: string;
  readonly category: VerletCategory;
  readonly nodeCount: number;
  readonly baseRadius: number;
  readonly radiusFn: (index: number, distance: number) => number;
  readonly frames: Float32Array; // length = (BAKE_STEPS + 1) * nodeCount * 3
  readonly pathScratch: Vector3[];
  readonly mesh: Mesh;
  readonly tubeUpdateOpts: {
    path: Vector3[];
    radius: number;
    radiusFunction: (index: number, distance: number) => number;
    instance: Mesh;
  };
  readonly mesenteryRibbon: BakedMesenteryRibbon | null;
  readonly anchorWorldY: number;
  readonly isAbdominalEvisceration: boolean;
  readonly parentedToSeveredNode: boolean;
  lastAppliedU: number;
  disposed: boolean;
}

interface BakedSkidTrail {
  readonly mesh: Mesh;
  readonly segmentCount: number;
  readonly indicesPerSeg: number;
  readonly startU: number;
  readonly endU: number;
  disposed: boolean;
}

interface BakedRigidBody {
  readonly id: string;
  readonly mesh: Mesh;
  readonly posFrames: Float32Array; // length = (BAKE_STEPS + 1) * 3
  readonly quatFrames: Float32Array; // length = (BAKE_STEPS + 1) * 4
  readonly impactProgress: number; // normalized [0..1] first floor hit time
  readonly floorStain: Mesh | null;
  readonly skidTrail: BakedSkidTrail | null;
  lastAppliedU: number;
  disposed: boolean;
}

interface BakedArterialArc {
  readonly nodeCount: number;
  readonly baseRadius: number;
  readonly frames: Float32Array; // length = (BAKE_STEPS + 1) * nodeCount * 3
  readonly pathScratch: Vector3[];
  readonly mesh: Mesh;
  readonly tubeUpdateOpts: {
    path: Vector3[];
    radius: number;
    instance: Mesh;
  };
  lastAppliedU: number;
  disposed: boolean;
}

interface StaticPropEntry {
  readonly mesh: Mesh;
  readonly baseScaling: Vector3;
  readonly pulseWithLung: boolean;
  readonly revealMinU: number;
  readonly anchorWorldY: number;
  disposed: boolean;
}

interface VisceralGroup {
  readonly id: string;
  readonly sourceMode: SimulatorMode;
  readonly startT: number;
  readonly isTorsoBisection: boolean;
  readonly isAbdominalEvisceration: boolean;
  readonly verletChains: BakedVerletChain[];
  readonly rigidBodies: BakedRigidBody[];
  readonly arterialArcs: BakedArterialArc[];
  readonly staticProps: StaticPropEntry[];
  autoPlay: boolean;
  autoPlayElapsed: number;
  autoPlayDuration: number;
  autoPlayDelay: number;
  currentU: number;
  visible: boolean;
  committed: boolean;
  disposed: boolean;
}

interface PendingAbdominalStab {
  readonly woundId: string;
  readonly entryPoint: Vector3;
  readonly entryNormal: Vector3;
  readonly depthCm: number;
  spawned: boolean;
}

interface MaterialCache {
  readonly matIntestine: PBRMaterial;
  readonly matLiver: PBRMaterial;
  readonly matLiverCutFace: PBRMaterial;
  readonly matStomach: PBRMaterial;
  readonly matSpleen: PBRMaterial;
  readonly matVisceralOrgan: PBRMaterial;
  readonly matOmentum: PBRMaterial;
  readonly matBoneCartilage: PBRMaterial;
  readonly matTendonVessel: PBRMaterial;
  readonly matLungLobe: PBRMaterial;
  readonly matBrainTissue: PBRMaterial;
  readonly matArterialArc: PBRMaterial;
  readonly matSkidTrail: PBRMaterial;
  readonly matFallbackStain: PBRMaterial;
  readonly textures: DynamicTexture[];
}

// ============================================================================
// Deterministic Math & Geometry Helpers (No Math.random)
// ============================================================================

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function detHash(seed: number): number {
  const s = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function detSigned(seed: number): number {
  return detHash(seed) * 2 - 1;
}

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

function buildOrthonormalBasis(
  normal: Vector3,
  outRight: Vector3,
  outForward: Vector3
): void {
  const refX = Math.abs(normal.y) > 0.88 ? 1 : 0;
  const refY = Math.abs(normal.y) > 0.88 ? 0 : 1;
  const refZ = 0;

  let rx = refY * normal.z - refZ * normal.y;
  let ry = refZ * normal.x - refX * normal.z;
  let rz = refX * normal.y - refY * normal.x;
  const rLen = Math.hypot(rx, ry, rz);
  if (rLen > 1e-6) {
    rx /= rLen;
    ry /= rLen;
    rz /= rLen;
  } else {
    rx = 1;
    ry = 0;
    rz = 0;
  }
  outRight.set(rx, ry, rz);

  let fx = normal.y * rz - normal.z * ry;
  let fy = normal.z * rx - normal.x * rz;
  let fz = normal.x * ry - normal.y * rx;
  const fLen = Math.hypot(fx, fy, fz);
  if (fLen > 1e-6) {
    fx /= fLen;
    fy /= fLen;
    fz /= fLen;
  } else {
    fx = 0;
    fy = 0;
    fz = 1;
  }
  outForward.set(fx, fy, fz);
}

/**
 * Analytic Collider 1: Elliptical Pelvis/Hip Shell with generous skin/belt/shorts margin.
 * Applies surface sliding friction to `prev` on contact so intestines glide over hips without clipping.
 */
function pushPointOutOfPelvisEllipsoid(
  pos: Float32Array,
  prev: Float32Array | null,
  idx3: number,
  effectiveMargin: number,
  shell: EllipticalPelvisShell,
  fallbackDirX: number,
  fallbackDirZ: number
): boolean {
  const py = pos[idx3 + 1];
  const capMargin = effectiveMargin * 0.75;
  if (py < shell.minY - capMargin || py > shell.maxY + capMargin) return false;

  // Smooth rounded taper at top/bottom ends of pelvis shell
  let endScale = 1.0;
  if (py < shell.minY) {
    const t = clamp((shell.minY - py) / Math.max(1e-4, capMargin), 0, 1);
    endScale = Math.sqrt(Math.max(0.04, 1 - t * t));
  } else if (py > shell.maxY) {
    const t = clamp((py - shell.maxY) / Math.max(1e-4, capMargin), 0, 1);
    endScale = Math.sqrt(Math.max(0.04, 1 - t * t));
  }

  const rx = (shell.rx + effectiveMargin) * endScale;
  const rz = (shell.rz + effectiveMargin) * endScale;
  const dx = pos[idx3] - shell.cx;
  const dz = pos[idx3 + 2] - shell.cz;

  const nxNorm = dx / rx;
  const nzNorm = dz / rz;
  const q = nxNorm * nxNorm + nzNorm * nzNorm;
  if (q >= 1.0) return false;

  if (q > 1e-6) {
    const invSqrtQ = 1.0 / Math.sqrt(q);
    pos[idx3] = shell.cx + dx * invSqrtQ;
    pos[idx3 + 2] = shell.cz + dz * invSqrtQ;
  } else {
    const fLen = Math.hypot(fallbackDirX, fallbackDirZ) || 1;
    pos[idx3] = shell.cx + (fallbackDirX / fLen) * rx;
    pos[idx3 + 2] = shell.cz + (fallbackDirZ / fLen) * rz;
  }

  // Tangential surface sliding friction prevents jitter/bouncing while draping smoothly over hips
  if (prev) {
    prev[idx3] += (pos[idx3] - prev[idx3]) * 0.26;
    prev[idx3 + 1] += (pos[idx3 + 1] - prev[idx3 + 1]) * 0.14;
    prev[idx3 + 2] += (pos[idx3 + 2] - prev[idx3 + 2]) * 0.26;
  }
  return true;
}

/**
 * Analytic Colliders 2 & 3: Tapered Leg Capsules (thigh -> shin) + Torso Capsule.
 * Includes generous margin + tangential surface sliding friction on contact.
 */
function pushPointOutOfCapsule(
  pos: Float32Array,
  prev: Float32Array | null,
  idx3: number,
  effectiveMargin: number,
  cap: AnalyticCapsule,
  fallbackDirX: number,
  fallbackDirZ: number
): boolean {
  const px = pos[idx3];
  const py = pos[idx3 + 1];
  const pz = pos[idx3 + 2];

  const abx = cap.bx - cap.ax;
  const aby = cap.by - cap.ay;
  const abz = cap.bz - cap.az;
  const abLenSq = abx * abx + aby * aby + abz * abz;

  let t = 0;
  if (abLenSq > 1e-8) {
    t = clamp(((px - cap.ax) * abx + (py - cap.ay) * aby + (pz - cap.az) * abz) / abLenSq, 0, 1);
  }
  const cx = cap.ax + abx * t;
  const cy = cap.ay + aby * t;
  const cz = cap.az + abz * t;

  const dx = px - cx;
  const dy = py - cy;
  const dz = pz - cz;
  const localRadius = cap.radiusTop + (cap.radiusBottom - cap.radiusTop) * t;
  const minDist = localRadius + effectiveMargin;
  const distSq = dx * dx + dy * dy + dz * dz;

  if (distSq >= minDist * minDist) return false;

  const dist = Math.sqrt(distSq);
  if (dist > 1e-5) {
    const push = (minDist - dist) / dist;
    pos[idx3] = px + dx * push;
    pos[idx3 + 1] = py + dy * push;
    pos[idx3 + 2] = pz + dz * push;
  } else {
    const fLen = Math.hypot(fallbackDirX, fallbackDirZ) || 1;
    pos[idx3] = cx + (fallbackDirX / fLen) * minDist;
    pos[idx3 + 1] = cy;
    pos[idx3 + 2] = cz + (fallbackDirZ / fLen) * minDist;
  }

  // Apply surface sliding friction on thigh/shin contact
  if (prev) {
    prev[idx3] += (pos[idx3] - prev[idx3]) * 0.24;
    prev[idx3 + 1] += (pos[idx3 + 1] - prev[idx3 + 1]) * 0.12;
    prev[idx3 + 2] += (pos[idx3 + 2] - prev[idx3 + 2]) * 0.24;
  }
  return true;
}

// ============================================================================
// Procedural Cached PBR + Clearcoat Material Factory (Created ONCE)
// ============================================================================

function createMaterialCache(scene: Scene): MaterialCache {
  const textures: DynamicTexture[] = [];

  // 1. True anatomical intestine: fleshy pinkish-beige / pale salmon-tan (#d89a94–#c9837e)
  //    with dark crimson blood settled in haustra folds and faint capillary veins
  const texIntestine = new DynamicTexture(
    'visceral_tex_intestine',
    { width: 256, height: 256 },
    scene,
    true
  );
  textures.push(texIntestine);
  const ctxI = texIntestine.getContext() as unknown as CanvasRenderingContext2D;
  const gradI = ctxI.createLinearGradient(0, 0, 0, 256);
  gradI.addColorStop(0.0, '#c9837e');
  gradI.addColorStop(0.5, '#d89a94');
  gradI.addColorStop(1.0, '#c27b76');
  ctxI.fillStyle = gradI;
  ctxI.fillRect(0, 0, 256, 256);

  // Subtle rhythmic haustra / plica transverse folds with dark crimson blood settled in creases
  const bands = 14;
  const bandW = 256 / bands;
  for (let b = 0; b < bands; b++) {
    const x0 = b * bandW;
    const ridgeGrad = ctxI.createLinearGradient(x0, 0, x0 + bandW, 0);
    ridgeGrad.addColorStop(0.0, 'rgba(66, 6, 10, 0.72)');
    ridgeGrad.addColorStop(0.16, 'rgba(130, 38, 40, 0.32)');
    ridgeGrad.addColorStop(0.46, 'rgba(232, 182, 174, 0.32)');
    ridgeGrad.addColorStop(0.76, 'rgba(208, 146, 138, 0.16)');
    ridgeGrad.addColorStop(0.92, 'rgba(98, 18, 22, 0.45)');
    ridgeGrad.addColorStop(1.0, 'rgba(60, 5, 8, 0.76)');
    ctxI.fillStyle = ridgeGrad;
    ctxI.fillRect(x0, 0, bandW, 256);
  }
  // Faint branching mesenteric capillary veins across serosa
  ctxI.strokeStyle = 'rgba(104, 14, 20, 0.36)';
  ctxI.lineWidth = 1.15;
  for (let v = 0; v < 34; v++) {
    const sx = detHash(v * 3.1) * 256;
    const sy = detHash(v * 5.7) * 256;
    ctxI.beginPath();
    ctxI.moveTo(sx, sy);
    ctxI.quadraticCurveTo(
      sx + detSigned(v * 7.3) * 22,
      sy + detSigned(v * 9.1) * 26,
      sx + detSigned(v * 11.9) * 38,
      sy + detSigned(v * 13.7) * 40
    );
    ctxI.stroke();
  }
  // Scattered dark-crimson blood smudges settled along bowel folds
  for (let s = 0; s < 14; s++) {
    const cx = detHash(s * 13.3 + 4) * 256;
    const cy = detHash(s * 17.7 + 9) * 256;
    const r = 8 + detHash(s * 23.1) * 16;
    const sg = ctxI.createRadialGradient(cx, cy, 1, cx, cy, r);
    sg.addColorStop(0.0, 'rgba(72, 6, 10, 0.56)');
    sg.addColorStop(1.0, 'rgba(72, 6, 10, 0.0)');
    ctxI.fillStyle = sg;
    ctxI.beginPath();
    ctxI.arc(cx, cy, r, 0, Math.PI * 2);
    ctxI.fill();
  }
  texIntestine.update();
  texIntestine.uScale = 3.2;
  texIntestine.vScale = 1.0;

  const bloodMats = getSharedBloodMaterials(scene);

  const matIntestine = new PBRMaterial('visceral_mat_intestine', scene);
  matIntestine.albedoTexture = texIntestine;
  applyWetSurfaceOptics(matIntestine, scene, {
    hexColor: '#F5E6E0',
    roughness: 0.16,
    clearCoatIntensity: 0.92,
    clearCoatRoughness: 0.06,
  });
  matIntestine.backFaceCulling = false;

  // 2a. Sculpted Liver material: deep wet brownish-maroon (#470d11, mirror clearcoat)
  const texOrgan = new DynamicTexture(
    'visceral_tex_organ',
    { width: 128, height: 128 },
    scene,
    true
  );
  textures.push(texOrgan);
  const ctxO = texOrgan.getContext() as unknown as CanvasRenderingContext2D;
  ctxO.fillStyle = '#470d11';
  ctxO.fillRect(0, 0, 128, 128);
  for (let i = 0; i < 44; i++) {
    const cx = detHash(i * 4.3 + 10) * 128;
    const cy = detHash(i * 6.1 + 20) * 128;
    const r = 7 + detHash(i * 8.9) * 18;
    const g = ctxO.createRadialGradient(cx, cy, 1, cx, cy, r);
    const bright = i % 3 === 0;
    g.addColorStop(0, bright ? 'rgba(104, 24, 26, 0.44)' : 'rgba(38, 5, 8, 0.52)');
    g.addColorStop(1, 'rgba(71, 13, 17, 0)');
    ctxO.fillStyle = g;
    ctxO.beginPath();
    ctxO.arc(cx, cy, r, 0, Math.PI * 2);
    ctxO.fill();
  }
  texOrgan.update();

  const matLiver = new PBRMaterial('visceral_mat_liver', scene);
  matLiver.albedoTexture = texOrgan;
  applyWetSurfaceOptics(matLiver, scene, {
    hexColor: '#EBD1CC',
    roughness: 0.12,
    clearCoatIntensity: 0.95,
    clearCoatRoughness: 0.05,
  });

  const matLiverCutFace = new PBRMaterial('visceral_mat_liver_cut', scene);
  applyWetSurfaceOptics(matLiverCutFace, scene, {
    hexColor: '#4A080C',
    roughness: 0.10,
    clearCoatIntensity: 0.95,
    clearCoatRoughness: 0.05,
  });

  // 2b. Sculpted Stomach material: fleshy pinkish-red (#b85d63, serosa capillaries, clearcoat)
  const texStomach = new DynamicTexture(
    'visceral_tex_stomach',
    { width: 128, height: 128 },
    scene,
    true
  );
  textures.push(texStomach);
  const ctxS = texStomach.getContext() as unknown as CanvasRenderingContext2D;
  ctxS.fillStyle = '#b85d63';
  ctxS.fillRect(0, 0, 128, 128);
  for (let i = 0; i < 24; i++) {
    const y0 = (i / 24) * 128;
    ctxS.strokeStyle = i % 2 === 0 ? 'rgba(138, 38, 46, 0.34)' : 'rgba(222, 146, 148, 0.28)';
    ctxS.lineWidth = 2.0;
    ctxS.beginPath();
    ctxS.moveTo(0, y0);
    ctxS.quadraticCurveTo(64, y0 + detSigned(i * 4.7) * 8, 128, y0);
    ctxS.stroke();
  }
  ctxS.strokeStyle = 'rgba(116, 14, 22, 0.40)';
  ctxS.lineWidth = 1.0;
  for (let v = 0; v < 18; v++) {
    const sx = detHash(v * 5.3) * 128;
    const sy = detHash(v * 7.1) * 128;
    ctxS.beginPath();
    ctxS.moveTo(sx, sy);
    ctxS.lineTo(sx + detSigned(v * 9.7) * 26, sy + detSigned(v * 11.3) * 26);
    ctxS.stroke();
  }
  texStomach.update();

  const matStomach = new PBRMaterial('visceral_mat_stomach', scene);
  matStomach.albedoTexture = texStomach;
  applyWetSurfaceOptics(matStomach, scene, {
    hexColor: '#F5E0E0',
    roughness: 0.15,
    clearCoatIntensity: 0.92,
    clearCoatRoughness: 0.06,
  });

  // 2c. Sculpted Spleen material: deep wet purplish-crimson (#3a0a18, clearcoat)
  const matSpleen = new PBRMaterial('visceral_mat_spleen', scene);
  matSpleen.albedoTexture = texOrgan;
  applyWetSurfaceOptics(matSpleen, scene, {
    hexColor: '#A8578F',
    roughness: 0.12,
    clearCoatIntensity: 0.95,
    clearCoatRoughness: 0.05,
  });

  // Generic dark visceral tissue chunk material (for gunshot exit fragments)
  const matVisceralOrgan = new PBRMaterial('visceral_mat_organ', scene);
  matVisceralOrgan.albedoTexture = texOrgan;
  applyWetSurfaceOptics(matVisceralOrgan, scene, {
    hexColor: '#DBB8B8',
    roughness: 0.14,
    clearCoatIntensity: 0.92,
    clearCoatRoughness: 0.06,
  });

  // 3. Pale-yellow bloody omentum / mesentery tissue ribbon (zero emissive, wet clearcoat)
  const texOmentum = new DynamicTexture(
    'visceral_tex_omentum',
    { width: 128, height: 128 },
    scene,
    true
  );
  textures.push(texOmentum);
  const ctxM = texOmentum.getContext() as unknown as CanvasRenderingContext2D;
  ctxM.fillStyle = '#e2cb85';
  ctxM.fillRect(0, 0, 128, 128);
  // Lobulated pale-yellow adipose globules
  for (let i = 0; i < 48; i++) {
    const cx = detHash(i * 3.7 + 50) * 128;
    const cy = detHash(i * 5.9 + 60) * 128;
    const r = 5 + detHash(i * 9.3) * 10;
    ctxM.fillStyle = i % 2 === 0 ? 'rgba(248, 232, 168, 0.72)' : 'rgba(206, 174, 102, 0.48)';
    ctxM.beginPath();
    ctxM.arc(cx, cy, r, 0, Math.PI * 2);
    ctxM.fill();
  }
  // Dark crimson vascular streaks across mesentery
  for (let i = 0; i < 20; i++) {
    const cx = detHash(i * 11.3 + 80) * 128;
    const cy = detHash(i * 13.1 + 90) * 128;
    const r = 5 + detHash(i * 15.7) * 15;
    const g = ctxM.createRadialGradient(cx, cy, 1, cx, cy, r);
    g.addColorStop(0, 'rgba(96, 8, 14, 0.78)');
    g.addColorStop(1, 'rgba(118, 8, 12, 0)');
    ctxM.fillStyle = g;
    ctxM.beginPath();
    ctxM.arc(cx, cy, r, 0, Math.PI * 2);
    ctxM.fill();
  }
  texOmentum.update();

  const matOmentum = new PBRMaterial('visceral_mat_omentum', scene);
  matOmentum.albedoTexture = texOmentum;
  applyWetSurfaceOptics(matOmentum, scene, {
    hexColor: '#F5E8CC',
    roughness: 0.18,
    clearCoatIntensity: 0.88,
    clearCoatRoughness: 0.07,
  });
  matOmentum.alpha = 0.90;
  matOmentum.backFaceCulling = false;
  matOmentum.twoSidedLighting = true;

  // 4. Pale off-white bone & tracheal cartilage rings
  const texBone = new DynamicTexture(
    'visceral_tex_bone_cartilage',
    { width: 128, height: 128 },
    scene,
    true
  );
  textures.push(texBone);
  const ctxB = texBone.getContext() as unknown as CanvasRenderingContext2D;
  ctxB.fillStyle = '#e9e2d2';
  ctxB.fillRect(0, 0, 128, 128);
  for (let y = 0; y < 128; y += 8) {
    ctxB.fillStyle = y % 16 === 0 ? 'rgba(195, 184, 164, 0.35)' : 'rgba(252, 248, 238, 0.30)';
    ctxB.fillRect(0, y, 128, 4);
  }
  const bGrad = ctxB.createLinearGradient(0, 0, 0, 128);
  bGrad.addColorStop(0, 'rgba(110, 14, 18, 0.38)');
  bGrad.addColorStop(0.24, 'rgba(118, 8, 12, 0)');
  bGrad.addColorStop(0.76, 'rgba(118, 8, 12, 0)');
  bGrad.addColorStop(1, 'rgba(98, 10, 14, 0.42)');
  ctxB.fillStyle = bGrad;
  ctxB.fillRect(0, 0, 128, 128);
  texBone.update();

  const matBoneCartilage = new PBRMaterial('visceral_mat_bone_cartilage', scene);
  matBoneCartilage.albedoTexture = texBone;
  matBoneCartilage.albedoColor = new Color3(0.96, 0.94, 0.89);
  matBoneCartilage.emissiveColor = Color3.Black();
  matBoneCartilage.metallic = 0.02;
  matBoneCartilage.roughness = 0.38;
  matBoneCartilage.clearCoat.isEnabled = true;
  matBoneCartilage.clearCoat.intensity = 0.45;
  matBoneCartilage.clearCoat.roughness = 0.22;

  // 5. Dark crimson tendon / vessel strands
  const matTendonVessel = new PBRMaterial('visceral_mat_tendon_vessel', scene);
  applyWetSurfaceOptics(matTendonVessel, scene, {
    hexColor: '#5C0B10',
    roughness: 0.14,
    clearCoatIntensity: 0.90,
    clearCoatRoughness: 0.06,
  });
  matTendonVessel.backFaceCulling = false;

  // 6. Glossy crimson lung lobe (Case 5 chest slash)
  const matLungLobe = new PBRMaterial('visceral_mat_lung_lobe', scene);
  applyWetSurfaceOptics(matLungLobe, scene, {
    hexColor: '#9E2A32',
    roughness: 0.16,
    clearCoatIntensity: 0.92,
    clearCoatRoughness: 0.06,
  });

  // 7. Pale pinkish-grey bloody brain parenchyma (Case 8 cranial exit/slash)
  const matBrainTissue = new PBRMaterial('visceral_mat_brain_tissue', scene);
  applyWetSurfaceOptics(matBrainTissue, scene, {
    hexColor: '#C49490',
    roughness: 0.20,
    clearCoatIntensity: 0.85,
    clearCoatRoughness: 0.08,
  });

  // 8–10. Shared factory PBR blood materials (NEVER disposed by VisceralPhysicsEngine)
  const matArterialArc = bloodMats.arterialOpaqueMat;
  const matSkidTrail = bloodMats.splatterAlphaMat;
  const matFallbackStain = bloodMats.pooledAlphaMat;

  return {
    matIntestine,
    matLiver,
    matLiverCutFace,
    matStomach,
    matSpleen,
    matVisceralOrgan,
    matOmentum,
    matBoneCartilage,
    matTendonVessel,
    matLungLobe,
    matBrainTissue,
    matArterialArc,
    matSkidTrail,
    matFallbackStain,
    textures,
  };
}

// ============================================================================
// Standalone Hybrid Visceral & Tissue Physics Engine
// ============================================================================

export class VisceralPhysicsEngine {
  private readonly scene: Scene;
  private readonly subjectRig: TransformNode | null;
  private readonly dismembermentController: DismembermentController | null;
  private organPhysics: OrganPhysicsController | null;
  private readonly bloodSystem: BloodSimulationSystem | null;
  private readonly floorY: number;

  private readonly worldRoot: TransformNode;
  private readonly bodyRoot: TransformNode;
  private readonly mats: MaterialCache;

  private characterBounds: ModelWorldBounds;
  private pelvisShell: EllipticalPelvisShell = {
    cx: 0,
    cz: 0,
    minY: 0.72,
    maxY: 0.95,
    rx: 0.14,
    rz: 0.10,
  };
  private legCapsules: AnalyticCapsule[] = [];
  private torsoCapsule: AnalyticCapsule | null = null;

  private readonly groups: VisceralGroup[] = [];
  private latestGroup: VisceralGroup | null = null;
  private readonly activeBowelLoops: BakedVerletChain[] = [];
  private readonly activeTendonStrands: BakedVerletChain[] = [];
  private readonly activeRigidBodies: BakedRigidBody[] = [];

  private readonly pendingAbdominalStabs = new Map<string, PendingAbdominalStab>();
  private readonly forensicFindings = new Set<string>();

  private torsoBisectionCommitted = false;
  private uidCounter = 0;
  private stainStaggerCounter = 0;
  private disposed = false;

  // Pre-allocated scratch math objects (ZERO allocations during update/onScrub)
  private readonly scratchQuatA = new Quaternion();
  private readonly scratchQuatB = new Quaternion();
  private readonly scratchQuatOut = new Quaternion();
  private readonly scratchRight = new Vector3();
  private readonly scratchForward = new Vector3();
  private readonly scratchInvRigMat = new Matrix();
  private readonly scratchRotMat = new Matrix();
  private readonly scratchLocalPos = new Vector3();
  private readonly scratchLocalNormal = new Vector3();
  private readonly scratchLocalRight = new Vector3();
  private readonly scratchLocalForward = new Vector3();
  private readonly scratchWorldVec = new Vector3();

  constructor(options: VisceralPhysicsOptions) {
    this.scene = options.scene;
    this.subjectRig = options.subjectRig;
    this.dismembermentController = options.dismembermentController;
    this.organPhysics = options.organPhysics;
    this.bloodSystem = options.bloodSystem;
    this.floorY = options.floorY ?? 0;

    this.worldRoot = new TransformNode('visceral_world_root', this.scene);
    this.bodyRoot = new TransformNode('visceral_body_root', this.scene);
    if (this.subjectRig) {
      this.bodyRoot.parent = this.subjectRig;
    }

    this.mats = createMaterialCache(this.scene);

    this.characterBounds = options.characterBounds
      ? {
          min: options.characterBounds.min.clone(),
          max: options.characterBounds.max.clone(),
        }
      : {
          min: new Vector3(-0.24, 0, -0.14),
          max: new Vector3(0.24, 1.62, 0.14),
        };
    this.rebuildAnalyticCapsules();
  }

  /** Updates 3-part elliptical pelvis + left/right leg + torso colliders when the character model swaps. */
  public setCharacterBounds(bounds: ModelWorldBounds): void {
    this.characterBounds = {
      min: bounds.min.clone(),
      max: bounds.max.clone(),
    };
    this.rebuildAnalyticCapsules();
  }

  public setOrganPhysics(organPhysics: OrganPhysicsController | null): void {
    this.organPhysics = organPhysics;
  }

  /** Returns deduplicated Thai forensic findings generated by active visceral trauma events. */
  public getForensicFindingsTh(): readonly string[] {
    return Array.from(this.forensicFindings);
  }

  // ==========================================================================
  // 3-Part Analytic Colliders: Elliptical Pelvis/Hip Shell + Left/Right Legs
  // ==========================================================================

  private rebuildAnalyticCapsules(): void {
    const minY = this.characterBounds.min.y;
    const height = Math.max(0.8, this.characterBounds.max.y - minY);
    const width = Math.max(0.24, this.characterBounds.max.x - this.characterBounds.min.x);
    const depth = Math.max(0.14, this.characterBounds.max.z - this.characterBounds.min.z);
    const cx = (this.characterBounds.min.x + this.characterBounds.max.x) * 0.5;
    const cz = (this.characterBounds.min.z + this.characterBounds.max.z) * 0.5;
    const scale = height / 1.62;

    // 1) Elliptical pelvis / hip shell (wider laterally across hips/shorts, curved front-to-back)
    const pelvisRx = clamp(width * 0.27, 0.105 * scale, 0.175 * scale);
    const pelvisRz = clamp(depth * 0.45, 0.082 * scale, 0.135 * scale);
    this.pelvisShell = {
      cx,
      cz,
      minY: minY + height * 0.44,
      maxY: minY + height * 0.59,
      rx: pelvisRx,
      rz: pelvisRz,
    };

    // 2 & 3) Distinct Left & Right leg tapered capsules (thigh -> shin/ankle)
    const thighOffset = clamp(width * 0.155, 0.072 * scale, 0.112 * scale);
    const ankleOffset = thighOffset * 0.96;
    const thighRadius = clamp(pelvisRx * 0.46, 0.052 * scale, 0.078 * scale);
    const shinRadius = clamp(thighRadius * 0.68, 0.036 * scale, 0.056 * scale);

    this.legCapsules = [
      // Left leg capsule (thigh -> shin)
      {
        ax: cx - thighOffset,
        ay: minY + height * 0.48,
        az: cz,
        bx: cx - ankleOffset,
        by: minY + height * 0.06,
        bz: cz,
        radiusTop: thighRadius,
        radiusBottom: shinRadius,
      },
      // Right leg capsule (thigh -> shin)
      {
        ax: cx + thighOffset,
        ay: minY + height * 0.48,
        az: cz,
        bx: cx + ankleOffset,
        by: minY + height * 0.06,
        bz: cz,
        radiusTop: thighRadius,
        radiusBottom: shinRadius,
      },
    ];

    // Upper abdominal/thoracic core (used for non-severing evisceration/omentum draping)
    this.torsoCapsule = {
      ax: cx,
      ay: minY + height * 0.55,
      az: cz,
      bx: cx,
      by: minY + height * 0.78,
      bz: cz,
      radiusTop: pelvisRz * 1.05,
      radiusBottom: pelvisRz * 1.12,
    };
  }

  private getNormalizedHeight(worldY: number): number {
    const h = Math.max(0.5, this.characterBounds.max.y - this.characterBounds.min.y);
    return (worldY - this.characterBounds.min.y) / h;
  }

  private getHeightScale(): number {
    const h = Math.max(0.5, this.characterBounds.max.y - this.characterBounds.min.y);
    return h / 1.62;
  }

  // ==========================================================================
  // CRITICAL Interrupt Guard: Commit Previous Latest Group Before New Attack/Mode
  // ==========================================================================

  /**
   * Immediately snaps the previous latest visceral group to its final `u = 1.0` resting frame
   * (with all floor stains/skids visible and torso bisection organ hiding locked in) so starting a new
   * attack or switching modes while Slow-Mo is paused at `t < 1.0` NEVER loses committed viscera.
   */
  public commitLatestToFinal(): void {
    if (this.disposed || !this.latestGroup) return;
    const g = this.latestGroup;
    if (!g.disposed) {
      g.autoPlay = false;
      g.committed = true;
      this.applyGroupAtU(g, 1.0, true);
      if (g.isTorsoBisection) {
        this.torsoBisectionCommitted = true;
        this.organPhysics?.setAbdominalOrgansHidden(true);
      }
    }
    this.latestGroup = null;
  }

  // ==========================================================================
  // Complete 8-Case Anatomical Trigger Matrix
  // ==========================================================================

  /**
   * Handles Cases 1 (torso_waist), 6 (limbs), and 7 (neck_head) dismemberments.
   * Always queries actual live stump position/normal from `dismembermentController`.
   */
  public handleDismemberment(trigger: VisceralDismembermentTrigger): void {
    // Disabled V1 fake procedural organ tubes/ribbons; Sever uses real clipped 3D organMeshes.
    if (!ENABLE_LEGACY_MELEE_VISCERAL_PROPS) return;
    if (this.disposed) return;
    this.commitLatestToFinal();

    const { severResult, slashResult } = trigger;
    const zone = severResult.zone;

    // Query live stump metadata from dismembermentEngine (NEVER hardcode stump height/side!)
    const liveStump = this.dismembermentController?.getStumpInfo(zone) ?? null;
    const stumpPos = (liveStump?.stumpWorldPosition ?? severResult.stumpWorldPosition).clone();
    const stumpNormal = (liveStump?.stumpOutwardNormal ?? severResult.stumpOutwardNormal)
      .clone()
      .normalize();
    const stumpCapMesh = liveStump?.stumpCapMesh ?? severResult.stumpCapMesh;
    const stumpRadius = this.measureStumpRadius(stumpCapMesh, zone);

    const cutY = trigger.cutY ?? severResult.cutPlanePoint.y ?? stumpPos.y;
    const swingForceN = trigger.swingForceN ?? slashResult.report.swingForceN ?? 1000;
    const slashDir = (trigger.slashDir ?? slashResult.cutDir).clone();
    const severedUpperNode = trigger.severedUpperNode ?? severResult.severedPartRoot ?? null;

    if (zone === 'torso_waist') {
      this.spawnTorsoBisection(
        stumpPos,
        stumpNormal,
        stumpRadius,
        slashDir,
        cutY,
        swingForceN,
        severedUpperNode,
        severResult.severedPartCenterOfMass
      );
      return;
    }

    if (zone === 'neck_head') {
      this.spawnNeckSever(stumpPos, stumpNormal, stumpRadius, slashDir);
      return;
    }

    // Case 6: Limb Severing (left_arm, right_arm, left_leg, right_leg)
    this.spawnLimbSever(zone, stumpPos, stumpNormal, stumpRadius, slashDir);
  }

  /**
   * Handles Cases 2 (Deep Abdominal Slash > 4.5cm), 5 (Deep Chest Slash > 4.0cm),
   * 7 (Deep Neck Slash), and 8 (Deep Cranial Slash). Non-severing slashes only.
   */
  public handleSlash(trigger: VisceralSlashTrigger): void {
    // Disabled V1 fake procedural organ tubes/ribbons on slash.
    if (!ENABLE_LEGACY_MELEE_VISCERAL_PROPS) return;
    if (this.disposed) return;
    this.commitLatestToFinal();

    const { result, wrappedContourPoints, wrappedContourNormals } = trigger;
    const pts =
      wrappedContourPoints && wrappedContourPoints.length >= 2
        ? wrappedContourPoints
        : result.arcPoints;
    const norms =
      wrappedContourNormals && wrappedContourNormals.length >= 2
        ? wrappedContourNormals
        : result.arcNormals;

    if (pts.length < 2) return;

    const midIdx = Math.floor(pts.length * 0.5);
    const midPt = pts[midIdx];
    const midNorm = (norms[midIdx] ?? new Vector3(0, 0, 1)).clone();
    if (midNorm.lengthSquared() < 1e-6) {
      midNorm.set(0, 0, 1);
    } else {
      midNorm.normalize();
    }

    const normY = this.getNormalizedHeight(midPt.y);
    const maxDepthCm = result.maxDepthCm;

    let hitAbdOrgan = false;
    let hitChestOrgan = false;
    let hitNeckStruct = false;
    let hitCranialStruct = false;

    for (let i = 0; i < result.report.damagedStructures.length; i++) {
      const s = result.report.damagedStructures[i];
      const lower = s.organName.toLowerCase();
      if (
        s.organId === 'stomach' ||
        s.organId === 'liver' ||
        s.organId === 'spleen' ||
        s.organId === 'smallIntestine' ||
        s.organId === 'largeIntestine' ||
        s.organId === 'kidneys'
      ) {
        hitAbdOrgan = true;
      } else if (
        s.organId === 'lungs' ||
        s.organId === 'heart' ||
        s.tissueClass === 'lung' ||
        lower.includes('rib') ||
        lower.includes('sternum')
      ) {
        hitChestOrgan = true;
      } else if (
        s.organId === 'esophagus' ||
        lower.includes('trachea') ||
        lower.includes('carotid') ||
        lower.includes('jugular') ||
        lower.includes('cervical')
      ) {
        hitNeckStruct = true;
      } else if (s.organId === 'brain' || lower.includes('skull') || lower.includes('crani')) {
        hitCranialStruct = true;
      }
    }

    // Case 8: Deep Cranial Slash
    if ((hitCranialStruct || normY >= 0.895) && maxDepthCm >= 2.2) {
      this.spawnCranialFragments(midPt, midNorm, result.cutDir, 'slash', DEFAULT_SEVER_SLASH_START_T);
      return;
    }

    // Case 7: Deep Neck Slash (NO intestines at the neck!)
    if ((hitNeckStruct || (normY >= 0.815 && normY < 0.895)) && maxDepthCm >= 2.4) {
      this.spawnDeepNeckSlash(midPt, midNorm, result.cutDir);
      return;
    }

    // Case 5: Deep Chest Slash (> 4.0 cm)
    if ((hitChestOrgan || (normY >= 0.655 && normY < 0.815)) && maxDepthCm > 4.0) {
      this.spawnDeepChestSlash(pts, norms, midIdx, midNorm, maxDepthCm);
      return;
    }

    // Case 2: Deep Abdominal Slash (> 4.5 cm)
    if ((hitAbdOrgan || (normY >= 0.46 && normY < 0.655)) && maxDepthCm > 4.5) {
      // Do not spawn floating abdominal evisceration if torso is already bisected
      if (this.torsoBisectionCommitted || this.dismembermentController?.isZoneSevered('torso_waist')) {
        return;
      }
      this.spawnAbdominalSlashEvisceration(pts, norms, midIdx);
    }
  }

  /**
   * Handles Case 3 (Deep Abdominal Stab — On Withdrawal ONLY).
   * While embedded (`isEmbedded === true`), spawns NOTHING and records wound for later manual withdraw.
   */
  public handleStabPuncture(trigger: VisceralStabTrigger): void {
    // Disabled V1 protruding pale-yellow omentum loop on stab; use flush slit + dark blood.
    if (!ENABLE_LEGACY_MELEE_VISCERAL_PROPS) return;
    if (this.disposed) return;
    this.commitLatestToFinal();

    const { woundId, result, isEmbedded } = trigger;
    const entryPoint = result.entryPoint;
    const entryNormal = result.entryNormal;
    const depthCm = result.actualDepthCm;
    const normY = this.getNormalizedHeight(entryPoint.y);

    let hitAbdOrgan = false;
    for (let i = 0; i < result.report.penetratedStructures.length; i++) {
      const s = result.report.penetratedStructures[i];
      if (
        s.organId === 'stomach' ||
        s.organId === 'liver' ||
        s.organId === 'spleen' ||
        s.organId === 'smallIntestine' ||
        s.organId === 'largeIntestine' ||
        s.organId === 'kidneys'
      ) {
        hitAbdOrgan = true;
        break;
      }
    }

    const isDeepAbdominal =
      depthCm >= 4.0 &&
      (hitAbdOrgan || (normY >= 0.46 && normY <= 0.67)) &&
      !this.torsoBisectionCommitted &&
      !this.dismembermentController?.isZoneSevered('torso_waist');

    if (!isDeepAbdominal) return;

    if (isEmbedded) {
      // Embedded blade: spawn NOTHING until manual withdraw click!
      this.pendingAbdominalStabs.set(woundId, {
        woundId,
        entryPoint: entryPoint.clone(),
        entryNormal: entryNormal.clone().normalize(),
        depthCm,
        spawned: false,
      });
      return;
    }

    // Immediate withdraw (`keepEmbedded === false`): start at t = 0.72 matching blade pull-out
    this.spawnStabOmentumLoop(entryPoint, entryNormal, DEFAULT_STAB_WITHDRAW_START_T, 0.34, MANUAL_WITHDRAW_DURATION_SEC);
  }

  /**
   * Triggered when user clicks manual Withdraw on an embedded stab wound.
   * Plays baked `0 -> 1` omentum protrusion smoothly over `0.7s` in `update(dt)`.
   */
  public handleStabManualWithdraw(woundId: string): void {
    // Disabled V1 protruding pale-yellow omentum loop on stab withdrawal.
    if (!ENABLE_LEGACY_MELEE_VISCERAL_PROPS) return;
    if (this.disposed) return;
    const pending = this.pendingAbdominalStabs.get(woundId);
    if (!pending || pending.spawned) return;
    if (this.torsoBisectionCommitted || this.dismembermentController?.isZoneSevered('torso_waist')) {
      this.pendingAbdominalStabs.delete(woundId);
      return;
    }

    pending.spawned = true;
    this.pendingAbdominalStabs.delete(woundId);
    this.commitLatestToFinal();
    this.spawnStabOmentumLoop(
      pending.entryPoint,
      pending.entryNormal,
      DEFAULT_STAB_WITHDRAW_START_T,
      0,
      MANUAL_WITHDRAW_DURATION_SEC
    );
  }

  /**
   * Handles Cases 4 (High-Velocity Abdominal Gunshot Exit) and 8 (High-Velocity Headshot Exit).
   */
  public handleFirearmShot(report: ShotReport): void {
    if (this.disposed) return;
    this.commitLatestToFinal();

    const impactVel = report.ballistics.impactVelocityMs;
    // Exit-wound thresholds are evaluated per projectile: a single shotgun pellet carries only its own energy
    const impactEnergy = report.ballistics.impactEnergyPerProjectileJ;

    let selectedAbdomenProj: { exitPos: Vector3; exitNorm: Vector3; ratio: number } | null = null;
    let selectedHeadProj: { exitPos: Vector3; exitNorm: Vector3; ratio: number } | null = null;

    for (let i = 0; i < report.projectiles.length; i++) {
      const proj = report.projectiles[i];
      if (!proj.hitCharacter || !proj.isThroughAndThrough || !proj.exitPoint || !proj.exitNormal) {
        continue;
      }
      const exitPos = new Vector3(proj.exitPoint.x, proj.exitPoint.y, proj.exitPoint.z);
      const exitNorm = new Vector3(proj.exitNormal.x, proj.exitNormal.y, proj.exitNormal.z);
      if (exitNorm.lengthSquared() < 1e-6) {
        exitNorm.set(0, 0, -1);
      } else {
        exitNorm.normalize();
      }
      const normY = this.getNormalizedHeight(exitPos.y);

      let hitBrain = false;
      let hitAbdomen = false;
      for (let j = 0; j < proj.organHits.length; j++) {
        const oh = proj.organHits[j];
        if (oh.organId === 'brain') hitBrain = true;
        if (
          oh.organId === 'stomach' ||
          oh.organId === 'liver' ||
          oh.organId === 'spleen' ||
          oh.organId === 'smallIntestine' ||
          oh.organId === 'largeIntestine' ||
          oh.organId === 'kidneys'
        ) {
          hitAbdomen = true;
        }
      }

      const isHighVelOrLargeHead =
        impactVel >= 360 || impactEnergy >= 480 || proj.exitToEntryRatio >= 1.35;
      const isHighVelOrLargeAbd =
        impactVel >= 410 || impactEnergy >= 620 || proj.exitToEntryRatio >= 1.48;

      if (
        !selectedHeadProj &&
        isHighVelOrLargeHead &&
        (hitBrain || proj.fallbackZone === 'head_face' || normY >= 0.89)
      ) {
        selectedHeadProj = { exitPos, exitNorm, ratio: proj.exitToEntryRatio };
      } else if (
        !selectedAbdomenProj &&
        isHighVelOrLargeAbd &&
        (hitAbdomen ||
          proj.fallbackZone === 'abdomen_wall' ||
          proj.fallbackZone === 'pelvis_hip' ||
          (normY >= 0.45 && normY <= 0.67))
      ) {
        selectedAbdomenProj = { exitPos, exitNorm, ratio: proj.exitToEntryRatio };
      }
    }

    if (selectedHeadProj) {
      this.spawnCranialFragments(
        selectedHeadProj.exitPos,
        selectedHeadProj.exitNorm,
        selectedHeadProj.exitNorm,
        'firearm',
        DEFAULT_FIREARM_START_T
      );
      return;
    }

    if (selectedAbdomenProj) {
      this.spawnAbdominalGunshotExit(
        selectedAbdomenProj.exitPos,
        selectedAbdomenProj.exitNorm,
        selectedAbdomenProj.ratio
      );
    }
  }

  // ==========================================================================
  // Slow-Mo Scrubbing (`onScrub`) & Frame Update (`update`) — ZERO Allocations
  // ==========================================================================

  /**
   * Synchronizes the latest attack's pre-baked visceral timeline with Slow-Mo playback/scrubbing.
   * NEVER re-spawns or re-bakes meshes. Zero heap allocations per call.
   *
   * @param t Normalized timeline progress `[0..1]`
   * @param sourceMode Mode driving the scrubber (`firearm` | `stab` | `slash`)
   * @param isExplicitScrubOrPlaying True when user is actively scrubbing or replaying Slow-Mo
   */
  public onScrub(t: number, sourceMode: SimulatorMode, isExplicitScrubOrPlaying = true): void {
    if (this.disposed) return;
    const g = this.latestGroup;
    if (!g || g.disposed || g.committed || g.sourceMode !== sourceMode) return;

    const clampedT = clamp(Number.isFinite(t) ? t : 0, 0, 1);

    // Let live real-time spill/protrusion finish smoothly if the controller just emitted its idle t=1 snapshot
    if (g.autoPlay && clampedT >= 0.999 && !isExplicitScrubOrPlaying) {
      return;
    }

    // Any active scrub/replay/rewind cancels standalone auto-play and follows `t` deterministically
    g.autoPlay = false;

    if (clampedT < g.startT) {
      this.applyGroupAtU(g, 0, false);
      if (g.isTorsoBisection && !this.torsoBisectionCommitted) {
        // Restore internal abdominal organs when rewinding before torso bisection cut!
        this.organPhysics?.setAbdominalOrgansHidden(false);
      }
      return;
    }

    const denom = Math.max(0.01, 1 - g.startT);
    const u = clamp((clampedT - g.startT) / denom, 0, 1);
    this.applyGroupAtU(g, u, true);
    if (g.isTorsoBisection) {
      this.organPhysics?.setAbdominalOrgansHidden(true);
    }
  }

  /**
   * Advances standalone live animations (e.g., real-time spill, manual stab withdraw `0 -> 1` over `0.7s`)
   * and pulses revealed chest-slash lung lobes in sync with `organPhysics` respiration wave.
   * Once all animations rest at `u = 1.0` (and no chest lung lobe is active), idle CPU cost is 0%.
   */
  public update(dt: number): void {
    if (this.disposed) return;
    const clampedDt = clamp(Number.isFinite(dt) ? dt : 0, 0, 0.05);

    // 1. Advance standalone live auto-play (if active on latest group)
    const g = this.latestGroup;
    if (g && !g.disposed && g.autoPlay) {
      if (g.autoPlayDelay > 0) {
        g.autoPlayDelay -= clampedDt;
      } else {
        g.autoPlayElapsed += clampedDt;
        const u = clamp(g.autoPlayElapsed / Math.max(0.05, g.autoPlayDuration), 0, 1);
        this.applyGroupAtU(g, u, true);
        if (g.isTorsoBisection) {
          this.organPhysics?.setAbdominalOrgansHidden(true);
        }
        if (u >= 1.0) {
          g.autoPlay = false;
        }
      }
    }

    // 2. Pulse revealed chest-slash lung lobe(s) with organPhysics respiration rate (zero alloc)
    const breathWave = this.organPhysics?.getRespirationWave() ?? 0;
    for (let gi = 0; gi < this.groups.length; gi++) {
      const grp = this.groups[gi];
      if (grp.disposed || !grp.visible) continue;
      for (let pi = 0; pi < grp.staticProps.length; pi++) {
        const prop = grp.staticProps[pi];
        if (prop.disposed || !prop.pulseWithLung || !prop.mesh.isVisible) continue;
        const expand = 1 + breathWave * 0.095;
        const expandZ = 1 + breathWave * 0.14;
        prop.mesh.scaling.set(
          prop.baseScaling.x * expand,
          prop.baseScaling.y * (1 + breathWave * 0.07),
          prop.baseScaling.z * expandZ
        );
      }
    }
  }

  // ==========================================================================
  // Pre-Baked Interpolation Applicator (ZERO Heap Allocations)
  // ==========================================================================

  private applyGroupAtU(group: VisceralGroup, u01: number, visible: boolean): void {
    const u = clamp(u01, 0, 1);
    group.currentU = u;
    group.visible = visible;

    const frameF = u * BAKE_STEPS;
    const k0 = Math.min(BAKE_STEPS, Math.floor(frameF));
    const k1 = Math.min(BAKE_STEPS, k0 + 1);
    const alpha = frameF - k0;

    // 1. Update Verlet chains + tucked mesentery ribbons in-place (ZERO per-frame allocations)
    for (let ci = 0; ci < group.verletChains.length; ci++) {
      const chain = group.verletChains[ci];
      if (chain.disposed || chain.mesh.isDisposed()) continue;
      chain.mesh.isVisible = visible;
      const mes = chain.mesenteryRibbon;
      if (mes && !mes.disposed && !mes.mesh.isDisposed()) {
        mes.mesh.isVisible = visible;
      }
      if (!visible) continue;
      if (Math.abs(u - chain.lastAppliedU) < 1e-5) continue;
      chain.lastAppliedU = u;

      const n = chain.nodeCount;
      const base0 = k0 * n * 3;
      const base1 = k1 * n * 3;
      const buf = chain.frames;

      for (let i = 0; i < n; i++) {
        const i0 = base0 + i * 3;
        const i1 = base1 + i * 3;
        chain.pathScratch[i].set(
          buf[i0] + (buf[i1] - buf[i0]) * alpha,
          buf[i0 + 1] + (buf[i1 + 1] - buf[i0 + 1]) * alpha,
          buf[i0 + 2] + (buf[i1 + 2] - buf[i0 + 2]) * alpha
        );
      }

      MeshBuilder.CreateTube(chain.mesh.name, chain.tubeUpdateOpts);

      if (mes && !mes.disposed && !mes.mesh.isDisposed()) {
        mes.lastAppliedU = u;
        const mn = mes.nodeCount;
        const mBase0 = k0 * mn * 3;
        const mBase1 = k1 * mn * 3;
        const fl = mes.framesLeft;
        const fr = mes.framesRight;
        for (let i = 0; i < mn; i++) {
          const i0 = mBase0 + i * 3;
          const i1 = mBase1 + i * 3;
          mes.leftScratch[i].set(
            fl[i0] + (fl[i1] - fl[i0]) * alpha,
            fl[i0 + 1] + (fl[i1 + 1] - fl[i0 + 1]) * alpha,
            fl[i0 + 2] + (fl[i1 + 2] - fl[i0 + 2]) * alpha
          );
          mes.rightScratch[i].set(
            fr[i0] + (fr[i1] - fr[i0]) * alpha,
            fr[i0 + 1] + (fr[i1 + 1] - fr[i0 + 1]) * alpha,
            fr[i0 + 2] + (fr[i1 + 2] - fr[i0 + 2]) * alpha
          );
        }
        MeshBuilder.CreateRibbon(mes.mesh.name, mes.ribbonUpdateOpts);
      }
    }

    // 2. Update rigid-body organs / tissue chunks + floor stain & progressive skid-trail reveal
    for (let ri = 0; ri < group.rigidBodies.length; ri++) {
      const body = group.rigidBodies[ri];
      if (body.disposed || body.mesh.isDisposed()) continue;
      body.mesh.isVisible = visible;
      body.mesh.setEnabled(visible);
      if (body.floorStain && !body.floorStain.isDisposed()) {
        body.floorStain.isVisible = visible && u >= body.impactProgress;
      }
      const skid = body.skidTrail;
      if (skid && !skid.disposed && !skid.mesh.isDisposed() && skid.mesh.subMeshes.length > 0) {
        if (!visible || u < skid.startU) {
          skid.mesh.isVisible = false;
          skid.mesh.subMeshes[0].indexCount = 0;
        } else {
          skid.mesh.isVisible = true;
          const span = Math.max(0.01, skid.endU - skid.startU);
          const frac = clamp((u - skid.startU) / span, 0, 1);
          const segs = Math.max(1, Math.min(skid.segmentCount, Math.ceil(frac * skid.segmentCount)));
          skid.mesh.subMeshes[0].indexCount = segs * skid.indicesPerSeg;
        }
      }
      if (!visible) continue;
      if (Math.abs(u - body.lastAppliedU) < 1e-5) continue;
      body.lastAppliedU = u;

      const p0 = k0 * 3;
      const p1 = k1 * 3;
      const pb = body.posFrames;
      body.mesh.position.set(
        pb[p0] + (pb[p1] - pb[p0]) * alpha,
        pb[p0 + 1] + (pb[p1 + 1] - pb[p0 + 1]) * alpha,
        pb[p0 + 2] + (pb[p1 + 2] - pb[p0 + 2]) * alpha
      );

      const q0 = k0 * 4;
      const q1 = k1 * 4;
      const qb = body.quatFrames;
      this.scratchQuatA.set(qb[q0], qb[q0 + 1], qb[q0 + 2], qb[q0 + 3]);
      this.scratchQuatB.set(qb[q1], qb[q1 + 1], qb[q1 + 2], qb[q1 + 3]);
      Quaternion.SlerpToRef(this.scratchQuatA, this.scratchQuatB, alpha, this.scratchQuatOut);
      if (body.mesh.rotationQuaternion) {
        body.mesh.rotationQuaternion.copyFrom(this.scratchQuatOut);
      }
    }

    // 3. Update pre-baked pulsatile arterial spurt arc(s) (torso_waist, neck_head, limbs)
    for (let ai = 0; ai < group.arterialArcs.length; ai++) {
      const arc = group.arterialArcs[ai];
      if (arc.disposed || arc.mesh.isDisposed()) continue;
      const arcActive = visible && u > 0.01 && u < 0.94;
      arc.mesh.isVisible = arcActive;
      if (!arcActive) continue;

      // Pulsatile systolic visibility & thickness modulation decaying with pressure drop
      const fadeIn = clamp((u - 0.01) / 0.08, 0, 1);
      const fadeOut = clamp((0.94 - u) / 0.30, 0, 1);
      const pulse = 0.55 + 0.45 * Math.pow(Math.max(0, Math.sin(u * Math.PI * 5.0)), 2);
      arc.mesh.visibility = fadeIn * fadeOut * (0.65 + 0.35 * pulse);

      if (Math.abs(u - arc.lastAppliedU) < 1e-5) continue;
      arc.lastAppliedU = u;

      const n = arc.nodeCount;
      const base0 = k0 * n * 3;
      const base1 = k1 * n * 3;
      const buf = arc.frames;
      for (let i = 0; i < n; i++) {
        const i0 = base0 + i * 3;
        const i1 = base1 + i * 3;
        arc.pathScratch[i].set(
          buf[i0] + (buf[i1] - buf[i0]) * alpha,
          buf[i0 + 1] + (buf[i1 + 1] - buf[i0 + 1]) * alpha,
          buf[i0 + 2] + (buf[i1 + 2] - buf[i0 + 2]) * alpha
        );
      }
      arc.tubeUpdateOpts.radius = arc.baseRadius * (0.65 + 0.45 * pulse) * (1 - u * 0.42);
      MeshBuilder.CreateTube(arc.mesh.name, arc.tubeUpdateOpts);
    }

    // 4. Update static/pulsing recessed anatomy props (ribs, lung lobe, bone stub, trachea, mucosal rim)
    for (let si = 0; si < group.staticProps.length; si++) {
      const prop = group.staticProps[si];
      if (prop.disposed || prop.mesh.isDisposed()) continue;
      prop.mesh.isVisible = visible && u >= prop.revealMinU;
    }
  }

  // ==========================================================================
  // Case Implementations (1 through 8)
  // ==========================================================================

  /**
   * Case 1: Dual-Half Torso Bisection (`torso_waist` severed).
   * - ZERO upward red pegs: all lower loops emerge smoothly from outer anterior/antero-lateral rim
   *   (`0.92–0.98 * stumpRadius`) and bend downward over the lip with 3-part leg/hip collision.
   * - Upper falling torso (`severedUpperNode`): 1–2 upper bowel/omentum loops parented directly
   *   to `severedUpperNode` in local space so they tumble & land with the upper torso.
   * - `cutY`-aware organ selection (subcostal vs umbilical vs low pelvic).
   * - `swingForceN` & `slashDir` velocity impulse scaling + glossy floor blood skid trails.
   */
  private spawnTorsoBisection(
    stumpPos: Vector3,
    stumpNormal: Vector3,
    stumpRadius: number,
    slashDir: Vector3,
    cutY: number,
    swingForceN: number,
    severedUpperNode: TransformNode | null,
    severedComWorld: Vector3
  ): void {
    // Clean up any earlier abdominal slash evisceration / stab omentum & upper-body props above severed waist
    this.disposePriorAbdominalEvisceration(stumpPos.y);
    this.pendingAbdominalStabs.clear();

    const scale = this.getHeightScale();
    buildOrthonormalBasis(stumpNormal, this.scratchRight, this.scratchForward);
    // Ensure forward biases toward front (+Z) so viscera spill visibly over the anterior lip
    if (this.scratchForward.z < 0) {
      this.scratchForward.scaleInPlace(-1);
      this.scratchRight.scaleInPlace(-1);
    }

    // Horizontal blade direction & Swing Force scaling (~750 N = gentle spill; 1200–1500 N = tangential launch)
    const slashHoriz = new Vector3(slashDir.x, 0, slashDir.z);
    if (slashHoriz.lengthSquared() < 1e-4) {
      slashHoriz.set(this.scratchForward.x, 0, this.scratchForward.z);
    }
    if (slashHoriz.lengthSquared() > 1e-6) {
      slashHoriz.normalize();
    } else {
      slashHoriz.set(0, 0, 1);
    }
    const forceT = clamp((swingForceN - 700) / 800, 0, 1); // 750N -> 0.06, 1200N -> 0.625, 1500N -> 1.0

    // cutY-aware anatomical level classification
    const cutNormY = this.getNormalizedHeight(cutY);
    const cutLevel: 'subcostal' | 'umbilical' | 'pelvic' =
      cutNormY >= 0.60 ? 'subcostal' : cutNormY >= 0.53 ? 'umbilical' : 'pelvic';

    const group = this.createGroup(
      'slash',
      DEFAULT_SEVER_SLASH_START_T,
      true,
      false,
      LIVE_SPILL_DURATION_SEC
    );

    // Measure generous outer anterior/antero-lateral rim radius (0.92–0.98 * stumpRadius, clearing pelvis shell)
    const outerRimBase = Math.max(
      stumpRadius * 0.95,
      this.pelvisShell.rz + COLLIDER_CLEARANCE_MARGIN * scale * 0.85
    );

    // ------------------------------------------------------------------------
    // A. Lower Standing Stump: 2–3 coiled bowel loops on outer rim + 1–2 floor-piling lengths
    // ------------------------------------------------------------------------
    const lowerSpecs: ReadonlyArray<{
      ang: number;
      rimFactor: number;
      length: number;
      radius: number;
      fwdSpeed: number;
      addMesentery: boolean;
      seed: number;
    }> =
      cutLevel === 'subcostal'
        ? [
            // Subcostal: liver/stomach/spleen dominate; 2 draped rim loops + 1 floor coil
            { ang: -0.42, rimFactor: 0.94, length: 0.62 * scale, radius: 0.0135 * scale, fwdSpeed: 0.48, addMesentery: true, seed: 101 },
            { ang: 0.14, rimFactor: 0.96, length: 0.92 * scale, radius: 0.0148 * scale, fwdSpeed: 0.54, addMesentery: true, seed: 138 },
            { ang: 0.58, rimFactor: 0.93, length: 0.56 * scale, radius: 0.0128 * scale, fwdSpeed: 0.44, addMesentery: false, seed: 175 },
          ]
        : [
            // Umbilical & Low Pelvic: lush coiled intestines + mesentery dominate (3 draped + 1 long floor heap)
            { ang: -0.56, rimFactor: 0.94, length: 0.72 * scale, radius: 0.0138 * scale, fwdSpeed: 0.50, addMesentery: true, seed: 101 },
            { ang: -0.10, rimFactor: 0.97, length: 1.06 * scale, radius: 0.0152 * scale, fwdSpeed: 0.58, addMesentery: true, seed: 138 },
            { ang: 0.32, rimFactor: 0.96, length: 0.96 * scale, radius: 0.0144 * scale, fwdSpeed: 0.52, addMesentery: true, seed: 175 },
            { ang: 0.68, rimFactor: 0.93, length: 0.62 * scale, radius: 0.0130 * scale, fwdSpeed: 0.45, addMesentery: false, seed: 212 },
          ];

    // Accumulate resting floor coil nodes from earlier chains so subsequent lengths pile into a 3D layered heap!
    const priorFloorCoils: number[] = [];

    for (let c = 0; c < lowerSpecs.length; c++) {
      const sp = lowerSpecs[c];
      const cosA = Math.cos(sp.ang);
      const sinA = Math.sin(sp.ang);

      const dirX = this.scratchForward.x * cosA + this.scratchRight.x * sinA;
      const dirZ = this.scratchForward.z * cosA + this.scratchRight.z * sinA;
      const hLen = Math.hypot(dirX, dirZ) || 1;
      const nx = dirX / hLen;
      const nz = dirZ / hLen;

      // Anchor on the outer anterior / antero-lateral rim, slightly below cut lip so NOTHING pokes upward!
      const rimR = outerRimBase * sp.rimFactor;
      const anchor = new Vector3(
        stumpPos.x + nx * rimR,
        stumpPos.y - 0.010 * scale,
        stumpPos.z + nz * rimR
      );

      // Outward-and-downward emergence normal & velocity (scaled by swingForceN & slashDir)
      const outDir = new Vector3(nx, -0.26, nz).normalize();
      const tangentialKick = 0.16 + forceT * 0.58;
      const spillVel = new Vector3(
        nx * sp.fwdSpeed + slashHoriz.x * tangentialKick,
        -0.18 - forceT * 0.08,
        nz * sp.fwdSpeed + slashHoriz.z * tangentialKick
      );

      const chain = this.bakeVerletChain({
        category: 'bowel_omentum',
        nodeCount: BOWEL_NODES_BISECTION,
        startAnchor: anchor,
        endAnchor: null,
        totalLength: sp.length,
        radius: sp.radius,
        initialVelocity: spillVel,
        outwardNormal: outDir,
        material: this.mats.matIntestine,
        haustraRidges: true,
        addMesenteryRibbon: sp.addMesentery,
        mesenteryAnchorCenter: stumpPos,
        useTorsoCapsule: false,
        clampMaxY: stumpPos.y + 0.002 * scale, // Strictly prevents ANY upward red peg above waist cap
        priorFloorObstacles: priorFloorCoils,
        isAbdominalEvisceration: false,
        seed: sp.seed,
      });
      group.verletChains.push(chain);

      // Record final-frame floor nodes of this chain so the next chain coils in 3D on top of it
      const lastFrameBase = BAKE_STEPS * chain.nodeCount * 3;
      const floorThresh = this.floorY + sp.radius * 4.5;
      for (let ni = 4; ni < chain.nodeCount; ni += 2) {
        const y = chain.frames[lastFrameBase + ni * 3 + 1];
        if (y <= floorThresh) {
          priorFloorCoils.push(
            chain.frames[lastFrameBase + ni * 3],
            y,
            chain.frames[lastFrameBase + ni * 3 + 2],
            sp.radius * 1.15
          );
        }
      }
    }

    // ------------------------------------------------------------------------
    // B. Upper Falling Torso (`severedUpperNode`): 1–2 bowel/omentum loops parented directly
    //    to the upper torso's lower cut rim in local space (moves/falls seamlessly, NEVER floats!)
    // ------------------------------------------------------------------------
    if (severedUpperNode && !severedUpperNode.isDisposed()) {
      severedUpperNode.computeWorldMatrix(true);
      const upperLoopCount = cutLevel === 'subcostal' ? 1 : 2;
      const upperAngles = upperLoopCount === 1 ? [0.05] : [-0.36, 0.34];
      const upperRimR = clamp(stumpRadius * 0.88, 0.065 * scale, 0.135 * scale);

      for (let uIdx = 0; uIdx < upperAngles.length; uIdx++) {
        const ang = upperAngles[uIdx];
        const cosA = Math.cos(ang);
        const sinA = Math.sin(ang);
        const nx = this.scratchForward.x * cosA + this.scratchRight.x * sinA;
        const nz = this.scratchForward.z * cosA + this.scratchRight.z * sinA;
        const nLen = Math.hypot(nx, nz) || 1;
        const ux = nx / nLen;
        const uz = nz / nLen;

        // Express cut-rim anchor in `severedUpperNode` local space (exact at sever instant)
        const worldRim = new Vector3(
          stumpPos.x + ux * upperRimR,
          stumpPos.y + 0.008 * scale,
          stumpPos.z + uz * upperRimR
        );
        const localAnchor = worldRim.subtract(severedComWorld);
        const localCenter = stumpPos.subtract(severedComWorld);
        const localOutDir = new Vector3(ux * 0.42, -0.90, uz * 0.42).normalize();

        const upperChain = this.bakeVerletChain({
          category: 'bowel_omentum',
          nodeCount: BOWEL_NODES_UPPER_DRAPE,
          startAnchor: localAnchor,
          endAnchor: null,
          totalLength: (uIdx === 0 ? 0.23 : 0.18) * scale,
          radius: (uIdx === 0 ? 0.0128 : 0.0108) * scale,
          initialVelocity: new Vector3(ux * 0.25, -0.35, uz * 0.25),
          outwardNormal: localOutDir,
          material: uIdx === 1 && cutLevel === 'umbilical' ? this.mats.matOmentum : this.mats.matIntestine,
          haustraRidges: !(uIdx === 1 && cutLevel === 'umbilical'),
          addMesenteryRibbon: uIdx === 0,
          mesenteryAnchorCenter: localCenter,
          useTorsoCapsule: false,
          parentNode: severedUpperNode,
          isAbdominalEvisceration: false,
          seed: 260 + uIdx * 43,
        });
        group.verletChains.push(upperChain);
      }
    }

    // ------------------------------------------------------------------------
    // C. cutY-Aware Sculpted Rigid-Body Organs + Swing Force Impulse + Floor Skid Trails
    //    - High abdominal (subcostal): Liver, Stomach, Spleen dominate
    //    - Mid-waist (umbilical): Lower sliced Liver + Stomach edge alongside intestines
    //    - Low pelvic: NO liver/stomach/spleen (lower bowel loops only!)
    // ------------------------------------------------------------------------
    interface OrganSpawnSpec {
      readonly kind: 'liver' | 'stomach' | 'spleen';
      readonly sliced: boolean;
      readonly offsetRight: number;
      readonly offsetFwd: number;
      readonly baseVelRight: number;
      readonly baseVelFwd: number;
      readonly baseVelUp: number;
      readonly radius: number;
      readonly stainRadius: number;
    }

    const organSpecs: OrganSpawnSpec[] = [];
    if (cutLevel === 'subcostal') {
      organSpecs.push(
        {
          kind: 'liver',
          sliced: false,
          offsetRight: 0.055 * scale,
          offsetFwd: 0.045 * scale,
          baseVelRight: 0.34,
          baseVelFwd: 0.56,
          baseVelUp: 0.22,
          radius: 0.052 * scale,
          stainRadius: 0.19 * scale,
        },
        {
          kind: 'stomach',
          sliced: false,
          offsetRight: -0.038 * scale,
          offsetFwd: 0.052 * scale,
          baseVelRight: -0.26,
          baseVelFwd: 0.66,
          baseVelUp: 0.28,
          radius: 0.045 * scale,
          stainRadius: 0.17 * scale,
        },
        {
          kind: 'spleen',
          sliced: false,
          offsetRight: -0.078 * scale,
          offsetFwd: 0.022 * scale,
          baseVelRight: -0.48,
          baseVelFwd: 0.44,
          baseVelUp: 0.18,
          radius: 0.034 * scale,
          stainRadius: 0.14 * scale,
        }
      );
    } else if (cutLevel === 'umbilical') {
      // Mid-waist umbilical cut: intestines dominate + lower sliced liver edge & stomach
      organSpecs.push(
        {
          kind: 'liver',
          sliced: true,
          offsetRight: 0.052 * scale,
          offsetFwd: 0.044 * scale,
          baseVelRight: 0.30,
          baseVelFwd: 0.52,
          baseVelUp: 0.18,
          radius: 0.046 * scale,
          stainRadius: 0.17 * scale,
        },
        {
          kind: 'stomach',
          sliced: false,
          offsetRight: -0.040 * scale,
          offsetFwd: 0.048 * scale,
          baseVelRight: -0.24,
          baseVelFwd: 0.60,
          baseVelUp: 0.22,
          radius: 0.042 * scale,
          stainRadius: 0.15 * scale,
        }
      );
    }
    // Low pelvic cut (`cutLevel === 'pelvic'`): organSpecs intentionally stays empty (bowel loops only!)

    const forceSpeedMult = 0.62 + forceT * 1.18; // ~750N -> 0.69 gentle drop; 1200–1500N -> 1.36–1.80 tangential launch
    const slashImpulseMag = 0.20 + forceT * 1.65;

    for (let i = 0; i < organSpecs.length; i++) {
      const spec = organSpecs[i];
      const spawnPos = new Vector3(
        stumpPos.x + this.scratchRight.x * spec.offsetRight + this.scratchForward.x * spec.offsetFwd,
        stumpPos.y + 0.010 * scale,
        stumpPos.z + this.scratchRight.z * spec.offsetRight + this.scratchForward.z * spec.offsetFwd
      );
      const vel = new Vector3(
        (this.scratchRight.x * spec.baseVelRight + this.scratchForward.x * spec.baseVelFwd) * forceSpeedMult +
          slashHoriz.x * slashImpulseMag * (0.85 + i * 0.14),
        spec.baseVelUp * (0.75 + forceT * 0.55),
        (this.scratchRight.z * spec.baseVelRight + this.scratchForward.z * spec.baseVelFwd) * forceSpeedMult +
          slashHoriz.z * slashImpulseMag * (0.85 + i * 0.14)
      );
      const angVel = new Vector3(
        detSigned(210 + i * 19) * (3.8 + forceT * 3.8),
        detSigned(211 + i * 23) * (3.2 + forceT * 3.2),
        detSigned(212 + i * 29) * (4.0 + forceT * 3.6)
      );
      const organMesh = this.createVisceralOrganMesh(spec.kind, scale, spec.sliced);
      const rigid = this.bakeRigidBody({
        mesh: organMesh,
        startPos: spawnPos,
        initialVel: vel,
        initialAngVel: angVel,
        radius: spec.radius,
        stainRadius: spec.stainRadius,
        usePelvisPushOut: true,
        createSkidTrail: true,
      });
      group.rigidBodies.push(rigid);
    }

    // ------------------------------------------------------------------------
    // D. Pre-Baked Pulsatile Abdominal Aorta Arterial Spurt Arc
    // ------------------------------------------------------------------------
    const aortaOrigin = new Vector3(
      stumpPos.x - this.scratchRight.x * (0.012 * scale) - this.scratchForward.x * (stumpRadius * 0.18),
      stumpPos.y + 0.004 * scale,
      stumpPos.z - this.scratchRight.z * (0.012 * scale) - this.scratchForward.z * (stumpRadius * 0.18)
    );
    const aortaVel = new Vector3(
      this.scratchForward.x * 1.05 + slashHoriz.x * (0.35 + forceT * 0.45),
      1.55,
      this.scratchForward.z * 1.05 + slashHoriz.z * (0.35 + forceT * 0.45)
    );
    group.arterialArcs.push(this.bakeArterialSprayArc(aortaOrigin, aortaVel, 0.0052 * scale));

    // Hide duplicate static abdominal organs in organPhysics
    this.organPhysics?.setAbdominalOrgansHidden(true);
    this.forensicFindings.add(FINDING_TORSO_BISECTION_TH);
    this.activateNewLatestGroup(group);
  }

  /** Case 2: Deep Abdominal Slash (`> 4.5 cm`, non-severing) — Bowel Evisceration */
  private spawnAbdominalSlashEvisceration(
    pts: readonly Vector3[],
    norms: readonly Vector3[],
    midIdx: number
  ): void {
    const scale = this.getHeightScale();
    const group = this.createGroup('slash', DEFAULT_SEVER_SLASH_START_T, false, true, LIVE_SPILL_DURATION_SEC);

    const n = pts.length;
    const loopCount = n >= 5 ? 2 : 1;

    for (let l = 0; l < loopCount; l++) {
      const fracA = loopCount === 1 ? 0.28 : l === 0 ? 0.20 : 0.46;
      const fracB = loopCount === 1 ? 0.72 : l === 0 ? 0.56 : 0.82;
      const idxA = clamp(Math.floor((n - 1) * fracA), 0, n - 1);
      const idxB = clamp(Math.floor((n - 1) * fracB), 0, n - 1);

      const nA = (norms[idxA] ?? norms[midIdx] ?? new Vector3(0, 0, 1)).clone().normalize();
      const nB = (norms[idxB] ?? norms[midIdx] ?? new Vector3(0, 0, 1)).clone().normalize();
      const avgNorm = nA.add(nB).normalize();

      // Tuck both ends 6mm inside the slash wound margins so endpoints NEVER float outside the skin
      const startAnchor = pts[idxA].subtract(nA.scale(0.006 * scale));
      const endAnchor = pts[idxB].subtract(nB.scale(0.006 * scale));

      const spanDist = Vector3.Distance(startAnchor, endAnchor);
      const loopLength = Math.max(spanDist * 2.55, (0.24 + l * 0.05) * scale);

      const spillVel = new Vector3(
        avgNorm.x * (0.68 + l * 0.14),
        -0.12,
        avgNorm.z * (0.68 + l * 0.14)
      );

      const chain = this.bakeVerletChain({
        category: 'bowel_omentum',
        nodeCount: BOWEL_NODES_EVISCERATION,
        startAnchor,
        endAnchor,
        totalLength: loopLength,
        radius: (0.0128 + l * 0.0014) * scale,
        initialVelocity: spillVel,
        outwardNormal: avgNorm,
        material: this.mats.matIntestine,
        haustraRidges: true,
        useTorsoCapsule: true,
        isAbdominalEvisceration: true,
        seed: 310 + l * 41,
      });
      group.verletChains.push(chain);
    }

    this.forensicFindings.add(FINDING_ABDOMINAL_SLASH_EVISCERATION_TH);
    this.activateNewLatestGroup(group);
  }

  /** Case 3: Deep Abdominal Stab (On Withdrawal ONLY) — Pale-yellow bloody Omentum loop */
  private spawnStabOmentumLoop(
    entryPoint: Vector3,
    entryNormal: Vector3,
    startT: number,
    autoPlayDelay: number,
    autoPlayDuration: number
  ): void {
    const scale = this.getHeightScale();
    const outNorm = entryNormal.clone();
    if (outNorm.lengthSquared() < 1e-6) outNorm.set(0, 0, 1);
    else outNorm.normalize();

    buildOrthonormalBasis(outNorm, this.scratchRight, this.scratchForward);
    const halfMargin = 0.0085 * scale;
    const startAnchor = entryPoint
      .subtract(outNorm.scale(0.005 * scale))
      .subtract(this.scratchRight.scale(halfMargin));
    const endAnchor = entryPoint
      .subtract(outNorm.scale(0.005 * scale))
      .add(this.scratchRight.scale(halfMargin));

    const group = this.createGroup('stab', startT, false, true, autoPlayDuration);
    group.autoPlayDelay = autoPlayDelay;

    const chain = this.bakeVerletChain({
      category: 'bowel_omentum',
      nodeCount: OMENTUM_NODES,
      startAnchor,
      endAnchor,
      totalLength: 0.115 * scale,
      radius: 0.0085 * scale,
      initialVelocity: outNorm.scale(0.55).add(new Vector3(0, -0.15, 0)),
      outwardNormal: outNorm,
      material: this.mats.matOmentum,
      haustraRidges: false,
      useTorsoCapsule: true,
      isAbdominalEvisceration: true,
      seed: 420 + this.uidCounter,
    });
    group.verletChains.push(chain);

    this.forensicFindings.add(FINDING_STAB_OMENTUM_TH);
    this.activateNewLatestGroup(group);
  }

  /** Case 4: High-Velocity Abdominal Gunshot Exit — 3-5 tissue chunks + mucosal rim peek */
  private spawnAbdominalGunshotExit(
    exitPos: Vector3,
    exitNorm: Vector3,
    exitToEntryRatio: number
  ): void {
    const scale = this.getHeightScale();
    const group = this.createGroup('firearm', DEFAULT_FIREARM_START_T, false, false, 0);
    // Firearm Slow-Mo is driven directly by BallisticsEngine syncImpactProgress(u01)
    group.autoPlay = false;

    buildOrthonormalBasis(exitNorm, this.scratchRight, this.scratchForward);
    const chunkCount = exitToEntryRatio >= 2.1 ? 5 : exitToEntryRatio >= 1.7 ? 4 : 3;

    for (let i = 0; i < chunkCount; i++) {
      const spreadR = detSigned(500 + i * 17) * 0.016 * scale;
      const spreadF = detSigned(501 + i * 23) * 0.016 * scale;
      const spawnPos = new Vector3(
        exitPos.x + exitNorm.x * 0.012 + this.scratchRight.x * spreadR + this.scratchForward.x * spreadF,
        exitPos.y + exitNorm.y * 0.012 + this.scratchRight.y * spreadR + this.scratchForward.y * spreadF,
        exitPos.z + exitNorm.z * 0.012 + this.scratchRight.z * spreadR + this.scratchForward.z * spreadF
      );
      const speed = 1.65 + detHash(502 + i * 31) * 1.35;
      const vel = new Vector3(
        exitNorm.x * speed + this.scratchRight.x * detSigned(503 + i * 13) * 0.55,
        exitNorm.y * speed + 0.25 + detHash(504 + i * 11) * 0.45,
        exitNorm.z * speed + this.scratchForward.z * detSigned(505 + i * 19) * 0.55
      );
      const angVel = new Vector3(
        detSigned(510 + i * 7) * 10.5,
        detSigned(511 + i * 9) * 9.0,
        detSigned(512 + i * 13) * 11.2
      );
      const chunkRadius = (0.011 + detHash(515 + i * 5) * 0.008) * scale;
      const mesh = this.createTissueChunkMesh(
        i % 2 === 0 ? this.mats.matVisceralOrgan : this.mats.matIntestine,
        chunkRadius,
        520 + i
      );
      const rigid = this.bakeRigidBody({
        mesh,
        startPos: spawnPos,
        initialVel: vel,
        initialAngVel: angVel,
        radius: chunkRadius,
        stainRadius: 0.055 * scale + chunkRadius * 2.2,
        usePelvisPushOut: false,
      });
      group.rigidBodies.push(rigid);
    }

    // Subtle mucosal rim peek flush at exit wound (body-anchored)
    const rimMesh = MeshBuilder.CreateTorus(
      `visceral_mucosal_rim_${++this.uidCounter}`,
      {
        diameter: 0.022 * scale,
        thickness: 0.0065 * scale,
        tessellation: 14,
      },
      this.scene
    );
    rimMesh.material = this.mats.matIntestine;
    rimMesh.isPickable = false;
    rimMesh.isVisible = false;
    this.attachMeshToBodyAtWorldPose(
      rimMesh,
      exitPos.subtract(exitNorm.scale(0.002 * scale)),
      exitNorm,
      true
    );
    group.staticProps.push({
      mesh: rimMesh,
      baseScaling: rimMesh.scaling.clone(),
      pulseWithLung: false,
      revealMinU: 0.05,
      anchorWorldY: exitPos.y,
      disposed: false,
    });

    this.forensicFindings.add(FINDING_GUNSHOT_ABDOMEN_EXIT_TH);
    this.activateNewLatestGroup(group);
  }

  /** Case 5: Deep Chest Slash (`> 4.0 cm`, non-severing) — Broken rib tips + pulsing crimson lung lobe */
  private spawnDeepChestSlash(
    pts: readonly Vector3[],
    norms: readonly Vector3[],
    midIdx: number,
    midNorm: Vector3,
    maxDepthCm: number
  ): void {
    const scale = this.getHeightScale();
    const group = this.createGroup('slash', DEFAULT_SEVER_SLASH_START_T, false, false, 0.55);

    const n = pts.length;
    const ribCount = maxDepthCm >= 6.0 ? 3 : 2;

    // 2–3 pale broken rib-tip meshes recessed flush inside the slash wound margin
    for (let r = 0; r < ribCount; r++) {
      const frac = ribCount === 2 ? (r === 0 ? 0.34 : 0.66) : 0.25 + r * 0.25;
      const idx = clamp(Math.floor((n - 1) * frac), 0, n - 1);
      const pt = pts[idx];
      const norm = (norms[idx] ?? midNorm).clone().normalize();
      buildOrthonormalBasis(norm, this.scratchRight, this.scratchForward);

      const ribMesh = MeshBuilder.CreateCylinder(
        `visceral_rib_tip_${++this.uidCounter}`,
        {
          height: 0.028 * scale,
          diameterTop: 0.0045 * scale,
          diameterBottom: 0.0095 * scale,
          tessellation: 8,
        },
        this.scene
      );
      ribMesh.material = this.mats.matBoneCartilage;
      ribMesh.isPickable = false;
      ribMesh.isVisible = false;

      // Recess flush inside the wound depth (6–10mm inside skin surface) so ribs never float outside
      const sideDir = r % 2 === 0 ? 1 : -1;
      const ribWorldPos = pt
        .subtract(norm.scale(0.0085 * scale))
        .add(this.scratchRight.scale(sideDir * 0.004 * scale));
      const ribAxis = this.scratchRight
        .scale(sideDir * 0.85)
        .add(norm.scale(0.32))
        .add(new Vector3(0, -0.18, 0))
        .normalize();

      this.attachMeshToBodyAtWorldPose(ribMesh, ribWorldPos, ribAxis, false);
      ribMesh.scaling.set(1.3, 1.0, 0.65);
      group.staticProps.push({
        mesh: ribMesh,
        baseScaling: ribMesh.scaling.clone(),
        pulseWithLung: false,
        revealMinU: 0.08,
        anchorWorldY: ribWorldPos.y,
        disposed: false,
      });
    }

    // Glossy crimson lung lobe recessed behind the broken ribs, gently pulsing with organPhysics respiration
    const lungMesh = MeshBuilder.CreateSphere(
      `visceral_chest_lung_lobe_${++this.uidCounter}`,
      { diameter: 0.044 * scale, segments: 10 },
      this.scene
    );
    lungMesh.material = this.mats.matLungLobe;
    lungMesh.isPickable = false;
    lungMesh.isVisible = false;

    const lungWorldPos = pts[midIdx].subtract(midNorm.scale(0.020 * scale));
    this.attachMeshToBodyAtWorldPose(lungMesh, lungWorldPos, midNorm, false);
    lungMesh.scaling.set(1.25, 1.05, 0.58);

    group.staticProps.push({
      mesh: lungMesh,
      baseScaling: lungMesh.scaling.clone(),
      pulseWithLung: true,
      revealMinU: 0.12,
      anchorWorldY: lungWorldPos.y,
      disposed: false,
    });

    this.forensicFindings.add(FINDING_CHEST_SLASH_RIB_LUNG_TH);
    this.activateNewLatestGroup(group);
  }

  /** Case 6: Limb Severing (`left_arm`, `right_arm`, `left_leg`, `right_leg`) */
  private spawnLimbSever(
    zone: SeverableZoneId,
    stumpPos: Vector3,
    stumpNormal: Vector3,
    stumpRadius: number,
    slashDir: Vector3
  ): void {
    const scale = this.getHeightScale();
    const isLeg = zone === 'left_leg' || zone === 'right_leg';
    const group = this.createGroup('slash', DEFAULT_SEVER_SLASH_START_T, false, false, LIVE_SPILL_DURATION_SEC);

    buildOrthonormalBasis(stumpNormal, this.scratchRight, this.scratchForward);

    // Off-white bone cross-section stub centered on standing stump
    const boneRadius = clamp(stumpRadius * (isLeg ? 0.34 : 0.30), 0.011 * scale, 0.024 * scale);
    const boneLength = (isLeg ? 0.028 : 0.022) * scale;
    const boneStub = MeshBuilder.CreateCylinder(
      `visceral_limb_bone_stub_${++this.uidCounter}`,
      {
        height: boneLength,
        diameterTop: boneRadius * 1.92,
        diameterBottom: boneRadius * 2.05,
        tessellation: 12,
      },
      this.scene
    );
    boneStub.material = this.mats.matBoneCartilage;
    boneStub.isPickable = false;
    boneStub.isVisible = false;

    const stubWorldPos = stumpPos.add(stumpNormal.scale(boneLength * 0.22));
    this.attachMeshToBodyAtWorldPose(boneStub, stubWorldPos, stumpNormal, false);
    group.staticProps.push({
      mesh: boneStub,
      baseScaling: boneStub.scaling.clone(),
      pulseWithLung: false,
      revealMinU: 0.02,
      anchorWorldY: stubWorldPos.y,
      disposed: false,
    });

    // 2–3 short dark-crimson Verlet tendon/vessel strands (6 nodes) dangling from stump rim
    const strandCount = isLeg ? 3 : 2;
    const rimR = clamp(stumpRadius * 0.68, 0.018 * scale, 0.055 * scale);
    for (let s = 0; s < strandCount; s++) {
      const ang = (s / strandCount) * Math.PI * 2 + 0.45;
      const cosA = Math.cos(ang);
      const sinA = Math.sin(ang);
      const anchor = new Vector3(
        stumpPos.x + (this.scratchRight.x * cosA + this.scratchForward.x * sinA) * rimR,
        stumpPos.y + (this.scratchRight.y * cosA + this.scratchForward.y * sinA) * rimR,
        stumpPos.z + (this.scratchRight.z * cosA + this.scratchForward.z * sinA) * rimR
      );
      const outDir = new Vector3(
        stumpNormal.x * 0.65 + (this.scratchRight.x * cosA + this.scratchForward.x * sinA) * 0.35,
        stumpNormal.y * 0.65 - 0.35,
        stumpNormal.z * 0.65 + (this.scratchRight.z * cosA + this.scratchForward.z * sinA) * 0.35
      ).normalize();

      const chain = this.bakeVerletChain({
        category: 'tendon',
        nodeCount: TENDON_NODES,
        startAnchor: anchor,
        endAnchor: null,
        totalLength: (isLeg ? 0.105 : 0.085) * scale + s * 0.012 * scale,
        radius: (isLeg ? 0.0042 : 0.0034) * scale,
        initialVelocity: outDir.scale(0.32),
        outwardNormal: outDir,
        material: this.mats.matTendonVessel,
        haustraRidges: false,
        useTorsoCapsule: false,
        isAbdominalEvisceration: false,
        seed: 600 + s * 31 + this.uidCounter,
      });
      group.verletChains.push(chain);
    }

    // Pulsatile femoral/brachial arterial spurt arc from major severed limb vessel
    const arteryOrigin = stumpPos.add(stumpNormal.scale(0.006 * scale));
    const spurtSpeed = isLeg ? 1.35 : 1.05;
    const arteryVel = new Vector3(
      stumpNormal.x * spurtSpeed + slashDir.x * 0.28,
      Math.max(0.45, stumpNormal.y * spurtSpeed + 0.65),
      stumpNormal.z * spurtSpeed + slashDir.z * 0.28
    );
    group.arterialArcs.push(
      this.bakeArterialSprayArc(arteryOrigin, arteryVel, (isLeg ? 0.0044 : 0.0036) * scale)
    );

    this.forensicFindings.add(FINDING_LIMB_SEVER_STUMP_TH);
    this.activateNewLatestGroup(group);
  }

  /** Case 7A: Neck Severing (`neck_head`) — Tracheal cartilage + esophagus + 2 strands + arterial spray arc (NO intestines!) */
  private spawnNeckSever(
    stumpPos: Vector3,
    stumpNormal: Vector3,
    stumpRadius: number,
    cutDir: Vector3
  ): void {
    const scale = this.getHeightScale();
    const group = this.createGroup('slash', DEFAULT_SEVER_SLASH_START_T, false, false, LIVE_SPILL_DURATION_SEC);

    buildOrthonormalBasis(stumpNormal, this.scratchRight, this.scratchForward);
    if (this.scratchForward.z < 0) {
      this.scratchForward.scaleInPlace(-1);
      this.scratchRight.scaleInPlace(-1);
    }

    // Pale ringed tracheal cartilage (3 stacked C-rings anterior on standing neck stump)
    const tracheaBase = stumpPos.add(this.scratchForward.scale(stumpRadius * 0.26));
    for (let r = 0; r < 3; r++) {
      const ring = MeshBuilder.CreateTorus(
        `visceral_trachea_ring_${++this.uidCounter}`,
        {
          diameter: 0.020 * scale,
          thickness: 0.0042 * scale,
          tessellation: 14,
        },
        this.scene
      );
      ring.material = this.mats.matBoneCartilage;
      ring.isPickable = false;
      ring.isVisible = false;
      const ringPos = tracheaBase.add(stumpNormal.scale((0.003 + r * 0.0052) * scale));
      this.attachMeshToBodyAtWorldPose(ring, ringPos, stumpNormal, true);
      group.staticProps.push({
        mesh: ring,
        baseScaling: ring.scaling.clone(),
        pulseWithLung: false,
        revealMinU: 0.02,
        anchorWorldY: ringPos.y,
        disposed: false,
      });
    }

    // Esophagus cross-section posterior to trachea
    const esophagus = MeshBuilder.CreateTorus(
      `visceral_esophagus_ring_${++this.uidCounter}`,
      {
        diameter: 0.015 * scale,
        thickness: 0.0038 * scale,
        tessellation: 12,
      },
      this.scene
    );
    esophagus.material = this.mats.matTendonVessel;
    esophagus.isPickable = false;
    esophagus.isVisible = false;
    const esoPos = stumpPos
      .add(this.scratchForward.scale(-stumpRadius * 0.08))
      .add(stumpNormal.scale(0.004 * scale));
    this.attachMeshToBodyAtWorldPose(esophagus, esoPos, stumpNormal, true);
    esophagus.scaling.set(1.15, 0.72, 1.0);
    group.staticProps.push({
      mesh: esophagus,
      baseScaling: esophagus.scaling.clone(),
      pulseWithLung: false,
      revealMinU: 0.02,
      anchorWorldY: esoPos.y,
      disposed: false,
    });

    // 2 short dangling dark-crimson vessel/tendon strands
    const rimR = clamp(stumpRadius * 0.58, 0.022 * scale, 0.044 * scale);
    for (let s = 0; s < 2; s++) {
      const side = s === 0 ? -1 : 1;
      const anchor = stumpPos
        .add(this.scratchRight.scale(side * rimR))
        .add(this.scratchForward.scale(rimR * 0.35));
      const outDir = this.scratchRight
        .scale(side * 0.65)
        .add(this.scratchForward.scale(0.55))
        .add(new Vector3(0, -0.35, 0))
        .normalize();

      const chain = this.bakeVerletChain({
        category: 'tendon',
        nodeCount: TENDON_NODES,
        startAnchor: anchor,
        endAnchor: null,
        totalLength: 0.075 * scale,
        radius: 0.0032 * scale,
        initialVelocity: outDir.scale(0.28),
        outwardNormal: outDir,
        material: this.mats.matTendonVessel,
        haustraRidges: false,
        useTorsoCapsule: false,
        isAbdominalEvisceration: false,
        seed: 710 + s * 29,
      });
      group.verletChains.push(chain);
    }

    // Brief parabolic carotid arterial spray arc
    const carotidOrigin = stumpPos
      .add(this.scratchRight.scale(rimR * 0.52))
      .add(stumpNormal.scale(0.006 * scale));
    const sprayVel = new Vector3(
      this.scratchForward.x * 0.95 + this.scratchRight.x * 0.48 + cutDir.x * 0.2,
      1.65,
      this.scratchForward.z * 0.95 + this.scratchRight.z * 0.48 + cutDir.z * 0.2
    );
    group.arterialArcs.push(this.bakeArterialSprayArc(carotidOrigin, sprayVel));

    this.forensicFindings.add(FINDING_NECK_TRACHEA_CAROTID_TH);
    this.activateNewLatestGroup(group);
  }

  /** Case 7B: Deep Neck Slash (non-severing) — Tracheal cartilage glimpse + 2 strands + arterial spray arc */
  private spawnDeepNeckSlash(
    midPt: Vector3,
    midNorm: Vector3,
    cutDir: Vector3
  ): void {
    const scale = this.getHeightScale();
    const group = this.createGroup('slash', DEFAULT_SEVER_SLASH_START_T, false, false, LIVE_SPILL_DURATION_SEC);
    buildOrthonormalBasis(midNorm, this.scratchRight, this.scratchForward);

    // Recessed tracheal cartilage rings visible inside deep neck incision
    for (let r = 0; r < 2; r++) {
      const ring = MeshBuilder.CreateTorus(
        `visceral_neck_slash_trachea_${++this.uidCounter}`,
        {
          diameter: 0.017 * scale,
          thickness: 0.0036 * scale,
          tessellation: 12,
        },
        this.scene
      );
      ring.material = this.mats.matBoneCartilage;
      ring.isPickable = false;
      ring.isVisible = false;
      const ringPos = midPt
        .subtract(midNorm.scale(0.006 * scale))
        .add(new Vector3(0, (r - 0.5) * 0.0065 * scale, 0));
      this.attachMeshToBodyAtWorldPose(ring, ringPos, new Vector3(0, 1, 0), true);
      group.staticProps.push({
        mesh: ring,
        baseScaling: ring.scaling.clone(),
        pulseWithLung: false,
        revealMinU: 0.08,
        anchorWorldY: ringPos.y,
        disposed: false,
      });
    }

    // 2 short dangling dark-crimson vessel strands
    for (let s = 0; s < 2; s++) {
      const side = s === 0 ? -1 : 1;
      const anchor = midPt
        .subtract(midNorm.scale(0.003 * scale))
        .add(this.scratchRight.scale(side * 0.012 * scale));
      const chain = this.bakeVerletChain({
        category: 'tendon',
        nodeCount: TENDON_NODES,
        startAnchor: anchor,
        endAnchor: null,
        totalLength: 0.062 * scale,
        radius: 0.0028 * scale,
        initialVelocity: midNorm.scale(0.32).add(new Vector3(0, -0.15, 0)),
        outwardNormal: midNorm,
        material: this.mats.matTendonVessel,
        haustraRidges: false,
        useTorsoCapsule: false,
        isAbdominalEvisceration: false,
        seed: 760 + s * 19,
      });
      group.verletChains.push(chain);
    }

    // Brief parabolic arterial spray arc outward from cut neck vessel
    const sprayVel = new Vector3(
      midNorm.x * 1.15 + cutDir.x * 0.25,
      1.15,
      midNorm.z * 1.15 + cutDir.z * 0.25
    );
    group.arterialArcs.push(this.bakeArterialSprayArc(midPt, sprayVel));

    this.forensicFindings.add(FINDING_NECK_TRACHEA_CAROTID_TH);
    this.activateNewLatestGroup(group);
  }

  /** Case 8: High-Velocity Headshot Exit or Deep Cranial Slash — 3–4 skull/brain fragments */
  private spawnCranialFragments(
    origin: Vector3,
    outNormal: Vector3,
    impulseDir: Vector3,
    sourceMode: SimulatorMode,
    startT: number
  ): void {
    const scale = this.getHeightScale();
    const group = this.createGroup(
      sourceMode,
      startT,
      false,
      false,
      sourceMode === 'firearm' ? 0 : LIVE_SPILL_DURATION_SEC
    );
    if (sourceMode === 'firearm') {
      group.autoPlay = false;
    }

    const dir = outNormal.clone();
    if (dir.lengthSquared() < 1e-6) dir.set(0, 0.2, -1);
    else dir.normalize();
    buildOrthonormalBasis(dir, this.scratchRight, this.scratchForward);

    const fragCount = 4;
    for (let i = 0; i < fragCount; i++) {
      const isSkull = i % 2 === 0;
      const fragRadius = (isSkull ? 0.011 : 0.0125) * scale * (0.85 + detHash(810 + i * 7) * 0.35);
      const spawnPos = new Vector3(
        origin.x + dir.x * 0.014 + this.scratchRight.x * detSigned(811 + i * 11) * 0.014 * scale,
        origin.y + dir.y * 0.014 + detSigned(812 + i * 13) * 0.012 * scale,
        origin.z + dir.z * 0.014 + this.scratchForward.z * detSigned(813 + i * 17) * 0.014 * scale
      );
      const speed = (sourceMode === 'firearm' ? 1.85 : 1.15) + detHash(815 + i * 19) * 1.05;
      const vel = new Vector3(
        dir.x * speed + impulseDir.x * 0.28 + this.scratchRight.x * detSigned(816 + i * 23) * 0.52,
        dir.y * speed + 0.42 + detHash(817 + i * 29) * 0.48,
        dir.z * speed + impulseDir.z * 0.28 + this.scratchForward.z * detSigned(818 + i * 31) * 0.52
      );
      const angVel = new Vector3(
        detSigned(820 + i * 7) * 12.0,
        detSigned(821 + i * 11) * 11.0,
        detSigned(822 + i * 13) * 10.5
      );
      const mesh = this.createTissueChunkMesh(
        isSkull ? this.mats.matBoneCartilage : this.mats.matBrainTissue,
        fragRadius,
        830 + i,
        isSkull
      );
      const rigid = this.bakeRigidBody({
        mesh,
        startPos: spawnPos,
        initialVel: vel,
        initialAngVel: angVel,
        radius: fragRadius,
        stainRadius: 0.048 * scale + fragRadius * 2.0,
        usePelvisPushOut: false,
      });
      group.rigidBodies.push(rigid);
    }

    this.forensicFindings.add(FINDING_CRANIAL_BRAIN_EJECTION_TH);
    this.activateNewLatestGroup(group);
  }

  // ==========================================================================
  // Pre-Baked Physics Solvers (Run ONCE at Spawn, < 1ms)
  // ==========================================================================

  private bakeVerletChain(opts: {
    category: VerletCategory;
    nodeCount: number;
    startAnchor: Vector3;
    endAnchor: Vector3 | null;
    totalLength: number;
    radius: number;
    initialVelocity: Vector3;
    outwardNormal: Vector3;
    material: PBRMaterial;
    haustraRidges: boolean;
    addMesenteryRibbon?: boolean;
    mesenteryAnchorCenter?: Vector3;
    useTorsoCapsule: boolean;
    clampMaxY?: number;
    priorFloorObstacles?: readonly number[];
    parentNode?: TransformNode | null;
    isAbdominalEvisceration: boolean;
    seed: number;
  }): BakedVerletChain {
    this.enforceVerletBudget(opts.category, 1);

    const n = opts.nodeCount;
    const pinEnd = opts.endAnchor !== null;
    const isLocalSevered = Boolean(opts.parentNode);
    const scale = this.getHeightScale();
    const restLen = Math.max(0.006, opts.totalLength / (n - 1));
    const minSelfDist = opts.radius * 2.25;
    const minSelfDistSq = minSelfDist * minSelfDist;
    const effectiveColliderMargin = COLLIDER_CLEARANCE_MARGIN * scale + opts.radius;

    const pos = new Float32Array(n * 3);
    const prev = new Float32Array(n * 3);
    const frames = new Float32Array((BAKE_STEPS + 1) * n * 3);

    const outN = opts.outwardNormal;
    buildOrthonormalBasis(outN, this.scratchRight, this.scratchForward);

    // Initialize frame 0 smoothly along emergence curve (never upward pegs, never coincident nodes)
    for (let i = 0; i < n; i++) {
      const f = i / (n - 1);
      const idx = i * 3;
      if (pinEnd && opts.endAnchor) {
        const arch = Math.sin(f * Math.PI) * 0.008;
        pos[idx] = opts.startAnchor.x + (opts.endAnchor.x - opts.startAnchor.x) * f + outN.x * arch;
        pos[idx + 1] = opts.startAnchor.y + (opts.endAnchor.y - opts.startAnchor.y) * f + outN.y * arch;
        pos[idx + 2] = opts.startAnchor.z + (opts.endAnchor.z - opts.startAnchor.z) * f + outN.z * arch;
      } else {
        const initSpacing = 0.0042 * scale;
        const curl = Math.sin(f * Math.PI * 2.4 + opts.seed) * 0.004 * scale;
        const droop = isLocalSevered ? -i * initSpacing * 0.85 : -i * initSpacing * 0.45;
        pos[idx] = opts.startAnchor.x + outN.x * (i * initSpacing) + this.scratchRight.x * curl;
        pos[idx + 1] = opts.startAnchor.y + outN.y * (i * initSpacing * 0.35) + droop;
        pos[idx + 2] = opts.startAnchor.z + outN.z * (i * initSpacing) + this.scratchRight.z * curl;
        if (opts.clampMaxY !== undefined && i >= 1 && pos[idx + 1] > opts.clampMaxY) {
          pos[idx + 1] = opts.clampMaxY;
        }
      }
      const velScale = pinEnd ? Math.sin(f * Math.PI) : Math.pow(f, 0.85);
      const lateralCurl = detSigned(opts.seed + i * 7.3) * 0.16;
      const vx = (opts.initialVelocity.x + this.scratchRight.x * lateralCurl) * velScale;
      const vy = opts.initialVelocity.y * velScale;
      const vz = (opts.initialVelocity.z + this.scratchRight.z * lateralCurl) * velScale;
      prev[idx] = pos[idx] - vx * BAKE_DT;
      prev[idx + 1] = pos[idx + 1] - vy * BAKE_DT;
      prev[idx + 2] = pos[idx + 2] - vz * BAKE_DT;
    }

    frames.set(pos, 0);

    const damping = isLocalSevered ? 0.945 : 0.962;
    const gravStep = GRAVITY_Y * BAKE_DT * BAKE_DT;
    const floorLimit = this.floorY + opts.radius;
    const bendStiffness = opts.category === 'bowel_omentum' ? 0.24 : 0.14;
    const priorObs = opts.priorFloorObstacles;

    for (let step = 1; step <= BAKE_STEPS; step++) {
      // Smoothly deploy segment length over first 14 steps so viscera emerge smoothly out of the cut
      const deployFrac = clamp(step / 14, 0.22, 1.0);
      const curRestLen = restLen * deployFrac;
      const bendTarget = curRestLen * 1.88; // 2-hop bending spring target (organic curves, zero sharp kinks)

      // 1. Verlet integration
      for (let i = 0; i < n; i++) {
        if (i === 0 || (pinEnd && i === n - 1)) continue;
        const idx = i * 3;
        const x = pos[idx];
        const y = pos[idx + 1];
        const z = pos[idx + 2];

        const vx = (x - prev[idx]) * damping;
        const vy = (y - prev[idx + 1]) * damping;
        const vz = (z - prev[idx + 2]) * damping;

        prev[idx] = x;
        prev[idx + 1] = y;
        prev[idx + 2] = z;

        // Gentle outward push during initial emergence so bowel loops spill clear over the cut lip
        const pushFactor = step <= 12 ? (1 - step / 13) * 0.0016 : 0;
        // Subtle deterministic swirl near floor encourages natural coiled heaps instead of straight lines
        const nearFloorSwirl =
          !isLocalSevered && y < floorLimit + 0.06 * scale ? 0.00055 * scale : 0;
        const swirlAng = opts.seed + i * 0.65;

        pos[idx] = x + vx + outN.x * pushFactor + Math.cos(swirlAng) * nearFloorSwirl;
        pos[idx + 1] = y + vy + gravStep + outN.y * pushFactor;
        pos[idx + 2] = z + vz + outN.z * pushFactor + Math.sin(swirlAng) * nearFloorSwirl;
      }

      // 2. Constraint solver iterations: distance + 2-hop bending + 3D self-repulsion + 3-part leg/hip colliders
      for (let iter = 0; iter < VERLET_ITERATIONS; iter++) {
        // 2a. 1-hop stretch/compression distance constraints
        for (let i = 0; i < n - 1; i++) {
          const i0 = i * 3;
          const i1 = (i + 1) * 3;
          const dx = pos[i1] - pos[i0];
          const dy = pos[i1 + 1] - pos[i0 + 1];
          const dz = pos[i1 + 2] - pos[i0 + 2];
          const dist = Math.hypot(dx, dy, dz);
          if (dist < 1e-6) continue;

          const diff = (dist - curRestLen) / dist;
          const p0Pinned = i === 0;
          const p1Pinned = pinEnd && i + 1 === n - 1;

          if (!p0Pinned && !p1Pinned) {
            const half = diff * 0.5;
            pos[i0] += dx * half;
            pos[i0 + 1] += dy * half;
            pos[i0 + 2] += dz * half;
            pos[i1] -= dx * half;
            pos[i1 + 1] -= dy * half;
            pos[i1 + 2] -= dz * half;
          } else if (p0Pinned && !p1Pinned) {
            pos[i1] -= dx * diff;
            pos[i1 + 1] -= dy * diff;
            pos[i1 + 2] -= dz * diff;
          } else if (!p0Pinned && p1Pinned) {
            pos[i0] += dx * diff;
            pos[i0 + 1] += dy * diff;
            pos[i0 + 2] += dz * diff;
          }
        }

        // 2b. 2-hop bending constraints (soft spring between node i and i+2 prevents kinks & stiff icicles)
        for (let i = 0; i < n - 2; i++) {
          const i0 = i * 3;
          const i2 = (i + 2) * 3;
          const dx = pos[i2] - pos[i0];
          const dy = pos[i2 + 1] - pos[i0 + 1];
          const dz = pos[i2 + 2] - pos[i0 + 2];
          const dist = Math.hypot(dx, dy, dz);
          if (dist < 1e-6) continue;

          const diff = ((dist - bendTarget) / dist) * bendStiffness;
          const p0Pinned = i === 0;
          const p2Pinned = pinEnd && i + 2 === n - 1;

          if (!p0Pinned && !p2Pinned) {
            const half = diff * 0.5;
            pos[i0] += dx * half;
            pos[i0 + 1] += dy * half;
            pos[i0 + 2] += dz * half;
            pos[i2] -= dx * half;
            pos[i2 + 1] -= dy * half;
            pos[i2 + 2] -= dz * half;
          } else if (p0Pinned && !p2Pinned) {
            pos[i2] -= dx * diff;
            pos[i2 + 1] -= dy * diff;
            pos[i2 + 2] -= dz * diff;
          } else if (!p0Pinned && p2Pinned) {
            pos[i0] += dx * diff;
            pos[i0 + 1] += dy * diff;
            pos[i0 + 2] += dz * diff;
          }
        }

        // 2c. 3D inter-node self-repulsion + prior floor-coil piling (creates layered 3D intestinal heaps!)
        if (opts.category === 'bowel_omentum' && iter === 0) {
          for (let i = 1; i < n; i++) {
            const iPinned = pinEnd && i === n - 1;
            const i3 = i * 3;
            for (let j = i + 2; j < n; j++) {
              const jPinned = pinEnd && j === n - 1;
              if (iPinned && jPinned) continue;
              const j3 = j * 3;
              const dx = pos[j3] - pos[i3];
              const dy = pos[j3 + 1] - pos[i3 + 1];
              const dz = pos[j3 + 2] - pos[i3 + 2];
              const dSq = dx * dx + dy * dy + dz * dz;
              if (dSq > 1e-8 && dSq < minSelfDistSq) {
                const d = Math.sqrt(dSq);
                const push = ((minSelfDist - d) / d) * 0.36;
                // Encourage overlapping floor nodes to stack slightly in +Y (3D heap) instead of flattening
                const nearFloor = !isLocalSevered && pos[j3 + 1] < floorLimit + opts.radius * 3.0;
                const yLift = nearFloor ? opts.radius * 0.22 : 0;
                if (!iPinned) {
                  pos[i3] -= dx * push;
                  pos[i3 + 1] -= dy * push * 0.45;
                  pos[i3 + 2] -= dz * push;
                }
                if (!jPinned) {
                  pos[j3] += dx * push;
                  pos[j3 + 1] += dy * push * 0.45 + yLift;
                  pos[j3 + 2] += dz * push;
                }
              }
            }

            // Stack on top of / coil around earlier floor chains in the same bisection
            if (!isLocalSevered && !iPinned && priorObs && priorObs.length >= 4) {
              for (let o = 0; o < priorObs.length; o += 4) {
                const ox = priorObs[o];
                const oy = priorObs[o + 1];
                const oz = priorObs[o + 2];
                const minR = priorObs[o + 3] + opts.radius;
                const dx = pos[i3] - ox;
                const dy = pos[i3 + 1] - oy;
                const dz = pos[i3 + 2] - oz;
                const dSq = dx * dx + dy * dy + dz * dz;
                if (dSq > 1e-8 && dSq < minR * minR) {
                  const d = Math.sqrt(dSq);
                  const push = ((minR - d) / d) * 0.48;
                  pos[i3] += dx * push;
                  pos[i3 + 1] += Math.max(0, dy * push) + (minR - d) * 0.35;
                  pos[i3 + 2] += dz * push;
                }
              }
            }
          }
        }

        // 2d. 3-Part Analytic Colliders (Elliptical Pelvis + Left/Right Tapered Legs) + Floor + MaxY Clamp
        if (!isLocalSevered) {
          for (let i = 1; i < n; i++) {
            if (pinEnd && i === n - 1) continue;
            const idx = i * 3;

            // Clamp below waist cut rim so NO red tube ever pokes upward above the stump cap
            if (opts.clampMaxY !== undefined && pos[idx + 1] > opts.clampMaxY) {
              pos[idx + 1] = opts.clampMaxY;
            }

            // 1) Elliptical pelvis/hip shell
            pushPointOutOfPelvisEllipsoid(
              pos,
              prev,
              idx,
              effectiveColliderMargin,
              this.pelvisShell,
              outN.x,
              outN.z
            );

            // 2 & 3) Left & right leg capsules (thigh -> shin)
            for (let c = 0; c < this.legCapsules.length; c++) {
              pushPointOutOfCapsule(
                pos,
                prev,
                idx,
                effectiveColliderMargin,
                this.legCapsules[c],
                outN.x,
                outN.z
              );
            }

            // Optional upper torso capsule (for non-severing abdominal slash / stab omentum)
            if (opts.useTorsoCapsule && this.torsoCapsule) {
              pushPointOutOfCapsule(
                pos,
                prev,
                idx,
                effectiveColliderMargin,
                this.torsoCapsule,
                outN.x,
                outN.z
              );
            }

            // Floor plane collision with tangential friction
            if (pos[idx + 1] < floorLimit) {
              pos[idx + 1] = floorLimit;
              prev[idx] = prev[idx] + (pos[idx] - prev[idx]) * 0.78;
              prev[idx + 2] = prev[idx + 2] + (pos[idx + 2] - prev[idx + 2]) * 0.78;
              if (prev[idx + 1] > floorLimit) {
                prev[idx + 1] = floorLimit;
              }
            }
          }
        }

        // 2e. Re-lock pinned anchors cleanly
        pos[0] = opts.startAnchor.x;
        pos[1] = opts.startAnchor.y;
        pos[2] = opts.startAnchor.z;
        if (pinEnd && opts.endAnchor) {
          const last = (n - 1) * 3;
          pos[last] = opts.endAnchor.x;
          pos[last + 1] = opts.endAnchor.y;
          pos[last + 2] = opts.endAnchor.z;
        }
      }

      frames.set(pos, step * n * 3);
    }

    // Build pre-allocated pathScratch & ONE updatable tube mesh with deterministic haustra bulges
    const pathScratch: Vector3[] = [];
    for (let i = 0; i < n; i++) {
      pathScratch.push(new Vector3(frames[i * 3], frames[i * 3 + 1], frames[i * 3 + 2]));
    }

    const baseRadius = opts.radius;
    const radiusFn = opts.haustraRidges
      ? (index: number, _dist: number): number => {
          const tipTaper = index === 0 ? 0.82 : index === n - 1 ? 0.70 : 1.0;
          const haustra =
            0.86 +
            0.18 * Math.sin(index * 1.95 + opts.seed) +
            0.05 * Math.cos(index * 3.9 + opts.seed * 1.3);
          return baseRadius * tipTaper * haustra;
        }
      : (index: number, _dist: number): number => {
          const taper = pinEnd
            ? 0.72 + 0.28 * Math.sin((index / Math.max(1, n - 1)) * Math.PI)
            : 1.0 - 0.42 * (index / Math.max(1, n - 1));
          return baseRadius * taper;
        };

    const id = `visceral_tube_${++this.uidCounter}`;
    const mesh = MeshBuilder.CreateTube(
      id,
      {
        path: pathScratch,
        radius: baseRadius,
        radiusFunction: radiusFn,
        tessellation: 9,
        cap: Mesh.CAP_ALL,
        updatable: true,
      },
      this.scene
    );
    mesh.material = opts.material;
    mesh.isPickable = false;
    mesh.isVisible = false;
    mesh.alwaysSelectAsActiveMesh = true;
    mesh.parent = opts.parentNode ?? this.worldRoot;

    // Optional thin pale-yellow bloody mesentery tissue ribbon tucked between bowel folds
    let mesenteryRibbon: BakedMesenteryRibbon | null = null;
    if (opts.addMesenteryRibbon && n >= 6) {
      mesenteryRibbon = this.buildMesenteryRibbon(
        frames,
        n,
        opts.mesenteryAnchorCenter ?? opts.startAnchor,
        baseRadius,
        opts.parentNode ?? this.worldRoot,
        opts.seed
      );
    }

    const chain: BakedVerletChain = {
      id,
      category: opts.category,
      nodeCount: n,
      baseRadius,
      radiusFn,
      frames,
      pathScratch,
      mesh,
      tubeUpdateOpts: {
        path: pathScratch,
        radius: baseRadius,
        radiusFunction: radiusFn,
        instance: mesh,
      },
      mesenteryRibbon,
      anchorWorldY: opts.startAnchor.y,
      isAbdominalEvisceration: opts.isAbdominalEvisceration,
      parentedToSeveredNode: isLocalSevered,
      lastAppliedU: -1,
      disposed: false,
    };

    if (opts.category === 'bowel_omentum') {
      this.activeBowelLoops.push(chain);
    } else {
      this.activeTendonStrands.push(chain);
    }
    return chain;
  }

  /**
   * Builds a pre-baked thin pale-yellow bloody mesentery tissue ribbon tucked smoothly along
   * the inner curvature of a hanging bowel loop (shared cached `matOmentum`, ZERO per-frame allocs).
   */
  private buildMesenteryRibbon(
    chainFrames: Float32Array,
    chainNodeCount: number,
    rootCenter: Vector3,
    tubeRadius: number,
    parent: TransformNode,
    seed: number
  ): BakedMesenteryRibbon {
    // Use upper 70% of the bowel chain so mesentery tucks cleanly into hanging folds without clipping floor
    const mn = Math.max(5, Math.min(chainNodeCount - 2, Math.floor(chainNodeCount * 0.72)));
    const totalFloats = (BAKE_STEPS + 1) * mn * 3;
    const framesLeft = new Float32Array(totalFloats);
    const framesRight = new Float32Array(totalFloats);

    for (let step = 0; step <= BAKE_STEPS; step++) {
      const srcBase = step * chainNodeCount * 3;
      const dstBase = step * mn * 3;

      for (let i = 0; i < mn; i++) {
        const si = srcBase + i * 3;
        const di = dstBase + i * 3;
        const px = chainFrames[si];
        const py = chainFrames[si + 1];
        const pz = chainFrames[si + 2];

        // Pull inner mesentery margin slightly toward the mesenteric root & gently ruffled
        const frac = i / Math.max(1, mn - 1);
        const stripWidth = tubeRadius * (1.55 - frac * 0.75) * (0.82 + 0.25 * Math.sin(i * 1.4 + seed));
        let tx = rootCenter.x - px;
        let ty = (rootCenter.y - py) * 0.32;
        let tz = rootCenter.z - pz;
        const tLen = Math.hypot(tx, ty, tz);
        if (tLen > 1e-5) {
          tx /= tLen;
          ty /= tLen;
          tz /= tLen;
        } else {
          tx = 0;
          ty = 0.2;
          tz = -1;
        }

        // Left edge tucked into bowel wall, right edge extending softly into the mesenteric fold
        framesLeft[di] = px + tx * (tubeRadius * 0.45);
        framesLeft[di + 1] = py + ty * (tubeRadius * 0.45);
        framesLeft[di + 2] = pz + tz * (tubeRadius * 0.45);

        framesRight[di] = px + tx * (tubeRadius * 0.45 + stripWidth);
        framesRight[di + 1] = py + ty * (tubeRadius * 0.45 + stripWidth);
        framesRight[di + 2] = pz + tz * (tubeRadius * 0.45 + stripWidth);
      }
    }

    const leftScratch: Vector3[] = [];
    const rightScratch: Vector3[] = [];
    for (let i = 0; i < mn; i++) {
      leftScratch.push(new Vector3(framesLeft[i * 3], framesLeft[i * 3 + 1], framesLeft[i * 3 + 2]));
      rightScratch.push(new Vector3(framesRight[i * 3], framesRight[i * 3 + 1], framesRight[i * 3 + 2]));
    }
    const pathArrayScratch: [Vector3[], Vector3[]] = [leftScratch, rightScratch];

    const mesh = MeshBuilder.CreateRibbon(
      `visceral_mesentery_${++this.uidCounter}`,
      {
        pathArray: pathArrayScratch,
        sideOrientation: Mesh.DOUBLESIDE,
        updatable: true,
      },
      this.scene
    );
    mesh.material = this.mats.matOmentum;
    mesh.isPickable = false;
    mesh.isVisible = false;
    mesh.alwaysSelectAsActiveMesh = true;
    mesh.parent = parent;

    return {
      nodeCount: mn,
      framesLeft,
      framesRight,
      leftScratch,
      rightScratch,
      pathArrayScratch,
      mesh,
      ribbonUpdateOpts: {
        pathArray: pathArrayScratch,
        instance: mesh,
      },
      lastAppliedU: -1,
      disposed: false,
    };
  }

  private bakeRigidBody(opts: {
    mesh: Mesh;
    startPos: Vector3;
    initialVel: Vector3;
    initialAngVel: Vector3;
    radius: number;
    stainRadius: number;
    usePelvisPushOut: boolean;
    createSkidTrail?: boolean;
  }): BakedRigidBody {
    this.enforceRigidBudget(1);

    const posFrames = new Float32Array((BAKE_STEPS + 1) * 3);
    const quatFrames = new Float32Array((BAKE_STEPS + 1) * 4);
    const scale = this.getHeightScale();
    const effectiveColliderMargin = COLLIDER_CLEARANCE_MARGIN * scale * 0.65 + opts.radius;

    let px = opts.startPos.x;
    let py = opts.startPos.y;
    let pz = opts.startPos.z;
    let vx = opts.initialVel.x;
    let vy = opts.initialVel.y;
    let vz = opts.initialVel.z;
    let wx = opts.initialAngVel.x;
    let wy = opts.initialAngVel.y;
    let wz = opts.initialAngVel.z;
    let qx = 0;
    let qy = 0;
    let qz = 0;
    let qw = 1;

    posFrames[0] = px;
    posFrames[1] = py;
    posFrames[2] = pz;
    quatFrames[0] = qx;
    quatFrames[1] = qy;
    quatFrames[2] = qz;
    quatFrames[3] = qw;

    let impactProgress = 1.01;
    let floorImpactX = px;
    let floorImpactZ = pz;
    let hitFloor = false;
    let skidEndStep = 0;
    const skidPts: Vector3[] = [];

    const floorLimit = this.floorY + opts.radius * 0.72;
    const tmpPos = new Float32Array(3);

    for (let step = 1; step <= BAKE_STEPS; step++) {
      vy += GRAVITY_Y * BAKE_DT;
      vx *= 0.994;
      vz *= 0.994;

      px += vx * BAKE_DT;
      py += vy * BAKE_DT;
      pz += vz * BAKE_DT;

      // 3-Part Pelvis/Leg push-out so falling organs glance smoothly off legs without clipping
      if (opts.usePelvisPushOut && step < 48) {
        tmpPos[0] = px;
        tmpPos[1] = py;
        tmpPos[2] = pz;
        if (
          pushPointOutOfPelvisEllipsoid(
            tmpPos,
            null,
            0,
            effectiveColliderMargin,
            this.pelvisShell,
            vx,
            vz
          )
        ) {
          const dx = tmpPos[0] - px;
          const dz = tmpPos[2] - pz;
          px = tmpPos[0];
          py = tmpPos[1];
          pz = tmpPos[2];
          vx += dx * 6.5;
          vz += dz * 6.5;
        }
        for (let c = 0; c < this.legCapsules.length; c++) {
          if (
            pushPointOutOfCapsule(
              tmpPos,
              null,
              0,
              effectiveColliderMargin,
              this.legCapsules[c],
              vx,
              vz
            )
          ) {
            const dx = tmpPos[0] - px;
            const dz = tmpPos[2] - pz;
            px = tmpPos[0];
            py = tmpPos[1];
            pz = tmpPos[2];
            vx += dx * 6.5;
            vz += dz * 6.5;
          }
        }
      }

      // Integrate quaternion spin
      const halfDt = 0.5 * BAKE_DT;
      const dqx = halfDt * (wx * qw + wy * qz - wz * qy);
      const dqy = halfDt * (wy * qw + wz * qx - wx * qz);
      const dqz = halfDt * (wz * qw + wx * qy - wy * qx);
      const dqw = halfDt * (-wx * qx - wy * qy - wz * qz);
      qx += dqx;
      qy += dqy;
      qz += dqz;
      qw += dqw;
      const qLen = Math.hypot(qx, qy, qz, qw) || 1;
      qx /= qLen;
      qy /= qLen;
      qz /= qLen;
      qw /= qLen;

      // Floor collision with wet organ sliding friction (allows tangential skidding at high swing force!)
      if (py < floorLimit) {
        py = floorLimit;
        if (!hitFloor) {
          hitFloor = true;
          impactProgress = step / BAKE_STEPS;
          floorImpactX = px;
          floorImpactZ = pz;
          skidEndStep = step;
          if (opts.createSkidTrail) {
            skidPts.push(new Vector3(px, this.floorY, pz));
          }
        }
        if (vy < 0) {
          vy = -vy * RIGID_RESTITUTION;
          if (Math.abs(vy) < 0.14) vy = 0;
        }
        // Wet floor drag lets high-force launches skid further along floorY leaving a dark blood smear
        const slideDrag = opts.createSkidTrail ? 0.86 : 0.62;
        vx *= slideDrag;
        vz *= slideDrag;
        wx *= 0.62;
        wy *= 0.62;
        wz *= 0.62;

        if (opts.createSkidTrail && skidPts.length > 0) {
          const lastPt = skidPts[skidPts.length - 1];
          const moved = Math.hypot(px - lastPt.x, pz - lastPt.z);
          if (moved >= 0.014 * scale) {
            skidPts.push(new Vector3(px, this.floorY, pz));
            skidEndStep = step;
          }
        }
      }

      const pIdx = step * 3;
      posFrames[pIdx] = px;
      posFrames[pIdx + 1] = py;
      posFrames[pIdx + 2] = pz;

      const qIdx = step * 4;
      quatFrames[qIdx] = qx;
      quatFrames[qIdx + 1] = qy;
      quatFrames[qIdx + 2] = qz;
      quatFrames[qIdx + 3] = qw;
    }

    opts.mesh.parent = this.worldRoot;
    opts.mesh.rotationQuaternion = new Quaternion(0, 0, 0, 1);
    opts.mesh.position.copyFrom(opts.startPos);
    opts.mesh.isPickable = false;
    opts.mesh.isVisible = false;
    opts.mesh.setEnabled(false);

    let floorStain: Mesh | null = null;
    if (hitFloor) {
      this.scratchWorldVec.set(floorImpactX, this.floorY, floorImpactZ);
      floorStain = this.createFloorStainMesh(this.scratchWorldVec, opts.stainRadius);
    }

    let skidTrail: BakedSkidTrail | null = null;
    if (opts.createSkidTrail && hitFloor && skidPts.length >= 2) {
      skidTrail = this.buildOrganSkidTrail(
        skidPts,
        opts.radius,
        impactProgress,
        Math.max(impactProgress + 0.02, skidEndStep / BAKE_STEPS)
      );
    }

    const body: BakedRigidBody = {
      id: opts.mesh.name,
      mesh: opts.mesh,
      posFrames,
      quatFrames,
      impactProgress,
      floorStain,
      skidTrail,
      lastAppliedU: -1,
      disposed: false,
    };
    this.activeRigidBodies.push(body);
    return body;
  }

  /**
   * Builds a glossy dark-crimson floor blood skid trail ribbon tracing a skidding organ's exact path
   * along `floorY`, progressively revealed via `subMeshes[0].indexCount` synchronized to Slow-Mo `u`.
   */
  private buildOrganSkidTrail(
    pts: readonly Vector3[],
    organRadius: number,
    startU: number,
    endU: number
  ): BakedSkidTrail | null {
    const n = pts.length;
    if (n < 2) return null;

    const staggerIdx = ++this.stainStaggerCounter;
    const yFloor = this.floorY + 0.0034 + (staggerIdx % 20) * 0.00018;
    const leftPath: Vector3[] = [];
    const rightPath: Vector3[] = [];

    for (let i = 0; i < n; i++) {
      const u = i / (n - 1);
      const prevPt = pts[Math.max(0, i - 1)];
      const nextPt = pts[Math.min(n - 1, i + 1)];
      let dx = nextPt.x - prevPt.x;
      let dz = nextPt.z - prevPt.z;
      const len = Math.hypot(dx, dz) || 1;
      dx /= len;
      dz /= len;

      // Perpendicular horizontal side vector
      const sx = -dz;
      const sz = dx;
      // Wider smear at initial impact -> gently tapering along skid path
      const halfW = organRadius * (1.28 - 0.46 * u) * (0.90 + 0.14 * Math.sin(u * 9.0 + staggerIdx));
      leftPath.push(new Vector3(pts[i].x + sx * halfW, yFloor, pts[i].z + sz * halfW));
      rightPath.push(new Vector3(pts[i].x - sx * halfW, yFloor, pts[i].z - sz * halfW));
    }

    const mesh = MeshBuilder.CreateRibbon(
      `visceral_skid_trail_${++this.uidCounter}`,
      {
        pathArray: [leftPath, rightPath],
        sideOrientation: Mesh.DOUBLESIDE,
      },
      this.scene
    );
    const segmentCount = n - 1;
    const indicesPerSeg = interleaveDoubleSideRibbonIndices(mesh, segmentCount);
    mesh.material = this.mats.matSkidTrail;
    mesh.isPickable = false;
    mesh.isVisible = false;
    mesh.metadata = { isBloodVisual: true, isVisceralSkidTrail: true };
    mesh.parent = this.worldRoot;
    if (mesh.subMeshes.length > 0) {
      mesh.subMeshes[0].indexCount = 0;
    }

    return {
      mesh,
      segmentCount,
      indicesPerSeg,
      startU,
      endU,
      disposed: false,
    };
  }

  /**
   * Pre-bakes a lightweight pulsatile arterial spurt parabolic arc synced to tachycardic pulse cadence
   * and decaying in reach as arterial blood pressure drops across the Slow-Mo timeline.
   */
  private bakeArterialSprayArc(
    origin: Vector3,
    launchVel: Vector3,
    baseRadius = 0.0044
  ): BakedArterialArc {
    const n = ARTERIAL_ARC_NODES;
    const frames = new Float32Array((BAKE_STEPS + 1) * n * 3);

    for (let step = 0; step <= BAKE_STEPS; step++) {
      const u = step / BAKE_STEPS;
      // Systolic pulse surges (~2.5 beats across 1.4s bake window) multiplied by pressure decay
      const systolicPulse = 0.56 + 0.44 * Math.pow(Math.max(0, Math.sin(u * Math.PI * 5.0)), 2);
      const pressureDecay = Math.exp(-u * 1.15);
      const reachMult = systolicPulse * pressureDecay;
      const headTime = clamp(u * 0.46, 0.015, 0.36);
      const base = step * n * 3;

      for (let i = 0; i < n; i++) {
        const segT = (i / (n - 1)) * headTime;
        const x = origin.x + launchVel.x * reachMult * segT;
        const y = Math.max(
          this.floorY + 0.006,
          origin.y + launchVel.y * reachMult * segT + 0.5 * GRAVITY_Y * segT * segT
        );
        const z = origin.z + launchVel.z * reachMult * segT;
        frames[base + i * 3] = x;
        frames[base + i * 3 + 1] = y;
        frames[base + i * 3 + 2] = z;
      }
    }

    const pathScratch: Vector3[] = [];
    for (let i = 0; i < n; i++) {
      pathScratch.push(new Vector3(frames[i * 3], frames[i * 3 + 1], frames[i * 3 + 2]));
    }

    const mesh = MeshBuilder.CreateTube(
      `visceral_arterial_arc_${++this.uidCounter}`,
      {
        path: pathScratch,
        radius: baseRadius,
        tessellation: 6,
        cap: Mesh.CAP_ALL,
        updatable: true,
      },
      this.scene
    );
    mesh.material = this.mats.matArterialArc;
    mesh.isPickable = false;
    mesh.isVisible = false;
    mesh.alwaysSelectAsActiveMesh = true;
    mesh.parent = this.worldRoot;

    return {
      nodeCount: n,
      baseRadius,
      frames,
      pathScratch,
      mesh,
      tubeUpdateOpts: {
        path: pathScratch,
        radius: baseRadius,
        instance: mesh,
      },
      lastAppliedU: -1,
      disposed: false,
    };
  }

  // ==========================================================================
  // Sculpted Recognizable Procedural Organs (Scaled to Waist/Foot — NO Jellybeans!)
  // ==========================================================================

  private createVisceralOrganMesh(
    kind: 'stomach' | 'liver' | 'spleen',
    scale: number,
    sliced = false
  ): Mesh {
    const id = `visceral_organ_${kind}_${++this.uidCounter}`;

    if (kind === 'liver') {
      // Sculpted asymmetric 2-lobed triangular wedge (thick rounded right lobe tapering to pointed left lobe
      // + falciform ligament groove + concave visceral underside + flat fresh-cut crimson face when sliced)
      const m = MeshBuilder.CreateSphere(id, { diameter: 0.10 * scale, segments: 14 }, this.scene);
      const pos = m.getVerticesData(VertexBuffer.PositionKind);
      if (pos) {
        const r = 0.05 * scale;
        for (let i = 0; i < pos.length; i += 3) {
          const nx = pos[i] / r; // -1 (left lobe tip) .. +1 (thick right lobe)
          const ny = pos[i + 1] / r;
          const nz = pos[i + 2] / r;

          // Asymmetric triangular wedge profile: thick on anatomical right (+X), flat & pointed on left (-X)
          const lobeFactor = clamp((nx + 1.0) * 0.5, 0, 1); // 0 = left tip, 1 = right dome
          const x = nx * 0.086 * scale; // ~17.2 cm total width (proportional to waist/foot size)
          let y = ny * (0.014 + 0.044 * Math.pow(lobeFactor, 0.72)) * scale;
          let z = nz * (0.022 + 0.036 * Math.pow(lobeFactor, 0.65)) * scale;

          // Falciform ligament fissure groove separating right & left lobes around nx ≈ -0.18
          const grooveDist = Math.abs(nx + 0.18);
          if (grooveDist < 0.18 && (ny > -0.15 || nz > 0)) {
            const gDepth = (1 - grooveDist / 0.18) * 0.0085 * scale;
            y -= gDepth * Math.max(0, ny + 0.25);
            z -= gDepth * Math.max(0, nz + 0.20);
          }

          // Concave visceral inferior surface + sharper anterior margin
          if (ny < 0) {
            y += Math.pow(1 - Math.abs(nx * 0.7), 1.4) * 0.011 * scale * Math.abs(ny);
          }
          if (nz > 0.35 && ny < 0.25) {
            y *= 0.84;
          }

          // When sliced on mid-waist cut, flatten superior cut face cleanly
          if (sliced && y > 0.014 * scale) {
            y = 0.014 * scale;
          }

          pos[i] = x;
          pos[i + 1] = y;
          pos[i + 2] = z;
        }
        m.updateVerticesData(VertexBuffer.PositionKind, pos);
        m.createNormals(false);
        m.refreshBoundingInfo();
      }
      m.material = this.mats.matLiver;

      if (sliced) {
        const cutFace = MeshBuilder.CreateDisc(
          `${id}_cut_face`,
          { radius: 0.056 * scale, tessellation: 16 },
          this.scene
        );
        cutFace.rotation.x = Math.PI / 2;
        cutFace.scaling.set(1.18, 0.68, 1.0);
        cutFace.position.set(0.012 * scale, 0.0148 * scale, 0);
        cutFace.material = this.mats.matLiverCutFace;
        cutFace.isPickable = false;
        cutFace.parent = m;
      }
      return m;
    }

    if (kind === 'stomach') {
      // Unmistakable J-shaped curved gastric pouch (`CreateTube` with bulbous fundus, wide body, narrow pylorus)
      const pts: Vector3[] = [
        new Vector3(-0.018 * scale, 0.052 * scale, -0.004 * scale), // cardia inlet
        new Vector3(-0.042 * scale, 0.046 * scale, 0.004 * scale), // superior fundus dome
        new Vector3(-0.052 * scale, 0.022 * scale, 0.010 * scale), // upper greater curvature
        new Vector3(-0.048 * scale, -0.008 * scale, 0.012 * scale), // mid greater curvature
        new Vector3(-0.032 * scale, -0.034 * scale, 0.010 * scale), // lower body bend
        new Vector3(-0.006 * scale, -0.046 * scale, 0.006 * scale), // J bottom curve
        new Vector3(0.022 * scale, -0.040 * scale, 0.002 * scale), // pyloric antrum
        new Vector3(0.042 * scale, -0.024 * scale, -0.003 * scale), // pyloric canal ascending
        new Vector3(0.054 * scale, -0.008 * scale, -0.006 * scale), // duodenum cuff
      ];
      const radii = [0.013, 0.030, 0.037, 0.036, 0.032, 0.026, 0.020, 0.014, 0.010];
      const m = MeshBuilder.CreateTube(
        id,
        {
          path: pts,
          radius: 0.024 * scale,
          radiusFunction: (idx: number) => radii[Math.min(idx, radii.length - 1)] * scale,
          tessellation: 12,
          cap: Mesh.CAP_ALL,
        },
        this.scene
      );
      m.material = this.mats.matStomach;
      return m;
    }

    // Spleen: curved crescent/bean with convex diaphragmatic back & concave medial hilum indentation
    const m = MeshBuilder.CreateSphere(id, { diameter: 0.088 * scale, segments: 12 }, this.scene);
    const pos = m.getVerticesData(VertexBuffer.PositionKind);
    if (pos) {
      const r = 0.044 * scale;
      for (let i = 0; i < pos.length; i += 3) {
        const nx = pos[i] / r;
        const ny = pos[i + 1] / r;
        const nz = pos[i + 2] / r;

        // Crescent curve along Y-axis with concave medial hilum dimple on -X side
        const bend = -(ny * ny) * 0.018 * scale;
        let x = nx * 0.022 * scale + bend;
        const y = ny * 0.052 * scale; // ~10.4 cm length
        const z = nz * 0.032 * scale * (1 - 0.22 * ny * ny);

        // Concave medial hilum indentation (anatomical bean shape)
        if (nx < 0) {
          const hilumFactor = Math.max(0, 1 - ny * ny * 1.4 - nz * nz * 1.2);
          x += hilumFactor * 0.012 * scale;
        }

        pos[i] = x;
        pos[i + 1] = y;
        pos[i + 2] = z;
      }
      m.updateVerticesData(VertexBuffer.PositionKind, pos);
      m.createNormals(false);
      m.refreshBoundingInfo();
    }
    m.material = this.mats.matSpleen;
    return m;
  }

  private createTissueChunkMesh(
    mat: PBRMaterial,
    radius: number,
    seed: number,
    flatShard = false
  ): Mesh {
    const id = `visceral_chunk_${++this.uidCounter}`;
    const m = MeshBuilder.CreateIcoSphere(
      id,
      { radius, subdivisions: 1, flat: flatShard },
      this.scene
    );
    if (flatShard) {
      m.scaling.set(
        1.35 + detHash(seed) * 0.45,
        0.34 + detHash(seed + 1) * 0.22,
        1.10 + detHash(seed + 2) * 0.40
      );
    } else {
      m.scaling.set(
        0.80 + detHash(seed) * 0.55,
        0.70 + detHash(seed + 1) * 0.50,
        0.75 + detHash(seed + 2) * 0.55
      );
    }
    m.bakeCurrentTransformIntoVertices();
    m.material = mat;
    return m;
  }

  private createFloorStainMesh(worldPos: Vector3, radius: number): Mesh {
    const idx = ++this.stainStaggerCounter;
    if (this.bloodSystem) {
      return this.bloodSystem.createOrganFloorStain(worldPos, radius, idx);
    }
    const stain = MeshBuilder.CreateDisc(
      `visceral_fallback_stain_${idx}`,
      { radius: clamp(radius, 0.035, 0.42), tessellation: 18 },
      this.scene
    );
    stain.rotation.x = Math.PI / 2;
    stain.position.set(worldPos.x, this.floorY + 0.0042 + (idx % 24) * 0.00022, worldPos.z);
    stain.material = this.mats.matFallbackStain;
    stain.isPickable = false;
    stain.isVisible = false;
    stain.parent = this.worldRoot;
    return stain;
  }

  // ==========================================================================
  // Body Attachment & Stump Measurement Helpers
  // ==========================================================================

  private measureStumpRadius(stumpCapMesh: Mesh | null | undefined, zone: SeverableZoneId): number {
    const scale = this.getHeightScale();
    if (stumpCapMesh && !stumpCapMesh.isDisposed()) {
      stumpCapMesh.computeWorldMatrix(true);
      const bb = stumpCapMesh.getBoundingInfo().boundingBox;
      const ext = bb.extendSizeWorld;
      const maxSpan = Math.max(ext.x, ext.z, ext.y);
      if (Number.isFinite(maxSpan) && maxSpan > 0.015 && maxSpan < 0.35) {
        return maxSpan;
      }
    }
    if (zone === 'torso_waist') return 0.12 * scale;
    if (zone === 'neck_head') return 0.052 * scale;
    if (zone === 'left_leg' || zone === 'right_leg') return 0.068 * scale;
    return 0.044 * scale;
  }

  /**
   * Attaches a body-fixed prop (`rib`, `lung`, `bone stub`, `trachea ring`, `mucosal rim`)
   * onto `bodyRoot` (parented to `subjectRig`) by transforming its world pose into `bodyRoot` local space.
   * `alignYToAxis = true` aligns mesh +Y (cylinder/torus axis) with `worldAxis`.
   */
  private attachMeshToBodyAtWorldPose(
    mesh: Mesh,
    worldPos: Vector3,
    worldAxis: Vector3,
    isTorus: boolean
  ): void {
    this.bodyRoot.computeWorldMatrix(true);
    this.bodyRoot.getWorldMatrix().invertToRef(this.scratchInvRigMat);

    Vector3.TransformCoordinatesToRef(worldPos, this.scratchInvRigMat, this.scratchLocalPos);
    Vector3.TransformNormalToRef(worldAxis, this.scratchInvRigMat, this.scratchLocalNormal);
    if (this.scratchLocalNormal.lengthSquared() < 1e-6) {
      this.scratchLocalNormal.set(0, 1, 0);
    } else {
      this.scratchLocalNormal.normalize();
    }

    buildOrthonormalBasis(
      this.scratchLocalNormal,
      this.scratchLocalRight,
      this.scratchLocalForward
    );

    // Babylon Cylinder & Torus both have their symmetry axis along local +Y
    // Map local X = right, local Y = normal, local Z = forward (ensure right-handed det > 0)
    const cx =
      this.scratchLocalRight.y * this.scratchLocalNormal.z -
      this.scratchLocalRight.z * this.scratchLocalNormal.y;
    const cy =
      this.scratchLocalRight.z * this.scratchLocalNormal.x -
      this.scratchLocalRight.x * this.scratchLocalNormal.z;
    const cz =
      this.scratchLocalRight.x * this.scratchLocalNormal.y -
      this.scratchLocalRight.y * this.scratchLocalNormal.x;
    if (
      cx * this.scratchLocalForward.x +
        cy * this.scratchLocalForward.y +
        cz * this.scratchLocalForward.z <
      0
    ) {
      this.scratchLocalForward.scaleInPlace(-1);
    }

    Matrix.FromXYZAxesToRef(
      this.scratchLocalRight,
      this.scratchLocalNormal,
      this.scratchLocalForward,
      this.scratchRotMat
    );
    const q = new Quaternion();
    Quaternion.FromRotationMatrixToRef(this.scratchRotMat, q);
    if (isTorus) {
      // Torus symmetry axis is already +Y; q aligns +Y directly with normal
      mesh.rotationQuaternion = q;
    } else {
      mesh.rotationQuaternion = q;
    }
    mesh.position.copyFrom(this.scratchLocalPos);
    mesh.parent = this.bodyRoot;
  }

  // ==========================================================================
  // Group Lifecycle, FIFO Mobile Cap Eviction, Cleanup & Disposal
  // ==========================================================================

  private createGroup(
    sourceMode: SimulatorMode,
    startT: number,
    isTorsoBisection: boolean,
    isAbdominalEvisceration: boolean,
    autoPlayDuration: number
  ): VisceralGroup {
    const group: VisceralGroup = {
      id: `visceral_grp_${++this.uidCounter}`,
      sourceMode,
      startT,
      isTorsoBisection,
      isAbdominalEvisceration,
      verletChains: [],
      rigidBodies: [],
      arterialArcs: [],
      staticProps: [],
      autoPlay: autoPlayDuration > 0,
      autoPlayElapsed: 0,
      autoPlayDuration,
      autoPlayDelay: 0,
      currentU: 0,
      visible: false,
      committed: false,
      disposed: false,
    };
    this.groups.push(group);
    return group;
  }

  private activateNewLatestGroup(group: VisceralGroup): void {
    this.latestGroup = group;
    if (group.autoPlay && group.autoPlayDelay <= 0) {
      this.applyGroupAtU(group, 0.001, true);
    } else {
      this.applyGroupAtU(group, 0, false);
    }
  }

  private enforceVerletBudget(category: VerletCategory, incomingCount: number): void {
    const list = category === 'bowel_omentum' ? this.activeBowelLoops : this.activeTendonStrands;
    const cap = category === 'bowel_omentum' ? MAX_BOWEL_OMENTUM_LOOPS : MAX_TENDON_STRANDS;
    while (list.length + incomingCount > cap && list.length > 0) {
      const oldest = list.shift();
      if (oldest) this.disposeVerletChain(oldest);
    }
  }

  private enforceRigidBudget(incomingCount: number): void {
    while (
      this.activeRigidBodies.length + incomingCount > MAX_RIGID_CHUNKS &&
      this.activeRigidBodies.length > 0
    ) {
      const oldest = this.activeRigidBodies.shift();
      if (oldest) this.disposeRigidBody(oldest);
    }
  }

  /**
   * Hides & disposes any earlier abdominal slash evisceration / stab omentum loops
   * and any prior upper-body anchored strands/props above `waistCutY` so nothing floats
   * in mid-air above a severed waist.
   */
  private disposePriorAbdominalEvisceration(waistCutY: number): void {
    const cutoffY = waistCutY - 0.015;

    for (let i = this.activeBowelLoops.length - 1; i >= 0; i--) {
      const chain = this.activeBowelLoops[i];
      if (chain.isAbdominalEvisceration || chain.anchorWorldY >= cutoffY) {
        this.disposeVerletChain(chain);
        this.activeBowelLoops.splice(i, 1);
      }
    }
    for (let i = this.activeTendonStrands.length - 1; i >= 0; i--) {
      const chain = this.activeTendonStrands[i];
      if (chain.anchorWorldY >= cutoffY) {
        this.disposeVerletChain(chain);
        this.activeTendonStrands.splice(i, 1);
      }
    }
    for (let i = this.groups.length - 1; i >= 0; i--) {
      const grp = this.groups[i];
      if (grp.isAbdominalEvisceration) {
        this.disposeGroup(grp);
        if (this.latestGroup === grp) this.latestGroup = null;
        this.groups.splice(i, 1);
        continue;
      }
      // Dispose any body-anchored upper-torso staticProps (e.g. chest slash broken ribs/lung, neck trachea, arm bone stub)
      for (let pi = grp.staticProps.length - 1; pi >= 0; pi--) {
        const prop = grp.staticProps[pi];
        if (!prop.disposed && prop.anchorWorldY >= cutoffY) {
          prop.disposed = true;
          if (!prop.mesh.isDisposed()) {
            prop.mesh.material = null;
            prop.mesh.dispose(false, false);
          }
          grp.staticProps.splice(pi, 1);
        }
      }
    }
  }

  private disposeVerletChain(chain: BakedVerletChain): void {
    if (chain.disposed) return;
    chain.disposed = true;
    if (chain.mesenteryRibbon && !chain.mesenteryRibbon.disposed) {
      chain.mesenteryRibbon.disposed = true;
      if (!chain.mesenteryRibbon.mesh.isDisposed()) {
        chain.mesenteryRibbon.mesh.material = null;
        chain.mesenteryRibbon.mesh.dispose(false, false);
      }
    }
    if (!chain.mesh.isDisposed()) {
      chain.mesh.material = null;
      chain.mesh.dispose(false, false);
    }
  }

  private disposeRigidBody(body: BakedRigidBody): void {
    if (body.disposed) return;
    body.disposed = true;
    if (!body.mesh.isDisposed()) {
      const children = body.mesh.getChildMeshes(false);
      for (let i = 0; i < children.length; i++) {
        if (!children[i].isDisposed()) {
          children[i].material = null;
        }
      }
      body.mesh.material = null;
      body.mesh.dispose(false, false);
    }
    if (body.floorStain && !body.floorStain.isDisposed()) {
      body.floorStain.material = null;
      body.floorStain.dispose(false, false);
    }
    if (body.skidTrail && !body.skidTrail.disposed) {
      body.skidTrail.disposed = true;
      if (!body.skidTrail.mesh.isDisposed()) {
        body.skidTrail.mesh.material = null;
        body.skidTrail.mesh.dispose(false, false);
      }
    }
  }

  private disposeGroup(group: VisceralGroup): void {
    if (group.disposed) return;
    group.disposed = true;
    group.autoPlay = false;

    for (let i = 0; i < group.verletChains.length; i++) {
      this.disposeVerletChain(group.verletChains[i]);
    }
    group.verletChains.length = 0;

    for (let i = 0; i < group.rigidBodies.length; i++) {
      this.disposeRigidBody(group.rigidBodies[i]);
    }
    group.rigidBodies.length = 0;

    for (let i = 0; i < group.arterialArcs.length; i++) {
      const arc = group.arterialArcs[i];
      if (!arc.disposed) {
        arc.disposed = true;
        if (!arc.mesh.isDisposed()) {
          arc.mesh.material = null;
          arc.mesh.dispose(false, false);
        }
      }
    }
    group.arterialArcs.length = 0;

    for (let i = 0; i < group.staticProps.length; i++) {
      const prop = group.staticProps[i];
      if (!prop.disposed) {
        prop.disposed = true;
        if (!prop.mesh.isDisposed()) {
          prop.mesh.material = null;
          prop.mesh.dispose(false, false);
        }
      }
    }
    group.staticProps.length = 0;
  }

  /** Completely disposes all spawned visceral meshes, mesentery ribbons, skid trails & floor stains and restores organPhysics abdominal organs. */
  public reset(): void {
    if (this.disposed) return;

    for (let i = 0; i < this.groups.length; i++) {
      this.disposeGroup(this.groups[i]);
    }
    this.groups.length = 0;
    this.latestGroup = null;
    this.activeBowelLoops.length = 0;
    this.activeTendonStrands.length = 0;
    this.activeRigidBodies.length = 0;
    this.pendingAbdominalStabs.clear();
    this.forensicFindings.clear();
    this.torsoBisectionCommitted = false;

    // Restore internal abdominal organs inside organPhysics
    this.organPhysics?.setAbdominalOrgansHidden(false);
  }

  /** Permanently disposes all spawned geometry, owned organ materials, textures, and roots without disposing shared blood factory materials. */
  public dispose(): void {
    if (this.disposed) return;
    this.reset();
    this.disposed = true;

    const ownedMats: readonly PBRMaterial[] = [
      this.mats.matIntestine,
      this.mats.matLiver,
      this.mats.matLiverCutFace,
      this.mats.matStomach,
      this.mats.matSpleen,
      this.mats.matVisceralOrgan,
      this.mats.matOmentum,
      this.mats.matBoneCartilage,
      this.mats.matTendonVessel,
      this.mats.matLungLobe,
      this.mats.matBrainTissue,
    ];
    for (let i = 0; i < ownedMats.length; i++) {
      ownedMats[i].reflectionTexture = null;
      ownedMats[i].dispose(false, false);
    }
    for (let i = 0; i < this.mats.textures.length; i++) {
      this.mats.textures[i].dispose();
    }

    this.bodyRoot.dispose(false, false);
    this.worldRoot.dispose(false, false);
  }
}
