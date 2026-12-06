import { FIREARM_MENU, MELEE, type FirearmEntry, type MeleeEntry } from '../config/weaponsConfig';
import type { WeaponId } from '../types';
import {
  FPS_CONFIG,
  FPS_HOTKEYS,
  type FpsFireMode,
  type FpsMeleeAttack,
  type FpsWeaponCategory,
} from './fpsConfig';

/** Hold pose: screen-frustum fractions (x right, y up) at camera-space depth d; Euler (pitch, yaw, roll) in camera space. */
export interface FpsPose {
  readonly fx: number;
  readonly fy: number;
  readonly d: number;
  readonly rx: number;
  readonly ry: number;
  readonly rz: number;
  readonly scale: number;
}

export interface FpsPoseSet {
  readonly landscape: FpsPose;
  readonly portrait: FpsPose;
}

/** FPS-only presentation & handling metadata. Every field has a category fallback, so new `.glb` weapons work automatically. */
export interface FpsWeaponMeta {
  /** Grip pivot as fractions of the model's longest (along) / second (up) extents from its bounds centre. */
  readonly fpsGripOffset: { readonly along: number; readonly up: number };
  /** Extra hold rotation (rad, camera space). */
  readonly fpsRotation: { readonly x: number; readonly y: number; readonly z: number };
  /** Viewmodel scale multiplier. */
  readonly fpsScale: number;
  /** Camera-space nudge (m) added to the auto-measured sight alignment while aiming. */
  readonly adsOffset: { readonly x: number; readonly y: number; readonly z: number };
  /** Aimed vertical-equivalent FOV (deg). */
  readonly adsFov: number;
  readonly hasSniperScope: boolean;
  readonly hasLaserSight: boolean;
  readonly fireMode: FpsFireMode;
  /** Cyclic rate (auto) or max trigger rate (semi), rounds per minute. */
  readonly rpm: number;
  /** Manual bolt / pump cycle time (s). */
  readonly cycleTimeS: number;
  /** Camera pitch climb per shot (rad) and random yaw jitter (rad). */
  readonly recoilPitchRad: number;
  readonly recoilYawJitterRad: number;
  /** Viewmodel kick strength (1 = pistol). */
  readonly viewKick: number;
  readonly meleeCapabilities: readonly FpsMeleeAttack[];
  readonly stabReach: number;
  readonly slashReach: number;
  /** Default melee stance when the weapon is drawn. */
  readonly defaultStance: FpsMeleeAttack;
  readonly icon: string;
  /** Hip / stab-ready hold. */
  readonly poses: FpsPoseSet;
  /** Slash-ready guard (melee only; falls back to `poses`). */
  readonly slashPoses: FpsPoseSet | null;
}

export interface FpsWeaponDef extends FpsWeaponMeta {
  readonly id: string;
  readonly kind: 'firearm' | 'melee';
  readonly category: FpsWeaponCategory;
  readonly nameTh: string;
  readonly shortName: string;
  /** GLB file under `public/models/`. */
  readonly file: string;
  readonly markerPattern: RegExp;
  /** Firearms: the muzzle marker also defines the model's "up" side (bore sits above the grip). */
  readonly markerDefinesUp: boolean;
  /** Real overall length (m) the viewmodel is normalised to. */
  readonly lengthM: number;
  readonly firearmId: WeaponId | null;
  readonly meleePresetId: MeleeEntry['id'] | null;
  readonly hotkey: string | null;
}

const pose = (fx: number, fy: number, d: number, rx: number, ry: number, rz: number, scale = 1): FpsPose => ({
  fx,
  fy,
  d,
  rx,
  ry,
  rz,
  scale,
});

const ZERO3 = { x: 0, y: 0, z: 0 } as const;

const FIREARM_BASE = {
  fpsRotation: ZERO3,
  fpsScale: 1,
  adsOffset: ZERO3,
  hasSniperScope: false,
  hasLaserSight: true,
  meleeCapabilities: [] as readonly FpsMeleeAttack[],
  stabReach: 0,
  slashReach: 0,
  defaultStance: 'stab' as FpsMeleeAttack,
  slashPoses: null,
};

/** Category fallbacks. Poses mirror the tuned PR #26 pistol / KA-BAR / katana holds. */
const CATEGORY_DEFAULTS: Record<FpsWeaponCategory, FpsWeaponMeta> = {
  pistol: {
    ...FIREARM_BASE,
    fpsGripOffset: { along: -0.18, up: -0.22 },
    adsFov: 48,
    fireMode: 'semi',
    rpm: 400,
    cycleTimeS: 0,
    recoilPitchRad: 0.016,
    recoilYawJitterRad: 0.004,
    viewKick: 1,
    icon: '🔫',
    poses: {
      landscape: pose(0.4, -0.62, 0.5, 0, -0.05, 0),
      portrait: pose(0.28, -0.5, 0.48, 0, -0.08, 0, 0.9),
    },
  },
  rifle: {
    ...FIREARM_BASE,
    fpsGripOffset: { along: -0.15, up: -0.25 },
    adsFov: 45,
    fireMode: 'auto',
    rpm: 750,
    cycleTimeS: 0,
    recoilPitchRad: 0.0075,
    recoilYawJitterRad: 0.0028,
    viewKick: 0.6,
    icon: '🪖',
    poses: {
      landscape: pose(0.34, -0.56, 0.36, 0, -0.04, 0),
      portrait: pose(0.24, -0.46, 0.36, 0, -0.06, 0, 0.84),
    },
  },
  sniper: {
    ...FIREARM_BASE,
    fpsGripOffset: { along: -0.18, up: -0.25 },
    adsFov: 17,
    hasSniperScope: true,
    fireMode: 'bolt',
    rpm: 60,
    cycleTimeS: 1.1,
    recoilPitchRad: 0.045,
    recoilYawJitterRad: 0.008,
    viewKick: 1.3,
    icon: '🎯',
    poses: {
      landscape: pose(0.34, -0.58, 0.38, 0, -0.04, 0),
      portrait: pose(0.24, -0.48, 0.38, 0, -0.06, 0, 0.82),
    },
  },
  shotgun: {
    ...FIREARM_BASE,
    fpsGripOffset: { along: -0.18, up: -0.22 },
    adsFov: 48,
    fireMode: 'pump',
    rpm: 80,
    cycleTimeS: 0.7,
    recoilPitchRad: 0.04,
    recoilYawJitterRad: 0.01,
    viewKick: 1.4,
    icon: '💥',
    poses: {
      landscape: pose(0.34, -0.58, 0.38, 0, -0.04, 0),
      portrait: pose(0.24, -0.48, 0.38, 0, -0.06, 0, 0.84),
    },
  },
  knife: {
    fpsGripOffset: { along: -0.36, up: 0 },
    fpsRotation: ZERO3,
    fpsScale: 1,
    adsOffset: ZERO3,
    adsFov: 0,
    hasSniperScope: false,
    hasLaserSight: false,
    fireMode: 'semi',
    rpm: 0,
    cycleTimeS: 0,
    recoilPitchRad: 0,
    recoilYawJitterRad: 0,
    viewKick: 0,
    meleeCapabilities: ['slash', 'stab'],
    stabReach: FPS_CONFIG.knifeRange,
    slashReach: FPS_CONFIG.knifeRange - 0.1,
    defaultStance: 'stab',
    icon: '🔪',
    poses: {
      landscape: pose(0.44, -0.62, 0.46, -0.12, -0.2, -0.25),
      portrait: pose(0.3, -0.5, 0.44, -0.12, -0.24, -0.25, 0.9),
    },
    // Edge-out raised guard: blade tilted up and rolled so the cutting edge faces the target
    slashPoses: {
      landscape: pose(0.5, -0.5, 0.46, -0.75, -0.35, 0.55),
      portrait: pose(0.34, -0.42, 0.44, -0.7, -0.38, 0.5, 0.9),
    },
  },
  longblade: {
    fpsGripOffset: { along: -0.4, up: 0 },
    fpsRotation: ZERO3,
    fpsScale: 1,
    adsOffset: ZERO3,
    adsFov: 0,
    hasSniperScope: false,
    hasLaserSight: false,
    fireMode: 'semi',
    rpm: 0,
    cycleTimeS: 0,
    recoilPitchRad: 0,
    recoilYawJitterRad: 0,
    viewKick: 0,
    meleeCapabilities: ['slash', 'stab'],
    stabReach: FPS_CONFIG.katanaRange,
    slashReach: FPS_CONFIG.katanaRange + 0.1,
    defaultStance: 'slash',
    icon: '⚔️',
    // Thrust-ready: blade levelled forward, tip toward the crosshair
    poses: {
      landscape: pose(0.4, -0.6, 0.6, -0.08, -0.16, -0.2),
      portrait: pose(0.28, -0.5, 0.58, -0.08, -0.2, -0.2, 0.82),
    },
    slashPoses: {
      landscape: pose(0.52, -0.78, 0.62, -0.95, -0.25, 0.35),
      portrait: pose(0.36, -0.64, 0.6, -0.85, -0.3, 0.3, 0.82),
    },
  },
};

/** Per-weapon overrides (only what differs from the category fallback). Unknown ids simply use their category. */
const FPS_WEAPON_OVERRIDES: Readonly<Record<string, Partial<FpsWeaponMeta>>> = {
  colt_m1911: { recoilPitchRad: 0.022, rpm: 360 },
  desert_eagle_50ae: { recoilPitchRad: 0.034, rpm: 240, viewKick: 1.5, icon: '🦅' },
  m4a1_556: { rpm: 800 },
  flip_knife: { stabReach: 1.7, slashReach: 1.6 },
  machete: { defaultStance: 'slash', icon: '🗡️' },
};

/** Explicit category overrides (otherwise derived from the registry entry). */
const FPS_CATEGORY_OVERRIDES: Readonly<Record<string, FpsWeaponCategory>> = {
  m24_762: 'sniper',
};

function firearmCategory(e: FirearmEntry): FpsWeaponCategory {
  const forced = FPS_CATEGORY_OVERRIDES[e.id];
  if (forced) return forced;
  const c = e.ballistics.category;
  if (c === 'rifle' && /sniper|bolt/i.test(e.ballistics.name)) return 'sniper';
  return c === 'pistol' || c === 'rifle' || c === 'shotgun' ? c : 'pistol';
}

function meleeCategory(e: MeleeEntry): FpsWeaponCategory {
  const forced = FPS_CATEGORY_OVERRIDES[e.id];
  if (forced) return forced;
  return e.stab.bladeLengthCm >= 35 ? 'longblade' : 'knife';
}

function modelLength(e: FirearmEntry | MeleeEntry, fallback: number): number {
  const len = e.model.overallLengthM ?? e.model.legacy?.referenceLengthM;
  return len && Number.isFinite(len) && len > 0 ? len : fallback;
}

function meta(id: string, category: FpsWeaponCategory): FpsWeaponMeta {
  return { ...CATEGORY_DEFAULTS[category], ...(FPS_WEAPON_OVERRIDES[id] ?? {}) };
}

function shortTh(nameTh: string): string {
  return nameTh.replace(/\s*\(.*\)\s*$/, '').trim() || nameTh;
}

function buildArsenal(): FpsWeaponDef[] {
  const out: FpsWeaponDef[] = [];
  for (const f of FIREARM_MENU) {
    const category = firearmCategory(f);
    out.push({
      ...meta(f.id, category),
      id: f.id,
      kind: 'firearm',
      category,
      nameTh: f.nameTh,
      shortName: f.ballistics.shortName,
      file: f.model.file,
      markerPattern: f.model.legacy?.markerPattern ?? /muzzle/i,
      markerDefinesUp: true,
      lengthM: modelLength(f, 0.22),
      firearmId: f.id,
      meleePresetId: null,
      hotkey: null,
    });
  }
  for (const m of MELEE) {
    const category = meleeCategory(m);
    const base = meta(m.id, category);
    // Capabilities come from what the central registry actually defines for this blade
    const caps: FpsMeleeAttack[] = [];
    if (m.slash) caps.push('slash');
    if (m.stab) caps.push('stab');
    const meleeCapabilities = caps.length > 0 ? caps : base.meleeCapabilities;
    out.push({
      ...base,
      meleeCapabilities,
      defaultStance: meleeCapabilities.includes(base.defaultStance) ? base.defaultStance : meleeCapabilities[0],
      id: m.id,
      kind: 'melee',
      category,
      nameTh: shortTh(m.nameTh),
      shortName: m.slash?.shortName ?? m.stab?.shortName ?? m.id,
      file: m.model.file,
      markerPattern: m.model.legacy?.markerPattern ?? /BladeTip|blade_tip|tip/i,
      markerDefinesUp: false,
      lengthM: modelLength(m, category === 'longblade' ? 0.95 : 0.3),
      firearmId: null,
      meleePresetId: m.id,
      hotkey: null,
    });
  }
  return out.map((d, i) => ({ ...d, hotkey: FPS_HOTKEYS[i] ?? null }));
}

/** Full FPS arsenal, derived from the central weapon registry (firearms first, then blades). */
export const FPS_ARSENAL: readonly FpsWeaponDef[] = buildArsenal();

export function findFpsWeapon(id: string): FpsWeaponDef | null {
  return FPS_ARSENAL.find((w) => w.id === id) ?? null;
}

export function getPoseSet(def: FpsWeaponDef, stance: FpsMeleeAttack): FpsPoseSet {
  return def.kind === 'melee' && stance === 'slash' && def.slashPoses ? def.slashPoses : def.poses;
}

export const FIRE_MODE_LABEL: Record<FpsFireMode, string> = {
  semi: 'SEMI',
  auto: 'AUTO',
  bolt: 'BOLT',
  pump: 'PUMP',
};
