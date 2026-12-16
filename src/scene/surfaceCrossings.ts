import { AbstractMesh, Matrix, Ray, Scene, Vector3, VertexBuffer } from '@babylonjs/core';
import { LOOSE_ACCESSORY_NAME_RE } from './decalWorldSize';

/**
 * Shared body surface-crossing solver (ballistics exit + slash cut depth).
 *
 * A straight line through the character crosses every outer shell surface it meets; walking those crossings from
 * the inside out using each surface's normal sense (+1 leaves a volume, -1 enters one) finds where the contiguous
 * body segment that was entered ends, so a bullet / blade never "jumps" an open-air gap onto a limb, the other leg,
 * or a loose garment behind it.
 */

export interface ShellMeta {
  isCharacterMesh?: boolean;
  isCharacterBody?: boolean;
  meshClass?: string;
  category?: string;
  userHidden?: boolean;
  isBloodVisual?: boolean;
  isWoundDecal?: boolean;
  isOrgan?: boolean;
  isSkeleton?: boolean;
  organId?: string;
}

/** Outer character shell (clothing / mixed / flesh, no hair/eyes) - identical to the stab garment-shell rule */
export function isOuterShellMesh(m: AbstractMesh): boolean {
  if (!m.isEnabled() || !m.isVisible || m.getTotalVertices() <= 0) return false;
  const meta = (m.metadata ?? {}) as ShellMeta;
  if (!meta.isCharacterMesh || meta.userHidden || meta.isBloodVisual || meta.isWoundDecal) return false;
  if (meta.category === 'hair' || /hair|eye/i.test(m.name)) return false;
  return meta.meshClass === 'clothing' || meta.meshClass === 'mixed' || meta.meshClass === 'flesh';
}

/**
 * Exit-solver shell: solid outer body meshes (`isCharacterBody`) AND clothing-only garment shells
 * (`isOuterShellMesh`, same rule as the Qingxiao / Zhezhi garment-shell entry). Strictly excludes hair, loose
 * accessories, VFX, internal organs and bones.
 */
export function isExitShellMesh(m: AbstractMesh): boolean {
  if (!m.isEnabled() || !m.isVisible || m.getTotalVertices() <= 0) return false;
  const meta = (m.metadata ?? {}) as ShellMeta;
  if (meta.isOrgan || meta.isSkeleton || meta.organId || meta.isBloodVisual || meta.isWoundDecal || meta.userHidden) {
    return false;
  }
  if (meta.category === 'hair' || meta.category === 'accessory' || LOOSE_ACCESSORY_NAME_RE.test(m.name)) return false;
  return Boolean(meta.isCharacterBody) || isOuterShellMesh(m);
}

/** One shell crossing on a line, as consumed by `walkContiguousExit` (d in scene units along the unit direction). */
export interface ExitCrossing {
  readonly d: number;
  readonly point: Vector3;
  readonly normal: Vector3 | null;
  /** +1 leaves a volume, -1 enters one, 0 = orientation unknown (degenerate normal) */
  readonly sense: number;
  /** Clothing-class mesh (crossed together with the skin it hugs at the exit) */
  readonly isGarment: boolean;
}

/**
 * Merges crossings of the same surface (forward/reverse picks, coincident skin + hugging garment) that lie closer
 * than `eps` along the line, preferring the one with a known orientation. `mergeOppositeSense` = false keeps an
 * entering and a leaving face that are closer than `eps` apart (a thin double-sided cloth sheet = enter + leave).
 * `sorted` must be sorted by `d`.
 */
export function dedupeExitCrossings<T extends ExitCrossing>(sorted: readonly T[], eps: number, mergeOppositeSense: boolean): T[] {
  const xs: T[] = [];
  for (const c of sorted) {
    const prev = xs[xs.length - 1];
    if (prev && c.d - prev.d < eps && (mergeOppositeSense || prev.sense === c.sense || prev.sense === 0 || c.sense === 0)) {
      if (prev.sense === 0 && c.sense !== 0) xs[xs.length - 1] = c;
      continue;
    }
    xs.push(c);
  }
  return xs;
}

/**
 * Walks crossings from INSIDE the entered volume (`startDepth` 1, ballistics: crossings start past the entry) or from
 * just OUTSIDE the entry face (`startDepth` 0, the entry face itself is the first crossing) and returns the index of
 * the exit crossing of that contiguous volume, or -1 when the shells are not closed along the line (caller applies
 * its own fallback). A leaving face met at depth 0 is an exit too (the line starts on the inside of a shell).
 * A surface whose normal faces along the travel leaves a volume, one facing against it enters one; the first
 * crossing that brings depth to 0 is the exit. Inconsistent normals (nested / flipped shells): the first leaving
 * surface followed by an open-air gap. A clothing layer hugging the exit (<= `garmentHug`) is crossed with it.
 * Crossings past `maxD` are ignored. `canBridge(i)` (optional) is asked when crossing `i` closes the segment and more
 * crossings follow: returning true walks on (an outer layer / overlapping-shell sliver is not the end of the segment).
 * Without it every closing crossing is an exit (ballistics).
 */
export function walkContiguousExit(
  xs: readonly ExitCrossing[],
  maxD: number,
  garmentHug: number,
  canBridge?: (closingIdx: number) => boolean,
  startDepth = 1
): number {
  let depth = startDepth;
  let exitIdx = -1;
  for (let i = 0; i < xs.length; i++) {
    const c = xs[i];
    if (c.d > maxD) break;
    // Unknown orientation: alternate by parity (inside -> leave, outside -> enter)
    const sense = c.sense !== 0 ? c.sense : depth > 0 ? 1 : -1;
    if (sense > 0) {
      depth = Math.max(0, depth - 1);
      if (depth === 0) {
        const next = xs[i + 1];
        if (canBridge && next && next.d <= maxD && canBridge(i)) continue;
        exitIdx = i;
        break;
      }
    } else {
      depth++;
    }
  }

  // Inconsistent normals (nested / flipped shells): first leaving surface followed by an open-air gap
  if (exitIdx < 0) {
    for (let i = 0; i < xs.length && xs[i].d <= maxD; i++) {
      if (xs[i].sense < 0) continue;
      const next = xs[i + 1];
      if (!next || next.d > maxD || (next.sense < 0 && next.d - xs[i].d > garmentHug)) {
        exitIdx = i;
        break;
      }
    }
  }
  if (exitIdx < 0) return -1;

  // A clothing layer hugging the exit skin is pierced together with it (dress back over flesh back)
  let exitD = xs[exitIdx].d;
  for (let j = exitIdx + 1; j < xs.length; j++) {
    const c = xs[j];
    if (c.d - exitD > garmentHug) break;
    if (c.isGarment && c.sense >= 0) {
      exitIdx = j;
      exitD = c.d;
    }
  }
  return exitIdx;
}

/**
 * One triangle crossing of a world line `origin + d * dir` (d in scene units, measured along the unit `dir`).
 * `sense` = +1 when the surface normal points along `dir` (the line LEAVES a volume there), -1 when it points
 * against it (the line ENTERS a volume), 0 when the normal is missing / grazing.
 */
export interface SurfaceCrossing {
  readonly d: number;
  readonly point: Vector3;
  readonly normal: Vector3 | null;
  readonly sense: -1 | 0 | 1;
  readonly mesh: AbstractMesh;
}

/** Grazing threshold for `sense` (|n·dir| below this = orientation unknown) */
const SENSE_EPS = 0.04;
/** Same-mesh hits closer than this along the line are one crossing (shared triangle edges / seams) */
const SAME_MESH_DEDUP = 0.0004;

/**
 * Collects EVERY triangle crossing of the given meshes on the segment `[0, length]` of the line — unlike
 * `scene.multiPickWithRay`, which keeps only the nearest hit per mesh (so a limb and the torso behind it, being one
 * mesh, used to report only one of their surfaces). Uses Babylon's own picking pipeline (`mesh.intersects` with
 * sub-mesh / octree culling) and harvests every triangle hit through the triangle predicate, so the geometry,
 * world matrices and pose are identical to the regular picks used everywhere else.
 * Normals are vertex-interpolated world normals (same convention as `PickingInfo.getNormal(true, true)`).
 */
export function collectSurfaceCrossings(
  scene: Scene,
  origin: Vector3,
  dir: Vector3,
  length: number,
  meshPredicate: (m: AbstractMesh) => boolean
): SurfaceCrossing[] {
  const out: SurfaceCrossing[] = [];
  if (!(length > 0)) return out;
  const dirN = dir.clone().normalize();
  if (!Number.isFinite(dirN.x + dirN.y + dirN.z) || dirN.lengthSquared() < 0.5) return out;
  const worldRay = new Ray(origin.clone(), dirN, length);
  const inv = new Matrix();
  const normalMatrix = new Matrix();
  const tmpMatrix = new Matrix();

  for (const mesh of scene.meshes) {
    if (mesh.isDisposed() || !meshPredicate(mesh)) continue;
    if (mesh.hasThinInstances) continue;
    const world = mesh.computeWorldMatrix(false);
    world.invertToRef(inv);
    const localRay = Ray.Transform(worldRay, inv);
    const normals = mesh.isVerticesDataPresent(VertexBuffer.NormalKind) ? mesh.getVerticesData(VertexBuffer.NormalKind) : null;
    if (mesh.nonUniformScaling) {
      // Inverse-transpose (same as `PickingInfo.getNormal` for non-uniformly scaled meshes)
      tmpMatrix.copyFrom(world);
      tmpMatrix.setTranslationFromFloats(0, 0, 0);
      tmpMatrix.invert();
      tmpMatrix.transposeToRef(normalMatrix);
    } else {
      normalMatrix.copyFrom(world);
    }
    const meshHits: SurfaceCrossing[] = [];

    mesh.intersects(
      localRay,
      false,
      (p0, p1, p2, ray, i0, i1, i2) => {
        const info = ray.intersectsTriangle(p0, p1, p2);
        if (!info || !(info.distance >= 0)) return false;
        // Babylon barycentric convention: attr = a0 * bu + a1 * bv + a2 * (1 - bu - bv)
        const bu = info.bu ?? 0;
        const bv = info.bv ?? 0;
        const bw = 1 - bu - bv;
        const local = ray.origin.add(ray.direction.scale(info.distance));
        const point = Vector3.TransformCoordinates(local, world);
        const d = Vector3.Dot(point.subtract(origin), dirN);
        if (!(d >= 0) || d > length) return false;

        let normal: Vector3 | null = null;
        if (normals) {
          const nl = new Vector3(
            normals[i0 * 3] * bu + normals[i1 * 3] * bv + normals[i2 * 3] * bw,
            normals[i0 * 3 + 1] * bu + normals[i1 * 3 + 1] * bv + normals[i2 * 3 + 1] * bw,
            normals[i0 * 3 + 2] * bu + normals[i1 * 3 + 2] * bv + normals[i2 * 3 + 2] * bw
          );
          const nw = Vector3.TransformNormal(nl, normalMatrix);
          const len = nw.length();
          if (len > 1e-8) normal = nw.scaleInPlace(1 / len);
        }
        const nd = normal ? Vector3.Dot(normal, dirN) : 0;
        meshHits.push({ d, point, normal, sense: nd > SENSE_EPS ? 1 : nd < -SENSE_EPS ? -1 : 0, mesh });
        // Never let Babylon keep a "nearest" result: every triangle is harvested here
        return false;
      },
      false,
      world
    );

    meshHits.sort((a, b) => a.d - b.d);
    for (const h of meshHits) {
      const prev = out.length > 0 ? out[out.length - 1] : null;
      if (prev && prev.mesh === mesh && h.d - prev.d < SAME_MESH_DEDUP) {
        if (prev.sense === 0 && h.sense !== 0) out[out.length - 1] = h;
        continue;
      }
      out.push(h);
    }
  }
  out.sort((a, b) => a.d - b.d);
  return out;
}
