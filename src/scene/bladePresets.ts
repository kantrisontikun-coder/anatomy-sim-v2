export type BladeEdgeType = 'single' | 'double' | 'round' | 'serrated';

export type BladePresetId =
  | 'pocket_knife'
  | 'chef_knife'
  | 'dagger'
  | 'ice_pick'
  | 'combat_knife'
  | 'katana';

export interface BladePreset {
  readonly id: BladePresetId;
  readonly name: string;
  readonly shortName: string;
  readonly nameTh: string;
  readonly shortNameTh: string;
  readonly bladeLengthCm: number;
  readonly handleLengthCm: number;
  readonly maxWidthCm: number;
  readonly thicknessCm: number;
  /** Fraction of blade length (0–1) over which blade width tapers from tip to maxWidthCm */
  readonly taperRatio: number;
  readonly edgeType: BladeEdgeType;
  /** Cutting edge sharpness factor (0.5–1.0) */
  readonly sharpness: number;
  /** Tip geometry penetration efficiency factor */
  readonly tipFactor: number;
  readonly massKg: number;
  readonly hasGuard: boolean;
  readonly accentHex: string;
  readonly forensicSummary: string;
  readonly forensicSummaryTh: string;
}

export const BLADE_PRESETS: Readonly<Record<BladePresetId, BladePreset>> = {
  pocket_knife: {
    id: 'pocket_knife',
    name: 'Pocket Knife (Folding)',
    shortName: 'Pocket',
    nameTh: 'มีดพับ (Pocket Knife)',
    shortNameTh: 'มีดพับ',
    bladeLengthCm: 8.5,
    handleLengthCm: 10.5,
    maxWidthCm: 1.8,
    thicknessCm: 0.25,
    taperRatio: 0.38,
    edgeType: 'single',
    sharpness: 0.72,
    tipFactor: 0.84,
    massKg: 0.11,
    hasGuard: false,
    accentHex: '#94a3b8',
    forensicSummary: 'Short single-edge blade; high probability of arrest on ribs/sternum.',
    forensicSummaryTh: 'ใบมีดสั้นคมเดียว มีโอกาสหยุดติดกระดูกซี่โครงหรือกระดูกอกสูง',
  },
  chef_knife: {
    id: 'chef_knife',
    name: "Chef's Knife (20 cm)",
    shortName: 'Chef',
    nameTh: 'มีดทำครัว 20 ซม. (Chef Knife)',
    shortNameTh: 'มีดทำครัว',
    bladeLengthCm: 20.0,
    handleLengthCm: 12.0,
    maxWidthCm: 4.5,
    thicknessCm: 0.24,
    taperRatio: 0.68,
    edgeType: 'single',
    sharpness: 0.92,
    tipFactor: 1.06,
    massKg: 0.24,
    hasGuard: true,
    accentHex: '#38bdf8',
    forensicSummary: 'Long wide tapered single-edge blade; deep organ reach and wide slit wound.',
    forensicSummaryTh: 'ใบมีดยาวเรียวกว้างคมเดียว แทงถึงอวัยวะภายในได้ลึกและปากแผลกว้าง',
  },
  dagger: {
    id: 'dagger',
    name: 'Double-Edge Stiletto Dagger',
    shortName: 'Dagger',
    nameTh: 'มีดสั้นสองคม (Dagger)',
    shortNameTh: 'มีดสองคม',
    bladeLengthCm: 16.0,
    handleLengthCm: 12.0,
    maxWidthCm: 2.2,
    thicknessCm: 0.42,
    taperRatio: 0.72,
    edgeType: 'double',
    sharpness: 0.94,
    tipFactor: 1.24,
    massKg: 0.22,
    hasGuard: true,
    accentHex: '#c084fc',
    forensicSummary: 'Low-friction symmetrical stiletto; sharp acute apices at both slit corners.',
    forensicSummaryTh: 'มีดสองคมแรงต้านต่ำ แทงเข้าลึกและทิ้งมุมแผลแหลมคมทั้งสองด้าน',
  },
  ice_pick: {
    id: 'ice_pick',
    name: 'Ice Pick (Cylindrical Shaft)',
    shortName: 'Ice Pick',
    nameTh: 'เหล็กแหลม (Ice Pick)',
    shortNameTh: 'เหล็กแหลม',
    bladeLengthCm: 15.0,
    handleLengthCm: 9.5,
    maxWidthCm: 0.4,
    thicknessCm: 0.4,
    taperRatio: 0.15,
    edgeType: 'round',
    sharpness: 0.82,
    tipFactor: 1.36,
    massKg: 0.12,
    hasGuard: false,
    accentHex: '#2dd4bf',
    forensicSummary: 'Pinpoint circular puncture; slips readily between ribs causing occult internal hemorrhage.',
    forensicSummaryTh: 'แผลเจาะรูกลมขนาดเล็ก สอดผ่านช่องซี่โครงได้ง่าย ทำให้เลือดออกภายในซ่อนเร้น',
  },
  combat_knife: {
    id: 'combat_knife',
    name: 'Combat Knife (Serrated Spine)',
    shortName: 'Combat',
    nameTh: 'มีดต่อสู้สันหยัก (Combat Knife)',
    shortNameTh: 'มีดต่อสู้',
    bladeLengthCm: 17.5,
    handleLengthCm: 12.5,
    maxWidthCm: 3.3,
    thicknessCm: 0.50,
    taperRatio: 0.46,
    edgeType: 'serrated',
    sharpness: 0.86,
    tipFactor: 1.08,
    massKg: 0.38,
    hasGuard: true,
    accentHex: '#f59e0b',
    forensicSummary: 'Heavy thick-spine tactical blade; high penetration with abraded blunt wound corner.',
    forensicSummaryTh: 'ใบมีดหนาหนัก แรงเจาะสูง ทิ้งรอยถลอกฟันหยักบริเวณมุมแผลด้านสันมีด',
  },
  katana: {
    id: 'katana',
    name: 'Katana (65 cm Long Blade)',
    shortName: 'Katana',
    nameTh: 'ดาบคาตานะ 65 ซม. (Katana)',
    shortNameTh: 'คาตานะ',
    bladeLengthCm: 65.0,
    handleLengthCm: 28.0,
    maxWidthCm: 3.1,
    thicknessCm: 0.70,
    taperRatio: 0.22,
    edgeType: 'single',
    sharpness: 0.98,
    tipFactor: 1.22,
    massKg: 1.15,
    hasGuard: true,
    accentHex: '#f43f5e',
    forensicSummary: 'High-mass long single-edge sword; capable of full torso perforating (entry + exit) wounds.',
    forensicSummaryTh: 'ดาบยาวน้ำหนักมาก คมกริบ สามารถแทงทะลุลำตัวเกิดทั้งแผลเข้าและแผลออกได้',
  },
};

export const BLADE_PRESET_LIST: readonly BladePreset[] = [
  BLADE_PRESETS.katana,
];

export function getBladePreset(id: BladePresetId): BladePreset {
  return BLADE_PRESETS[id];
}
