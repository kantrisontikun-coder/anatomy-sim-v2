/**
 * Central weapon registry (single source of truth).
 *
 * Every weapon in the simulator — its 3D model, embedded marker nodes, orientation offset,
 * and full physics parameters — is defined here. `data/weapons.ts`, `scene/bladePresets.ts`
 * and `scene/slashWeapons.ts` derive their tables from this file so the engines keep their API.
 *
 * Modern GLB standard (Blender export): main mesh `WeaponMesh`, transforms applied (metres),
 * origin (0,0,0) = grip / trigger, tip points +Y, top/spine +Z (edge -Z).
 *   - Firearms: `MuzzlePoint` empty = projectile / tracer / flash origin.
 *   - Blades:   `BladeBase` + `BladeTip` empties = cutting-edge length & reach.
 * Legacy GLBs (`weapon_pistol.glb`, `weapon_katana.glb`) keep their auto-calibration path.
 */
import type { AmmoTypeId, WeaponId, WeaponSpec } from '../types';
import type { BladePreset } from '../scene/bladePresets';
import type { SlashWeaponPreset } from '../scene/slashWeapons';

export type WeaponClass = 'firearm' | 'melee';

export type BladePresetId =
  | 'pocket_knife'
  | 'chef_knife'
  | 'dagger'
  | 'ice_pick'
  | 'combat_knife'
  | 'katana'
  | 'flip_knife'
  | 'kabar'
  | 'machete';

export type SlashWeaponId =
  | 'box_cutter'
  | 'chef_knife'
  | 'machete'
  | 'meat_cleaver'
  | 'katana'
  | 'hatchet'
  | 'flip_knife'
  | 'kabar';

/** Euler offset in degrees, applied in the canonical rig frame (+Z forward, +Y up/spine). */
export interface RotationOffsetDeg {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/**
 * Global offset applied to every modern (+Y forward) model. Change this once if the
 * whole new batch appears rotated, instead of editing each GLB.
 */
export const MODERN_WEAPON_ROTATION_OFFSET_DEG: RotationOffsetDeg = { x: 0, y: 0, z: 0 };

export const MODERN_MARKERS = {
  mainMesh: 'WeaponMesh',
  muzzle: 'MuzzlePoint',
  bladeBase: 'BladeBase',
  bladeTip: 'BladeTip',
} as const;

export interface WeaponModelSpec {
  readonly file: string;
  /** Legacy GLB: auto-calibrated from `legacyMarker`, normalized to `legacyReferenceLengthM`. */
  readonly legacy?: {
    readonly mainMeshName: string;
    readonly mainMeshPattern: RegExp;
    readonly marker: string;
    readonly markerPattern: RegExp;
    readonly referenceLengthM: number;
  };
  /** Per-weapon extra rotation (added after the global modern offset). */
  readonly rotationOffsetDeg?: RotationOffsetDeg;
  /**
   * Real-world overall length (m). Modern GLBs are used at 1:1 if their bounds are within
   * ±25 % of this; otherwise they are rescaled to it (guards against non-metre exports).
   */
  readonly overallLengthM?: number;
}

/** Tolerance before a modern GLB is considered not to be authored in real metres. */
export const MODERN_SCALE_TOLERANCE = 0.25;

export interface FirearmHandling {
  /** Recoil kick-back distance (m, world). */
  readonly recoilKickM: number;
  /** Recoil muzzle pitch-up (rad). */
  readonly recoilPitchRad: number;
  /** Muzzle flash size multiplier. */
  readonly flashScale: number;
  /** Extra forward hold distance from camera for long guns (m). */
  readonly holdForwardOffsetM: number;
}

export interface FirearmEntry {
  readonly id: WeaponId;
  readonly class: 'firearm';
  readonly nameTh: string;
  /** Shown in the weapon menu (variants like Glock JHP are reached via ammo selection). */
  readonly inMenu: boolean;
  readonly model: WeaponModelSpec;
  readonly defaultAmmo: AmmoTypeId;
  readonly handling: FirearmHandling;
  readonly ballistics: WeaponSpec;
}

export interface MeleeEntry {
  readonly id: BladePresetId & SlashWeaponId;
  readonly class: 'melee';
  readonly nameTh: string;
  readonly model: WeaponModelSpec;
  readonly stab: BladePreset;
  readonly slash: SlashWeaponPreset;
}

const PISTOL_LEGACY_MODEL: WeaponModelSpec = {
  file: 'weapon_pistol.glb',
  legacy: {
    mainMeshName: 'weapon_pistol',
    mainMeshPattern: /pistol|gun/i,
    marker: 'muzzle_point',
    markerPattern: /muzzle/i,
    referenceLengthM: 0.22,
  },
};

const PISTOL_HANDLING: FirearmHandling = {
  recoilKickM: 0.048,
  recoilPitchRad: 0.24,
  flashScale: 1,
  holdForwardOffsetM: 0,
};

// ---------------------------------------------------------------------------
// Firearms
// ---------------------------------------------------------------------------
export const FIREARMS: readonly FirearmEntry[] = [
  {
    id: 'glock19_fmj',
    class: 'firearm',
    nameTh: 'Glock 19 (ปืนพก)',
    inMenu: true,
    model: PISTOL_LEGACY_MODEL,
    defaultAmmo: 'pistol_fmj',
    handling: PISTOL_HANDLING,
    ballistics: {
      id: 'glock19_fmj',
      name: 'Glock 19 (9×19mm FMJ)',
      shortName: 'G19 FMJ',
      caliber: '9×19mm Parabellum',
      ammoTypeTh: 'หัวแข็ง (Full Metal Jacket)',
      category: 'pistol',
      muzzleVelocityMs: 360,
      projectileMassGrams: 7.45,
      muzzleEnergyJ: 483,
      velocityDecayPerMeter: 0.0028,
      basePenetrationCm: 36,
      permanentCavityMm: 9.0,
      temporaryCavityRadiusCm: 0.6,
      pelletCount: 1,
      spreadDeg: 0,
      expandsOnImpact: false,
      highVelocityYaw: false,
      summaryTh:
        'ความเร็วปานกลาง (~360 m/s) หัวกระสุนหุ้มทองแดงแข็งไม่บานออก ทะลุทะลวงผ่านร่างกายได้ดี (Through-and-through) โพรงแผลถาวรแคบ',
      accentHex: '#38bdf8',
    },
  },
  {
    id: 'glock19_jhp',
    class: 'firearm',
    nameTh: 'Glock 19 JHP',
    inMenu: false,
    model: PISTOL_LEGACY_MODEL,
    defaultAmmo: 'pistol_jhp',
    handling: PISTOL_HANDLING,
    ballistics: {
      id: 'glock19_jhp',
      name: 'Glock 19 (9×19mm JHP)',
      shortName: 'G19 JHP',
      caliber: '9×19mm Hollow Point',
      ammoTypeTh: 'หัวรูขยายตัว (Jacketed Hollow Point)',
      category: 'pistol',
      muzzleVelocityMs: 350,
      projectileMassGrams: 8.0,
      muzzleEnergyJ: 490,
      velocityDecayPerMeter: 0.0032,
      basePenetrationCm: 19,
      permanentCavityMm: 15.2,
      temporaryCavityRadiusCm: 1.0,
      pelletCount: 1,
      spreadDeg: 0,
      expandsOnImpact: true,
      highVelocityYaw: false,
      summaryTh:
        'หัวกระสุนบานออกเป็นรูปดอกเห็ดเมื่อกระทบเนื้อเยื่อ ถ่ายเทพลังงานทั้งหมดในร่างกาย ระยะทะลุสั้นกว่า FMJ (มักฝังค้างในร่างกาย) แต่โพรงทำลายถาวรกว้างกว่าชัดเจน',
      accentHex: '#f59e0b',
    },
  },
  {
    id: 'colt_m1911',
    class: 'firearm',
    nameTh: 'Colt M1911 .45',
    inMenu: true,
    model: PISTOL_LEGACY_MODEL,
    defaultAmmo: 'pistol_fmj',
    handling: { ...PISTOL_HANDLING, recoilKickM: 0.055, recoilPitchRad: 0.3 },
    ballistics: {
      id: 'colt_m1911',
      name: 'Colt M1911 (.45 ACP)',
      shortName: 'M1911 .45',
      caliber: '.45 ACP (11.43mm)',
      ammoTypeTh: 'หัวหนักความเร็วต่ำกว่าเสียง (Subsonic)',
      category: 'pistol',
      muzzleVelocityMs: 255,
      projectileMassGrams: 14.9,
      muzzleEnergyJ: 484,
      velocityDecayPerMeter: 0.0022,
      basePenetrationCm: 24,
      permanentCavityMm: 13.8,
      temporaryCavityRadiusCm: 0.7,
      pelletCount: 1,
      spreadDeg: 0,
      expandsOnImpact: false,
      highVelocityYaw: false,
      summaryTh:
        'กระสุนหน้าตัดใหญ่และมวลมาก (230 เกรน) ความเร็วต่ำกว่าเสียง (~255 m/s) สร้างโพรงแผลถาวรขนาดใหญ่จากหน้าตัดกระสุน ระยะทะลุปานกลาง',
      accentHex: '#fb923c',
    },
  },
  {
    id: 'desert_eagle_50ae',
    class: 'firearm',
    nameTh: 'Desert Eagle .50 AE',
    inMenu: true,
    model: { file: 'weapon_desert_eagle.glb', overallLengthM: 0.267 },
    defaultAmmo: 'pistol_fmj',
    handling: { recoilKickM: 0.075, recoilPitchRad: 0.48, flashScale: 1.5, holdForwardOffsetM: 0.02 },
    ballistics: {
      id: 'desert_eagle_50ae',
      name: 'Desert Eagle (.50 Action Express)',
      shortName: 'DE .50AE',
      caliber: '.50 AE (12.7×33mm)',
      ammoTypeTh: 'แม็กนั่มหัวหนัก 300 เกรน',
      category: 'pistol',
      muzzleVelocityMs: 470,
      projectileMassGrams: 19.4,
      muzzleEnergyJ: 2143,
      velocityDecayPerMeter: 0.0026,
      basePenetrationCm: 44,
      permanentCavityMm: 15.5,
      temporaryCavityRadiusCm: 1.9,
      pelletCount: 1,
      spreadDeg: 0,
      expandsOnImpact: false,
      highVelocityYaw: false,
      summaryTh:
        'ปืนพกแม็กนั่มพลังงานสูงมาก (~2,100 J ใกล้เคียงไรเฟิล) หัวกระสุนหนัก 300 เกรนหน้าตัดใหญ่ ทะลุลึกและโพรงแผลถาวรกว้าง แรงถีบสูงมาก',
      accentHex: '#eab308',
    },
  },
  {
    id: 'm4a1_556',
    class: 'firearm',
    nameTh: 'M4A1 (ปืนเล็กยาว)',
    inMenu: true,
    model: { file: 'weapon_m4a1.glb', overallLengthM: 0.838 },
    defaultAmmo: 'rifle_fmj',
    handling: { recoilKickM: 0.03, recoilPitchRad: 0.1, flashScale: 1.6, holdForwardOffsetM: 0.25 },
    ballistics: {
      id: 'm4a1_556',
      name: 'M4A1 (5.56×45mm NATO)',
      shortName: 'M4A1 5.56',
      caliber: '5.56×45mm NATO',
      ammoTypeTh: 'ไรเฟิลความเร็วสูง (High-Velocity Spitzer)',
      category: 'rifle',
      muzzleVelocityMs: 880,
      projectileMassGrams: 4.0,
      muzzleEnergyJ: 1549,
      velocityDecayPerMeter: 0.0024,
      basePenetrationCm: 35,
      permanentCavityMm: 11.5,
      temporaryCavityRadiusCm: 4.6,
      pelletCount: 1,
      spreadDeg: 0,
      expandsOnImpact: false,
      highVelocityYaw: true,
      summaryTh:
        'ความเร็วสูงมาก (~880 m/s) เมื่อเข้าเนื้อเยื่อจะพลิกตัว (Yaw) และแตกสะเก็ด เกิดโพรงแรงอัดชั่วคราว (Temporary Cavity) รุนแรง ทำให้อวัยวะใกล้เคียงช้ำ/ฉีกขาดจากคลื่นกระแทกแม้ไม่โดนตรงๆ',
      accentHex: '#f43f5e',
    },
  },
  {
    id: 'm24_762',
    class: 'firearm',
    nameTh: 'M24 (สไนเปอร์)',
    inMenu: true,
    model: { file: 'weapon_m24.glb', overallLengthM: 1.092 },
    defaultAmmo: 'rifle_fmj',
    handling: { recoilKickM: 0.05, recoilPitchRad: 0.16, flashScale: 2.0, holdForwardOffsetM: 0.45 },
    ballistics: {
      id: 'm24_762',
      name: 'M24 Sniper (7.62×51mm NATO)',
      shortName: 'M24 7.62',
      caliber: '7.62×51mm NATO',
      ammoTypeTh: 'สไนเปอร์พลังงานจลน์สูงมาก',
      category: 'rifle',
      muzzleVelocityMs: 830,
      projectileMassGrams: 9.8,
      muzzleEnergyJ: 3375,
      velocityDecayPerMeter: 0.0017,
      basePenetrationCm: 58,
      permanentCavityMm: 16.0,
      temporaryCavityRadiusCm: 6.2,
      pelletCount: 1,
      spreadDeg: 0,
      expandsOnImpact: false,
      highVelocityYaw: true,
      summaryTh:
        'พลังงานจลน์มหาศาล (~3,375 J) ทะลุทะลวงสูงมากแม้ชนกระดูกสันหลังหรือซี่โครง เกิด Temporary Cavity ขนาดใหญ่และแผลทางออก (Exit Wound) ฉีกขาดรุนแรง',
      accentHex: '#e11d48',
    },
  },
  {
    id: 'remington_870',
    class: 'firearm',
    nameTh: 'Remington 870 (ลูกซอง)',
    inMenu: true,
    model: { file: 'weapon_remington_870_shotgun.glb', overallLengthM: 1.0 },
    defaultAmmo: 'shotgun_buck00',
    handling: { recoilKickM: 0.065, recoilPitchRad: 0.22, flashScale: 2.2, holdForwardOffsetM: 0.35 },
    ballistics: {
      id: 'remington_870',
      name: 'Remington 870 (12-Gauge 00 Buck)',
      shortName: 'R870 12G',
      caliber: '12-Gauge (00 Buckshot ×8)',
      ammoTypeTh: 'ลูกปราย 8 เม็ด (Multi-Projectile)',
      category: 'shotgun',
      muzzleVelocityMs: 400,
      projectileMassGrams: 3.5,
      muzzleEnergyJ: 2240,
      velocityDecayPerMeter: 0.0085,
      basePenetrationCm: 22,
      permanentCavityMm: 8.4,
      temporaryCavityRadiusCm: 1.1,
      pelletCount: 8,
      spreadDeg: 1.4,
      expandsOnImpact: false,
      highVelocityYaw: false,
      summaryTh:
        'ยิงลูกปรายขนาด 8.4 มม. พร้อมกัน 8 เม็ด กระจายตัวเป็นกรวยตามระยะยิง สร้างบาดแผลหลายจุดพร้อมกัน ระยะประชิดทำลายเนื้อเยื่อรุนแรงมากและระยะทะลุปานกลาง',
      accentHex: '#a855f7',
    },
  },
];

// ---------------------------------------------------------------------------
// Melee (3D models). Blade length values are fallbacks: at runtime the measured
// |BladeTip − BladeBase| distance from the GLB overrides `bladeLengthCm`.
// ---------------------------------------------------------------------------
export const MELEE: readonly MeleeEntry[] = [
  {
    id: 'flip_knife',
    class: 'melee',
    nameTh: 'มีดพับ (Flip Knife)',
    model: { file: 'weapon_flip_knife.glb', overallLengthM: 0.195 },
    stab: {
      id: 'flip_knife',
      name: 'Flip Knife (Folding)',
      shortName: 'Flip',
      nameTh: 'มีดพับ (Flip Knife)',
      shortNameTh: 'มีดพับ',
      bladeLengthCm: 8.5,
      handleLengthCm: 11.0,
      maxWidthCm: 2.2,
      thicknessCm: 0.3,
      taperRatio: 0.4,
      edgeType: 'single',
      sharpness: 0.88,
      tipFactor: 0.96,
      massKg: 0.14,
      hasGuard: false,
      accentHex: '#94a3b8',
      forensicSummary: 'Short thin folding blade; shallow reach, often arrested by ribs/sternum.',
      forensicSummaryTh: 'ใบมีดสั้นบางพับได้ ระยะแทงตื้น มักหยุดที่กระดูกซี่โครงหรือกระดูกอก',
    },
    slash: {
      id: 'flip_knife', name: 'Flip Knife', shortName: 'Flip Knife',
      nameTh: 'มีดพับ (Flip Knife)', shortNameTh: 'มีดพับ',
      summaryTh: 'ใบมีดสั้นคมบาง สร้างแผลเฉือนขอบเรียบ ยาวแต่ตื้น (≤2.5 ซม.)',
      woundClass: 'incised',
      bladeLengthCm: 8.5, bladeWidthCm: 2.2, spineThicknessCm: 0.3, sharpness: 0.9, massKg: 0.14,
      tipWeightFactor: 0.85, maxBaseCutDepthCm: 2.4, maxContactLengthCm: 18, marginAbrasion: 0.08,
      curveAmount: 0.06, isAxeHead: false, hasGuard: false, handleLengthCm: 11.0,
    },
  },
  {
    id: 'kabar',
    class: 'melee',
    nameTh: 'มีดต่อสู้ KA-BAR',
    model: { file: 'weapon_kabar.glb', overallLengthM: 0.305 },
    stab: {
      id: 'kabar',
      name: 'KA-BAR Combat Knife (Clip Point)',
      shortName: 'KA-BAR',
      nameTh: 'มีดต่อสู้ KA-BAR',
      shortNameTh: 'KA-BAR',
      bladeLengthCm: 17.8,
      handleLengthCm: 12.7,
      maxWidthCm: 3.2,
      thicknessCm: 0.6,
      taperRatio: 0.42,
      edgeType: 'single',
      sharpness: 0.86,
      tipFactor: 1.12,
      massKg: 0.31,
      hasGuard: true,
      accentHex: '#f59e0b',
      forensicSummary: 'Thick clip-point combat blade; deep penetration with one blunt (spine) wound corner.',
      forensicSummaryTh: 'ใบมีดต่อสู้หนาปลายแหลมแบบ Clip Point แทงเข้าลึก มุมแผลด้านสันมีดทู่',
    },
    slash: {
      id: 'kabar', name: 'KA-BAR Combat Knife', shortName: 'KA-BAR',
      nameTh: 'มีดต่อสู้ KA-BAR', shortNameTh: 'KA-BAR',
      summaryTh: 'ใบมีดหนาน้ำหนักดี ฟันเฉือนได้ลึกปานกลาง ขอบแผลค่อนข้างเรียบ',
      woundClass: 'incised',
      bladeLengthCm: 17.8, bladeWidthCm: 3.2, spineThicknessCm: 0.6, sharpness: 0.86, massKg: 0.31,
      tipWeightFactor: 1.05, maxBaseCutDepthCm: 4.8, maxContactLengthCm: 24, marginAbrasion: 0.2,
      curveAmount: 0.05, isAxeHead: false, hasGuard: true, handleLengthCm: 12.7,
    },
  },
  {
    id: 'machete',
    class: 'melee',
    nameTh: 'มีดพร้า (Machete)',
    model: { file: 'weapon_machete.glb', overallLengthM: 0.58 },
    stab: {
      id: 'machete',
      name: 'Heavy Bush Machete',
      shortName: 'Machete',
      nameTh: 'มีดพร้า / มาเชเต้ (Machete)',
      shortNameTh: 'มีดพร้า',
      bladeLengthCm: 44.0,
      handleLengthCm: 14.0,
      maxWidthCm: 5.6,
      thicknessCm: 0.32,
      taperRatio: 0.2,
      edgeType: 'single',
      sharpness: 0.82,
      tipFactor: 0.78,
      massKg: 0.75,
      hasGuard: true,
      accentHex: '#84cc16',
      forensicSummary: 'Long wide blade with a blunt-ish tip; stabs are less efficient but wounds are wide.',
      forensicSummaryTh: 'ใบมีดยาวกว้าง ปลายไม่แหลมมาก แทงเข้ายากกว่ามีดปลายแหลมแต่ปากแผลกว้าง',
    },
    slash: {
      id: 'machete', name: 'Heavy Bush Machete', shortName: 'Machete',
      nameTh: 'มีดพร้า / มาเชเต้ (Machete)', shortNameTh: 'มีดพร้า',
      summaryTh: 'ใบมีดยาวน้ำหนักปลายสูง สร้างแผลผสมฟัน-สับลึกและสามารถบากกระดูกได้',
      woundClass: 'mixed',
      bladeLengthCm: 44.0, bladeWidthCm: 5.6, spineThicknessCm: 0.32, sharpness: 0.82, massKg: 0.75,
      tipWeightFactor: 1.45, maxBaseCutDepthCm: 8.5, maxContactLengthCm: 28, marginAbrasion: 0.35,
      curveAmount: 0.14, isAxeHead: false, hasGuard: true, handleLengthCm: 14.0,
    },
  },
  {
    id: 'katana',
    class: 'melee',
    nameTh: 'ดาบคาตานะ (Katana)',
    model: {
      file: 'weapon_katana.glb',
      legacy: {
        mainMeshName: 'weapon_katana',
        mainMeshPattern: /katana|blade|sword/i,
        marker: 'blade_tip',
        markerPattern: /blade_tip|tip/i,
        referenceLengthM: 1.0,
      },
    },
    stab: {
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
    slash: {
      id: 'katana', name: 'Curved Katana', shortName: 'Katana',
      nameTh: 'ดาบคาตานะ (Katana)', shortNameTh: 'คาตานะ',
      summaryTh: 'ดาบโค้งคมจัดและน้ำหนักสูง ฟันลากได้ยาวและลึกมากถึงอวัยวะภายในและกระดูก',
      woundClass: 'mixed',
      bladeLengthCm: 65.0, bladeWidthCm: 3.2, spineThicknessCm: 0.72, sharpness: 0.98, massKg: 1.1,
      tipWeightFactor: 1.35, maxBaseCutDepthCm: 12.0, maxContactLengthCm: 35, marginAbrasion: 0.18,
      curveAmount: 0.24, isAxeHead: false, hasGuard: true, handleLengthCm: 29.0,
    },
  },
];

// ---------------------------------------------------------------------------
// Procedural presets without a 3D model (kept for engine/replay compatibility; not in menu).
// ---------------------------------------------------------------------------
export const STAB_ONLY_PRESETS: readonly BladePreset[] = [
  {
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
  {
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
  {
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
  {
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
  {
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
];

export const SLASH_ONLY_PRESETS: readonly SlashWeaponPreset[] = [
  {
    id: 'box_cutter', name: 'Utility Box Cutter', shortName: 'Box Cutter',
    nameTh: 'มีดคัตเตอร์ (Box Cutter)', shortNameTh: 'คัตเตอร์',
    summaryTh: 'ใบมีดบางคมจัด สร้างแผลเฉือนผิวหนังขอบเรียบความลึกตื้น (≤2.2 ซม.)',
    woundClass: 'incised',
    bladeLengthCm: 5.5, bladeWidthCm: 1.6, spineThicknessCm: 0.06, sharpness: 1.0, massKg: 0.08,
    tipWeightFactor: 0.8, maxBaseCutDepthCm: 1.5, maxContactLengthCm: 22, marginAbrasion: 0.05,
    curveAmount: 0, isAxeHead: false, hasGuard: false, handleLengthCm: 8.5,
  },
  {
    id: 'chef_knife', name: "8\" Chef's Knife", shortName: 'Chef Knife',
    nameTh: 'มีดทำครัว 8 นิ้ว (Chef Knife)', shortNameTh: 'มีดทำครัว',
    summaryTh: 'ใบมีดคมยาว สร้างแผลฟันเฉือนขอบเรียบความลึกปานกลางถึงลึก',
    woundClass: 'incised',
    bladeLengthCm: 20.0, bladeWidthCm: 4.5, spineThicknessCm: 0.25, sharpness: 0.94, massKg: 0.25,
    tipWeightFactor: 1.0, maxBaseCutDepthCm: 4.5, maxContactLengthCm: 25, marginAbrasion: 0.12,
    curveAmount: 0.08, isAxeHead: false, hasGuard: false, handleLengthCm: 12.0,
  },
  {
    id: 'meat_cleaver', name: 'Heavy Meat Cleaver', shortName: 'Cleaver',
    nameTh: 'มีดปังตอ (Meat Cleaver)', shortNameTh: 'ปังตอ',
    summaryTh: 'ใบมีดสั้นหนักมาก สร้างแผลสับขอบช้ำถลอกพร้อมแรงกระแทกทำให้กระดูกแตกร้าว',
    woundClass: 'chop',
    bladeLengthCm: 19.0, bladeWidthCm: 9.0, spineThicknessCm: 0.55, sharpness: 0.78, massKg: 0.95,
    tipWeightFactor: 1.55, maxBaseCutDepthCm: 7.0, maxContactLengthCm: 14, marginAbrasion: 0.65,
    curveAmount: 0.02, isAxeHead: false, hasGuard: false, handleLengthCm: 13.5,
  },
  {
    id: 'hatchet', name: 'Camp Hatchet / Axe', shortName: 'Hatchet',
    nameTh: 'ขวานมือ (Camp Hatchet)', shortNameTh: 'ขวานมือ',
    summaryTh: 'หัวขวานรูปลิ่มน้ำหนักมาก สร้างแผลสับรุนแรง ขอบแผลช้ำถลอก และกระดูกแตกร้าวแบบลิ่ม',
    woundClass: 'chop',
    bladeLengthCm: 36.0, bladeWidthCm: 10.2, spineThicknessCm: 2.0, sharpness: 0.66, massKg: 1.35,
    tipWeightFactor: 1.8, maxBaseCutDepthCm: 9.0, maxContactLengthCm: 11, marginAbrasion: 0.92,
    curveAmount: 0.1, isAxeHead: true, hasGuard: false, handleLengthCm: 34.0,
  },
];

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------
export const FIREARM_MENU: readonly FirearmEntry[] = FIREARMS.filter((f) => f.inMenu);

export function getFirearmEntry(id: WeaponId): FirearmEntry {
  const entry = FIREARMS.find((f) => f.id === id);
  if (!entry) throw new Error(`[weaponsConfig] Unknown firearm id: ${id}`);
  return entry;
}

export function findMeleeEntry(id: string): MeleeEntry | null {
  return MELEE.find((m) => m.id === id) ?? null;
}

// Measured blade lengths (cm) from `BladeBase` → `BladeTip` of loaded GLBs.
const measuredBladeLengthCm = new Map<string, number>();
const measurementListeners = new Set<() => void>();

/**
 * Registers a runtime-measured cutting-edge length. Ignored if implausible
 * (outside 0.6×–1.5× of the configured value) to guard against misplaced markers.
 */
export function setMeasuredBladeLength(id: string, lengthCm: number): void {
  const entry = findMeleeEntry(id);
  if (!entry || !Number.isFinite(lengthCm) || lengthCm <= 0) return;
  const ref = entry.stab.bladeLengthCm;
  if (lengthCm < ref * 0.6 || lengthCm > ref * 1.5) {
    console.warn(
      `[weaponsConfig] Ignoring measured blade length ${lengthCm.toFixed(1)} cm for ${id} (config ${ref} cm).`
    );
    return;
  }
  measuredBladeLengthCm.set(id, Number(lengthCm.toFixed(1)));
  for (const cb of measurementListeners) cb();
}

export function getMeasuredBladeLength(id: string): number | null {
  return measuredBladeLengthCm.get(id) ?? null;
}

export function onBladeMeasurementChanged(cb: () => void): () => void {
  measurementListeners.add(cb);
  return () => measurementListeners.delete(cb);
}
