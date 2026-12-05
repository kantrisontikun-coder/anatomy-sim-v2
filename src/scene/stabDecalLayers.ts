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
import { computeStabSlitDecalFrame, shallowDecalDepth } from './bladeBuilder';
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

/** Dark-red wicked fabric stain: opaque-ish soaked core, irregular feathered capillary edge. */
function createClothStainTexture(scene: Scene, name: string, seed: number): DynamicTexture {
  const s = LAYER_TEX_SIZE;
  const tex = new DynamicTexture(name, { width: s, height: s }, scene, true);
  tex.hasAlpha = true;
  tex.wrapU = Texture.CLAMP_ADDRESSMODE;
  tex.wrapV = Texture.CLAMP_ADDRESSMODE;
  const ctx = tex.getContext();
  ctx.clearRect(0, 0, s, s);
  const c = s * 0.5;
  const lobes = 7;
  for (let i = 0; i < lobes; i++) {
    const a = (i / lobes) * Math.PI * 2 + seed * 0.37;
    const d = s * (0.05 + 0.06 * ((Math.sin(seed * 12.9 + i * 4.1) + 1) * 0.5));
    const r = s * (0.2 + 0.07 * ((Math.cos(seed * 7.3 + i * 2.7) + 1) * 0.5));
    const x = c + Math.cos(a) * d;
    const y = c + Math.sin(a) * d * 1.15;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0.0, 'rgba(70, 4, 8, 0.55)');
    g.addColorStop(0.6, 'rgba(84, 6, 10, 0.32)');
    g.addColorStop(1.0, 'rgba(96, 8, 12, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, s, s);
  }
  const core = ctx.createRadialGradient(c, c, 0, c, c, s * 0.2);
  core.addColorStop(0.0, 'rgba(40, 2, 4, 0.95)');
  core.addColorStop(1.0, 'rgba(58, 3, 6, 0)');
  ctx.fillStyle = core;
  ctx.fillRect(0, 0, s, s);
  tex.update();
  return tex;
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
}

function projectDecal(
  name: string,
  target: AbstractMesh,
  position: Vector3,
  normal: Vector3,
  angle: number,
  extentX: number,
  extentY: number
): Mesh | null {
  try {
    target.computeWorldMatrix(true);
    const m = MeshBuilder.CreateDecal(name, target, {
      position: position.clone(),
      normal,
      size: new Vector3(extentX, extentY, shallowDecalDepth(Math.min(extentX, extentY))),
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

function buildClothStainLayer(
  scene: Scene,
  name: string,
  hit: ClothHit,
  angle: number,
  slitWidthCm: number,
  seed: number,
  isExit: boolean
): DecalLayer | null {
  const extent = Math.max(0.035, Math.min(0.09, slitWidthCm * CM_TO_WORLD * 3.2));
  const mesh = projectDecal(name, hit.mesh, hit.point, hit.normal, angle, extent, extent * 1.1);
  if (!mesh) return null;
  const texture = createClothStainTexture(scene, `${name}_tex`, seed);
  const mat = new PBRMaterial(`${name}_mat`, scene);
  mat.albedoTexture = texture;
  mat.useAlphaFromAlbedoTexture = true;
  mat.albedoColor = Color3.White();
  mat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
  mat.metallic = 0;
  mat.roughness = 0.14;
  mat.emissiveColor = Color3.Black();
  mat.backFaceCulling = false;
  mat.disableDepthWrite = true;
  mat.zOffset = STAB_DECAL_Z_OFFSET.bloodStain;
  mat.alpha = 0;
  mesh.material = mat;
  mesh.alphaIndex = STAB_DECAL_ALPHA_INDEX.bloodStain;
  return { kind: 'clothStain', mesh, material: mat, texture, isExit, intensity: 1 };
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
  private skinAlpha = 1;
  private clothAlpha = 1;
  private disposed = false;

  constructor(opts: StabDecalLayerOptions) {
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
   * - cloth stain: wicks outward from contact, fully soaked by penetration end + 0.15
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
    const stainSpan = Math.min(0.75, penSpan + 0.15);
    this.stainEntryG = tc < 0.25 ? 0 : smooth01((tc - 0.25) / stainSpan);
    this.stainExitG = tc < exitProgress ? 0 : smooth01((tc - exitProgress) / Math.max(0.05, stainSpan * 0.8));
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
      // Growth via texture UV transform about the decal centre: uv' = 0.5 + (uv - 0.5) / r
      const r = (l.kind === 'bruise' ? 0.4 : 0.3) + (l.kind === 'bruise' ? 0.6 : 0.7) * g;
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
