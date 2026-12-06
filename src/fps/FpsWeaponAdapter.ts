import type { PickingInfo, Ray, Scene, UniversalCamera } from '@babylonjs/core';
import type { BallisticsSceneManager } from '../scene/BallisticsSceneManager';
import { pickFirstFlesh } from '../scene/meshClassifier';
import { FPS_CONFIG, type FpsSwingOrientation, type FpsWeaponSlot } from './fpsConfig';
import type { FpsHud } from './FpsHud';
import type { FpsViewmodels } from './FpsViewmodels';

const GUN_COOLDOWN_S = 0.2;
const SWING_COMBO: readonly FpsSwingOrientation[] = ['horizontal', 'diag_down', 'diag_up'];
/** Look speed (px/s) above which the swing direction follows the player's aim motion. */
const SWING_INTENT_PX_S = 260;

const isBodyMesh = (m: { metadata?: { isCharacterBody?: boolean } | null; isVisible: boolean; isEnabled(): boolean }): boolean =>
  Boolean(m.metadata?.isCharacterBody) && m.isVisible && m.isEnabled();

/**
 * Strict adapter: FPS attacks ONLY drive the existing pipelines —
 * gun → `fireAlongRay`, knife → `placeAimAtScreenPoint` + `executeStab`, katana → `anchorQuickArcFromRay` + `executeSlash` (SlicePlan).
 */
export class FpsWeaponAdapter {
  private cooldown = 0;
  private comboIndex = 0;
  private rangeProbeT = 0;
  /** Simulator modes in which FPS committed an attack (melee presets are only restored on exit if unused). */
  readonly attackedModes = new Set<'firearm' | 'stab' | 'slash'>();

  constructor(
    private readonly sm: BallisticsSceneManager,
    private readonly scene: Scene,
    private readonly camera: UniversalCamera,
    private readonly canvas: HTMLCanvasElement,
    private readonly viewmodels: FpsViewmodels,
    private readonly hud: FpsHud
  ) {}

  private centerRay(length: number): Ray {
    return this.camera.getForwardRay(length);
  }

  private pickBody(maxDist: number): PickingInfo | null {
    const pick = pickFirstFlesh(this.scene, this.centerRay(maxDist + 0.5), isBodyMesh);
    return pick && pick.hit && pick.distance <= maxDist ? pick : null;
  }

  private meleeRange(slot: FpsWeaponSlot): number {
    return slot === 'knife' ? FPS_CONFIG.knifeRange : FPS_CONFIG.katanaRange;
  }

  /** Per-frame: cooldowns + throttled crosshair range probe for melee slots. */
  update(dt: number, slot: FpsWeaponSlot): void {
    this.cooldown = Math.max(0, this.cooldown - dt);
    this.rangeProbeT -= dt;
    if (this.rangeProbeT > 0) return;
    this.rangeProbeT = 0.1;
    if (slot === 'gun') {
      this.hud.setRangeState('none');
      return;
    }
    this.hud.setRangeState(this.pickBody(this.meleeRange(slot)) ? 'in' : 'out');
  }

  private isPipelineBusy(slot: FpsWeaponSlot): boolean {
    if (slot === 'knife') return this.sm.getStabController()?.getIsAnimating() ?? true;
    if (slot === 'katana') return this.sm.getSlashController()?.getIsAnimating() ?? true;
    return false;
  }

  attack(slot: FpsWeaponSlot, lookVelocity: { x: number; y: number }): void {
    if (this.viewmodels.isBusy() || this.cooldown > 0) return;
    if (this.isPipelineBusy(slot)) {
      this.hud.showToast('Wound simulation still running…', 900);
      return;
    }
    if (slot === 'gun') this.fireGun();
    else if (slot === 'knife') this.viewmodels.playStab(() => this.stabImpact());
    else {
      const orientation = this.pickSwingOrientation(lookVelocity);
      this.viewmodels.playSwing(orientation, () => this.katanaImpact(orientation));
    }
  }

  /** Swing direction from aim motion during wind-up; otherwise alternate a deterministic combo. */
  private pickSwingOrientation(v: { x: number; y: number }): FpsSwingOrientation {
    const mag = Math.hypot(v.x, v.y);
    if (mag >= SWING_INTENT_PX_S) {
      if (Math.abs(v.y) > Math.abs(v.x) * 0.6) return v.y > 0 ? 'diag_down' : 'diag_up';
      return 'horizontal';
    }
    const o = SWING_COMBO[this.comboIndex % SWING_COMBO.length];
    this.comboIndex++;
    return o;
  }

  private fireGun(): void {
    if (this.sm.getSimulatorMode() !== 'firearm') return;
    this.cooldown = GUN_COOLDOWN_S;
    const muzzle = this.viewmodels.getTipWorld() ?? undefined;
    this.viewmodels.playRecoil();
    const report = this.sm.fireAlongRay(this.centerRay(FPS_CONFIG.gunRange), muzzle);
    this.attackedModes.add('firearm');
    if (report && report.projectiles.some((p) => p.hitCharacter)) this.hud.flashHit();
  }

  private stabImpact(): void {
    const stab = this.sm.getStabController();
    if (!stab || !stab.isEnabled() || this.sm.getSimulatorMode() !== 'stab') return;
    if (!this.pickBody(FPS_CONFIG.knifeRange)) {
      this.hud.showToast(`Out of reach (≤ ${FPS_CONFIG.knifeRange} m)`, 900);
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    if (!stab.placeAimAtScreenPoint(rect.left + rect.width * 0.5, rect.top + rect.height * 0.5)) return;
    const report = stab.executeStab();
    if (report) {
      this.attackedModes.add('stab');
      this.hud.flashHit();
    }
  }

  private katanaImpact(orientation: FpsSwingOrientation): void {
    const slash = this.sm.getSlashController();
    if (!slash || !slash.isEnabled() || this.sm.getSimulatorMode() !== 'slash') return;
    const hit = this.pickBody(FPS_CONFIG.katanaRange);
    if (!hit) {
      this.hud.showToast(`Out of reach (≤ ${FPS_CONFIG.katanaRange} m)`, 900);
      return;
    }
    if (!slash.anchorQuickArcFromRay(this.centerRay(hit.distance + 0.6), orientation)) return;
    const report = slash.executeSlash();
    if (report) {
      this.attackedModes.add('slash');
      this.hud.flashHit();
    }
  }
}
