import {
  type AbstractMesh,
  Color3,
  DynamicTexture,
  type Matrix,
  type Mesh,
  MeshBuilder,
  PBRMaterial,
  Ray,
  type Scene,
  StandardMaterial,
  Texture,
  type TransformNode,
  Vector3,
} from '@babylonjs/core';
import type { MeshClass, SurfaceType } from '../types';
import { computeDecalAngleForSlit, computeStabSlitDecalFrame, shallowDecalDepth } from './bladeBuilder';
import { computeStabClothSoakFrac, createSeededRng } from './stabHemodynamics';
import { isFleshHit } from './meshClassifier';
import { type BladeBasis, CM_TO_WORLD, isFiniteVector3, isOuterBodySkinMesh } from './stabEngine';
import { STAB_DECAL_Z_OFFSET } from './woundMaterials';

/**
 * Multi-layer stab decals (skin vs. clothing), driven purely by the replay timeline `t`:
 * - Bruise: soft radial subcutaneous contusion, projected ONLY onto the skin (flesh/mixed) mesh.
 * - Soaked blood stain: projected onto each clothing mesh the stab ray crosses on its way to the skin.
 * Geometry is built ONCE at max size; expansion/opacity come from texture UV transform + material alpha,
 * never from `mesh.scaling` (CreateDecal vertices live in source-mesh space and would float/clip).
 */

/** Explicit alpha sort order so equal-distance decals always blend bruise -> slit -> stain. */
export const STAB_DECAL_ALPHA_INDEX = { bruise: 200, woundSlit: 210, bloodStain: 220 } as const;

interface OuterMeshMeta {
  readonly isCharacterMesh?: boolean;
  readonly meshClass?: MeshClass;
  readonly category?: string;
  readonly surfaceType?: SurfaceType;
  readonly materialName?: string;
  readonly userHidden?: boolean;
}

function outerMeta(mesh: AbstractMesh): OuterMeshMeta | null {
  const m = mesh.metadata as OuterMeshMeta | null | undefined;
  return m && typeof m === 'object' && m.isCharacterMesh === true ? m : null;
}

/** Hair and eyes (characterLoader `classifyMeshLayer`: `category === 'hair'`, material name containing `eye`). */
function isHairOrEyeMesh(meta: OuterMeshMeta): boolean {
  if (meta.category === 'hair' || meta.surfaceType === 'hair') return true;
  return (meta.materialName ?? '').toLowerCase().includes('eye');
}

/**
 * Skin decal target: the same outer-body predicate the stab raycasts use (flesh/mixed `isCharacterBody`,
 * organs/bones/weapons/VFX/decals rejected), minus hair and eyes.
 */
export function isSkinDecalTarget(mesh: AbstractMesh | null | undefined): mesh is AbstractMesh {
  if (!mesh || mesh.isDisposed() || !isOuterBodySkinMesh(mesh)) return false;
  const meta = outerMeta(mesh);
  if (!meta || (meta.meshClass !== 'flesh' && meta.meshClass !== 'mixed')) return false;
  return !isHairOrEyeMesh(meta);
}

/** Clothing/accessory decal target: `meshClass === 'clothing'` (or garment texels of `mixed`), minus hair/eyes. */
function isClothDecalCandidate(mesh: AbstractMesh): boolean {
  if (mesh.isDisposed() || !mesh.isEnabled() || !mesh.isVisible || mesh.getTotalVertices() <= 0) return false;
  const meta = outerMeta(mesh);
  if (!meta || meta.userHidden) return false;
  if (meta.meshClass !== 'clothing' && meta.meshClass !== 'mixed') return false;
  return !isHairOrEyeMesh(meta);
}

interface ClothHit {
  readonly mesh: AbstractMesh;
  readonly point: Vector3;
  readonly normal: Vector3;
}

/** How far outside the skin a garment can sit and still be pierced by the same stab (m). */
const CLOTH_PROBE_OUTSIDE_WORLD = 0.07;
const MAX_CLOTH_STAINS_PER_SIDE = 2;

/**
 * Clothing layers crossed by the stab line just outside `skinPoint`. `outward` points away from the body
 * (entry: -forward, exit: +forward). Returns at most one hit per clothing mesh, nearest-to-skin first.
 */
function findClothLayerHits(scene: Scene, skinPoint: Vector3, outward: Vector3): ClothHit[] {
  const dir = outward.scale(-1).normalize();
  const origin = skinPoint.add(outward.normalize().scale(CLOTH_PROBE_OUTSIDE_WORLD));
  const ray = new Ray(origin, dir, CLOTH_PROBE_OUTSIDE_WORLD + 0.003);
  const hits = scene.multiPickWithRay(ray, isClothDecalCandidate) ?? [];
  const byMesh = new Map<AbstractMesh, ClothHit & { dist: number }>();
  for (const h of hits) {
    if (!h.hit || !h.pickedMesh || !isFiniteVector3(h.pickedPoint)) continue;
    const meta = outerMeta(h.pickedMesh);
    // Mixed skin+garment atlas: only garment texels count as cloth (same texel test as the flesh picks)
    if (meta?.meshClass === 'mixed' && isFleshHit(h)) continue;
    let n = h.getNormal(true, true);
    if (!n || !isFiniteVector3(n) || n.lengthSquared() < 1e-6) n = outward.clone();
    if (Vector3.Dot(n, outward) < 0) n.scaleInPlace(-1);
    const prev = byMesh.get(h.pickedMesh);
    if (!prev || h.distance > prev.dist) {
      byMesh.set(h.pickedMesh, { mesh: h.pickedMesh, point: h.pickedPoint.clone(), normal: n.normalize(), dist: h.distance });
    }
  }
  return [...byMesh.values()]
    .sort((a, b) => b.dist - a.dist)
    .slice(0, MAX_CLOTH_STAINS_PER_SIDE)
    .map(({ mesh, point, normal }) => ({ mesh, point, normal }));
}

// ---------------------------------------------------------------------------
// Procedural textures (per wound, so UV-driven growth never leaks between wounds)
// ---------------------------------------------------------------------------

const LAYER_TEX_SIZE = 128;

/** Soft translucent radial contusion: strongest at the wound margin, feathered to zero (no hard blotch edge). */
function createBruiseTexture(scene: Scene, name: string, heavy: boolean): DynamicTexture {
  const s = LAYER_TEX_SIZE;
  const tex = new DynamicTexture(name, { width: s, height: s }, scene, true);
  tex.hasAlpha = true;
  tex.wrapU = Texture.CLAMP_ADDRESSMODE;
  tex.wrapV = Texture.CLAMP_ADDRESSMODE;
  const ctx = tex.getContext();
  ctx.clearRect(0, 0, s, s);
  const c = s * 0.5;
  const peak = heavy ? 0.62 : 0.46;
  const g = ctx.createRadialGradient(c, c, 0, c, c, s * 0.48);
  g.addColorStop(0.0, `rgba(92, 20, 46, ${peak * 0.85})`);
  g.addColorStop(0.22, `rgba(84, 22, 64, ${peak})`);
  g.addColorStop(0.5, `rgba(70, 24, 72, ${peak * 0.62})`);
  g.addColorStop(0.78, `rgba(78, 46, 70, ${peak * 0.22})`);
  g.addColorStop(1.0, 'rgba(80, 50, 70, 0)');
  ctx.save();
  // Slightly elongated along the slit (+U) axis
  ctx.translate(c, c);
  ctx.scale(1.0, 0.8);
  ctx.translate(-c, -c);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, s, s);
  ctx.restore();
  tex.update();
  return tex;
}

const CLOTH_TEX_SIZE = 192;
/** Soak quantisation: the canvas is only re-uploaded when the wicking front moves by >= 1/240 */
const CLOTH_SOAK_STEPS = 240;

/**
 * Precomputed capillary-wicking "arrival" map for a soaked fabric patch: per texel, the soak fraction
 * (0..1, see computeStabClothSoakFrac) at which blood reaches it. Canvas +X (texture +U) is world DOWN
 * (the decal is gravity-aligned), so downward soaking streams and lower splatter run toward +U.
 */
interface ClothWickMap {
  readonly size: number;
  readonly arrival: Float32Array;
  readonly weave: Float32Array;
  readonly image: ImageData;
}

function valueNoise2(rng: () => number, n: number): (x: number, y: number) => number {
  const grid = new Float32Array(n * n);
  for (let i = 0; i < grid.length; i++) grid[i] = rng();
  return (x: number, y: number) => {
    const fx = ((x % n) + n) % n;
    const fy = ((y % n) + n) % n;
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const x1 = (x0 + 1) % n;
    const y1 = (y0 + 1) % n;
    const tx = fx - x0;
    const ty = fy - y0;
    const sx = tx * tx * (3 - 2 * tx);
    const sy = ty * ty * (3 - 2 * ty);
    const a = grid[y0 * n + x0] + (grid[y0 * n + x1] - grid[y0 * n + x0]) * sx;
    const b = grid[y1 * n + x0] + (grid[y1 * n + x1] - grid[y1 * n + x0]) * sx;
    return a + (b - a) * sy;
  };
}

function buildClothWickMap(ctxImage: ImageData, seed: number, severity: number): ClothWickMap {
  const n = CLOTH_TEX_SIZE;
  const sev = Math.max(0, Math.min(1, severity));
  const rng = createSeededRng((Math.floor(seed * 1000) ^ 0x51a7) >>> 0);
  const noise = valueNoise2(rng, 32);
  const arrival = new Float32Array(n * n);
  const weave = new Float32Array(n * n);

  // Radial soak: final radius (in half-extent units) grows with severity, lobed + noisy capillary front
  const R = 0.36 + 0.16 * sev;
  const p1 = rng() * 6.28;
  const p2 = rng() * 6.28;
  const p3 = rng() * 6.28;

  // Gravity streams: soak runs down the fabric late in the timeline (withdrawal surge)
  const streamCount = 2 + Math.round(sev * 3);
  const streams: { y0: number; w: number; len: number; ph: number; t0: number }[] = [];
  for (let k = 0; k < streamCount; k++) {
    streams.push({
      y0: (rng() - 0.5) * R * 1.3,
      w: 0.03 + 0.035 * rng() + 0.02 * sev,
      len: (0.5 + 0.42 * sev) * (0.72 + 0.28 * rng()),
      ph: rng() * 6.28,
      t0: 0.56 + 0.1 * rng(),
    });
  }

  // Lower-clothing splatter (withdrawal release), count proportional to severity
  const splatCount = 2 + Math.round(sev * 9);
  const splats: { x: number; y: number; r: number; t0: number }[] = [];
  for (let k = 0; k < splatCount; k++) {
    splats.push({
      x: R * 0.9 + rng() * (0.95 - R * 0.9),
      y: (rng() - 0.5) * 1.3,
      r: 0.012 + 0.035 * rng() * (0.6 + 0.4 * sev),
      t0: 0.7 + 0.24 * rng(),
    });
  }

  for (let j = 0; j < n; j++) {
    const v = ((j + 0.5) / n) * 2 - 1; // lateral
    for (let i = 0; i < n; i++) {
      const u = ((i + 0.5) / n) * 2 - 1; // +u = world down
      const p = j * n + i;
      // Gravity-biased anisotropic wicking (spreads further downward, less upward)
      const ux = u > 0 ? u * 0.8 : u * 1.18;
      const r = Math.sqrt(ux * ux + v * v);
      const th = Math.atan2(v, ux);
      const lobe = 1 + 0.2 * Math.sin(3 * th + p1) + 0.12 * Math.sin(5 * th + p2) + 0.07 * Math.sin(9 * th + p3);
      const fine = noise(u * 9 + 3.1, v * 9) * 0.65 + noise(u * 23, v * 23 + 7.7) * 0.35;
      let a = r / (R * lobe) + (fine - 0.5) * 0.22;
      if (a < 0) a = 0;

      if (u > 0) {
        for (const st of streams) {
          if (u > st.len) continue;
          const wob = 0.035 * Math.sin(u * 11 + st.ph) + 0.02 * (noise(u * 6, st.ph) - 0.5);
          const w = st.w * (1 - 0.45 * (u / st.len));
          const dy = Math.abs(v - (st.y0 + wob)) / Math.max(0.005, w);
          if (dy > 1.4) continue;
          const sa = st.t0 + (1 - st.t0) * 0.92 * (u / st.len) + dy * dy * 0.05 + (fine - 0.5) * 0.04;
          if (sa < a) a = sa;
        }
        for (const sp of splats) {
          const dx = u - sp.x;
          const dy2 = v - sp.y;
          const d = Math.sqrt(dx * dx + dy2 * dy2) / sp.r;
          if (d > 1.2) continue;
          const sa = sp.t0 + d * d * 0.04 + (fine - 0.5) * 0.05;
          if (sa < a) a = sa;
        }
      }
      // Fade the map out before the decal border so the patch never shows a hard square edge
      const border = Math.max(Math.abs(u), Math.abs(v));
      if (border > 0.9) a = Math.max(a, 1.2 + (border - 0.9) * 10);
      arrival[p] = a;
      weave[p] = 0.84 + 0.16 * (0.5 + 0.5 * Math.sin(i * 1.9) * Math.sin(j * 1.9)) * (0.6 + 0.4 * fine);
    }
  }
  return { size: n, arrival, weave, image: ctxImage };
}

/** Paint the wicked patch for soak fraction `soak`: dark saturated wet core, lighter feathered spreading margin. */
function paintClothWick(map: ClothWickMap, soak: number): void {
  const data = map.image.data;
  const feather = 0.045;
  const total = map.size * map.size;
  for (let p = 0; p < total; p++) {
    const wet = soak - map.arrival[p];
    const o = p * 4;
    if (soak <= 0 || wet <= -feather) {
      data[o + 3] = 0;
      continue;
    }
    const edge = wet >= feather ? 1 : (wet + feather) / (2 * feather);
    const depth = wet <= 0 ? 0 : wet >= 0.32 ? 1 : wet / 0.32;
    const d = Math.pow(depth, 0.8);
    // Margin (lighter, diluted wicking front) -> core (dark saturated wet crimson)
    data[o] = 150 + (44 - 150) * d;
    data[o + 1] = 24 + (2 - 24) * d;
    data[o + 2] = 30 + (6 - 30) * d;
    const al = edge * edge * (3 - 2 * edge) * (0.46 + 0.5 * d) * map.weave[p];
    data[o + 3] = Math.max(0, Math.min(255, al * 255));
  }
}

// ---------------------------------------------------------------------------
// Layer meshes
// ---------------------------------------------------------------------------

type LayerKind = 'bruise' | 'clothStain';

interface DecalLayer {
  readonly kind: LayerKind;
  readonly mesh: Mesh;
  readonly material: StandardMaterial | PBRMaterial;
  readonly texture: DynamicTexture;
  readonly isExit: boolean;
  /** Peak opacity at t = 1 */
  readonly intensity: number;
  /** Cloth stain only: capillary wicking arrival map (canvas-driven radial expansion, never mesh scaling) */
  readonly wick?: ClothWickMap;
  /** Last painted quantised soak step (-1 = never painted) */
  lastSoakStep?: number;
}

function projectDecal(
  name: string,
  target: AbstractMesh,
  position: Vector3,
  normal: Vector3,
  angle: number,
  extentX: number,
  extentY: number,
  depthOverride?: number
): Mesh | null {
  try {
    target.computeWorldMatrix(true);
    const m = MeshBuilder.CreateDecal(name, target, {
      position: position.clone(),
      normal,
      size: new Vector3(extentX, extentY, depthOverride ?? shallowDecalDepth(Math.min(extentX, extentY))),
      angle,
      cullBackFaces: true,
    });
    if (m.getTotalVertices() === 0) {
      m.dispose(false, true);
      return null;
    }
    m.computeWorldMatrix(true);
    m.refreshBoundingInfo(true, true);
    const centerDist = Vector3.Distance(m.getBoundingInfo().boundingBox.centerWorld, position);
    if (!Number.isFinite(centerDist) || centerDist > Math.max(0.03, Math.max(extentX, extentY) * 0.8)) {
      m.dispose(false, true);
      return null;
    }
    m.isPickable = false;
    m.metadata = { isStabVisual: true, isWoundDecal: true };
    m.renderingGroupId = 0;
    return m;
  } catch {
    return null;
  }
}

function buildBruiseLayer(
  scene: Scene,
  name: string,
  skinMesh: AbstractMesh,
  position: Vector3,
  normal: Vector3,
  angle: number,
  slitWidthCm: number,
  heavy: boolean,
  isExit: boolean
): DecalLayer | null {
  // Tight margin around the slit: ~2.2x blade width (heavier hilt contusion ~2.8x)
  const extent = Math.max(0.026, Math.min(0.075, slitWidthCm * CM_TO_WORLD * (heavy ? 2.8 : 2.2)));
  const mesh = projectDecal(name, skinMesh, position, normal, angle, extent, extent * 0.85);
  if (!mesh) return null;
  const texture = createBruiseTexture(scene, `${name}_tex`, heavy);
  const mat = new StandardMaterial(`${name}_mat`, scene);
  mat.diffuseTexture = texture;
  mat.useAlphaFromDiffuseTexture = true;
  mat.diffuseColor = Color3.White();
  mat.specularColor = new Color3(0.03, 0.02, 0.03);
  mat.emissiveColor = Color3.Black();
  mat.backFaceCulling = false;
  mat.disableDepthWrite = true;
  mat.zOffset = STAB_DECAL_Z_OFFSET.bruise;
  mat.alpha = 0;
  mesh.material = mat;
  mesh.alphaIndex = STAB_DECAL_ALPHA_INDEX.bruise;
  return { kind: 'bruise', mesh, material: mat, texture, isExit, intensity: heavy ? 1 : 0.82 };
}

const _scratchDown = new Vector3();

/** CreateDecal roll that puts the decal +U axis on world-down projected onto the fabric tangent plane. */
function computeGravityDecalAngle(normal: Vector3, fallbackAngle: number): number {
  const n = normal;
  const dn = -n.y; // dot((0,-1,0), n)
  _scratchDown.set(-n.x * dn, -1 - n.y * dn, -n.z * dn);
  if (_scratchDown.lengthSquared() < 0.02) return fallbackAngle; // near-horizontal fabric: keep blade frame
  _scratchDown.normalize();
  return computeDecalAngleForSlit(n, _scratchDown);
}

function buildClothStainLayer(
  scene: Scene,
  name: string,
  hit: ClothHit,
  bladeAngle: number,
  slitWidthCm: number,
  seed: number,
  severity: number,
  isExit: boolean
): DecalLayer | null {
  // Wide gravity-aligned canvas: the patch wicks outward + streams down inside it as t advances
  const sev = Math.max(0, Math.min(1, severity));
  const extent = Math.max(0.12, Math.min(0.24, slitWidthCm * CM_TO_WORLD * (7 + 4 * sev)));
  const nrm = hit.normal.clone().normalize();
  const angle = computeGravityDecalAngle(nrm, bladeAngle);
  const depth = Math.max(0.012, Math.min(0.04, extent * 0.2));
  let mesh = projectDecal(name, hit.mesh, hit.point, nrm, angle, extent, extent * 0.85, depth);
  if (!mesh) {
    // Tight curvature / thin garment: fall back to a smaller wick canvas
    mesh = projectDecal(name, hit.mesh, hit.point, nrm, angle, extent * 0.6, extent * 0.5);
  }
  if (!mesh) return null;
  const texture = new DynamicTexture(`${name}_tex`, { width: CLOTH_TEX_SIZE, height: CLOTH_TEX_SIZE }, scene, false);
  texture.hasAlpha = true;
  texture.wrapU = Texture.CLAMP_ADDRESSMODE;
  texture.wrapV = Texture.CLAMP_ADDRESSMODE;
  const ctx = texture.getContext();
  ctx.clearRect(0, 0, CLOTH_TEX_SIZE, CLOTH_TEX_SIZE);
  const image = ctx.getImageData(0, 0, CLOTH_TEX_SIZE, CLOTH_TEX_SIZE);
  const wick = buildClothWickMap(image as ImageData, seed, sev);
  texture.update();
  const mat = new PBRMaterial(`${name}_mat`, scene);
  mat.albedoTexture = texture;
  mat.useAlphaFromAlbedoTexture = true;
  mat.albedoColor = Color3.White();
  mat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
  mat.metallic = 0;
  mat.roughness = 0.2; // soaked fabric: wet sheen, still fibrous
  mat.emissiveColor = Color3.Black();
  mat.backFaceCulling = false;
  mat.disableDepthWrite = true;
  mat.zOffset = STAB_DECAL_Z_OFFSET.bloodStain;
  mat.alpha = 0;
  mesh.material = mat;
  mesh.alphaIndex = STAB_DECAL_ALPHA_INDEX.bloodStain;
  return { kind: 'clothStain', mesh, material: mat, texture, isExit, intensity: 1, wick, lastSoakStep: -1 };
}

export interface StabDecalSideInput {
  readonly skinMesh: AbstractMesh | null;
  readonly point: Vector3;
  readonly normal: Vector3;
  readonly slitWidthCm: number;
  readonly isExit: boolean;
}

export interface StabDecalLayerOptions {
  readonly scene: Scene;
  readonly namePrefix: string;
  readonly basis: BladeBasis;
  readonly bladeWorldMatrix?: Matrix;
  /** Thrust direction (hilt -> tip) */
  readonly forward: Vector3;
  readonly heavyBruise: boolean;
  readonly seed: number;
  /** Organ / vessel bleed severity 0..1 (computeStabBleedSeverity): soak size, streams, lower splatter */
  readonly severity?: number;
  readonly sides: readonly StabDecalSideInput[];
}

const smooth01 = (x: number): number => {
  const c = x <= 0 ? 0 : x >= 1 ? 1 : x;
  return c * c * (3 - 2 * c);
};

/**
 * Owns a stab wound's bruise + soaked cloth stain decals. All visuals are a deterministic function of the
 * timeline `t` (contact at 0.25, exit at `exitProgress`) times the current X-Ray outer-shell opacity.
 */
export class StabDecalLayerSet {
  private readonly layers: DecalLayer[] = [];
  private entryReveal = 0;
  private exitReveal = 0;
  private bruiseEntryG = 0;
  private bruiseExitG = 0;
  private stainEntryG = 0;
  private stainExitG = 0;
  private readonly severity: number;
  private skinAlpha = 1;
  private clothAlpha = 1;
  private disposed = false;

  constructor(opts: StabDecalLayerOptions) {
    this.severity = Math.max(0, Math.min(1, opts.severity ?? 0.4));
    for (const side of opts.sides) {
      if (!isFiniteVector3(side.point) || !isFiniteVector3(side.normal)) continue;
      const tag = side.isExit ? 'exit' : 'entry';
      if (isSkinDecalTarget(side.skinMesh)) {
        const frame = computeStabSlitDecalFrame(side.normal, opts.basis, opts.bladeWorldMatrix);
        const bruise = buildBruiseLayer(
          opts.scene,
          `${opts.namePrefix}_bruise_${tag}`,
          side.skinMesh,
          side.point,
          frame.norm,
          frame.angle,
          side.slitWidthCm,
          opts.heavyBruise && !side.isExit,
          side.isExit
        );
        if (bruise) this.layers.push(bruise);
      }
      const outward = side.isExit ? opts.forward.clone() : opts.forward.scale(-1);
      const clothHits = findClothLayerHits(opts.scene, side.point, outward);
      clothHits.forEach((hit, i) => {
        const frame = computeStabSlitDecalFrame(hit.normal, opts.basis, opts.bladeWorldMatrix);
        const stain = buildClothStainLayer(
          opts.scene,
          `${opts.namePrefix}_clothstain_${tag}_${i}`,
          hit,
          frame.angle,
          side.slitWidthCm,
          opts.seed + i * 3.1 + (side.isExit ? 17 : 0),
          this.severity,
          side.isExit
        );
        if (stain) this.layers.push(stain);
      });
    }
    this.applyTimeline(0, 1.1, 0.75);
  }

  /** Parent all layer meshes (keeps world transform) so they follow the subject rig. */
  setParent(node: TransformNode): void {
    for (const l of this.layers) l.mesh.setParent(node);
  }

  /** Current slit reveal (0..1) for entry / exit — shared so the slit and its layers stay in lockstep. */
  getSlitReveal(isExit: boolean): number {
    return isExit ? this.exitReveal : this.entryReveal;
  }

  /** X-Ray sync: alpha multipliers for decals on the skin shell and on clothing (as characterLoader fades them). */
  setOuterOpacity(skinAlpha: number, clothAlpha: number): void {
    this.skinAlpha = Math.max(0, Math.min(1, skinAlpha));
    this.clothAlpha = Math.max(0, Math.min(1, clothAlpha));
    this.applyAlpha();
  }

  getSkinAlpha(): number {
    return this.skinAlpha;
  }

  /**
   * Pure function of timeline `t` in [0, 1]:
   * - slit: hidden until contact (0.25 entry / exitProgress exit), then ramps in over 35% of the penetration span
   * - bruise: slow smoothstep buildup from contact to t = 1 (UV radius 40% -> 100%, opacity 0 -> peak)
   * - cloth stain: capillary wicking (computeStabClothSoakFrac): slow sqrt spread under tamponade, accelerated
   *   soak + downward streams + lower splatter after withdrawal (penetrationEndT 0.70 = withdrawn in timeline)
   */
  applyTimeline(t: number, exitProgress: number, penetrationEndT: number): void {
    const tc = Math.max(0, Math.min(1, t));
    const penSpan = Math.max(0.05, penetrationEndT - 0.25);
    this.entryReveal = tc < 0.25 ? 0 : Math.min(1, Math.max(0.05, (tc - 0.25) / (penSpan * 0.35)));
    if (tc < exitProgress) {
      this.exitReveal = 0;
    } else {
      const exitSpan = Math.max(0.05, Math.min(0.18, penetrationEndT - exitProgress));
      this.exitReveal = Math.min(1, Math.max(0.05, (tc - exitProgress) / exitSpan));
    }
    this.bruiseEntryG = tc < 0.25 ? 0 : smooth01((tc - 0.25) / 0.75);
    this.bruiseExitG = tc < exitProgress ? 0 : smooth01((tc - exitProgress) / Math.max(0.05, 1 - exitProgress));
    // Withdrawal is part of the timeline exactly when penetration ends at 0.70 (0.75 = blade stays embedded)
    const withdrawn = penetrationEndT <= 0.7 + 1e-3;
    this.stainEntryG = computeStabClothSoakFrac(tc, 0.25, withdrawn, this.severity);
    this.stainExitG =
      exitProgress > 1 ? 0 : computeStabClothSoakFrac(tc, Math.max(0.2502, exitProgress), withdrawn, this.severity);
    this.applyAlpha();
  }

  private applyAlpha(): void {
    if (this.disposed) return;
    for (const l of this.layers) {
      if (l.mesh.isDisposed()) continue;
      const g =
        l.kind === 'bruise'
          ? l.isExit
            ? this.bruiseExitG
            : this.bruiseEntryG
          : l.isExit
            ? this.stainExitG
            : this.stainEntryG;
      if (l.wick) {
        // Cloth: canvas-driven capillary wicking front (deterministic in t; never mesh scaling)
        const step = Math.round(Math.max(0, Math.min(1, g)) * CLOTH_SOAK_STEPS);
        if (step !== l.lastSoakStep) {
          l.lastSoakStep = step;
          paintClothWick(l.wick, step / CLOTH_SOAK_STEPS);
          l.texture.getContext().putImageData(l.wick.image, 0, 0);
          l.texture.update();
        }
        const clothAlpha = step > 0 ? this.clothAlpha : 0;
        l.material.alpha = clothAlpha;
        l.mesh.isVisible = clothAlpha > 0.002;
        continue;
      }
      // Bruise growth via texture UV transform about the decal centre: uv' = 0.5 + (uv - 0.5) / r
      const r = 0.4 + 0.6 * g;
      const k = 1 / Math.max(0.05, r);
      l.texture.uScale = k;
      l.texture.vScale = k;
      l.texture.uOffset = 0.5 - 0.5 * k;
      l.texture.vOffset = 0.5 - 0.5 * k;
      const shell = l.kind === 'bruise' ? this.skinAlpha : this.clothAlpha;
      const alpha = l.intensity * g * shell;
      l.material.alpha = alpha;
      l.mesh.isVisible = alpha > 0.002;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const l of this.layers) {
      if (!l.mesh.isDisposed()) l.mesh.dispose(false, false);
      l.material.dispose(false, false);
      l.texture.dispose();
    }
    this.layers.length = 0;
  }
}

/**
 * X-Ray outer-shell opacity as applied by characterLoader: skin/body at `opacity`, clothing/accessories at
 * `opacity * 0.65`; fully opaque when X-Ray is off or opacity >= 0.995, hidden at <= 0.005.
 */
export function computeOuterShellAlpha(enabled: boolean, opacity: number): { skin: number; cloth: number } {
  if (!enabled || opacity >= 0.995) return { skin: 1, cloth: 1 };
  if (opacity <= 0.005) return { skin: 0, cloth: 0 };
  return { skin: opacity, cloth: Math.min(1, opacity * 0.65) };
}
