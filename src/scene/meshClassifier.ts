import {
  PBRMaterial,
  StandardMaterial,
  type AbstractMesh,
  type BaseTexture,
  type Material,
  type PickingInfo,
  type Ray,
  type Scene,
} from '@babylonjs/core';
import type { CharacterProfileConfig, MeshClass, SurfaceType } from '../types';

/**
 * Central character mesh classifier shared by every character GLB:
 * `clothing` (garments/hair/accessories), `flesh` (skin/body/face), `organ` (3D bones & organs),
 * plus `mixed` for meshes that bake skin + garment into one atlas (resolved per hit by texel colour).
 */

const ORGAN_NAME_PREFIX_RE = /^(org|bone|organ)_/i;
const CLOTHING_NAME_PREFIX_RE = /^(cloth|hair|acc)_/i;
const FLESH_NAME_PREFIX_RE = /^skin_/i;
/** Z-Anatomy tissue material names (exact, optionally suffixed `-3`, `.001`, …) */
const ORGAN_MATERIAL_RE =
  /^(bone|cartilage|suture|teeth|teeth-roots|dentine|mucosa|mucosa of stomach|gland|lung|lung-base|bronchi|organ|intestine|peritoneum|ligament|ductus|nucleus|gallbladder|fascia|muscles?)([-. ]?\d+)*$/i;

function stripPrimitiveSuffix(name: string): string {
  return name.replace(/_primitive\d+$/i, '');
}

function namesOf(mesh: AbstractMesh): string[] {
  const out = [mesh.name, stripPrimitiveSuffix(mesh.name)];
  if (mesh.parent?.name) out.push(mesh.parent.name);
  return out;
}

function hasAncestorNamed(mesh: AbstractMesh, rootName: string): boolean {
  let cur = mesh.parent;
  while (cur) {
    if (cur.name === rootName) return true;
    cur = cur.parent;
  }
  return false;
}

/** True when the mesh is a real 3D bone / internal organ (auto-detected, profile hints optional). */
export function isAnatomyOrganMesh(mesh: AbstractMesh, profile: CharacterProfileConfig): boolean {
  const override = lookupOverride(mesh, profile);
  if (override) return override === 'organ';

  const names = namesOf(mesh);
  if (names.some((n) => CLOTHING_NAME_PREFIX_RE.test(n) || FLESH_NAME_PREFIX_RE.test(n))) return false;
  const prefix = profile.internalOrganPrefix;
  if (prefix && names.some((n) => n.startsWith(prefix))) return true;
  if (names.some((n) => ORGAN_NAME_PREFIX_RE.test(n))) return true;
  if (profile.internalOrganRootName && hasAncestorNamed(mesh, profile.internalOrganRootName)) return true;
  const matName = (mesh.material?.name ?? '').trim();
  return matName.length > 0 && ORGAN_MATERIAL_RE.test(matName);
}

function lookupOverride(mesh: AbstractMesh, profile: CharacterProfileConfig): MeshClass | undefined {
  const map = profile.meshClassOverrides;
  if (!map) return undefined;
  for (const n of namesOf(mesh)) {
    const hit = map[n];
    if (hit) return hit;
  }
  return undefined;
}

/** Classify an OUTER (non-organ) mesh into clothing / flesh / mixed. */
export function classifyOuterMesh(
  mesh: AbstractMesh,
  profile: CharacterProfileConfig,
  category: 'body' | 'hair' | 'clothing' | 'face',
  surfaceType: SurfaceType
): MeshClass {
  const override = lookupOverride(mesh, profile);
  if (override && override !== 'organ') return override;

  const names = namesOf(mesh);
  if (names.some((n) => CLOTHING_NAME_PREFIX_RE.test(n))) return 'clothing';
  if (names.some((n) => FLESH_NAME_PREFIX_RE.test(n))) return 'flesh';
  if (category === 'hair' || category === 'clothing') return 'clothing';
  if (surfaceType === 'cloth' || surfaceType === 'hair') return 'clothing';
  if (surfaceType === 'skin' || category === 'face') return 'flesh';
  // Unrecognised body mesh: keep legacy behaviour (hittable flesh)
  return 'flesh';
}

// ---------------------------------------------------------------------------
// Mixed (skin + garment atlas) meshes: per-hit texel skin-tone test
// ---------------------------------------------------------------------------

interface TexelCache {
  w: number;
  h: number;
  data: Uint8Array;
}

const TEXEL_CACHE_SIZE = 256;
const texelCache = new WeakMap<Material, TexelCache | null>();

function albedoTextureOf(mat: Material | null): BaseTexture | null {
  if (!mat) return null;
  if (mat instanceof PBRMaterial) return mat.albedoTexture;
  if (mat instanceof StandardMaterial) return mat.diffuseTexture;
  return null;
}

/** Reads the albedo texture of a mixed mesh once and keeps a 256² RGB copy on the CPU. */
export async function prepareMixedMeshTexels(mesh: AbstractMesh): Promise<void> {
  const mat = mesh.material;
  if (!mat || texelCache.has(mat)) return;
  texelCache.set(mat, null);
  const tex = albedoTextureOf(mat);
  if (!tex) return;
  try {
    await new Promise<void>((resolve) => {
      if (tex.isReady()) resolve();
      else {
        const t = tex as BaseTexture & { onLoadObservable?: { addOnce(cb: () => void): void } };
        if (t.onLoadObservable) t.onLoadObservable.addOnce(() => resolve());
        else resolve();
      }
    });
    const size = tex.getSize();
    const pixels = await tex.readPixels();
    if (!pixels || size.width <= 0 || size.height <= 0) return;
    const src = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    const isFloat = src.length >= size.width * size.height * 16;
    if (isFloat) return;
    const out = new Uint8Array(TEXEL_CACHE_SIZE * TEXEL_CACHE_SIZE * 3);
    for (let y = 0; y < TEXEL_CACHE_SIZE; y++) {
      const sy = Math.min(size.height - 1, Math.floor(((y + 0.5) / TEXEL_CACHE_SIZE) * size.height));
      for (let x = 0; x < TEXEL_CACHE_SIZE; x++) {
        const sx = Math.min(size.width - 1, Math.floor(((x + 0.5) / TEXEL_CACHE_SIZE) * size.width));
        const si = (sy * size.width + sx) * 4;
        const di = (y * TEXEL_CACHE_SIZE + x) * 3;
        out[di] = src[si];
        out[di + 1] = src[si + 1];
        out[di + 2] = src[si + 2];
      }
    }
    texelCache.set(mat, { w: TEXEL_CACHE_SIZE, h: TEXEL_CACHE_SIZE, data: out });
  } catch (err) {
    console.warn('[meshClassifier] texel read failed for mixed mesh', mesh.name, err);
  }
}

/** Anime-style skin tones: warm, light, low-to-moderate saturation (excludes white stockings, teal/red/black cloth). */
export function isSkinToneRgb(r: number, g: number, b: number): boolean {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max < 150) return false;
  if (r < g || r < b) return false;
  const sat = max === 0 ? 0 : (max - min) / max;
  if (sat < 0.06 || sat > 0.5) return false;
  return r - b >= 14 && g >= b - 12;
}

/**
 * True when a pick on a character mesh should count as FLESH.
 * Non-mixed flesh meshes → true. Mixed meshes → texel skin-tone test at the hit UV
 * (unknown texel data → true, i.e. legacy behaviour).
 */
export function isFleshHit(pick: PickingInfo | null | undefined): boolean {
  const mesh = pick?.pickedMesh;
  if (!pick || !mesh) return false;
  const meshClass = (mesh.metadata as { meshClass?: MeshClass } | null)?.meshClass;
  if (meshClass !== 'mixed') return true;
  const cache = mesh.material ? texelCache.get(mesh.material) : undefined;
  if (!cache) return true;
  const uv = pick.getTextureCoordinates();
  if (!uv) return true;
  const u = uv.x - Math.floor(uv.x);
  const v = uv.y - Math.floor(uv.y);
  const x = Math.min(cache.w - 1, Math.floor(u * cache.w));
  const y = Math.min(cache.h - 1, Math.floor(v * cache.h));
  const i = (y * cache.w + x) * 3;
  return isSkinToneRgb(cache.data[i], cache.data[i + 1], cache.data[i + 2]);
}

/** multiPickWithRay restricted to flesh hits (garment texels of mixed meshes are passed through). */
export function multiPickFlesh(
  scene: Scene,
  ray: Ray,
  predicate: (m: AbstractMesh) => boolean
): PickingInfo[] {
  return (scene.multiPickWithRay(ray, predicate) ?? []).filter((h) => h.hit && isFleshHit(h));
}

/** Nearest flesh hit along a ray (drop-in for `scene.pickWithRay` with a body predicate). */
export function pickFirstFlesh(
  scene: Scene,
  ray: Ray,
  predicate: (m: AbstractMesh) => boolean
): PickingInfo | null {
  let best: PickingInfo | null = null;
  for (const h of multiPickFlesh(scene, ray, predicate)) {
    if (!best || h.distance < best.distance) best = h;
  }
  return best;
}
