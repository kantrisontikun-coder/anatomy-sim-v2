import type { DistanceBallistics, WeaponId, WeaponSpec } from '../types';

export const WEAPONS: Record<WeaponId, WeaponSpec> = {
  glock19_fmj: {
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
  glock19_jhp: {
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
  colt_m1911: {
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
  m4a1_556: {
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
  m24_762: {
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
  remington_870: {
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
};

export const WEAPON_LIST: WeaponSpec[] = [
  WEAPONS.glock19_fmj,
];

/**
 * Computes realistic velocity, kinetic energy, penetration depth, cavitation radius,
 * and shotgun spread cone at a given firing distance (1m – 50m).
 */
export function computeBallisticsAtDistance(
  weapon: WeaponSpec,
  distanceMeters: number
): DistanceBallistics {
  const d = Math.max(0.05, Math.min(50, distanceMeters));
  const retention = Math.exp(-weapon.velocityDecayPerMeter * d);
  const impactVelocityMs = Math.round(weapon.muzzleVelocityMs * retention);

  // E = 0.5 * m(kg) * v^2 * pelletCount
  const singleEnergyJ =
    0.5 * (weapon.projectileMassGrams / 1000) * impactVelocityMs * impactVelocityMs;
  const impactEnergyJ = Math.round(singleEnergyJ * weapon.pelletCount);

  // Penetration scales slightly faster than linear with velocity retention.
  // Point-blank Birdshot (< 2m) behaves as a dense unified shot-cup column with much higher penetration!
  const penFactor = Math.pow(retention, 1.25);
  const birdshotPointBlankBoost =
    weapon.ammoId === 'shotgun_birdshot' && d < 2.0 ? 1 + (2.0 - d) * 0.55 : 1.0;
  const effectivePenetrationCm = Number(
    (weapon.basePenetrationCm * penFactor * birdshotPointBlankBoost).toFixed(1)
  );

  // Temporary cavitation requires high impact velocity (or massive 12G Slug momentum)
  const tempScale =
    weapon.category === 'rifle'
      ? Math.max(0.35, Math.pow(retention, 1.45))
      : Math.max(0.3, penFactor);
  const effectiveTempCavityCm = Number((weapon.temporaryCavityRadiusCm * tempScale).toFixed(1));

  // Shotgun spread: 12G Slug = 0°; Buck/Birdshot tight at <2m and widen with distance
  let effectiveSpreadDeg = 0;
  if (weapon.category === 'shotgun' && !weapon.isSlug && weapon.pelletCount > 1) {
    const baseSpread = weapon.ammoId === 'shotgun_birdshot' ? 0.55 + (d / 50) * 10.5 : 0.45 + (d / 50) * 6.8;
    effectiveSpreadDeg = Number((d < 1.0 ? baseSpread * 0.55 : baseSpread).toFixed(2));
  }

  return {
    distanceMeters: d,
    impactVelocityMs,
    impactEnergyJ,
    effectivePenetrationCm,
    effectiveTempCavityCm,
    effectiveSpreadDeg,
  };
}
