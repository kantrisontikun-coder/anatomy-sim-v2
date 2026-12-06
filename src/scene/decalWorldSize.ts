import { AbstractMesh, Mesh, Vector3, VertexBuffer } from '@babylonjs/core';

/**
 * Shared helpers for bullet-wound decals:
 * - `isValidBodyHitMesh`: the ONLY meshes a bullet entry/exit raycast or decal projection may land on.
 * - `measureDecalFootprintRadius` / `normalizeDecalScaleFactor`: keep decal footprints in true world units
 *   whatever the hit sub-mesh's world scale / skinning, so skin and garment decals match the requested size.
 */

/** Loose accessories / VFX that must never receive a hit marker or decal (hair, ribbons, straps, jewelry, ...) */
export const LOOSE_ACCESSORY_NAME_RE =
  /hair|eye|lash|brow|belt|strap|ribbon|pendant|tassel|chain|necklace|earring|jewel|ornament|accessor|tie_|sash|vfx|_fx|fx_|particle|decal|blood/i;

interface BodyHitMeta {
  isCharacterBody?: boolean;
  userHidden?: boolean;
  isBloodVisual?: boolean;
  isWoundDecal?: boolean;
  isCutCap?: boolean;
  category?: string;
}

/** True for loose accessories / hair by metadata category or mesh name. */
export function isLooseAccessoryMesh(m: AbstractMesh): boolean {
  const meta = (m.metadata ?? {}) as BodyHitMeta;
  return meta.category === 'hair' || meta.category === 'accessory' || LOOSE_ACCESSORY_NAME_RE.test(m.name);
}

/**
 * Valid character body surface for bullet raycasts & wound decals: enabled, visible, real geometry,
 * `isCharacterBody`, never user-hidden, never blood/decal/cut-cap visuals, never hair/accessories.
 */
export function isValidBodyHitMesh(m: AbstractMesh): boolean {
  if (!m.isEnabled() || !m.isVisible || m.getTotalVertices() <= 0) return false;
  const meta = (m.metadata ?? {}) as BodyHitMeta;
  if (!meta.isCharacterBody) return false;
  if (meta.userHidden || meta.isBloodVisual || meta.isWoundDecal || meta.isCutCap) return false;
  return !isLooseAccessoryMesh(m);
}

const _p = new Vector3();
const _d = new Vector3();

/**
 * Largest world-space distance of any decal vertex from `center`, measured inside the plane orthogonal to
 * `normal` (depth/curvature excluded, so it is independent of the projection box depth and decal roll).
 * Returns 0 when the decal has no vertices.
 */
export function measureDecalFootprintRadius(decal: Mesh, center: Vector3, normal: Vector3): number {
  const pos = decal.getVerticesData(VertexBuffer.PositionKind);
  if (!pos || pos.length < 3) return 0;
  decal.computeWorldMatrix(true);
  const wm = decal.getWorldMatrix();
  const n = normal;
  let maxR2 = 0;
  for (let i = 0; i < pos.length; i += 3) {
    _p.set(pos[i], pos[i + 1], pos[i + 2]);
    Vector3.TransformCoordinatesToRef(_p, wm, _p);
    _p.subtractToRef(center, _d);
    const along = Vector3.Dot(_d, n);
    const x = _d.x - n.x * along;
    const y = _d.y - n.y * along;
    const z = _d.z - n.z * along;
    const r2 = x * x + y * y + z * z;
    if (r2 > maxR2) maxR2 = r2;
  }
  return Math.sqrt(maxR2);
}

/**
 * Size correction factor so a projected decal's world footprint matches the requested `width x height`.
 * Returns 1 when within tolerance. Overshoot (decal larger than requested, e.g. a scaled sub-mesh) is always
 * corrected; undershoot only when the WHOLE footprint shrank (all corners missing), capped at 1.5x growth,
 * since partial clipping at a mesh edge is legitimate.
 */
export function normalizeDecalScaleFactor(measuredRadius: number, width: number, height: number): number {
  const expected = 0.5 * Math.hypot(width, height);
  if (!(measuredRadius > 1e-6) || !(expected > 1e-6)) return 1;
  const ratio = measuredRadius / expected;
  if (ratio > 1.18) return 1 / ratio;
  if (ratio < 0.62) return Math.min(1.5, 1 / ratio);
  return 1;
}
