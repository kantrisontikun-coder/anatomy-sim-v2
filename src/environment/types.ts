import type { Color3, Scene, TransformNode, Vector3 } from '@babylonjs/core';
import type { BackgroundPreset } from '../types';
import type { EnvGlowApi } from './shared/envGlow';

export type EnvironmentPresetId =
  | 'studio'
  | 'beach'
  | 'bamboo'
  | 'neon_city'
  | 'ancient_sanctuary'
  | 'frozen_aurora'
  | 'gothic_cathedral'
  | 'sakura_shrine';
export type EnvironmentQualityMode = 'high' | 'performance';
export type TimePresetId = 'dawn' | 'noon' | 'golden' | 'night';

export interface TimePresetMeta {
  readonly id: TimePresetId;
  readonly hour: number;
  readonly clockLabel: string;
  readonly labelTh: string;
  readonly icon: string;
}

export const TIME_PRESETS: readonly TimePresetMeta[] = [
  { id: 'dawn', hour: 6.25, clockLabel: '06:15', labelTh: 'รุ่งสาง', icon: '🌅' },
  { id: 'noon', hour: 12.5, clockLabel: '12:30', labelTh: 'เที่ยงวัน', icon: '☀️' },
  { id: 'golden', hour: 17.5, clockLabel: '17:30', labelTh: 'ยามเย็น', icon: '🌇' },
  { id: 'night', hour: 22.5, clockLabel: '22:30', labelTh: 'กลางคืน', icon: '🌙' },
];

export interface EnvironmentPresetMeta {
  readonly id: EnvironmentPresetId;
  readonly labelTh: string;
  readonly labelEn: string;
  readonly icon: string;
  readonly accent: string;
}

export const ENVIRONMENT_PRESETS: readonly EnvironmentPresetMeta[] = [
  {
    id: 'studio',
    labelTh: 'ห้องแล็บกายวิภาค',
    labelEn: 'Anatomical Inspection Lab',
    icon: '🧪',
    accent: '#2dd4bf',
  },
  {
    id: 'beach',
    labelTh: 'ชายหาด',
    labelEn: 'Beach',
    icon: '🏖️',
    accent: '#f59e0b',
  },
  {
    id: 'bamboo',
    labelTh: 'ป่าไผ่',
    labelEn: 'Bamboo Forest',
    icon: '🎋',
    accent: '#34d399',
  },
  {
    id: 'neon_city',
    labelTh: 'เมืองนีออน',
    labelEn: 'Neon City',
    icon: '🌃',
    accent: '#f472b6',
  },
  {
    id: 'ancient_sanctuary',
    labelTh: 'วิหารหินอ่อน',
    labelEn: 'Ancient Sanctuary',
    icon: '🏛️',
    accent: '#d97706',
  },
  {
    id: 'frozen_aurora',
    labelTh: 'ทะเลสาบออโรรา',
    labelEn: 'Frozen Aurora',
    icon: '🌌',
    accent: '#14b8a6',
  },
  {
    id: 'gothic_cathedral',
    labelTh: 'มหาวิหารโกธิก',
    labelEn: 'Gothic Cathedral',
    icon: '⛪',
    accent: '#a855f7',
  },
  {
    id: 'sakura_shrine',
    labelTh: 'ศาลเจ้าซากุระ',
    labelEn: 'Sakura Shrine',
    icon: '⛩️',
    accent: '#fb7185',
  },
];

export interface TimeOfDayLighting {
  readonly hour: number;
  readonly sunDirection: Vector3;
  readonly moonDirection: Vector3;
  readonly keyLightDirection: Vector3;
  readonly sunElevationRad: number;
  readonly dayFactor: number;
  readonly nightFactor: number;
  readonly goldenFactor: number;
  readonly keyColor: Color3;
  readonly keyIntensity: number;
  readonly fillColor: Color3;
  readonly fillIntensity: number;
  readonly rimColor: Color3;
  readonly rimIntensity: number;
  readonly hemiSkyColor: Color3;
  readonly hemiGroundColor: Color3;
  readonly hemiIntensity: number;
  readonly skyZenith: Color3;
  readonly skyMid: Color3;
  readonly skyHorizon: Color3;
  readonly skyNadir: Color3;
  readonly sunDiscColor: Color3;
  readonly moonDiscColor: Color3;
  readonly fogColor: Color3;
  readonly fogDensity: number;
  readonly exposure: number;
  readonly contrast: number;
  readonly iblIntensity: number;
  readonly bloomWeight: number;
}

export interface EnvironmentState {
  readonly preset: EnvironmentPresetId;
  readonly timeOfDay: number;
  readonly quality: EnvironmentQualityMode;
  readonly xrayDimming: boolean;
  readonly studioTheme: BackgroundPreset;
}

export interface EnvironmentPresetContext {
  readonly scene: Scene;
  readonly rootNode: TransformNode;
  readonly quality: EnvironmentQualityMode;
  readonly studioTheme: BackgroundPreset;
  /** Single shared include-only environment GlowLayer (neon, lanterns, monitors, bioluminescent foam). */
  readonly glow: EnvGlowApi;
}

export interface EnvironmentPresetInstance {
  readonly id: EnvironmentPresetId;
  /** Optional meshes that should be rendered into the ReflectionProbe IBL */
  readonly probeRenderMeshes?: () => readonly import('@babylonjs/core').AbstractMesh[];
  update(
    dt: number,
    elapsedSec: number,
    lighting: TimeOfDayLighting,
    quality: EnvironmentQualityMode,
    dimMultiplier: number
  ): void;
  setQuality(quality: EnvironmentQualityMode): void;
  setStudioTheme?(theme: BackgroundPreset): void;
  dispose(): void;
}
