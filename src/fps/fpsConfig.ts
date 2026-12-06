/**
 * FPS mode tuning constants (pure data). Walk plane is locked to Y = 0 so external environments align.
 */
export type FpsWeaponSlot = 'gun' | 'knife' | 'katana';
export type CameraMode = 'INSPECT' | 'FPS';
export type FpsSwingOrientation = 'horizontal' | 'diag_down' | 'diag_up';

export const FPS_WEAPON_ORDER: readonly FpsWeaponSlot[] = ['gun', 'knife', 'katana'];

export const FPS_CONFIG = {
  /** Walk floor plane (world Y). Never changes: environments align to this. */
  floorY: 0,
  eyeHeight: 1.6,
  walkSpeed: 2.1,
  sprintSpeed: 3.6,
  /** Exponential velocity response (1/s). */
  accel: 12,
  /** Square arena half-extent around the world origin (m). */
  arenaHalfExtent: 7.5,
  /** Cylindrical standoff around the dummy (clamped to this range from body bounds). */
  standoffMin: 0.65,
  standoffMax: 0.8,
  /** Spawn distance in front (+Z) of the dummy. */
  spawnDistance: 2.4,
  minZ: 0.05,
  maxZ: 80,
  pitchLimit: 1.45,
  /** Look sensitivity (rad per CSS px). */
  mouseSensitivity: 0.0024,
  touchSensitivity: 0.0052,
  /** Landscape / desktop: vertical FOV. Portrait: horizontal FOV (so weapons never clip sideways). */
  fovLandscapeVertical: 1.0,
  fovPortraitHorizontal: 1.2,
  knifeRange: 1.8,
  katanaRange: 2.2,
  gunRange: 60,
  /** Viewmodels render in their own group (depth cleared) so they never clip into world geometry. */
  viewmodelRenderingGroup: 3,
} as const;

export const FPS_SLOT_PRESETS = {
  knife: { stabPreset: 'kabar' },
  katana: { slashPreset: 'katana' },
} as const;
