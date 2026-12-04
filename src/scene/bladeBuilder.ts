import {
  AbstractMesh,
  Color3,
  Matrix,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  Quaternion,
  Scene,
  StandardMaterial,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import {
  buildHDWeaponMesh,
  disposeHDWeaponMesh,
  type HDWeaponArchetype,
  setWeaponBloodStain,
} from '../hdWeaponMeshes';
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
function computeDecalAngleForSlit(surfaceNormal: Vector3, cuttingEdgeTangent: Vector3): number {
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

  _scratchNorm.copyFrom(worldNormal).normalize();
  const norm = _scratchNorm.clone();

  // Compute blade's ACTUAL world-space +Y (blade-width axis: spine direction, -Y is cutting edge)
  if (bladeWorldMatrix) {
    Vector3.TransformNormalToRef(Vector3.Up(), bladeWorldMatrix, _scratchBladeWidthWorld);
  } else {
    _scratchBladeWidthWorld.set(-basis.widthAxis.x, -basis.widthAxis.y, -basis.widthAxis.z);
  }

  // Project bladeWidthWorld onto the skin tangent plane: slitAxis = normalize(w - n * dot(w, n))
  const dotWN = Vector3.Dot(_scratchBladeWidthWorld, norm);
  _scratchSlitAxis.set(
    _scratchBladeWidthWorld.x - norm.x * dotWN,
    _scratchBladeWidthWorld.y - norm.y * dotWN,
    _scratchBladeWidthWorld.z - norm.z * dotWN
  );
  if (_scratchSlitAxis.lengthSquared() < 1e-6) {
    // Rare degenerate case: blade width axis nearly parallel to skin normal -> orthogonal fallback
    const refUp = Math.abs(Vector3.Dot(norm, Vector3.Up())) > 0.95 ? Vector3.Right() : Vector3.Up();
    Vector3.CrossToRef(refUp, norm, _scratchSlitAxis);
  }
  _scratchSlitAxis.normalize();

  // Wound texture places sharp cutting-edge apex at +U and blunt/serrated spine at -U.
  // Since canonical blade +Y points toward spine and -Y toward cutting edge, +U aligns with -slitAxis.
  _scratchCuttingAxis.set(-_scratchSlitAxis.x, -_scratchSlitAxis.y, -_scratchSlitAxis.z);
  const angle = computeDecalAngleForSlit(norm, _scratchCuttingAxis);

  const { tier, cue } = classifyWoundDepthTier(depthCm, hasBoneHit, hasOrganHit);
  const tierExtentBoost = tier === 'superficial' ? 0.86 : tier === 'moderate' ? 1.04 : 1.18;

  // Size decal slightly wider than blade guard/tsuba when hiltBruise is true so purple bruise stays visible around guard
  const baseExtentWorld = Math.max(
    hiltBruise && !isExit ? 0.048 : isExit ? 0.024 : 0.019,
    slitWidthCm * CM_TO_WORLD * (hiltBruise && !isExit ? 2.65 : isExit ? 1.9 : 1.75) * tierExtentBoost
  );
  // Thin 1.8 cm projection depth prevents back-bleed on slim waists while wrapping cleanly around curves
  const decalSize = new Vector3(baseExtentWorld, baseExtentWorld, 0.018);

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
 * Generates high-detail 3D blade + guard + hilt geometry via `hdWeaponMeshes.ts`.
 * STRICT CANONICAL LOCAL FRAME (calibrated to organBuilder.ts 1 unit = 1 m = 100 cm):
 * - z = 0 is the guard / ricasso (base of the blade — handles never clip inside body)
 * - +Z: penetration axis (blade spans strictly [0, +bladeLength], handle spans [-handleLength, 0])
 * - +Y: blade width axis (spine +Y, cutting edge -Y, long axis of wound slit)
 * - +X: blade thickness normal (blade flats)
 * All created meshes are strictly non-pickable (`isPickable = false`).
 */
export function buildBladeAssembly(
  scene: Scene,
  preset: BladePreset,
  ghost: boolean,
  namePrefix: string
): BuiltBladeAssembly {
  const root = new TransformNode(`${namePrefix}_root`, scene);
  const hdRoot = buildHDWeaponMesh(
    preset.id as HDWeaponArchetype,
    scene,
    preset.bladeLengthCm,
    CM_TO_WORLD
  );
  // Keep canonical HD coordinate frame untouched (+Z tip, ±Y width, ±X thickness)
  hdRoot.parent = root;

  const bladeLen = preset.bladeLengthCm * CM_TO_WORLD;
  const maxW = preset.maxWidthCm * CM_TO_WORLD;

  const meshes: Mesh[] = [];
  const accentMeshes: Mesh[] = [];
  let accentMat: StandardMaterial | null = null;
  const seenPbrMats = new Set<PBRMaterial>();

  const childMeshes = hdRoot.getChildMeshes(false);
  for (const child of childMeshes) {
    if (!(child instanceof Mesh)) continue;
    child.isPickable = false;
    child.renderingGroupId = 0;
    const prevMeta =
      typeof child.metadata === 'object' && child.metadata !== null
        ? (child.metadata as Record<string, unknown>)
        : {};
    child.metadata = { ...prevMeta, isStabVisual: true };

    const isBloodOverlay = child.name.endsWith('_blood_coat');
    if (!isBloodOverlay) {
      meshes.push(child);
    }

    if (ghost && !isBloodOverlay && child.material instanceof PBRMaterial) {
      if (!seenPbrMats.has(child.material)) {
        seenPbrMats.add(child.material);
        const isMetallic = (child.material.metallic ?? 0) >= 0.35;
        child.material.alpha = isMetallic ? 0.80 : 0.85;
        child.material.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
        child.material.needDepthPrePass = true;
        child.material.environmentIntensity = Math.max(child.material.environmentIntensity, 1.35);
      }
    }
  }

  // Crisp semi-transparent preview: thin crimson-red cutting-edge highlight + tip dot (never solid glowing cyan)
  if (ghost) {
    accentMat = new StandardMaterial(`${namePrefix}_mat_edge_accent`, scene);
    accentMat.diffuseColor = new Color3(0.95, 0.14, 0.22);
    accentMat.emissiveColor = new Color3(0.90, 0.10, 0.18);
    accentMat.specularColor = new Color3(0.2, 0.05, 0.05);
    accentMat.alpha = 0.94;
    accentMat.disableLighting = true;

    const registerAccent = (m: Mesh): void => {
      m.material = accentMat;
      m.parent = root;
      m.renderingGroupId = 0;
      tagNonPickable(m);
      accentMeshes.push(m);
      meshes.push(m);
    };

    if (preset.edgeType === 'round') {
      const tipLen = Math.min(0.028, bladeLen * 0.22);
      const shaftLen = Math.max(0.02, bladeLen - tipLen);
      const radius = Math.max(0.0018, maxW * 0.5);
      const tipAccent = MeshBuilder.CreateCylinder(
        `${namePrefix}_tip_accent`,
        { height: tipLen * 0.95, diameterTop: 0.0006, diameterBottom: radius * 2.2, tessellation: 12 },
        scene
      );
      tipAccent.rotation.x = Math.PI / 2;
      tipAccent.position.z = shaftLen + tipLen * 0.52;
      registerAccent(tipAccent);
    } else {
      // Measure canonical ±Y blade width extents along z in root local space (-Y = cutting edge, +Y = spine/top edge)
      hdRoot.computeWorldMatrix(true);
      let bladeMaxY = maxW * 0.5;
      let bladeMinY = -maxW * 0.5;
      for (const m of meshes) {
        if (m.isDisposed()) continue;
        m.computeWorldMatrix(true);
        const bb = m.getBoundingInfo().boundingBox;
        if (bb.maximumWorld.z > 0.002) {
          bladeMaxY = Math.max(bladeMaxY, bb.maximumWorld.y);
          bladeMinY = Math.min(bladeMinY, bb.minimumWorld.y);
        }
      }

      const steps = preset.id === 'katana' ? 20 : 14;
      const taperSpan = Math.max(0.18, preset.taperRatio);
      const primaryEdgePath: Vector3[] = [];
      const secondaryEdgePath: Vector3[] = [];

      for (let i = 0; i <= steps; i++) {
        const u = i / steps; // 0 = tip (+bladeLen), 1 = guard (0)
        const z = (1 - u) * bladeLen;
        const taperU = Math.min(1, u / taperSpan);
        const widthScale = u === 0 ? 0.02 : 0.06 + 0.94 * Math.pow(taperU, 0.72);
        const soriOffset = preset.id === 'katana' ? 0.015 * Math.sin(u * Math.PI) : 0;
        const edgeY = bladeMinY * widthScale + soriOffset - 0.0008;
        primaryEdgePath.push(new Vector3(0, edgeY, z));

        if (preset.edgeType === 'double') {
          const secY = bladeMaxY * widthScale + soriOffset + 0.0008;
          secondaryEdgePath.push(new Vector3(0, secY, z));
        }
      }

      const edgeTube = MeshBuilder.CreateTube(
        `${namePrefix}_edge_accent`,
        { path: primaryEdgePath, radius: 0.001, tessellation: 6 },
        scene
      );
      registerAccent(edgeTube);

      if (secondaryEdgePath.length >= 2) {
        const edgeTube2 = MeshBuilder.CreateTube(
          `${namePrefix}_edge_accent_2`,
          { path: secondaryEdgePath, radius: 0.001, tessellation: 6 },
          scene
        );
        registerAccent(edgeTube2);
      }

      const tipGlow = MeshBuilder.CreateSphere(
        `${namePrefix}_tip_accent`,
        { diameter: 0.0044, segments: 8 },
        scene
      );
      tipGlow.position.set(0, 0, bladeLen);
      registerAccent(tipGlow);
    }
  }

  let disposed = false;

  const applyBloodStain = (intensity01: number, depthRatio01 = 0.85): void => {
    if (ghost || disposed || hdRoot.isDisposed()) return;
    const clampedIntensity = Math.max(0, Math.min(1, Number.isFinite(intensity01) ? intensity01 : 0));
    const clampedDepth = Math.max(0.08, Math.min(1, Number.isFinite(depthRatio01) ? depthRatio01 : 0.85));
    setWeaponBloodStain(hdRoot, clampedDepth, clampedIntensity);
  };

  const setVisible = (visible: boolean): void => {
    if (disposed) return;
    if (!hdRoot.isDisposed()) {
      hdRoot.setEnabled(visible);
    }
    for (const m of accentMeshes) {
      if (!m.isDisposed()) {
        m.setEnabled(visible);
      }
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const m of accentMeshes) {
      if (!m.isDisposed()) {
        m.material = null;
        m.dispose(false, false);
      }
    }
    accentMeshes.length = 0;
    if (accentMat) {
      accentMat.dispose(false, false);
      accentMat = null;
    }
    if (!hdRoot.isDisposed()) {
      disposeHDWeaponMesh(hdRoot);
    }
    meshes.length = 0;
    if (!root.isDisposed()) {
      root.dispose(false, false);
    }
  };

  return { root, meshes, applyBloodStain, setVisible, dispose };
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
