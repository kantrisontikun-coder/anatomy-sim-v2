import { Camera, UniversalCamera, Vector3, type Observer, type Scene } from '@babylonjs/core';
import { MODELS_CONFIG } from '../config/modelsConfig';
import { FIREARMS, type BladePresetId, type SlashWeaponId } from '../config/weaponsConfig';
import type { BallisticsSceneManager } from '../scene/BallisticsSceneManager';
import type { AmmoTypeId, CharacterId, InteractionMode, SlowMoSpeed, WeaponId } from '../types';
import { FpsAimController } from './FpsAimController';
import { FPS_CONFIG, type CameraMode, type FpsMeleeAttack, type FpsToolId } from './fpsConfig';
import type { FpsHitFeedback } from './fpsHitClassifier';
import { FpsHud } from './FpsHud';
import { FpsInputManager, type FpsToggleAction } from './FpsInputManager';
import { FpsLaserSight } from './FpsLaserSight';
import { FpsMovement } from './FpsMovement';
import { FpsViewmodels } from './FpsViewmodels';
import { FpsWeaponAdapter } from './FpsWeaponAdapter';
import { FPS_ARSENAL, findFpsWeapon, type FpsWeaponDef } from './fpsWeaponTable';

interface InspectSnapshot {
  readonly landmarks: boolean;
  readonly hudDisplay: string;
  readonly stabPreset: BladePresetId | null;
  readonly slashPreset: SlashWeaponId | null;
  readonly weaponId: WeaponId;
  readonly ammoId: AmmoTypeId;
}

interface FirearmSuspension {
  interaction: InteractionMode;
  pins: boolean;
  slowMo: SlowMoSpeed;
}

const TOOL_POLL_S = 0.25;

/** Registry firearm id → FPS def (non-menu variants such as Glock JHP resolve to the def sharing their model). */
function resolveFirearmDef(id: WeaponId): FpsWeaponDef | null {
  const direct = FPS_ARSENAL.find((w) => w.firearmId === id);
  if (direct) return direct;
  const file = FIREARMS.find((f) => f.id === id)?.model.file;
  return (file && FPS_ARSENAL.find((w) => w.kind === 'firearm' && w.file === file)) || null;
}

/**
 * Exclusive INSPECT ⇄ FPS state machine. Only one camera ever has input attached; every transition flushes all
 * tracked pointerIds/keys, swaps HUDs, and restores the Inspect state (orbit control, pins, landmarks, weapon, replay).
 * In FPS it orchestrates the data-driven arsenal, melee stance, 2-tier aiming, crouch, laser, slow-mo, X-Ray,
 * wound reset and character switching — always through the scene manager's existing public API.
 */
export class CameraModeController {
  readonly fpsCamera: UniversalCamera;
  private mode: CameraMode = 'INSPECT';
  private weapon: FpsWeaponDef = FPS_ARSENAL[0];
  private stance: FpsMeleeAttack = 'stab';
  private readonly scene: Scene;
  private readonly hud: FpsHud;
  private readonly input: FpsInputManager;
  private readonly movement = new FpsMovement();
  private readonly aim = new FpsAimController();
  private readonly viewmodels: FpsViewmodels;
  private readonly adapter: FpsWeaponAdapter;
  private readonly laser: FpsLaserSight;
  private snapshot: InspectSnapshot | null = null;
  private firearmSuspension: FirearmSuspension | null = null;
  private renderObserver: Observer<Scene> | null = null;
  private resizeTimer = 0;
  private baseFov: number = FPS_CONFIG.fovLandscapeVertical;

  private laserOn = false;
  private slowMo = false;
  private charSwitching = false;
  private laserProbeT = 0;
  private laserHit = false;
  private readonly laserTarget = new Vector3();
  private rangeProbeT = 0;
  private rangeM: number | null = null;
  private toolPollT = 0;

  constructor(
    private readonly sm: BallisticsSceneManager,
    private readonly canvas: HTMLCanvasElement
  ) {
    this.scene = sm.scene;
    this.fpsCamera = new UniversalCamera('fps_camera', new Vector3(0, FPS_CONFIG.eyeHeight, FPS_CONFIG.spawnDistance), this.scene);
    this.fpsCamera.inputs.clear(); // driven exclusively by FpsInputManager
    this.fpsCamera.minZ = FPS_CONFIG.minZ;
    this.fpsCamera.maxZ = FPS_CONFIG.maxZ;
    this.fpsCamera.fov = FPS_CONFIG.fovLandscapeVertical;

    this.hud = new FpsHud();
    this.hud.setWeaponList(FPS_ARSENAL);
    this.viewmodels = new FpsViewmodels(this.scene, this.fpsCamera);
    this.laser = new FpsLaserSight(this.scene);
    this.adapter = new FpsWeaponAdapter(sm, this.scene, this.fpsCamera, canvas, this.viewmodels, this.hud, this.aim, {
      ensureMeleeMode: (kind) => this.ensureMeleeMode(kind),
      onHit: (fb) => this.onHit(fb),
    });
    this.input = new FpsInputManager(this.hud.el, {
      onPrimary: (down) => this.onPrimary(down),
      onSecondary: (down, source) => this.onSecondary(down, source),
      onToggle: (a) => this.onToggle(a),
      onSelectIndex: (i) => {
        const def = FPS_ARSENAL[i];
        if (def) this.selectWeapon(def);
      },
      onCycleWeapon: (dir) => this.cycleWeapon(dir),
      onExitRequest: () => this.exit(),
      onDeviceModeChanged: (m) => this.hud.setDeviceMode(m),
      onPointerLockChanged: (locked) => this.hud.setPointerLocked(locked),
      onAttackPressedChanged: (p) => this.hud.setAttackPressed(p),
      onBreathPressedChanged: (p) => this.hud.setBreathPressed(p),
      getLookScale: () => Math.min(1, this.fpsCamera.fov / Math.max(1e-3, this.baseFov)),
    });
    this.hud.bind({
      onSelectWeapon: (id) => {
        const def = findFpsWeapon(id);
        if (def) this.selectWeapon(def);
      },
      onTool: (t) => this.onTool(t),
      onSelectCharacter: (id) => void this.selectCharacter(id as CharacterId),
    });
    this.hud.setDeviceMode(this.input.getDeviceMode());

    this.hud.toggleBtn.addEventListener('click', this.onToggleClick);
    window.addEventListener('resize', this.onViewportChange);
    window.addEventListener('orientationchange', this.onViewportChange);
    window.visualViewport?.addEventListener('resize', this.onViewportChange);
    this.renderObserver = this.scene.onBeforeRenderObservable.add(() => this.onBeforeRender());
  }

  getMode(): CameraMode {
    return this.mode;
  }

  toggle(): void {
    if (this.mode === 'FPS') this.exit();
    else this.enter();
  }

  enter(): void {
    if (this.mode === 'FPS') return;
    const sm = this.sm;
    sm.killCam.deactivate();
    const slash = sm.getSlashController();
    if (slash?.isDrawMode()) slash.setDrawMode(false);

    const hudRoot = document.getElementById('hud-root');
    this.snapshot = {
      landmarks: sm.getLandmarksVisible(),
      hudDisplay: hudRoot?.style.display ?? '',
      stabPreset: sm.getStabController()?.getPresetId() ?? null,
      slashPreset: slash?.getPresetId() ?? null,
      weaponId: sm.getWeaponId(),
      ammoId: sm.getAmmoId(),
    };
    this.adapter.attackedModes.clear();
    if (this.snapshot.landmarks) sm.setLandmarksVisible(false);
    if (hudRoot) hudRoot.style.display = 'none';

    // Start with whatever the Inspect HUD had selected
    const simMode = sm.getSimulatorMode();
    let def: FpsWeaponDef | null = null;
    if (simMode === 'firearm') def = resolveFirearmDef(sm.getWeaponId());
    else if (simMode === 'stab') def = findFpsWeapon(this.snapshot.stabPreset ?? '');
    else def = findFpsWeapon(this.snapshot.slashPreset ?? '');
    def ??= simMode === 'firearm' ? FPS_ARSENAL.find((w) => w.kind === 'firearm') ?? null : FPS_ARSENAL.find((w) => w.kind === 'melee') ?? null;
    if (!def) def = FPS_ARSENAL[0];

    this.mode = 'FPS';
    this.aim.reset();
    this.updateObstacle();
    this.movement.spawnFacingObstacle();
    this.movement.applyTo(this.fpsCamera, this.aim.getEyeHeight());
    this.applyWeapon(def, simMode === 'stab' || simMode === 'slash' ? simMode : def.defaultStance, true);
    this.enforceFpsCamera();
    this.syncLayout();

    this.viewmodels.setEnabled(true);
    this.hud.setCharacters(
      MODELS_CONFIG.map((m) => ({ id: m.id, name: m.name })),
      sm.getCharacterId()
    );
    this.refreshTools();
    this.hud.setFpsVisible(true);
    this.input.attach();
    this.input.flush();
    this.hud.showToast(
      this.input.getDeviceMode() === 'touch' ? 'สติ๊กซ้าย: เดิน · ลากขวา: มอง · 🧰 เครื่องมือ' : 'คลิกเพื่อเล็ง · 1–0 เปลี่ยนอาวุธ',
      1800
    );
  }

  exit(): void {
    if (this.mode !== 'FPS') return;
    const sm = this.sm;
    this.input.flush();
    this.input.detach();
    this.adapter.setTrigger(false);
    this.viewmodels.setEnabled(false);
    this.laser.setVisible(false);
    if (this.slowMo) this.setSlowMo(false, true);
    this.aim.reset();
    this.hud.setFpsVisible(false);
    this.hud.setRangeState('none');
    this.hud.setAttackPressed(false);
    this.hud.setPointerLocked(false);
    this.hud.setScope({ visible: false, rangeM: null, breath01: 1, breathState: 'idle', cycling: false });
    this.mode = 'INSPECT';

    this.scene.activeCamera = sm.camera;
    if (sm.getSimulatorMode() === 'firearm') {
      this.restoreFirearmInspectState(); // setInteractionMode re-attaches/detaches the orbit camera
    } else {
      sm.camera.attachControl(this.canvas, true);
    }
    this.firearmSuspension = null;

    const snap = this.snapshot;
    this.snapshot = null;
    if (snap) {
      // Firearm: shot reports carry their own weapon spec, so the Inspect selection is always restored (keeps its HUD in sync)
      if (sm.getWeaponId() !== snap.weaponId) sm.setWeapon(snap.weaponId);
      if (sm.getAmmoId() !== snap.ammoId) sm.setAmmo(snap.ammoId);
      // Melee presets: restore only for modes FPS did not attack in (keeps replay consistent with the committed wound)
      if (snap.stabPreset && !this.adapter.attackedModes.has('stab') && sm.getStabController()?.getPresetId() !== snap.stabPreset) {
        sm.setMeleeWeapon('stab', snap.stabPreset);
      }
      if (snap.slashPreset && !this.adapter.attackedModes.has('slash') && sm.getSlashController()?.getPresetId() !== snap.slashPreset) {
        sm.setMeleeWeapon('slash', snap.slashPreset);
      }
      if (snap.landmarks) sm.setLandmarksVisible(true);
      const hudRoot = document.getElementById('hud-root');
      if (hudRoot) hudRoot.style.display = snap.hudDisplay;
    }
    sm.engine.resize();
  }

  dispose(): void {
    this.exit();
    window.clearTimeout(this.resizeTimer);
    this.hud.toggleBtn.removeEventListener('click', this.onToggleClick);
    window.removeEventListener('resize', this.onViewportChange);
    window.removeEventListener('orientationchange', this.onViewportChange);
    window.visualViewport?.removeEventListener('resize', this.onViewportChange);
    if (this.renderObserver) this.scene.onBeforeRenderObservable.remove(this.renderObserver);
    this.renderObserver = null;
    this.input.dispose();
    this.viewmodels.dispose();
    this.laser.dispose();
    this.hud.dispose();
    this.fpsCamera.dispose();
  }

  // ---------- weapons ----------

  private isBusy(): boolean {
    const stabBusy = this.sm.getStabController()?.getIsAnimating() ?? false;
    const slashBusy = this.sm.getSlashController()?.getIsAnimating() ?? false;
    return this.viewmodels.isAttacking() || stabBusy || slashBusy || this.charSwitching;
  }

  private cycleWeapon(dir: 1 | -1): void {
    const i = FPS_ARSENAL.findIndex((w) => w.id === this.weapon.id);
    const n = FPS_ARSENAL.length;
    this.selectWeapon(FPS_ARSENAL[(i + dir + n) % n]);
  }

  private selectWeapon(def: FpsWeaponDef): void {
    if (this.mode !== 'FPS' || def.id === this.weapon.id) return;
    if (this.isBusy()) {
      this.hud.showToast('รอให้การโจมตีปัจจุบันเสร็จก่อน', 900);
      return;
    }
    this.applyWeapon(def, def.defaultStance, false);
  }

  /** Routes the selection into the scene manager (mode / firearm / melee preset) and every FPS subsystem. */
  private applyWeapon(def: FpsWeaponDef, stance: FpsMeleeAttack, instant: boolean): void {
    const sm = this.sm;
    const prevMode = sm.getSimulatorMode();
    if (def.kind === 'firearm' && def.firearmId) {
      if (prevMode !== 'firearm') sm.setSimulatorMode('firearm');
      if (resolveFirearmDef(sm.getWeaponId())?.id !== def.id) sm.setWeapon(def.firearmId);
      this.suspendFirearmInspectState();
    } else {
      const mode: FpsMeleeAttack = def.meleeCapabilities.includes(stance) ? stance : def.meleeCapabilities[0] ?? 'stab';
      stance = mode;
      // Hand the manager back its real firearm Inspect state before it snapshots it on mode switch
      if (prevMode === 'firearm') this.restoreFirearmInspectState();
      if (prevMode !== mode) sm.setSimulatorMode(mode);
      this.applyMeleePreset(def, mode);
    }
    this.enforceFpsCamera();

    this.weapon = def;
    this.stance = stance;
    this.aim.setWeapon(def);
    this.adapter.setWeapon(def);
    this.viewmodels.setWeapon(def, instant);
    this.viewmodels.setStance(stance);
    this.hud.setActiveWeapon(def);
    this.hud.setRangeState('none');
    this.syncWeaponHud();
    this.refreshTools();
    if (this.viewmodels.isLoading(def)) this.hud.showToast(`กำลังโหลด ${def.shortName}…`, 1200);
  }

  private applyMeleePreset(def: FpsWeaponDef, mode: FpsMeleeAttack): void {
    const id = def.meleePresetId;
    if (!id) return;
    if (mode === 'stab') {
      if (this.sm.getStabController()?.getPresetId() !== id) this.sm.setMeleeWeapon('stab', id);
    } else if (this.sm.getSlashController()?.getPresetId() !== id) {
      this.sm.setMeleeWeapon('slash', id);
    }
  }

  /** Adapter hook: switch stab ⇄ slash on demand (explicit LMB/RMB or ฟัน/แทง). */
  private ensureMeleeMode(kind: FpsMeleeAttack): boolean {
    const def = this.weapon;
    if (this.mode !== 'FPS' || def.kind !== 'melee' || !def.meleePresetId) return false;
    const cur = this.sm.getSimulatorMode();
    if (cur !== kind) {
      if (cur === 'firearm') this.restoreFirearmInspectState();
      this.sm.setSimulatorMode(kind);
    }
    this.applyMeleePreset(def, kind);
    this.enforceFpsCamera();
    if (this.stance !== kind) {
      this.stance = kind;
      this.syncWeaponHud();
    }
    return true;
  }

  private syncWeaponHud(): void {
    this.hud.setStatus(FpsHud.describe(this.weapon, this.stance) + (this.aim.isCrouched() ? ' · ย่อตัว' : ''));
    this.hud.setActionState(this.weapon.kind, this.stance, this.aim.isAiming());
  }

  private onPrimary(down: boolean): void {
    if (this.mode !== 'FPS') return;
    const def = this.weapon;
    if (def.kind === 'firearm') {
      this.adapter.setTrigger(down);
      return;
    }
    if (!down) return;
    const kind: FpsMeleeAttack = def.meleeCapabilities.includes('slash') ? 'slash' : 'stab';
    this.adapter.melee(kind, this.input.getRecentLookVelocity());
  }

  private onSecondary(down: boolean, source: 'mouse' | 'touch'): void {
    if (this.mode !== 'FPS') return;
    const def = this.weapon;
    if (def.kind === 'firearm') {
      // Desktop: hold RMB to aim · Touch: 🎯 toggles
      if (source === 'mouse') this.aim.setAiming(down);
      else if (down) this.aim.toggleAiming();
      this.syncWeaponHud();
      return;
    }
    if (!down) return;
    const kind: FpsMeleeAttack = def.meleeCapabilities.includes('stab') ? 'stab' : 'slash';
    this.adapter.melee(kind, this.input.getRecentLookVelocity());
  }

  private onHit(fb: FpsHitFeedback): void {
    this.hud.showHitmarker(fb);
  }

  // ---------- tools ----------

  private onToggle(a: FpsToggleAction): void {
    if (this.mode !== 'FPS') return;
    this.onTool(a);
  }

  private onTool(tool: FpsToolId): void {
    if (this.mode !== 'FPS') return;
    switch (tool) {
      case 'crouch': {
        const on = this.aim.toggleCrouch();
        this.hud.showToast(on ? '🧎 ย่อตัว (1.0 m)' : '🧍 ยืน (1.6 m)', 800);
        this.syncWeaponHud();
        break;
      }
      case 'laser': {
        if (this.weapon.kind !== 'firearm' || !this.weapon.hasLaserSight) {
          this.hud.showToast('เลเซอร์ใช้ได้กับปืนเท่านั้น', 900);
          break;
        }
        this.laserOn = !this.laserOn;
        this.hud.showToast(this.laserOn ? '🔴 เปิดเลเซอร์' : 'ปิดเลเซอร์', 800);
        break;
      }
      case 'slowmo':
        this.setSlowMo(!this.slowMo);
        break;
      case 'xray': {
        const st = this.sm.getXRayState();
        this.sm.setXRayMode(!st.enabled);
        break;
      }
      case 'reset':
        this.resetWounds();
        break;
      case 'character':
        break; // popover handled by the HUD
    }
    this.refreshTools();
  }

  private setSlowMo(on: boolean, silent = false): void {
    this.slowMo = on;
    const ts = on ? FPS_CONFIG.slowMoScale : 1;
    this.sm.setPlaybackTimeScale(ts);
    this.scene.animationTimeScale = ts;
    if (!silent) this.hud.showToast(on ? '🐢 Tactical slow-mo 0.25x' : 'เวลาจริง 1.0x', 800);
  }

  /** Reuses the Inspect HUD's own reset button (wounds, blood, blades, report panels) so both UIs stay in sync. */
  private resetWounds(): void {
    if (this.isBusy()) {
      this.hud.showToast('รอให้การจำลองบาดแผลเสร็จก่อน', 900);
      return;
    }
    const btn = document.getElementById('btn-reset-shots');
    if (btn instanceof HTMLButtonElement) btn.click();
    else this.sm.resetAllShots();
    this.hud.showToast('♻️ ล้างบาดแผลทั้งหมดแล้ว', 1000);
  }

  private async selectCharacter(id: CharacterId): Promise<void> {
    if (this.mode !== 'FPS' || id === this.sm.getCharacterId()) return;
    if (this.isBusy()) {
      this.hud.showToast('รอให้การโจมตีปัจจุบันเสร็จก่อน', 900);
      return;
    }
    const name = MODELS_CONFIG.find((m) => m.id === id)?.name ?? id;
    this.charSwitching = true;
    this.adapter.setTrigger(false);
    this.refreshTools();
    this.hud.showToast(`กำลังโหลดตัวละคร ${name}…`, 4000);
    try {
      await this.sm.setCharacter(id);
    } catch {
      // setCharacter already records the error; fall through so the HUD resyncs
      // and the failure toast below is shown instead of an unhandled rejection.
    } finally {
      this.charSwitching = false;
    }
    this.hud.setCharacters(
      MODELS_CONFIG.map((m) => ({ id: m.id, name: m.name })),
      this.sm.getCharacterId()
    );
    this.refreshTools();
    if (this.mode !== 'FPS') return;
    this.updateObstacle();
    this.movement.spawnFacingObstacle();
    this.enforceFpsCamera();
    this.hud.showToast(this.sm.getCharacterId() === id ? `👤 ${name}` : 'เปลี่ยนตัวละครไม่สำเร็จ', 1200);
  }

  private refreshTools(): void {
    this.hud.setToolState({
      crouch: this.aim.isCrouched(),
      laser: this.laserOn && this.weapon.kind === 'firearm',
      laserAvailable: this.weapon.kind === 'firearm' && this.weapon.hasLaserSight,
      slowmo: this.slowMo,
      xray: this.sm.getXRayState().enabled,
      busy: this.charSwitching,
    });
  }

  /** Firearm in FPS: hide world gun (orbit interaction), screen pins, and play shots at real-time speed. */
  private suspendFirearmInspectState(): void {
    if (this.firearmSuspension || this.sm.getSimulatorMode() !== 'firearm') return;
    const sm = this.sm;
    const s: FirearmSuspension = {
      interaction: sm.getInteractionMode(),
      pins: sm.isPinsVisible(),
      slowMo: sm.getSlowMoSpeed(),
    };
    this.firearmSuspension = s;
    if (s.pins) sm.setPinsVisible(false);
    if (s.interaction !== 'orbit') sm.setInteractionMode('orbit');
    if (s.slowMo !== 'normal') sm.setSlowMoSpeed('normal');
    this.enforceFpsCamera();
  }

  private restoreFirearmInspectState(): void {
    const s = this.firearmSuspension;
    if (!s) return;
    this.firearmSuspension = null;
    const sm = this.sm;
    if (sm.getSimulatorMode() !== 'firearm') return;
    if (sm.getSlowMoSpeed() !== s.slowMo) sm.setSlowMoSpeed(s.slowMo);
    sm.setInteractionMode(s.interaction);
    if (s.pins) sm.setPinsVisible(true);
    this.enforceFpsCamera();
  }

  // ---------- camera / frame ----------

  /** activeCamera guard: in FPS the orbit camera never keeps input and is never the active camera. */
  private enforceFpsCamera(): void {
    if (this.mode !== 'FPS') return;
    const orbit = this.sm.camera;
    if (orbit.inputs.attachedToElement) orbit.detachControl();
    if (this.scene.activeCamera !== this.fpsCamera) this.scene.activeCamera = this.fpsCamera;
  }

  private updateObstacle(): void {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const m of this.scene.meshes) {
      if (!m.metadata?.isCharacterBody || !m.isEnabled() || m.getTotalVertices() <= 0) continue;
      const bb = m.getBoundingInfo().boundingBox;
      minX = Math.min(minX, bb.minimumWorld.x);
      maxX = Math.max(maxX, bb.maximumWorld.x);
      minZ = Math.min(minZ, bb.minimumWorld.z);
      maxZ = Math.max(maxZ, bb.maximumWorld.z);
    }
    if (!Number.isFinite(minX)) {
      this.movement.setObstacle(0, 0, FPS_CONFIG.standoffMin);
      return;
    }
    const halfXZ = Math.max(maxX - minX, maxZ - minZ) * 0.5;
    const r = Math.max(FPS_CONFIG.standoffMin, Math.min(FPS_CONFIG.standoffMax, halfXZ * 0.6 + 0.35));
    this.movement.setObstacle((minX + maxX) * 0.5, (minZ + maxZ) * 0.5, r);
  }

  private readonly onToggleClick = (): void => this.toggle();

  private readonly onViewportChange = (): void => {
    this.sm.engine.resize();
    this.syncLayout();
    // Mobile browsers report final dimensions slightly after orientationchange
    window.clearTimeout(this.resizeTimer);
    this.resizeTimer = window.setTimeout(() => {
      this.sm.engine.resize();
      this.syncLayout();
    }, 250);
  };

  private syncLayout(): void {
    const aspect = this.sm.engine.getAspectRatio(this.fpsCamera);
    const portrait = aspect < 1;
    this.hud.setOrientation(portrait);
    if (portrait) {
      this.fpsCamera.fovMode = Camera.FOVMODE_HORIZONTAL_FIXED;
      this.baseFov = FPS_CONFIG.fovPortraitHorizontal;
    } else {
      this.fpsCamera.fovMode = Camera.FOVMODE_VERTICAL_FIXED;
      this.baseFov = FPS_CONFIG.fovLandscapeVertical;
    }
    this.fpsCamera.fov = this.aim.computeFov(this.baseFov);
  }

  private onBeforeRender(): void {
    if (this.mode !== 'FPS') return;
    this.enforceFpsCamera();
    const s = this.firearmSuspension;
    if (s && this.sm.isPinsVisible()) {
      s.pins = true;
      this.sm.setPinsVisible(false);
    }

    const dt = Math.min(this.sm.engine.getDeltaTime() / 1000, 0.1);
    const ts = this.slowMo ? FPS_CONFIG.slowMoScale : 1;
    const worldDt = dt * ts;
    // Re-assert every frame: Kill-Cam deactivation elsewhere resets the shared playback scale to 1
    if (this.slowMo) this.sm.setPlaybackTimeScale(ts);

    const look = this.input.consumeLook();
    this.movement.addLook(look.yaw, look.pitch);

    const def = this.weapon;
    const tier = this.aim.getWeaponTier();
    const scoped = this.aim.isScopeView();
    this.aim.setHoldBreath(scoped && this.input.isBreathHeld());
    const steady = this.aim.isAiming() || this.aim.isCrouched();
    const move = this.input.getMoveVector();
    const moveScale = steady ? FPS_CONFIG.steadyMoveScale : 1;
    const sprint = !steady && this.input.isSprinting();
    const speed01 = this.movement.update(dt, { x: move.x * moveScale, y: move.y * moveScale }, sprint);
    this.aim.update(dt, speed01);
    this.movement.applyTo(this.fpsCamera, this.aim.getEyeHeight());
    const off = this.aim.getViewOffset();
    this.fpsCamera.rotation.x += off.pitch;
    this.fpsCamera.rotation.y += off.yaw;

    const aspect = this.sm.engine.getAspectRatio(this.fpsCamera);
    if ((aspect < 1) !== (this.fpsCamera.fovMode === Camera.FOVMODE_HORIZONTAL_FIXED)) this.syncLayout();
    this.fpsCamera.fov = this.aim.computeFov(this.baseFov);
    const tanFov = Math.tan(this.fpsCamera.fov * 0.5);
    const horizontalFixed = this.fpsCamera.fovMode === Camera.FOVMODE_HORIZONTAL_FIXED;
    const tanHalfV = horizontalFixed ? tanFov / aspect : tanFov;
    const tanHalfH = horizontalFixed ? tanFov : tanFov * aspect;
    const aimK = tier === 'none' ? 0 : this.aim.getAimK();

    this.viewmodels.update({
      dt,
      worldDt,
      aspect,
      tanHalfH,
      tanHalfV,
      speed01,
      lookYaw: look.yaw,
      lookPitch: look.pitch,
      aimK,
      hidden: scoped,
    });
    this.adapter.update(dt, worldDt, this.stance);

    // Reticle: + (firearm, blooms on recoil) · ◎ stab-ready · oriented cut-line slash-ready
    if (def.kind === 'firearm') {
      this.hud.setReticle('gun', 'horizontal', tier, aimK);
      this.hud.setSpread(this.adapter.getSpread01());
    } else {
      const orient = this.adapter.predictSwing(this.input.getRecentLookVelocity());
      this.hud.setReticle(this.stance, orient, 'none', 0);
    }
    this.hud.setActionState(def.kind, this.stance, this.aim.isAiming());

    this.updateLaser(dt, def, tier, aimK);
    this.updateScope(dt, scoped);

    this.toolPollT -= dt;
    if (this.toolPollT <= 0) {
      this.toolPollT = TOOL_POLL_S;
      this.refreshTools(); // X-Ray can also change from auto-X-Ray-on-shot / reset
    }
  }

  private updateLaser(dt: number, def: FpsWeaponDef, tier: string, aimK: number): void {
    const visible =
      this.laserOn && def.kind === 'firearm' && def.hasLaserSight && !(tier === 'scope' && aimK > 0.05) && !this.viewmodels.isLoading(def);
    this.laser.setVisible(visible);
    if (!visible) return;
    const from = this.viewmodels.getTipWorld();
    if (!from) return;
    this.laserProbeT -= dt;
    if (this.laserProbeT <= 0) {
      this.laserProbeT = FPS_CONFIG.laserProbeS;
      const pick = this.adapter.pickSurface(FPS_CONFIG.laserMaxRange);
      this.laserHit = Boolean(pick?.pickedPoint);
      if (pick?.pickedPoint) this.laserTarget.copyFrom(pick.pickedPoint);
    }
    const cam = this.fpsCamera;
    if (!this.laserHit) {
      const ray = cam.getForwardRay(FPS_CONFIG.laserMaxRange);
      this.laserTarget.copyFrom(ray.origin.add(ray.direction.scale(FPS_CONFIG.laserMaxRange)));
    }
    this.laser.update(from, this.laserTarget, this.laserHit, Vector3.Distance(cam.globalPosition, this.laserTarget));
  }

  private updateScope(dt: number, scoped: boolean): void {
    if (scoped) {
      this.rangeProbeT -= dt;
      if (this.rangeProbeT <= 0) {
        this.rangeProbeT = FPS_CONFIG.rangeProbeS;
        const pick = this.adapter.pickSurface(FPS_CONFIG.gunRange);
        this.rangeM = pick ? pick.distance : null;
      }
    } else {
      this.rangeProbeT = 0;
    }
    this.hud.setScope({
      visible: scoped,
      rangeM: this.rangeM,
      breath01: this.aim.getBreath01(),
      breathState: this.aim.getBreathState(),
      cycling: this.adapter.isCycling(),
    });
  }
}
