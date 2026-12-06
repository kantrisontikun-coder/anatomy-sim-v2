import {
  AbstractMesh,
  Color3,
  Effect,
  Mesh,
  MeshBuilder,
  ReflectionProbe,
  RenderTargetTexture,
  Scene,
  ShaderMaterial,
  SphericalHarmonics,
  SphericalPolynomial,
  Texture,
  Vector3,
} from '@babylonjs/core';
import type { BackgroundPreset } from '../types';
import type { EnvironmentPresetId, TimeOfDayLighting } from './types';
import { hourWindow } from './shared/envSceneKit';

// ---------------------------------------------------------------------------
// Keyframed 0-24h Atmospheric Model
// ---------------------------------------------------------------------------

interface SkyKeyframe {
  readonly hour: number;
  readonly zenith: [number, number, number];
  readonly mid: [number, number, number];
  readonly horizon: [number, number, number];
  readonly nadir: [number, number, number];
  readonly keyColor: [number, number, number];
  readonly keyIntensity: number;
  readonly fillColor: [number, number, number];
  readonly fillIntensity: number;
  readonly rimColor: [number, number, number];
  readonly rimIntensity: number;
  readonly hemiSky: [number, number, number];
  readonly hemiGround: [number, number, number];
  readonly hemiIntensity: number;
  readonly fog: [number, number, number];
  readonly exposure: number;
  readonly contrast: number;
  readonly iblIntensity: number;
  readonly bloomWeight: number;
}

const OUTDOOR_KEYFRAMES: readonly SkyKeyframe[] = [
  {
    hour: 0.0,
    zenith: [0.014, 0.022, 0.055],
    mid: [0.026, 0.042, 0.095],
    horizon: [0.052, 0.075, 0.135],
    nadir: [0.015, 0.02, 0.032],
    keyColor: [0.64, 0.78, 1.0],
    keyIntensity: 0.62,
    fillColor: [0.22, 0.34, 0.56],
    fillIntensity: 0.24,
    rimColor: [0.58, 0.76, 1.0],
    rimIntensity: 0.52,
    hemiSky: [0.22, 0.31, 0.52],
    hemiGround: [0.06, 0.07, 0.10],
    hemiIntensity: 0.34,
    fog: [0.042, 0.062, 0.105],
    exposure: 1.08,
    contrast: 1.16,
    iblIntensity: 0.52,
    bloomWeight: 0.38,
  },
  {
    hour: 4.75,
    zenith: [0.02, 0.032, 0.078],
    mid: [0.045, 0.06, 0.13],
    horizon: [0.12, 0.11, 0.19],
    nadir: [0.02, 0.025, 0.04],
    keyColor: [0.72, 0.78, 0.98],
    keyIntensity: 0.58,
    fillColor: [0.30, 0.36, 0.58],
    fillIntensity: 0.25,
    rimColor: [0.66, 0.76, 1.0],
    rimIntensity: 0.48,
    hemiSky: [0.28, 0.34, 0.55],
    hemiGround: [0.08, 0.08, 0.11],
    hemiIntensity: 0.36,
    fog: [0.085, 0.092, 0.145],
    exposure: 1.08,
    contrast: 1.16,
    iblIntensity: 0.56,
    bloomWeight: 0.34,
  },
  {
    // Dawn 06:15
    hour: 6.25,
    zenith: [0.11, 0.18, 0.38],
    mid: [0.46, 0.34, 0.46],
    horizon: [0.98, 0.56, 0.38],
    nadir: [0.16, 0.12, 0.14],
    keyColor: [1.0, 0.74, 0.56],
    keyIntensity: 1.55,
    fillColor: [0.64, 0.74, 0.96],
    fillIntensity: 0.42,
    rimColor: [1.0, 0.78, 0.64],
    rimIntensity: 0.78,
    hemiSky: [0.78, 0.66, 0.80],
    hemiGround: [0.24, 0.18, 0.15],
    hemiIntensity: 0.52,
    fog: [0.62, 0.44, 0.40],
    exposure: 1.04,
    contrast: 1.15,
    iblIntensity: 0.78,
    bloomWeight: 0.28,
  },
  {
    hour: 8.5,
    zenith: [0.14, 0.36, 0.72],
    mid: [0.36, 0.60, 0.86],
    horizon: [0.78, 0.86, 0.92],
    nadir: [0.22, 0.26, 0.30],
    keyColor: [1.0, 0.95, 0.87],
    keyIntensity: 1.85,
    fillColor: [0.74, 0.85, 1.0],
    fillIntensity: 0.48,
    rimColor: [0.92, 0.96, 1.0],
    rimIntensity: 0.56,
    hemiSky: [0.76, 0.86, 0.98],
    hemiGround: [0.26, 0.24, 0.21],
    hemiIntensity: 0.58,
    fog: [0.64, 0.74, 0.84],
    exposure: 0.98,
    contrast: 1.12,
    iblIntensity: 0.86,
    bloomWeight: 0.18,
  },
  {
    // Noon 12:30
    hour: 12.5,
    zenith: [0.11, 0.34, 0.74],
    mid: [0.31, 0.59, 0.89],
    horizon: [0.72, 0.85, 0.95],
    nadir: [0.24, 0.28, 0.31],
    keyColor: [1.0, 0.98, 0.94],
    keyIntensity: 2.05,
    fillColor: [0.76, 0.88, 1.0],
    fillIntensity: 0.52,
    rimColor: [0.90, 0.96, 1.0],
    rimIntensity: 0.52,
    hemiSky: [0.80, 0.90, 1.0],
    hemiGround: [0.28, 0.26, 0.23],
    hemiIntensity: 0.64,
    fog: [0.64, 0.77, 0.88],
    exposure: 0.95,
    contrast: 1.12,
    iblIntensity: 0.90,
    bloomWeight: 0.15,
  },
  {
    hour: 15.75,
    zenith: [0.13, 0.33, 0.68],
    mid: [0.40, 0.56, 0.78],
    horizon: [0.86, 0.78, 0.68],
    nadir: [0.22, 0.21, 0.20],
    keyColor: [1.0, 0.91, 0.76],
    keyIntensity: 1.88,
    fillColor: [0.70, 0.80, 0.96],
    fillIntensity: 0.45,
    rimColor: [1.0, 0.88, 0.72],
    rimIntensity: 0.66,
    hemiSky: [0.78, 0.82, 0.92],
    hemiGround: [0.26, 0.22, 0.18],
    hemiIntensity: 0.56,
    fog: [0.68, 0.64, 0.58],
    exposure: 0.98,
    contrast: 1.14,
    iblIntensity: 0.84,
    bloomWeight: 0.22,
  },
  {
    // Golden Hour 17:30
    hour: 17.5,
    zenith: [0.10, 0.16, 0.36],
    mid: [0.54, 0.30, 0.36],
    horizon: [1.0, 0.47, 0.20],
    nadir: [0.17, 0.11, 0.10],
    keyColor: [1.0, 0.62, 0.32],
    keyIntensity: 1.78,
    fillColor: [0.52, 0.62, 0.88],
    fillIntensity: 0.38,
    rimColor: [1.0, 0.70, 0.40],
    rimIntensity: 0.92,
    hemiSky: [0.82, 0.56, 0.54],
    hemiGround: [0.26, 0.16, 0.12],
    hemiIntensity: 0.50,
    fog: [0.64, 0.36, 0.26],
    exposure: 1.03,
    contrast: 1.18,
    iblIntensity: 0.82,
    bloomWeight: 0.32,
  },
  {
    // Deep Twilight 19:00
    hour: 19.0,
    zenith: [0.032, 0.05, 0.13],
    mid: [0.11, 0.10, 0.22],
    horizon: [0.34, 0.19, 0.24],
    nadir: [0.04, 0.04, 0.06],
    keyColor: [0.76, 0.74, 0.94],
    keyIntensity: 0.74,
    fillColor: [0.30, 0.38, 0.64],
    fillIntensity: 0.28,
    rimColor: [0.68, 0.76, 1.0],
    rimIntensity: 0.62,
    hemiSky: [0.34, 0.38, 0.60],
    hemiGround: [0.09, 0.08, 0.11],
    hemiIntensity: 0.38,
    fog: [0.15, 0.12, 0.19],
    exposure: 1.08,
    contrast: 1.17,
    iblIntensity: 0.60,
    bloomWeight: 0.36,
  },
  {
    // Night 22:30
    hour: 22.5,
    zenith: [0.014, 0.022, 0.055],
    mid: [0.026, 0.042, 0.095],
    horizon: [0.052, 0.075, 0.135],
    nadir: [0.015, 0.02, 0.032],
    keyColor: [0.64, 0.78, 1.0],
    keyIntensity: 0.66,
    fillColor: [0.22, 0.34, 0.56],
    fillIntensity: 0.24,
    rimColor: [0.58, 0.76, 1.0],
    rimIntensity: 0.54,
    hemiSky: [0.22, 0.31, 0.52],
    hemiGround: [0.06, 0.07, 0.10],
    hemiIntensity: 0.34,
    fog: [0.042, 0.062, 0.105],
    exposure: 1.08,
    contrast: 1.16,
    iblIntensity: 0.52,
    bloomWeight: 0.38,
  },
  {
    hour: 24.0,
    zenith: [0.014, 0.022, 0.055],
    mid: [0.026, 0.042, 0.095],
    horizon: [0.052, 0.075, 0.135],
    nadir: [0.015, 0.02, 0.032],
    keyColor: [0.64, 0.78, 1.0],
    keyIntensity: 0.62,
    fillColor: [0.22, 0.34, 0.56],
    fillIntensity: 0.24,
    rimColor: [0.58, 0.76, 1.0],
    rimIntensity: 0.52,
    hemiSky: [0.22, 0.31, 0.52],
    hemiGround: [0.06, 0.07, 0.10],
    hemiIntensity: 0.34,
    fog: [0.042, 0.062, 0.105],
    exposure: 1.08,
    contrast: 1.16,
    iblIntensity: 0.52,
    bloomWeight: 0.38,
  },
];

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpTuple(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number
): Color3 {
  return new Color3(lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t));
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / Math.max(1e-5, e1 - e0));
  return t * t * (3 - 2 * t);
}

export function computeTimeOfDayLighting(
  rawHour: number,
  preset: EnvironmentPresetId,
  studioTheme: BackgroundPreset
): TimeOfDayLighting {
  const hour = ((rawHour % 24) + 24) % 24;

  // Locate surrounding keyframes
  let k0 = OUTDOOR_KEYFRAMES[0];
  let k1 = OUTDOOR_KEYFRAMES[OUTDOOR_KEYFRAMES.length - 1];
  for (let i = 0; i < OUTDOOR_KEYFRAMES.length - 1; i++) {
    if (hour >= OUTDOOR_KEYFRAMES[i].hour && hour <= OUTDOOR_KEYFRAMES[i + 1].hour) {
      k0 = OUTDOOR_KEYFRAMES[i];
      k1 = OUTDOOR_KEYFRAMES[i + 1];
      break;
    }
  }
  const span = Math.max(1e-4, k1.hour - k0.hour);
  const tRaw = clamp01((hour - k0.hour) / span);
  const t = tRaw * tRaw * (3 - 2 * tRaw);

  // Sun orbital arc: rises ~05:45, zenith ~12:15, sets ~18:45
  const solarPhase = ((hour - 6.0) / 12.0) * Math.PI;
  const sunElevationRad = Math.sin(solarPhase) * 1.12; // max ~64 deg for sculpted shadows
  const sunAzimuthRad = -Math.PI * 0.62 + ((hour - 6.0) / 12.0) * Math.PI * 1.24;
  const cosElev = Math.cos(sunElevationRad);
  // Keep Z slightly positive at midday so front of subject is cleanly modeled
  const sunDirection = new Vector3(
    Math.sin(sunAzimuthRad) * cosElev,
    Math.sin(sunElevationRad),
    Math.cos(sunAzimuthRad) * cosElev * 0.72 + 0.34 * Math.max(0, Math.sin(sunElevationRad))
  ).normalize();

  // Moon orbital arc: rises ~18:30, peaks ~00:30, sets ~06:30
  const moonHour = (hour + 12.0) % 24;
  const moonPhase = ((moonHour - 6.0) / 12.0) * Math.PI;
  const moonElev = Math.max(0.24, Math.sin(moonPhase) * 0.88);
  const moonAzimuth = -Math.PI * 0.45 + ((moonHour - 6.0) / 12.0) * Math.PI * 0.9;
  const moonDirection = new Vector3(
    Math.sin(moonAzimuth) * Math.cos(moonElev),
    Math.sin(moonElev),
    Math.cos(moonAzimuth) * Math.cos(moonElev) * 0.8 + 0.25
  ).normalize();

  const dayFactor = smoothstep(-0.08, 0.22, sunDirection.y);
  const nightFactor = 1 - dayFactor;
  const dawnPeak = Math.exp(-Math.pow((hour - 6.25) / 1.15, 2));
  const duskPeak = Math.exp(-Math.pow((hour - 17.55) / 1.15, 2));
  const goldenFactor = clamp01(Math.max(dawnPeak, duskPeak));

  // Choose active celestial key emitter (sun during day, moon at night)
  // Light direction points FROM sky TOWARD ground (negated sky vector)
  const activeSkyPos =
    dayFactor >= 0.25
      ? new Vector3(sunDirection.x, Math.max(0.24, sunDirection.y), sunDirection.z).normalize()
      : new Vector3(moonDirection.x, Math.max(0.32, moonDirection.y), moonDirection.z).normalize();
  const keyLightDirection = activeSkyPos.scale(-1).normalize();

  let skyZenith = lerpTuple(k0.zenith, k1.zenith, t);
  let skyMid = lerpTuple(k0.mid, k1.mid, t);
  let skyHorizon = lerpTuple(k0.horizon, k1.horizon, t);
  let skyNadir = lerpTuple(k0.nadir, k1.nadir, t);
  let keyColor = lerpTuple(k0.keyColor, k1.keyColor, t);
  let keyIntensity = lerp(k0.keyIntensity, k1.keyIntensity, t);
  let fillColor = lerpTuple(k0.fillColor, k1.fillColor, t);
  let fillIntensity = lerp(k0.fillIntensity, k1.fillIntensity, t);
  let rimColor = lerpTuple(k0.rimColor, k1.rimColor, t);
  let rimIntensity = lerp(k0.rimIntensity, k1.rimIntensity, t);
  let hemiSkyColor = lerpTuple(k0.hemiSky, k1.hemiSky, t);
  let hemiGroundColor = lerpTuple(k0.hemiGround, k1.hemiGround, t);
  let hemiIntensity = lerp(k0.hemiIntensity, k1.hemiIntensity, t);
  let fogColor = lerpTuple(k0.fog, k1.fog, t);
  let fogDensity = 0.011;
  let exposure = lerp(k0.exposure, k1.exposure, t);
  let contrast = lerp(k0.contrast, k1.contrast, t);
  let iblIntensity = lerp(k0.iblIntensity, k1.iblIntensity, t);
  let bloomWeight = lerp(k0.bloomWeight, k1.bloomWeight, t);

  const sunDiscColor = Color3.Lerp(
    new Color3(1.0, 0.56, 0.24),
    new Color3(1.0, 0.98, 0.90),
    smoothstep(0.05, 0.45, sunDirection.y)
  );
  const moonDiscColor = new Color3(0.84, 0.91, 1.0);

  // Per-preset atmospheric tuning
  if (preset === 'beach') {
    fogDensity = lerp(0.010, 0.015, goldenFactor * 0.6 + nightFactor * 0.4);
    // Warm sunlit sand bounce & azure/teal horizon richness
    hemiGroundColor = Color3.Lerp(hemiGroundColor, new Color3(0.42, 0.34, 0.24), dayFactor * 0.48);
    skyHorizon = Color3.Lerp(skyHorizon, new Color3(0.76, 0.88, 0.96), dayFactor * (1 - goldenFactor) * 0.25);
    iblIntensity *= 1.02;
  } else if (preset === 'bamboo') {
    // Lush misty bamboo canopy: cooler emerald ambient bounce + richer atmospheric fog
    fogDensity = lerp(0.048, 0.056, nightFactor * 0.5 + goldenFactor * 0.5);
    // Pure-green exponential haze: the 30m bamboo ring dissolves into jade mist (no warm/yellow cast)
    const forestHaze = Color3.Lerp(new Color3(0.3, 0.47, 0.34), new Color3(0.025, 0.065, 0.04), nightFactor);
    fogColor = Color3.Lerp(fogColor, forestHaze, 0.82);
    skyHorizon = forestHaze.clone();
    skyMid = Color3.Lerp(skyMid, forestHaze.scale(0.95), 0.85);
    skyZenith = Color3.Lerp(skyZenith, forestHaze.scale(0.8), 0.5);
    hemiGroundColor = Color3.Lerp(hemiGroundColor, new Color3(0.14, 0.24, 0.12), 0.58);
    hemiSkyColor = Color3.Lerp(hemiSkyColor, new Color3(0.68, 0.88, 0.72), dayFactor * 0.26);
    keyIntensity *= 0.92;
    iblIntensity *= 0.88;
    bloomWeight = lerp(bloomWeight, 0.42, nightFactor * 0.6);
  } else if (preset === 'neon_city') {
    // Rainy urban atmosphere: violet-slate night smog, wet cyan/magenta sheen, stronger bloom
    fogDensity = lerp(0.018, 0.028, nightFactor * 0.7 + 0.3);
    const neonSmog = new Color3(0.12, 0.06, 0.18);
    const neonHorizon = new Color3(0.24, 0.08, 0.26);
    skyZenith = Color3.Lerp(skyZenith, new Color3(0.03, 0.025, 0.075), nightFactor * 0.78);
    skyMid = Color3.Lerp(skyMid, neonSmog, nightFactor * 0.72);
    skyHorizon = Color3.Lerp(skyHorizon, neonHorizon, nightFactor * 0.82);
    fogColor = Color3.Lerp(fogColor, new Color3(0.10, 0.065, 0.14), nightFactor * 0.85);
    hemiSkyColor = Color3.Lerp(hemiSkyColor, new Color3(0.32, 0.24, 0.46), nightFactor * 0.65);
    hemiGroundColor = Color3.Lerp(hemiGroundColor, new Color3(0.16, 0.08, 0.18), nightFactor * 0.7);
    rimColor = Color3.Lerp(rimColor, new Color3(0.30, 0.88, 1.0), nightFactor * 0.72);
    rimIntensity = lerp(rimIntensity, 0.92, nightFactor);
    keyIntensity = lerp(keyIntensity * 0.92, 0.72, nightFactor);
    iblIntensity = lerp(iblIntensity * 0.92, 0.72, nightFactor);
    bloomWeight = lerp(bloomWeight, 0.52, nightFactor * 0.85);
    exposure = lerp(exposure, 1.06, nightFactor);
    // Overcast daylight: flat grey-blue sky, softer key, stronger diffuse sky bounce
    const overcast = dayFactor * (1 - goldenFactor * 0.6);
    const cloudDeck = new Color3(0.5, 0.53, 0.57);
    skyZenith = Color3.Lerp(skyZenith, cloudDeck.scale(0.82), overcast * 0.8);
    skyMid = Color3.Lerp(skyMid, cloudDeck, overcast * 0.8);
    skyHorizon = Color3.Lerp(skyHorizon, cloudDeck.scale(1.1), overcast * 0.75);
    fogColor = Color3.Lerp(fogColor, new Color3(0.42, 0.45, 0.49), overcast * 0.7);
    keyIntensity *= 1 - overcast * 0.32;
    hemiIntensity *= 1 + overcast * 0.22;
  } else if (preset === 'ancient_sanctuary') {
    // Dry classical sanctuary air: crisp sunlit travertine bounce by day, dramatic amber dusk, silver moonlight at night
    fogDensity = lerp(0.0085, 0.0135, goldenFactor * 0.5 + nightFactor * 0.5);
    hemiGroundColor = Color3.Lerp(hemiGroundColor, new Color3(0.42, 0.38, 0.32), dayFactor * 0.45);
    keyIntensity *= lerp(1.06, 1.12, nightFactor);
    keyColor = Color3.Lerp(keyColor, new Color3(0.76, 0.85, 1.0), nightFactor * 0.55);
    rimColor = Color3.Lerp(rimColor, new Color3(0.78, 0.88, 1.0), nightFactor * 0.5);
    bloomWeight = lerp(bloomWeight, 0.44, nightFactor * 0.7);
  } else if (preset === 'frozen_aurora') {
    // Sub-arctic frozen lake: crisp sunlit ice glare by day, pink/violet alpenglow at dawn/dusk, soft teal aurora tint 20:00-04:00
    const aurora = hourWindow(hour, 20.0, 4.0, 1.35);
    fogDensity = lerp(0.010, 0.0155, goldenFactor * 0.4 + nightFactor * 0.5);
    hemiGroundColor = Color3.Lerp(hemiGroundColor, new Color3(0.56, 0.65, 0.76), dayFactor * 0.55);
    skyHorizon = Color3.Lerp(skyHorizon, new Color3(0.84, 0.92, 0.99), dayFactor * (1 - goldenFactor) * 0.35);
    iblIntensity *= lerp(1.12, 1.04, nightFactor);
    // Pink / violet alpenglow at dawn & dusk
    skyHorizon = Color3.Lerp(skyHorizon, new Color3(0.98, 0.48, 0.68), goldenFactor * 0.72);
    skyMid = Color3.Lerp(skyMid, new Color3(0.50, 0.30, 0.62), goldenFactor * 0.72);
    skyZenith = Color3.Lerp(skyZenith, new Color3(0.14, 0.14, 0.36), goldenFactor * 0.55);
    fogColor = Color3.Lerp(fogColor, new Color3(0.56, 0.36, 0.54), goldenFactor * 0.65);
    rimColor = Color3.Lerp(rimColor, new Color3(1.0, 0.66, 0.84), goldenFactor * 0.65);
    // Soft teal-emerald ambient aurora tint during 20:00-04:00
    skyMid = Color3.Lerp(skyMid, new Color3(0.04, 0.14, 0.18), aurora * 0.75);
    skyHorizon = Color3.Lerp(skyHorizon, new Color3(0.05, 0.18, 0.21), aurora * 0.72);
    fogColor = Color3.Lerp(fogColor, new Color3(0.035, 0.125, 0.15), aurora * 0.78);
    hemiSkyColor = Color3.Lerp(hemiSkyColor, new Color3(0.16, 0.46, 0.44), aurora * 0.62);
    hemiGroundColor = Color3.Lerp(hemiGroundColor, new Color3(0.08, 0.22, 0.24), aurora * 0.68);
    rimColor = Color3.Lerp(rimColor, new Color3(0.24, 0.92, 0.82), aurora * 0.7);
    rimIntensity = lerp(rimIntensity, 0.82, aurora);
    bloomWeight = lerp(bloomWeight, 0.48, aurora * 0.8);
  } else if (preset === 'gothic_cathedral') {
    // Moody dim indoor ambient/IBL so stained-glass volumetric shafts & candle flames pop,
    // while keeping a clean neutral key light on the central anatomical subject
    fogDensity = lerp(0.022, 0.030, nightFactor);
    const cathHaze = Color3.Lerp(new Color3(0.068, 0.066, 0.088), new Color3(0.026, 0.028, 0.044), nightFactor);
    fogColor = cathHaze;
    skyZenith = cathHaze.scale(0.55);
    skyMid = cathHaze.scale(0.75);
    skyHorizon = cathHaze.scale(0.95);
    skyNadir = cathHaze.scale(0.45);
    hemiSkyColor = Color3.Lerp(new Color3(0.38, 0.39, 0.50), new Color3(0.24, 0.27, 0.42), nightFactor);
    hemiGroundColor = new Color3(0.05, 0.05, 0.07);
    hemiIntensity = lerp(0.22, 0.14, nightFactor);
    fillIntensity = lerp(0.26, 0.18, nightFactor);
    rimColor = Color3.Lerp(new Color3(0.84, 0.78, 0.96), new Color3(1.0, 0.76, 0.48), nightFactor * 0.65 + goldenFactor * 0.35);
    rimIntensity = lerp(0.56, 0.68, nightFactor);
    keyIntensity = lerp(1.34, 0.96, nightFactor);
    iblIntensity = lerp(0.36, 0.26, nightFactor);
    bloomWeight = lerp(0.30, 0.44, nightFactor);
    exposure = lerp(1.04, 1.08, nightFactor);
  } else if (preset === 'sakura_shrine') {
    // Warm vermilion spring courtyard: soft blush-warm daylight, rich golden hour, serene lantern-lit night
    fogDensity = lerp(0.011, 0.017, goldenFactor * 0.5 + nightFactor * 0.5);
    const springHaze = Color3.Lerp(new Color3(0.76, 0.73, 0.76), new Color3(0.86, 0.54, 0.42), goldenFactor);
    fogColor = Color3.Lerp(fogColor, springHaze, dayFactor * 0.28);
    skyHorizon = Color3.Lerp(skyHorizon, new Color3(0.95, 0.80, 0.82), dayFactor * (0.22 + goldenFactor * 0.24));
    hemiGroundColor = Color3.Lerp(hemiGroundColor, new Color3(0.36, 0.26, 0.23), dayFactor * 0.45);
    hemiSkyColor = Color3.Lerp(hemiSkyColor, new Color3(0.92, 0.86, 0.90), dayFactor * 0.22);
    rimColor = Color3.Lerp(rimColor, new Color3(1.0, 0.74, 0.46), nightFactor * 0.35 + goldenFactor * 0.3);
    bloomWeight = lerp(bloomWeight, 0.44, nightFactor * 0.65 + goldenFactor * 0.25);
    iblIntensity *= 0.96;
  } else if (preset === 'studio') {
    // Clean neutral 3-point forensic studio lighting calibrated to dark / neutral / light theme
    // Still responds subtly in color temperature when user scrubs time-of-day
    const warmth = goldenFactor * 0.18;
    const coolNight = nightFactor * 0.22;

    const studioKeyDir = new Vector3(-0.36, -0.58, -0.73).normalize();
    const themeLight = studioTheme === 'light';
    const themeNeutral = studioTheme === 'neutral';

    const baseBg = themeLight
      ? new Color3(0.84, 0.87, 0.91)
      : themeNeutral
        ? new Color3(0.20, 0.23, 0.27)
        : new Color3(0.042, 0.064, 0.084);

    skyZenith = baseBg.scale(themeLight ? 0.96 : 0.82);
    skyMid = baseBg.clone();
    skyHorizon = baseBg.scale(themeLight ? 1.02 : 1.24);
    skyNadir = baseBg.scale(0.68);
    fogColor = baseBg.clone();
    fogDensity = 0.008;

    keyColor = new Color3(
      clamp01(1.0 + warmth * 0.05 - coolNight * 0.12),
      clamp01(0.98 - warmth * 0.08 - coolNight * 0.05),
      clamp01(0.95 - warmth * 0.20 + coolNight * 0.06)
    );
    keyIntensity = themeLight ? 1.55 : themeNeutral ? 1.45 : 1.38;
    fillColor = new Color3(0.90, 0.95, 1.0);
    fillIntensity = themeLight ? 0.62 : 0.48;
    rimColor = new Color3(0.85, 0.94, 1.0);
    rimIntensity = themeLight ? 0.58 : 0.76;
    hemiSkyColor = themeLight ? new Color3(0.96, 0.97, 1.0) : new Color3(0.88, 0.93, 0.98);
    hemiGroundColor = themeLight ? new Color3(0.48, 0.50, 0.54) : new Color3(0.12, 0.15, 0.19);
    hemiIntensity = themeLight ? 0.68 : themeNeutral ? 0.56 : 0.48;
    exposure = themeLight ? 0.96 : 1.04;
    contrast = 1.14;
    iblIntensity = themeLight ? 0.86 : themeNeutral ? 0.82 : 0.78;
    bloomWeight = 0.14;

    // Lab 0-24h: daylight through skylight/back window by day -> Darkroom Inspection Mode at night
    // (dimmed ambient + crisp near-overhead key softbox; key stays color-neutral for organ/wound fidelity)
    const darkroom = smoothstep(0.15, 0.85, nightFactor);
    const overheadKey = new Vector3(-0.1, -0.97, -0.22).normalize();
    const labKeyDir = Vector3.Lerp(studioKeyDir, overheadKey, darkroom * 0.8).normalize();
    hemiIntensity *= lerp(1, 0.36, darkroom);
    fillIntensity *= lerp(1, 0.45, darkroom);
    rimIntensity *= lerp(1, 0.82, darkroom);
    keyIntensity *= lerp(1, 1.06, darkroom);
    iblIntensity *= lerp(1, 0.62, darkroom);
    keyColor = Color3.Lerp(keyColor, new Color3(1.0, 0.99, 0.97), darkroom);
    rimColor = Color3.Lerp(rimColor, new Color3(0.62, 0.8, 1.0), darkroom * 0.6);
    const roomDim = lerp(1, 0.5, darkroom);
    skyZenith = skyZenith.scale(roomDim);
    skyMid = skyMid.scale(roomDim);
    skyHorizon = skyHorizon.scale(roomDim);
    skyNadir = skyNadir.scale(roomDim);
    fogColor = fogColor.scale(roomDim);

    return {
      hour,
      sunDirection,
      moonDirection,
      keyLightDirection: labKeyDir,
      sunElevationRad,
      dayFactor,
      nightFactor,
      goldenFactor,
      keyColor,
      keyIntensity,
      fillColor,
      fillIntensity,
      rimColor,
      rimIntensity,
      hemiSkyColor,
      hemiGroundColor,
      hemiIntensity,
      skyZenith,
      skyMid,
      skyHorizon,
      skyNadir,
      sunDiscColor,
      moonDiscColor,
      fogColor,
      fogDensity,
      exposure,
      contrast,
      iblIntensity,
      bloomWeight,
    };
  }

  // Keep the key light on the central character close to color-neutral so skin/organ/wound colors stay readable
  // in tinted scenes; mood comes from fog, rim light, sky and the environment GlowLayer instead.
  const keyNeutralize =
    preset === 'gothic_cathedral'
      ? 0.72
      : preset === 'bamboo'
        ? 0.6
        : preset === 'neon_city'
          ? 0.55
          : preset === 'frozen_aurora'
            ? 0.45
            : preset === 'sakura_shrine'
              ? 0.35
              : preset === 'ancient_sanctuary'
                ? 0.32
                : preset === 'beach'
                  ? 0.25
                  : 0;
  if (keyNeutralize > 0) {
    const lum = keyColor.r * 0.2126 + keyColor.g * 0.7152 + keyColor.b * 0.0722;
    keyColor = Color3.Lerp(keyColor, new Color3(lum, lum, lum), keyNeutralize);
  }

  return {
    hour,
    sunDirection,
    moonDirection,
    keyLightDirection,
    sunElevationRad,
    dayFactor,
    nightFactor,
    goldenFactor,
    keyColor,
    keyIntensity,
    fillColor,
    fillIntensity,
    rimColor,
    rimIntensity,
    hemiSkyColor,
    hemiGroundColor,
    hemiIntensity,
    skyZenith,
    skyMid,
    skyHorizon,
    skyNadir,
    sunDiscColor,
    moonDiscColor,
    fogColor,
    fogDensity,
    exposure,
    contrast,
    iblIntensity,
    bloomWeight,
  };
}

// ---------------------------------------------------------------------------
// Procedural GLSL Sky Dome (Sun, Moon, Twinkling Stars, Rayleigh/Mie Horizon)
// ---------------------------------------------------------------------------

const SKY_SHADER_NAME = 'envProceduralSkyDome';

function ensureSkyShaderRegistered(): void {
  if (Effect.ShadersStore[`${SKY_SHADER_NAME}VertexShader`]) return;

  Effect.ShadersStore[`${SKY_SHADER_NAME}VertexShader`] = `
    precision highp float;
    attribute vec3 position;
    uniform mat4 worldViewProjection;
    varying vec3 vDir;
    void main(void) {
      vDir = normalize(position);
      gl_Position = worldViewProjection * vec4(position, 1.0);
    }
  `;

  Effect.ShadersStore[`${SKY_SHADER_NAME}FragmentShader`] = `
    precision highp float;
    varying vec3 vDir;

    uniform vec3 uZenith;
    uniform vec3 uMid;
    uniform vec3 uHorizon;
    uniform vec3 uNadir;
    uniform vec3 uSunDir;
    uniform vec3 uSunColor;
    uniform vec3 uMoonDir;
    uniform vec3 uMoonColor;
    uniform float uDayFactor;
    uniform float uNightFactor;
    uniform float uGoldenFactor;
    uniform float uIsStudio;
    uniform float uNeonGlow;
    uniform float uTime;
    uniform float uDimFactor;

    float hash31(vec3 p) {
      p = fract(p * vec3(443.897, 441.423, 437.195));
      p += dot(p, p.yzx + 19.19);
      return fract((p.x + p.y) * p.z);
    }

    float starLayer(vec3 d, float scale, float threshold) {
      vec3 cell = floor(d * scale);
      vec3 f = fract(d * scale) - 0.5;
      float r = hash31(cell);
      if (r < threshold) return 0.0;
      vec3 jitter = vec3(
        hash31(cell + 1.7) - 0.5,
        hash31(cell + 3.1) - 0.5,
        hash31(cell + 5.9) - 0.5
      ) * 0.55;
      float dist = length(f - jitter);
      float core = smoothstep(0.17, 0.02, dist);
      float twinkle = 0.72 + 0.28 * sin(uTime * (1.8 + r * 3.5) + r * 62.83);
      return core * twinkle * ((r - threshold) / (1.0 - threshold));
    }

    void main(void) {
      vec3 dir = normalize(vDir);
      float y = dir.y;

      vec3 col;
      if (y >= 0.0) {
        float tMid = smoothstep(0.0, 0.28, y);
        float tZen = smoothstep(0.18, 0.88, y);
        col = mix(uHorizon, uMid, tMid);
        col = mix(col, uZenith, tZen);
      } else {
        float tNad = smoothstep(0.0, 0.45, -y);
        col = mix(uHorizon * 0.75, uNadir, tNad);
      }

      if (uIsStudio < 0.5) {
        // Subtle horizon atmospheric scattering band
        float horizonBand = exp(-abs(y) * 9.0);
        col += uHorizon * horizonBand * (0.14 + 0.18 * uGoldenFactor);

        // Urban neon smog horizon glow in Neon City at dusk/night
        if (uNeonGlow > 0.01) {
          float az = atan(dir.z, dir.x);
          float band = exp(-pow((y - 0.05) / 0.16, 2.0));
          vec3 magenta = vec3(0.52, 0.07, 0.34);
          vec3 cyan = vec3(0.05, 0.34, 0.48);
          vec3 urbanTint = mix(magenta, cyan, 0.5 + 0.5 * sin(az * 2.0 + 0.8));
          col += urbanTint * band * uNeonGlow * 0.55;
        }

        // Solar disc & Mie scattering aura
        float sunVis = smoothstep(-0.14, 0.06, uSunDir.y) * smoothstep(-0.04, 0.02, y);
        if (sunVis > 0.001) {
          float sunDot = max(0.0, dot(dir, normalize(uSunDir)));
          float mieWide = pow(sunDot, 5.0) * (0.16 + 0.36 * uGoldenFactor);
          float mieTight = pow(sunDot, 42.0) * 0.55;
          float disc = smoothstep(0.9986, 0.99945, sunDot) * 2.4;
          col += uSunColor * (mieWide + mieTight + disc) * sunVis;
        }

        // Lunar disc & cool silver night halo
        float moonVis = uNightFactor * smoothstep(-0.02, 0.04, y);
        if (moonVis > 0.001) {
          vec3 mDir = normalize(uMoonDir);
          float moonDot = max(0.0, dot(dir, mDir));
          float moonHalo = pow(moonDot, 16.0) * 0.14 + pow(moonDot, 120.0) * 0.35;
          float moonDisc = smoothstep(0.9991, 0.99955, moonDot);
          // Subtle lunar mare variation inside disc
          float mare = 0.82 + 0.18 * sin(dir.x * 160.0 + dir.y * 120.0) * cos(dir.z * 140.0);
          col += uMoonColor * (moonHalo + moonDisc * 1.45 * mare) * moonVis;

          // Subtle twinkling starfield away from moon glare & horizon haze
          float starFade = smoothstep(0.04, 0.28, y) * (1.0 - smoothstep(0.94, 0.995, moonDot));
          float stars = starLayer(dir, 145.0, 0.992) * 1.15 + starLayer(dir, 260.0, 0.995) * 0.65;
          col += vec3(0.84, 0.90, 1.0) * stars * starFade * uNightFactor * (1.0 - uNeonGlow * 0.55);
        }
      } else {
        // Subtle studio cyclorama overhead softbox gradient
        float softTop = smoothstep(0.1, 0.95, y) * 0.12;
        col += vec3(softTop);
      }

      col *= uDimFactor;
      gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
    }
  `;
}

// ---------------------------------------------------------------------------
// Analytic Calibrated Diffuse Spherical Polynomial (Anti-Plastic Skin Guard)
// ---------------------------------------------------------------------------

function buildCalibratedSphericalPolynomial(
  lighting: TimeOfDayLighting,
  preset: EnvironmentPresetId
): SphericalPolynomial {
  const sh = new SphericalHarmonics();

  // Sample 26 balanced spherical directions analytically from our lighting model
  // so diffuse IBL on organic skin is ultra-smooth with zero cubemap noise/plastic sheen
  const dirs: Vector3[] = [];
  for (let ix = -1; ix <= 1; ix++) {
    for (let iy = -1; iy <= 1; iy++) {
      for (let iz = -1; iz <= 1; iz++) {
        if (ix === 0 && iy === 0 && iz === 0) continue;
        dirs.push(new Vector3(ix, iy, iz).normalize());
      }
    }
  }

  const weight = (Math.PI * 4) / dirs.length;
  const sunDir = lighting.sunDirection;

  for (const d of dirs) {
    let col: Color3;
    if (d.y >= 0) {
      const midT = smoothstep(0, 0.35, d.y);
      const zenT = smoothstep(0.25, 0.92, d.y);
      col = Color3.Lerp(lighting.skyHorizon, lighting.skyMid, midT);
      col = Color3.Lerp(col, lighting.skyZenith, zenT);
    } else {
      col = Color3.Lerp(lighting.hemiGroundColor, lighting.skyNadir, smoothstep(0, 0.7, -d.y));
    }

    // Subtle directional sun/moon radiance contribution (clamped so skin stays soft matte)
    const sunDot = Math.max(0, Vector3.Dot(d, sunDir));
    if (lighting.dayFactor > 0.05 && preset !== 'studio' && preset !== 'gothic_cathedral') {
      const lobe = Math.pow(sunDot, 6) * 0.32 * lighting.dayFactor;
      col.r += lighting.keyColor.r * lobe;
      col.g += lighting.keyColor.g * lobe;
      col.b += lighting.keyColor.b * lobe;
    }

    // Subtle neon bounce in Neon City night
    if (preset === 'neon_city' && lighting.nightFactor > 0.1) {
      const horMask = Math.exp(-Math.abs(d.y) * 3.5) * lighting.nightFactor * 0.22;
      if (d.x >= 0) {
        col.r += 0.95 * horMask;
        col.g += 0.16 * horMask;
        col.b += 0.56 * horMask;
      } else {
        col.r += 0.10 * horMask;
        col.g += 0.82 * horMask;
        col.b += 0.98 * horMask;
      }
    }

    // Soft emerald-cyan aurora sky IBL bounce during 20:00-04:00 in Frozen Aurora
    if (preset === 'frozen_aurora') {
      const aurora = hourWindow(lighting.hour, 20.0, 4.0, 1.35);
      if (aurora > 0.05 && d.y > 0.05) {
        const band = smoothstep(0.05, 0.55, d.y) * aurora * 0.24;
        col.r += 0.08 * band;
        col.g += 0.88 * band;
        col.b += 0.72 * band;
      }
    }

    // Subtle warm perimeter brazier glow in Ancient Sanctuary night
    if (preset === 'ancient_sanctuary' && lighting.nightFactor > 0.1) {
      const horMask = Math.exp(-Math.abs(d.y) * 4.0) * lighting.nightFactor * 0.14;
      col.r += 0.96 * horMask;
      col.g += 0.44 * horMask;
      col.b += 0.12 * horMask;
    }

    // Gentle studio softbox balance for clean metallic/skin fidelity
    if (preset === 'studio') {
      const topFill = Math.max(0, d.y) * 0.28 + 0.18;
      col.r += lighting.hemiSkyColor.r * topFill;
      col.g += lighting.hemiSkyColor.g * topFill;
      col.b += lighting.hemiSkyColor.b * topFill;
    }

    sh.addLight(d, col, weight * 0.52);
  }

  return SphericalPolynomial.FromHarmonics(sh);
}

// ---------------------------------------------------------------------------
// SkyAndIblSystem Controller
// ---------------------------------------------------------------------------

export class SkyAndIblSystem {
  private readonly scene: Scene;
  private readonly skyDome: Mesh;
  private readonly skyMat: ShaderMaterial;
  private readonly probe: ReflectionProbe;
  private readonly extraProbeMeshes: AbstractMesh[] = [];

  private lastBakeHour = -999;
  private lastBakePreset: EnvironmentPresetId | null = null;
  private lastBakeStudioTheme: BackgroundPreset | null = null;
  private lastBakeTimeMs = 0;
  private pendingBake = true;
  private disposed = false;

  constructor(scene: Scene) {
    this.scene = scene;
    ensureSkyShaderRegistered();

    // Radius 26 with infiniteDistance = true renders cleanly behind all geometry even with camera.maxZ = 35
    this.skyDome = MeshBuilder.CreateSphere(
      'env_sky_dome',
      { diameter: 52, segments: 28 },
      scene
    );
    this.skyDome.isPickable = false;
    this.skyDome.infiniteDistance = true;
    this.skyDome.applyFog = false;
    this.skyDome.renderingGroupId = 0;

    this.skyMat = new ShaderMaterial(
      'env_sky_dome_mat',
      scene,
      { vertex: SKY_SHADER_NAME, fragment: SKY_SHADER_NAME },
      {
        attributes: ['position'],
        uniforms: [
          'worldViewProjection',
          'uZenith',
          'uMid',
          'uHorizon',
          'uNadir',
          'uSunDir',
          'uSunColor',
          'uMoonDir',
          'uMoonColor',
          'uDayFactor',
          'uNightFactor',
          'uGoldenFactor',
          'uIsStudio',
          'uNeonGlow',
          'uTime',
          'uDimFactor',
        ],
      }
    );
    this.skyMat.backFaceCulling = false;
    this.skyMat.disableDepthWrite = true;
    this.skyDome.material = this.skyMat;

    // Calibrated ReflectionProbe IBL: REFRESHRATE_RENDER_ONCE (zero per-frame overhead)
    // Only renders unlit/ShaderMaterial sky & emissive accent proxies -> zero WebGL feedback loop
    this.probe = new ReflectionProbe('env_calibrated_ibl_probe', 128, scene, true, false, false);
    this.probe.position = new Vector3(0, 1.15, 0);
    this.probe.refreshRate = RenderTargetTexture.REFRESHRATE_RENDER_ONCE;
    this.probe.cubeTexture.gammaSpace = true;
    this.probe.cubeTexture.coordinatesMode = Texture.CUBIC_MODE;
    this.probe.cubeTexture.lodGenerationScale = 0.85;
    this.probe.cubeTexture.lodGenerationOffset = -0.35;

    // Feedback-loop safety guard during one-shot probe bake
    let savedEnvTex: typeof scene.environmentTexture = null;
    this.probe.cubeTexture.onBeforeRenderObservable.add(() => {
      savedEnvTex = this.scene.environmentTexture;
      if (savedEnvTex === this.probe.cubeTexture) {
        this.scene.environmentTexture = null;
      }
    });
    this.probe.cubeTexture.onAfterRenderObservable.add(() => {
      if (savedEnvTex && !this.disposed) {
        this.scene.environmentTexture = savedEnvTex;
      }
    });

    this.rebuildProbeRenderList();
    this.scene.environmentTexture = this.probe.cubeTexture;
  }

  setExtraProbeMeshes(meshes: readonly AbstractMesh[]): void {
    this.extraProbeMeshes.length = 0;
    for (const m of meshes) {
      if (m && !m.isDisposed()) {
        this.extraProbeMeshes.push(m);
      }
    }
    this.rebuildProbeRenderList();
    this.pendingBake = true;
  }

  private rebuildProbeRenderList(): void {
    const list = this.probe.renderList;
    if (!list) return;
    list.length = 0;
    list.push(this.skyDome);
    for (const m of this.extraProbeMeshes) {
      if (!m.isDisposed()) list.push(m);
    }
  }

  markIblDirty(): void {
    this.pendingBake = true;
  }

  update(
    lighting: TimeOfDayLighting,
    preset: EnvironmentPresetId,
    studioTheme: BackgroundPreset,
    elapsedSec: number,
    dimMultiplier: number
  ): void {
    if (this.disposed) return;

    this.skyMat.setColor3('uZenith', lighting.skyZenith);
    this.skyMat.setColor3('uMid', lighting.skyMid);
    this.skyMat.setColor3('uHorizon', lighting.skyHorizon);
    this.skyMat.setColor3('uNadir', lighting.skyNadir);
    this.skyMat.setVector3('uSunDir', lighting.sunDirection);
    this.skyMat.setColor3('uSunColor', lighting.sunDiscColor);
    this.skyMat.setVector3('uMoonDir', lighting.moonDirection);
    this.skyMat.setColor3('uMoonColor', lighting.moonDiscColor);
    this.skyMat.setFloat('uDayFactor', lighting.dayFactor);
    this.skyMat.setFloat('uNightFactor', lighting.nightFactor);
    this.skyMat.setFloat('uGoldenFactor', lighting.goldenFactor);
    this.skyMat.setFloat('uIsStudio', preset === 'studio' ? 1.0 : 0.0);
    this.skyMat.setFloat('uNeonGlow', preset === 'neon_city' ? lighting.nightFactor : 0.0);
    this.skyMat.setFloat('uTime', elapsedSec);
    this.skyMat.setFloat('uDimFactor', dimMultiplier);

    // Throttled one-shot IBL re-bake: triggers immediately on preset/theme change,
    // or at most every 220ms when time-of-day moves by >= 0.35h (never per-frame)
    const nowMs = performance.now();
    const hourDelta = Math.abs(lighting.hour - this.lastBakeHour);
    const wrappedDelta = Math.min(hourDelta, 24 - hourDelta);
    const presetChanged = preset !== this.lastBakePreset || studioTheme !== this.lastBakeStudioTheme;
    const timeChangedEnough = wrappedDelta >= 0.35 && nowMs - this.lastBakeTimeMs >= 220;

    if (this.pendingBake || presetChanged || timeChangedEnough) {
      this.pendingBake = false;
      this.lastBakeHour = lighting.hour;
      this.lastBakePreset = preset;
      this.lastBakeStudioTheme = studioTheme;
      this.lastBakeTimeMs = nowMs;

      this.probe.cubeTexture.sphericalPolynomial = buildCalibratedSphericalPolynomial(
        lighting,
        preset
      );
      this.probe.refreshRate = RenderTargetTexture.REFRESHRATE_RENDER_ONCE;
      this.probe.cubeTexture.resetRefreshCounter();
    }
  }

  getIblTexture(): RenderTargetTexture {
    return this.probe.cubeTexture;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.scene.environmentTexture === this.probe.cubeTexture) {
      this.scene.environmentTexture = null;
    }
    this.probe.dispose();
    this.skyDome.dispose(false, false);
    this.skyMat.dispose(true, true);
  }
}
