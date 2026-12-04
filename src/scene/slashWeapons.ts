import { Mesh, Scene, TransformNode } from '@babylonjs/core';

export type SlashWeaponId = 'box_cutter' | 'chef_knife' | 'machete' | 'meat_cleaver' | 'katana' | 'hatchet';
export type SlashWoundClass = 'incised' | 'mixed' | 'chop';

export interface SlashWeaponPreset {
  readonly id: SlashWeaponId;
  readonly name: string;
  readonly shortName: string;
  readonly nameTh: string;
  readonly shortNameTh: string;
  readonly summaryTh: string;
  readonly woundClass: SlashWoundClass;
  readonly bladeLengthCm: number;
  readonly bladeWidthCm: number;
  readonly spineThicknessCm: number;
  readonly sharpness: number;
  readonly massKg: number;
  readonly tipWeightFactor: number;
  readonly maxBaseCutDepthCm: number;
  readonly maxContactLengthCm: number;
  readonly marginAbrasion: number;
  readonly curveAmount: number;
  readonly isAxeHead: boolean;
  readonly hasGuard: boolean;
  readonly handleLengthCm: number;
}

export const SLASH_WEAPONS: Record<SlashWeaponId, SlashWeaponPreset> = {
  box_cutter: {
    id: 'box_cutter', name: 'Utility Box Cutter', shortName: 'Box Cutter',
    nameTh: 'มีดคัตเตอร์ (Box Cutter)', shortNameTh: 'คัตเตอร์',
    summaryTh: 'ใบมีดบางคมจัด สร้างแผลเฉือนผิวหนังขอบเรียบความลึกตื้น (≤2.2 ซม.)',
    woundClass: 'incised',
    bladeLengthCm: 5.5, bladeWidthCm: 1.6, spineThicknessCm: 0.06, sharpness: 1.0, massKg: 0.08,
    tipWeightFactor: 0.8, maxBaseCutDepthCm: 1.5, maxContactLengthCm: 22, marginAbrasion: 0.05,
    curveAmount: 0, isAxeHead: false, hasGuard: false, handleLengthCm: 8.5,
  },
  chef_knife: {
    id: 'chef_knife', name: "8\" Chef's Knife", shortName: 'Chef Knife',
    nameTh: 'มีดทำครัว 8 นิ้ว (Chef Knife)', shortNameTh: 'มีดทำครัว',
    summaryTh: 'ใบมีดคมยาว สร้างแผลฟันเฉือนขอบเรียบความลึกปานกลางถึงลึก',
    woundClass: 'incised',
    bladeLengthCm: 20.0, bladeWidthCm: 4.5, spineThicknessCm: 0.25, sharpness: 0.94, massKg: 0.25,
    tipWeightFactor: 1.0, maxBaseCutDepthCm: 4.5, maxContactLengthCm: 25, marginAbrasion: 0.12,
    curveAmount: 0.08, isAxeHead: false, hasGuard: false, handleLengthCm: 12.0,
  },
  machete: {
    id: 'machete', name: 'Heavy Bush Machete', shortName: 'Machete',
    nameTh: 'มีดพร้า / มาเชเต้ (Machete)', shortNameTh: 'มีดพร้า',
    summaryTh: 'ใบมีดยาวน้ำหนักปลายสูง สร้างแผลผสมฟัน-สับลึกและสามารถบากกระดูกได้',
    woundClass: 'mixed',
    bladeLengthCm: 44.0, bladeWidthCm: 5.6, spineThicknessCm: 0.32, sharpness: 0.82, massKg: 0.75,
    tipWeightFactor: 1.45, maxBaseCutDepthCm: 8.5, maxContactLengthCm: 28, marginAbrasion: 0.35,
    curveAmount: 0.14, isAxeHead: false, hasGuard: true, handleLengthCm: 14.0,
  },
  meat_cleaver: {
    id: 'meat_cleaver', name: 'Heavy Meat Cleaver', shortName: 'Cleaver',
    nameTh: 'มีดปังตอ (Meat Cleaver)', shortNameTh: 'ปังตอ',
    summaryTh: 'ใบมีดสั้นหนักมาก สร้างแผลสับขอบช้ำถลอกพร้อมแรงกระแทกทำให้กระดูกแตกร้าว',
    woundClass: 'chop',
    bladeLengthCm: 19.0, bladeWidthCm: 9.0, spineThicknessCm: 0.55, sharpness: 0.78, massKg: 0.95,
    tipWeightFactor: 1.55, maxBaseCutDepthCm: 7.0, maxContactLengthCm: 14, marginAbrasion: 0.65,
    curveAmount: 0.02, isAxeHead: false, hasGuard: false, handleLengthCm: 13.5,
  },
  katana: {
    id: 'katana', name: 'Curved Katana', shortName: 'Katana',
    nameTh: 'ดาบคาตานะ (Katana)', shortNameTh: 'คาตานะ',
    summaryTh: 'ดาบโค้งคมจัดและน้ำหนักสูง ฟันลากได้ยาวและลึกมากถึงอวัยวะภายในและกระดูก',
    woundClass: 'mixed',
    bladeLengthCm: 65.0, bladeWidthCm: 3.2, spineThicknessCm: 0.72, sharpness: 0.98, massKg: 1.1,
    tipWeightFactor: 1.35, maxBaseCutDepthCm: 12.0, maxContactLengthCm: 35, marginAbrasion: 0.18,
    curveAmount: 0.24, isAxeHead: false, hasGuard: true, handleLengthCm: 29.0,
  },
  hatchet: {
    id: 'hatchet', name: 'Camp Hatchet / Axe', shortName: 'Hatchet',
    nameTh: 'ขวานมือ (Camp Hatchet)', shortNameTh: 'ขวานมือ',
    summaryTh: 'หัวขวานรูปลิ่มน้ำหนักมาก สร้างแผลสับรุนแรง ขอบแผลช้ำถลอก และกระดูกแตกร้าวแบบลิ่ม',
    woundClass: 'chop',
    bladeLengthCm: 36.0, bladeWidthCm: 10.2, spineThicknessCm: 2.0, sharpness: 0.66, massKg: 1.35,
    tipWeightFactor: 1.8, maxBaseCutDepthCm: 9.0, maxContactLengthCm: 11, marginAbrasion: 0.92,
    curveAmount: 0.1, isAxeHead: true, hasGuard: false, handleLengthCm: 34.0,
  },
};

export const SLASH_WEAPON_LIST: readonly SlashWeaponPreset[] = [
  SLASH_WEAPONS.katana,
];

export function getSlashWeaponPreset(id: SlashWeaponId): SlashWeaponPreset {
  return SLASH_WEAPONS[id];
}

export interface BuiltSlashWeapon {
  readonly root: TransformNode;
  readonly bladeMesh: Mesh | null;
  readonly meshes: Mesh[];
  readonly applyBloodStain: (intensity01: number, contactRatio01?: number) => void;
  readonly dispose: () => void;
}

/**
 * Transform-only anchor for slash arc/swing alignment (`weapon_katana.glb`
 * renders the real 3D katana via WeaponModelController; zero procedural meshes are built).
 */
export function buildSlashWeapon(
  preset: SlashWeaponPreset,
  scene: Scene,
  _unitScale = 0.01,
  options?: { ghost?: boolean; namePrefix?: string }
): BuiltSlashWeapon {
  const prefix = options?.namePrefix ?? `slash_wpn_${preset.id}`;
  const root = new TransformNode(`${prefix}_root`, scene);
  return {
    root,
    bladeMesh: null,
    meshes: [],
    applyBloodStain: () => {},
    dispose: () => {
      if (!root.isDisposed()) {
        root.dispose(false, false);
      }
    },
  };
}
