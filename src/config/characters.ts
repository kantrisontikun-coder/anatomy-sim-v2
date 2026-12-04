import defaultChar1Calib from './calibration.json';
import type { CalibrationConfig, CharacterId, CharacterProfileConfig } from '../types';

const char1Calibration = JSON.parse(JSON.stringify(defaultChar1Calib)) as CalibrationConfig;
char1Calibration.brainScale = { x: 1, y: 1, z: 1 };
char1Calibration.hiddenMeshesByDefault = ['Object_556', 'Object_561'];

export const CHARACTER_PROFILES: Record<CharacterId, CharacterProfileConfig> = {
  char1: {
    id: 'char1',
    nameTh: 'Chisa (กายวิภาคจริง 3 มิติ)',
    nameEn: 'Chisa (Real 3D Anatomy)',
    modelFile: 'Chisa_Anatomy_v01.glb',
    storageKey: 'ballistics_cal_char1',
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
      { id: 'Object_556', labelTh: 'ผมด้านหลัง (Hair_Back)', defaultVisible: false },
      { id: 'Object_561', labelTh: 'สายรัด (Cloth_LegRing)', defaultVisible: false },
    ],
    surfaceTypes: {
      skinMeshes: ['up_nail', 'down_skin', 'face_nevus', 'face', 'facial'],
      clothMeshes: ['down_nail', 'cloth_legring', 'star'],
    },
    calibration: char1Calibration,
  },
  lynae: {
    id: 'lynae',
    nameTh: 'Lynae',
    nameEn: 'Lynae (High-Detail)',
    modelFile: 'lynae.glb',
    storageKey: 'ballistics_cal_lynae',
    normalize: {
      targetHeight: 1.62,
      rotateYRad: 0,
      bakeStaticSkeleton: false,
      boundsExcludePatterns: ['hair back', 'cloth sleeve', 'cloth', 'glass shirt'],
    },
    ignoreMeshes: ['描边', 'outline', 'edge', 'rigidbody', 'shadow', 'collider'],
    toggleableLayers: [
      { id: 'Hair Back', labelTh: 'ผมด้านหลัง (Hair Back)', defaultVisible: true },
      { id: 'Glass Shirt', labelTh: 'เสื้อคลุมใส (Glass Shirt)', defaultVisible: false },
      { id: 'Cloth Sleeve', labelTh: 'แขนเสื้อ/ผ้าคลุม (Cloth Sleeve)', defaultVisible: false },
      { id: 'Cloth', labelTh: 'ผ้าคลุมหลัง (Cloth)', defaultVisible: false },
      { id: 'Down Bag', labelTh: 'กระเป๋าหลัง (Backpack)', defaultVisible: false },
    ],
    surfaceTypes: {
      skinMeshes: ['up skin', 'down skin', 'face', 'face+', 'up nail', 'down nail'],
      clothMeshes: [
        'up',
        'up belt',
        'up glove',
        'up pants',
        'down',
        'down pants',
        'down belt',
        'down band',
        'down shoe',
        'cloth',
        'cloth sleeve',
        'glass shirt',
        'glass belt',
        'glass shoe',
      ],
    },
    calibration: {
      version: 7,
      notes:
        'Anatomically enlarged & aligned for Lynae: full lungs & heart filling ribcage, wider/thicker liver under right costal margin, larger stomach under left costal margin, dense bulky intestines lowered into lower abdomen & pelvis, zero skin poke-through.',
      spineReferenceBone: '上半身',
      organRoot: {
        position: { x: 0, y: 1.0, z: 0.042 },
        rotation: { x: -0.125, y: 0, z: 0 },
        scale: { x: 0.8, y: 0.92, z: 0.72 },
      },
      brainScale: { x: 0.65, y: 0.86, z: 0.77 },
      landmarksNormalizedY: {
        xiphoid: 1.195,
        costalMargin: 1.145,
        transpyloric: 1.09,
        umbilicus: 1.005,
      },
      perOrganOffsets: {
        brain: { x: 0, y: 0.138, z: 0.036 },
        heart: { x: 0.004, y: -0.022, z: -0.024 },
        lungs: { x: 0, y: -0.02, z: -0.018 },
        aorta: { x: 0, y: 0.01, z: 0.012 },
        esophagus: { x: 0, y: 0.002, z: -0.004 },
        stomach: { x: 0.008, y: -0.03, z: 0.006 },
        liver: { x: -0.008, y: -0.036, z: 0.01 },
        gallbladder: { x: -0.006, y: -0.034, z: 0.008 },
        spleen: { x: 0.012, y: -0.028, z: 0.024 },
        pancreas: { x: 0, y: -0.028, z: 0.01 },
        duodenum: { x: 0, y: -0.028, z: 0.006 },
        smallIntestine: { x: -0.005, y: -0.016, z: 0.002 },
        largeIntestine: { x: 0, y: -0.014, z: -0.002 },
        kidneys: { x: 0, y: -0.01, z: 0.026 },
        spine: { x: 0, y: 0.028, z: 0.028 },
        ribcage: { x: 0, y: 0.014, z: 0.004 },
      },
      perOrganScales: {
        heart: { x: 1.28, y: 1.26, z: 1.06 },
        lungs: { x: 1.24, y: 1.22, z: 1.08 },
        ribcage: { x: 1.12, y: 1.14, z: 1.02 },
        liver: { x: 1.04, y: 1.16, z: 1.08 },
        gallbladder: { x: 1.06, y: 1.08, z: 1.04 },
        stomach: { x: 1.14, y: 1.16, z: 1.14 },
        spleen: { x: 0.96, y: 1.02, z: 0.96 },
        pancreas: { x: 1.06, y: 1.06, z: 1.02 },
        duodenum: { x: 1.08, y: 1.08, z: 1.04 },
        smallIntestine: { x: 1.38, y: 1.16, z: 1.24 },
        largeIntestine: { x: 1.32, y: 1.04, z: 1.2 },
        spine: { x: 0.88, y: 1.08, z: 0.92 },
        aorta: { x: 0.98, y: 1.06, z: 0.96 },
        esophagus: { x: 0.98, y: 1.06, z: 0.96 },
      },
      hiddenMeshesByDefault: [
        'Glass Shirt',
        'Glass Belt',
        'Cloth Sleeve',
        'Cloth',
        'Up Belt',
        'Down',
        'Down Bag',
        'Down Belt',
        'Down Metal',
        'Down Sticker',
        'Star',
      ],
    },
  },
};

export const CHARACTER_LIST: CharacterProfileConfig[] = [
  CHARACTER_PROFILES.char1,
];
