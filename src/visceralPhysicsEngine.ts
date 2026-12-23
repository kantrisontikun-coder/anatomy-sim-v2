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
} from '@babylonjs/core';
import type { ModelWorldBounds } from './dismembermentEngine';
import type { OrganPhysicsController } from './organPhysics';
import type { BloodSimulationSystem } from './scene/bloodSystem';
import type { ShotReport, SimulatorMode } from './types';
import { applyWetSurfaceOptics, getSharedBloodMaterials } from './bloodMaterialFactory';

// ============================================================================
// Constants & Strict 60fps Mobile Budget Caps
// ============================================================================

const BAKE_STEPS = 84; // 84 fixed substeps @ 60Hz = 1.40s full spill/tumble/coil motion
const BAKE_DT = 1 / 60;
const GRAVITY_Y = -9.81;
const RIGID_RESTITUTION = 0.16;

const MAX_RIGID_CHUNKS = 12;

const DEFAULT_FIREARM_START_T = 0.50;

const LIVE_SPILL_DURATION_SEC = 1.25;

const COLLIDER_CLEARANCE_MARGIN = 0.035; // Clears belt, shorts, and outer skin with ZERO clipping

const FINDING_GUNSHOT_ABDOMEN_EXIT_TH =
  'พบชิ้นเนื้อเยื่อช่องท้องและเยื่อบุลำไส้ฉีกกระเด็นออกทางแผลทางออกพลังงานสูง (High-Velocity Abdominal Exit Tissue Ejection)';
const FINDING_CRANIAL_BRAIN_EJECTION_TH =
  'พบเศษกระดูกกะโหลกและเนื้อสมองกระเด็นออกตามแนวแรงกระแทกพลังงานสูง (Cranial Bone & Brain Parenchyma Ejection)';

// ============================================================================
// Public Options & Types
// ============================================================================

export interface VisceralPhysicsOptions {
  readonly scene: Scene;
  readonly subjectRig: TransformNode | null;
  readonly organPhysics: OrganPhysicsController | null;
  readonly bloodSystem: BloodSimulationSystem | null;
  readonly floorY?: number;
  readonly characterBounds?: ModelWorldBounds | null;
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

  private readonly groups: VisceralGroup[] = [];
  private latestGroup: VisceralGroup | null = null;
  private readonly activeBowelLoops: BakedVerletChain[] = [];
  private readonly activeTendonStrands: BakedVerletChain[] = [];
  private readonly activeRigidBodies: BakedRigidBody[] = [];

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
  // Firearm Exit Triggers
  // ==========================================================================

  /**
   * Spawns fragments for high-velocity abdominal gunshot exits and high-velocity headshot exits.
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

  // ==========================================================================
  // Sculpted Recognizable Procedural Organs (Scaled to Waist/Foot — NO Jellybeans!)
  // ==========================================================================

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

  private enforceRigidBudget(incomingCount: number): void {
    while (
      this.activeRigidBodies.length + incomingCount > MAX_RIGID_CHUNKS &&
      this.activeRigidBodies.length > 0
    ) {
      const oldest = this.activeRigidBodies.shift();
      if (oldest) this.disposeRigidBody(oldest);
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
