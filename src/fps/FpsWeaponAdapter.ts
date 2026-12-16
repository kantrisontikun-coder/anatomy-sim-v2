import type { PickingInfo, Ray, Scene, UniversalCamera } from '@babylonjs/core';
import type { BallisticsSceneManager } from '../scene/BallisticsSceneManager';
import { pickFirstFlesh } from '../scene/meshClassifier';
import { FPS_CONFIG, type FpsMeleeAttack, type FpsSwingOrientation } from './fpsConfig';
import { classifyShot, classifySlash, classifyStab, type FpsHitFeedback } from './fpsHitClassifier';
import type { FpsAimController } from './FpsAimController';
import type { FpsHud } from './FpsHud';
import type { FpsViewmodels } from './FpsViewmodels';
import type { FpsWeaponDef } from './fpsWeaponTable';

const SWING_COMBO: readonly FpsSwingOrientation[] = ['horizontal', 'diag_down', 'diag_up'];
/** Look speed (px/s) above which the swing direction follows the player's aim motion. */
const SWING_INTENT_PX_S = 260;
/** Never let a heavy wound simulation starve the frame: next shot waits ≥ this × the last shot's CPU cost. */
const SHOT_COST_BACKOFF = 1.5;

const isBodyMesh = (m: { metadata?: { isCharacterBody?: boolean } | null; isVisible: boolean; isEnabled(): boolean }): boolean =>
  Boolean(m.metadata?.isCharacterBody) && m.isVisible && m.isEnabled();

export interface FpsAdapterHooks {
  /** Puts the simulator into the stab / slash mode with this weapon's preset (no-op if already there). */
  ensureMeleeMode(kind: FpsMeleeAttack): boolean;
  /** Commits an anatomical hitmarker. */
  onHit(feedback: FpsHitFeedback): void;
}

/**
 * Strict adapter: FPS attacks ONLY drive the existing pipelines —
 * firearm → `fireAlongRay`, stab → `placeAimAtScreenPoint` + `executeStab`, slash → `anchorQuickArcFromRay` + `executeSlash` (SlicePlan).
 * Owns per-weapon fire cadence (semi / full-auto RPM / bolt & pump cycle) and recoil feedback.
 */
export class FpsWeaponAdapter {
  private weapon: FpsWeaponDef | null = null;
  private cooldown = 0;
  private cycleLeft = 0;
  private triggerHeld = false;
  private triggerEdge = false;
  private comboIndex = 0;
  private rangeProbeT = 0;
  private spread = 0;
  /** Simulator modes in which FPS committed an attack (melee presets are only restored on exit if unused). */
  readonly attackedModes = new Set<'firearm' | 'stab' | 'slash'>();

  constructor(
    private readonly sm: BallisticsSceneManager,
    private readonly scene: Scene,
    private readonly camera: UniversalCamera,
    private readonly canvas: HTMLCanvasElement,
    private readonly viewmodels: FpsViewmodels,
    private readonly hud: FpsHud,
    private readonly aim: FpsAimController,
    private readonly hooks: FpsAdapterHooks
  ) {}

  setWeapon(def: FpsWeaponDef): void {
    this.weapon = def;
    this.cooldown = 0;
    this.cycleLeft = 0;
    this.triggerHeld = false;
    this.triggerEdge = false;
    this.spread = 0;
    this.aim.setSuppressed(false);
  }

  setTrigger(down: boolean): void {
    if (down && !this.triggerHeld) this.triggerEdge = true;
    this.triggerHeld = down;
  }

  isCycling(): boolean {
    return this.cycleLeft > 0;
  }

  /** 0..1 reticle bloom from recent recoil. */
  getSpread01(): number {
    return Math.min(1, this.spread);
  }

  private centerRay(length: number): Ray {
    return this.camera.getForwardRay(length);
  }

  private pickBody(maxDist: number): PickingInfo | null {
    const pick = pickFirstFlesh(this.scene, this.centerRay(maxDist + 0.5), isBodyMesh);
    return pick && pick.hit && pick.distance <= maxDist ? pick : null;
  }

  /** First visible character surface on the centre ray (cloth included) — laser dot & rangefinder. */
  pickSurface(maxDist: number): PickingInfo | null {
    const pick = this.scene.pickWithRay(this.centerRay(maxDist), isBodyMesh);
    return pick && pick.hit ? pick : null;
  }

  reachFor(kind: FpsMeleeAttack): number {
    const w = this.weapon;
    if (!w) return FPS_CONFIG.knifeRange;
    return kind === 'slash' ? w.slashReach : w.stabReach;
  }

  /**
   * Per-frame. `dt` real seconds (probes), `worldDt` time-dilated seconds (cadence, cycle) so slow-mo slows the gun too.
   * `stance` = the active melee attack type (for the reach probe).
   */
  update(dt: number, worldDt: number, stance: FpsMeleeAttack): void {
    this.cooldown = Math.max(0, this.cooldown - worldDt);
    this.spread *= Math.exp(-worldDt * 6);
    if (this.cycleLeft > 0) {
      this.cycleLeft = Math.max(0, this.cycleLeft - worldDt);
      if (this.cycleLeft <= 0) this.aim.setSuppressed(false);
    }

    const w = this.weapon;
    if (w?.kind === 'firearm') {
      const wantShot = this.triggerEdge || (this.triggerHeld && w.fireMode === 'auto');
      this.triggerEdge = false;
      if (wantShot) this.tryFire(w);
    } else {
      this.triggerEdge = false;
    }

    this.rangeProbeT -= dt;
    if (this.rangeProbeT > 0) return;
    this.rangeProbeT = 0.1;
    if (!w || w.kind === 'firearm') {
      this.hud.setRangeState('none');
      return;
    }
    this.hud.setRangeState(this.pickBody(this.reachFor(stance)) ? 'in' : 'out');
  }

  // ---------- firearms ----------

  private tryFire(w: FpsWeaponDef): void {
    if (this.cooldown > 0 || this.cycleLeft > 0 || this.viewmodels.isBusy()) return;
    if (this.sm.getSimulatorMode() !== 'firearm') return;
    const muzzle = this.viewmodels.getTipWorld() ?? undefined;
    const t0 = performance.now();
    // Terminal ballistics use the real muzzle-to-target range the player is standing at
    const report = this.sm.fireAlongRay(this.centerRay(FPS_CONFIG.gunRange), muzzle, { measureDistance: true });
    const cost = (performance.now() - t0) / 1000;
    const interval = 60 / Math.max(30, w.rpm);
    this.cooldown = Math.max(interval, cost * SHOT_COST_BACKOFF);
    this.attackedModes.add('firearm');

    this.viewmodels.playRecoil(1);
    this.aim.addRecoil(w.recoilPitchRad, w.recoilYawJitterRad);
    this.spread = Math.min(1.4, this.spread + 0.45 * Math.max(0.6, w.viewKick));
    if (w.fireMode === 'bolt' || w.fireMode === 'pump') {
      this.cycleLeft = w.cycleTimeS;
      // Bolt throw happens after the recoil settles; the optic dips out cleanly and returns afterwards
      this.viewmodels.playCycle(w.fireMode, w.cycleTimeS);
      if (w.fireMode === 'bolt') this.aim.setSuppressed(true);
    }
    const fb = classifyShot(report);
    if (fb) this.hooks.onHit(fb);
  }

  // ---------- melee ----------

  /** Explicit melee attack (desktop LMB/RMB, mobile ฟัน/แทง). Returns false if it could not start. */
  melee(kind: FpsMeleeAttack, lookVelocity: { x: number; y: number }): boolean {
    const w = this.weapon;
    if (!w || w.kind !== 'melee' || !w.meleeCapabilities.includes(kind)) return false;
    if (this.viewmodels.isBusy()) return false;
    if (this.isPipelineBusy()) {
      this.hud.showToast('กำลังจำลองบาดแผล… รอสักครู่', 900);
      return false;
    }
    if (!this.hooks.ensureMeleeMode(kind)) return false;
    this.viewmodels.setStance(kind);
    if (kind === 'stab') {
      return this.viewmodels.playStab(() => this.stabImpact());
    }
    const orientation = this.pickSwingOrientation(lookVelocity, true);
    return this.viewmodels.playSwing(orientation, () => this.slashImpact(orientation));
  }

  /** Swing plane the next slash will use (drives the oriented cut-line reticle). */
  predictSwing(lookVelocity: { x: number; y: number }): FpsSwingOrientation {
    return this.pickSwingOrientation(lookVelocity, false);
  }

  private isPipelineBusy(): boolean {
    const stabBusy = this.sm.getStabController()?.getIsAnimating() ?? false;
    const slashBusy = this.sm.getSlashController()?.getIsAnimating() ?? false;
    return stabBusy || slashBusy;
  }

  /** Swing direction from aim motion during wind-up; otherwise alternate a deterministic combo. */
  private pickSwingOrientation(v: { x: number; y: number }, commit: boolean): FpsSwingOrientation {
    const mag = Math.hypot(v.x, v.y);
    if (mag >= SWING_INTENT_PX_S) {
      if (Math.abs(v.y) > Math.abs(v.x) * 0.6) return v.y > 0 ? 'diag_down' : 'diag_up';
      return 'horizontal';
    }
    const o = SWING_COMBO[this.comboIndex % SWING_COMBO.length];
    if (commit) this.comboIndex++;
    return o;
  }

  private stabImpact(): void {
    const stab = this.sm.getStabController();
    if (!stab || !stab.isEnabled() || this.sm.getSimulatorMode() !== 'stab') return;
    const reach = this.reachFor('stab');
    if (!this.pickBody(reach)) {
      this.hud.showToast(`อยู่นอกระยะแทง (≤ ${reach.toFixed(1)} m)`, 900);
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    if (!stab.placeAimAtScreenPoint(rect.left + rect.width * 0.5, rect.top + rect.height * 0.5)) return;
    const report = stab.executeStab();
    if (report) {
      this.attackedModes.add('stab');
      const fb = classifyStab(report);
      if (fb) this.hooks.onHit(fb);
    }
  }

  private slashImpact(orientation: FpsSwingOrientation): void {
    const slash = this.sm.getSlashController();
    if (!slash || !slash.isEnabled() || this.sm.getSimulatorMode() !== 'slash') return;
    const reach = this.reachFor('slash');
    const hit = this.pickBody(reach);
    if (!hit) {
      this.hud.showToast(`อยู่นอกระยะฟัน (≤ ${reach.toFixed(1)} m)`, 900);
      return;
    }
    if (!slash.anchorQuickArcFromRay(this.centerRay(hit.distance + 0.6), orientation)) return;
    const report = slash.executeSlash();
    if (report) {
      this.attackedModes.add('slash');
      const fb = classifySlash(report);
      if (fb) this.hooks.onHit(fb);
    }
  }
}
