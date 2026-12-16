import { getFirearmEntry } from '../config/weaponsConfig';
import type { AmmoTypeId, AmmoTypeSpec, WeaponCategory, WeaponId, WeaponSpec } from '../types';

export const AMMO_TYPES: Record<AmmoTypeId, AmmoTypeSpec> = {
  // --- Pistol Ammo ---
  pistol_fmj: {
    id: 'pistol_fmj',
    category: 'pistol',
    nameTh: 'FMJ (หัวแข็งหุ้มทองแดง)',
    shortTag: 'FMJ',
    badgeTh: 'ทะลุลึก · โพรงแคบ',
    summaryTh: 'หัวกระสุนแข็งไม่บานออก ทะลุผ่านเนื้อเยื่อและกระดูกได้ดี มีโอกาสเกิดแผลทางออกสูง',
    accentHex: '#38bdf8',
    velocityMult: 1.0,
    penetrationMult: 1.0,
    permCavityMult: 1.0,
    tempCavityMult: 1.0,
    boneResistanceMult: 1.0,
    deflectionMult: 1.0,
    expandsOnImpact: false,
    highVelocityYaw: false,
    yawDepthCm: 0,
    fragmentsOnImpact: false,
    exitScaleBoost: 1.0,
    bleedingMult: 1.0,
  },
  pistol_jhp: {
    id: 'pistol_jhp',
    category: 'pistol',
    nameTh: 'JHP (หัวรูขยายตัว)',
    shortTag: 'JHP',
    badgeTh: 'บานเป็นดอกเห็ด · ฝังในง่าย',
    summaryTh: 'หัวกระสุนบานขยายในเนื้อเยื่อ ระยะทะลุสั้นลงแต่วงแผลถาวรกว้างและเลือดออกภายในหนัก',
    accentHex: '#f59e0b',
    velocityMult: 0.97,
    penetrationMult: 0.56,
    permCavityMult: 1.68,
    tempCavityMult: 1.45,
    boneResistanceMult: 1.25,
    deflectionMult: 1.1,
    expandsOnImpact: true,
    highVelocityYaw: false,
    yawDepthCm: 0,
    fragmentsOnImpact: false,
    exitScaleBoost: 1.38,
    bleedingMult: 1.38,
  },
  pistol_frangible: {
    id: 'pistol_frangible',
    category: 'pistol',
    nameTh: 'Frangible / RIP (แตกสะเก็ด)',
    shortTag: 'RIP',
    badgeTh: 'แตกสะเก็ดหลายทิศ · ทะลุตื้น',
    summaryTh: 'แตกกระจายเป็นสะเก็ดโลหะหลายทิศหลังเจาะเข้าไม่ลึก ทะลุตื้นแต่ทำลายเนื้อเยื่อรอบทางเข้ากว้างมาก',
    accentHex: '#ec4899',
    velocityMult: 1.06,
    penetrationMult: 0.42,
    permCavityMult: 1.85,
    tempCavityMult: 1.55,
    boneResistanceMult: 1.45,
    deflectionMult: 1.2,
    expandsOnImpact: true,
    highVelocityYaw: false,
    yawDepthCm: 0,
    fragmentsOnImpact: true,
    exitScaleBoost: 1.5,
    bleedingMult: 1.45,
  },

  // --- Rifle Ammo ---
  rifle_fmj: {
    id: 'rifle_fmj',
    category: 'rifle',
    nameTh: 'FMJ (M193 / M80 พลิกขวาง)',
    shortTag: 'FMJ',
    badgeTh: 'พลิกขวาง ~10–12ซม. · แตกสะเก็ด',
    summaryTh: 'วิ่งตรงช่วง 10–12 ซม. แรก แล้วเริ่มพลิกขวาง (Yaw/Tumble) พร้อมแตกสะเก็ดบางส่วน ทำให้แผลออกฉีกกว้างมาก',
    accentHex: '#f43f5e',
    velocityMult: 1.0,
    penetrationMult: 1.0,
    permCavityMult: 1.0,
    tempCavityMult: 1.0,
    boneResistanceMult: 1.0,
    deflectionMult: 1.0,
    expandsOnImpact: false,
    highVelocityYaw: true,
    yawDepthCm: 10.5,
    fragmentsOnImpact: true,
    exitScaleBoost: 1.25,
    bleedingMult: 1.25,
  },
  rifle_sp: {
    id: 'rifle_sp',
    category: 'rifle',
    nameTh: 'Soft Point (SP หัวตะกั่วเปลือย)',
    shortTag: 'SP',
    badgeTh: 'บานเร็ว · Shockwave รุนแรงสุด',
    summaryTh: 'หัวตะกั่วเปลือยบานตัวเร็วตั้งแต่ช่วงตื้น ถ่ายเทพลังงานจลน์และสร้างโพรงชั่วคราวรุนแรงที่สุด',
    accentHex: '#fb7185',
    velocityMult: 0.96,
    penetrationMult: 0.72,
    permCavityMult: 1.52,
    tempCavityMult: 1.28,
    boneResistanceMult: 1.15,
    deflectionMult: 1.05,
    expandsOnImpact: true,
    highVelocityYaw: true,
    yawDepthCm: 5.0,
    fragmentsOnImpact: true,
    exitScaleBoost: 1.42,
    bleedingMult: 1.5,
  },
  rifle_ap: {
    id: 'rifle_ap',
    category: 'rifle',
    nameTh: 'Armor-Piercing (AP แกนเหล็กกล้า)',
    shortTag: 'AP',
    badgeTh: 'เจาะกระดูกตรง · รูเข้า-ออกเล็ก',
    summaryTh: 'แกนเหล็กกล้าแข็งแรง เจาะทะลุซี่โครงและกระดูกสันหลังตรงโดยแทบไม่แฉลบและไม่บาน รูเข้า-ออกแคบและตรง',
    accentHex: '#22d3ee',
    velocityMult: 1.04,
    penetrationMult: 1.65,
    permCavityMult: 0.74,
    tempCavityMult: 0.62,
    boneResistanceMult: 0.38,
    deflectionMult: 0.14,
    expandsOnImpact: false,
    highVelocityYaw: false,
    yawDepthCm: 0,
    fragmentsOnImpact: false,
    exitScaleBoost: 0.52,
    bleedingMult: 0.88,
  },

  // --- Shotgun Ammo ---
  shotgun_buck00: {
    id: 'shotgun_buck00',
    category: 'shotgun',
    nameTh: '00 Buckshot (ลูกปราย 8 เม็ด)',
    shortTag: '00 Buck',
    badgeTh: '8 เม็ด · กระจายตามระยะ',
    summaryTh: 'ลูกปรายขนาด 8.4 มม. จำนวน 8 เม็ด กระจายตัวเป็นกรวยตามระยะยิง ทะลุปานกลาง-ลึก',
    accentHex: '#a855f7',
    velocityMult: 1.0,
    penetrationMult: 1.0,
    permCavityMult: 1.0,
    tempCavityMult: 1.0,
    boneResistanceMult: 1.0,
    deflectionMult: 1.0,
    expandsOnImpact: false,
    highVelocityYaw: false,
    yawDepthCm: 0,
    fragmentsOnImpact: false,
    pelletCountOverride: 8,
    spreadMult: 1.0,
    exitScaleBoost: 1.0,
    bleedingMult: 1.15,
  },
  shotgun_birdshot: {
    id: 'shotgun_birdshot',
    category: 'shotgun',
    nameTh: 'Birdshot (ลูกปรายละเอียด 24 เม็ด)',
    shortTag: 'Bird×24',
    badgeTh: '24 เม็ด · แผ่กว้าง · ทะลุตื้น',
    summaryTh: 'เม็ดตะกั่วเล็ก 24 เม็ด แผ่กระจายกว้าง ทะลุตื้น (แต่ในระยะเผาขน <2m พุ่งเกาะกลุ่มทำลายผิวและเนื้อเยื่อรุนแรงมาก)',
    accentHex: '#c084fc',
    velocityMult: 0.94,
    penetrationMult: 0.44,
    permCavityMult: 0.58,
    tempCavityMult: 0.72,
    boneResistanceMult: 1.35,
    deflectionMult: 1.25,
    expandsOnImpact: false,
    highVelocityYaw: false,
    yawDepthCm: 0,
    fragmentsOnImpact: false,
    pelletCountOverride: 24,
    spreadMult: 1.55,
    exitScaleBoost: 0.85,
    bleedingMult: 1.05,
  },
  shotgun_slug: {
    id: 'shotgun_slug',
    category: 'shotgun',
    nameTh: '12G Slug (ลูกโดดก้อนใหญ่)',
    shortTag: 'Slug',
    badgeTh: '1 นัด · บดกระดูกแหลก · แผลกว้างมาก',
    summaryTh: 'หัวตะกั่วก้อนใหญ่ 1 ออนซ์ (28 กรัม) โมเมนตัมมหาศาล บดกระดูกแหลกและสร้างโพรงแผลกว้างมาก',
    accentHex: '#f97316',
    velocityMult: 1.12,
    penetrationMult: 1.95,
    permCavityMult: 2.35,
    tempCavityMult: 3.1,
    boneResistanceMult: 0.58,
    deflectionMult: 0.45,
    expandsOnImpact: true,
    highVelocityYaw: false,
    yawDepthCm: 0,
    fragmentsOnImpact: true,
    pelletCountOverride: 1,
    spreadMult: 0,
    isSlug: true,
    exitScaleBoost: 1.65,
    bleedingMult: 1.75,
  },
};

/** Exponential velocity-decay constant of a 1 oz 12-gauge Foster slug (see `resolveWeaponSpec`). */
const FOSTER_SLUG_VELOCITY_DECAY_PER_M = 0.0062;

export function getCompatibleAmmoForCategory(category: WeaponCategory): AmmoTypeSpec[] {
  return Object.values(AMMO_TYPES).filter((a) => a.category === category);
}

export function getDefaultAmmoForWeapon(weaponId: WeaponId): AmmoTypeId {
  return getFirearmEntry(weaponId).defaultAmmo;
}

/**
 * Resolves a base WeaponSpec + selected AmmoTypeId into an effective ballistic WeaponSpec
 * without mutating the base weapon table.
 */
export function resolveWeaponSpec(base: WeaponSpec, ammoId: AmmoTypeId): WeaponSpec {
  const ammo = AMMO_TYPES[ammoId];
  if (!ammo || ammo.category !== base.category) {
    return base;
  }

  // Normalize Glock 19 JHP base spec back to FMJ baseline when combining with other pistol ammo types
  const normalizedBasePen =
    base.id === 'glock19_jhp' ? 36 : base.basePenetrationCm;
  const normalizedBasePerm =
    base.id === 'glock19_jhp' ? 9.0 : base.permanentCavityMm;
  const normalizedBaseTemp =
    base.id === 'glock19_jhp' ? 0.6 : base.temporaryCavityRadiusCm;

  const pelletCount = ammo.pelletCountOverride ?? base.pelletCount;
  const muzzleVelocityMs = Math.round(base.muzzleVelocityMs * ammo.velocityMult);

  let projectileMassGrams = base.projectileMassGrams;
  let velocityDecayPerMeter = base.velocityDecayPerMeter;
  if (ammo.isSlug) {
    projectileMassGrams = 28.4; // 1 oz 12G Foster Slug
    // A 28 g slug cannot share the drag-per-mass of a 3.5 g buckshot sphere. Published Foster slug drop
    // (1 oz, 1560 fps muzzle -> ~1175 fps at 50 yd) gives k = ln(1560/1175) / 45.72 m ≈ 0.0062 /m.
    velocityDecayPerMeter = FOSTER_SLUG_VELOCITY_DECAY_PER_M;
  } else if (ammo.id === 'shotgun_birdshot') {
    projectileMassGrams = 1.15; // Fine birdshot pellet
  }
  if (!ammo.isSlug && base.category === 'shotgun' && projectileMassGrams !== base.projectileMassGrams) {
    // Same-material lead spheres: drag decay k = ρ·Cd·A / (2m) ∝ d² / d³ ∝ m^(-1/3),
    // so smaller pellets shed velocity faster than the 00-buck pellets the base constant was tuned for.
    velocityDecayPerMeter = Number(
      (base.velocityDecayPerMeter * Math.cbrt(base.projectileMassGrams / projectileMassGrams)).toFixed(5)
    );
  }

  const muzzleEnergyJ = Math.round(
    0.5 * (projectileMassGrams / 1000) * muzzleVelocityMs * muzzleVelocityMs * pelletCount
  );

  const baseTitle = base.name.replace(/\s*\([^)]*\)$/, '');
  const shortBase = base.shortName.replace(/\s+(FMJ|JHP)$/i, '');

  return {
    ...base,
    name: `${baseTitle} (${ammo.shortTag})`,
    shortName: `${shortBase} ${ammo.shortTag}`,
    ammoTypeTh: ammo.nameTh,
    ammoId: ammo.id,
    ammoShortTag: ammo.shortTag,
    muzzleVelocityMs,
    projectileMassGrams,
    muzzleEnergyJ,
    velocityDecayPerMeter,
    basePenetrationCm: Number((normalizedBasePen * ammo.penetrationMult).toFixed(1)),
    permanentCavityMm: Number((normalizedBasePerm * ammo.permCavityMult).toFixed(1)),
    temporaryCavityRadiusCm: Number((normalizedBaseTemp * ammo.tempCavityMult).toFixed(1)),
    pelletCount,
    spreadDeg:
      ammo.spreadMult !== undefined ? Number((base.spreadDeg * ammo.spreadMult).toFixed(2)) : base.spreadDeg,
    expandsOnImpact: ammo.expandsOnImpact,
    highVelocityYaw: ammo.highVelocityYaw,
    yawDepthCm: ammo.yawDepthCm,
    fragmentsOnImpact: ammo.fragmentsOnImpact,
    boneResistanceMult: ammo.boneResistanceMult,
    deflectionMult: ammo.deflectionMult,
    isSlug: Boolean(ammo.isSlug),
    exitScaleBoost: ammo.exitScaleBoost,
    bleedingMult: ammo.bleedingMult,
    summaryTh: ammo.summaryTh,
    accentHex: ammo.accentHex,
  };
}
