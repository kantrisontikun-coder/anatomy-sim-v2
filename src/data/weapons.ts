import { FIREARMS, FIREARM_MENU } from '../config/weaponsConfig';
import type { DistanceBallistics, WeaponId, WeaponSpec } from '../types';

/** Derived from `config/weaponsConfig.ts` (single source of truth). */
export const WEAPONS: Record<WeaponId, WeaponSpec> = Object.fromEntries(
  FIREARMS.map((f) => [f.id, f.ballistics])
) as Record<WeaponId, WeaponSpec>;

/** Firearms shown in the weapon menu. */
export const WEAPON_LIST: WeaponSpec[] = FIREARM_MENU.map((f) => f.ballistics);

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
    impactEnergyPerProjectileJ: Math.round(singleEnergyJ),
    effectivePenetrationCm,
    effectiveTempCavityCm,
    effectiveSpreadDeg,
  };
}
