import defaultChar1Calib from './calibration.json';
import { getModelMetadata, MODELS_CONFIG } from './modelsConfig';
import type { CalibrationConfig, CharacterId, CharacterProfileConfig } from '../types';

const chisaCalibration = JSON.parse(JSON.stringify(defaultChar1Calib)) as CalibrationConfig;
chisaCalibration.brainScale = { x: 1, y: 1, z: 1 };
chisaCalibration.hiddenMeshesByDefault = [];

const qingxiaoCalibration = JSON.parse(JSON.stringify(defaultChar1Calib)) as CalibrationConfig;
qingxiaoCalibration.brainScale = { x: 1, y: 1, z: 1 };
qingxiaoCalibration.hiddenMeshesByDefault = [];

const cantarellaCalibration = JSON.parse(JSON.stringify(defaultChar1Calib)) as CalibrationConfig;
cantarellaCalibration.brainScale = { x: 1, y: 1, z: 1 };
cantarellaCalibration.hiddenMeshesByDefault = [];

const chisaMeta = getModelMetadata('chisa');
const qingxiaoMeta = getModelMetadata('qingxiao');
const zhezhiMeta = getModelMetadata('zhezhi');
const cantarellaMeta = getModelMetadata('cantarella');

function fileNameFromPath(modelPath: string): string {
  const idx = modelPath.lastIndexOf('/');
  return idx >= 0 ? modelPath.slice(idx + 1) : modelPath;
}

export const CHARACTER_PROFILES: Record<CharacterId, CharacterProfileConfig> = {
  zhezhi: undefined as unknown as CharacterProfileConfig,
  /**
   * Cantarella: first character onboarded purely by the standard Blender prefix scheme (archetype
   * `tight_bodysuit`). No per-mesh tables: SKIN_* / SUIT_TIGHT_* are the wound surfaces, CLOTH_LOOSE_* is
   * passed through, OUTLINE_* / HAIR_* / EYE_* / FACE_DETAIL_* are cosmetic, ORG_* / BONE_* are the anatomy.
   * Exported ~3.9 m tall with organs in the same root: the loader scales the whole root uniformly to 1.68 m
   * (measured on SKIN_* + SUIT_TIGHT_* only) and grounds the feet at Y = 0, so organs stay aligned.
   */
  cantarella: {
    id: 'cantarella',
    nameTh: cantarellaMeta.name,
    nameEn: 'Cantarella (Tight Bodysuit V1)',
    modelFile: fileNameFromPath(cantarellaMeta.path),
    modelPath: cantarellaMeta.path,
    modelScale: cantarellaMeta.scale,
    modelYOffset: cantarellaMeta.yOffset,
    storageKey: 'ballistics_cal_cantarella',
    hasEmbeddedOrgans: true,
    archetype: 'tight_bodysuit',
    normalize: {
      targetHeight: 1.68,
      rotateYRad: 0,
      bakeStaticSkeleton: false,
      boundsExcludePatterns: [],
    },
    // Outline hulls are classified by prefix (cosmetic, non-pickable) instead of being hidden
    ignoreMeshes: ['rigidbody', 'collider'],
    toggleableLayers: [
      { id: 'CLOTH_LOOSE_04', labelTh: 'กระโปรงชั้นนอก (Cloth Loose 04)', defaultVisible: true },
      { id: 'CLOTH_LOOSE_05', labelTh: 'โบว์/ผ้าเอว (Cloth Loose 05)', defaultVisible: true },
      { id: 'HAIR_02', labelTh: 'ผมด้านหลัง (Hair 02)', defaultVisible: true },
    ],
    surfaceTypes: { skinMeshes: [], clothMeshes: [] },
    calibration: cantarellaCalibration,
  },
  chisa: {
    id: 'chisa',
    nameTh: chisaMeta.name,
    nameEn: 'Chisa (Real 3D Anatomy)',
    modelFile: fileNameFromPath(chisaMeta.path),
    modelPath: chisaMeta.path,
    modelScale: chisaMeta.scale,
    modelYOffset: chisaMeta.yOffset,
    storageKey: 'ballistics_cal_chisa',
    hasEmbeddedOrgans: true,
    internalOrganPrefix: 'Organ_',
    normalize: {
      targetHeight: 1.623,
      rotateYRad: 0,
      bakeStaticSkeleton: false,
      boundsExcludePatterns: ['hair_back', 'cloth_legring'],
    },
    ignoreMeshes: ['描边', 'outline', 'edge', 'rigidbody', 'shadow', 'collider'],
    toggleableLayers: [
      { id: 'Object_556', labelTh: 'ผมด้านหลัง (Hair_Back)', defaultVisible: true },
      { id: 'Object_561', labelTh: 'สายรัด (Cloth_LegRing)', defaultVisible: true },
    ],
    surfaceTypes: {
      skinMeshes: ['up_nail', 'down_skin', 'face_nevus', 'face', 'facial'],
      clothMeshes: ['down_nail', 'cloth_legring', 'star'],
    },
    calibration: chisaCalibration,
  },
  qingxiao: {
    id: 'qingxiao',
    nameTh: qingxiaoMeta.name,
    nameEn: 'Qingxiao (Full Anatomy V2)',
    modelFile: fileNameFromPath(qingxiaoMeta.path),
    modelPath: qingxiaoMeta.path,
    modelScale: qingxiaoMeta.scale,
    modelYOffset: qingxiaoMeta.yOffset,
    storageKey: 'ballistics_cal_qingxiao',
    hasEmbeddedOrgans: true,
    // Organs/bones auto-detected by `ORG_` / `BONE_` prefixes (see scene/meshClassifier.ts)
    ignoreTextMaterial: true,
    normalize: {
      targetHeight: 1.623,
      rotateYRad: 0,
      bakeStaticSkeleton: false,
      reparentSkinnedToGltfRoot: true,
      boundsExcludePatterns: [
        'hair back',
        'cloth dress',
        'alpha sleeve',
        'alpha band',
        'alpha piaodai',
        'down ear',
        'down horn',
        'star',
      ],
    },
    ignoreMeshes: ['描边', 'outline', 'edge', 'rigidbody', 'shadow', 'collider'],
    toggleableLayers: [
      { id: 'Hair Back.001', labelTh: 'ผมด้านหลัง (Hair Back)', defaultVisible: true },
      { id: 'Cloth Dress.001', labelTh: 'ชุดกระโปรง (Cloth Dress)', defaultVisible: true },
      { id: 'Alpha Sleeve.001', labelTh: 'แขนเสื้อโปร่ง (Alpha Sleeve)', defaultVisible: true },
      { id: 'Alpha Piaodai.001', labelTh: 'ผ้าคลุม/ริบบิ้น (Alpha Piaodai)', defaultVisible: false },
    ],
    surfaceTypes: {
      skinMeshes: ['up skin', 'down skin', 'face', 'face+', 'up nail'],
      clothMeshes: [
        'cloth',
        'up.001',
        'up sleeve',
        'up belt',
        'up in',
        'down pants',
        'down shoe',
        'down sock',
        'alpha sleeve',
        'alpha band',
        'alpha piaodai',
      ],
    },
    calibration: qingxiaoCalibration,
  },
};

CHARACTER_PROFILES.zhezhi = {
  ...CHARACTER_PROFILES.qingxiao,
  id: 'zhezhi',
  nameTh: zhezhiMeta.name,
  nameEn: 'Zhezhi (Anatomy V1)',
  modelFile: fileNameFromPath(zhezhiMeta.path),
  modelPath: zhezhiMeta.path,
  modelScale: zhezhiMeta.scale,
  modelYOffset: zhezhiMeta.yOffset,
  storageKey: 'ballistics_cal_zhezhi',
  // Zhezhi outer meshes carry no semantic names; classes verified from their textures.
  meshClassOverrides: {
    char_zhezhi_01: 'clothing', // front hair
    char_zhezhi_02: 'mixed', // legs/stockings + props atlas
    char_zhezhi_03: 'flesh', // eyes
    char_zhezhi_04: 'flesh', // face/head skin
    char_zhezhi_05: 'clothing', // back hair
    char_zhezhi_06: 'clothing', // sparkle accessory
    char_zhezhi_07: 'mixed', // torso/arms skin + dress atlas
    char_zhezhi_08: 'clothing', // thin accessory strip
    char_zhezhi_09: 'clothing', // untextured accessory
    char_zhezhi_10: 'mixed',
    char_zhezhi_11: 'mixed',
    char_zhezhi_12: 'mixed',
  },
  hairMeshNames: ['char_zhezhi_01', 'char_zhezhi_05'],
};

export const CHARACTER_LIST: CharacterProfileConfig[] = MODELS_CONFIG.map(
  (m) => CHARACTER_PROFILES[m.id]
);

