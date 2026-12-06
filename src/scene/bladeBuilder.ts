import {
  AbstractMesh,
  Color3,
  Matrix,
  Mesh,
  MeshBuilder,
  Quaternion,
  Scene,
  StandardMaterial,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import type { BladeEdgeType, BladePreset } from './bladePresets';
import { type BladeBasis, CM_TO_WORLD, isFiniteVector3 } from './stabEngine';
import {
  classifyWoundDepthTier,
  disposeWoundMeshSafely,
  getCachedStabWoundMaterial,
} from './woundMaterials';

export const STAB_CHANNEL_RENDERING_GROUP = 1;

/**
 * Safely disposes a stab mesh and its non-cached material without destroying
 * shared cached PBR materials or DynamicTexture instances.
 */
export function disposeStabMeshSafely(mesh: AbstractMesh | null | undefined): void {
  disposeWoundMeshSafely(mesh);
}

const _scratchNegWidth = new Vector3();
const _scratchRotMat = Matrix.Identity();
const _scratchBladeWidthWorld = new Vector3();
const _scratchSlitAxis = new Vector3();
const _scratchCuttingAxis = new Vector3();
const _scratchNorm = new Vector3();
const _scratchBaseMat = Matrix.Identity();
const _scratchBaseX = new Vector3();
const _scratchBaseY = new Vector3();
const _scratchPlaneY = new Vector3();

/**
 * Aligns a TransformNode in the canonical HD blade coordinate frame so local (0,0,0) sits at `originWorld`:
 * - local +X = basis.thicknessAxis (blade flat normal)
 * - local +Y = -basis.widthAxis (blade width / spine; cutting edge is -Y -> +basis.widthAxis)
 * - local +Z = basis.forward (penetration axis hilt -> tip)
 * Determinant is strictly +1 (proper rotation) with zero per-frame allocations.
 */
export function alignNodeToBladeBasis(
  node: TransformNode,
  originWorld: Vector3,
  basis: BladeBasis
): void {
  if (!isFiniteVector3(originWorld)) return;
  node.position.copyFrom(originWorld);
  _scratchNegWidth.set(-basis.widthAxis.x, -basis.widthAxis.y, -basis.widthAxis.z);
  Matrix.FromXYZAxesToRef(basis.thicknessAxis, _scratchNegWidth, basis.forward, _scratchRotMat);
  if (!node.rotationQuaternion) {
    node.rotationQuaternion = new Quaternion();
  }
  Quaternion.FromRotationMatrixToRef(_scratchRotMat, node.rotationQuaternion);
}

function tagNonPickable(mesh: AbstractMesh, isWoundDecal = false): void {
  mesh.isPickable = false;
  mesh.metadata = isWoundDecal ? { isStabVisual: true, isWoundDecal: true } : { isStabVisual: true };
}

/**
 * Computes the exact Babylon.js `MeshBuilder.CreateDecal` roll angle around `surfaceNormal`
 * so the projected decal's local +X (+U texture axis, long axis of the wound slit) aligns
 * with `cuttingEdgeTangent` (`dot === +1.0` for all normals and roll angles).
 */
export function computeDecalAngleForSlit(surfaceNormal: Vector3, cuttingEdgeTangent: Vector3): number {
  const yaw = -Math.atan2(surfaceNormal.z, surfaceNormal.x) - Math.PI / 2;
  const len = Math.sqrt(surfaceNormal.x * surfaceNormal.x + surfaceNormal.z * surfaceNormal.z);
  const pitch = Math.atan2(surfaceNormal.y, len);
  Matrix.RotationYawPitchRollToRef(yaw, pitch, 0, _scratchBaseMat);
  Vector3.TransformNormalToRef(Vector3.Right(), _scratchBaseMat, _scratchBaseX);
  Vector3.TransformNormalToRef(Vector3.Up(), _scratchBaseMat, _scratchBaseY);
  const px = Vector3.Dot(cuttingEdgeTangent, _scratchBaseX);
  const py = Vector3.Dot(cuttingEdgeTangent, _scratchBaseY);
  return Math.atan2(py, px);
}

/**
 * Blade-entry decal frame shared by every stab decal layer (wound slit, bruise, soaked cloth stain):
 * projects the blade's ACTUAL world-space +Y (blade-width axis) onto the surface tangent plane and returns
 * the CreateDecal roll angle that puts the slit's +U axis on the cutting edge.
 */
export function computeStabSlitDecalFrame(
  worldNormal: Vector3,
  basis: BladeBasis,
  bladeWorldMatrix?: Matrix
): { norm: Vector3; cuttingAxis: Vector3; angle: number } {
  _scratchNorm.copyFrom(worldNormal).normalize();
  const norm = _scratchNorm.clone();

  // Compute blade's ACTUAL world-space +Y (blade-width axis: spine direction, -Y is cutting edge)
  if (bladeWorldMatrix) {
    Vector3.TransformNormalToRef(Vector3.Up(), bladeWorldMatrix, _scratchBladeWidthWorld);
  } else {
    _scratchBladeWidthWorld.set(-basis.widthAxis.x, -basis.widthAxis.y, -basis.widthAxis.z);
  }

  // Project bladeWidthWorld onto the surface tangent plane: slitAxis = normalize(w - n * dot(w, n))
  const dotWN = Vector3.Dot(_scratchBladeWidthWorld, norm);
  _scratchSlitAxis.set(
    _scratchBladeWidthWorld.x - norm.x * dotWN,
    _scratchBladeWidthWorld.y - norm.y * dotWN,
    _scratchBladeWidthWorld.z - norm.z * dotWN
  );
  if (_scratchSlitAxis.lengthSquared() < 1e-6) {
    // Rare degenerate case: blade width axis nearly parallel to surface normal -> orthogonal fallback
    const refUp = Math.abs(Vector3.Dot(norm, Vector3.Up())) > 0.95 ? Vector3.Right() : Vector3.Up();
    Vector3.CrossToRef(refUp, norm, _scratchSlitAxis);
  }
  _scratchSlitAxis.normalize();

  // Wound texture places sharp cutting-edge apex at +U and blunt/serrated spine at -U.
  // Since canonical blade +Y points toward spine and -Y toward cutting edge, +U aligns with -slitAxis.
  const cuttingAxis = new Vector3(-_scratchSlitAxis.x, -_scratchSlitAxis.y, -_scratchSlitAxis.z);
  return { norm, cuttingAxis, angle: computeDecalAngleForSlit(norm, cuttingAxis) };
}

/** Shallow CreateDecal projection depth (world m): wraps gentle body curvature without back-face bleed. */
export function shallowDecalDepth(extentWorld: number): number {
  return Math.max(0.006, Math.min(0.012, extentWorld * 0.42));
}

export interface WoundDecalOptions {
  readonly scene: Scene;
  readonly sourceMesh: AbstractMesh;
  readonly position: Vector3;
  readonly worldNormal: Vector3;
  readonly basis: BladeBasis;
  /** Actual world matrix of the blade at impact (preferred source of world-space +Y blade-width axis) */
  readonly bladeWorldMatrix?: Matrix;
  readonly slitWidthCm: number;
  readonly depthCm?: number;
  readonly hasBoneHit?: boolean;
  readonly hasOrganHit?: boolean;
  readonly edgeType: BladeEdgeType;
  readonly hiltBruise: boolean;
  readonly isExit: boolean;
  readonly name: string;
  readonly zOffset?: number;
  /** Blade spine thickness (cm): scales the narrow slit gape */
  readonly bladeThicknessCm?: number;
}

/**
 * Projects a skin-conforming wound decal oriented directly from the blade's ACTUAL world-space +Y
 * (blade-width) vector projected onto the skin tangent plane.
 * IMPORTANT: Because Babylon.js CreateDecal vertices sit in source-mesh/world-origin space (NOT centered
 * at `position`), NEVER animate `decal.scaling` during Slow-Mo — reveal strictly via `isVisible` + `visibility`.
 */
export function createWoundDecalMesh(opts: WoundDecalOptions): Mesh | null {
  const {
    scene,
    sourceMesh,
    position,
    worldNormal,
    basis,
    bladeWorldMatrix,
    slitWidthCm,
    depthCm = 3.0,
    hasBoneHit = false,
    hasOrganHit = false,
    edgeType,
    hiltBruise,
    isExit,
    name,
  } = opts;

  if (!isFiniteVector3(position) || !isFiniteVector3(worldNormal) || worldNormal.lengthSquared() < 1e-6) {
    return null;
  }

  const { norm, cuttingAxis, angle } = computeStabSlitDecalFrame(worldNormal, basis, bladeWorldMatrix);
  _scratchCuttingAxis.copyFrom(cuttingAxis);

  const { tier, cue } = classifyWoundDepthTier(depthCm, hasBoneHit, hasOrganHit);
  const tierExtentBoost = tier === 'superficial' ? 0.86 : tier === 'moderate' ? 1.04 : 1.18;

  // Slit decal is sized to the blade only (the painted slit spans 80% of the extent -> slit length ~ blade width);
  // the subcutaneous bruise is its own skin-only layer (stabDecalLayers.ts)
  const baseExtentWorld = Math.max(
    0.012,
    slitWidthCm * CM_TO_WORLD * (isExit ? 1.32 : 1.24) * (0.92 + 0.08 * tierExtentBoost)
  );
  const gape = Math.round(Math.max(0.6, Math.min(1.6, (opts.bladeThicknessCm ?? 0.6) / 0.6)) * 5) / 5;
  // Shallow projection depth + cullBackFaces: no bleed through to the opposite side of slim limbs/waists
  const decalSize = new Vector3(baseExtentWorld, baseExtentWorld, shallowDecalDepth(baseExtentWorld));

  let decal: Mesh | null = null;
  const tryProjectFrontOnly = (): Mesh | null => {
    try {
      sourceMesh.computeWorldMatrix(true);
      const m = MeshBuilder.CreateDecal(name, sourceMesh, {
        position: position.clone(),
        normal: norm,
        size: decalSize,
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
      if (!Number.isFinite(centerDist) || centerDist > Math.max(0.026, baseExtentWorld * 0.8)) {
        m.dispose(false, true);
        return null;
      }
      return m;
    } catch {
      return null;
    }
  };

  decal = tryProjectFrontOnly();

  // Tangent-aligned surface plane fallback built directly from (cuttingEdgeAxis, surfaceNormal)
  if (!decal) {
    const plane = MeshBuilder.CreatePlane(name, { size: baseExtentWorld }, scene);
    plane.position.copyFrom(position.add(norm.scale(0.0012)));
    Vector3.CrossToRef(norm, _scratchCuttingAxis, _scratchPlaneY);
    _scratchPlaneY.normalize();
    Matrix.FromXYZAxesToRef(_scratchCuttingAxis, _scratchPlaneY, norm, _scratchRotMat);
    plane.rotationQuaternion = Quaternion.FromRotationMatrix(_scratchRotMat);
    decal = plane;
  }

  decal.material = getCachedStabWoundMaterial(scene, {
    edgeType,
    tier,
    cue,
    hiltBruise,
    isExit,
    gape,
  });
  decal.renderingGroupId = 0;
  decal.scaling.set(1, 1, 1);
  tagNonPickable(decal, true);
  return decal;
}

export interface BuiltBladeAssembly {
  readonly root: TransformNode;
  readonly meshes: Mesh[];
  readonly applyBloodStain: (intensity01: number, depthRatio01?: number) => void;
  readonly setVisible: (visible: boolean) => void;
  readonly dispose: () => void;
}

/**
 * Transform-only anchor for stab trajectory & wound decal alignment (`weapon_katana.glb`
 * renders the real 3D katana via WeaponModelController; zero procedural blade meshes are built).
 */
export function buildBladeAssembly(
  scene: Scene,
  _preset: BladePreset,
  _ghost: boolean,
  namePrefix: string
): BuiltBladeAssembly {
  const root = new TransformNode(`${namePrefix}_root`, scene);
  return {
    root,
    meshes: [],
    applyBloodStain: () => {},
    setVisible: () => {},
    dispose: () => {
      if (!root.isDisposed()) {
        root.dispose(false, false);
      }
    },
  };
}

/**
 * Builds the X-Ray internal wound channel:
 * - Thin cylinder for `ice_pick` (round shaft)
 * - Tapered flat wedge (`ExtrudeShapeCustom`) aligned to canonical blade frame (±Y width, ±X thickness, +Z depth)
 * Never builds a thick ballistic tube. Assigned dedicated `renderingGroupId` with proper alpha.
 */
export function buildWoundChannelMesh(
  scene: Scene,
  preset: BladePreset,
  entryPoint: Vector3,
  basis: BladeBasis,
  channelLengthCm: number,
  xrayEnabled: boolean,
  name: string
): Mesh | null {
  const lenWorld = Math.max(0.004, channelLengthCm * CM_TO_WORLD);
  if (!isFiniteVector3(entryPoint) || !Number.isFinite(lenWorld)) {
    return null;
  }

  let channelMesh: Mesh;

  if (preset.edgeType === 'round') {
    const r = Math.max(0.0018, preset.maxWidthCm * 0.5 * CM_TO_WORLD);
    channelMesh = MeshBuilder.CreateCylinder(
      name,
      { height: lenWorld, diameterTop: r * 1.2, diameterBottom: r * 2.1, tessellation: 12 },
      scene
    );
    // Bake local cylinder along +Z from z=0 to z=+lenWorld so alignNodeToBladeBasis works identically
    channelMesh.bakeTransformIntoVertices(
      Matrix.RotationX(Math.PI / 2).multiply(Matrix.Translation(0, 0, lenWorld * 0.5))
    );
  } else {
    const halfW = Math.max(0.004, preset.maxWidthCm * 0.5 * CM_TO_WORLD);
    const halfT = Math.max(0.0012, preset.thicknessCm * 0.55 * CM_TO_WORLD);

    // Sharp flat blade wedge cross-section in canonical XY plane (wide along ±Y, thin along ±X)
    const shape: Vector3[] = [
      new Vector3(0, halfW, 0),
      new Vector3(halfT, 0, 0),
      new Vector3(0, -halfW, 0),
      new Vector3(-halfT, 0, 0),
      new Vector3(0, halfW, 0),
    ];

    const segs = 12;
    const path: Vector3[] = [];
    for (let i = 0; i <= segs; i++) {
      path.push(new Vector3(0, 0, (i / segs) * lenWorld));
    }

    // Taper smoothly from entry slit width at z=0 down to sharp tip point at z=lenWorld
    const depthRatio = Math.min(1, channelLengthCm / Math.max(0.1, preset.bladeLengthCm));
    const entryScale = Math.max(0.3, Math.min(1, depthRatio / Math.max(0.2, preset.taperRatio)));

    channelMesh = MeshBuilder.ExtrudeShapeCustom(
      name,
      {
        shape,
        path,
        scaleFunction: (i: number) => {
          const u = i / segs; // 0 = entry skin, 1 = deepest tip
          const remaining = 1 - u;
          return Math.max(0.05, entryScale * Math.pow(remaining, 0.62));
        },
        rotationFunction: () => 0,
        cap: Mesh.CAP_ALL,
        sideOrientation: Mesh.DOUBLESIDE,
      },
      scene
    );
  }

  const mat = new StandardMaterial(`mat_${name}`, scene);
  mat.diffuseColor = new Color3(0.86, 0.08, 0.16);
  mat.emissiveColor = new Color3(0.68, 0.04, 0.10);
  mat.specularColor = new Color3(0.4, 0.15, 0.18);
  mat.alpha = xrayEnabled ? 0.72 : 0.0;
  mat.backFaceCulling = false;
  mat.needDepthPrePass = false;

  channelMesh.material = mat;
  channelMesh.renderingGroupId = STAB_CHANNEL_RENDERING_GROUP;
  channelMesh.isVisible = xrayEnabled;
  tagNonPickable(channelMesh);
  alignNodeToBladeBasis(channelMesh, entryPoint, basis);

  return channelMesh;
}
