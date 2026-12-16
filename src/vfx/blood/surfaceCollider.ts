import { AbstractMesh, BoundingBox, Ray, Scene, Vector3 } from '@babylonjs/core';
import type { BloodSurfaceHit, ImpactSurfaceKind } from './types';

interface CachedColliderMesh {
  readonly mesh: AbstractMesh;
  readonly kind: ImpactSurfaceKind;
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

const EXCLUDED_ENV_TOKENS = [
  'sky',
  'cloud',
  'sun',
  'moon',
  'star',
  'aurora',
  'fog',
  'mist',
  'dust',
  'pollen',
  'petal',
  'beam',
  'shaft',
  'glow',
  'overlay',
  'shadow',
  'komorebi',
  'water',
  'ocean',
  'foam',
  'paint',
  'inlay',
  'proj',
  'blood',
  'decal',
  'wound',
  'xray',
  'particle',
  'vfx_',
];

const FLOOR_ONLY_TOKENS = ['ground', 'floor', 'road', 'sand', 'lake', 'plaza', 'courtyard', 'sidewalk'];

const EXCLUDED_CHAR_TOKENS = [
  'outline',
  'collider',
  'blood',
  'wound',
  'decal',
  'organ_',
  'skeleton_',
  'rib_',
  'spine_',
  'pelvis_',
  'skull_',
  'heart',
  'lung',
  'liver',
  'stomach',
  'kidney',
  'intestine',
  'spleen',
  'aorta',
  'trachea',
  'brain',
  'eye',
  'lash',
  'brow',
  'vfx_',
];

/**
 * Fast spatial collision detector for airborne blood droplets:
 * 1. Analytical O(1) floor plane check (`y <= 0.002`)
 * 2. Cached solid environment walls/pillars/props from `env_root_node` with broadphase AABB filter
 * 3. Character outer meshes with broadphase AABB filter & strict per-frame raycast budget
 */
export class BloodSurfaceCollider {
  private readonly scene: Scene;
  private readonly envColliders: CachedColliderMesh[] = [];
  private readonly charMeshes: AbstractMesh[] = [];
  private envDirty = true;
  private raysUsedThisFrame = 0;
  private maxRaysPerFrame = 48;

  private readonly scratchRay = new Ray(Vector3.Zero(), Vector3.Forward(), 1);
  private readonly scratchDir = Vector3.Zero();
  private readonly scratchHitNormal = Vector3.Zero();
  private readonly scratchUp = new Vector3(0, 1, 0);

  constructor(scene: Scene) {
    this.scene = scene;
  }

  setMaxRaysPerFrame(maxRays: number): void {
    this.maxRaysPerFrame = Math.max(8, maxRays);
  }

  beginFrame(): void {
    this.raysUsedThisFrame = 0;
    if (this.envDirty) {
      this.rebuildEnvironmentCache();
    }
  }

  markEnvironmentDirty(): void {
    this.envDirty = true;
  }

  bindCharacterMeshes(meshes: readonly AbstractMesh[]): void {
    this.charMeshes.length = 0;
    for (let i = 0; i < meshes.length; i++) {
      const m = meshes[i];
      if (!m || m.isDisposed() || m.getTotalVertices() === 0) continue;
      const lower = m.name.toLowerCase();
      let skip = false;
      for (let t = 0; t < EXCLUDED_CHAR_TOKENS.length; t++) {
        if (lower.includes(EXCLUDED_CHAR_TOKENS[t])) {
          skip = true;
          break;
        }
      }
      if (!skip) {
        this.charMeshes.push(m);
      }
    }
  }

  /** Re-indexes solid environment walls, pillars, and props under `env_root_node`. */
  rebuildEnvironmentCache(): void {
    this.envColliders.length = 0;
    this.envDirty = false;

    const envRoot = this.scene.getTransformNodeByName('env_root_node');
    if (!envRoot) return;

    const children = envRoot.getChildMeshes(false);
    for (let i = 0; i < children.length; i++) {
      const m = children[i];
      if (!m || m.isDisposed() || !m.isEnabled() || !m.isVisible) continue;
      if (m.getTotalVertices() === 0) continue;
      const lower = m.name.toLowerCase();

      let skip = false;
      for (let t = 0; t < EXCLUDED_ENV_TOKENS.length; t++) {
        if (lower.includes(EXCLUDED_ENV_TOKENS[t])) {
          skip = true;
          break;
        }
      }
      if (skip) continue;

      // Skip pure flat floor meshes (handled analytically at y = 0 with O(1) speed)
      let isFloorName = false;
      for (let t = 0; t < FLOOR_ONLY_TOKENS.length; t++) {
        if (lower.includes(FLOOR_ONLY_TOKENS[t])) {
          isFloorName = true;
          break;
        }
      }

      m.computeWorldMatrix(true);
      m.refreshBoundingInfo({});
      const bb: BoundingBox = m.getBoundingInfo().boundingBox;
      const min = bb.minimumWorld;
      const max = bb.maximumWorld;
      const spanX = max.x - min.x;
      const spanY = max.y - min.y;
      const spanZ = max.z - min.z;

      // Ignore huge distant sky/ground shells (> 24m) or ultra-flat floor sheets
      if (isFloorName && spanY < 0.12) continue;
      if (spanX > 26 && spanZ > 26 && spanY < 0.5) continue;
      if (max.y < 0.04 || min.y > 4.5) continue;

      // Only cache colliders within 11m horizontally of arena center (where blood can realistically reach)
      const closestX = Math.max(min.x, Math.min(0, max.x));
      const closestZ = Math.max(min.z, Math.min(0, max.z));
      if (closestX * closestX + closestZ * closestZ > 11 * 11) continue;

      const kind: ImpactSurfaceKind = spanY >= 1.2 ? 'wall' : 'prop';
      this.envColliders.push({
        mesh: m,
        kind,
        minX: min.x - 0.04,
        minY: min.y - 0.04,
        minZ: min.z - 0.04,
        maxX: max.x + 0.04,
        maxY: max.y + 0.04,
        maxZ: max.z + 0.04,
      });
    }
  }

  /**
   * Tests droplet segment `[prevPos -> nextPos]` against:
   * 1) Analytical floor plane `y = 0`
   * 2) Nearby solid environment walls/pillars/props
   * 3) Optional character surface (skipped for young droplets still leaving their own wound)
   */
  testSegment(
    prevPos: Vector3,
    nextPos: Vector3,
    allowCharacterHit: boolean,
    outHitPoint: Vector3,
    outHitNormal: Vector3
  ): BloodSurfaceHit | null {
    // 1. Check solid environment walls/pillars/props first (only if segment overlaps any AABB & budget allows)
    const segMinX = Math.min(prevPos.x, nextPos.x);
    const segMaxX = Math.max(prevPos.x, nextPos.x);
    const segMinY = Math.min(prevPos.y, nextPos.y);
    const segMaxY = Math.max(prevPos.y, nextPos.y);
    const segMinZ = Math.min(prevPos.z, nextPos.z);
    const segMaxZ = Math.max(prevPos.z, nextPos.z);

    this.scratchDir.copyFrom(nextPos).subtractInPlace(prevPos);
    const segLen = this.scratchDir.length();

    if (segLen > 1e-5 && this.raysUsedThisFrame < this.maxRaysPerFrame && this.envColliders.length > 0) {
      const invLen = 1 / segLen;
      this.scratchDir.scaleInPlace(invLen);

      for (let i = 0; i < this.envColliders.length; i++) {
        const c = this.envColliders[i];
        if (
          segMaxX < c.minX ||
          segMinX > c.maxX ||
          segMaxY < c.minY ||
          segMinY > c.maxY ||
          segMaxZ < c.minZ ||
          segMinZ > c.maxZ
        ) {
          continue;
        }
        if (c.mesh.isDisposed() || !c.mesh.isEnabled() || !c.mesh.isVisible) continue;

        this.raysUsedThisFrame++;
        this.scratchRay.origin.copyFrom(prevPos);
        this.scratchRay.direction.copyFrom(this.scratchDir);
        this.scratchRay.length = segLen + 0.015;

        const pick = this.scratchRay.intersectsMesh(c.mesh, false);
        if (pick.hit && pick.pickedPoint && pick.distance <= segLen + 0.015) {
          outHitPoint.copyFrom(pick.pickedPoint);
          const n = pick.getNormal(true, false);
          if (n && Number.isFinite(n.x)) {
            outHitNormal.copyFrom(n).normalize();
          } else {
            outHitNormal.copyFrom(this.scratchDir).scaleInPlace(-1);
          }
          // Ensure normal faces incoming droplet
          if (Vector3.Dot(outHitNormal, this.scratchDir) > 0) {
            outHitNormal.scaleInPlace(-1);
          }
          return {
            point: outHitPoint,
            normal: outHitNormal,
            kind: Math.abs(outHitNormal.y) > 0.78 ? 'floor' : c.kind,
            mesh: c.mesh,
          };
        }
        if (this.raysUsedThisFrame >= this.maxRaysPerFrame) break;
      }
    }

    // 2. Optional character self-spatter (only for mature droplets after escaping origin wound)
    if (
      allowCharacterHit &&
      segLen > 1e-5 &&
      this.raysUsedThisFrame < this.maxRaysPerFrame &&
      this.charMeshes.length > 0 &&
      segMaxY > 0.05 &&
      segMinY < 2.1 &&
      segMaxX > -0.7 &&
      segMinX < 0.7 &&
      segMaxZ > -0.6 &&
      segMinZ < 0.6
    ) {
      const invLen = 1 / segLen;
      this.scratchDir.copyFrom(nextPos).subtractInPlace(prevPos).scaleInPlace(invLen);
      this.scratchRay.origin.copyFrom(prevPos);
      this.scratchRay.direction.copyFrom(this.scratchDir);
      this.scratchRay.length = segLen + 0.01;

      for (let i = 0; i < this.charMeshes.length; i++) {
        const m = this.charMeshes[i];
        if (m.isDisposed() || !m.isEnabled() || !m.isVisible) continue;
        const bb = m.getBoundingInfo().boundingBox;
        const min = bb.minimumWorld;
        const max = bb.maximumWorld;
        if (
          segMaxX < min.x ||
          segMinX > max.x ||
          segMaxY < min.y ||
          segMinY > max.y ||
          segMaxZ < min.z ||
          segMinZ > max.z
        ) {
          continue;
        }
        this.raysUsedThisFrame++;
        const pick = this.scratchRay.intersectsMesh(m, false);
        if (pick.hit && pick.pickedPoint && pick.distance <= segLen + 0.01) {
          outHitPoint.copyFrom(pick.pickedPoint);
          const n = pick.getNormal(true, false);
          if (n && Number.isFinite(n.x)) {
            this.scratchHitNormal.copyFrom(n).normalize();
            outHitNormal.copyFrom(this.scratchHitNormal);
          } else {
            outHitNormal.copyFrom(this.scratchDir).scaleInPlace(-1);
          }
          if (Vector3.Dot(outHitNormal, this.scratchDir) > 0) {
            outHitNormal.scaleInPlace(-1);
          }
          return {
            point: outHitPoint,
            normal: outHitNormal,
            kind: 'character',
            mesh: m,
          };
        }
        if (this.raysUsedThisFrame >= this.maxRaysPerFrame) break;
      }
    }

    // 3. Analytical O(1) floor plane check (`y <= 0.002`)
    if (nextPos.y <= 0.002) {
      const denom = prevPos.y - nextPos.y;
      const t = denom > 1e-5 ? Math.max(0, Math.min(1, (prevPos.y - 0.002) / denom)) : 1;
      outHitPoint.set(
        prevPos.x + (nextPos.x - prevPos.x) * t,
        0.002,
        prevPos.z + (nextPos.z - prevPos.z) * t
      );
      outHitNormal.copyFrom(this.scratchUp);
      return {
        point: outHitPoint,
        normal: outHitNormal,
        kind: 'floor',
        mesh: null,
      };
    }

    return null;
  }

  getEnvironmentColliderCount(): number {
    return this.envColliders.length;
  }
}
