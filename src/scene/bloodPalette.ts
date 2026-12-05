import { Color3, Color4, type PBRMaterial } from '@babylonjs/core';

/**
 * Single shared human-blood palette + PBR preset helper.
 * Every blood element (wound / cloth soak, mouth + chest stains, gravity streams, droplets, floor pool)
 * pulls its base colour from here so they all read as the same deep dark-crimson. Never scarlet / tomato red,
 * zero emissive, lighting always on, low wet roughness.
 */

export type BloodPresetKey = 'woundCore' | 'freshFlow' | 'clothSoak';

export interface BloodPreset {
  /** sRGB hex base colour */
  readonly hex: string;
  /** Wet roughness (0.06 - 0.14) */
  readonly roughness: number;
  readonly clearCoatIntensity: number;
  readonly clearCoatRoughness: number;
}

export const BLOOD_PRESETS: Readonly<Record<BloodPresetKey, BloodPreset>> = {
  /** Very dark crimson-black wet sheen (wound interior / margin). */
  woundCore: { hex: '#1c0205', roughness: 0.07, clearCoatIntensity: 1.0, clearCoatRoughness: 0.03 },
  /** Streams, mouth streaks, droplets: deep rich dark red, glossy. */
  freshFlow: { hex: '#430208', roughness: 0.09, clearCoatIntensity: 0.95, clearCoatRoughness: 0.035 },
  /** Absorbed crimson on fabric: slightly darker / desaturated. */
  clothSoak: { hex: '#3a0509', roughness: 0.13, clearCoatIntensity: 0.7, clearCoatRoughness: 0.06 },
};

/** Extra shades derived from the same family (arterial spurts are only slightly livelier, still dark). */
export const BLOOD_HEX = {
  arterial: '#580409',
  venous: '#380307',
  /** Diluted capillary margin of a cloth soak (low alpha, brown-crimson). */
  soakMargin: '#701416',
  /** Torn / clotted core. */
  clot: '#140003',
} as const;

/** 0..255 RGB bytes for canvas / ImageData painting. */
export function bloodRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

/** Linear-space Color3 for PBR albedo. */
export function bloodColor3(hex: string): Color3 {
  return Color3.FromHexString(hex).toLinearSpace();
}

/** Gamma-space Color4 for particle systems. */
export function bloodColor4(hex: string, alpha: number, scale = 1): Color4 {
  const c = Color3.FromHexString(hex);
  return new Color4(c.r * scale, c.g * scale, c.b * scale, alpha);
}

/** Applies preset optics to a PBR material: base colour, no emissive, lit, low wet roughness, clearcoat. */
export function applyBloodPreset(mat: PBRMaterial, key: BloodPresetKey, opts?: { keepAlbedo?: boolean }): void {
  const p = BLOOD_PRESETS[key];
  if (!opts?.keepAlbedo) mat.albedoColor = bloodColor3(p.hex);
  mat.emissiveColor = Color3.Black();
  mat.disableLighting = false;
  mat.metallic = 0;
  mat.roughness = p.roughness;
  mat.clearCoat.isEnabled = true;
  mat.clearCoat.isTintEnabled = false;
  mat.clearCoat.indexOfRefraction = 1.38;
  mat.clearCoat.intensity = p.clearCoatIntensity;
  mat.clearCoat.roughness = p.clearCoatRoughness;
}
