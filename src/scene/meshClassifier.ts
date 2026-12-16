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
import type { CharacterProfileConfig, MeshClass, PrefixRole, SurfaceType } from '../types';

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

// ---------------------------------------------------------------------------
// Standard Blender prefix auto-classifier (archetype system)
// ---------------------------------------------------------------------------

/**
 * Case-sensitive (upper-case) standard prefixes, most specific first. Upper case on purpose: legacy GLBs with
 * lower-case material-ish node names (`hair_back`, `cloth_legring`) keep their per-character tables untouched.
 */
const STANDARD_PREFIX_RULES: ReadonlyArray<{ readonly re: RegExp; readonly role: PrefixRole }> = [
  { re: /^SUIT_TIGHT_/, role: 'suit_tight' },
  { re: /^CLOTH_LOOSE_/, role: 'cloth_loose' },
  { re: /^OUTLINE_/, role: 'outline' },
  { re: /^FACE_DETAIL_/, role: 'face_detail' },
  { re: /^SKIN_/, role: 'skin' },
  { re: /^HAIR_/, role: 'hair' },
  { re: /^EYE_/, role: 'eye' },
  { re: /^ACC_/, role: 'accessory' },
  { re: /^ORG_/, role: 'organ' },
  { re: /^BONE_/, role: 'bone' },
];

/** Prefixes that only exist in the v2 export standard: their presence switches a GLB to prefix mode. */
const V2_PREFIX_MARKER_RE = /^(SKIN_BODY_|SKIN_FACE_|SUIT_TIGHT_|CLOTH_LOOSE_|OUTLINE_|EYE_|FACE_DETAIL_)/;

/** Standard-prefix role of a mesh (own name, `_primitiveN`-stripped name, then parent node), or `null`. */
export function classifyByStandardPrefix(mesh: AbstractMesh): PrefixRole | null {
  for (const n of namesOf(mesh)) {
    for (const rule of STANDARD_PREFIX_RULES) {
      if (rule.re.test(n)) return rule.role;
    }
  }
  return null;
}

/**
 * True when the loader should classify outer meshes by standard prefix first: the profile declares an
 * archetype, or the GLB carries v2-only prefixes. Legacy GLBs (Chisa `Object_*`, Qingxiao `SKIN_Up_Skin`/
 * `CLOTH_*`, Zhezhi `char_zhezhi_*`) never match, so their tables & layer ids stay exactly as before.
 */
export function usesStandardPrefixScheme(
  meshes: readonly AbstractMesh[],
  profile: CharacterProfileConfig
): boolean {
  if (profile.archetype) return true;
  return meshes.some((m) => namesOf(m).some((n) => V2_PREFIX_MARKER_RE.test(n)));
}

export interface PrefixLayerClass {
  readonly meshClass: MeshClass;
  readonly category: 'body' | 'hair' | 'clothing' | 'face';
  readonly surfaceType: SurfaceType;
  readonly labelTh: string;
}

/**
 * Wound / layer semantics of each outer prefix role:
 * - `skin` / `suit_tight` → `flesh` + `skin` surface: pickable body hit mesh, crisp wounds, slicing,
 *   viscoelastic plugin, skin pallor; a tight bodysuit never gets loose-cloth soak.
 * - `cloth_loose` → `clothing`: passed through by flesh raycasts (wounds land on the skin/suit beneath),
 *   only the restrained opaque-garment stain pass sees it.
 * - `outline` / `hair` / `eye` / `face_detail` / `accessory` → `cosmetic`: rendered, never picked or decaled.
 */
export function prefixLayerClass(role: PrefixRole, layerId: string): PrefixLayerClass {
  switch (role) {
    case 'skin': {
      const isFace = /^SKIN_FACE_/.test(layerId);
      return {
        meshClass: 'flesh',
        category: isFace ? 'face' : 'body',
        surfaceType: 'skin',
        labelTh: isFace ? `ใบหน้า (${layerId})` : `ผิวกาย (${layerId})`,
      };
    }
    case 'suit_tight':
      return { meshClass: 'flesh', category: 'body', surfaceType: 'skin', labelTh: `ชุดรัดรูป (${layerId})` };
    case 'cloth_loose':
      return { meshClass: 'clothing', category: 'clothing', surfaceType: 'cloth', labelTh: `ผ้าคลุม/กระโปรง (${layerId})` };
    case 'outline':
      return { meshClass: 'cosmetic', category: 'clothing', surfaceType: 'accessory', labelTh: `เส้นขอบ (${layerId})` };
    case 'hair':
      return { meshClass: 'cosmetic', category: 'hair', surfaceType: 'hair', labelTh: `ผม (${layerId})` };
    case 'eye':
      return { meshClass: 'cosmetic', category: 'face', surfaceType: 'accessory', labelTh: `ดวงตา (${layerId})` };
    case 'face_detail':
      return { meshClass: 'cosmetic', category: 'face', surfaceType: 'accessory', labelTh: `รายละเอียดใบหน้า (${layerId})` };
    case 'accessory':
    case 'organ':
    case 'bone':
    default:
      return { meshClass: 'cosmetic', category: 'clothing', surfaceType: 'accessory', labelTh: `เครื่องประดับ (${layerId})` };
  }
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

  const role = classifyByStandardPrefix(mesh);
  if (role === 'organ' || role === 'bone') return true;
  if (role) return false;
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
// Mixed (skin + garment atlas) & sheer/transparent clothing: per-hit texel tests
// ---------------------------------------------------------------------------

interface TexelCache {
  w: number;
  h: number;
  /** Interleaved RGBA bytes (4 per pixel) */
  data: Uint8Array;
}

interface AlphaTexelCache {
  w: number;
  h: number;
  /** Single-channel alpha bytes (0..255) */
  alpha: Uint8Array;
}

const TEXEL_CACHE_SIZE = 256;
const texelCache = new WeakMap<Material, TexelCache | null>();
const clothingAlphaCache = new WeakMap<Material, AlphaTexelCache | null>();
/**
 * Authored material alpha, captured when the texel caches are prepared at load (before any X-ray fade). X-ray mode
 * rewrites `material.alpha` of every outer mesh (e.g. 0.28 x 0.65); hit tests must not see that, or every garment
 * reads as sheer while X-ray is on (auto X-ray turns on after the first shot / slash).
 */
const authoredAlpha = new WeakMap<Material, number>();

function rememberAuthoredAlpha(mat: Material): void {
  if (!authoredAlpha.has(mat)) authoredAlpha.set(mat, Number.isFinite(mat.alpha) ? mat.alpha : 1);
}

/** Records the authored alpha of an outer character mesh's material (call at load, before any X-ray fade). */
export function rememberAuthoredMaterialAlpha(mesh: AbstractMesh): void {
  if (mesh.material) rememberAuthoredAlpha(mesh.material);
}

function albedoTextureOf(mat: Material | null): BaseTexture | null {
  if (!mat) return null;
  if (mat instanceof PBRMaterial) return mat.albedoTexture;
  if (mat instanceof StandardMaterial) return mat.diffuseTexture;
  return null;
}

function opacityTextureOf(mat: Material | null): BaseTexture | null {
  if (!mat) return null;
  if (mat instanceof PBRMaterial) return mat.opacityTexture;
  if (mat instanceof StandardMaterial) return mat.opacityTexture;
  return null;
}

async function waitTextureReady(tex: BaseTexture): Promise<void> {
  if (tex.isReady()) return;
  await new Promise<void>((resolve) => {
    const t = tex as BaseTexture & { onLoadObservable?: { addOnce(cb: () => void): void } };
    if (t.onLoadObservable) t.onLoadObservable.addOnce(() => resolve());
    else resolve();
  });
}

/** Reads the albedo texture of a mixed mesh once and keeps a 256² RGBA copy on the CPU. */
export async function prepareMixedMeshTexels(mesh: AbstractMesh): Promise<void> {
  const mat = mesh.material;
  if (mat) rememberAuthoredAlpha(mat);
  if (!mat || texelCache.has(mat)) return;
  texelCache.set(mat, null);
  const tex = albedoTextureOf(mat);
  if (!tex) return;
  try {
    await waitTextureReady(tex);
    const size = tex.getSize();
    const pixels = await tex.readPixels();
    if (!pixels || size.width <= 0 || size.height <= 0) return;
    const src = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    const isFloat = src.length >= size.width * size.height * 16;
    if (isFloat) return;
    const out = new Uint8Array(TEXEL_CACHE_SIZE * TEXEL_CACHE_SIZE * 4);
    for (let y = 0; y < TEXEL_CACHE_SIZE; y++) {
      const sy = Math.min(size.height - 1, Math.floor(((y + 0.5) / TEXEL_CACHE_SIZE) * size.height));
      for (let x = 0; x < TEXEL_CACHE_SIZE; x++) {
        const sx = Math.min(size.width - 1, Math.floor(((x + 0.5) / TEXEL_CACHE_SIZE) * size.width));
        const si = (sy * size.width + sx) * 4;
        const di = (y * TEXEL_CACHE_SIZE + x) * 4;
        out[di] = src[si];
        out[di + 1] = src[si + 1];
        out[di + 2] = src[si + 2];
        out[di + 3] = src[si + 3];
      }
    }
    texelCache.set(mat, { w: TEXEL_CACHE_SIZE, h: TEXEL_CACHE_SIZE, data: out });
  } catch (err) {
    console.warn('[meshClassifier] texel read failed for mixed mesh', mesh.name, err);
  }
}

/**
 * Reads the alpha channel of a potentially sheer/alpha-cutout clothing mesh once into a compact 256² CPU map.
 * Allows bullet raycasts & cloth-soak decals to pass cleanly through transparent/sheer garment pixels.
 */
export async function prepareClothingAlphaTexels(mesh: AbstractMesh): Promise<void> {
  const mat = mesh.material;
  if (mat) rememberAuthoredAlpha(mat);
  if (!mat || clothingAlphaCache.has(mat)) return;
  clothingAlphaCache.set(mat, null);

  const opTex = opacityTextureOf(mat);
  const albTex = albedoTextureOf(mat);
  const pbrTransparent =
    mat instanceof PBRMaterial &&
    mat.transparencyMode !== null &&
    mat.transparencyMode !== PBRMaterial.PBRMATERIAL_OPAQUE;
  const hasAlphaSource =
    Boolean(opTex) ||
    Boolean(albTex && (albTex.hasAlpha || pbrTransparent || mat.needAlphaBlending() || mat.needAlphaTesting()));
  if (!hasAlphaSource) return;

  const tex = opTex ?? albTex;
  if (!tex) return;
  try {
    await waitTextureReady(tex);
    const size = tex.getSize();
    const pixels = await tex.readPixels();
    if (!pixels || size.width <= 0 || size.height <= 0) return;
    const src = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    const isFloat = src.length >= size.width * size.height * 16;
    if (isFloat) return;

    const useLuma = Boolean(opTex && opTex.getAlphaFromRGB);
    const alpha = new Uint8Array(TEXEL_CACHE_SIZE * TEXEL_CACHE_SIZE);
    for (let y = 0; y < TEXEL_CACHE_SIZE; y++) {
      const sy = Math.min(size.height - 1, Math.floor(((y + 0.5) / TEXEL_CACHE_SIZE) * size.height));
      for (let x = 0; x < TEXEL_CACHE_SIZE; x++) {
        const sx = Math.min(size.width - 1, Math.floor(((x + 0.5) / TEXEL_CACHE_SIZE) * size.width));
        const si = (sy * size.width + sx) * 4;
        alpha[y * TEXEL_CACHE_SIZE + x] = useLuma ? src[si] : src[si + 3];
      }
    }
    clothingAlphaCache.set(mat, { w: TEXEL_CACHE_SIZE, h: TEXEL_CACHE_SIZE, alpha });
  } catch (err) {
    console.warn('[meshClassifier] alpha texel read failed for clothing mesh', mesh.name, err);
  }
}

/** Returns effective opacity [0..1] at a picked mesh UV (material alpha * cached texture alpha). */
export function sampleMeshHitAlpha(pick: PickingInfo | null | undefined): number {
  const mesh = pick?.pickedMesh;
  if (!pick || !mesh) return 0;
  const mat = mesh.material;
  if (!mat) return 1;
  const authored = authoredAlpha.get(mat) ?? mat.alpha;
  const baseAlpha = Number.isFinite(authored) ? Math.max(0, Math.min(1, authored)) : 1;

  const alphaEntry = clothingAlphaCache.get(mat);
  if (alphaEntry) {
    const uv = pick.getTextureCoordinates();
    if (uv) {
      const u = uv.x - Math.floor(uv.x);
      const v = uv.y - Math.floor(uv.y);
      const x = Math.min(alphaEntry.w - 1, Math.floor(u * alphaEntry.w));
      const y = Math.min(alphaEntry.h - 1, Math.floor(v * alphaEntry.h));
      return baseAlpha * (alphaEntry.alpha[y * alphaEntry.w + x] / 255);
    }
  }

  const mixedEntry = texelCache.get(mat);
  if (mixedEntry) {
    const uv = pick.getTextureCoordinates();
    if (uv) {
      const u = uv.x - Math.floor(uv.x);
      const v = uv.y - Math.floor(uv.y);
      const x = Math.min(mixedEntry.w - 1, Math.floor(u * mixedEntry.w));
      const y = Math.min(mixedEntry.h - 1, Math.floor(v * mixedEntry.h));
      return baseAlpha * (mixedEntry.data[(y * mixedEntry.w + x) * 4 + 3] / 255);
    }
  }

  return baseAlpha;
}

/** True when a garment pick strikes opaque cloth (sheer / transparent pixels < threshold pass through). */
export function isOpaqueGarmentHit(pick: PickingInfo | null | undefined, threshold = 0.5): boolean {
  if (!pick || !pick.hit || !pick.pickedMesh) return false;
  return sampleMeshHitAlpha(pick) >= threshold;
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
 * Non-mixed flesh meshes → true. Mixed meshes → opaque + texel skin-tone test at the hit UV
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
  const i = (y * cache.w + x) * 4;
  if (cache.data[i + 3] < 128) return false;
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
