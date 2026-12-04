import {
  AbstractMesh,
  AnimationGroup,
  Color3,
  DracoCompression,
  Material,
  Mesh,
  PBRMaterial,
  Scene,
  SceneLoader,
  Skeleton,
  StandardMaterial,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import '@babylonjs/loaders/glTF';
import type {
  BackgroundPreset,
  CharacterProfileConfig,
  MeshLayerItem,
  SurfaceType,
} from '../types';
import { buildEmbeddedOrgansRig } from './embeddedOrganMapper';
import { applyXRayTheme, createXRayHologramMaterial, updateXRayOpacity } from './materials';
import type { BuiltOrgansRig } from './organBuilder';

export interface LoadedCharacter {
  profile: CharacterProfileConfig;
  rootNode: TransformNode;
  meshes: AbstractMesh[];
  bodyHitMeshes: AbstractMesh[];
  layers: MeshLayerItem[];
  spineNode: TransformNode | null;
  embeddedOrgansRig?: BuiltOrgansRig;
  animationGroups: AnimationGroup[];
  worldBounds: { min: Vector3; max: Vector3; size: Vector3 };
  setXRayMode: (enabled: boolean, opacity?: number) => void;
  setXRayTheme: (theme: BackgroundPreset) => void;
  setLayerVisible: (layerId: string, visible: boolean) => void;
  setAnimationPaused: (paused: boolean) => void;
  setSkinPallor: (amount01: number) => void;
  getXRayState: () => { enabled: boolean; opacity: number };
  dispose: () => void;
}

interface OriginalOuterMatState {
  alpha: number;
  transparencyMode: number | null;
  alphaMode: number;
  disableDepthWrite: boolean;
  needDepthPrePass: boolean;
  backFaceCulling: boolean;
}

function classifyMeshLayer(
  layerId: string,
  matName: string,
  profile: CharacterProfileConfig
): {
  labelTh: string;
  category: MeshLayerItem['category'];
  surfaceType: SurfaceType;
} {
  // Check explicit profile toggleable labels first
  const featured = profile.toggleableLayers.find(
    (t) => t.id === layerId || t.id.toLowerCase() === matName.toLowerCase()
  );

  const m = matName.toLowerCase().trim();
  const idLow = layerId.toLowerCase().trim();

  // Surface type classification (skin vs cloth vs hair vs accessory)
  const isSkin = profile.surfaceTypes.skinMeshes.some(
    (p) => m === p.toLowerCase() || m.includes(p.toLowerCase())
  );
  const isCloth = profile.surfaceTypes.clothMeshes.some(
    (p) => m === p.toLowerCase() || m.includes(p.toLowerCase())
  );

  let category: MeshLayerItem['category'] = 'body';
  let surfaceType: SurfaceType = isSkin ? 'skin' : isCloth ? 'cloth' : 'accessory';
  let labelTh = featured?.labelTh ?? `${matName || layerId}`;

  if (m.includes('hair_back') || m === 'hair back' || layerId === 'Object_556') {
    category = 'hair';
    surfaceType = 'hair';
    labelTh = featured?.labelTh ?? 'ผมด้านหลัง (Hair Back)';
  } else if (m.includes('hair_bang') || m === 'hair bangs' || m.includes('hair')) {
    category = 'hair';
    surfaceType = 'hair';
    labelTh = featured?.labelTh ?? (m.includes('bang') ? 'ผมหน้าม้า (Hair Bangs)' : `ผม (${matName})`);
  } else if (m.includes('cloth_sleeve') || m === 'cloth sleeve' || layerId === 'Object_560') {
    category = 'clothing';
    surfaceType = 'cloth';
    labelTh = featured?.labelTh ?? 'แขนเสื้อ/ผ้าคลุม (Cloth Sleeve)';
  } else if (m.includes('cloth_legring') || layerId === 'Object_561') {
    category = 'clothing';
    surfaceType = 'cloth';
    labelTh = featured?.labelTh ?? 'สายรัด (Cloth LegRing)';
  } else if (m === 'glass shirt') {
    category = 'clothing';
    surfaceType = 'cloth';
    labelTh = featured?.labelTh ?? 'เสื้อคลุมใส (Glass Shirt)';
  } else if (m === 'cloth') {
    category = 'clothing';
    surfaceType = 'cloth';
    labelTh = featured?.labelTh ?? 'ผ้าคลุมหลัง (Cloth)';
  } else if (
    m.includes('glass') ||
    m.includes('star') ||
    m.includes('bag') ||
    m.includes('bottle') ||
    m.includes('flower') ||
    m.includes('hairpin') ||
    m.includes('hairring') ||
    m.includes('peal') ||
    m.includes('shell') ||
    m.includes('metal') ||
    m.includes('sticker')
  ) {
    category = 'clothing';
    surfaceType = isCloth ? 'cloth' : 'accessory';
    labelTh = featured?.labelTh ?? `เครื่องประดับ (${matName})`;
  } else if (m.includes('up_nail') || m === 'up skin') {
    category = 'body';
    surfaceType = 'skin';
    labelTh = 'ผิวลำตัวส่วนบน & แขน (Upper Skin)';
  } else if (m.includes('down_skin') || m === 'down skin') {
    category = 'body';
    surfaceType = 'skin';
    labelTh = 'ผิวช่วงล่าง & ขา (Lower Skin)';
  } else if (m === 'up' || m === 'up pants' || m === 'up glove' || m === 'up belt') {
    category = 'body';
    surfaceType = 'cloth';
    labelTh = `ชุดช่วงบน (${matName})`;
  } else if (
    m.includes('down_nail') ||
    m === 'down' ||
    m === 'down pants' ||
    m === 'down belt' ||
    m === 'down band' ||
    m === 'down shoe'
  ) {
    category = 'body';
    surfaceType = 'cloth';
    labelTh = `ชุดช่วงล่าง (${matName})`;
  } else if (m.includes('face_nevus') || m === 'face' || m === 'face+') {
    category = 'face';
    surfaceType = 'skin';
    labelTh = 'ใบหน้า (Face)';
  } else if (m.includes('eye')) {
    category = 'face';
    surfaceType = 'skin';
    labelTh = `ดวงตา (${matName})`;
  } else if (m.includes('facial') || m.includes('face') || m === 'material' || idLow.includes('face')) {
    category = 'face';
    surfaceType = 'skin';
    labelTh = `รายละเอียดใบหน้า (${matName || layerId})`;
  }

  return { labelTh, category, surfaceType };
}

function isIgnoredMesh(nodeName: string, matName: string, ignorePatterns: string[]): boolean {
  const combined = `${nodeName} ${matName}`.toLowerCase();
  return ignorePatterns.some((pat) => combined.includes(pat.toLowerCase()));
}

function isInternalOrganMesh(mesh: AbstractMesh, prefix: string): boolean {
  return mesh.name.startsWith(prefix) || (mesh.parent?.name?.startsWith(prefix) ?? false);
}

/** Configure Babylon Draco decoder paths cleanly for both compressed and standard glTF/GLB assets */
export function configureDracoSupport(): void {
  DracoCompression.Configuration = {
    decoder: {
      wasmUrl: 'https://cdn.babylonjs.com/draco_wasm_wrapper_gltf.js',
      wasmBinaryUrl: 'https://cdn.babylonjs.com/draco_decoder_gltf.wasm',
      fallbackUrl: 'https://cdn.babylonjs.com/draco_decoder_gltf.js',
    },
  };
}

export async function loadCharacterModel(
  scene: Scene,
  profile: CharacterProfileConfig,
  hiddenMeshesByDefault: string[],
  onProgress?: (pct: number) => void
): Promise<LoadedCharacter> {
  configureDracoSupport();

  const baseUrl = import.meta.env.BASE_URL.endsWith('/')
    ? import.meta.env.BASE_URL
    : `${import.meta.env.BASE_URL}/`;
  const modelsRootUrl = `${baseUrl}models/`;

  const result = await SceneLoader.ImportMeshAsync(
    '',
    modelsRootUrl,
    profile.modelFile,
    scene,
    (evt) => {
      if (evt.lengthComputable && onProgress) {
        onProgress(Math.round((evt.loaded / evt.total) * 100));
      }
    }
  );

  const rootNode = new TransformNode(`character_root_${profile.id}`, scene);
  const gltfRoot = result.meshes[0];
  if (gltfRoot) {
    gltfRoot.parent = rootNode;
  }

  const importedSkeletons: Skeleton[] = [...result.skeletons];
  for (const sk of importedSkeletons) {
    sk.prepare();
  }
  scene.render();

  const allRenderMeshes = result.meshes.filter(
    (m) => m.getTotalVertices() > 0 && m.name !== '__root__'
  );

  // Bake static rigs on CPU only when profile explicitly requests it (e.g., Z-up static rigged GLBs)
  const isStaticRig = result.animationGroups.length === 0;
  if (isStaticRig) {
    for (const abstractMesh of allRenderMeshes) {
      if (abstractMesh instanceof Mesh && abstractMesh.skeleton) {
        abstractMesh.computeWorldMatrix(true);
        if (profile.normalize.bakeStaticSkeleton) {
          abstractMesh.applySkeleton(abstractMesh.skeleton);
        }
        abstractMesh.skeleton = null;
        abstractMesh.refreshBoundingInfo(false, false);
      }
    }
  }

  // Partition ignored meshes, internal real 3D organ meshes, and outer body/hair/cloth meshes
  const outerMeshes: AbstractMesh[] = [];
  const internalMeshes: AbstractMesh[] = [];
  const ignoredMeshes: AbstractMesh[] = [];
  const organPrefix = profile.internalOrganPrefix ?? 'Organ_';

  for (const mesh of allRenderMeshes) {
    const matName = mesh.material?.name || '';
    if (isIgnoredMesh(mesh.name, matName, profile.ignoreMeshes)) {
      mesh.isVisible = false;
      mesh.isPickable = false;
      ignoredMeshes.push(mesh);
    } else if (profile.hasEmbeddedOrgans && isInternalOrganMesh(mesh, organPrefix)) {
      internalMeshes.push(mesh);
    } else {
      outerMeshes.push(mesh);
    }
  }

  // Apply facing rotation first if specified
  if (Math.abs(profile.normalize.rotateYRad) > 1e-4) {
    rootNode.rotation.y = profile.normalize.rotateYRad;
    rootNode.computeWorldMatrix(true);
  }

  // Compute raw height from outer body/face/shoe meshes ONLY (excluding flowing hair/cloth)
  const excludeBoundsPats = profile.normalize.boundsExcludePatterns.map((p) => p.toLowerCase());
  const boundsRefMeshes = outerMeshes.filter((m) => {
    const matLow = (m.material?.name || '').toLowerCase();
    const parLow = (m.parent?.name || '').toLowerCase();
    const selfLow = m.name.toLowerCase();
    return !excludeBoundsPats.some(
      (p) => matLow.includes(p) || parLow.includes(p) || selfLow.includes(p)
    );
  });
  const refList = boundsRefMeshes.length > 0 ? boundsRefMeshes : outerMeshes;

  let rawMinY = Infinity;
  let rawMaxY = -Infinity;
  for (const mesh of refList) {
    mesh.computeWorldMatrix(true);
    mesh.refreshBoundingInfo(!isStaticRig, true);
    const bi = mesh.getBoundingInfo().boundingBox;
    rawMinY = Math.min(rawMinY, bi.minimumWorld.y);
    rawMaxY = Math.max(rawMaxY, bi.maximumWorld.y);
  }

  const rawHeight = Number.isFinite(rawMinY) && rawMaxY - rawMinY > 0.1 ? rawMaxY - rawMinY : 1.62;
  const uniformScale = profile.normalize.targetHeight / rawHeight;

  if (Math.abs(uniformScale - 1) > 0.005) {
    rootNode.scaling.set(uniformScale, uniformScale, uniformScale);
  }
  rootNode.computeWorldMatrix(true);

  // Re-measure post-scale bounds to ground feet strictly at y = 0
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (const mesh of refList) {
    mesh.computeWorldMatrix(true);
    mesh.refreshBoundingInfo(false, false);
    const bi = mesh.getBoundingInfo().boundingBox;
    minX = Math.min(minX, bi.minimumWorld.x);
    minY = Math.min(minY, bi.minimumWorld.y);
    minZ = Math.min(minZ, bi.minimumWorld.z);
    maxX = Math.max(maxX, bi.maximumWorld.x);
    maxY = Math.max(maxY, bi.maximumWorld.y);
    maxZ = Math.max(maxZ, bi.maximumWorld.z);
  }

  if (!Number.isFinite(minY)) {
    minY = 0;
    maxY = profile.normalize.targetHeight;
    minX = -0.55;
    maxX = 0.55;
    minZ = -0.18;
    maxZ = 0.14;
  }

  rootNode.position.y = -minY;
  rootNode.computeWorldMatrix(true);

  const originalInternalMats = new Set<Material>();
  for (const m of internalMeshes) {
    if (m.material) {
      originalInternalMats.add(m.material);
    }
  }

  const embeddedOrgansRig =
    profile.hasEmbeddedOrgans && internalMeshes.length > 0
      ? buildEmbeddedOrgansRig(scene, gltfRoot ?? rootNode, internalMeshes)
      : undefined;

  for (const mesh of outerMeshes) {
    mesh.computeWorldMatrix(true);
    mesh.refreshBoundingInfo(false, false);
  }
  for (const mesh of internalMeshes) {
    mesh.computeWorldMatrix(true);
    mesh.refreshBoundingInfo(false, false);
  }

  const worldBounds = {
    min: new Vector3(minX, 0, minZ),
    max: new Vector3(maxX, maxY - minY, maxZ),
    size: new Vector3(maxX - minX, maxY - minY, maxZ - minZ),
  };

  // Locate spine transform node if rigged (supports English & Japanese/Chinese bone names)
  let spineNode: TransformNode | null = null;
  if (profile.calibration.spineReferenceBone) {
    spineNode =
      result.transformNodes.find((n) => n.name === profile.calibration.spineReferenceBone) ||
      result.transformNodes.find((n) => /spine|上半身/i.test(n.name)) ||
      null;
  }

  // Store original outer materials + transparency/depth baselines + baseline albedo for skin pallor
  const originalMaterials = new Map<AbstractMesh, Material | null>();
  const uniqueOriginalMats = new Set<Material>();
  const origMatStates = new Map<Material, OriginalOuterMatState>();
  const baseSkinAlbedos = new Map<Material, Color3>();

  const xrayMat = profile.hasEmbeddedOrgans
    ? null
    : createXRayHologramMaterial(`mat_xray_${profile.id}`, scene, 0.28);
  const xrayHairMat = profile.hasEmbeddedOrgans
    ? null
    : createXRayHologramMaterial(`mat_xray_hair_${profile.id}`, scene, 0.14);

  const layers: MeshLayerItem[] = [];
  const meshesByLayerId = new Map<string, AbstractMesh[]>();
  const bodyHitMeshes: AbstractMesh[] = [];
  const skinMaterials = new Set<Material>();

  outerMeshes.forEach((mesh, idx) => {
    const mat = mesh.material;
    originalMaterials.set(mesh, mat);
    if (mat) {
      uniqueOriginalMats.add(mat);
      if (!origMatStates.has(mat)) {
        origMatStates.set(mat, {
          alpha: mat.alpha,
          transparencyMode: mat instanceof PBRMaterial ? mat.transparencyMode : null,
          alphaMode: mat.alphaMode,
          disableDepthWrite: mat.disableDepthWrite,
          needDepthPrePass: mat.needDepthPrePass,
          backFaceCulling: mat.backFaceCulling,
        });
      }
      // Clean alpha sorting on transparent glass/eyelash materials
      if (mat instanceof PBRMaterial && mat.transparencyMode === PBRMaterial.PBRMATERIAL_ALPHABLEND) {
        mat.needDepthPrePass = false;
      }
    }
    mesh.renderingGroupId = 0;

    const matName = mat?.name || 'default';
    // Preserve Object_* layer IDs cleanly whether mesh itself or parent carries Object_* name
    const layerId = mesh.name.startsWith('Object_')
      ? mesh.name
      : mesh.parent?.name?.startsWith('Object_')
        ? mesh.parent.name
        : matName !== 'default'
          ? matName
          : mesh.name || `mesh_${idx}`;

    const { labelTh, category, surfaceType } = classifyMeshLayer(layerId, matName, profile);
    const shouldHide =
      hiddenMeshesByDefault.includes(layerId) ||
      hiddenMeshesByDefault.includes(mesh.name) ||
      hiddenMeshesByDefault.includes(matName);
    mesh.isVisible = !shouldHide;

    if (surfaceType === 'skin' && mat) {
      skinMaterials.add(mat);
      if (mat instanceof PBRMaterial && !baseSkinAlbedos.has(mat)) {
        baseSkinAlbedos.set(mat, mat.albedoColor.clone());
      } else if (mat instanceof StandardMaterial && !baseSkinAlbedos.has(mat)) {
        baseSkinAlbedos.set(mat, mat.diffuseColor.clone());
      }
    }

    // Core anatomical body/head meshes are pickable for bullet/stab/slash entry & exit raycasting
    const isCharacterBody = category === 'body' || category === 'face';
    mesh.isPickable = isCharacterBody;
    mesh.metadata = {
      isCharacterMesh: true,
      isCharacterBody,
      layerId,
      category,
      surfaceType,
      materialName: matName,
    };

    if (isCharacterBody) {
      bodyHitMeshes.push(mesh);
    }

    const list = meshesByLayerId.get(layerId) ?? [];
    list.push(mesh);
    meshesByLayerId.set(layerId, list);

    if (!layers.some((l) => l.id === layerId)) {
      layers.push({
        id: layerId,
        meshName: mesh.name,
        materialName: matName,
        labelTh,
        category,
        visible: mesh.isVisible,
      });
    }
  });

  let xrayEnabled = false;
  let xrayOpacity = 0.28;

  const isLegacyOuterAccessory = (mesh: AbstractMesh): boolean => {
    const matName = (originalMaterials.get(mesh)?.name || '').toLowerCase();
    return (
      matName.includes('hair') ||
      matName.includes('sleeve') ||
      matName.includes('legring') ||
      matName.includes('glass') ||
      matName === 'cloth'
    );
  };

  const isEmbeddedHairOrAccessory = (mesh: AbstractMesh): boolean => {
    const meta = mesh.metadata as { category?: string; surfaceType?: string } | null;
    if (meta?.category === 'hair' || meta?.category === 'clothing') return true;
    if (meta?.surfaceType === 'hair' || meta?.surfaceType === 'accessory') return true;
    return isLegacyOuterAccessory(mesh);
  };

  const restoreOuterMaterialState = (mat: Material) => {
    const orig = origMatStates.get(mat);
    if (!orig) return;
    mat.alpha = orig.alpha;
    mat.alphaMode = orig.alphaMode;
    mat.disableDepthWrite = orig.disableDepthWrite;
    mat.needDepthPrePass = orig.needDepthPrePass;
    mat.backFaceCulling = orig.backFaceCulling;
    if (mat instanceof PBRMaterial) {
      mat.transparencyMode = orig.transparencyMode;
    }
  };

  const applyOuterMeshXRayState = (mesh: AbstractMesh) => {
    if (!profile.hasEmbeddedOrgans) {
      if (xrayEnabled) {
        mesh.material = isLegacyOuterAccessory(mesh) ? xrayHairMat : xrayMat;
      } else {
        mesh.material = originalMaterials.get(mesh) ?? null;
      }
      mesh.renderingGroupId = 0;
      return;
    }

    const origMat = originalMaterials.get(mesh) ?? null;
    mesh.material = origMat;
    mesh.renderingGroupId = 0;

    if (!xrayEnabled || xrayOpacity >= 0.995) {
      mesh.layerMask = 0x0fffffff;
      mesh.visibility = 1.0;
      mesh.alphaIndex = Number.MAX_VALUE;
      if (origMat) {
        restoreOuterMaterialState(origMat);
      }
      return;
    }

    if (xrayOpacity <= 0.005) {
      // Hide visually at 0% opacity while keeping isVisible & isPickable untouched for raycasting
      mesh.layerMask = 0;
      mesh.visibility = 0;
      if (origMat) {
        restoreOuterMaterialState(origMat);
      }
      return;
    }

    const isExtra = isEmbeddedHairOrAccessory(mesh);
    const targetAlpha = isExtra ? Math.min(1, xrayOpacity * 0.65) : xrayOpacity;
    const isBodyOrFace =
      mesh.metadata?.category === 'body' || mesh.metadata?.category === 'face';

    mesh.layerMask = 0x0fffffff;
    mesh.visibility = 1.0;
    // Draw faded outer meshes strictly AFTER opaque (0) and translucent (10) internal organs
    mesh.alphaIndex = isExtra ? 110 : 100;

    if (origMat) {
      const orig = origMatStates.get(origMat);
      if (origMat instanceof PBRMaterial) {
        origMat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
      }
      origMat.alphaMode = Material.MATERIAL_ALPHABLEND;
      origMat.alpha = targetAlpha;
      origMat.disableDepthWrite = true;
      origMat.needDepthPrePass = false;
      origMat.backFaceCulling = isBodyOrFace ? true : (orig?.backFaceCulling ?? false);
    }
  };

  const setXRayMode = (enabled: boolean, opacity?: number) => {
    xrayEnabled = enabled;
    if (opacity !== undefined) {
      xrayOpacity = Math.max(0, Math.min(1, opacity));
    }

    if (xrayMat && xrayHairMat) {
      updateXRayOpacity(xrayMat, xrayOpacity);
      updateXRayOpacity(xrayHairMat, xrayOpacity * 0.45);
    }

    for (const mesh of outerMeshes) {
      applyOuterMeshXRayState(mesh);
    }
  };

  const setXRayTheme = (theme: BackgroundPreset) => {
    if (xrayMat) applyXRayTheme(xrayMat, theme);
    if (xrayHairMat) applyXRayTheme(xrayHairMat, theme);
  };

  const setLayerVisible = (layerId: string, visible: boolean) => {
    const meshes = meshesByLayerId.get(layerId);
    if (meshes) {
      for (const mesh of meshes) {
        mesh.isVisible = visible;
        if (visible) {
          applyOuterMeshXRayState(mesh);
        }
      }
    }
    const item = layers.find((l) => l.id === layerId);
    if (item) item.visible = visible;
  };

  const setAnimationPaused = (paused: boolean) => {
    for (const ag of result.animationGroups) {
      if (paused) ag.pause();
      else ag.play(true);
    }
  };

  // Smooth natural skin pallor (ATLS Class III-IV >30% blood loss -> pale/cool cyanotic tint)
  const pallorTarget = new Color3(0.76, 0.80, 0.84);
  const setSkinPallor = (amount01: number) => {
    const t = Math.max(0, Math.min(1, amount01));
    for (const mat of skinMaterials) {
      const base = baseSkinAlbedos.get(mat);
      if (!base) continue;
      if (mat instanceof PBRMaterial) {
        Color3.LerpToRef(base, pallorTarget, t * 0.55, mat.albedoColor);
      } else if (mat instanceof StandardMaterial) {
        Color3.LerpToRef(base, pallorTarget, t * 0.55, mat.diffuseColor);
      }
    }
  };

  const dispose = () => {
    setSkinPallor(0);
    for (const ag of result.animationGroups) {
      ag.dispose();
    }
    for (const sk of importedSkeletons) {
      sk.dispose();
    }
    embeddedOrgansRig?.dispose?.();
    for (const mesh of [...outerMeshes, ...internalMeshes, ...ignoredMeshes]) {
      if (!mesh.isDisposed()) {
        mesh.dispose(false, false);
      }
    }
    for (const mat of uniqueOriginalMats) {
      mat.dispose(true, true);
    }
    for (const mat of originalInternalMats) {
      mat.dispose(true, false);
    }
    xrayMat?.dispose(true, true);
    xrayHairMat?.dispose(true, true);
    rootNode.dispose(false, false);
  };

  setXRayMode(false, 0.28);

  return {
    profile,
    rootNode,
    meshes: outerMeshes,
    bodyHitMeshes,
    layers,
    spineNode,
    embeddedOrgansRig,
    animationGroups: result.animationGroups,
    worldBounds,
    setXRayMode,
    setXRayTheme,
    setLayerVisible,
    setAnimationPaused,
    setSkinPallor,
    getXRayState: () => ({ enabled: xrayEnabled, opacity: xrayOpacity }),
    dispose,
  };
}
