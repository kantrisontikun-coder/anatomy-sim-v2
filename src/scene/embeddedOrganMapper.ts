import {
  AbstractMesh,
  Color3,
  Constants,
  Material,
  Mesh,
  PBRMaterial,
  Scene,
  StandardMaterial,
  TransformNode,
} from '@babylonjs/core';
import type { OrganId } from '../types';
import type { BuiltOrgansRig, OrganDamageLevel } from './organBuilder';

export interface EmbeddedOrganSpec {
  readonly organId: OrganId | null;
  readonly isOrgan: boolean;
  readonly isSkeleton: boolean;
  readonly isMembrane?: boolean;
  readonly organSide?: 'left' | 'right';
  readonly isCompositeCranialThoracic?: boolean;
}

/**
 * Exact verified 1:1 mapping for all 71 `Organ_Object_*` meshes in `Chisa_Anatomy_v01.glb`.
 *
 * Coordinate convention after Babylon glTF RH->LH root flip:
 * - glTF -X -> Babylon +X (anatomical right)
 * - glTF +X -> Babylon -X (anatomical left)
 */
export const EMBEDDED_ORGAN_MAP: Readonly<Record<string, EmbeddedOrganSpec>> = {
  // --- Lungs & Tracheobronchial Tree ---
  Organ_Object_62: { organId: 'lungs', isOrgan: true, isSkeleton: false, organSide: 'right' },
  Organ_Object_63: { organId: 'lungs', isOrgan: true, isSkeleton: false },
  Organ_Object_64: { organId: 'lungs', isOrgan: true, isSkeleton: false, organSide: 'left' },
  Organ_Object_2: { organId: 'lungs', isOrgan: true, isSkeleton: false },

  // --- Esophagus / Pharyngeal Mucosa ---
  Organ_Object_49: { organId: 'esophagus', isOrgan: true, isSkeleton: false },
  Organ_Object_67: { organId: 'esophagus', isOrgan: true, isSkeleton: false },

  // --- Liver ---
  Organ_Object_70: { organId: 'liver', isOrgan: true, isSkeleton: false },
  Organ_Object_72: { organId: 'liver', isOrgan: true, isSkeleton: false },
  Organ_Object_74: { organId: 'liver', isOrgan: true, isSkeleton: false },
  Organ_Object_75: { organId: 'liver', isOrgan: true, isSkeleton: false },

  // --- Stomach ---
  Organ_Object_71: { organId: 'stomach', isOrgan: true, isSkeleton: false },
  Organ_Object_73: { organId: 'stomach', isOrgan: true, isSkeleton: false },

  // --- Spleen ---
  Organ_Object_76: { organId: 'spleen', isOrgan: true, isSkeleton: false },

  // --- Gallbladder / Biliary Ducts ---
  'Organ_Object_4.001': { organId: 'gallbladder', isOrgan: true, isSkeleton: false },

  // --- Pancreas / Glandular Structures ---
  Organ_Object_52: { organId: 'pancreas', isOrgan: true, isSkeleton: false },

  // --- Small Intestine ---
  Organ_Object_54: { organId: 'smallIntestine', isOrgan: true, isSkeleton: false },
  Organ_Object_55: { organId: 'smallIntestine', isOrgan: true, isSkeleton: false },
  Organ_Object_56: { organId: 'smallIntestine', isOrgan: true, isSkeleton: false },

  // --- Large Intestine ---
  Organ_Object_53: { organId: 'largeIntestine', isOrgan: true, isSkeleton: false },
  Organ_Object_57: { organId: 'largeIntestine', isOrgan: true, isSkeleton: false },

  // --- Cranial Vault (maps cranial hits to 'brain') ---
  Organ_Object_8: { organId: 'brain', isOrgan: true, isSkeleton: true },
  Organ_Object_79: { organId: 'brain', isOrgan: true, isSkeleton: true },

  // --- Spine & Intervertebral Cartilage ---
  Organ_Object_34: { organId: 'spine', isOrgan: true, isSkeleton: true },
  Organ_Object_35: { organId: 'spine', isOrgan: true, isSkeleton: true },
  Organ_Object_36: { organId: 'spine', isOrgan: true, isSkeleton: true },
  Organ_Object_37: { organId: 'spine', isOrgan: true, isSkeleton: true },
  Organ_Object_48: { organId: 'spine', isOrgan: true, isSkeleton: true },

  // --- Thoracic Ribcage, Clavicles, Scapulae & Costal Cartilage ---
  Organ_Object_12: { organId: 'ribcage', isOrgan: true, isSkeleton: true },
  Organ_Object_13: { organId: 'ribcage', isOrgan: true, isSkeleton: true },
  Organ_Object_14: { organId: 'ribcage', isOrgan: true, isSkeleton: true },
  Organ_Object_15: { organId: 'ribcage', isOrgan: true, isSkeleton: true },
  Organ_Object_16: { organId: 'ribcage', isOrgan: true, isSkeleton: true },
  Organ_Object_22: { organId: 'ribcage', isOrgan: true, isSkeleton: true },
  Organ_Object_23: { organId: 'ribcage', isOrgan: true, isSkeleton: true },
  Organ_Object_24: { organId: 'ribcage', isOrgan: true, isSkeleton: true },
  Organ_Object_28: { organId: 'ribcage', isOrgan: true, isSkeleton: true },
  Organ_Object_29: { organId: 'ribcage', isOrgan: true, isSkeleton: true },
  Organ_Object_30: { organId: 'ribcage', isOrgan: true, isSkeleton: true },
  Organ_Object_31: { organId: 'ribcage', isOrgan: true, isSkeleton: true },
  Organ_Object_32: { organId: 'ribcage', isOrgan: true, isSkeleton: true },
  Organ_Object_44: { organId: 'ribcage', isOrgan: true, isSkeleton: true },
  Organ_Object_45: { organId: 'ribcage', isOrgan: true, isSkeleton: true },
  Organ_Object_47: { organId: 'ribcage', isOrgan: true, isSkeleton: true },

  // --- Composite Cranial-Thoracic Bone/Cartilage Batches (resolved by hit world Y) ---
  Organ_Object_10: {
    organId: 'ribcage',
    isOrgan: true,
    isSkeleton: true,
    isCompositeCranialThoracic: true,
  },
  Organ_Object_11: {
    organId: 'ribcage',
    isOrgan: true,
    isSkeleton: true,
    isCompositeCranialThoracic: true,
  },
  Organ_Object_17: {
    organId: 'ribcage',
    isOrgan: true,
    isSkeleton: true,
    isCompositeCranialThoracic: true,
  },
  Organ_Object_18: {
    organId: 'ribcage',
    isOrgan: true,
    isSkeleton: true,
    isCompositeCranialThoracic: true,
  },
  Organ_Object_19: {
    organId: 'ribcage',
    isOrgan: true,
    isSkeleton: true,
    isCompositeCranialThoracic: true,
  },
  Organ_Object_20: {
    organId: 'ribcage',
    isOrgan: true,
    isSkeleton: true,
    isCompositeCranialThoracic: true,
  },
  Organ_Object_21: {
    organId: 'ribcage',
    isOrgan: true,
    isSkeleton: true,
    isCompositeCranialThoracic: true,
  },
  Organ_Object_43: {
    organId: 'ribcage',
    isOrgan: true,
    isSkeleton: true,
    isCompositeCranialThoracic: true,
  },

  // --- Supporting Skeletal Visuals (visible in X-Ray when Skeleton ON, non-pickable) ---
  Organ_Object_3: { organId: null, isOrgan: false, isSkeleton: true },
  Organ_Object_9: { organId: null, isOrgan: false, isSkeleton: true },
  'Organ_Object_9.001': { organId: null, isOrgan: false, isSkeleton: true },
  'Organ_Object_9.002': { organId: null, isOrgan: false, isSkeleton: true },
  'Organ_Object_9.003': { organId: null, isOrgan: false, isSkeleton: true },
  'Organ_Object_9.004': { organId: null, isOrgan: false, isSkeleton: true },
  Organ_Object_25: { organId: null, isOrgan: false, isSkeleton: true },
  Organ_Object_26: { organId: null, isOrgan: false, isSkeleton: true },
  Organ_Object_38: { organId: null, isOrgan: false, isSkeleton: true },
  Organ_Object_39: { organId: null, isOrgan: false, isSkeleton: true },
  Organ_Object_46: { organId: null, isOrgan: false, isSkeleton: true },
  Organ_Object_80: { organId: null, isOrgan: false, isSkeleton: true },
  Organ_Object_81: { organId: null, isOrgan: false, isSkeleton: true },
  Organ_Object_82: { organId: null, isOrgan: false, isSkeleton: true },

  // --- Supporting Membranes / Ligaments / Pelvic Floor Muscle (visible in X-Ray, non-pickable) ---
  Organ_Object_59: { organId: null, isOrgan: false, isSkeleton: false, isMembrane: true },
  Organ_Object_60: { organId: null, isOrgan: false, isSkeleton: false, isMembrane: true },
  Organ_Object_61: { organId: null, isOrgan: false, isSkeleton: false, isMembrane: true },
  Organ_Object_69: { organId: null, isOrgan: false, isSkeleton: false, isMembrane: true },
  Organ_Object_77: { organId: null, isOrgan: false, isSkeleton: false, isMembrane: true },
  Organ_Object_78: { organId: null, isOrgan: false, isSkeleton: false, isMembrane: true },
};

const ALL_ORGAN_IDS: readonly OrganId[] = [
  'brain',
  'heart',
  'lungs',
  'aorta',
  'esophagus',
  'stomach',
  'liver',
  'gallbladder',
  'spleen',
  'pancreas',
  'duodenum',
  'smallIntestine',
  'largeIntestine',
  'kidneys',
  'spine',
  'ribcage',
];

const DAMAGE_RANK: Record<OrganDamageLevel, number> = {
  none: 0,
  shockwave: 1,
  fragment: 2,
  direct: 3,
};

function inferFallbackSpec(mesh: AbstractMesh): EmbeddedOrganSpec {
  const matLow = (mesh.material?.name || '').toLowerCase();
  const nodeLow = `${mesh.name} ${mesh.parent?.name || ''}`.toLowerCase();
  const combined = `${nodeLow} ${matLow}`;

  if (
    combined.includes('omentum') ||
    combined.includes('omental') ||
    combined.includes('peritoneum') ||
    combined.includes('mesentery') ||
    combined.includes('mesocolon') ||
    combined.includes('meso-appendix') ||
    combined.includes('pleura') ||
    combined.includes('taenia') ||
    combined.includes('ligament') ||
    combined.includes('muscle')
  ) {
    return { organId: null, isOrgan: false, isSkeleton: false, isMembrane: true };
  }
  if (combined.includes('heart')) {
    return { organId: 'heart', isOrgan: true, isSkeleton: false };
  }
  if (combined.includes('aorta') || combined.includes('vena')) {
    return { organId: 'aorta', isOrgan: true, isSkeleton: false };
  }
  if (combined.includes('lung') || combined.includes('trachea') || combined.includes('bronch')) {
    const organSide = combined.includes('left')
      ? 'left'
      : combined.includes('right')
        ? 'right'
        : undefined;
    return { organId: 'lungs', isOrgan: true, isSkeleton: false, organSide };
  }
  if (combined.includes('esophagus') || combined.includes('oesophagus') || matLow.includes('mucosa')) {
    return { organId: 'esophagus', isOrgan: true, isSkeleton: false };
  }
  if (combined.includes('liver')) {
    return { organId: 'liver', isOrgan: true, isSkeleton: false };
  }
  if (combined.includes('stomach')) {
    return { organId: 'stomach', isOrgan: true, isSkeleton: false };
  }
  if (combined.includes('spleen')) {
    return { organId: 'spleen', isOrgan: true, isSkeleton: false };
  }
  if (combined.includes('gallbladder') || combined.includes('bile') || matLow.includes('duct')) {
    return { organId: 'gallbladder', isOrgan: true, isSkeleton: false };
  }
  if (combined.includes('pancrea') || matLow.includes('gland')) {
    return { organId: 'pancreas', isOrgan: true, isSkeleton: false };
  }
  if (combined.includes('duodenum')) {
    return { organId: 'duodenum', isOrgan: true, isSkeleton: false };
  }
  if (
    combined.includes('colon') ||
    combined.includes('cecum') ||
    combined.includes('caecum') ||
    combined.includes('rectum') ||
    combined.includes('appendix')
  ) {
    return { organId: 'largeIntestine', isOrgan: true, isSkeleton: false };
  }
  if (
    combined.includes('jejunum') ||
    combined.includes('ileum') ||
    combined.includes('intestin')
  ) {
    return { organId: 'smallIntestine', isOrgan: true, isSkeleton: false };
  }
  if (combined.includes('kidney') || combined.includes('renal') || combined.includes('ureter')) {
    return { organId: 'kidneys', isOrgan: true, isSkeleton: false };
  }
  if (
    combined.includes('vertebra') ||
    combined.includes('atlas') ||
    combined.includes('axis') ||
    combined.includes('sacrum') ||
    combined.includes('coccyx') ||
    combined.includes('spine')
  ) {
    return { organId: 'spine', isOrgan: true, isSkeleton: true };
  }
  if (
    combined.includes('rib') ||
    combined.includes('sternum') ||
    combined.includes('xiphoid') ||
    combined.includes('costal') ||
    combined.includes('clavicle') ||
    combined.includes('scapula')
  ) {
    return { organId: 'ribcage', isOrgan: true, isSkeleton: true };
  }
  if (
    combined.includes('frontal bone') ||
    combined.includes('parietal bone') ||
    combined.includes('occipital bone') ||
    combined.includes('temporal bone') ||
    combined.includes('sphenoid') ||
    combined.includes('ethmoid') ||
    combined.includes('skull') ||
    combined.includes('cranium')
  ) {
    return { organId: 'brain', isOrgan: true, isSkeleton: true };
  }
  if (
    combined.includes('bone') ||
    combined.includes('cartilage') ||
    combined.includes('suture') ||
    combined.includes('teeth') ||
    combined.includes('tooth') ||
    combined.includes('mandible') ||
    combined.includes('maxilla') ||
    combined.includes('vomer') ||
    combined.includes('hyoid') ||
    combined.includes('malleus') ||
    combined.includes('incus') ||
    combined.includes('stapes') ||
    combined.includes('concha') ||
    combined.includes('zygomatic') ||
    combined.includes('nasal') ||
    combined.includes('lacrimal') ||
    combined.includes('palatine')
  ) {
    return { organId: null, isOrgan: false, isSkeleton: true };
  }
  return { organId: null, isOrgan: false, isSkeleton: false, isMembrane: true };
}

function isMaterialTranslucent(mat: Material): boolean {
  if (mat instanceof PBRMaterial) {
    return mat.transparencyMode === PBRMaterial.PBRMATERIAL_ALPHABLEND || mat.alpha < 0.99;
  }
  if (mat instanceof StandardMaterial) {
    return mat.alpha < 0.99;
  }
  return false;
}

/**
 * Resolves exact OrganId from mesh metadata, splitting composite cranial-thoracic
 * bone/cartilage batches cleanly by world Y coordinate.
 */
export function resolveOrganIdAtWorldPoint(
  mesh: AbstractMesh | null | undefined,
  hitWorldY?: number
): OrganId | null {
  if (!mesh || !mesh.metadata || typeof mesh.metadata !== 'object') {
    return null;
  }
  const meta = mesh.metadata as {
    organId?: OrganId;
    isCompositeCranialThoracic?: boolean;
  };
  if (!meta.organId) return null;

  if (meta.isCompositeCranialThoracic && hitWorldY !== undefined && Number.isFinite(hitWorldY)) {
    if (hitWorldY >= 1.415) return 'brain';
    if (hitWorldY < 1.07) return null;
    return 'ribcage';
  }

  return meta.organId;
}

/**
 * Builds a `BuiltOrgansRig` backed strictly by real 3D internal organ meshes from
 * embedded-anatomy GLBs (`Chisa_Anatomy_v01.glb`, `Qingxiao_anatomyV1มี_omentum.glb`)
 * without creating procedural/placeholder organ hitboxes.
 *
 * `organRoot` is parented directly under `gltfRoot` so internal meshes inherit the exact
 * RH->LH glTF root conversion, uniform scaling, grounding, and `subjectRig` recoil.
 */
export function buildEmbeddedOrgansRig(
  scene: Scene,
  gltfRoot: TransformNode,
  internalMeshes: readonly AbstractMesh[]
): BuiltOrgansRig {
  const organRoot = new TransformNode('embedded_organs_root', scene);
  organRoot.parent = gltfRoot;
  organRoot.computeWorldMatrix(true);

  const supportingGroup = new TransformNode('embedded_supporting_anatomy_group', scene);
  supportingGroup.parent = organRoot;
  supportingGroup.computeWorldMatrix(true);

  const organGroups = {} as Record<OrganId, TransformNode>;
  const organMeshes = {} as Record<OrganId, Mesh[]>;
  const matsByOrgan = {} as Record<OrganId, Material[]>;

  for (const id of ALL_ORGAN_IDS) {
    const grp = new TransformNode(`embedded_organ_group_${id}`, scene);
    grp.parent = organRoot;
    grp.computeWorldMatrix(true);
    organGroups[id] = grp;
    organMeshes[id] = [];
    matsByOrgan[id] = [];
  }

  const allOrganMeshes: Mesh[] = [];
  const allVisualMeshes: AbstractMesh[] = [];
  const clonedMaterialCache = new Map<string, Material>();
  const clonedMaterials: Material[] = [];
  const baseEmissiveByMat = new Map<Material, Color3>();

  const getClonedMaterial = (origMat: Material | null, ownerKey: string): Material | null => {
    if (!origMat) return null;
    const cacheKey = `${ownerKey}::${origMat.uniqueId}`;
    const existing = clonedMaterialCache.get(cacheKey);
    if (existing) return existing;

    const cloned = origMat.clone(`${origMat.name}__${ownerKey}`);
    if (!cloned) return origMat;

    if (cloned instanceof PBRMaterial || cloned instanceof StandardMaterial) {
      cloned.emissiveColor.set(0, 0, 0);
      if (cloned instanceof PBRMaterial) {
        cloned.emissiveIntensity = 0;
        cloned.emissiveTexture = null;
      } else {
        cloned.emissiveTexture = null;
      }
      if (cloned.alphaMode === Constants.ALPHA_ADD) cloned.alphaMode = Constants.ALPHA_COMBINE;
      baseEmissiveByMat.set(cloned, cloned.emissiveColor.clone());
    }
    if (isMaterialTranslucent(cloned)) {
      cloned.disableDepthWrite = true;
      cloned.needDepthPrePass = false;
      cloned.separateCullingPass = true;
    } else {
      cloned.disableDepthWrite = false;
    }

    clonedMaterialCache.set(cacheKey, cloned);
    clonedMaterials.push(cloned);
    return cloned;
  };

  for (const mesh of internalMeshes) {
    if (mesh.isDisposed() || mesh.getTotalVertices() <= 0) continue;

    const lookupName = EMBEDDED_ORGAN_MAP[mesh.name]
      ? mesh.name
      : mesh.parent && EMBEDDED_ORGAN_MAP[mesh.parent.name]
        ? mesh.parent.name
        : mesh.name;
    const spec = EMBEDDED_ORGAN_MAP[lookupName] ?? inferFallbackSpec(mesh);

    const targetParent = spec.organId ? organGroups[spec.organId] : supportingGroup;
    mesh.computeWorldMatrix(true);
    targetParent.computeWorldMatrix(true);
    mesh.setParent(targetParent);

    const ownerKey = spec.organId ?? (spec.isSkeleton ? 'supporting_bone' : 'supporting_membrane');
    const clonedMat = getClonedMaterial(mesh.material, ownerKey);
    if (clonedMat && clonedMat !== mesh.material) {
      mesh.material = clonedMat;
    }

    mesh.isVisible = true;
    mesh.isPickable = spec.isOrgan;
    mesh.renderingGroupId = 0;

    if (clonedMat && isMaterialTranslucent(clonedMat)) {
      // Draw translucent internal meshes after opaque organs (0) and before faded outer skin (100+)
      mesh.alphaIndex = 10;
    } else {
      mesh.alphaIndex = Number.MAX_VALUE;
    }

    mesh.metadata = {
      ...(typeof mesh.metadata === 'object' && mesh.metadata !== null ? mesh.metadata : {}),
      isInternalAnatomy: true,
      isOrgan: spec.isOrgan,
      organId: spec.organId ?? undefined,
      isSkeleton: spec.isSkeleton,
      isMembrane: spec.isMembrane === true,
      organSide: spec.organSide,
      isCompositeCranialThoracic: spec.isCompositeCranialThoracic === true,
    };

    allVisualMeshes.push(mesh);

    if (spec.isOrgan && spec.organId && mesh instanceof Mesh) {
      organMeshes[spec.organId].push(mesh);
      allOrganMeshes.push(mesh);
      if (clonedMat && !matsByOrgan[spec.organId].includes(clonedMat)) {
        matsByOrgan[spec.organId].push(clonedMat);
      }
    }
  }

  let skeletonVisible = true;
  let xrayVisible = false;
  let severRevealOverride = false;

  const syncOrganLayerMasks = () => {
    for (const m of allVisualMeshes) {
      if (m.isDisposed()) continue;
      if (m.metadata?.userHidden === true) {
        m.layerMask = 0;
        m.isVisible = false;
        m.isPickable = false;
        continue;
      }
      const isSkel = m.metadata?.isSkeleton === true;
      // Hide from camera rendering while keeping isVisible=true so raycasts hit real 3D organ meshes even when X-Ray is OFF
      const showToCamera = severRevealOverride || (xrayVisible && (!isSkel || skeletonVisible));
      m.layerMask = showToCamera ? 0x0fffffff : 0;
    }
  };

  const setSkeletonVisible = (visible: boolean) => {
    skeletonVisible = visible;
    syncOrganLayerMasks();
  };

  const setXRayVisible = (visible: boolean) => {
    xrayVisible = visible;
    syncOrganLayerMasks();
  };

  const setSeverRevealOverride = (enabled: boolean) => {
    severRevealOverride = enabled;
    syncOrganLayerMasks();
  };

  // Start hidden from camera until X-Ray is enabled
  syncOrganLayerMasks();

  const damageStates = new Map<OrganId, OrganDamageLevel>();

  const restoreOrganEmissive = (organId: OrganId) => {
    for (const mat of matsByOrgan[organId]) {
      const base = baseEmissiveByMat.get(mat) ?? Color3.Black();
      if (mat instanceof PBRMaterial || mat instanceof StandardMaterial) {
        mat.emissiveColor.copyFrom(base);
      }
    }
  };

  const setOrganDamageState = (organId: OrganId, level: OrganDamageLevel) => {
    const prev = damageStates.get(organId) ?? 'none';
    if (level !== 'none' && DAMAGE_RANK[prev] > DAMAGE_RANK[level]) return;
    if (level === 'none') {
      damageStates.delete(organId);
      restoreOrganEmissive(organId);
    } else {
      damageStates.set(organId, level);
    }
  };

  const clearAllDamageHighlights = () => {
    damageStates.clear();
    for (const id of ALL_ORGAN_IDS) {
      restoreOrganEmissive(id);
    }
  };

  const updateDamagePulse = (timeSec: number) => {
    if (damageStates.size === 0) return;
    const pulse = 0.55 + 0.45 * Math.sin(timeSec * 6.5);
    const softPulse = 0.5 + 0.5 * Math.sin(timeSec * 4.2 + 1.1);

    for (const [id, level] of damageStates.entries()) {
      for (const mat of matsByOrgan[id]) {
        if (!(mat instanceof PBRMaterial) && !(mat instanceof StandardMaterial)) continue;
        if (level === 'direct') {
          mat.emissiveColor.set(0.95 * pulse, 0.08 * pulse, 0.08 * pulse);
        } else if (level === 'fragment') {
          mat.emissiveColor.set(0.96 * pulse, 0.24 * pulse, 0.52 * pulse);
        } else if (level === 'shockwave') {
          mat.emissiveColor.set(0.92 * softPulse, 0.48 * softPulse, 0.04 * softPulse);
        }
      }
    }
  };

  const dispose = () => {
    damageStates.clear();
    for (const m of allVisualMeshes) {
      if (!m.isDisposed()) {
        m.material = null;
      }
    }
    for (const mat of clonedMaterials) {
      mat.dispose(false, false);
    }
    clonedMaterials.length = 0;
    clonedMaterialCache.clear();
    baseEmissiveByMat.clear();
    supportingGroup.dispose(false, false);
    for (const id of ALL_ORGAN_IDS) {
      organGroups[id].dispose(false, false);
    }
    organRoot.dispose(false, false);
  };

  return {
    organRoot,
    organGroups,
    organMeshes,
    allOrganMeshes,
    allVisualMeshes,
    isEmbeddedAnatomy: true,
    setSkeletonVisible,
    isSkeletonVisible: () => skeletonVisible,
    setXRayVisible,
    setSeverRevealOverride,
    setOrganDamageState,
    clearAllDamageHighlights,
    updateDamagePulse,
    dispose,
  };
}
