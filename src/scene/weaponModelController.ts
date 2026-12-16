import {
  AbstractMesh,
  Camera,
  Color3,
  Constants,
  Matrix,
  Mesh,
  MeshBuilder,
  PointLight,
  Quaternion,
  Scene,
  SceneLoader,
  StandardMaterial,
  type Material,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import '@babylonjs/loaders/glTF';
import { configureDracoSupport } from './characterLoader';
import type { BladeBasis } from './stabEngine';
import { attachBladeBloodCoat, BladeBloodCoatState } from './bladeBloodCoatPlugin';
import type { WeaponBladeEmissionState } from '../vfx/blood';
import type { WeaponId } from '../types';
import {
  FIREARMS,
  MELEE,
  MODERN_MARKERS,
  MODERN_SCALE_TOLERANCE,
  MODERN_WEAPON_ROTATION_OFFSET_DEG,
  findMeleeEntry,
  getFirearmEntry,
  setMeasuredBladeLength,
  type FirearmEntry,
  type FirearmHandling,
  type MeleeEntry,
  type WeaponModelSpec,
} from '../config/weaponsConfig';

export type WeaponSimMode = 'firearm' | 'stab' | 'slash';

export interface StabKatanaPose {
  readonly phase: 'aim' | 'windup' | 'thrust' | 'embedded' | 'withdraw' | 'replay';
  readonly entryPoint: Vector3;
  readonly basis: BladeBasis;
  readonly embedDepthWorld: number;
  readonly lateralJitterWorld?: number;
  readonly visible: boolean;
  /**
   * Wet blood coat length measured from the blade tip toward the guard (world m): the maximum flesh
   * penetration reached up to the current timeline t (pure f(t); clamped below the guard by the renderer).
   */
  readonly bloodCoatDepthWorld?: number;
  /** Blood coat opacity 0..1 (organ/vessel severity driven) */
  readonly bloodCoatIntensity?: number;
}

export interface SlashKatanaPose {
  readonly phase: 'preview' | 'lead' | 'cut' | 'follow' | 'replay';
  readonly contactPoint: Vector3;
  readonly cutDir: Vector3;
  readonly tangent: Vector3;
  readonly arcSwingAngleRad?: number;
  readonly lateralJitterWorld?: number;
  readonly visible: boolean;
}

export interface WeaponLoadStatus {
  readonly pistolLoaded: boolean;
  readonly katanaLoaded: boolean;
}

interface CalibratedWeaponRig {
  /** Model file this rig was loaded from (rigs are shared by weapons using the same GLB). */
  readonly file: string;
  /** Legacy GLB reference length for bounding-box normalization; null = real-metre modern model. */
  readonly legacyReferenceLengthM: number | null;
  /** Canonical-frame (pre-scale) BladeBase / BladeTip positions for modern blades. */
  readonly bladeBaseLocal: Vector3 | null;
  readonly bladeTipLocal: Vector3 | null;
  /** Modern GLB unit correction (1 = authored in real metres). */
  readonly unitScale: number;
  readonly animationGroups: { dispose(): void }[];
  readonly root: TransformNode;
  readonly animNode: TransformNode;
  readonly pivot: TransformNode;
  readonly gltfRoot: TransformNode;
  readonly mainMesh: AbstractMesh | null;
  readonly markerNode: TransformNode | null;
  readonly meshes: AbstractMesh[];
  readonly rawMaxSpan: number;
  readonly rawGripToTip: number;
  readonly calibratedBoreHeightLocal: number;
}

const REFERENCE_CHAR_HEIGHT_M = 1.65;
const DEG_TO_RAD = Math.PI / 180;

function modelsRootUrl(): string {
  const baseUrl = import.meta.env.BASE_URL.endsWith('/')
    ? import.meta.env.BASE_URL
    : `${import.meta.env.BASE_URL}/`;
  return `${baseUrl}models/`;
}

function disposeRig(rig: CalibratedWeaponRig): void {
  for (const g of rig.animationGroups) g.dispose();
  // Recursively disposes meshes, transform nodes, materials and textures of this GLB.
  if (!rig.root.isDisposed()) rig.root.dispose(false, true);
}
const SLASH_DRAW_ANGLE_RAD = (22 * Math.PI) / 180;

function isFiniteVec3(v: Vector3 | null | undefined): v is Vector3 {
  return (
    v !== null &&
    v !== undefined &&
    Number.isFinite(v.x) &&
    Number.isFinite(v.y) &&
    Number.isFinite(v.z)
  );
}

function clearMaterialClipPlanes(mat: unknown): void {
  if (!mat || typeof mat !== 'object') return;
  const clippable = mat as {
    clipPlane?: unknown;
    clipPlane2?: unknown;
    clipPlane3?: unknown;
    clipPlane4?: unknown;
    subMaterials?: unknown[];
  };
  clippable.clipPlane = null;
  clippable.clipPlane2 = null;
  clippable.clipPlane3 = null;
  clippable.clipPlane4 = null;
  if (Array.isArray(clippable.subMaterials)) {
    for (const sub of clippable.subMaterials) {
      clearMaterialClipPlanes(sub);
    }
  }
}

function applyWeaponIsolation(mesh: AbstractMesh): void {
  mesh.isPickable = false;
  mesh.receiveShadows = false;
  mesh.alwaysSelectAsActiveMesh = true;
  mesh.visibility = 1;
  const prevMeta =
    typeof mesh.metadata === 'object' && mesh.metadata !== null
      ? (mesh.metadata as Record<string, unknown>)
      : {};
  mesh.metadata = {
    ...prevMeta,
    isWeaponModel: true,
    isHDWeaponVisual: true,
    excludeFromXRay: true,
    excludeFromClipPlanes: true,
  };
  clearMaterialClipPlanes(mesh.material);
}

function tagWeaponMeshIsolated(mesh: AbstractMesh): void {
  applyWeaponIsolation(mesh);
  mesh.isVisible = true;
  mesh.setEnabled(true);
}

function findNodeByName(
  transformNodes: TransformNode[],
  meshes: AbstractMesh[],
  exactName: string,
  fallbackPattern: RegExp
): TransformNode | null {
  const exactTn = transformNodes.find((n) => n.name === exactName);
  if (exactTn) return exactTn;
  const exactMesh = meshes.find((m) => m.name === exactName);
  if (exactMesh) return exactMesh;

  const patTn = transformNodes.find((n) => fallbackPattern.test(n.name));
  if (patTn) return patTn;
  const patMesh = meshes.find((m) => fallbackPattern.test(m.name));
  if (patMesh) return patMesh;
  return null;
}

function orientNodeCanonicalZUpY(
  node: TransformNode,
  forwardZ: Vector3,
  upHint: Vector3,
  outRotMat: Matrix
): void {
  const zAxis = forwardZ.clone();
  if (zAxis.lengthSquared() < 1e-8) {
    zAxis.set(0, 0, 1);
  } else {
    zAxis.normalize();
  }

  let refUp = upHint;
  if (Math.abs(Vector3.Dot(zAxis, refUp)) > 0.96) {
    refUp = Math.abs(zAxis.y) > 0.9 ? Vector3.Right() : Vector3.Up();
  }

  const xAxis = Vector3.Cross(refUp, zAxis);
  if (xAxis.lengthSquared() < 1e-8) {
    xAxis.set(1, 0, 0);
  } else {
    xAxis.normalize();
  }

  const yAxis = Vector3.Cross(zAxis, xAxis).normalize();
  Matrix.FromXYZAxesToRef(xAxis, yAxis, zAxis, outRotMat);
  if (!node.rotationQuaternion) {
    node.rotationQuaternion = new Quaternion();
  }
  Quaternion.FromRotationMatrixToRef(outRotMat, node.rotationQuaternion);
}

/**
 * Manages the active 3D GLB weapon models declared in `config/weaponsConfig.ts`
 * (one firearm slot + one melee slot; previous models are disposed on switch):
 * - Modern GLBs: `MuzzlePoint` / `BladeBase` / `BladeTip` markers, +Y forward, real metres.
 * - Legacy GLBs (`weapon_pistol.glb`, `weapon_katana.glb`): auto-calibrated as before.
 * - Non-pickable & isolated from X-Ray fade and Sever clipPlanes.
 * - Dynamic orientation calibration from grip -> `muzzle_point` / `blade_tip`.
 * - Character-height proportional scaling (~1.65m reference -> 0.22m pistol, 1.0m katana).
 * - Smooth pistol aim tracking, recoil kickback + pitch-up, muzzle flash mesh & PointLight pulse.
 * - Katana stab thrust/retract/embed sync & slash cut-plane/sharp-edge swing sync.
 */
export class WeaponModelController {
  private readonly scene: Scene;
  private readonly subjectRig: TransformNode | null;
  private readonly containerRoot: TransformNode;

  private pistol: CalibratedWeaponRig | null = null;
  private katana: CalibratedWeaponRig | null = null;
  private pistolLoaded = false;
  private katanaLoaded = false;
  private disposed = false;

  // Active weapons (from config/weaponsConfig.ts) + async load guards
  private firearmEntry: FirearmEntry = FIREARMS[0];
  private meleeEntry: MeleeEntry = MELEE[MELEE.length - 1];
  private handling: FirearmHandling = FIREARMS[0].handling;
  private firearmLoadToken = 0;
  private meleeLoadToken = 0;

  private simulatorMode: WeaponSimMode = 'firearm';
  private gunVisible = false;
  private characterHeightM = REFERENCE_CHAR_HEIGHT_M;
  private pistolNormScale = 1;
  private katanaNormScale = 1;
  private pistolBoreHeightWorld = 0.03;
  private katanaGripToTipWorld = 1.0;
  private katanaMaxEmbedWorld = 0.68;

  // Pistol aiming, recoil & muzzle flash state
  private hoverAimTarget: Vector3 | null = null;
  private fireLockTarget: Vector3 | null = null;
  private fireLockTimer = 0;
  private currentPistolAimDir = new Vector3(0, 0, -1);
  private hasPistolAimDir = false;

  private recoilActive = false;
  private recoilTime = 0;
  private recoilDuration = 0.28;
  private recoilRollSign = 1;

  private muzzleFlashRoot: TransformNode;
  private muzzleFlashMat: StandardMaterial;
  private muzzleLight: PointLight;
  private flashTimer = 0;
  private flashDuration = 0.095;

  // Katana stab / slash pose overrides + idle sway
  private activeStabPose: StabKatanaPose | null = null;
  /** World-space wet blood coat painted into the melee blade's PBR materials across stab, slash, and idle */
  private readonly bladeBloodCoat = new BladeBloodCoatState();
  private persistentBladeCoatLength = 0;
  private persistentBladeCoatIntensity = 0;
  private readonly bladeEmissionTip = new Vector3();
  private readonly bladeEmissionFwd = new Vector3(0, 0, 1);
  private activeSlashPose: SlashKatanaPose | null = null;
  private idleClock = 0;

  // Scratch vectors / matrices to keep per-frame updates allocation-light
  private readonly scratchFwd = new Vector3();
  private readonly scratchRight = new Vector3();
  private readonly scratchUp = new Vector3();
  private readonly scratchAnchor = new Vector3();
  private readonly scratchBorePos = new Vector3();
  private readonly scratchDesiredDir = new Vector3();
  private readonly scratchRotMat = Matrix.Identity();
  private readonly scratchRigWorldEntry = new Vector3();
  private readonly scratchRigWorldFwd = new Vector3();
  private readonly scratchRigWorldWidth = new Vector3();
  private readonly scratchRigWorldThick = new Vector3();
  private readonly scratchNegWidth = new Vector3();
  private readonly scratchHiltPos = new Vector3();
  private readonly scratchSlashContact = new Vector3();
  private readonly scratchSlashCut = new Vector3();
  private readonly scratchSlashTan = new Vector3();
  private readonly scratchSlashFwd = new Vector3();
  private readonly scratchSlashOutward = new Vector3();
  private readonly scratchSlashSpine = new Vector3();
  private readonly scratchSlashThick = new Vector3();
  private readonly scratchSlashOrthoY = new Vector3();

  private refreshRigWorldMatrices(rig: CalibratedWeaponRig): void {
    rig.root.computeWorldMatrix(true);
    rig.animNode.computeWorldMatrix(true);
    rig.pivot.computeWorldMatrix(true);
    rig.gltfRoot.computeWorldMatrix(true);
    rig.mainMesh?.computeWorldMatrix(true);
    rig.markerNode?.computeWorldMatrix(true);
  }

  constructor(scene: Scene, subjectRig: TransformNode | null = null) {
    this.scene = scene;
    this.subjectRig = subjectRig;
    this.containerRoot = new TransformNode('weapon_models_container', scene);

    this.muzzleFlashMat = new StandardMaterial('mat_weapon_glb_muzzle_flash', scene);
    this.muzzleFlashMat.emissiveColor = new Color3(1.0, 0.82, 0.34);
    this.muzzleFlashMat.diffuseColor = new Color3(1.0, 0.86, 0.48);
    this.muzzleFlashMat.disableLighting = true;
    this.muzzleFlashMat.alpha = 0.92;
    this.muzzleFlashMat.alphaMode = Constants.ALPHA_ADD;
    this.muzzleFlashMat.backFaceCulling = false;
    this.muzzleFlashMat.clipPlane = null;

    this.muzzleFlashRoot = this.buildMuzzleFlashRig();
    this.muzzleFlashRoot.setEnabled(false);

    this.muzzleLight = new PointLight('weapon_pistol_muzzle_light', Vector3.Zero(), scene);
    this.muzzleLight.diffuse = new Color3(1.0, 0.78, 0.35);
    this.muzzleLight.specular = new Color3(1.0, 0.85, 0.55);
    this.muzzleLight.range = 2.6;
    this.muzzleLight.intensity = 0;
  }

  private buildMuzzleFlashRig(): TransformNode {
    const root = new TransformNode('weapon_glb_muzzle_flash_root', this.scene);
    root.parent = this.containerRoot;

    const addFlashMesh = (mesh: Mesh) => {
      mesh.material = this.muzzleFlashMat;
      mesh.parent = root;
      tagWeaponMeshIsolated(mesh);
      mesh.metadata = { ...(mesh.metadata as Record<string, unknown>), isMuzzleFlash: true };
    };

    const starH = MeshBuilder.CreatePlane(
      'weapon_glb_flash_star_h',
      { width: 0.088, height: 0.022 },
      this.scene
    );
    addFlashMesh(starH);

    const starV = MeshBuilder.CreatePlane(
      'weapon_glb_flash_star_v',
      { width: 0.088, height: 0.022 },
      this.scene
    );
    starV.rotation.z = Math.PI * 0.5;
    addFlashMesh(starV);

    const starD1 = MeshBuilder.CreatePlane(
      'weapon_glb_flash_star_d1',
      { width: 0.068, height: 0.017 },
      this.scene
    );
    starD1.rotation.z = Math.PI * 0.25;
    addFlashMesh(starD1);

    const starD2 = MeshBuilder.CreatePlane(
      'weapon_glb_flash_star_d2',
      { width: 0.068, height: 0.017 },
      this.scene
    );
    starD2.rotation.z = -Math.PI * 0.25;
    addFlashMesh(starD2);

    const forwardCone = MeshBuilder.CreateCylinder(
      'weapon_glb_flash_cone',
      {
        diameterTop: 0.002,
        diameterBottom: 0.026,
        height: 0.095,
        tessellation: 10,
      },
      this.scene
    );
    forwardCone.rotation.x = Math.PI * 0.5;
    forwardCone.position.z = 0.048;
    addFlashMesh(forwardCone);

    return root;
  }

  /** Initial load of the active firearm + melee models (only these two GLBs are in memory). */
  async loadAll(firearmId: WeaponId, meleeId: string): Promise<WeaponLoadStatus> {
    if (this.disposed) {
      return { pistolLoaded: false, katanaLoaded: false };
    }
    configureDracoSupport();
    const [pistolLoaded, katanaLoaded] = await Promise.all([
      this.setActiveFirearm(firearmId),
      this.setActiveMelee(meleeId),
    ]);
    return { pistolLoaded, katanaLoaded };
  }

  getActiveFirearmEntry(): FirearmEntry {
    return this.firearmEntry;
  }

  getActiveMeleeEntry(): MeleeEntry {
    return this.meleeEntry;
  }

  /**
   * Switches the 3D firearm. Loads the new GLB, then disposes the previous model (meshes,
   * materials, textures). Weapons sharing a GLB (e.g. Glock / M1911) reuse the loaded rig.
   */
  async setActiveFirearm(id: WeaponId): Promise<boolean> {
    if (this.disposed) return false;
    const entry = getFirearmEntry(id);
    this.firearmEntry = entry;
    this.handling = entry.handling;
    const token = ++this.firearmLoadToken;
    if (this.pistol && this.pistol.file === entry.model.file) {
      this.applyNormalizedScales();
      return true;
    }
    try {
      const rig = await this.loadAndCalibrateWeapon(entry.model, `firearm_${entry.id}`, MODERN_MARKERS.muzzle);
      if (this.disposed || token !== this.firearmLoadToken) {
        disposeRig(rig);
        return false;
      }
      if (this.pistol) disposeRig(this.pistol);
      this.pistol = rig;
      this.pistolLoaded = true;
      this.hasPistolAimDir = false;
      this.cancelTransientAnimations();
      this.applyNormalizedScales();
      this.ensureIsolation();
      this.syncVisibility();
      return true;
    } catch (err) {
      console.error(`[WeaponModelController] Failed to load ${modelsRootUrl()}${entry.model.file}:`, err);
      return this.pistolLoaded;
    }
  }

  /**
   * Switches the 3D melee weapon (stab/slash share one slot). Presets without a 3D model
   * keep the current model. Previous GLB is disposed after the new one is ready.
   */
  async setActiveMelee(id: string): Promise<boolean> {
    if (this.disposed) return false;
    const entry = findMeleeEntry(id);
    if (!entry) return this.katanaLoaded;
    this.meleeEntry = entry;
    const token = ++this.meleeLoadToken;
    if (this.katana && this.katana.file === entry.model.file) {
      this.applyNormalizedScales();
      return true;
    }
    try {
      const rig = await this.loadAndCalibrateWeapon(entry.model, `melee_${entry.id}`, MODERN_MARKERS.bladeTip);
      if (this.disposed || token !== this.meleeLoadToken) {
        disposeRig(rig);
        return false;
      }
      if (this.katana) disposeRig(this.katana);
      this.katana = rig;
      this.katanaLoaded = true;
      this.attachBladeBloodCoat(rig);
      if (rig.bladeBaseLocal && rig.bladeTipLocal) {
        // Modern models are authored in real metres → cm
        setMeasuredBladeLength(
          entry.id,
          Vector3.Distance(rig.bladeBaseLocal, rig.bladeTipLocal) * rig.unitScale * 100
        );
      }
      this.cancelTransientAnimations();
      this.applyNormalizedScales();
      this.ensureIsolation();
      this.syncVisibility();
      return true;
    } catch (err) {
      console.error(`[WeaponModelController] Failed to load ${modelsRootUrl()}${entry.model.file}:`, err);
      return this.katanaLoaded;
    }
  }

  private async loadAndCalibrateWeapon(
    model: WeaponModelSpec,
    label: string,
    modernMarkerName: string
  ): Promise<CalibratedWeaponRig> {
    configureDracoSupport();
    const rootUrl = modelsRootUrl();
    const fileName = model.file;
    const legacy = model.legacy ?? null;
    const isModern = legacy === null;
    const mainMeshName = legacy ? legacy.mainMeshName : MODERN_MARKERS.mainMesh;
    const mainMeshPattern = legacy ? legacy.mainMeshPattern : /^WeaponMesh/;
    const markerName = legacy ? legacy.marker : modernMarkerName;
    const markerPattern = legacy ? legacy.markerPattern : new RegExp(`^${modernMarkerName}`);
    // Legacy pistol: flatten grip→muzzle onto the bore axis (grip sits below the barrel)
    const projectForwardOrthogonalToUp = label.startsWith('firearm_');

    const result = await SceneLoader.ImportMeshAsync('', rootUrl, encodeURIComponent(fileName), this.scene);
    for (const g of result.animationGroups) g.stop();

    if (this.disposed) {
      for (const g of result.animationGroups) g.dispose();
      for (const m of result.meshes) m.dispose(false, true);
      for (const tn of result.transformNodes) tn.dispose();
      throw new Error(`Disposed during ${fileName} load`);
    }

    const root = new TransformNode(`weapon_glb_${label}_root`, this.scene);
    root.parent = this.containerRoot;

    const animNode = new TransformNode(`weapon_glb_${label}_anim`, this.scene);
    animNode.parent = root;

    const pivot = new TransformNode(`weapon_glb_${label}_pivot`, this.scene);
    pivot.parent = animNode;

    const gltfRoot = result.meshes[0] ?? new TransformNode(`weapon_glb_${label}_gltf_root`, this.scene);
    gltfRoot.parent = pivot;
    gltfRoot.setEnabled(true);

    for (const tn of result.transformNodes) {
      tn.setEnabled(true);
      if (tn !== gltfRoot && !tn.parent) {
        tn.parent = pivot;
      }
    }

    const weaponMeshes: AbstractMesh[] = [];
    for (const m of result.meshes) {
      if (m !== gltfRoot && !m.parent) {
        m.parent = pivot;
      }
      tagWeaponMeshIsolated(m);
      if (m.getTotalVertices() > 0 && m.name !== '__root__') {
        weaponMeshes.push(m);
      }
    }

    if (weaponMeshes.length === 0) {
      for (const g of result.animationGroups) g.dispose();
      root.dispose(false, true);
      throw new Error(`No renderable meshes in ${rootUrl}${fileName}`);
    }

    // Measure raw bounds and derive true grip -> marker direction at identity rig transforms
    root.position.set(0, 0, 0);
    root.scaling.set(1, 1, 1);
    root.rotationQuaternion = Quaternion.Identity();
    animNode.position.set(0, 0, 0);
    animNode.rotation.set(0, 0, 0);
    pivot.position.set(0, 0, 0);
    pivot.rotationQuaternion = Quaternion.Identity();
    root.computeWorldMatrix(true);

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (const m of weaponMeshes) {
      m.computeWorldMatrix(true);
      m.refreshBoundingInfo(false, false);
      const bb = m.getBoundingInfo().boundingBox;
      minX = Math.min(minX, bb.minimumWorld.x);
      minY = Math.min(minY, bb.minimumWorld.y);
      minZ = Math.min(minZ, bb.minimumWorld.z);
      maxX = Math.max(maxX, bb.maximumWorld.x);
      maxY = Math.max(maxY, bb.maximumWorld.y);
      maxZ = Math.max(maxZ, bb.maximumWorld.z);
    }

    const spanX = Number.isFinite(minX) ? maxX - minX : 0.2;
    const spanY = Number.isFinite(minY) ? maxY - minY : 0.2;
    const spanZ = Number.isFinite(minZ) ? maxZ - minZ : 0.2;
    const rawMaxSpan = Math.max(1e-3, spanX, spanY, spanZ);

    const exactMain = result.meshes.find((m) => m.name === mainMeshName) ?? null;
    const patternMain =
      exactMain ?? weaponMeshes.find((m) => mainMeshPattern.test(m.name)) ?? weaponMeshes[0] ?? null;

    const markerNode = findNodeByName(
      result.transformNodes,
      result.meshes,
      markerName,
      markerPattern
    );

    if (patternMain) patternMain.computeWorldMatrix(true);
    if (markerNode) markerNode.computeWorldMatrix(true);

    const patternPos = patternMain ? patternMain.getAbsolutePosition().clone() : Vector3.Zero();
    let tipPos: Vector3;
    if (markerNode) {
      tipPos = markerNode.getAbsolutePosition().clone();
    } else {
      // Fallback if marker node is absent: choose dominant bounding box axis endpoint
      if (spanZ >= spanX && spanZ >= spanY) {
        tipPos = new Vector3(
          patternPos.x,
          patternPos.y,
          Math.abs(maxZ - patternPos.z) >= Math.abs(minZ - patternPos.z) ? maxZ : minZ
        );
      } else if (spanX >= spanY) {
        tipPos = new Vector3(
          Math.abs(maxX - patternPos.x) >= Math.abs(minX - patternPos.x) ? maxX : minX,
          patternPos.y,
          patternPos.z
        );
      } else {
        tipPos = new Vector3(
          patternPos.x,
          Math.abs(maxY - patternPos.y) >= Math.abs(minY - patternPos.y) ? maxY : minY,
          patternPos.z
        );
      }
    }

    if (isModern && !markerNode) {
      console.warn(`[WeaponModelController] ${fileName}: marker "${markerName}" not found; using bounds fallback.`);
    }
    const useOriginAsGrip = isModern || (markerNode !== null && tipPos.length() >= rawMaxSpan * 0.35);
    const gripPos = useOriginAsGrip ? Vector3.Zero() : patternPos;
    const rawVec = tipPos.subtract(gripPos);
    const rawGripToTip = Math.max(1e-4, rawVec.length());

    // Blender axes: barrel/tip = -Y, top/spine = +Z. Standard glTF converts Blender +Z -> Babylon +Y.
    // Modern standard: Blender +Y (glTF -Z) = forward, Blender +Z (glTF +Y) = top/spine.
    // Read both axes straight from the imported glTF root transform (handedness-safe).
    gltfRoot.computeWorldMatrix(true);
    const gltfWorld = gltfRoot.getWorldMatrix();
    const modernForward = Vector3.TransformNormal(new Vector3(0, 0, -1), gltfWorld).normalize();
    const modernUp = Vector3.TransformNormal(new Vector3(0, 1, 0), gltfWorld).normalize();

    const upHint = isModern
      ? modernUp
      : Math.abs(rawVec.y) >= Math.max(Math.abs(rawVec.x), Math.abs(rawVec.z))
        ? new Vector3(0, 0, 1)
        : new Vector3(0, 1, 0);

    // Modern forward comes from the embedded markers (Blade: BladeBase→BladeTip, Gun: origin→MuzzlePoint
    // flattened onto the bore axis); the +Y convention is only the fallback when markers are missing.
    let bladeBaseNode: TransformNode | null = null;
    if (isModern && modernMarkerName === MODERN_MARKERS.bladeTip) {
      bladeBaseNode = findNodeByName(
        result.transformNodes,
        result.meshes,
        MODERN_MARKERS.bladeBase,
        new RegExp(`^${MODERN_MARKERS.bladeBase}`)
      );
      bladeBaseNode?.computeWorldMatrix(true);
    }
    let rawZ = rawVec.clone();
    if (isModern) {
      if (!markerNode) {
        rawZ = modernForward.clone();
      } else if (bladeBaseNode) {
        const edgeVec = tipPos.subtract(bladeBaseNode.getAbsolutePosition());
        if (edgeVec.lengthSquared() > 1e-8) rawZ = edgeVec;
      }
    }
    if (projectForwardOrthogonalToUp) {
      const horiz = rawVec.subtract(upHint.scale(Vector3.Dot(rawVec, upHint)));
      if (horiz.lengthSquared() > 1e-8) {
        rawZ = horiz;
      }
    }
    if (rawZ.lengthSquared() < 1e-8) {
      rawZ.set(0, 0, 1);
    } else {
      rawZ.normalize();
    }

    let rawY = upHint.subtract(rawZ.scale(Vector3.Dot(upHint, rawZ)));
    if (rawY.lengthSquared() < 1e-8) {
      const alt = Math.abs(rawZ.x) < 0.9 ? Vector3.Right() : Vector3.Forward();
      rawY = alt.subtract(rawZ.scale(Vector3.Dot(alt, rawZ)));
    }
    rawY.normalize();

    const rawX = Vector3.Cross(rawY, rawZ).normalize();
    rawY = Vector3.Cross(rawZ, rawX).normalize();

    // Build calibration quaternion mapping rawX -> +X, rawY -> +Y (top/spine), rawZ -> +Z (forward)
    const rawMat = Matrix.Identity();
    Matrix.FromXYZAxesToRef(rawX, rawY, rawZ, rawMat);
    let calMat = rawMat.transpose();
    if (isModern) {
      // Central rotationOffset (global + per-weapon), applied in the canonical rig frame.
      const g = MODERN_WEAPON_ROTATION_OFFSET_DEG;
      const w = model.rotationOffsetDeg ?? { x: 0, y: 0, z: 0 };
      const offsetMat = Matrix.RotationYawPitchRoll(
        (g.y + w.y) * DEG_TO_RAD,
        (g.x + w.x) * DEG_TO_RAD,
        (g.z + w.z) * DEG_TO_RAD
      );
      calMat = calMat.multiply(offsetMat);
    }
    const calQuat = Quaternion.FromRotationMatrix(calMat);

    pivot.rotationQuaternion = calQuat;
    pivot.position.set(0, 0, 0);
    root.computeWorldMatrix(true);
    animNode.computeWorldMatrix(true);
    pivot.computeWorldMatrix(true);
    gltfRoot.computeWorldMatrix(true);
    if (patternMain) patternMain.computeWorldMatrix(true);

    // Center grip origin cleanly at (0,0,0) in animNode space
    const rotatedGrip = new Vector3();
    if (useOriginAsGrip) {
      gripPos.rotateByQuaternionToRef(calQuat, rotatedGrip);
    } else if (patternMain) {
      rotatedGrip.copyFrom(patternMain.getAbsolutePosition());
    }
    pivot.position.copyFrom(rotatedGrip).scaleInPlace(-1);

    root.computeWorldMatrix(true);
    animNode.computeWorldMatrix(true);
    pivot.computeWorldMatrix(true);
    gltfRoot.computeWorldMatrix(true);
    if (patternMain) patternMain.computeWorldMatrix(true);
    if (markerNode) markerNode.computeWorldMatrix(true);
    const calibratedMarker = markerNode
      ? markerNode.getAbsolutePosition().clone()
      : new Vector3(0, 0, rawGripToTip);

    // Modern blades: BladeBase / BladeTip in canonical (pre-scale) rig space → edge length & reach
    let bladeBaseLocal: Vector3 | null = null;
    let bladeTipLocal: Vector3 | null = null;
    if (isModern && modernMarkerName === MODERN_MARKERS.bladeTip) {
      const baseNode = bladeBaseNode;
      if (baseNode && markerNode) {
        baseNode.computeWorldMatrix(true);
        bladeBaseLocal = baseNode.getAbsolutePosition().clone();
        bladeTipLocal = calibratedMarker.clone();
      } else {
        console.warn(`[WeaponModelController] ${fileName}: BladeBase/BladeTip missing; using config blade length.`);
      }
    }

    // Unit guard: GLB bounds far from the real-world length → rescale to config overallLengthM
    let unitScale = 1;
    if (isModern && model.overallLengthM) {
      const ratio = model.overallLengthM / rawMaxSpan;
      if (Math.abs(ratio - 1) > MODERN_SCALE_TOLERANCE) {
        unitScale = ratio;
        console.warn(
          `[WeaponModelController] ${fileName}: bounds ${rawMaxSpan.toFixed(3)} m ≠ real ${model.overallLengthM} m; rescaling ×${ratio.toFixed(2)}.`
        );
      }
    }

    return {
      file: fileName,
      unitScale,
      legacyReferenceLengthM: legacy ? legacy.referenceLengthM : null,
      bladeBaseLocal,
      bladeTipLocal,
      animationGroups: result.animationGroups,
      root,
      animNode,
      pivot,
      gltfRoot,
      mainMesh: patternMain,
      markerNode,
      meshes: weaponMeshes,
      rawMaxSpan,
      rawGripToTip,
      calibratedBoreHeightLocal: calibratedMarker.y,
    };
  }

  setCharacterHeight(heightMeters: number): void {
    if (!Number.isFinite(heightMeters) || heightMeters <= 0) return;
    this.characterHeightM = Math.max(0.5, Math.min(4.0, heightMeters));
    this.applyNormalizedScales();
  }

  /** Legacy GLBs: normalize bounds to a reference length. Modern GLBs: real metres × character scale. */
  private rigScale(rig: CalibratedWeaponRig, heightRatio: number): number {
    if (rig.legacyReferenceLengthM === null) return Math.max(0.05, heightRatio * rig.unitScale);
    const targetLen = rig.legacyReferenceLengthM * heightRatio;
    return Math.max(0.05, targetLen / Math.max(1e-3, rig.rawMaxSpan));
  }

  private applyNormalizedScales(): void {
    const heightRatio = this.characterHeightM / REFERENCE_CHAR_HEIGHT_M;

    if (this.pistol) {
      this.pistolNormScale = this.rigScale(this.pistol, heightRatio);
      this.pistol.root.scaling.setAll(this.pistolNormScale);
      this.pistolBoreHeightWorld = this.pistol.calibratedBoreHeightLocal * this.pistolNormScale;
    }

    if (this.katana) {
      this.katanaNormScale = this.rigScale(this.katana, heightRatio);
      this.katana.root.scaling.setAll(this.katanaNormScale);
      const { bladeBaseLocal, bladeTipLocal } = this.katana;
      if (bladeBaseLocal && bladeTipLocal) {
        // Grip (origin) → BladeTip reach; embed depth limited to the real cutting edge length
        this.katanaGripToTipWorld = bladeTipLocal.z * this.katanaNormScale;
        this.katanaMaxEmbedWorld =
          Vector3.Distance(bladeBaseLocal, bladeTipLocal) * this.katanaNormScale;
      } else {
        const targetLen = (this.katana.legacyReferenceLengthM ?? this.katana.rawMaxSpan) * heightRatio;
        this.katanaGripToTipWorld = this.katana.rawGripToTip * this.katanaNormScale;
        this.katanaMaxEmbedWorld = Math.min(0.68 * targetLen, 0.82 * this.katanaGripToTipWorld);
      }
    }
  }

  /** Active blade metrics in world units (grip→tip reach and BladeBase→BladeTip edge length). */
  getBladeMetrics(): { gripToTipWorld: number; edgeLengthWorld: number } | null {
    if (!this.katana || !this.katanaLoaded) return null;
    return { gripToTipWorld: this.katanaGripToTipWorld, edgeLengthWorld: this.katanaMaxEmbedWorld };
  }

  isPistolReady(): boolean {
    return !this.disposed && this.pistolLoaded && this.pistol !== null;
  }

  isKatanaReady(): boolean {
    return !this.disposed && this.katanaLoaded && this.katana !== null;
  }

  setSimulatorMode(mode: WeaponSimMode): void {
    if (this.simulatorMode === mode) {
      this.syncVisibility();
      return;
    }
    this.simulatorMode = mode;
    this.cancelTransientAnimations();
    this.activeStabPose = null;
    this.activeSlashPose = null;
    this.syncVisibility();
  }

  setGunVisible(visible: boolean): void {
    const wasVisible = this.gunVisible;
    this.gunVisible = visible;
    if (!wasVisible && visible) {
      this.hasPistolAimDir = false;
    }
    this.syncPistolVisibility();
  }

  private syncPistolVisibility(): void {
    if (!this.pistol) return;
    const showPistol = !this.disposed && this.simulatorMode === 'firearm' && this.gunVisible;
    this.pistol.root.setEnabled(showPistol);
    this.pistol.animNode.setEnabled(showPistol);
    this.pistol.pivot.setEnabled(showPistol);
    this.pistol.gltfRoot.setEnabled(showPistol);
    for (const m of this.pistol.meshes) {
      m.setEnabled(showPistol);
      m.isVisible = showPistol;
      m.visibility = 1;
    }
    if (!showPistol) {
      this.muzzleFlashRoot.setEnabled(false);
      this.muzzleLight.intensity = 0;
    }
  }

  private syncVisibility(): void {
    this.syncPistolVisibility();
    if (this.katana) {
      const showKatana =
        !this.disposed && (this.simulatorMode === 'stab' || this.simulatorMode === 'slash');
      this.katana.root.setEnabled(showKatana);
      this.katana.animNode.setEnabled(showKatana);
      this.katana.pivot.setEnabled(showKatana);
      this.katana.gltfRoot.setEnabled(showKatana);
      for (const m of this.katana.meshes) {
        m.setEnabled(showKatana);
        m.isVisible = showKatana;
        m.visibility = 1;
      }
    }
  }

  ensureIsolation(): void {
    if (this.disposed) return;
    if (this.pistol) {
      for (const m of this.pistol.meshes) {
        applyWeaponIsolation(m);
      }
    }
    if (this.katana) {
      for (const m of this.katana.meshes) {
        applyWeaponIsolation(m);
      }
    }
    clearMaterialClipPlanes(this.muzzleFlashMat);
  }

  private cancelTransientAnimations(): void {
    this.recoilActive = false;
    this.recoilTime = 0;
    this.flashTimer = 0;
    this.fireLockTimer = 0;
    this.fireLockTarget = null;
    this.muzzleFlashRoot.setEnabled(false);
    this.muzzleLight.intensity = 0;

    if (this.pistol) {
      this.pistol.animNode.position.set(0, 0, 0);
      this.pistol.animNode.rotation.set(0, 0, 0);
    }
    if (this.katana) {
      this.katana.animNode.position.set(0, 0, 0);
      this.katana.animNode.rotation.set(0, 0, 0);
    }
  }

  setPistolAimTarget(targetWorldPoint: Vector3 | null): void {
    if (targetWorldPoint && isFiniteVec3(targetWorldPoint)) {
      if (!this.hoverAimTarget) {
        this.hoverAimTarget = targetWorldPoint.clone();
      } else {
        this.hoverAimTarget.copyFrom(targetWorldPoint);
      }
    } else {
      this.hoverAimTarget = null;
    }
  }

  private computePistolAnchor(camera: Camera): void {
    this.scratchFwd.copyFrom(camera.getForwardRay(1).direction).normalize();
    if (Math.abs(this.scratchFwd.y) > 0.96) {
      Vector3.CrossToRef(Vector3.Right(), this.scratchFwd, this.scratchRight);
    } else {
      Vector3.CrossToRef(Vector3.Up(), this.scratchFwd, this.scratchRight);
    }
    if (this.scratchRight.lengthSquared() < 1e-8) {
      this.scratchRight.set(1, 0, 0);
    } else {
      this.scratchRight.normalize();
    }
    Vector3.CrossToRef(this.scratchFwd, this.scratchRight, this.scratchUp);
    this.scratchUp.normalize();

    const engine = this.scene.getEngine();
    const renderW = Math.max(1, engine.getRenderWidth());
    const renderH = Math.max(1, engine.getRenderHeight());
    const aspect = renderW / renderH;
    const isPortrait = aspect < 0.85;

    // Kept well beyond camera.minZ (0.04) on both portrait mobile and desktop
    const distFwd = (isPortrait ? 0.50 : 0.44) + this.handling.holdForwardOffsetM;
    const halfH = distFwd * Math.tan(camera.fov * 0.5);
    const halfW = halfH * aspect;
    const offsetRight = halfW * (isPortrait ? 0.46 : 0.50);
    const offsetDown = -halfH * (isPortrait ? 0.44 : 0.42);

    this.scratchAnchor
      .copyFrom(camera.position)
      .addInPlace(this.scratchFwd.scale(distFwd))
      .addInPlace(this.scratchRight.scale(offsetRight))
      .addInPlace(this.scratchUp.scale(offsetDown));
  }

  /**
   * Immediately snaps the 3D pistol aim toward `targetWorldPoint` at neutral recoil
   * and returns the exact world position of `muzzle_point` for ballistic tracer alignment.
   */
  snapPistolAimAndGetMuzzle(camera: Camera, targetWorldPoint: Vector3): Vector3 | null {
    if (!this.pistol || !this.pistolLoaded || this.disposed) return null;
    if (!isFiniteVec3(targetWorldPoint)) return null;

    this.computePistolAnchor(camera);
    this.pistol.root.position.copyFrom(this.scratchAnchor);

    this.scratchBorePos
      .copyFrom(this.scratchAnchor)
      .addInPlace(this.scratchUp.scale(this.pistolBoreHeightWorld));
    this.scratchDesiredDir.copyFrom(targetWorldPoint).subtractInPlace(this.scratchBorePos);
    if (this.scratchDesiredDir.lengthSquared() < 1e-8) {
      this.scratchDesiredDir.copyFrom(this.scratchFwd);
    } else {
      this.scratchDesiredDir.normalize();
    }

    this.currentPistolAimDir.copyFrom(this.scratchDesiredDir);
    this.hasPistolAimDir = true;

    orientNodeCanonicalZUpY(this.pistol.root, this.currentPistolAimDir, this.scratchUp, this.scratchRotMat);

    // Sample clean resting muzzle position before applying shot recoil
    this.pistol.animNode.position.set(0, 0, 0);
    this.pistol.animNode.rotation.set(0, 0, 0);

    const wasEnabled = this.pistol.root.isEnabled();
    if (!wasEnabled) this.pistol.root.setEnabled(true);
    this.refreshRigWorldMatrices(this.pistol);
    const muzzleWorld = this.pistol.markerNode
      ? this.pistol.markerNode.getAbsolutePosition().clone()
      : this.scratchBorePos.add(this.currentPistolAimDir.scale(0.18));
    if (!wasEnabled) this.pistol.root.setEnabled(false);

    return muzzleWorld;
  }

  getMuzzleWorldPosition(): Vector3 | null {
    if (!this.pistol || !this.pistolLoaded || this.disposed) return null;
    this.refreshRigWorldMatrices(this.pistol);
    if (this.pistol.markerNode) {
      return this.pistol.markerNode.getAbsolutePosition().clone();
    }
    return this.pistol.root.getAbsolutePosition().clone();
  }

  triggerPistolFire(targetWorldPoint: Vector3, slowMoFactor = 1): void {
    if (!this.pistol || !this.pistolLoaded || this.disposed || this.simulatorMode !== 'firearm') {
      return;
    }

    if (isFiniteVec3(targetWorldPoint)) {
      if (!this.fireLockTarget) {
        this.fireLockTarget = targetWorldPoint.clone();
      } else {
        this.fireLockTarget.copyFrom(targetWorldPoint);
      }
      this.fireLockTimer = 1.8;
    }

    const slowScale = Math.max(1, Math.min(1.8, slowMoFactor * 0.65));
    this.recoilActive = true;
    this.recoilTime = 0;
    this.recoilDuration = 0.28 * slowScale;
    this.recoilRollSign = Math.random() < 0.5 ? -1 : 1;

    this.flashDuration = 0.095 * Math.max(1, slowMoFactor * 0.45);
    this.flashTimer = this.flashDuration;

    this.syncMuzzleFlashPose(true);
  }

  private syncMuzzleFlashPose(randomizeRoll: boolean): void {
    if (!this.pistol || !this.pistolLoaded) return;
    this.refreshRigWorldMatrices(this.pistol);

    const muzzlePos = this.pistol.markerNode
      ? this.pistol.markerNode.getAbsolutePosition()
      : this.pistol.root.getAbsolutePosition();

    this.muzzleLight.position.copyFrom(muzzlePos);

    if (this.flashTimer > 0) {
      const worldMat = this.pistol.animNode.getWorldMatrix();
      Vector3.TransformNormalToRef(Vector3.Forward(), worldMat, this.scratchDesiredDir);
      if (this.scratchDesiredDir.lengthSquared() < 1e-8) {
        this.scratchDesiredDir.copyFrom(this.currentPistolAimDir);
      } else {
        this.scratchDesiredDir.normalize();
      }

      this.muzzleFlashRoot.position.copyFrom(muzzlePos);
      orientNodeCanonicalZUpY(
        this.muzzleFlashRoot,
        this.scratchDesiredDir,
        Vector3.Up(),
        this.scratchRotMat
      );
      if (randomizeRoll) {
        const roll = Quaternion.RotationAxis(Vector3.Forward(), Math.random() * Math.PI * 2);
        this.muzzleFlashRoot.rotationQuaternion?.multiplyInPlace(roll);
      }
      const normT = Math.max(0, Math.min(1, this.flashTimer / Math.max(1e-4, this.flashDuration)));
      const flashScale = (0.55 + 0.75 * normT) * this.handling.flashScale;
      this.muzzleFlashRoot.scaling.setAll(flashScale);
      this.muzzleFlashMat.alpha = 0.94 * normT;
      this.muzzleFlashRoot.setEnabled(true);
      this.muzzleLight.intensity = 2.6 * normT * normT;
    } else {
      this.muzzleFlashRoot.setEnabled(false);
      this.muzzleLight.intensity = 0;
    }
  }

  /** Coats the melee blade with persistent wet blood (lengthFrac in 0..1 of blade, intensity in 0..1). */
  coatBladeWithBlood(lengthFrac: number, intensity = 0.96): void {
    const guardLimit = Math.max(0.12, this.katanaMaxEmbedWorld * 0.95);
    const targetLen = Math.max(0, Math.min(guardLimit, guardLimit * Math.max(0, Math.min(1, lengthFrac))));
    this.persistentBladeCoatLength = Math.max(this.persistentBladeCoatLength, targetLen);
    this.persistentBladeCoatIntensity = Math.max(
      this.persistentBladeCoatIntensity,
      Math.max(0, Math.min(1, intensity))
    );
    this.syncBladeBloodCoatFromKatanaRoot();
  }

  /** Returns live world-space blade tip & coat parameters for blood dripping & swing cast-off VFX. */
  getBladeBloodEmissionState(): WeaponBladeEmissionState | null {
    if (
      this.disposed ||
      !this.katana ||
      !this.katanaLoaded ||
      (this.simulatorMode !== 'stab' && this.simulatorMode !== 'slash') ||
      !this.katana.root.isEnabled()
    ) {
      return null;
    }
    const coatLen = this.bladeBloodCoat.params.x;
    const coatInt = this.bladeBloodCoat.params.z;
    if (coatLen <= 0.015 || coatInt <= 0.05) {
      return null;
    }
    this.bladeEmissionTip.copyFrom(this.bladeBloodCoat.tipWorld);
    this.bladeEmissionFwd.copyFrom(this.bladeBloodCoat.forwardWorld);
    return {
      active: true,
      tipWorld: this.bladeEmissionTip,
      forwardWorld: this.bladeEmissionFwd,
      coatLengthWorld: coatLen,
      intensity01: coatInt,
      isSwinging: Boolean(this.activeSlashPose && this.activeSlashPose.phase !== 'preview'),
    };
  }

  /** Syncs the world-space blood coat uniforms directly from katana.root's current transform. */
  private syncBladeBloodCoatFromKatanaRoot(): void {
    if (!this.katana || !this.katanaLoaded || this.disposed) return;
    if (this.persistentBladeCoatLength <= 1e-4 || this.persistentBladeCoatIntensity <= 1e-3) {
      this.bladeBloodCoat.clear();
      return;
    }
    this.katana.root.computeWorldMatrix(true);
    const m = this.katana.root.getWorldMatrix();
    const coat = this.bladeBloodCoat;
    // Canonical katana local axes: +Z = guard->tip, -Y = sharp edge, +X = flat normal
    Vector3.TransformNormalToRef(Vector3.Forward(), m, coat.forwardWorld);
    coat.forwardWorld.normalize();
    Vector3.TransformNormalToRef(Vector3.Right(), m, coat.flatWorld);
    coat.flatWorld.normalize();
    Vector3.TransformNormalToRef(Vector3.Down(), m, coat.edgeWorld);
    coat.edgeWorld.normalize();
    const rootPos = this.katana.root.getAbsolutePosition();
    coat.tipWorld.set(
      rootPos.x + coat.forwardWorld.x * this.katanaGripToTipWorld,
      rootPos.y + coat.forwardWorld.y * this.katanaGripToTipWorld,
      rootPos.z + coat.forwardWorld.z * this.katanaGripToTipWorld
    );
    const guardLimit = Math.max(0.12, this.katanaMaxEmbedWorld * 0.95);
    coat.setCoat(
      Math.min(this.persistentBladeCoatLength, guardLimit),
      guardLimit,
      this.persistentBladeCoatIntensity
    );
  }

  setKatanaStabPose(pose: StabKatanaPose | null): void {
    this.activeStabPose = pose && pose.visible ? pose : null;
    if (this.activeStabPose) {
      this.activeSlashPose = null;
      this.applyKatanaStabPose(this.activeStabPose);
    } else if (this.persistentBladeCoatLength > 1e-4) {
      this.syncBladeBloodCoatFromKatanaRoot();
    } else {
      this.bladeBloodCoat.clear();
    }
  }

  setKatanaSlashPose(pose: SlashKatanaPose | null): void {
    this.activeSlashPose = pose && pose.visible ? pose : null;
    if (this.activeSlashPose) {
      this.activeStabPose = null;
      this.applyKatanaSlashPose(this.activeSlashPose);
    } else if (this.persistentBladeCoatLength > 1e-4) {
      this.syncBladeBloodCoatFromKatanaRoot();
    } else {
      this.bladeBloodCoat.clear();
    }
  }

  private applyKatanaStabPose(pose: StabKatanaPose): void {
    if (!this.katana || !this.katanaLoaded || this.disposed) return;
    if (!isFiniteVec3(pose.entryPoint)) return;

    this.katana.animNode.position.set(0, 0, 0);
    this.katana.animNode.rotation.set(0, 0, 0);

    if (this.subjectRig) {
      this.subjectRig.computeWorldMatrix(true);
      const rigMat = this.subjectRig.getWorldMatrix();
      Vector3.TransformCoordinatesToRef(pose.entryPoint, rigMat, this.scratchRigWorldEntry);
      Vector3.TransformNormalToRef(pose.basis.forward, rigMat, this.scratchRigWorldFwd);
      Vector3.TransformNormalToRef(pose.basis.widthAxis, rigMat, this.scratchRigWorldWidth);
      Vector3.TransformNormalToRef(pose.basis.thicknessAxis, rigMat, this.scratchRigWorldThick);
      this.scratchRigWorldFwd.normalize();
      this.scratchRigWorldWidth.normalize();
      this.scratchRigWorldThick.normalize();
    } else {
      this.scratchRigWorldEntry.copyFrom(pose.entryPoint);
      this.scratchRigWorldFwd.copyFrom(pose.basis.forward).normalize();
      this.scratchRigWorldWidth.copyFrom(pose.basis.widthAxis).normalize();
      this.scratchRigWorldThick.copyFrom(pose.basis.thicknessAxis).normalize();
    }

    // Re-orthonormalize cleanly so det = +1
    this.scratchNegWidth.set(
      -this.scratchRigWorldWidth.x,
      -this.scratchRigWorldWidth.y,
      -this.scratchRigWorldWidth.z
    );
    Vector3.CrossToRef(this.scratchNegWidth, this.scratchRigWorldFwd, this.scratchRigWorldThick);
    if (this.scratchRigWorldThick.lengthSquared() < 1e-8) {
      this.scratchRigWorldThick.set(1, 0, 0);
    } else {
      this.scratchRigWorldThick.normalize();
    }
    Vector3.CrossToRef(this.scratchRigWorldFwd, this.scratchRigWorldThick, this.scratchNegWidth);
    this.scratchNegWidth.normalize();

    const clampedEmbed = Math.min(pose.embedDepthWorld, this.katanaMaxEmbedWorld);
    const gripOffset = this.katanaGripToTipWorld - clampedEmbed;
    const jitter = pose.lateralJitterWorld ?? 0;

    this.scratchHiltPos.set(
      this.scratchRigWorldEntry.x - this.scratchRigWorldFwd.x * gripOffset + this.scratchRigWorldThick.x * jitter,
      this.scratchRigWorldEntry.y - this.scratchRigWorldFwd.y * gripOffset + this.scratchRigWorldThick.y * jitter,
      this.scratchRigWorldEntry.z - this.scratchRigWorldFwd.z * gripOffset + this.scratchRigWorldThick.z * jitter
    );

    this.katana.root.position.copyFrom(this.scratchHiltPos);
    Matrix.FromXYZAxesToRef(
      this.scratchRigWorldThick,
      this.scratchNegWidth,
      this.scratchRigWorldFwd,
      this.scratchRotMat
    );
    if (!this.katana.root.rotationQuaternion) {
      this.katana.root.rotationQuaternion = new Quaternion();
    }
    Quaternion.FromRotationMatrixToRef(this.scratchRotMat, this.katana.root.rotationQuaternion);
    this.updateBladeBloodCoat(pose, clampedEmbed, jitter);
  }

  /** Attach the world-space blood coat plugin to every PBR material of a melee rig (incl. multi-materials). */
  private attachBladeBloodCoat(rig: CalibratedWeaponRig): void {
    const mats: Material[] = [];
    for (const m of rig.meshes) {
      const mat = m.material;
      if (!mat) continue;
      const subs = (mat as { subMaterials?: (Material | null)[] }).subMaterials;
      if (Array.isArray(subs)) {
        for (const sm of subs) if (sm) mats.push(sm);
      } else {
        mats.push(mat);
      }
    }
    attachBladeBloodCoat(mats, this.bladeBloodCoat);
  }

  /**
   * Blade tip (world) = entry + forward * clampedEmbed (+ lateral jitter). The coat covers the blade from the tip
   * back by `bloodCoatDepthWorld` (max penetration so far), hard-clamped short of the guard.
   */
  private updateBladeBloodCoat(pose: StabKatanaPose, clampedEmbed: number, jitter: number): void {
    const coat = this.bladeBloodCoat;
    const poseDepth = pose.bloodCoatDepthWorld ?? 0;
    const guardLimit = this.katanaMaxEmbedWorld * 0.95;
    const effectiveDepth = Math.max(
      Number.isFinite(poseDepth) ? poseDepth : 0,
      this.persistentBladeCoatLength
    );
    if (!(effectiveDepth > 0)) {
      coat.clear();
      return;
    }
    const clampedDepth = Math.min(effectiveDepth, guardLimit);
    const effectiveIntensity = Math.max(pose.bloodCoatIntensity ?? 1, this.persistentBladeCoatIntensity);
    this.persistentBladeCoatLength = Math.max(this.persistentBladeCoatLength, clampedDepth);
    this.persistentBladeCoatIntensity = Math.max(this.persistentBladeCoatIntensity, effectiveIntensity);

    const fwd = this.scratchRigWorldFwd;
    const thick = this.scratchRigWorldThick;
    coat.tipWorld.set(
      this.scratchRigWorldEntry.x + fwd.x * clampedEmbed + thick.x * jitter,
      this.scratchRigWorldEntry.y + fwd.y * clampedEmbed + thick.y * jitter,
      this.scratchRigWorldEntry.z + fwd.z * clampedEmbed + thick.z * jitter
    );
    coat.forwardWorld.copyFrom(fwd);
    coat.flatWorld.copyFrom(thick);
    coat.edgeWorld.set(-this.scratchNegWidth.x, -this.scratchNegWidth.y, -this.scratchNegWidth.z);
    coat.setCoat(clampedDepth, guardLimit, effectiveIntensity);
  }

  private applyKatanaSlashPose(pose: SlashKatanaPose): void {
    if (!this.katana || !this.katanaLoaded || this.disposed) return;
    if (!isFiniteVec3(pose.contactPoint) || !isFiniteVec3(pose.cutDir) || !isFiniteVec3(pose.tangent)) {
      return;
    }

    this.katana.animNode.position.set(0, 0, 0);
    this.katana.animNode.rotation.set(0, 0, 0);

    if (this.subjectRig) {
      this.subjectRig.computeWorldMatrix(true);
      const rigMat = this.subjectRig.getWorldMatrix();
      Vector3.TransformCoordinatesToRef(pose.contactPoint, rigMat, this.scratchSlashContact);
      Vector3.TransformNormalToRef(pose.cutDir, rigMat, this.scratchSlashCut);
      Vector3.TransformNormalToRef(pose.tangent, rigMat, this.scratchSlashTan);
    } else {
      this.scratchSlashContact.copyFrom(pose.contactPoint);
      this.scratchSlashCut.copyFrom(pose.cutDir);
      this.scratchSlashTan.copyFrom(pose.tangent);
    }

    if (this.scratchSlashCut.lengthSquared() < 1e-8) return;
    this.scratchSlashCut.normalize();

    if (this.scratchSlashTan.lengthSquared() < 1e-8) return;
    this.scratchSlashTan.normalize();

    const arcAngle = SLASH_DRAW_ANGLE_RAD + (pose.arcSwingAngleRad ?? 0);
    const cosA = Math.cos(arcAngle);
    const sinA = Math.sin(arcAngle);

    this.scratchSlashFwd.set(
      this.scratchSlashTan.x * cosA + this.scratchSlashCut.x * sinA,
      this.scratchSlashTan.y * cosA + this.scratchSlashCut.y * sinA,
      this.scratchSlashTan.z * cosA + this.scratchSlashCut.z * sinA
    );
    if (this.scratchSlashFwd.lengthSquared() < 1e-8) return;
    this.scratchSlashFwd.normalize();

    // Spine (+Y) faces outward (-cutDir), so sharp edge (-Y) faces strictly into cutDir
    this.scratchSlashOutward.set(-this.scratchSlashCut.x, -this.scratchSlashCut.y, -this.scratchSlashCut.z);
    const dotOutFwd = Vector3.Dot(this.scratchSlashOutward, this.scratchSlashFwd);
    this.scratchSlashSpine.set(
      this.scratchSlashOutward.x - this.scratchSlashFwd.x * dotOutFwd,
      this.scratchSlashOutward.y - this.scratchSlashFwd.y * dotOutFwd,
      this.scratchSlashOutward.z - this.scratchSlashFwd.z * dotOutFwd
    );
    if (this.scratchSlashSpine.lengthSquared() < 1e-8) {
      const ref = Math.abs(this.scratchSlashFwd.y) > 0.95 ? Vector3.Right() : Vector3.Up();
      Vector3.CrossToRef(ref, this.scratchSlashFwd, this.scratchSlashSpine);
    }
    this.scratchSlashSpine.normalize();

    Vector3.CrossToRef(this.scratchSlashSpine, this.scratchSlashFwd, this.scratchSlashThick);
    if (this.scratchSlashThick.lengthSquared() < 1e-8) return;
    this.scratchSlashThick.normalize();

    Vector3.CrossToRef(this.scratchSlashFwd, this.scratchSlashThick, this.scratchSlashOrthoY);
    this.scratchSlashOrthoY.normalize();

    Matrix.FromXYZAxesToRef(
      this.scratchSlashThick,
      this.scratchSlashOrthoY,
      this.scratchSlashFwd,
      this.scratchRotMat
    );
    if (!this.katana.root.rotationQuaternion) {
      this.katana.root.rotationQuaternion = new Quaternion();
    }
    Quaternion.FromRotationMatrixToRef(this.scratchRotMat, this.katana.root.rotationQuaternion);

    const anchorReach =
      pose.phase === 'preview' ? this.katanaGripToTipWorld : this.katanaGripToTipWorld * 0.90;
    const jitter = pose.lateralJitterWorld ?? 0;

    this.katana.root.position.set(
      this.scratchSlashContact.x - this.scratchSlashFwd.x * anchorReach + this.scratchSlashThick.x * jitter,
      this.scratchSlashContact.y - this.scratchSlashFwd.y * anchorReach + this.scratchSlashThick.y * jitter,
      this.scratchSlashContact.z - this.scratchSlashFwd.z * anchorReach + this.scratchSlashThick.z * jitter
    );
    this.syncBladeBloodCoatFromKatanaRoot();
  }

  private updateKatanaIdleStance(camera: Camera, dt: number): void {
    if (!this.katana || !this.katanaLoaded) return;
    this.idleClock += dt;

    this.scratchFwd.copyFrom(camera.getForwardRay(1).direction).normalize();
    if (Math.abs(this.scratchFwd.y) > 0.96) {
      Vector3.CrossToRef(Vector3.Right(), this.scratchFwd, this.scratchRight);
    } else {
      Vector3.CrossToRef(Vector3.Up(), this.scratchFwd, this.scratchRight);
    }
    if (this.scratchRight.lengthSquared() < 1e-8) {
      this.scratchRight.set(1, 0, 0);
    } else {
      this.scratchRight.normalize();
    }
    Vector3.CrossToRef(this.scratchFwd, this.scratchRight, this.scratchUp);
    this.scratchUp.normalize();

    const engine = this.scene.getEngine();
    const renderW = Math.max(1, engine.getRenderWidth());
    const renderH = Math.max(1, engine.getRenderHeight());
    const aspect = renderW / renderH;
    const isPortrait = aspect < 0.85;

    const distFwd = isPortrait ? 0.86 : 0.74;
    const halfH = distFwd * Math.tan(camera.fov * 0.5);
    const halfW = halfH * aspect;
    const swayY = Math.sin(this.idleClock * 1.9) * 0.004;

    this.scratchAnchor
      .copyFrom(camera.position)
      .addInPlace(this.scratchFwd.scale(distFwd))
      .addInPlace(this.scratchRight.scale(halfW * (isPortrait ? 0.50 : 0.54)))
      .addInPlace(this.scratchUp.scale(-halfH * (isPortrait ? 0.52 : 0.50) + swayY));

    this.katana.root.position.copyFrom(this.scratchAnchor);

    if (this.simulatorMode === 'stab') {
      this.scratchDesiredDir
        .copyFrom(this.scratchFwd.scale(0.74))
        .addInPlace(this.scratchRight.scale(-0.34))
        .addInPlace(this.scratchUp.scale(0.16))
        .normalize();
      // Spine faces up-right so sharp edge points cleanly downward-left
      this.scratchSlashOutward
        .copyFrom(this.scratchUp.scale(0.92))
        .addInPlace(this.scratchRight.scale(0.38))
        .normalize();
    } else {
      // Slash ready chudan/hasso guard stance
      this.scratchDesiredDir
        .copyFrom(this.scratchFwd.scale(0.50))
        .addInPlace(this.scratchRight.scale(-0.36))
        .addInPlace(this.scratchUp.scale(0.62))
        .normalize();
      this.scratchSlashOutward
        .copyFrom(this.scratchRight.scale(0.70))
        .addInPlace(this.scratchUp.scale(0.30))
        .addInPlace(this.scratchFwd.scale(-0.45))
        .normalize();
    }

    orientNodeCanonicalZUpY(
      this.katana.root,
      this.scratchDesiredDir,
      this.scratchSlashOutward,
      this.scratchRotMat
    );
    this.katana.animNode.position.set(0, 0, 0);
    this.katana.animNode.rotation.set(0, 0, 0);
    this.syncBladeBloodCoatFromKatanaRoot();
  }

  update(camera: Camera, dt: number, fallbackTarget: Vector3): void {
    if (this.disposed) return;

    if (this.simulatorMode === 'firearm' && this.gunVisible && this.pistol && this.pistolLoaded) {
      this.computePistolAnchor(camera);
      this.pistol.root.position.copyFrom(this.scratchAnchor);

      if (this.fireLockTimer > 0) {
        this.fireLockTimer = Math.max(0, this.fireLockTimer - dt);
        if (this.fireLockTimer === 0) {
          this.fireLockTarget = null;
        }
      }

      const targetPt =
        (this.fireLockTimer > 0 ? this.fireLockTarget : null) ??
        this.hoverAimTarget ??
        fallbackTarget;

      this.scratchBorePos
        .copyFrom(this.scratchAnchor)
        .addInPlace(this.scratchUp.scale(this.pistolBoreHeightWorld));
      this.scratchDesiredDir.copyFrom(targetPt).subtractInPlace(this.scratchBorePos);
      if (this.scratchDesiredDir.lengthSquared() < 1e-8) {
        this.scratchDesiredDir.copyFrom(this.scratchFwd);
      } else {
        this.scratchDesiredDir.normalize();
      }

      if (!this.hasPistolAimDir) {
        this.currentPistolAimDir.copyFrom(this.scratchDesiredDir);
        this.hasPistolAimDir = true;
      } else {
        const smoothAlpha = 1 - Math.exp(-Math.max(0, dt) * 16);
        Vector3.LerpToRef(
          this.currentPistolAimDir,
          this.scratchDesiredDir,
          smoothAlpha,
          this.currentPistolAimDir
        );
        if (this.currentPistolAimDir.lengthSquared() < 1e-8) {
          this.currentPistolAimDir.copyFrom(this.scratchDesiredDir);
        } else {
          this.currentPistolAimDir.normalize();
        }
      }

      orientNodeCanonicalZUpY(
        this.pistol.root,
        this.currentPistolAimDir,
        this.scratchUp,
        this.scratchRotMat
      );

      // Recoil kickback + muzzle pitch-up + damped recovery
      if (this.recoilActive) {
        this.recoilTime += dt;
        const u = Math.min(1, this.recoilTime / Math.max(1e-4, this.recoilDuration));
        const attackFrac = 0.16;
        let env: number;
        if (u < attackFrac) {
          const a = u / attackFrac;
          env = 1 - (1 - a) * (1 - a);
        } else {
          const d = (u - attackFrac) / (1 - attackFrac);
          env = Math.pow(1 - d, 2.2) * Math.cos(d * Math.PI * 0.45);
        }
        this.pistol.animNode.position.z =
          (-this.handling.recoilKickM / Math.max(1e-4, this.pistolNormScale)) * env;
        this.pistol.animNode.rotation.x = -this.handling.recoilPitchRad * env;
        this.pistol.animNode.rotation.z = this.recoilRollSign * 0.03 * env;
        if (u >= 1) {
          this.recoilActive = false;
          this.pistol.animNode.position.set(0, 0, 0);
          this.pistol.animNode.rotation.set(0, 0, 0);
        }
      }

      if (this.flashTimer > 0) {
        this.flashTimer = Math.max(0, this.flashTimer - dt);
        this.syncMuzzleFlashPose(false);
      }
      return;
    }

    if (
      (this.simulatorMode === 'stab' || this.simulatorMode === 'slash') &&
      this.katana &&
      this.katanaLoaded
    ) {
      if (this.activeStabPose) {
        // Keep embedded katana synced with ImpactRecoilController body motion every frame
        if (this.activeStabPose.phase === 'embedded') {
          this.applyKatanaStabPose(this.activeStabPose);
        }
      } else if (this.activeSlashPose) {
        this.applyKatanaSlashPose(this.activeSlashPose);
      } else {
        this.updateKatanaIdleStance(camera, dt);
      }
    }
  }

  reset(): void {
    this.cancelTransientAnimations();
    this.hoverAimTarget = null;
    this.hasPistolAimDir = false;
    this.activeStabPose = null;
    this.activeSlashPose = null;
    this.persistentBladeCoatLength = 0;
    this.persistentBladeCoatIntensity = 0;
    this.bladeBloodCoat.clear();

    this.ensureIsolation();
    this.syncVisibility();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelTransientAnimations();
    this.activeStabPose = null;
    this.activeSlashPose = null;

    this.firearmLoadToken++;
    this.meleeLoadToken++;
    if (this.pistol) {
      disposeRig(this.pistol);
      this.pistol = null;
    }
    if (this.katana) {
      disposeRig(this.katana);
      this.katana = null;
    }
    if (!this.muzzleFlashRoot.isDisposed()) {
      this.muzzleFlashRoot.dispose(false, false);
    }
    this.muzzleFlashMat.dispose(false, true);
    this.muzzleLight.dispose();
    if (!this.containerRoot.isDisposed()) {
      this.containerRoot.dispose(false, false);
    }
  }
}
