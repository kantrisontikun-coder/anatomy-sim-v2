import {
  AbstractMesh,
  BaseTexture,
  Color3,
  Color4,
  GPUParticleSystem,
  Light,
  Material,
  Matrix,
  Mesh,
  ParticleSystem,
  Scene,
  StandardMaterial,
  PBRMaterial,
  TransformNode,
  Vector3,
  VertexBuffer,
} from '@babylonjs/core';
import type { EnvironmentQualityMode } from '../types';
import type { ProceduralPbrSet } from './proceduralPbr';

/**
 * Shared scene-building kit for environment presets:
 * - `EnvTracker`: every mesh/material/texture/light/particle system goes through it, so `disposeAll()` on a scene
 *   switch releases everything, and every mesh is forced non-pickable / non-colliding (raycast safety).
 * - Thin-instance helpers with per-instance color, floor-overlay rules, particle GPU->CPU fallback, hour windows.
 */

export function seededRand(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Ring radius sampled with uniform area density between rMin and rMax. */
export function ringRadius(rng: () => number, rMin: number, rMax: number): number {
  return Math.sqrt(rMin * rMin + rng() * (rMax * rMax - rMin * rMin));
}

export type EnvParticleSystem = ParticleSystem | GPUParticleSystem;

interface TrackMeshOptions {
  /** Freeze the world matrix once the preset finished building (never moves afterwards). */
  readonly static?: boolean;
  readonly receiveShadows?: boolean;
}

export class EnvTracker {
  private readonly meshes: AbstractMesh[] = [];
  private readonly statics: AbstractMesh[] = [];
  private readonly materials: Material[] = [];
  private readonly textures: BaseTexture[] = [];
  private readonly lights: Light[] = [];
  private readonly particleSystems: EnvParticleSystem[] = [];
  private readonly disposers: Array<() => void> = [];
  private disposed = false;

  constructor(
    readonly scene: Scene,
    readonly root: TransformNode
  ) {}

  mesh<T extends AbstractMesh>(m: T, opts: TrackMeshOptions = {}): T {
    if (!m.parent) m.parent = this.root;
    m.isPickable = false;
    m.checkCollisions = false;
    m.receiveShadows = !!opts.receiveShadows;
    this.meshes.push(m);
    if (opts.static) this.statics.push(m);
    return m;
  }

  material<T extends Material>(m: T): T {
    this.materials.push(m);
    return m;
  }

  texture<T extends BaseTexture>(t: T): T {
    this.textures.push(t);
    return t;
  }

  pbr(set: ProceduralPbrSet): ProceduralPbrSet {
    this.disposers.push(() => set.dispose());
    return set;
  }

  light<T extends Light>(l: T): T {
    if (!l.parent) l.parent = this.root;
    this.lights.push(l);
    return l;
  }

  particles<T extends EnvParticleSystem>(p: T): T {
    this.particleSystems.push(p);
    return p;
  }

  onDispose(fn: () => void): void {
    this.disposers.push(fn);
  }

  /** Freezes world matrices of static meshes. Call once, after all positions/parents are final. */
  freezeStatics(): void {
    for (const m of this.statics) {
      if (m.isDisposed()) continue;
      m.computeWorldMatrix(true);
      m.freezeWorldMatrix();
      m.doNotSyncBoundingInfo = true;
    }
  }

  allMeshes(): readonly AbstractMesh[] {
    return this.meshes;
  }

  disposeAll(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const p of this.particleSystems) {
      p.stop();
      p.dispose(false);
    }
    for (const l of this.lights) l.dispose();
    for (const m of this.meshes) {
      if (!m.isDisposed()) m.dispose(false, false);
    }
    for (const m of this.materials) m.dispose(false, false);
    for (const t of this.textures) t.dispose();
    for (const fn of this.disposers) fn();
    this.particleSystems.length = 0;
    this.lights.length = 0;
    this.meshes.length = 0;
    this.statics.length = 0;
    this.materials.length = 0;
    this.textures.length = 0;
    this.disposers.length = 0;
  }
}

// ---------------------------------------------------------------------------
// Thin instances
// ---------------------------------------------------------------------------

export interface ThinInstanceSpec {
  readonly matrix: Matrix;
  readonly color?: Color3 | Color4;
}

/** Uploads matrices (+ optional per-instance color) as static thin-instance buffers. */
export function setThinInstances(mesh: Mesh, specs: readonly ThinInstanceSpec[], withColor = false): void {
  const matrices = new Float32Array(Math.max(1, specs.length) * 16);
  const colors = withColor ? new Float32Array(Math.max(1, specs.length) * 4) : null;
  specs.forEach((s, i) => {
    s.matrix.copyToArray(matrices, i * 16);
    if (colors) {
      const c = s.color ?? new Color3(1, 1, 1);
      colors[i * 4] = c.r;
      colors[i * 4 + 1] = c.g;
      colors[i * 4 + 2] = c.b;
      colors[i * 4 + 3] = c instanceof Color4 ? c.a : 1;
    }
  });
  if (specs.length === 0) {
    // Keep the master invisible when nothing is placed
    Matrix.Scaling(0, 0, 0).copyToArray(matrices, 0);
  }
  mesh.thinInstanceSetBuffer('matrix', matrices, 16, true);
  if (colors) {
    mesh.thinInstanceSetBuffer('color', colors, 4, true);
  }
  mesh.alwaysSelectAsActiveMesh = true;
}

/** Compose an instance matrix from scale, yaw and small tilt angles (radians). */
export function composeInstance(
  scale: Vector3 | number,
  yaw: number,
  tiltX: number,
  tiltZ: number,
  position: Vector3
): Matrix {
  const s = typeof scale === 'number' ? new Vector3(scale, scale, scale) : scale;
  // Row-vector order (v * M): scale -> yaw -> lean (X then Z) -> translate, so the lean direction ignores yaw.
  // A +tiltX leans the top toward +Z, a +tiltZ leans it toward -X.
  return Matrix.Scaling(s.x, s.y, s.z)
    .multiply(Matrix.RotationY(yaw))
    .multiply(Matrix.RotationX(tiltX))
    .multiply(Matrix.RotationZ(tiltZ))
    .multiply(Matrix.Translation(position.x, position.y, position.z));
}

/**
 * World-space planar UVs (u = x / tile, v = z / tile) for unrotated XZ ground pieces, so adjacent ground meshes
 * (dry sand / wet sand / transition strips) share one texture object and tile seamlessly across their seams.
 */
export function applyPlanarWorldUVs(mesh: Mesh, tile: number): void {
  const pos = mesh.getVerticesData(VertexBuffer.PositionKind);
  if (!pos) return;
  const uvs = new Float32Array((pos.length / 3) * 2);
  for (let i = 0, j = 0; i < pos.length; i += 3, j += 2) {
    uvs[j] = (pos[i] + mesh.position.x) / tile;
    uvs[j + 1] = (pos[i + 2] + mesh.position.z) / tile;
  }
  mesh.setVerticesData(VertexBuffer.UVKind, uvs, false);
}

/**
 * Box-projected world UVs for axis-aligned architecture (unrotated meshes): side faces get
 * (horizontal / tileU + offsetU, y / tileV + offsetV) so window grids keep real-world size on any box size;
 * up/down faces collapse to `capUv` (a single plain texel, e.g. roof membrane color).
 */
export function applyBoxProjectedUVs(
  mesh: Mesh,
  tileU: number,
  tileV: number,
  offsetU = 0,
  offsetV = 0,
  capUv: readonly [number, number] = [0.002, 0.002]
): void {
  const pos = mesh.getVerticesData(VertexBuffer.PositionKind);
  const nrm = mesh.getVerticesData(VertexBuffer.NormalKind);
  if (!pos || !nrm) return;
  const uvs = new Float32Array((pos.length / 3) * 2);
  const ox = mesh.position.x;
  const oy = mesh.position.y;
  const oz = mesh.position.z;
  for (let i = 0, j = 0; i < pos.length; i += 3, j += 2) {
    const ax = Math.abs(nrm[i]);
    const ay = Math.abs(nrm[i + 1]);
    const az = Math.abs(nrm[i + 2]);
    const x = pos[i] + ox;
    const y = pos[i + 1] + oy;
    const z = pos[i + 2] + oz;
    if (ay >= ax && ay >= az) {
      uvs[j] = capUv[0];
      uvs[j + 1] = capUv[1];
    } else {
      const horiz = ax >= az ? z : x;
      uvs[j] = horiz / tileU + offsetU;
      uvs[j + 1] = y / tileV + offsetV;
    }
  }
  mesh.setVerticesData(VertexBuffer.UVKind, uvs, false);
}

// ---------------------------------------------------------------------------
// Floor overlays (raycast-safe, Z-fight-safe, never hides gameplay blood/decals)
// ---------------------------------------------------------------------------

/**
 * Floor overlays live at Y = 0.008..0.015 (mobile depth precision), never write depth and render first in the
 * transparent queue (`alphaIndex = 0`) so the ground blood pool (Y = 0.002, default alphaIndex) still draws on top.
 */
export function markFloorOverlay(mesh: AbstractMesh, y: number, material?: Material | null): void {
  mesh.position.y = Math.min(0.015, Math.max(0.008, y));
  mesh.alphaIndex = 0;
  mesh.isPickable = false;
  mesh.checkCollisions = false;
  const mat = material ?? mesh.material;
  if (mat instanceof StandardMaterial || mat instanceof PBRMaterial) {
    mat.disableDepthWrite = true;
  }
}

// ---------------------------------------------------------------------------
// Particles (GPU when supported on High, CPU otherwise / on failure)
// ---------------------------------------------------------------------------

export function createEnvParticles(
  name: string,
  capacity: number,
  scene: Scene,
  quality: EnvironmentQualityMode
): EnvParticleSystem {
  if (quality === 'high' && GPUParticleSystem.IsSupported) {
    try {
      const gpu = new GPUParticleSystem(name, { capacity }, scene);
      gpu.activeParticleCount = capacity;
      return gpu;
    } catch {
      // Fall through to CPU particles (e.g. WebGL1 / missing transform feedback on older iPad Safari)
    }
  }
  return new ParticleSystem(name, capacity, scene);
}

// ---------------------------------------------------------------------------
// 0-24h helpers
// ---------------------------------------------------------------------------

/**
 * Smooth 0..1 weight for a clock window [start, end) that may wrap midnight (e.g. 18 -> 6).
 * `feather` hours of linear-smoothed ramp on each edge, centered on the boundary.
 */
export function hourWindow(hour: number, start: number, end: number, feather = 0.75): number {
  const h = ((hour % 24) + 24) % 24;
  const len = (((end - start) % 24) + 24) % 24;
  const rel = (((h - start) % 24) + 24) % 24; // hours since window start
  const half = feather * 0.5;
  let w: number;
  if (rel <= len) {
    w = Math.min(rel + half, len - rel + half) / Math.max(1e-4, feather);
  } else {
    const after = rel - len; // hours since window end
    const before = 24 - rel; // hours until window start
    w = Math.max(half - after, half - before) / Math.max(1e-4, feather);
  }
  const t = Math.min(1, Math.max(0, w));
  return t * t * (3 - 2 * t);
}

export function scaledColor(base: Color3, k: number): Color3 {
  return new Color3(base.r * k, base.g * k, base.b * k);
}
