import { Color3, Color4, type PBRMaterial } from '@babylonjs/core';

/**
 * Single shared human-blood palette + PBR preset helper.
 * Every blood element (wound / cloth soak, mouth + chest stains, gravity streams, droplets, floor pool)
 * pulls its base colour from here so they all read as the same forensic crimson: a deep ruby-crimson core
 * that thins to a translucent bright crimson at the edges, with a clear wet specular sheen (low roughness).
 * Never matte brown / black ink, never scarlet / tomato red, zero emissive, lighting always on.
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
  /** Recessed wound interior: deep ruby-crimson (dark, but still red under light, never black). */
  woundCore: { hex: '#3a040b', roughness: 0.07, clearCoatIntensity: 1.0, clearCoatRoughness: 0.03 },
  /** Streams, mouth trickles, droplets: rich ruby-crimson, wet glossy. */
  freshFlow: { hex: '#6c0912', roughness: 0.08, clearCoatIntensity: 1.0, clearCoatRoughness: 0.03 },
  /** Absorbed crimson on fabric: softer, slightly darker; drawn translucent so weave / folds stay visible. */
  clothSoak: { hex: '#5a0a13', roughness: 0.2, clearCoatIntensity: 0.55, clearCoatRoughness: 0.08 },
};

/** Extra shades derived from the same family. */
export const BLOOD_HEX = {
  arterial: '#860c16',
  venous: '#5a070e',
  /** Diluted capillary margin of a cloth soak (low alpha, translucent bright crimson). */
  soakMargin: '#9a1b24',
  /** Torn / clotted core (deep ruby, not black). */
  clot: '#2a0308',
  /** Fresh torn dermal lips / thin film edges: translucent bright crimson. */
  freshRim: '#a8141f',
  /** Entry-wound abrasion collar: thin reddish-brown ring. */
  abrasion: '#7c2e22',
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
