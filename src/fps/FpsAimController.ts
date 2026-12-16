import { FPS_CONFIG, type FpsAimTier } from './fpsConfig';
import type { FpsWeaponDef } from './fpsWeaponTable';

const ease = (t: number): number => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const BASE_TAN = Math.tan(FPS_CONFIG.fovLandscapeVertical * 0.5);

export type FpsBreathState = 'idle' | 'holding' | 'exhausted';

/**
 * 2-tier aiming (tactical ADS / sniper scope), zoom-scaled FOV, scoped breathing sway with Hold Breath,
 * crouch eye height and camera recoil climb. Pure state: no DOM, no scene access.
 */
export class FpsAimController {
  private weapon: FpsWeaponDef | null = null;
  private wanted = false;
  /** Forced out of the optic (bolt / pump cycle). */
  private suppressed = false;
  private aimK = 0;
  private crouched = false;
  private eye: number = FPS_CONFIG.eyeHeight;
  private time = 0;

  private breathInput = false;
  private stamina: number = FPS_CONFIG.holdBreathMaxS;
  private exhausted = 0;
  private breathState: FpsBreathState = 'idle';
  /** Current breathing-sway amplitude (rad); eases toward the tier/stance target, 0 at the hip */
  private swayAmp = 0;

  private recoilPitch = 0;
  private recoilYaw = 0;
  private lastShotAge = 10;

  private swayYaw = 0;
  private swayPitch = 0;

  setWeapon(def: FpsWeaponDef): void {
    this.weapon = def;
    this.wanted = false;
    this.suppressed = false;
    this.aimK = 0;
    this.recoilPitch = 0;
    this.recoilYaw = 0;
  }

  /** Static tier of the current weapon's optic. */
  getWeaponTier(): FpsAimTier {
    const w = this.weapon;
    if (!w || w.kind !== 'firearm') return 'none';
    return w.hasSniperScope ? 'scope' : 'ads';
  }

  canAim(): boolean {
    return this.getWeaponTier() !== 'none';
  }

  setAiming(on: boolean): void {
    this.wanted = on && this.canAim();
  }

  toggleAiming(): void {
    this.setAiming(!this.wanted);
  }

  isAiming(): boolean {
    return this.wanted;
  }

  setSuppressed(on: boolean): void {
    this.suppressed = on;
  }

  /** 0 = hip, 1 = fully aimed (eased). */
  getAimK(): number {
    return ease(this.aimK);
  }

  /** True once the sniper optic has taken over the view (viewmodel hidden, 2D overlay shown). */
  isScopeView(): boolean {
    return this.getWeaponTier() === 'scope' && this.aimK >= FPS_CONFIG.scopeOverlayAt;
  }

  toggleCrouch(): boolean {
    this.crouched = !this.crouched;
    return this.crouched;
  }

  isCrouched(): boolean {
    return this.crouched;
  }

  getEyeHeight(): number {
    return this.eye;
  }

  setHoldBreath(held: boolean): void {
    this.breathInput = held;
  }

  getBreathState(): FpsBreathState {
    return this.breathState;
  }

  getBreath01(): number {
    return this.stamina / FPS_CONFIG.holdBreathMaxS;
  }

  /** Called per shot: progressive climb during sustained fire. */
  addRecoil(pitchRad: number, yawJitterRad: number): void {
    const sustained = this.lastShotAge < 0.25 ? 1.25 : 1;
    this.recoilPitch -= pitchRad * sustained; // negative pitch = up
    this.recoilYaw += (Math.random() * 2 - 1) * yawJitterRad;
    this.recoilPitch = Math.max(-0.22, this.recoilPitch);
    this.lastShotAge = 0;
  }

  reset(): void {
    this.wanted = false;
    this.suppressed = false;
    this.aimK = 0;
    this.crouched = false;
    this.eye = FPS_CONFIG.eyeHeight;
    this.breathInput = false;
    this.stamina = FPS_CONFIG.holdBreathMaxS;
    this.exhausted = 0;
    this.breathState = 'idle';
    this.recoilPitch = 0;
    this.recoilYaw = 0;
    this.swayAmp = 0;
    this.swayYaw = 0;
    this.swayPitch = 0;
  }

  /** @param dt real seconds (aiming & breathing are never slowed by tactical slow-mo). */
  update(dt: number, speed01: number): void {
    this.time += dt;
    const target = this.wanted && !this.suppressed ? 1 : 0;
    const rate = FPS_CONFIG.aimLerpRate * (target < this.aimK && this.suppressed ? 1.6 : 1);
    this.aimK += (target - this.aimK) * (1 - Math.exp(-rate * dt));
    if (Math.abs(target - this.aimK) < 0.002) this.aimK = target;

    const eyeTarget = this.crouched ? FPS_CONFIG.crouchEyeHeight : FPS_CONFIG.eyeHeight;
    this.eye += (eyeTarget - this.eye) * (1 - Math.exp(-FPS_CONFIG.crouchLerpRate * dt));

    // Hold breath (only meaningful through the scope)
    const scoped = this.isScopeView();
    if (this.exhausted > 0) this.exhausted = Math.max(0, this.exhausted - dt);
    const canHold = scoped && this.breathInput && this.exhausted <= 0 && this.stamina > 0;
    if (canHold) {
      this.stamina = Math.max(0, this.stamina - dt);
      if (this.stamina <= 0) this.exhausted = FPS_CONFIG.breathExhaustedS;
    } else {
      this.stamina = Math.min(FPS_CONFIG.holdBreathMaxS, this.stamina + (dt * FPS_CONFIG.holdBreathMaxS) / FPS_CONFIG.holdBreathRecoverS);
    }
    this.breathState = canHold && this.stamina > 0 ? 'holding' : this.exhausted > 0 ? 'exhausted' : 'idle';

    // Breathing sway: strong through the scope, subtle in tactical ADS, none at the hip
    const tierK = this.getWeaponTier() === 'scope' ? 1 : this.getWeaponTier() === 'ads' ? 0.22 : 0;
    const stateK = this.breathState === 'holding' ? 0.1 : this.breathState === 'exhausted' ? 1.9 : 1;
    const postureK = (this.crouched ? 0.6 : 1) * (1 + Math.min(1.5, speed01) * 1.2);
    const ampTarget = FPS_CONFIG.scopeSwayRad * tierK * stateK * postureK * this.getAimK();
    this.swayAmp += (ampTarget - this.swayAmp) * (1 - Math.exp(-4 * dt));
    const t = this.time;
    this.swayYaw = this.swayAmp * (Math.sin(t * 0.83) + 0.45 * Math.sin(t * 2.1 + 0.7));
    this.swayPitch = this.swayAmp * (0.8 * Math.sin(t * 1.27 + 1.3) + 0.35 * Math.sin(t * 2.9));

    // Recoil recovery: slow while the trigger is cycling (climb), quick once released
    this.lastShotAge += dt;
    const rec = this.lastShotAge < 0.14 ? 1.2 : 7.5;
    const k = Math.exp(-rec * dt);
    this.recoilPitch *= k;
    this.recoilYaw *= k;
  }

  /** Additive camera rotation (sway + recoil climb). */
  getViewOffset(): { pitch: number; yaw: number } {
    return { pitch: this.swayPitch + this.recoilPitch, yaw: this.swayYaw + this.recoilYaw };
  }

  /** Zoomed FOV for the camera's current fov mode; `baseFov` is the un-zoomed value for that mode. */
  computeFov(baseFov: number): number {
    const w = this.weapon;
    if (!w || this.getWeaponTier() === 'none' || w.adsFov <= 0) return baseFov;
    const zoom = BASE_TAN / Math.tan((w.adsFov * Math.PI) / 360);
    const z = 1 + (Math.max(1, zoom) - 1) * this.getAimK();
    return 2 * Math.atan(Math.tan(baseFov * 0.5) / z);
  }
}
