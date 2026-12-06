/**
 * FPS mode tuning constants (pure data). Walk plane is locked to Y = 0 so external environments align.
 */
export type CameraMode = 'INSPECT' | 'FPS';
export type FpsSwingOrientation = 'horizontal' | 'diag_down' | 'diag_up';
export type FpsMeleeAttack = 'slash' | 'stab';
/** `pump` behaves like `bolt` (manual cycle after every shot) with a pump-slide animation instead of a bolt throw. */
export type FpsFireMode = 'semi' | 'auto' | 'bolt' | 'pump';
export type FpsWeaponCategory = 'pistol' | 'rifle' | 'sniper' | 'shotgun' | 'knife' | 'longblade';
export type FpsAimTier = 'none' | 'ads' | 'scope';
export type FpsToolId = 'crouch' | 'laser' | 'slowmo' | 'xray' | 'reset' | 'character';

export const FPS_CONFIG = {
  /** Walk floor plane (world Y). Never changes: environments align to this. */
  floorY: 0,
  eyeHeight: 1.6,
  /** Crouched eye height (level with pelvis / femoral vessels). */
  crouchEyeHeight: 1.0,
  /** Exponential eye-height response (1/s). */
  crouchLerpRate: 9,
  walkSpeed: 2.1,
  sprintSpeed: 3.6,
  /** Move-speed multiplier while crouched or aiming down sights. */
  steadyMoveScale: 0.55,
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
  /** Look sensitivity (rad per CSS px). Scaled by currentFov / baseFov while zoomed. */
  mouseSensitivity: 0.0024,
  touchSensitivity: 0.0052,
  /** Landscape / desktop: vertical FOV. Portrait: horizontal FOV (so weapons never clip sideways). */
  fovLandscapeVertical: 1.0,
  fovPortraitHorizontal: 1.2,
  /** Exponential ADS / scope blend response (1/s). */
  aimLerpRate: 11,
  /** Scope blend at which the 3D viewmodel hides and the 2D mil-dot overlay takes over. */
  scopeOverlayAt: 0.62,
  /** Scoped breathing sway amplitude (rad). */
  scopeSwayRad: 0.0042,
  holdBreathMaxS: 4,
  holdBreathRecoverS: 3,
  /** Shaky-recovery window after running out of breath (s). */
  breathExhaustedS: 1.8,
  /** Tactical slow-mo playback time scale. */
  slowMoScale: 0.25,
  gunRange: 60,
  laserMaxRange: 40,
  /** Throttles for center-ray probes (s). */
  laserProbeS: 0.05,
  rangeProbeS: 0.1,
  /** Fallback melee reaches (m) when a weapon has no explicit value. */
  knifeRange: 1.8,
  katanaRange: 2.2,
  /** Viewmodels render in their own group (depth cleared) so they never clip into world geometry. */
  viewmodelRenderingGroup: 3,
} as const;

/** Desktop hotkeys map to the arsenal order: 1–9 then 0. */
export const FPS_HOTKEYS: readonly string[] = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'];
