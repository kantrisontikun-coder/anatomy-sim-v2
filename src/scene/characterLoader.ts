import {
  AbstractMesh,
  AnimationGroup,
  Color3,
  DracoCompression,
  LoadAssetContainerAsync,
  Material,
  Mesh,
  PBRMaterial,
  Scene,
  Skeleton,
  StandardMaterial,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import '@babylonjs/loaders/glTF';
import { resolveModelAssetUrl } from '../config/modelsConfig';
import type {
  BackgroundPreset,
  CharacterProfileConfig,
  MeshClass,
  MeshLayerItem,
  SurfaceType,
} from '../types';
import {
  classifyByStandardPrefix,
  classifyOuterMesh,
  isAnatomyOrganMesh,
  prefixLayerClass,
  prepareClothingAlphaTexels,
  prepareMixedMeshTexels,
  rememberAuthoredMaterialAlpha,
  usesStandardPrefixScheme,
} from './meshClassifier';
import { buildEmbeddedOrgansRig } from './embeddedOrganMapper';
import { applyXRayTheme, createXRayHologramMaterial, updateXRayOpacity } from './materials';
import type { BuiltOrgansRig } from './organBuilder';

export interface LoadedCharacter {
  profile: CharacterProfileConfig;
  rootNode: TransformNode;
  meshes: AbstractMesh[];
  internalMeshes: readonly AbstractMesh[];
  ignoredMeshes: readonly AbstractMesh[];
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

  const mRaw = matName.toLowerCase().trim();
  const m = mRaw.replace(/\.\d+$/, '');
  const idLow = layerId.toLowerCase().trim();

  // Surface type classification (skin vs cloth vs hair vs accessory)
  const isSkin = profile.surfaceTypes.skinMeshes.some((p) => {
    const pLow = p.toLowerCase();
    return mRaw === pLow || m === pLow || mRaw.includes(pLow) || m.includes(pLow);
  });
  const isCloth = profile.surfaceTypes.clothMeshes.some((p) => {
    const pLow = p.toLowerCase();
    return mRaw === pLow || m === pLow || mRaw.includes(pLow) || m.includes(pLow);
  });

  let category: MeshLayerItem['category'] = 'body';
  let surfaceType: SurfaceType = isSkin ? 'skin' : isCloth ? 'cloth' : 'accessory';
  let labelTh = featured?.labelTh ?? `${matName || layerId}`;

  if (m.includes('hair_back') || m === 'hair back' || m === 'hair back+' || layerId === 'Object_556') {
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
  } else if (m === 'cloth' || m.startsWith('cloth ') || m.startsWith('alpha ')) {
    category = 'clothing';
    surfaceType = 'cloth';
    labelTh = featured?.labelTh ?? `ผ้าคลุม/ชุด (${matName})`;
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
    m.includes('sticker') ||
    m.includes('jade') ||
    m.includes('rope') ||
    m.includes('silver') ||
    m.includes('armring') ||
    m.includes('zanzi') ||
    m.includes('ear') ||
    m.includes('horn')
  ) {
    category = 'clothing';
    surfaceType = isCloth ? 'cloth' : 'accessory';
    labelTh = featured?.labelTh ?? `เครื่องประดับ (${matName})`;
  } else if (m.includes('up_nail') || m === 'up skin' || m === 'up nail') {
    category = 'body';
    surfaceType = 'skin';
    labelTh = 'ผิวลำตัวส่วนบน & แขน (Upper Skin)';
  } else if (m.includes('down_skin') || m === 'down skin') {
    category = 'body';
    surfaceType = 'skin';
    labelTh = 'ผิวช่วงล่าง & ขา (Lower Skin)';
  } else if (
    m === 'up' ||
    m === 'up pants' ||
    m === 'up glove' ||
    m === 'up belt' ||
    m === 'up sleeve' ||
    m === 'up in'
  ) {
    category = 'body';
    surfaceType = 'cloth';
    labelTh = `ชุดช่วงบน (${matName})`;
  } else if (
    m.includes('down_nail') ||
    m === 'down' ||
    m === 'down pants' ||
    m === 'down belt' ||
    m === 'down band' ||
    m === 'down shoe' ||
    m === 'down sock'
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

function isIgnoredMesh(
  nodeName: string,
  matName: string,
  ignorePatterns: string[],
  ignoreTextMaterial = false
): boolean {
  if (ignoreTextMaterial && matName.trim().toLowerCase() === 'text') {
    return true;
  }
  const combined = `${nodeName} ${matName}`.toLowerCase();
  return ignorePatterns.some((pat) => combined.includes(pat.toLowerCase()));
}

let dracoConfigured = false;

/** Configure Babylon Draco decoder paths cleanly for both compressed and standard glTF/GLB assets */
export function configureDracoSupport(): void {
  if (dracoConfigured) return;
  dracoConfigured = true;
  DracoCompression.Configuration = {
    decoder: {
      wasmUrl: 'https://cdn.babylonjs.com/draco_wasm_wrapper_gltf.js',
      wasmBinaryUrl: 'https://cdn.babylonjs.com/draco_decoder_gltf.wasm',
      fallbackUrl: 'https://cdn.babylonjs.com/draco_decoder_gltf.js',
      numWorkers: 0,
    },
  };
}

interface GltfJsonLike {
  scene?: number;
  scenes?: Array<{ nodes?: number[] }>;
  nodes?: Array<{
    name?: string;
    mesh?: number;
    skin?: number;
    children?: number[];
  }>;
  meshes?: Array<{
    primitives?: Array<{ material?: number }>;
  }>;
  materials?: Array<{ name?: string }>;
  skins?: unknown[];
  animations?: unknown[];
}

export async function loadCharacterModel(
  scene: Scene,
  profile: CharacterProfileConfig,
  hiddenMeshesByDefault: string[],
  onProgress?: (pct: number) => void,
  onBeforeAddToScene?: () => void,
  onStage?: (stageTh: string) => void
): Promise<LoadedCharacter> {
  configureDracoSupport();

  const { rootUrl: modelsRootUrl, fileName: modelFileName } = resolveModelAssetUrl(
    profile.modelPath ?? `./models/${profile.modelFile}`
  );

  const assetUrl = encodeURI(`${modelsRootUrl}${modelFileName}`);
  onStage?.('กำลังดาวน์โหลดโมเดล 3 มิติ...');
  onProgress?.(10);

  const response = await fetch(assetUrl);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} (${assetUrl})`);
  }
  const glbBytes = new Uint8Array(await response.arrayBuffer());
  onProgress?.(55);
  onStage?.('กำลังถอดรหัสโครงสร้างและอวัยวะ 3 มิติ...');

  const strippedSkinnedNodeNames = new Set<string>();
  const spineBone = profile.calibration.spineReferenceBone;

  const container = await LoadAssetContainerAsync(glbBytes, scene, {
    pluginExtension: '.glb',
    pluginOptions: {
      gltf: {
        onParsed: (loaderData) => {
          const gltfJson = loaderData.json as GltfJsonLike | undefined;
          if (!gltfJson || !Array.isArray(gltfJson.nodes)) {
            onStage?.('กำลังถอดรหัสเมชและพื้นผิว 3 มิติ...');
            return;
          }

          const hasNoAnimations =
            !Array.isArray(gltfJson.animations) || gltfJson.animations.length === 0;

          if (
            profile.ignoreTextMaterial === true &&
            Array.isArray(gltfJson.materials) &&
            Array.isArray(gltfJson.meshes)
          ) {
            const textMatIndices = new Set<number>();
            gltfJson.materials.forEach((m, i) => {
              if ((m.name || '').trim().toLowerCase() === 'text') {
                textMatIndices.add(i);
              }
            });
            if (textMatIndices.size > 0) {
              const allTextMeshIndices = new Set<number>();
              gltfJson.meshes.forEach((m, i) => {
                if (
                  Array.isArray(m.primitives) &&
                  m.primitives.length > 0 &&
                  m.primitives.every(
                    (p) => p.material !== undefined && textMatIndices.has(p.material)
                  )
                ) {
                  allTextMeshIndices.add(i);
                }
              });
              if (allTextMeshIndices.size > 0) {
                for (const node of gltfJson.nodes) {
                  if (node.mesh !== undefined && allTextMeshIndices.has(node.mesh)) {
                    delete node.mesh;
                  }
                }
              }
            }
          }

          if (profile.normalize.reparentSkinnedToGltfRoot === true && hasNoAnimations) {
            for (const node of gltfJson.nodes) {
              if (node.skin !== undefined) {
                if (node.mesh !== undefined && node.name) {
                  strippedSkinnedNodeNames.add(node.name);
                }
                delete node.skin;
              }
            }
            delete gltfJson.skins;
          }

          const hasNoSkins = !Array.isArray(gltfJson.skins) || gltfJson.skins.length === 0;
          if (
            (profile.ignoreTextMaterial === true ||
              profile.normalize.reparentSkinnedToGltfRoot === true) &&
            hasNoAnimations &&
            hasNoSkins &&
            Array.isArray(gltfJson.scenes)
          ) {
            const nodes = gltfJson.nodes;
            const memo = new Map<number, boolean>();
            const hasKept = (idx: number): boolean => {
              const cached = memo.get(idx);
              if (cached !== undefined) return cached;
              memo.set(idx, false);
              const n = nodes[idx];
              if (!n) return false;
              let keep = n.mesh !== undefined || (Boolean(spineBone) && n.name === spineBone);
              if (Array.isArray(n.children)) {
                const keptChildren: number[] = [];
                for (const c of n.children) {
                  if (hasKept(c)) keptChildren.push(c);
                }
                n.children = keptChildren;
                if (keptChildren.length > 0) keep = true;
              }
              memo.set(idx, keep);
              return keep;
            };
            const activeScene = gltfJson.scenes[gltfJson.scene ?? 0];
            if (activeScene && Array.isArray(activeScene.nodes)) {
              activeScene.nodes = activeScene.nodes.filter((r) => hasKept(r));
            }
          }

          onStage?.('กำลังถอดรหัสเมชและพื้นผิว 3 มิติ...');
        },
      },
    },
  });

  // KHR_materials_unlit (Qingxiao GLBs) makes Babylon render PBR materials flat/self-lit, ignoring
  // scene + time-of-day lighting. Convert them to lit PBR; albedo, alpha, cutoff, culling stay untouched.
  for (const m of container.materials) {
    if (!(m instanceof PBRMaterial) || !m.unlit) continue;
    m.unlit = false;
    m.disableLighting = false;
    m.emissiveColor = Color3.Black();
    m.emissiveTexture = null;
    // glTF defaults (metallic 1) would render black once lit; use matte dielectric like the other characters
    m.metallic = 0;
    m.roughness = 0.85;
  }

  onProgress?.(90);
  onStage?.('กำลังจัดวางและปรับขนาดโมเดล...');
  onBeforeAddToScene?.();
  container.addAllToScene();

  const rootNode = new TransformNode(`character_root_${profile.id}`, scene);
  const gltfRoot = container.meshes[0];
  if (gltfRoot) {
    gltfRoot.parent = rootNode;
  }

  const importedSkeletons: Skeleton[] = [...container.skeletons];
  const isStaticRig = container.animationGroups.length === 0;
  if (isStaticRig && profile.normalize.bakeStaticSkeleton && importedSkeletons.length > 0) {
    for (const sk of importedSkeletons) {
      sk.prepare();
    }
    scene.render();
  }

  const allRenderMeshes = container.meshes.filter(
    (m) => m.getTotalVertices() > 0 && m.name !== '__root__'
  );

  // Bake static rigs on CPU or reparent identity-skinned meshes to gltfRoot when configured
  if (isStaticRig) {
    for (const abstractMesh of allRenderMeshes) {
      const wasStrippedSkinned =
        profile.normalize.reparentSkinnedToGltfRoot === true &&
        (strippedSkinnedNodeNames.has(abstractMesh.name) ||
          (abstractMesh.parent !== null && strippedSkinnedNodeNames.has(abstractMesh.parent.name)));
      if (abstractMesh instanceof Mesh && (abstractMesh.skeleton || wasStrippedSkinned)) {
        abstractMesh.computeWorldMatrix(true);
        if (profile.normalize.bakeStaticSkeleton && abstractMesh.skeleton) {
          abstractMesh.applySkeleton(abstractMesh.skeleton);
          abstractMesh.skeleton = null;
          abstractMesh.refreshBoundingInfo(false, false);
        } else if (profile.normalize.reparentSkinnedToGltfRoot && gltfRoot) {
          abstractMesh.skeleton = null;
          abstractMesh.parent = gltfRoot;
          abstractMesh.position.set(0, 0, 0);
          abstractMesh.rotationQuaternion = null;
          abstractMesh.rotation.set(0, 0, 0);
          abstractMesh.scaling.set(1, 1, 1);
          abstractMesh.computeWorldMatrix(true);
          abstractMesh.refreshBoundingInfo(false, false);
        } else {
          abstractMesh.skeleton = null;
          abstractMesh.refreshBoundingInfo(false, false);
        }
      }
    }
    if (importedSkeletons.length > 0) {
      for (const sk of importedSkeletons) {
        sk.dispose();
      }
      importedSkeletons.length = 0;
    }
  }

  // Partition ignored meshes, internal real 3D organ meshes, and outer body/hair/cloth meshes
  const outerMeshes: AbstractMesh[] = [];
  const internalMeshes: AbstractMesh[] = [];
  const ignoredMeshes: AbstractMesh[] = [];

  for (const mesh of allRenderMeshes) {
    const matName = mesh.material?.name || '';
    if (isIgnoredMesh(mesh.name, matName, profile.ignoreMeshes, profile.ignoreTextMaterial === true)) {
      mesh.isVisible = false;
      mesh.isPickable = false;
      mesh.layerMask = 0;
      ignoredMeshes.push(mesh);
    } else if (isAnatomyOrganMesh(mesh, profile)) {
      internalMeshes.push(mesh);
    } else {
      outerMeshes.push(mesh);
    }
  }

  // Standard Blender prefix scheme (archetype system): classify outer meshes by prefix before legacy tables
  const prefixMode = usesStandardPrefixScheme(outerMeshes, profile);
  const prefixRoleOf = (mesh: AbstractMesh) => (prefixMode ? classifyByStandardPrefix(mesh) : null);

  // Real 3D anatomy present → never build procedural organs, X-Ray fades only the outer shell
  const hasEmbeddedOrgans = internalMeshes.length > 0;
  if (profile.hasEmbeddedOrgans && !hasEmbeddedOrgans) {
    console.warn(`[characterLoader] ${profile.id}: no 3D organ meshes detected, using procedural organs`);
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
  // Prefix mode: stand the anatomy (SKIN_* + SUIT_TIGHT_*) on the floor; loose cloth, hair, outline hulls
  // and cosmetic shells never drive height or grounding.
  const prefixBodyRefs = prefixMode
    ? boundsRefMeshes.filter((m) => {
        const role = classifyByStandardPrefix(m);
        return role === 'skin' || role === 'suit_tight';
      })
    : [];
  const refList =
    prefixBodyRefs.length > 0 ? prefixBodyRefs : boundsRefMeshes.length > 0 ? boundsRefMeshes : outerMeshes;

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
  const modelScaleMult = profile.modelScale ?? 1;
  const modelYOffset = profile.modelYOffset ?? 0;
  const uniformScale = (profile.normalize.targetHeight / rawHeight) * modelScaleMult;

  if (Math.abs(uniformScale - 1) > 0.005) {
    rootNode.scaling.set(uniformScale, uniformScale, uniformScale);
  }
  rootNode.computeWorldMatrix(true);

  // Re-measure post-scale bounds to ground feet strictly at y = 0 (+ yOffset)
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
    maxY = profile.normalize.targetHeight * modelScaleMult;
    minX = -0.55;
    maxX = 0.55;
    minZ = -0.18;
    maxZ = 0.14;
  }

  rootNode.position.y = -minY + modelYOffset;
  rootNode.computeWorldMatrix(true);

  const originalInternalMats = new Set<Material>();
  for (const m of internalMeshes) {
    if (m.material) {
      originalInternalMats.add(m.material);
    }
  }

  const embeddedOrgansRig =
    hasEmbeddedOrgans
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
    min: new Vector3(minX, modelYOffset, minZ),
    max: new Vector3(maxX, maxY - minY + modelYOffset, maxZ),
    size: new Vector3(maxX - minX, maxY - minY, maxZ - minZ),
  };

  // Locate spine transform node if rigged (supports English & Japanese/Chinese bone names)
  let spineNode: TransformNode | null = null;
  if (profile.calibration.spineReferenceBone) {
    spineNode =
      container.transformNodes.find((n) => n.name === profile.calibration.spineReferenceBone) ||
      container.transformNodes.find((n) => /spine|上半身/i.test(n.name)) ||
      null;
  }

  // Store original outer materials + transparency/depth baselines + baseline albedo for skin pallor
  const originalMaterials = new Map<AbstractMesh, Material | null>();
  const uniqueOriginalMats = new Set<Material>();
  const origMatStates = new Map<Material, OriginalOuterMatState>();
  const baseSkinAlbedos = new Map<Material, Color3>();

  const xrayMat = hasEmbeddedOrgans
    ? null
    : createXRayHologramMaterial(`mat_xray_${profile.id}`, scene, 0.28);
  const xrayHairMat = hasEmbeddedOrgans
    ? null
    : createXRayHologramMaterial(`mat_xray_hair_${profile.id}`, scene, 0.14);

  const layers: MeshLayerItem[] = [];
  const meshesByLayerId = new Map<string, AbstractMesh[]>();
  const bodyHitMeshes: AbstractMesh[] = [];
  const skinMaterials = new Set<Material>();
  const meshClassCounts: Record<MeshClass, number> = {
    clothing: 0,
    flesh: 0,
    organ: internalMeshes.length,
    mixed: 0,
    cosmetic: 0,
  };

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
    const prefixRole = prefixRoleOf(mesh);
    // Prefix meshes are keyed by their own (stripped) mesh name: prefix GLBs share materials across roles.
    // Otherwise preserve Object_* layer IDs cleanly whether mesh itself or parent carries Object_* name
    const layerId = prefixRole
      ? mesh.name.replace(/_primitive\d+$/i, '')
      : mesh.name.startsWith('Object_')
        ? mesh.name
        : mesh.parent?.name?.startsWith('Object_')
          ? mesh.parent.name
          : matName !== 'default'
            ? matName
            : mesh.name || `mesh_${idx}`;

    let labelTh: string;
    let category: MeshLayerItem['category'];
    let meshClass: MeshClass;
    let surfaceType: SurfaceType;
    if (prefixRole) {
      const pc = prefixLayerClass(prefixRole, layerId);
      const featured = profile.toggleableLayers.find((t) => t.id === layerId);
      labelTh = featured?.labelTh ?? pc.labelTh;
      category = pc.category;
      surfaceType = pc.surfaceType;
      // Explicit per-mesh overrides still win over the prefix
      const override = profile.meshClassOverrides?.[layerId];
      meshClass = override && override !== 'organ' ? override : pc.meshClass;
    } else {
      const classified = classifyMeshLayer(layerId, matName, profile);
      labelTh = classified.labelTh;
      category = classified.category;
      meshClass = classifyOuterMesh(mesh, profile, category, classified.surfaceType);
      surfaceType = classified.surfaceType;
      const hairNames = profile.hairMeshNames;
      if (hairNames && (hairNames.includes(mesh.name) || hairNames.includes(mesh.parent?.name ?? '') || hairNames.includes(layerId))) {
        category = 'hair';
        surfaceType = 'hair';
        labelTh = profile.toggleableLayers.find((t) => t.id === layerId)?.labelTh ?? `ผม (${layerId})`;
        if (meshClass === 'flesh' || meshClass === 'mixed') meshClass = 'clothing';
      }
      if (meshClass === 'flesh' && surfaceType !== 'skin' && category !== 'hair') surfaceType = 'skin';
      if (meshClass === 'clothing' && surfaceType === 'skin') surfaceType = 'cloth';
    }
    meshClassCounts[meshClass] += 1;
    rememberAuthoredMaterialAlpha(mesh);
    if (meshClass === 'mixed') {
      void prepareMixedMeshTexels(mesh);
    } else if (meshClass === 'clothing') {
      void prepareClothingAlphaTexels(mesh);
    }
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

    // Only FLESH (and mixed skin/garment atlases, resolved per hit) is pickable for bullet/stab/slash
    // entry & exit raycasting; clothing/hair/accessories are passed through to flesh/organs behind.
    const isCharacterBody = meshClass === 'flesh' || meshClass === 'mixed';
    mesh.isPickable = isCharacterBody;
    mesh.metadata = {
      isCharacterMesh: true,
      isCharacterBody,
      layerId,
      category,
      surfaceType,
      meshClass,
      materialName: matName,
      // Standard-prefix role (`suit_tight`, `cloth_loose`, `outline`, ...) when the GLB uses the prefix scheme
      prefixRole: prefixRole ?? undefined,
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
    const matName = (originalMaterials.get(mesh)?.name || '').toLowerCase().replace(/\.\d+$/, '');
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
    if (mesh.metadata?.userHidden === true) {
      mesh.isVisible = false;
      mesh.isPickable = false;
      mesh.layerMask = 0;
      return;
    }

    if (!hasEmbeddedOrgans) {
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
    for (const ag of container.animationGroups) {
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
    for (const ag of container.animationGroups) {
      ag.dispose();
    }
    for (const sk of importedSkeletons) {
      sk.dispose();
    }
    embeddedOrgansRig?.dispose?.();
    const allOwnedMeshes = new Set<AbstractMesh>([
      ...container.meshes,
      ...outerMeshes,
      ...internalMeshes,
      ...ignoredMeshes,
    ]);
    for (const mesh of allOwnedMeshes) {
      if (!mesh.isDisposed()) {
        mesh.dispose(false, false);
      }
    }
    const allOwnedMats = new Set<Material>([
      ...uniqueOriginalMats,
      ...originalInternalMats,
      ...container.materials,
    ]);
    for (const mat of allOwnedMats) {
      mat.dispose(true, true);
    }
    for (const tex of container.textures) {
      if (scene.textures.includes(tex)) {
        tex.dispose();
      }
    }
    for (const tn of container.transformNodes) {
      if (!tn.isDisposed()) {
        tn.dispose(false, false);
      }
    }
    xrayMat?.dispose(true, true);
    xrayHairMat?.dispose(true, true);
    if (!rootNode.isDisposed()) {
      rootNode.dispose(false, false);
    }
  };

  console.info(
    `[characterLoader] ${profile.id} mesh classes${prefixMode ? ` (prefix archetype: ${profile.archetype ?? 'auto'})` : ''}`,
    meshClassCounts
  );

  setXRayMode(false, 0.28);
  onProgress?.(100);

  return {
    profile,
    rootNode,
    meshes: outerMeshes,
    internalMeshes,
    ignoredMeshes,
    bodyHitMeshes,
    layers,
    spineNode,
    embeddedOrgansRig,
    animationGroups: container.animationGroups,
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
