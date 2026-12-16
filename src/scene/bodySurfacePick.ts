import { AbstractMesh, PickingInfo, Ray, Scene, Vector3 } from '@babylonjs/core';
import { isOpaqueGarmentHit, pickFirstFlesh } from './meshClassifier';
import type { BuiltOrgansRig } from './organBuilder';

/**
 * Outer body surface picking shared by slash arc sampling and the stab aim fallback.
 *
 * Fully skinned characters (Chisa, Cantarella) expose flesh everywhere, but some GLBs model whole regions only as a
 * garment: Qingxiao's collar / torso (`Up`) and legs (`Down Sock`) have no skin underneath, and Zhezhi paints its
 * dress / stockings / collar as garment texels of mixed skin + garment body meshes. A flesh-only pick finds nothing
 * there, or the inside of the far (back) wall behind the anatomy.
 */

interface SurfaceMeta {
  isCharacterMesh?: boolean;
  isCharacterBody?: boolean;
  meshClass?: string;
  category?: string;
  surfaceType?: string;
  userHidden?: boolean;
  isSlashVisual?: boolean;
  isStabVisual?: boolean;
  isBloodVisual?: boolean;
  isWoundDecal?: boolean;
  isOrgan?: boolean;
  isSkeleton?: boolean;
  organId?: string;
}

/**
 * Body-layer garment shell: garment texels of the character's own body meshes (`mixed` atlases) and clothing meshes
 * the loader filed under the BODY layer (Qingxiao `Up` / `Down Sock` / `Down Pants` / `Down Shoe`, Chisa `Down_Nail`).
 * Loose layers (dresses, sheer sleeves, ribbons: category `clothing`), accessories, hair and cosmetic hulls are not.
 */
export function isBodyLayerShellMesh(mesh: AbstractMesh): boolean {
  if (!mesh.isEnabled() || !mesh.isVisible || mesh.getTotalVertices() <= 0) return false;
  const meta = mesh.metadata as SurfaceMeta | null;
  if (!meta || !meta.isCharacterMesh || meta.userHidden) return false;
  if (meta.isSlashVisual || meta.isStabVisual || meta.isBloodVisual || meta.isWoundDecal) return false;
  if (meta.category === 'hair' || meta.surfaceType === 'hair' || /hair|eye/i.test(mesh.name)) return false;
  if (meta.isCharacterBody) return mesh.isPickable;
  return meta.meshClass === 'clothing' && meta.category === 'body' && meta.surfaceType !== 'accessory';
}

function isAnatomyMesh(mesh: AbstractMesh, organSet: ReadonlySet<AbstractMesh>): boolean {
  if (!mesh.isEnabled() || mesh.getTotalVertices() <= 0) return false;
  if (organSet.has(mesh)) return true;
  const meta = (mesh.metadata ?? {}) as SurfaceMeta;
  return Boolean(meta.isOrgan || meta.isSkeleton || meta.organId);
}

/** True when a pick hit a surface whose outward normal points along the ray (the inside of a far wall). */
function isExitFacingHit(hit: PickingInfo, rayDir: Vector3): boolean {
  const n = hit.getNormal(true);
  return Boolean(
    n && Number.isFinite(n.x) && Number.isFinite(n.y) && Number.isFinite(n.z) && n.lengthSquared() > 1e-8 && Vector3.Dot(n, rayDir) > 0.05
  );
}

function isValidHit(h: PickingInfo | null | undefined): h is PickingInfo {
  const p = h?.pickedPoint;
  return Boolean(h && h.hit && h.pickedMesh && p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z) && h.distance > 0);
}

/**
 * Outer body surface along `ray`:
 * 1. The first FLESH hit (per `fleshPredicate`) when it is the front surface (no anatomy in front of it) - unchanged
 *    for fully skinned characters.
 * 2. Otherwise the nearest body-layer shell (opaque texels only) in front of the first flesh / anatomy hit.
 * 3. A flesh hit behind a body-atlas garment texel, or seen from inside (exit-facing) behind a garment mesh, is a far
 *    wall / lining: the shell wins.
 */
export function pickOuterBodySurface(
  scene: Scene,
  ray: Ray,
  fleshPredicate: (m: AbstractMesh) => boolean,
  organsRig: BuiltOrgansRig | null
): PickingInfo | null {
  const dir = ray.direction.clone().normalize();
  const flesh = pickFirstFlesh(scene, ray, fleshPredicate);
  const organSet = new Set<AbstractMesh>();
  if (organsRig) {
    for (const list of Object.values(organsRig.organMeshes)) {
      for (const m of list) if (m && !m.isDisposed()) organSet.add(m);
    }
  }
  let anatomyDist = Infinity;
  for (const h of scene.multiPickWithRay(ray, (m) => isAnatomyMesh(m, organSet)) ?? []) {
    if (h.hit && Number.isFinite(h.distance) && h.distance > 0) anatomyDist = Math.min(anatomyDist, h.distance);
  }
  const fleshDist = isValidHit(flesh) ? flesh.distance : Infinity;
  const limit = Math.min(fleshDist, anatomyDist);
  let shell: PickingInfo | null = null;
  for (const h of scene.multiPickWithRay(ray, isBodyLayerShellMesh) ?? []) {
    if (!isValidHit(h) || h.distance >= limit - 0.002) continue;
    // Sheer / cut-out texels of a body atlas are see-through, not a surface
    if ((h.pickedMesh!.metadata as SurfaceMeta | null)?.isCharacterBody && !isOpaqueGarmentHit(h)) continue;
    if (!shell || h.distance < shell.distance) shell = h;
  }
  if (flesh && fleshDist <= anatomyDist) {
    if (!shell || fleshDist - shell.distance < 0.005) return flesh;
    // A garment texel of the body mesh itself in front of the flesh texel IS the outer body surface (the dress /
    // stockings are painted on the body surface; the flesh texel behind is a far wall or a lining).
    const shellIsBodyAtlas = Boolean((shell.pickedMesh?.metadata as SurfaceMeta | null)?.isCharacterBody);
    // Separate garment meshes: flesh stays the front surface unless it is a far wall seen from inside
    if (!shellIsBodyAtlas && !isExitFacingHit(flesh, dir)) return flesh;
    return shell;
  }
  return shell ?? (isValidHit(flesh) ? flesh : null);
}
