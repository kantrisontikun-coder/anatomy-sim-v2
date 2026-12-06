import { Camera, UniversalCamera, Vector3, type Observer, type Scene } from '@babylonjs/core';
import type { BallisticsSceneManager } from '../scene/BallisticsSceneManager';
import type { BladePresetId, SlashWeaponId } from '../config/weaponsConfig';
import type { InteractionMode, SimulatorMode, SlowMoSpeed } from '../types';
import { FPS_CONFIG, FPS_SLOT_PRESETS, FPS_WEAPON_ORDER, type CameraMode, type FpsWeaponSlot } from './fpsConfig';
import { FpsHud } from './FpsHud';
import { FpsInputManager } from './FpsInputManager';
import { FpsMovement } from './FpsMovement';
import { FpsViewmodels } from './FpsViewmodels';
import { FpsWeaponAdapter } from './FpsWeaponAdapter';

const SLOT_TO_MODE: Record<FpsWeaponSlot, SimulatorMode> = { gun: 'firearm', knife: 'stab', katana: 'slash' };
const SLOT_STATUS: Record<FpsWeaponSlot, string> = {
  gun: 'Pistol · ballistics',
  knife: `Knife · stab ≤ ${FPS_CONFIG.knifeRange} m`,
  katana: `Katana · slice ≤ ${FPS_CONFIG.katanaRange} m`,
};

interface InspectSnapshot {
  readonly landmarks: boolean;
  readonly hudDisplay: string;
  readonly stabPreset: BladePresetId | null;
  readonly slashPreset: SlashWeaponId | null;
}

interface FirearmSuspension {
  interaction: InteractionMode;
  pins: boolean;
  slowMo: SlowMoSpeed;
}

/**
 * Exclusive INSPECT ⇄ FPS state machine. Only one camera ever has input attached; every transition flushes all
 * tracked pointerIds/keys, swaps HUDs, and restores the Inspect state (orbit control, pins, landmarks, replay).
 */
export class CameraModeController {
  readonly fpsCamera: UniversalCamera;
  private mode: CameraMode = 'INSPECT';
  private slot: FpsWeaponSlot = 'gun';
  private readonly scene: Scene;
  private readonly hud: FpsHud;
  private readonly input: FpsInputManager;
  private readonly movement = new FpsMovement();
  private readonly viewmodels: FpsViewmodels;
  private readonly adapter: FpsWeaponAdapter;
  private snapshot: InspectSnapshot | null = null;
  private firearmSuspension: FirearmSuspension | null = null;
  private renderObserver: Observer<Scene> | null = null;
  private resizeTimer = 0;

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
    this.viewmodels = new FpsViewmodels(this.scene, this.fpsCamera);
    this.adapter = new FpsWeaponAdapter(sm, this.scene, this.fpsCamera, canvas, this.viewmodels, this.hud);
    this.input = new FpsInputManager(this.hud.el, {
      onAttack: () => this.onAttack(),
      onSelectWeapon: (slot) => this.selectSlot(slot),
      onCycleWeapon: (dir) => this.cycleSlot(dir),
      onExitRequest: () => this.exit(),
      onDeviceModeChanged: (m) => this.hud.setDeviceMode(m),
      onPointerLockChanged: (locked) => this.hud.setPointerLocked(locked),
      onAttackPressedChanged: (p) => this.hud.setAttackPressed(p),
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
    };
    this.adapter.attackedModes.clear();
    if (this.snapshot.landmarks) sm.setLandmarksVisible(false);
    if (hudRoot) hudRoot.style.display = 'none';

    const simMode = sm.getSimulatorMode();
    this.slot = simMode === 'stab' ? 'knife' : simMode === 'slash' ? 'katana' : 'gun';
    this.mode = 'FPS';
    if (simMode === 'firearm') this.suspendFirearmInspectState();
    else this.applyMeleePreset(this.slot);

    this.updateObstacle();
    this.movement.spawnFacingObstacle();
    this.movement.applyTo(this.fpsCamera);
    this.enforceFpsCamera();
    this.syncLayout();

    this.viewmodels.setSlot(this.slot, true);
    this.viewmodels.setEnabled(true);
    void this.viewmodels.load();
    this.hud.setActiveWeapon(this.slot);
    this.hud.setStatus(SLOT_STATUS[this.slot]);
    this.hud.setFpsVisible(true);
    this.input.attach();
    this.input.flush();
    this.hud.showToast(this.input.getDeviceMode() === 'touch' ? 'Left stick: move · drag right: look' : 'Click to aim', 1600);
  }

  exit(): void {
    if (this.mode !== 'FPS') return;
    const sm = this.sm;
    this.input.flush();
    this.input.detach();
    this.viewmodels.setEnabled(false);
    this.hud.setFpsVisible(false);
    this.hud.setRangeState('none');
    this.hud.setAttackPressed(false);
    this.hud.setPointerLocked(false);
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
    this.hud.dispose();
    this.fpsCamera.dispose();
  }

  // ---------- weapons ----------

  private onAttack(): void {
    if (this.mode !== 'FPS') return;
    this.adapter.attack(this.slot, this.input.getRecentLookVelocity());
  }

  private cycleSlot(dir: 1 | -1): void {
    const i = FPS_WEAPON_ORDER.indexOf(this.slot);
    const n = FPS_WEAPON_ORDER.length;
    this.selectSlot(FPS_WEAPON_ORDER[(i + dir + n) % n]);
  }

  private selectSlot(slot: FpsWeaponSlot): void {
    if (this.mode !== 'FPS' || slot === this.slot) return;
    const sm = this.sm;
    const stabBusy = sm.getStabController()?.getIsAnimating() ?? false;
    const slashBusy = sm.getSlashController()?.getIsAnimating() ?? false;
    if (this.viewmodels.isAttacking() || stabBusy || slashBusy) {
      this.hud.showToast('Finish the current attack first', 900);
      return;
    }
    const prevMode = sm.getSimulatorMode();
    const nextMode = SLOT_TO_MODE[slot];
    // Hand the manager back its real firearm Inspect state before it snapshots it on mode switch
    if (prevMode === 'firearm' && nextMode !== 'firearm') this.restoreFirearmInspectState();
    if (prevMode !== nextMode) sm.setSimulatorMode(nextMode);
    if (nextMode === 'firearm') this.suspendFirearmInspectState();
    else this.applyMeleePreset(slot);
    this.enforceFpsCamera();

    this.slot = slot;
    this.viewmodels.setSlot(slot);
    this.hud.setActiveWeapon(slot);
    this.hud.setStatus(SLOT_STATUS[slot]);
    this.hud.setRangeState('none');
  }

  private applyMeleePreset(slot: FpsWeaponSlot): void {
    if (slot === 'knife') {
      if (this.sm.getStabController()?.getPresetId() !== FPS_SLOT_PRESETS.knife.stabPreset) {
        this.sm.setMeleeWeapon('stab', FPS_SLOT_PRESETS.knife.stabPreset);
      }
    } else if (slot === 'katana') {
      if (this.sm.getSlashController()?.getPresetId() !== FPS_SLOT_PRESETS.katana.slashPreset) {
        this.sm.setMeleeWeapon('slash', FPS_SLOT_PRESETS.katana.slashPreset);
      }
    }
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
      this.fpsCamera.fov = FPS_CONFIG.fovPortraitHorizontal;
    } else {
      this.fpsCamera.fovMode = Camera.FOVMODE_VERTICAL_FIXED;
      this.fpsCamera.fov = FPS_CONFIG.fovLandscapeVertical;
    }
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
    const look = this.input.consumeLook();
    this.movement.addLook(look.yaw, look.pitch);
    const speed01 = this.movement.update(dt, this.input.getMoveVector(), this.input.isSprinting());
    this.movement.applyTo(this.fpsCamera);

    const aspect = this.sm.engine.getAspectRatio(this.fpsCamera);
    if ((aspect < 1) !== (this.fpsCamera.fovMode === Camera.FOVMODE_HORIZONTAL_FIXED)) this.syncLayout();
    const tanFov = Math.tan(this.fpsCamera.fov * 0.5);
    const horizontalFixed = this.fpsCamera.fovMode === Camera.FOVMODE_HORIZONTAL_FIXED;
    const tanHalfV = horizontalFixed ? tanFov / aspect : tanFov;
    const tanHalfH = horizontalFixed ? tanFov : tanFov * aspect;

    this.viewmodels.update({ dt, aspect, tanHalfH, tanHalfV, speed01, lookYaw: look.yaw, lookPitch: look.pitch });
    this.adapter.update(dt, this.slot);
  }
}
