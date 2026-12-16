import {
  ArcRotateCamera,
  Engine,
  GlowLayer,
  Ray,
  Scene,
  Tools,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import { GunshotAudioSynth } from '../audio/gunshotAudio';
import { CHARACTER_PROFILES } from '../config/characters';
import { DEFAULT_MODEL_ID } from '../config/modelsConfig';
import {
  analyzeCumulativeTrauma,
  type CumulativeTraumaReport,
} from '../cumulativeTraumaAnalyzer';
import { getDefaultAmmoForWeapon, resolveWeaponSpec } from '../data/ammoTypes';
import { WEAPONS } from '../data/weapons';
import { DismembermentController } from '../dismembermentEngine';
import { initEnvironmentManager, type EnvironmentManager } from '../environment';
import { ImpactRecoilController } from '../impactRecoilController';
import { CumulativeVitalsSimulator, TOTAL_BLOOD_VOLUME_ML } from '../medical/vitalsSimulator';
import { type MeleeAudioEngine, meleeAudioEngine } from '../meleeAudioEngine';
import { OrganPhysicsController } from '../organPhysics';
import {
  OrganVitalityController,
  type PhysiologyState,
} from '../organVitalityController';
import { OrificeBleedingEngine } from '../orificeBleedingEngine';
import { pickFirstFlesh } from './meshClassifier';
import { VisceralPhysicsEngine } from '../visceralPhysicsEngine';
import type {
  AmmoTypeId,
  BackgroundPreset,
  CalibrationConfig,
  CameraPreset,
  CharacterId,
  CharacterProfileConfig,
  DebugTelemetry,
  GraphicsQualityMode,
  InteractionMode,
  MeshLayerItem,
  OrganBoundEntry,
  OrganId,
  ReplayScrubberState,
  ShotReport,
  SimulatorMode,
  SlowMoSpeed,
  SurfaceType,
  TimeLapseState,
  VitalsSnapshot,
  VitalsTimeframeMin,
  WeaponId,
  WeaponSpec,
} from '../types';
import { BallisticsEngine } from './ballisticsEngine';
import { BloodSimulationSystem } from './bloodSystem';
import { loadCharacterModel, type LoadedCharacter } from './characterLoader';
import { EMBEDDED_ORGAN_MAP } from './embeddedOrganMapper';
import { AnatomicalLandmarksRig } from './landmarks';
import { LivingAnatomyController } from './livingAnatomy';
import { buildFullBodyOrgansRig, type BuiltOrgansRig } from './organBuilder';
import { OrganManager } from './organManager';
import { StabController } from './stabController';
import { KillCamController } from './killCamController';
import { computeOuterShellAlpha } from './stabDecalLayers';
import type { StabTraumaReport } from './stabEngine';
import { SlashController, type SlashUiState } from './slashController';
import type { SlashTraumaReport } from './slashEngine';
import { TraumaRegistry } from './traumaRegistry';
import { WeaponModelController } from './weaponModelController';
import type { BladePresetId } from './bladePresets';
import type { SlashWeaponId } from './slashWeapons';
import { ViscoelasticCutController } from '../shaders/ViscoelasticCutPlugin';

export function getDefaultCalibration(charId: CharacterId = DEFAULT_MODEL_ID): CalibrationConfig {
  return JSON.parse(JSON.stringify(CHARACTER_PROFILES[charId].calibration)) as CalibrationConfig;
}

export function loadStoredCalibration(charId: CharacterId = DEFAULT_MODEL_ID): CalibrationConfig {
  const profile = CHARACTER_PROFILES[charId];
  const defaults = getDefaultCalibration(charId);
  try {
    const raw = localStorage.getItem(profile.storageKey);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<CalibrationConfig>;
    if (parsed.version !== defaults.version) return defaults;
    return {
      ...defaults,
      ...parsed,
      organRoot: {
        position: { ...defaults.organRoot.position, ...(parsed.organRoot?.position || {}) },
        rotation: { ...defaults.organRoot.rotation, ...(parsed.organRoot?.rotation || {}) },
        scale: { ...defaults.organRoot.scale, ...(parsed.organRoot?.scale || {}) },
      },
      brainScale: {
        ...(defaults.brainScale ?? { x: 1, y: 1, z: 1 }),
        ...(parsed.brainScale || {}),
      },
      perOrganOffsets: {
        ...defaults.perOrganOffsets,
        ...(parsed.perOrganOffsets || {}),
      },
      perOrganScales: {
        ...(defaults.perOrganScales || {}),
        ...(parsed.perOrganScales || {}),
      },
    };
  } catch {
    return defaults;
  }
}

export function saveCalibration(charId: CharacterId, config: CalibrationConfig): void {
  try {
    localStorage.setItem(CHARACTER_PROFILES[charId].storageKey, JSON.stringify(config));
  } catch {
    // Ignore storage quota errors
  }
}

export function clearStoredCalibration(charId: CharacterId): void {
  try {
    localStorage.removeItem(CHARACTER_PROFILES[charId].storageKey);
  } catch {
    // Ignore
  }
}

export interface BallisticsSceneCallbacks {
  onShotFired: (report: ShotReport) => void;
  onShotMissed: () => void;
  onLoadProgress?: (pct: number) => void;
  onXRayChanged?: (enabled: boolean, opacity: number) => void;
  onSkeletonChanged?: (visible: boolean) => void;
  onLandmarksChanged?: (visible: boolean) => void;
  onPinsChanged?: (visible: boolean) => void;
  onScrubberChanged?: (state: ReplayScrubberState) => void;
  onTimeLapseChanged?: (state: TimeLapseState) => void;
  onGraphicsQualityChanged?: (mode: GraphicsQualityMode) => void;
  onCharacterChanged?: (charId: CharacterId) => void;
  /** Fired when a character model swap starts (true) and when it settles (false) */
  onCharacterLoadingChanged?: (loading: boolean) => void;
  onBackgroundChanged?: (preset: BackgroundPreset) => void;
  onModeChanged?: (mode: InteractionMode) => void;
  onSimulatorModeChanged?: (mode: SimulatorMode) => void;
  onStabAimChanged?: (hasTarget: boolean) => void;
  onStabCompleted?: (report: StabTraumaReport) => void;
  onStabAnimatingChanged?: (isAnimating: boolean) => void;
  onSlashStateChanged?: (state: SlashUiState) => void;
  onSlashCompleted?: (report: SlashTraumaReport) => void;
  onSlashAnimatingChanged?: (isAnimating: boolean) => void;
  onSlashMessage?: (message: string) => void;
  onCumulativeTraumaUpdated?: (report: CumulativeTraumaReport) => void;
  onDebugUpdated?: (telemetry: DebugTelemetry) => void;
}

export class BallisticsSceneManager {
  public readonly engine: Engine;
  public readonly scene: Scene;
  public readonly camera: ArcRotateCamera;
  public readonly glowLayer: GlowLayer;
  public readonly audio: GunshotAudioSynth;
  public readonly meleeAudio: MeleeAudioEngine;
  public readonly vitals: CumulativeVitalsSimulator;
  public readonly traumaRegistry: TraumaRegistry;
  public readonly subjectRig: TransformNode;
  public readonly impactRecoil: ImpactRecoilController;

  private readonly canvas: HTMLCanvasElement;
  private readonly callbacks: BallisticsSceneCallbacks;

  private activeCharacterId: CharacterId = DEFAULT_MODEL_ID;
  private character: LoadedCharacter | null = null;
  private organsRig: BuiltOrgansRig | null = null;
  private readonly organManager = new OrganManager();
  private characterSwitchInFlight = false;
  /** Window/canvas DOM listeners owned by the scene manager; aborted in dispose() */
  private readonly domListeners = new AbortController();
  private ballistics: BallisticsEngine | null = null;
  private bloodSystem: BloodSimulationSystem | null = null;
  private livingAnatomy: LivingAnatomyController | null = null;
  private organVitality: OrganVitalityController | null = null;
  private organPhysics: OrganPhysicsController | null = null;
  private landmarksRig: AnatomicalLandmarksRig | null = null;
  private weaponModels: WeaponModelController | null = null;
  private lastHoverAimMs = 0;
  private stabController: StabController | null = null;
  private slashController: SlashController | null = null;
  private dismembermentController: DismembermentController | null = null;
  private visceralPhysics: VisceralPhysicsEngine | null = null;
  private orificeBleeding: OrificeBleedingEngine | null = null;
  private readonly viscoelasticCut = new ViscoelasticCutController();

  public readonly environmentManager: EnvironmentManager;
  private envBloodUnsub: (() => void) | null = null;
  private calibration: CalibrationConfig;

  private backgroundPreset: BackgroundPreset = 'dark';
  private simulatorMode: SimulatorMode = 'firearm';
  private savedFirearmInteractionMode: InteractionMode = 'orbit';
  private savedFirearmPinsVisible = true;
  private interactionMode: InteractionMode = 'orbit';
  private activeWeaponId: WeaponId = 'glock19_fmj';
  private activeAmmoId: AmmoTypeId = 'pistol_fmj';
  private firingDistanceMeters = 5;
  private timeLapseMinutes = 0;
  private timeLapsePlaying = false;
  private graphicsQuality: GraphicsQualityMode = 'high';
  private autoXRayOnShot = true;
  private meleeSlowMoSpeed: SlowMoSpeed = 'ultra';

  // Pending firearm organ-shockwave trigger synchronized with u >= 0.35
  private pendingImpactRecoil: { report: ShotReport; dir: Vector3; fired: boolean } | null = null;

  // Organ physics physiological trauma tracking across Firearm, Stab & Slash
  private leftLungTrauma = false;
  private rightLungTrauma = false;
  private heartFatalTrauma = false;
  private heartTamponadeLevel = 0;
  private upperThoraxSevered = false;
  private readonly stabImpulseMap = new Map<string, { point: Vector3; dir: Vector3 }>();
  private readonly physiologyStateScratch: PhysiologyState = {
    bloodLossMl: 0,
    bloodLossPct: 0,
    heartRateBpm: 72,
    respiratoryRate: 15,
    heartPunctured: false,
    cardiacArrest: false,
    cardiacTamponade: 0,
    leftLungPunctured: 0,
    rightLungPunctured: 0,
    isDead: false,
    upperThoraxSevered: false,
    timeLapseMinutes: 0,
    paused: false,
  };

  // Pre-allocated scratch vectors for zero per-frame allocations in the render loop
  private readonly prevRigPos = Vector3.Zero();
  private readonly prevRigRot = Vector3.Zero();
  private readonly scratchRigPosDelta = Vector3.Zero();
  private readonly scratchRigRotDelta = Vector3.Zero();
  private readonly scratchImpactPoint = Vector3.Zero();
  private readonly scratchImpactDir = Vector3.Zero();
  private readonly scratchSlashDir = Vector3.Zero();

  // Cached cumulative trauma report & throttle stamp
  private latestCumulativeReport: CumulativeTraumaReport = analyzeCumulativeTrauma([], {
    totalBloodVolumeMl: TOTAL_BLOOD_VOLUME_ML,
  });
  private lastCumulativeBloodLossMl = -1;
  private lastCumulativeWoundCount = -1;
  private lastCumulativeEmitTimeSec = -1;

  private camLerpTarget: { alpha: number; beta: number; radius: number; target: Vector3 } | null = null;
  /** Kill-Cam wound follow-cam (read-only on wounds; owns only the camera while enabled) */
  public readonly killCam: KillCamController;
  /** Live stab thrust t of the latest wound while animating (null when idle) */
  private stabLiveProgress: number | null = null;
  private elapsedTotalSec = 0;

  // Debug telemetry for mobile inspection panel
  private debugState: DebugTelemetry = {
    lastMeshName: '-',
    lastOrganId: '-',
    lastWorldPoint: '-',
    lastHitSummary: 'พร้อมยิง — สลับเป็นโหมดเล็งยิงแล้วแตะบนตัวละคร',
    totalShots: 0,
    fps: 60,
    errors: [],
  };

  constructor(canvas: HTMLCanvasElement, callbacks: BallisticsSceneCallbacks) {
    this.canvas = canvas;
    this.callbacks = callbacks;
    try {
      const savedAutoXRay = localStorage.getItem('ballistics_auto_xray_on_shot');
      if (savedAutoXRay === '0') this.autoXRayOnShot = false;
      else if (savedAutoXRay === '1') this.autoXRayOnShot = true;
    } catch {
      // Ignore storage errors
    }
    this.calibration = loadStoredCalibration(this.activeCharacterId);
    this.audio = new GunshotAudioSynth();
    this.meleeAudio = meleeAudioEngine;
    this.vitals = new CumulativeVitalsSimulator();
    this.traumaRegistry = new TraumaRegistry();

    this.engine = new Engine(canvas, true, {
      preserveDrawingBuffer: true,
      stencil: true,
      antialias: true,
      powerPreference: 'high-performance',
    });

    this.scene = new Scene(this.engine);
    this.subjectRig = new TransformNode('subject_unified_rig', this.scene);
    this.impactRecoil = new ImpactRecoilController(this.subjectRig);

    // Frame full character head-to-toe comfortably on both mobile portrait and desktop
    const isPortrait = window.innerHeight > window.innerWidth;
    this.camera = new ArcRotateCamera(
      'ballistics_camera',
      Math.PI / 2, // Straight front view for intuitive aiming
      Math.PI * 0.48,
      isPortrait ? 2.52 : 1.98,
      new Vector3(0, 0.85, 0),
      this.scene
    );
    this.camera.attachControl(canvas, true);
    this.camera.minZ = 0.04;
    this.camera.maxZ = 35;
    this.camera.lowerRadiusLimit = 0.45;
    this.camera.upperRadiusLimit = 4.0;
    this.camera.wheelPrecision = 55;
    this.camera.pinchPrecision = 70;
    this.camera.panningSensibility = 1100;
    this.camera.inertia = 0.78;

    // Cinematic Dynamic Environments, 0-24h Time-of-Day, Calibrated IBL, Shadows & ACES Pipeline
    this.environmentManager = initEnvironmentManager(this.scene, {
      initialPreset: 'studio',
      initialTimeOfDay: 12.5,
      initialQuality: this.graphicsQuality === 'high' ? 'high' : 'performance',
      initialStudioTheme: this.backgroundPreset,
      onQualityChanged: (q) => {
        const mapped: GraphicsQualityMode = q === 'high' ? 'high' : 'smooth';
        if (this.graphicsQuality !== mapped) {
          this.setGraphicsQuality(mapped);
        }
      },
    });

    this.glowLayer = new GlowLayer('ballistics_glow_layer', this.scene, {
      blurKernelSize: 28,
      mainTextureFixedSize: 256,
    });
    this.glowLayer.intensity = 0;
    this.glowLayer.isEnabled = false; // X-Ray organ white-bloom fix

    // Direct canvas pointer handling:
    // - In 'orbit' mode: Babylon camera handles 1-finger orbit + 2-finger zoom normally
    // - In 'aim' mode: 1-finger tap (<=10px, no multi-touch) fires; 2-finger drag/pinch orbits & zooms smoothly!
    this.bindCanvasPointerHandlers();

    this.killCam = new KillCamController(this.scene, this.camera, this.canvas, {
      getTargets: () => {
        if (this.simulatorMode === 'firearm') return this.ballistics?.getKillCamTargets() ?? [];
        if (this.simulatorMode === 'stab') return this.stabController?.getKillCamTargets(this.stabLiveProgress) ?? [];
        return [];
      },
      getCharacterHeight: () => this.character?.worldBounds.size.y ?? 0,
      setPlaybackTimeScale: (scale) => {
        this.ballistics?.setPlaybackTimeScale(scale);
        this.stabController?.setReplayTimeScale(scale);
      },
      getPresetBlend: () => this.camLerpTarget,
      setPresetBlend: (blend) => {
        this.camLerpTarget = blend;
      },
    });

    this.killCam.onStateChanged(() => this.syncGunVisibility());

    window.addEventListener(
      'resize',
      () => {
        this.engine.resize();
      },
      { signal: this.domListeners.signal }
    );
  }

  private bindCanvasPointerHandlers(): void {
    const activePointers = new Map<number, { x: number; y: number }>();
    let downX = 0;
    let downY = 0;
    let downMode: InteractionMode = this.interactionMode;
    let hadMultiTouch = false;
    let prevMidX = 0;
    let prevMidY = 0;
    let prevPinchDist = 0;

    const getTwoPointers = (): [{ x: number; y: number }, { x: number; y: number }] | null => {
      if (activePointers.size < 2) return null;
      const it = activePointers.values();
      const p1 = it.next().value;
      const p2 = it.next().value;
      return p1 && p2 ? [p1, p2] : null;
    };

    const syncTwoFingerAnchor = () => {
      const pair = getTwoPointers();
      if (!pair) return;
      const [p1, p2] = pair;
      prevMidX = (p1.x + p2.x) * 0.5;
      prevMidY = (p1.y + p2.y) * 0.5;
      prevPinchDist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    };

    const listenerOpts = { signal: this.domListeners.signal };
    this.canvas.addEventListener('pointerdown', (ev) => {
      if (this.simulatorMode !== 'firearm') return;
      this.camLerpTarget = null;
      if (activePointers.size === 0) {
        downMode = this.interactionMode;
        downX = ev.clientX;
        downY = ev.clientY;
        hadMultiTouch = false;
      }
      activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

      if (activePointers.size >= 2) {
        hadMultiTouch = true;
        syncTwoFingerAnchor();
      }
    }, listenerOpts);

    this.canvas.addEventListener('pointermove', (ev) => {
      if (this.simulatorMode !== 'firearm') return;
      const nowMs = performance.now();
      if (this.weaponModels?.isPistolReady() && nowMs - this.lastHoverAimMs >= 32) {
        this.lastHoverAimMs = nowMs;
        const rect = this.canvas.getBoundingClientRect();
        const x = ev.clientX - rect.left;
        const y = ev.clientY - rect.top;
        const hoverRay = this.scene.createPickingRay(x, y, null, this.camera, false);
        const camFwd = this.camera.getForwardRay(1).direction.normalize();
        const denom = Vector3.Dot(hoverRay.direction, camFwd);
        if (Math.abs(denom) > 1e-4) {
          const planeDist =
            Vector3.Dot(this.camera.target.subtract(hoverRay.origin), camFwd) / denom;
          const clampedT = Math.max(0.5, Math.min(4.0, planeDist));
          this.weaponModels.setPistolAimTarget(
            hoverRay.origin.add(hoverRay.direction.scale(clampedT))
          );
        }
      }
      if (!activePointers.has(ev.pointerId)) return;
      activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

      // In Aim mode, 2-finger drag orbits camera around character and pinch adjusts zoom!
      if (this.interactionMode === 'aim' && activePointers.size === 2) {
        const pair = getTwoPointers();
        if (!pair) return;
        const [p1, p2] = pair;
        const midX = (p1.x + p2.x) * 0.5;
        const midY = (p1.y + p2.y) * 0.5;
        const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);

        const dx = midX - prevMidX;
        const dy = midY - prevMidY;
        const dDist = dist - prevPinchDist;

        this.camera.alpha -= dx * 0.0085;
        this.camera.beta = Math.max(0.18, Math.min(Math.PI - 0.18, this.camera.beta - dy * 0.0075));

        const minR = this.camera.lowerRadiusLimit ?? 0.45;
        const maxR = this.camera.upperRadiusLimit ?? 4.0;
        this.camera.radius = Math.max(minR, Math.min(maxR, this.camera.radius - dDist * 0.0055));

        prevMidX = midX;
        prevMidY = midY;
        prevPinchDist = dist;
      }
    }, listenerOpts);

    const handlePointerEnd = (ev: PointerEvent, isCancel: boolean) => {
      // Always release the pointer, even if the mode changed mid-gesture: a stale entry
      // would count as a second finger and block every later tap-to-fire.
      const wasActive = activePointers.delete(ev.pointerId);
      if (this.simulatorMode !== 'firearm') {
        if (activePointers.size === 0) hadMultiTouch = false;
        return;
      }

      // Re-anchor if going from 3+ fingers down to 2
      if (activePointers.size === 2) {
        syncTwoFingerAnchor();
      }

      if (activePointers.size > 0) {
        // Still holding another finger — NEVER fire (Misfire Guard!)
        return;
      }

      // All fingers lifted: evaluate single-tap only if no multi-touch occurred in this gesture
      const allowTap = !isCancel && wasActive && !hadMultiTouch && downMode === this.interactionMode;
      hadMultiTouch = false;

      if (!allowTap) return;

      const moved = Math.hypot(ev.clientX - downX, ev.clientY - downY);
      if (this.interactionMode === 'aim') {
        if (moved <= 10) {
          this.fireAtScreenPoint(ev.clientX, ev.clientY);
        }
      } else if (moved <= 8) {
        // In orbit mode, quick tap updates debug mesh inspector without firing
        this.inspectPoint(ev.clientX, ev.clientY);
      }
    };

    this.canvas.addEventListener('pointerup', (ev) => handlePointerEnd(ev, false), listenerOpts);
    this.canvas.addEventListener('pointercancel', (ev) => handlePointerEnd(ev, true), listenerOpts);
  }

  private inspectPoint(clientX: number, clientY: number): void {
    const rect = this.canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const pick = this.scene.pick(x, y);
    if (pick?.hit && pick.pickedMesh && pick.pickedPoint) {
      this.debugState.lastMeshName = pick.pickedMesh.name;
      this.debugState.lastOrganId = (pick.pickedMesh.metadata?.organId as string) || 'character_body';
      this.debugState.lastWorldPoint = `(${pick.pickedPoint.x.toFixed(3)}, ${pick.pickedPoint.y.toFixed(3)}, ${pick.pickedPoint.z.toFixed(3)})`;
      this.callbacks.onDebugUpdated?.({ ...this.debugState });
    }
  }

  async initialize(): Promise<void> {
    const profile = CHARACTER_PROFILES[this.activeCharacterId];
    this.calibration = loadStoredCalibration(this.activeCharacterId);

    this.weaponModels = new WeaponModelController(this.scene, this.subjectRig);
    const weaponLoadPromise = this.weaponModels.loadAll(this.activeWeaponId, 'katana');

    this.character = await loadCharacterModel(
      this.scene,
      profile,
      this.calibration.hiddenMeshesByDefault,
      this.callbacks.onLoadProgress
    );
    this.character.rootNode.parent = this.subjectRig;
    this.viscoelasticCut.attachToCharacter(this.character);

    this.organsRig = this.character.embeddedOrgansRig ?? buildFullBodyOrgansRig(this.scene);
    if (!this.organsRig.isEmbeddedAnatomy) {
      this.organsRig.organRoot.parent = this.subjectRig;
    }
    this.organManager.scanCharacter(
      this.character.rootNode,
      this.character.meshes,
      this.character.ignoredMeshes,
      this.organsRig.allVisualMeshes ?? this.organsRig.allOrganMeshes,
      () => this.syncOrganManagerVisibility()
    );
    this.ballistics = new BallisticsEngine(
      this.scene,
      this.organsRig,
      this.glowLayer,
      {
        onPenetrationAutoXRay: () => {
          if (!this.autoXRayOnShot) return;
          const xray = this.getXRayState();
          if (!xray.enabled) {
            this.setXRayMode(true, Math.max(0.26, xray.opacity));
          }
        },
        onScrubberStateChanged: (state) => {
          this.syncImpactProgress(state.progress, state.playing, state.speed);
          this.syncGunVisibility();
          if (this.simulatorMode === 'firearm') {
            this.callbacks.onScrubberChanged?.(state);
          }
        },
      },
      this.subjectRig,
      this.traumaRegistry
    );
    this.bloodSystem = new BloodSimulationSystem(
      this.scene,
      this.subjectRig,
      (meshName) => this.resolveSurfaceType(meshName),
      (deltaMl) => {
        this.vitals.addRealtimeBloodLossMl(deltaMl);
        this.emitTimeLapseState();
      }
    );
    this.bloodSystem.bindCharacterSkinMeshes(this.character.meshes);
    let lastEnvPreset = this.environmentManager.getState().preset;
    this.envBloodUnsub = this.environmentManager.subscribe((envState) => {
      if (envState.preset !== lastEnvPreset) {
        lastEnvPreset = envState.preset;
        this.bloodSystem?.notifyEnvironmentChanged();
      }
    });
    this.orificeBleeding = new OrificeBleedingEngine(this.scene, this.subjectRig);
    this.orificeBleeding.bindCharacter(
      this.character.meshes,
      this.character.worldBounds,
      this.activeCharacterId,
      this.character.internalMeshes
    );
    this.livingAnatomy = new LivingAnatomyController(
      this.scene,
      this.organsRig,
      this.subjectRig
    );
    this.organVitality = new OrganVitalityController(this.organsRig, {
      isEmbeddedAnatomy: this.organsRig.isEmbeddedAnatomy === true,
    });
    this.organPhysics = new OrganPhysicsController(this.organsRig.organRoot, {
      worldUnitsPerCm: 0.01,
      maxDisplacementCm: this.organsRig.isEmbeddedAnatomy ? 0.45 : 1.1,
      includeAuxiliarySoftOrgans: true,
      externalVitality: this.organVitality,
    });
    this.landmarksRig = new AnatomicalLandmarksRig(
      this.scene,
      this.calibration.landmarksNormalizedY,
      this.calibration.organRoot.position.z
    );

    this.stabController = new StabController(
      this.scene,
      this.canvas,
      this.organsRig,
      this.subjectRig,
      {
        isInputBlocked: () => this.characterSwitchInFlight,
        onAimChanged: (hasTarget) => this.callbacks.onStabAimChanged?.(hasTarget),
        onStabPuncture: (ev) => {
          this.vitals.recordStab(ev.result.report, ev.woundId, ev.isEmbedded);
          this.impactRecoil.withRestPose(() => {
            this.bloodSystem?.recordStabBlood({
              woundId: ev.woundId,
              entryPoint: ev.result.entryPoint,
              entryNormal: ev.result.entryNormal,
              entryMeshName: ev.result.entryMesh.name,
              entryMesh: ev.result.entryMesh,
              exitPoint: null,
              exitNormal: null,
              exitMeshName: null,
              isArterial: ev.result.report.isArterialHit,
              isEmbedded: ev.isEmbedded,
              depthCm: ev.result.actualDepthCm,
              hiltBruise: ev.result.hiltBruise,
              zOffsetSlot: ev.zOffsetSlot,
              hitOrganIds: ev.result.report.penetratedStructures
                .filter((ps) => !ps.isBoneStopImpact && ps.organId)
                .map((ps) => ps.organId!),
            });
          });
          this.orificeBleeding?.recordStabTrauma(ev.woundId, ev.result, ev.isEmbedded);
          this.weaponModels?.coatBladeWithBlood(
            Math.max(0.28, Math.min(0.95, ev.result.actualDepthCm / 22)),
            ev.result.report.isArterialHit ? 1.0 : 0.88
          );

          // Organ soft-body shockwave impulse + physiological state flags for stab trauma
          const stabEnergy = Math.max(
            45,
            ev.result.report.thrustForceN * 0.55 + ev.result.actualDepthCm * 8
          );
          this.organPhysics?.applyImpactImpulse(
            ev.result.entryPoint,
            ev.result.basis.forward,
            stabEnergy,
            14
          );
          this.stabImpulseMap.set(ev.woundId, {
            point: ev.result.entryPoint.clone(),
            dir: ev.result.basis.forward.clone(),
          });

          // Shared Impact Recoil: tight inward puncture jolt + micro-shiver at exact contactT (0.25)
          if (!this.dismembermentController?.hasActiveDismemberment()) {
            const forceNorm = Math.min(1, ev.result.report.thrustForceN / 320);
            const depthNorm = Math.min(1, ev.result.actualDepthCm / 15);
            const stabIntensity = Math.max(
              0.32,
              Math.min(1.0, 0.24 + forceNorm * 0.42 + depthNorm * 0.34)
            );
            this.impactRecoil.clearImpulses('timeline');
            this.impactRecoil.triggerImpact({
              style: 'stab',
              direction: ev.result.basis.forward,
              intensity: stabIntensity,
              startT: 0.25,
              durationT: 0.36,
              hitPoint: ev.result.entryPoint,
            });
          }

          let stabRightLung = false;
          let stabLeftLung = false;
          let stabHeartHit = false;
          let stabAbdHit = false;
          const stabOrganIds = new Set<string>();
          for (const s of ev.result.report.penetratedStructures) {
            if (s.isBoneStopImpact) continue;
            if (s.organId) stabOrganIds.add(s.organId);
            const lower = (s.name + ' ' + s.meshName).toLowerCase();
            if (s.organId === 'lungs' || s.tissueClass === 'lung') {
              const mappedSide = EMBEDDED_ORGAN_MAP[s.meshName]?.organSide;
              if (mappedSide === 'left') stabLeftLung = true;
              else if (mappedSide === 'right') stabRightLung = true;
              else if (lower.includes('left')) stabLeftLung = true;
              else if (lower.includes('right')) stabRightLung = true;
              else if (ev.result.entryPoint.x >= this.subjectRig.position.x) stabRightLung = true;
              else stabLeftLung = true;
            } else if (s.organId === 'heart') {
              stabHeartHit = true;
            } else if (
              s.organId === 'liver' ||
              s.organId === 'spleen' ||
              s.organId === 'stomach' ||
              s.organId === 'smallIntestine' ||
              s.organId === 'largeIntestine' ||
              s.organId === 'kidneys' ||
              s.organId === 'pancreas' ||
              s.organId === 'gallbladder' ||
              s.organId === 'duodenum' ||
              s.organId === 'esophagus'
            ) {
              stabAbdHit = true;
            }
          }
          if (stabRightLung) this.rightLungTrauma = true;
          if (stabLeftLung) this.leftLungTrauma = true;
          if (stabHeartHit) {
            this.heartFatalTrauma = true;
            this.heartTamponadeLevel = Math.min(1, this.heartTamponadeLevel + 0.85);
          }
          if (stabRightLung || stabLeftLung || stabHeartHit || stabAbdHit) {
            this.livingAnatomy?.recordExternalOrganTrauma({
              rightLungInjured: stabRightLung,
              leftLungInjured: stabLeftLung,
              heartTamponadeBoost: stabHeartHit ? 0.85 : 0,
              hemoperitoneumBoost: stabAbdHit ? 0.55 : 0,
            });
          }

          this.debugState.totalShots = this.vitals.getTotalWounds();
          this.debugState.lastMeshName = ev.result.entryMesh.name || '-';
          this.debugState.lastOrganId =
            stabOrganIds.size > 0 ? Array.from(stabOrganIds).join(', ') : '-';
          this.debugState.lastWorldPoint = `(${ev.result.entryPoint.x.toFixed(3)}, ${ev.result.entryPoint.y.toFixed(3)}, ${ev.result.entryPoint.z.toFixed(3)})`;
          this.debugState.lastHitSummary = `แทง: ${ev.result.preset.shortNameTh} ลึก ${ev.result.actualDepthCm.toFixed(1)} ซม.`;
          this.callbacks.onDebugUpdated?.({ ...this.debugState });
          this.emitTimeLapseState();
          this.emitCumulativeTraumaReport(true);
        },
        onStabExitPuncture: (ev) => {
          if (!ev.result.exitPoint || !ev.result.exitNormal) return;
          this.impactRecoil.withRestPose(() => {
            this.bloodSystem?.recordStabExitBlood({
              woundId: ev.woundId,
              exitPoint: ev.result.exitPoint!,
              exitNormal: ev.result.exitNormal!,
              exitMeshName: ev.result.exitMesh?.name ?? ev.result.entryMesh.name,
              exitMesh: ev.result.exitMesh ?? null,
              isArterial: ev.result.report.isArterialHit,
              isEmbedded: ev.isEmbedded,
              depthCm: ev.result.actualDepthCm,
              zOffsetSlot: ev.zOffsetSlot,
            });
          });
        },
        onStabWithdrawStart: (ev) => {
          // Shared Impact Recoil: sharp reverse tug along pull-out vector (immediate or delayed)
          if (!this.dismembermentController?.hasActiveDismemberment()) {
            if (!ev.isImmediate && !ev.isLatestReplay) {
              this.impactRecoil.clearImpulses('timeline');
            }
            this.scratchImpactDir.copyFrom(ev.result.basis.forward).scaleInPlace(-1);
            const depthNorm = Math.min(1, ev.result.actualDepthCm / 14);
            const extractIntensity = Math.max(0.3, Math.min(0.95, 0.32 + depthNorm * 0.55));
            this.impactRecoil.triggerImpact({
              style: 'extract',
              direction: this.scratchImpactDir,
              intensity: extractIntensity,
              startT: 0.7,
              durationT: 0.26,
              hitPoint: ev.result.entryPoint,
            });
          }
        },
        onStabEmbeddedChanged: (woundId, isEmbedded) => {
          this.vitals.setStabEmbedded(woundId, isEmbedded);
          this.traumaRegistry.setWoundEmbedded(woundId, isEmbedded);
          this.bloodSystem?.setStabEmbedded(woundId, isEmbedded);
          this.orificeBleeding?.setStabEmbedded(woundId, isEmbedded);

          // Apply subtle yank recoil to surrounding organs when an embedded blade is pulled out
          if (!isEmbedded) {
            const saved = this.stabImpulseMap.get(woundId);
            if (saved) {
              this.scratchImpactDir.copyFrom(saved.dir).scaleInPlace(-1);
              this.organPhysics?.applyImpactImpulse(saved.point, this.scratchImpactDir, 65, 11);
            }
          }

          this.emitTimeLapseState();
          this.emitCumulativeTraumaReport(true);
        },
        onStabCompleted: (report) => {
          this.emitTimeLapseState();
          this.emitCumulativeTraumaReport(true);
          this.callbacks.onStabCompleted?.(report);
        },
        onAnimationStateChanged: (anim) => {
          if (!anim) this.stabLiveProgress = null;
          this.callbacks.onStabAnimatingChanged?.(anim);
        },
        onAutoXRayRequest: () => {
          if (!this.autoXRayOnShot) return;
          const xray = this.getXRayState();
          if (!xray.enabled) {
            this.setXRayMode(true, Math.max(0.26, xray.opacity));
          }
        },
        onReplayStateChanged: (state) => {
          this.impactRecoil.onScrub(state.progress);
          this.visceralPhysics?.onScrub(state.progress, 'stab', state.playing);
          this.orificeBleeding?.syncReplayProgress('stab', state.progress, state.playing, state.speed);
          if (this.simulatorMode === 'stab') {
            this.callbacks.onScrubberChanged?.(state);
          }
        },
        onLiveProgress: (progress01) => {
          this.stabLiveProgress = this.stabController?.getIsAnimating() ? progress01 : null;
          this.impactRecoil.onScrub(progress01);
        },
        onKatanaPose: (pose) => {
          this.weaponModels?.setKatanaStabPose(pose);
        },
        withRestPose: (fn) => this.impactRecoil.withRestPose(fn),
      },
      this.traumaRegistry,
      this.bloodSystem
    );
    this.stabController.setReplaySpeed(this.meleeSlowMoSpeed);
    this.stabController.setExternalKatanaEnabled(true);

    this.dismembermentController = new DismembermentController(this.scene, {
      subjectRig: this.subjectRig,
      floorY: 0,
      worldScale: 1.0,
      onSeveredPartHitFloor: (worldPos, zone) => {
        this.bloodSystem?.spawnSeveredFloorImpactBlood(worldPos, zone);
        this.orificeBleeding?.notifySeveredPartLanded(zone, worldPos);
      },
    });
    this.dismembermentController.bindCharacter(
      this.character.meshes,
      this.character.worldBounds,
      this.organsRig
    );
    this.visceralPhysics = new VisceralPhysicsEngine({
      scene: this.scene,
      subjectRig: this.subjectRig,
      dismembermentController: this.dismembermentController,
      organPhysics: this.organPhysics,
      bloodSystem: this.bloodSystem,
      floorY: 0,
      characterBounds: this.character.worldBounds,
    });

    this.slashController = new SlashController(
      this.scene,
      this.canvas,
      this.camera,
      this.organsRig,
      this.subjectRig,
      () => this.character?.worldBounds ?? null,
      {
        isInputBlocked: () => this.characterSwitchInFlight,
        onStateChanged: (state) => this.callbacks.onSlashStateChanged?.(state),
        onSliceFrameState: (state) => this.viscoelasticCut.updateFromSliceFrame(state),
        onSlashContact: (ev) => {
          // Dismemberment Guard: skip root motion if already dismembered; clamp to pre-severance if this slash will sever
          if (this.dismembermentController?.hasActiveDismemberment()) return;
          const res = ev.result;
          const tangents = res.tangents;
          if (tangents.length > 0) {
            const midTan = tangents[Math.floor(tangents.length * 0.5)];
            this.scratchSlashDir.set(
              midTan.x + res.cutDir.x * 0.35,
              midTan.y + res.cutDir.y * 0.35,
              midTan.z + res.cutDir.z * 0.35
            );
          } else {
            this.scratchSlashDir.copyFrom(res.cutDir);
          }
          const midPt =
            res.arcPoints.length > 0
              ? res.arcPoints[Math.floor(res.arcPoints.length * 0.5)]
              : null;
          const forceNorm = Math.min(1, res.report.swingForceN / 600);
          const depthNorm = Math.min(1, res.maxDepthCm / 8.5);
          const baseIntensity = Math.max(
            0.3,
            Math.min(1.0, 0.24 + forceNorm * 0.44 + depthNorm * 0.32)
          );
          this.impactRecoil.clearImpulses('timeline');
          this.impactRecoil.triggerImpact({
            style: 'slash',
            direction: this.scratchSlashDir,
            intensity: ev.willSever ? baseIntensity * 0.55 : baseIntensity,
            startT: ev.slashStartT,
            // Clamp pre-severance contact window (0.22 -> 0.70) strictly before rear exit at t_exit = 0.74
            durationT: ev.willSever ? 0.48 : 0.5,
            hitPoint: midPt,
          });
        },
        onBeforeSever: () => {
          this.impactRecoil.commitLatestToFinal();
        },
        onSeverExecuted: (ev) => {
          const { severResult, slashResult } = ev;
          this.vitals.recordDismemberment(severResult.zone, severResult.severedOrganIds);
          this.bloodSystem?.recordDismembermentStumpBlood({
            woundId: ev.woundId,
            zone: severResult.zone,
            stumpWorldPosition: severResult.stumpWorldPosition,
            stumpOutwardNormal: severResult.stumpOutwardNormal,
            arterialSpurtPoints: severResult.arterialSpurtPoints,
            zOffsetSlot: ev.zOffsetSlot,
            slashDir: slashResult.cutDir,
            swingForceN: slashResult.report.swingForceN,
          });
          this.weaponModels?.coatBladeWithBlood(0.95, 1.0);
          this.orificeBleeding?.recordDismemberment(
            severResult.zone,
            severResult.severedPartRoot,
            ev.woundId,
            severResult.severedOrganIds
          );

          // Pause upward breathing drift & spring updates on hidden/severed upper organs immediately
          if (severResult.hiddenOrganMeshes.length > 0 || severResult.zone === 'torso_waist') {
            if (severResult.zone === 'torso_waist') {
              this.upperThoraxSevered = true;
            }
            this.organVitality?.suspendOrgans(
              severResult.hiddenOrganMeshes,
              severResult.zone === 'torso_waist'
            );
            this.organPhysics?.suspendOrgans(
              severResult.hiddenOrganMeshes,
              severResult.zone === 'torso_waist'
            );
          }

          // Intense organ shockwave & immediate cardiac arrest recoil on torso/neck transection
          const isCatastrophicCore =
            severResult.zone === 'torso_waist' || severResult.zone === 'neck_head';
          this.organPhysics?.applyImpactImpulse(
            severResult.stumpWorldPosition,
            slashResult.cutDir,
            isCatastrophicCore ? 1500 : 920,
            isCatastrophicCore ? 28 : 20
          );

          // Dismemberment Guard: freeze & skip post-sever root motion so it never fights severedUpperNode fall physics
          this.impactRecoil.setDismembered(true);

          if (severResult.severedOrganIds.includes('lungs')) {
            this.rightLungTrauma = true;
            this.leftLungTrauma = true;
          }
          const severHasAbd = severResult.severedOrganIds.some(
            (id) =>
              id === 'liver' ||
              id === 'spleen' ||
              id === 'stomach' ||
              id === 'smallIntestine' ||
              id === 'largeIntestine' ||
              id === 'kidneys' ||
              id === 'pancreas' ||
              id === 'gallbladder' ||
              id === 'duodenum' ||
              id === 'esophagus'
          );

          if (severResult.zone === 'torso_waist') {
            this.heartFatalTrauma = true;
            this.heartTamponadeLevel = 1.0;
            // Suppress floating thoracic fluid/tamponade meshes above the waist cut; keep lower abdominal hemoperitoneum
            this.livingAnatomy?.setUpperThoraxSevered(
              true,
              severResult.cutPlanePoint,
              severResult.cutPlaneNormal
            );
            this.livingAnatomy?.recordExternalOrganTrauma({
              rightLungInjured: this.rightLungTrauma,
              leftLungInjured: this.leftLungTrauma,
              hemoperitoneumBoost: 1.0,
            });
          } else if (severResult.zone === 'neck_head') {
            this.heartFatalTrauma = true;
            this.heartTamponadeLevel = 1.0;
            this.livingAnatomy?.recordExternalOrganTrauma({
              heartTamponadeBoost: 0.65,
              hemoperitoneumBoost: severHasAbd ? 0.55 : 0.35,
            });
          } else if (severHasAbd || severResult.severedOrganIds.includes('lungs')) {
            this.livingAnatomy?.recordExternalOrganTrauma({
              rightLungInjured: this.rightLungTrauma,
              leftLungInjured: this.leftLungTrauma,
              hemoperitoneumBoost: severHasAbd ? 0.55 : 0,
            });
          }

          this.debugState.totalShots = this.vitals.getTotalWounds();
          this.debugState.lastOrganId =
            severResult.severedOrganIds.length > 0
              ? severResult.severedOrganIds.join(', ')
              : severResult.zone;
          this.debugState.lastHitSummary = `ตัดขาด: ${slashResult.preset.shortNameTh} (${severResult.zone})`;
          this.callbacks.onDebugUpdated?.({ ...this.debugState });
          this.emitTimeLapseState();
          this.emitCumulativeTraumaReport(true);
          this.weaponModels?.ensureIsolation();
        },
        onSlashCommitted: (ev) => {
          this.vitals.recordSlash(ev.result.report);
          if (ev.severResult) {
            this.weaponModels?.ensureIsolation();
          }
          if (!ev.severResult) {
            this.impactRecoil.withRestPose(() => {
              this.bloodSystem?.recordSlashBlood({
                woundId: ev.woundId,
                arcPoints:
                  ev.wrappedContourPoints && ev.wrappedContourPoints.length >= 2
                    ? ev.wrappedContourPoints
                    : ev.result.arcPoints,
                arcNormals:
                  ev.wrappedContourNormals && ev.wrappedContourNormals.length >= 2
                    ? ev.wrappedContourNormals
                    : ev.result.arcNormals,
                isArterial: ev.result.hasMajorVesselOrHeartHit,
                maxDepthCm: ev.result.maxDepthCm,
                zOffsetSlot: ev.zOffsetSlot,
                slashDir: ev.result.cutDir,
                swingForceN: ev.result.report.swingForceN,
              });
            });
            this.weaponModels?.coatBladeWithBlood(
              Math.max(0.42, Math.min(0.92, ev.result.maxDepthCm / 12)),
              ev.result.hasMajorVesselOrHeartHit ? 1.0 : 0.9
            );
          }
          this.orificeBleeding?.recordSlashTrauma(ev.woundId, ev.result, Boolean(ev.severResult));

          // Organ soft-body impulse + physiological trauma flags on slash cut
          const midPt =
            ev.result.arcPoints.length > 0
              ? ev.result.arcPoints[Math.floor(ev.result.arcPoints.length * 0.5)]
              : null;
          if (midPt && !ev.severResult) {
            const slashEnergy = Math.max(
              60,
              ev.result.report.swingForceN * 0.75 + ev.result.maxDepthCm * 14
            );
            this.organPhysics?.applyImpactImpulse(
              midPt,
              ev.result.cutDir,
              slashEnergy,
              Math.max(13, ev.result.incisionLengthCm * 0.65)
            );
          }

          let slashRightLung = false;
          let slashLeftLung = false;
          let slashHeartHit = false;
          let slashAbdHit = false;
          const slashOrganIds = new Set<string>();
          for (const s of ev.result.report.damagedStructures) {
            if (s.organId) slashOrganIds.add(s.organId);
            const lower = s.organName.toLowerCase();
            if (s.organId === 'lungs' || s.tissueClass === 'lung') {
              if (lower.includes('left')) slashLeftLung = true;
              else if (lower.includes('right')) slashRightLung = true;
              else if (midPt && midPt.x >= this.subjectRig.position.x) slashRightLung = true;
              else slashLeftLung = true;
            } else if (s.organId === 'heart') {
              slashHeartHit = true;
            } else if (
              s.organId === 'liver' ||
              s.organId === 'spleen' ||
              s.organId === 'stomach' ||
              s.organId === 'smallIntestine' ||
              s.organId === 'largeIntestine' ||
              s.organId === 'kidneys' ||
              s.organId === 'pancreas' ||
              s.organId === 'gallbladder' ||
              s.organId === 'duodenum' ||
              s.organId === 'esophagus'
            ) {
              slashAbdHit = true;
            }
          }
          if (slashRightLung) this.rightLungTrauma = true;
          if (slashLeftLung) this.leftLungTrauma = true;
          if (slashHeartHit) {
            this.heartFatalTrauma = true;
            this.heartTamponadeLevel = Math.min(1, this.heartTamponadeLevel + 0.85);
          }
          if (slashRightLung || slashLeftLung || slashHeartHit || slashAbdHit) {
            this.livingAnatomy?.recordExternalOrganTrauma({
              rightLungInjured: slashRightLung,
              leftLungInjured: slashLeftLung,
              heartTamponadeBoost: slashHeartHit ? 0.85 : 0,
              hemoperitoneumBoost: slashAbdHit ? 0.55 : 0,
            });
          }

          this.debugState.totalShots = this.vitals.getTotalWounds();
          if (!ev.severResult) {
            this.debugState.lastOrganId =
              slashOrganIds.size > 0 ? Array.from(slashOrganIds).join(', ') : '-';
          }
          this.debugState.lastHitSummary = ev.severResult
            ? `ตัดขาด: ${ev.result.preset.shortNameTh} (${ev.severResult.zone})`
            : `ฟัน: ${ev.result.preset.shortNameTh} ${ev.result.incisionLengthCm.toFixed(1)}×${ev.result.maxDepthCm.toFixed(1)} ซม.`;
          this.callbacks.onDebugUpdated?.({ ...this.debugState });
          this.emitTimeLapseState();
          this.emitCumulativeTraumaReport(true);
        },
        onSlashCompleted: (report) => {
          this.emitTimeLapseState();
          this.emitCumulativeTraumaReport(true);
          this.callbacks.onSlashCompleted?.(report);
        },
        onAnimationStateChanged: (anim) => this.callbacks.onSlashAnimatingChanged?.(anim),
        onMessage: (msg) => this.callbacks.onSlashMessage?.(msg),
        onAutoXRayRequest: () => {
          if (!this.autoXRayOnShot) return;
          const xray = this.getXRayState();
          if (!xray.enabled) {
            this.setXRayMode(true, Math.max(0.26, xray.opacity));
          }
        },
        onReplayStateChanged: (state) => {
          this.impactRecoil.onScrub(state.progress);
          this.visceralPhysics?.onScrub(state.progress, 'slash', state.playing);
          this.orificeBleeding?.syncReplayProgress('slash', state.progress, state.playing, state.speed);
          if (this.simulatorMode === 'slash') {
            this.callbacks.onScrubberChanged?.(state);
          }
        },
        onLiveProgress: (progress01) => {
          this.impactRecoil.onScrub(progress01);
        },
        onKatanaPose: (pose) => {
          this.weaponModels?.setKatanaSlashPose(pose);
        },
        withRestPose: (fn) => this.impactRecoil.withRestPose(fn),
      },
      this.traumaRegistry,
      this.bloodSystem,
      this.dismembermentController
    );
    this.slashController.setReplaySpeed(this.meleeSlowMoSpeed);
    this.slashController.setExternalKatanaEnabled(true);

    this.applyCalibration(this.calibration, false);

    const { pistolLoaded, katanaLoaded } = await weaponLoadPromise;
    if (!pistolLoaded) {
      this.recordError(`Failed to load models/${this.weaponModels.getActiveFirearmEntry().model.file}`);
    }
    if (!katanaLoaded) {
      this.recordError(`Failed to load models/${this.weaponModels.getActiveMeleeEntry().model.file}`);
    }
    this.weaponModels.setCharacterHeight(this.character.worldBounds.size.y);
    this.weaponModels.setSimulatorMode(this.simulatorMode);
    this.syncGunVisibility();
    this.weaponModels.ensureIsolation();
    this.weaponModels.update(this.camera, 0, this.camera.target);
    this.environmentManager.syncShadowCasters(this.character.meshes);
    this.environmentManager.syncShadowCastersFromNodes([this.subjectRig]);
  }

  private resolveSurfaceType(meshName: string): SurfaceType {
    if (!this.character) return 'skin';
    const found = this.character.meshes.find((m) => m.name === meshName);
    const metaSurf = found?.metadata?.surfaceType as SurfaceType | undefined;
    return metaSurf ?? 'skin';
  }

  getOrganManager(): OrganManager {
    return this.organManager;
  }

  private syncOrganManagerVisibility(): void {
    const xray = this.getXRayState();
    this.organsRig?.setXRayVisible(xray.enabled);
    this.organsRig?.setSkeletonVisible(this.isSkeletonVisible());
    this.organManager.reapplyUserHiddenState();
  }

  public syncGunVisibility(): void {
    if (!this.weaponModels) return;
    const isGunWeapon = this.simulatorMode === 'firearm';
    const isAimMode = this.interactionMode === 'aim';
    // The 3D gun is only for live aiming: hide it while a replay plays, is scrubbed
    // mid-shot, or Kill-Cam is active (only bullet/trajectory/wounds/blood remain).
    const scrub = isGunWeapon ? this.ballistics?.getScrubberState() : undefined;
    const replayActive =
      !!scrub && scrub.hasShot && (scrub.playing || (scrub.progress > 0 && scrub.progress < 1));
    const killCamActive = this.killCam?.isEnabled() ?? false;
    this.weaponModels.setGunVisible(isGunWeapon && isAimMode && !replayActive && !killCamActive);
  }

  getCharacterId(): CharacterId {
    return this.activeCharacterId;
  }

  getCharacterProfile(): CharacterProfileConfig {
    return CHARACTER_PROFILES[this.activeCharacterId];
  }

  /**
   * Swap the subject model. Resolves `true` once `charId` is the active character (or already was),
   * `false` if the request was ignored because another swap is still loading; rejects on load failure.
   */
  async setCharacter(charId: CharacterId): Promise<boolean> {
    if (charId === this.activeCharacterId && this.character) return true;
    if (this.characterSwitchInFlight) return false;

    this.killCam.deactivate();
    this.characterSwitchInFlight = true;
    this.callbacks.onCharacterLoadingChanged?.(true);
    try {
      // Clear all wounds, shells, timelines, vitals & highlights before swapping subject
      this.resetAllShots();
      const prevXRay = this.getXRayState();
      const prevSkeletonVisible = this.isSkeletonVisible();
      const prevCharacter = this.character;
      const prevOrgansRig = this.organsRig;
      const profile = CHARACTER_PROFILES[charId];
      const nextCalibration = loadStoredCalibration(charId);

      let disposedPrev = false;
      const disposePreviousCharacter = () => {
        if (disposedPrev) return;
        disposedPrev = true;

        // Dispose ONLY character-scoped controllers & previous character container (never scene lights/floor/weapons)
        this.organManager.dispose();
        this.organPhysics?.dispose();
        this.organPhysics = null;
        this.organVitality?.dispose();
        this.organVitality = null;
        this.visceralPhysics?.setOrganPhysics(null);
        this.livingAnatomy?.dispose();
        this.livingAnatomy = null;

        if (prevCharacter) {
          prevCharacter.dispose();
        }
        this.character = null;

        if (prevOrgansRig && !prevOrgansRig.isEmbeddedAnatomy) {
          for (const m of prevOrgansRig.allOrganMeshes) {
            if (!m.isDisposed()) m.dispose(false, false);
          }
          if (prevOrgansRig.materials) {
            for (const mat of Object.values(prevOrgansRig.materials)) {
              mat.dispose(true, true);
            }
          }
          if (!prevOrgansRig.organRoot.isDisposed()) {
            prevOrgansRig.organRoot.dispose(false, false);
          }
        }
        this.organsRig = null;
      };

      const nextCharacter = await loadCharacterModel(
        this.scene,
        profile,
        nextCalibration.hiddenMeshesByDefault,
        this.callbacks.onLoadProgress,
        disposePreviousCharacter,
        (stageTh) => {
          this.debugState.lastHitSummary = `${profile.nameTh}: ${stageTh}`;
          this.callbacks.onDebugUpdated?.({ ...this.debugState });
        }
      );
      disposePreviousCharacter();
      // Drop any stab/slash aim or preview the user placed on the outgoing model during the load
      this.stabController?.resetSession();
      this.slashController?.resetSession();

      this.activeCharacterId = charId;
      this.calibration = nextCalibration;
      this.character = nextCharacter;
      this.character.rootNode.parent = this.subjectRig;
      this.viscoelasticCut.attachToCharacter(this.character);

      this.organsRig = this.character.embeddedOrgansRig ?? buildFullBodyOrgansRig(this.scene);
      if (!this.organsRig.isEmbeddedAnatomy) {
        this.organsRig.organRoot.parent = this.subjectRig;
      }

      this.ballistics?.setOrgansRig(this.organsRig);
      this.stabController?.setOrgansRig(this.organsRig);
      this.slashController?.setOrgansRig(this.organsRig);

      this.livingAnatomy = new LivingAnatomyController(
        this.scene,
        this.organsRig,
        this.subjectRig
      );
      this.organVitality = new OrganVitalityController(this.organsRig, {
        isEmbeddedAnatomy: this.organsRig.isEmbeddedAnatomy === true,
      });
      this.organPhysics = new OrganPhysicsController(this.organsRig.organRoot, {
        worldUnitsPerCm: 0.01,
        maxDisplacementCm: this.organsRig.isEmbeddedAnatomy ? 0.45 : 1.1,
        includeAuxiliarySoftOrgans: true,
        externalVitality: this.organVitality,
      });
      this.visceralPhysics?.setOrganPhysics(this.organPhysics);
      this.visceralPhysics?.setCharacterBounds(this.character.worldBounds);

      this.dismembermentController?.bindCharacter(
        this.character.meshes,
        this.character.worldBounds,
        this.organsRig
      );
      this.impactRecoil.reset();
      this.prevRigPos.copyFrom(this.subjectRig.position);
      this.prevRigRot.copyFrom(this.subjectRig.rotation);
      this.bloodSystem?.bindCharacterSkinMeshes(this.character.meshes);
      this.orificeBleeding?.bindCharacter(
        this.character.meshes,
        this.character.worldBounds,
        charId,
        this.character.internalMeshes
      );

      this.organManager.scanCharacter(
        this.character.rootNode,
        this.character.meshes,
        this.character.ignoredMeshes,
        this.organsRig.allVisualMeshes ?? this.organsRig.allOrganMeshes,
        () => this.syncOrganManagerVisibility()
      );

      this.character.setXRayTheme(this.backgroundPreset);
      this.setXRayMode(prevXRay.enabled, prevXRay.opacity);
      this.setSkeletonVisible(prevSkeletonVisible);
      this.applyCalibration(this.calibration, false);
      this.weaponModels?.setCharacterHeight(this.character.worldBounds.size.y);
      this.weaponModels?.ensureIsolation();
      this.syncGunVisibility();
      this.environmentManager.syncShadowCasters(this.character.meshes);
      this.environmentManager.syncShadowCastersFromNodes([this.subjectRig]);
      this.callbacks.onXRayChanged?.(prevXRay.enabled, prevXRay.opacity);
      this.debugState.lastHitSummary = `เปลี่ยนตัวละครสำเร็จ: ${profile.nameTh}`;
      this.callbacks.onDebugUpdated?.({ ...this.debugState });
      this.callbacks.onCharacterChanged?.(charId);
      return true;
    } catch (err) {
      this.recordError(
        `เปลี่ยนตัวละครไม่สำเร็จ (${charId}): ${err instanceof Error ? err.message : String(err)}`
      );
      throw err;
    } finally {
      this.characterSwitchInFlight = false;
      this.callbacks.onCharacterLoadingChanged?.(false);
    }
  }

  /** True while a character GLB swap is loading (shots and melee input are ignored meanwhile) */
  isCharacterSwitchInFlight(): boolean {
    return this.characterSwitchInFlight;
  }

  private triggerFirearmImpactRecoil(report: ShotReport, rayDir: Vector3): void {
    // Dismemberment Guard: skip post-sever root motion if character is already dismembered
    if (this.dismembermentController?.hasActiveDismemberment()) return;

    // Momentum in N*s (mass_kg * velocity_m_s * effective pellets)
    const effectivePellets = Math.min(report.pelletsHitCount || 1, 10);
    const momentumNs =
      (report.weapon.projectileMassGrams / 1000) *
      report.ballistics.impactVelocityMs *
      effectivePellets;
    // Normalized impulse: 9mm ~0.35, 5.56 ~0.48, 7.62 ~0.82, 12G Buck/Slug ~1.0
    const impulse = Math.max(0.28, Math.min(1.0, momentumNs / 11.5));

    let hitPoint: Vector3 | null = null;
    if (report.primaryHitWorldPos) {
      this.scratchImpactPoint.set(
        report.primaryHitWorldPos.x,
        report.primaryHitWorldPos.y,
        report.primaryHitWorldPos.z
      );
      hitPoint = this.scratchImpactPoint;
    }

    this.impactRecoil.clearImpulses('timeline');
    this.impactRecoil.triggerImpact({
      style: 'bullet',
      direction: rayDir,
      intensity: impulse,
      startT: 0.35,
      durationT: 0.52,
      hitPoint,
    });
  }

  private readonly organPhysStateScratch: {
    bloodLossMl: number;
    bloodLossPct: number;
    heartRateBpm: number;
    respiratoryRate: number;
    heartFatalTrauma: boolean;
    cardiacArrest: boolean;
    cardiacTamponade: number;
    leftLungPneumothorax: number;
    rightLungPneumothorax: number;
  } = {
    bloodLossMl: 0,
    bloodLossPct: 0,
    heartRateBpm: 72,
    respiratoryRate: 14,
    heartFatalTrauma: false,
    cardiacArrest: false,
    cardiacTamponade: 0,
    leftLungPneumothorax: 0,
    rightLungPneumothorax: 0,
  };

  private syncOrganPhysicsState(liveVitals: VitalsSnapshot): void {
    if (!this.organPhysics && !this.organVitality) return;
    const tProgress = Math.pow(Math.min(1, this.timeLapseMinutes / 30), 0.58);
    const collapseLevel = 0.35 + 0.52 * tProgress;
    const vitalityCollapseLevel = 0.68 + 0.24 * tProgress;

    const phys = this.physiologyStateScratch;
    phys.bloodLossMl = liveVitals.bloodLossMl;
    phys.bloodLossPct = liveVitals.bloodLossPct;
    phys.heartRateBpm = liveVitals.totalShotsAccumulated === 0 ? 72 : liveVitals.hrBpm;
    phys.respiratoryRate = liveVitals.totalShotsAccumulated === 0 ? 15 : liveVitals.rrPerMin;
    phys.heartPunctured = this.heartFatalTrauma;
    phys.cardiacArrest = liveVitals.hrBpm <= 0 || this.upperThoraxSevered;
    phys.cardiacTamponade = this.heartTamponadeLevel;
    phys.leftLungPunctured = this.leftLungTrauma ? vitalityCollapseLevel : 0;
    phys.rightLungPunctured = this.rightLungTrauma ? vitalityCollapseLevel : 0;
    phys.isDead =
      liveVitals.statusColor === 'black' || liveVitals.hrBpm <= 0 || this.upperThoraxSevered;
    phys.upperThoraxSevered = this.upperThoraxSevered;
    phys.timeLapseMinutes = this.timeLapseMinutes;
    phys.paused = false;
    this.organVitality?.setPhysiologyState(phys);

    if (this.organPhysics) {
      const st = this.organPhysStateScratch;
      st.bloodLossMl = liveVitals.bloodLossMl;
      st.bloodLossPct = liveVitals.bloodLossPct;
      st.heartRateBpm = liveVitals.hrBpm;
      st.respiratoryRate = liveVitals.rrPerMin;
      st.heartFatalTrauma = this.heartFatalTrauma;
      st.cardiacArrest = liveVitals.hrBpm <= 0;
      st.cardiacTamponade = this.heartTamponadeLevel;
      st.leftLungPneumothorax = this.leftLungTrauma ? collapseLevel : 0;
      st.rightLungPneumothorax = this.rightLungTrauma ? collapseLevel : 0;
      this.organPhysics.setPhysiologyState(st);
    }
  }

  startRenderLoop(): void {
    let fpsAccum = 0;
    let fpsFrames = 0;

    this.engine.runRenderLoop(() => {
      if (this.characterSwitchInFlight) {
        return;
      }
      const dt = Math.min(this.engine.getDeltaTime() / 1000, 0.1);
      const physDt = Math.min(dt, 0.05);
      this.elapsedTotalSec += dt;
      fpsAccum += dt;
      fpsFrames++;

      if (fpsAccum >= 0.6) {
        this.debugState.fps = Math.round(fpsFrames / fpsAccum);
        fpsAccum = 0;
        fpsFrames = 0;
        this.callbacks.onDebugUpdated?.({ ...this.debugState });
      }

      // Smooth camera transition
      if (this.camLerpTarget) {
        const k = Math.min(1, dt * 8.5);
        this.camera.alpha += (this.camLerpTarget.alpha - this.camera.alpha) * k;
        this.camera.beta += (this.camLerpTarget.beta - this.camera.beta) * k;
        this.camera.radius += (this.camLerpTarget.radius - this.camera.radius) * k;
        Vector3.LerpToRef(this.camera.target, this.camLerpTarget.target, k, this.camera.target);

        if (
          Math.abs(this.camLerpTarget.alpha - this.camera.alpha) < 0.002 &&
          Math.abs(this.camLerpTarget.beta - this.camera.beta) < 0.002 &&
          Math.abs(this.camLerpTarget.radius - this.camera.radius) < 0.002
        ) {
          this.camLerpTarget = null;
        }
      }

      // Time-Lapse auto-play (0 -> 30 minutes over ~6 seconds)
      if (this.timeLapsePlaying && this.vitals.getTotalShots() > 0) {
        this.timeLapseMinutes = Math.min(30, this.timeLapseMinutes + dt * 5.0);
        this.bloodSystem?.setTimeLapseMinutes(this.timeLapseMinutes);
        this.orificeBleeding?.setTimeLapseMinutes(this.timeLapseMinutes);
        this.livingAnatomy?.setTimeLapseMinutes(this.timeLapseMinutes);
        if (this.timeLapseMinutes >= 30) {
          this.timeLapsePlaying = false;
        }
        this.emitTimeLapseState();
      }

      this.impactRecoil.update(dt);
      this.environmentManager.update(dt);

      const liveVitals = this.vitals.computeAtContinuousMinutes(this.timeLapseMinutes);
      this.weaponModels?.update(this.camera, dt, this.camera.target);
      this.ballistics?.update(dt, this.elapsedTotalSec);
      this.bloodSystem?.setWeaponBladeState(this.weaponModels?.getBladeBloodEmissionState() ?? null);
      this.bloodSystem?.update(dt, liveVitals);
      this.orificeBleeding?.update(dt, liveVitals);
      this.dismembermentController?.update(physDt);

      if (this.organPhysics || this.organVitality) {
        this.syncOrganPhysicsState(liveVitals);
        this.organVitality?.update(physDt);
        if (this.organPhysics) {
          this.subjectRig.position.subtractToRef(this.prevRigPos, this.scratchRigPosDelta);
          this.subjectRig.rotation.subtractToRef(this.prevRigRot, this.scratchRigRotDelta);
          if (
            this.scratchRigPosDelta.lengthSquared() > 1e-10 ||
            this.scratchRigRotDelta.lengthSquared() > 1e-10
          ) {
            this.organPhysics.applyModelMotion(
              this.scratchRigPosDelta,
              this.scratchRigRotDelta,
              physDt
            );
          }
          this.prevRigPos.copyFrom(this.subjectRig.position);
          this.prevRigRot.copyFrom(this.subjectRig.rotation);
          this.organPhysics.update(physDt);
        }
      }
      this.visceralPhysics?.update(physDt);

      if (this.livingAnatomy) {
        const { recommendedSkinPallor } = this.livingAnatomy.update(
          dt,
          liveVitals,
          this.organVitality !== null || this.organPhysics !== null
        );
        if (this.bloodSystem?.hasBoundSkinMaterials()) {
          this.bloodSystem.updateSkinPallor(liveVitals);
        } else {
          this.character?.setSkinPallor(recommendedSkinPallor);
        }
      }
      this.scene.render();
      this.landmarksRig?.updateScreenLabels(this.camera, this.canvas);
      this.ballistics?.updateScreenPins(this.camera, this.canvas);
    });
  }

  // --- Interaction Mode (Orbit vs Aim/Fire) ---
  setInteractionMode(mode: InteractionMode): void {
    this.interactionMode = mode;
    if (mode === 'orbit') {
      this.camera.attachControl(this.canvas, true);
    } else {
      this.camera.detachControl();
    }
    this.syncGunVisibility();
    this.callbacks.onModeChanged?.(mode);
  }

  getInteractionMode(): InteractionMode {
    return this.interactionMode;
  }

  // --- Simulator Mode (Firearm vs Stab vs Standalone Slash Mode) ---
  setSimulatorMode(mode: SimulatorMode): void {
    if (this.simulatorMode === mode) return;
    this.killCam.deactivate();
    // Interrupt guard: snap any paused/scrubbed latest viscera, orifice & impact recoil state to resting u = 1.0 before switching modes
    this.visceralPhysics?.commitLatestToFinal();
    this.orificeBleeding?.commitLatestToFinal();
    this.ballistics?.commitLatestShotToFinal();
    this.impactRecoil.commitLatestToFinal();
    const prevMode = this.simulatorMode;
    this.simulatorMode = mode;
    if (mode !== 'slash') this.viscoelasticCut.clear();

    if (prevMode === 'firearm') {
      this.savedFirearmInteractionMode = this.interactionMode;
      this.savedFirearmPinsVisible = this.isPinsVisible();
      this.ballistics?.setPlaybackPlaying(false);
    }

    if (mode === 'stab') {
      this.slashController?.setEnabled(false);
      this.ballistics?.setPinsVisible(false);
      this.camera.attachControl(this.canvas, true);
      const xray = this.getXRayState();
      this.stabController?.setXRayState(xray.enabled, xray.opacity);
      this.stabController?.setEnabled(true);
    } else if (mode === 'slash') {
      this.stabController?.setEnabled(false);
      this.ballistics?.setPinsVisible(false);
      this.camera.attachControl(this.canvas, true);
      const xray = this.getXRayState();
      this.slashController?.setXRayMode(xray.enabled);
      this.slashController?.setEnabled(true);
    } else {
      this.stabController?.setEnabled(false);
      this.slashController?.setEnabled(false);
      this.ballistics?.setPinsVisible(this.savedFirearmPinsVisible);
      this.setInteractionMode(this.savedFirearmInteractionMode);
    }

    this.weaponModels?.setSimulatorMode(mode);
    this.syncActiveMeleeModel();
    this.syncGunVisibility();
    this.callbacks.onSimulatorModeChanged?.(mode);
    this.callbacks.onScrubberChanged?.(this.getScrubberState());
  }

  getSimulatorMode(): SimulatorMode {
    return this.simulatorMode;
  }

  getStabController(): StabController | null {
    return this.stabController;
  }

  getSlashController(): SlashController | null {
    return this.slashController;
  }

  getDismembermentController(): DismembermentController | null {
    return this.dismembermentController;
  }

  getOrificeBleedingEngine(): OrificeBleedingEngine | null {
    return this.orificeBleeding;
  }

  // --- Weapon, Ammo & Distance ---
  setWeapon(weaponId: WeaponId): void {
    this.killCam.deactivate();
    this.ballistics?.commitLatestShotToFinal();
    this.activeWeaponId = weaponId;
    this.activeAmmoId = getDefaultAmmoForWeapon(weaponId);
    // Load the new 3D firearm (MuzzlePoint) and dispose the previous GLB
    void this.weaponModels?.setActiveFirearm(weaponId).then(() => this.syncGunVisibility());
    this.syncGunVisibility();
  }

  /** Selects the stab/slash weapon preset and swaps the 3D melee model (BladeBase/BladeTip). */
  setMeleeWeapon(mode: 'stab' | 'slash', presetId: BladePresetId | SlashWeaponId): void {
    if (mode === 'stab') {
      this.stabController?.setPresetId(presetId as BladePresetId);
    } else {
      this.slashController?.setPresetId(presetId as SlashWeaponId);
    }
    this.syncActiveMeleeModel();
  }

  /** The single melee model slot follows the preset of the active stab/slash mode. */
  private syncActiveMeleeModel(): void {
    if (!this.weaponModels) return;
    const presetId =
      this.simulatorMode === 'stab'
        ? this.stabController?.getPresetId()
        : this.simulatorMode === 'slash'
          ? this.slashController?.getPresetId()
          : undefined;
    if (presetId) void this.weaponModels.setActiveMelee(presetId);
  }

  getWeaponId(): WeaponId {
    return this.activeWeaponId;
  }

  setAmmo(ammoId: AmmoTypeId): void {
    this.activeAmmoId = ammoId;
  }

  getAmmoId(): AmmoTypeId {
    return this.activeAmmoId;
  }

  getEffectiveWeaponSpec(): WeaponSpec {
    return resolveWeaponSpec(WEAPONS[this.activeWeaponId], this.activeAmmoId);
  }

  setFiringDistance(meters: number): void {
    const clamped = Math.max(0.05, Math.min(50, meters));
    this.firingDistanceMeters = Math.round(clamped * 100) / 100;
  }

  getFiringDistance(): number {
    return this.firingDistanceMeters;
  }

  // --- Firing & Ballistics ---
  fireAtScreenPoint(clientX: number, clientY: number): ShotReport | null {
    if (!this.ballistics || this.characterSwitchInFlight) return null;

    const rect = this.canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;

    // Create picking ray from camera through exact screen coordinates (works on HiDPI/mobile too)
    const ray = this.scene.createPickingRay(x, y, null, this.camera, false);

    // Snap 3D pistol aim to exact target point and read muzzle_point world origin
    const bodyPick = pickFirstFlesh(
      this.scene,
      ray,
      (m) => Boolean(m.metadata?.isCharacterBody) && m.isVisible
    );
    const aimPoint =
      bodyPick?.hit && bodyPick.pickedPoint
        ? bodyPick.pickedPoint.clone()
        : ray.origin.add(ray.direction.scale(Math.max(0.8, this.camera.radius)));

    const muzzleOrigin = this.weaponModels?.isPistolReady()
      ? (this.weaponModels.snapPistolAimAndGetMuzzle(this.camera, aimPoint) ?? undefined)
      : undefined;

    return this.fireAlongRay(ray, muzzleOrigin);
  }

  /**
   * Camera-agnostic shot entry point (used by `fireAtScreenPoint` and the FPS adapter): runs the full
   * ballistics → blood → vitals → recoil → audio pipeline for an arbitrary world-space ray.
   */
  fireAlongRay(
    ray: Ray,
    muzzleOrigin?: Vector3,
    options?: { readonly measureDistance?: boolean }
  ): ShotReport | null {
    // While a character swap is loading, the outgoing model is still pickable: a shot would be
    // recorded against it and leak into the new character's vitals/replay state.
    if (!this.ballistics || this.characterSwitchInFlight) return null;

    const weapon = this.getEffectiveWeaponSpec();

    const report = this.impactRecoil.withRestPose(() =>
      this.ballistics!.fireRay(ray, weapon, this.firingDistanceMeters, muzzleOrigin, options)
    );
    if (!report) {
      this.debugState.lastHitSummary = 'ยิงพลาดเป้าหมายตัวละคร';
      this.callbacks.onDebugUpdated?.({ ...this.debugState });
      this.callbacks.onShotMissed();
      return null;
    }

    // Immediately switch to X-Ray mode on shot when Auto X-Ray on Shot is enabled
    if (this.autoXRayOnShot) {
      const xray = this.getXRayState();
      if (!xray.enabled) {
        this.setXRayMode(true, Math.max(0.26, xray.opacity));
      }
    }

    // Record cumulative trauma, 3D Blood Simulation & Living Anatomy pathology
    // (Blood sites, back/forward spatter, GI/fracture marks & subject recoil wait until bullet actually hits u >= 0.35 / exits u >= 0.85!)
    this.vitals.recordShot(report);
    this.impactRecoil.withRestPose(() => {
      this.bloodSystem?.recordShotBlood(report);
    });
    this.orificeBleeding?.recordFirearmTrauma(report);
    this.livingAnatomy?.recordShotPathology(report);
    this.visceralPhysics?.handleFirearmShot(report);

    // Sync Firearm lung/heart trauma into OrganPhysicsController state
    for (const proj of report.projectiles) {
      if (!proj.hitCharacter) continue;
      for (const oh of proj.organHits) {
        if (oh.hitType !== 'direct' && oh.hitType !== 'fragment') continue;
        if (oh.organId === 'lungs') {
          if (oh.entryPoint.x >= this.subjectRig.position.x) this.rightLungTrauma = true;
          else this.leftLungTrauma = true;
        } else if (oh.organId === 'heart') {
          this.heartFatalTrauma = true;
          this.heartTamponadeLevel = Math.min(1, this.heartTamponadeLevel + 0.85);
        }
      }
    }

    this.triggerFirearmImpactRecoil(report, ray.direction);
    this.pendingImpactRecoil = { report, dir: ray.direction.clone(), fired: false };
    this.syncImpactProgress(0, true, this.ballistics?.getSlowMoSpeed());
    this.emitTimeLapseState();
    this.emitCumulativeTraumaReport(true);

    // Play procedural Web Audio gunshot & 3D weapon recoil/muzzle flash/shell ejection
    this.audio.playShot(weapon, this.firingDistanceMeters);
    this.syncGunVisibility();
    if (report.primaryHitWorldPos) {
      const hitPos = new Vector3(
        report.primaryHitWorldPos.x,
        report.primaryHitWorldPos.y,
        report.primaryHitWorldPos.z
      );
      const speed = this.getSlowMoSpeed();
      const slowMoFactor = speed === 'ultra' ? 2.6 : speed === 'slow' ? 1.6 : 1.0;
      if (this.weaponModels?.isPistolReady()) {
        this.weaponModels.triggerPistolFire(hitPos, slowMoFactor);
      }
    }

    // Update mobile debug telemetry
    this.debugState.totalShots = this.vitals.getTotalWounds();
    this.debugState.lastMeshName = report.hitMeshNames[0] || '-';
    this.debugState.lastOrganId =
      report.directOrgans.length > 0
        ? report.directOrgans.join(', ')
        : report.zonesHit.join(', ') || '-';
    this.debugState.lastWorldPoint = report.primaryHitWorldPos
      ? `(${report.primaryHitWorldPos.x.toFixed(3)}, ${report.primaryHitWorldPos.y.toFixed(3)}, ${report.primaryHitWorldPos.z.toFixed(3)})`
      : '-';
    this.debugState.lastHitSummary = `${weapon.shortName} ระยะ ${Number(report.ballistics.distanceMeters.toFixed(2))} ม. | โดนตรง:${report.directOrgans.length} สะเก็ด:${report.fragmentOrgans.length} ช็อกเวฟ:${report.shockwaveOrgans.length}`;
    this.callbacks.onDebugUpdated?.({ ...this.debugState });

    this.callbacks.onShotFired(report);
    return report;
  }

  private syncImpactProgress(u01: number, playing?: boolean, speed?: SlowMoSpeed): void {
    this.bloodSystem?.syncLatestShotProgress(u01);
    this.orificeBleeding?.syncReplayProgress('firearm', u01, playing, speed);
    this.livingAnatomy?.syncLatestShotProgress(u01);
    this.visceralPhysics?.onScrub(u01, 'firearm', true);
    this.impactRecoil.onScrub(u01);
    if (this.pendingImpactRecoil) {
      if (u01 >= 0.35 && !this.pendingImpactRecoil.fired) {
        this.pendingImpactRecoil.fired = true;
        const { report, dir } = this.pendingImpactRecoil;
        if (this.organPhysics && report.primaryHitWorldPos) {
          this.scratchImpactPoint.set(
            report.primaryHitWorldPos.x,
            report.primaryHitWorldPos.y,
            report.primaryHitWorldPos.z
          );
          const radiusCm = Math.max(14, report.ballistics.effectiveTempCavityCm * 3.0);
          this.organPhysics.applyImpactImpulse(
            this.scratchImpactPoint,
            dir,
            report.ballistics.impactEnergyJ,
            radiusCm
          );
        }
      } else if (u01 < 0.35) {
        this.pendingImpactRecoil.fired = false;
      }
    }
  }

  getVitalsSnapshot(minutes: VitalsTimeframeMin): VitalsSnapshot {
    return this.vitals.computeAtTime(minutes);
  }

  getVitalsAtContinuousMinutes(minutes: number): VitalsSnapshot {
    return this.vitals.computeAtContinuousMinutes(minutes);
  }

  setTimeLapseMinutes(minutes: number): void {
    this.timeLapseMinutes = Math.max(0, Math.min(30, minutes));
    this.bloodSystem?.setTimeLapseMinutes(this.timeLapseMinutes);
    this.orificeBleeding?.setTimeLapseMinutes(this.timeLapseMinutes);
    this.livingAnatomy?.setTimeLapseMinutes(this.timeLapseMinutes);
    // Immediately reflect blood pool growth, lung collapse, fluids & skin pallor even in static frames
    const liveVitals = this.vitals.computeAtContinuousMinutes(this.timeLapseMinutes);
    this.bloodSystem?.update(0.5, liveVitals);
    this.orificeBleeding?.update(0.5, liveVitals, true);
    if (this.organPhysics || this.organVitality) {
      this.syncOrganPhysicsState(liveVitals);
      this.organVitality?.update(0.016);
      this.organPhysics?.update(0.016);
    }
    if (this.livingAnatomy) {
      const { recommendedSkinPallor } = this.livingAnatomy.update(
        0.016,
        liveVitals,
        this.organVitality !== null || this.organPhysics !== null
      );
      if (this.bloodSystem?.hasBoundSkinMaterials()) {
        this.bloodSystem.updateSkinPallor(liveVitals);
      } else {
        this.character?.setSkinPallor(recommendedSkinPallor);
      }
    }
    this.emitTimeLapseState();
    this.emitCumulativeTraumaReport(true);
  }

  setTimeLapsePlaying(playing: boolean): void {
    if (playing && this.timeLapseMinutes >= 29.8) {
      this.timeLapseMinutes = 0;
      this.bloodSystem?.setTimeLapseMinutes(0);
      this.orificeBleeding?.setTimeLapseMinutes(0);
      this.livingAnatomy?.setTimeLapseMinutes(0);
    }
    this.timeLapsePlaying = playing;
    this.emitTimeLapseState();
  }

  getTimeLapseState(): TimeLapseState {
    return {
      minutes: this.timeLapseMinutes,
      playing: this.timeLapsePlaying,
      vitals: this.vitals.computeAtContinuousMinutes(this.timeLapseMinutes),
    };
  }

  /** Computes the real-time cumulative physiology & forensic report across Firearm + Stab + Slash */
  getCumulativeTraumaReport(): CumulativeTraumaReport {
    const inputs = this.traumaRegistry.toCumulativeWoundInputs();
    if (inputs.length === 0) {
      return analyzeCumulativeTrauma([], { bodyWeightKg: 57, totalBloodVolumeMl: TOTAL_BLOOD_VOLUME_ML });
    }
    const liveVitals = this.vitals.computeAtContinuousMinutes(this.timeLapseMinutes);
    // Same blood volume as the vitals monitor: its mL must read as the same % / shock class in this report
    return analyzeCumulativeTrauma(inputs, {
      bodyWeightKg: 57,
      totalBloodVolumeMl: TOTAL_BLOOD_VOLUME_ML,
      totalBloodLossMl: liveVitals.bloodLossMl,
      elapsedMinutes: Math.max(0.5, this.timeLapseMinutes),
      additionalFindingsTh: this.visceralPhysics?.getForensicFindingsTh(),
    });
  }

  private emitCumulativeTraumaReport(force = false): void {
    const woundCount = this.traumaRegistry.getTotalWoundCount();
    const liveVitals = this.vitals.computeAtContinuousMinutes(this.timeLapseMinutes);
    const bloodChanged = Math.abs(liveVitals.bloodLossMl - this.lastCumulativeBloodLossMl) >= 15;
    const countChanged = woundCount !== this.lastCumulativeWoundCount;
    const timeOk = this.elapsedTotalSec - this.lastCumulativeEmitTimeSec >= 0.35;

    if (!force && !countChanged && (!bloodChanged || !timeOk)) {
      return;
    }

    this.lastCumulativeWoundCount = woundCount;
    this.lastCumulativeBloodLossMl = liveVitals.bloodLossMl;
    this.lastCumulativeEmitTimeSec = this.elapsedTotalSec;
    this.latestCumulativeReport = this.getCumulativeTraumaReport();
    this.callbacks.onCumulativeTraumaUpdated?.(this.latestCumulativeReport);
  }

  private emitTimeLapseState(): void {
    this.callbacks.onTimeLapseChanged?.(this.getTimeLapseState());
    this.emitCumulativeTraumaReport(false);
  }

  setGraphicsQuality(mode: GraphicsQualityMode): void {
    this.graphicsQuality = mode;
    this.bloodSystem?.setGraphicsMode(mode);
    this.orificeBleeding?.setGraphicsMode(mode);
    this.ballistics?.setGraphicsMode(mode);
    this.environmentManager.setQuality(mode === 'high' ? 'high' : 'performance', false);
    this.glowLayer.blurKernelSize = mode === 'smooth' ? 14 : 28;
    this.callbacks.onGraphicsQualityChanged?.(mode);
  }

  getGraphicsQuality(): GraphicsQualityMode {
    return this.graphicsQuality;
  }

  setSlowMoSpeed(speed: SlowMoSpeed): void {
    if (this.simulatorMode === 'stab' || this.simulatorMode === 'slash') {
      this.meleeSlowMoSpeed = speed;
      this.stabController?.setReplaySpeed(speed);
      this.slashController?.setReplaySpeed(speed);
      this.callbacks.onScrubberChanged?.(this.getScrubberState());
      return;
    }
    this.ballistics?.setSlowMoSpeed(speed);
  }

  getSlowMoSpeed(): SlowMoSpeed {
    if (this.simulatorMode === 'stab' || this.simulatorMode === 'slash') {
      return this.meleeSlowMoSpeed;
    }
    return this.ballistics?.getSlowMoSpeed() ?? 'slow';
  }

  /** Live shot / stab playback dilation (0.05–1), same path as Kill-Cam. Used by FPS tactical slow-mo. */
  setPlaybackTimeScale(scale: number): void {
    this.ballistics?.setPlaybackTimeScale(scale);
    this.stabController?.setReplayTimeScale(scale);
  }

  setPlaybackProgress(u01: number): void {
    this.killCam.resumeFollow();
    if (this.simulatorMode === 'stab') {
      this.stabController?.setReplayProgress(u01);
      this.visceralPhysics?.onScrub(u01, 'stab', true);
      this.impactRecoil.onScrub(u01);
      return;
    }
    if (this.simulatorMode === 'slash') {
      this.slashController?.setReplayProgress(u01);
      this.visceralPhysics?.onScrub(u01, 'slash', true);
      this.impactRecoil.onScrub(u01);
      return;
    }
    this.ballistics?.setPlaybackProgress(u01);
    this.syncImpactProgress(u01, false, this.ballistics?.getSlowMoSpeed());
    this.ballistics?.updateScreenPins(this.camera, this.canvas);
    this.syncGunVisibility();
  }

  setPlaybackPlaying(playing: boolean): void {
    if (playing) this.killCam.resumeFollow();
    if (this.simulatorMode === 'stab') {
      this.stabController?.setReplayPlaying(playing);
      return;
    }
    if (this.simulatorMode === 'slash') {
      this.slashController?.setReplayPlaying(playing);
      return;
    }
    this.ballistics?.setPlaybackPlaying(playing);
    this.syncGunVisibility();
  }

  getScrubberState(): ReplayScrubberState {
    if (this.simulatorMode === 'stab') {
      return (
        this.stabController?.getReplayScrubberState() ?? {
          hasShot: false,
          progress: 0,
          playing: false,
          speed: this.meleeSlowMoSpeed,
          phaseLabelTh: 'พร้อมจำลอง',
        }
      );
    }
    if (this.simulatorMode === 'slash') {
      return (
        this.slashController?.getReplayScrubberState() ?? {
          hasShot: false,
          progress: 0,
          playing: false,
          speed: this.meleeSlowMoSpeed,
          phaseLabelTh: 'พร้อมจำลอง',
        }
      );
    }
    return (
      this.ballistics?.getScrubberState() ?? {
        hasShot: false,
        progress: 0,
        playing: false,
        speed: 'slow',
        phaseLabelTh: 'พร้อมจำลอง',
      }
    );
  }

  setPinsVisible(visible: boolean): void {
    this.ballistics?.setPinsVisible(visible);
    if (visible) {
      this.ballistics?.updateScreenPins(this.camera, this.canvas);
    }
    this.callbacks.onPinsChanged?.(visible);
  }

  isPinsVisible(): boolean {
    return this.ballistics?.isPinsVisible() ?? true;
  }

  replayLastShot(): boolean {
    this.killCam.resumeFollow();
    if (this.simulatorMode === 'stab') {
      return this.stabController?.replayLastStab() ?? false;
    }
    if (this.simulatorMode === 'slash') {
      return this.slashController?.replayLastSlash() ?? false;
    }
    const ok = this.ballistics?.replayLastShot() ?? false;
    if (ok) {
      this.syncGunVisibility();
      const latest = this.ballistics?.getLatestReport();
      this.audio.playShot(latest?.weapon ?? this.getEffectiveWeaponSpec(), this.firingDistanceMeters);
      if (latest?.primaryHitWorldPos) {
        const hitPos = new Vector3(
          latest.primaryHitWorldPos.x,
          latest.primaryHitWorldPos.y,
          latest.primaryHitWorldPos.z
        );
        const speed = this.getSlowMoSpeed();
        const slowMoFactor = speed === 'ultra' ? 2.6 : speed === 'slow' ? 1.6 : 1.0;
        if (this.weaponModels?.isPistolReady()) {
          this.weaponModels.triggerPistolFire(hitPos, slowMoFactor);
        }
      }
    }
    return ok;
  }

  resetAllShots(): void {
    this.killCam.deactivate();
    this.pendingImpactRecoil = null;
    this.leftLungTrauma = false;
    this.rightLungTrauma = false;
    this.heartFatalTrauma = false;
    this.heartTamponadeLevel = 0;
    this.upperThoraxSevered = false;
    this.stabImpulseMap.clear();
    this.traumaRegistry.resetAll();
    this.ballistics?.clearAllShots();
    this.stabController?.resetSession();
    this.slashController?.resetSession();
    this.orificeBleeding?.reset();
    this.dismembermentController?.reset();
    this.visceralPhysics?.reset();
    this.bloodSystem?.clearAll();
    this.livingAnatomy?.reset();
    this.organVitality?.reset();
    this.organPhysics?.reset();
    this.character?.setSkinPallor(0);
    this.viscoelasticCut.clear();
    this.impactRecoil.reset();
    this.prevRigPos.copyFrom(this.subjectRig.position);
    this.prevRigRot.copyFrom(this.subjectRig.rotation);
    this.weaponModels?.reset();
    this.syncGunVisibility();
    this.vitals.reset();
    this.timeLapseMinutes = 0;
    this.timeLapsePlaying = false;
    this.emitTimeLapseState();
    this.emitCumulativeTraumaReport(true);
    this.callbacks.onScrubberChanged?.(this.getScrubberState());
    this.debugState.totalShots = 0;
    this.debugState.lastHitSummary = 'ล้างบาดแผลทั้งหมดและรีเซ็ตแล้ว';
    this.callbacks.onDebugUpdated?.({ ...this.debugState });
  }

  recordError(msg: string): void {
    this.debugState.errors = [...this.debugState.errors.slice(-7), msg];
    this.callbacks.onDebugUpdated?.({ ...this.debugState });
  }

  getDebugTelemetry(): DebugTelemetry {
    return { ...this.debugState };
  }

  // --- Camera Presets ---
  setCameraPreset(preset: CameraPreset, instant = false): void {
    this.killCam.deactivate();
    const isPortrait = window.innerHeight > window.innerWidth;
    const bodyTarget = new Vector3(0, 0.85, 0);
    let alpha = Math.PI / 2;
    let beta = Math.PI * 0.48;
    let radius = isPortrait ? 2.52 : 1.98;

    switch (preset) {
      case 'front':
        alpha = Math.PI / 2;
        beta = Math.PI * 0.48;
        break;
      case 'right':
        alpha = 0;
        beta = Math.PI * 0.48;
        radius = isPortrait ? 2.35 : 1.85;
        break;
      case 'back':
        alpha = -Math.PI / 2;
        beta = Math.PI * 0.48;
        break;
      case 'iso':
        alpha = Math.PI * 0.34;
        beta = Math.PI * 0.45;
        radius = isPortrait ? 2.62 : 2.08;
        break;
    }

    if (instant) {
      this.camLerpTarget = null;
      this.camera.alpha = alpha;
      this.camera.beta = beta;
      this.camera.radius = radius;
      this.camera.target.copyFrom(bodyTarget);
    } else {
      // camera.alpha is unbounded after free orbiting: lerp along the shortest arc so the
      // transition never spins through extra full revolutions.
      const twoPi = Math.PI * 2;
      const delta = ((((alpha - this.camera.alpha + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
      alpha = this.camera.alpha + delta;
      this.camLerpTarget = { alpha, beta, radius, target: bodyTarget };
    }
  }

  // --- View & Layer Controls ---
  setXRayMode(enabled: boolean, opacity?: number): void {
    this.character?.setXRayMode(enabled, opacity);
    this.dismembermentController?.syncStandingMaterialsFromOriginals();
    const st = this.getXRayState();
    this.ballistics?.setXRayMode(st.enabled, st.opacity);
    this.organsRig?.setXRayVisible(st.enabled);
    this.livingAnatomy?.setXRayVisible(st.enabled);
    this.organVitality?.setXRayVisible(st.enabled);
    this.organPhysics?.setXRayVisible(st.enabled);
    this.stabController?.setXRayState(st.enabled, st.opacity);
    const shell = computeOuterShellAlpha(st.enabled, st.opacity);
    this.orificeBleeding?.setOuterShellAlpha(shell.skin, shell.cloth);
    this.bloodSystem?.setOuterShellAlpha(shell.skin);
    this.slashController?.setXRayMode(st.enabled);
    this.traumaRegistry.setXRayVisible(st.enabled);
    this.environmentManager.setXRayDimming(st.enabled);
    this.organManager.reapplyUserHiddenState();
    this.weaponModels?.ensureIsolation();
    this.callbacks.onXRayChanged?.(st.enabled, st.opacity);
  }

  getXRayState(): { enabled: boolean; opacity: number } {
    return this.character?.getXRayState() ?? { enabled: false, opacity: 0.28 };
  }

  setAutoXRayOnShot(enabled: boolean): void {
    this.autoXRayOnShot = enabled;
    try {
      localStorage.setItem('ballistics_auto_xray_on_shot', enabled ? '1' : '0');
    } catch {
      // Ignore storage errors
    }
  }

  isAutoXRayOnShotEnabled(): boolean {
    return this.autoXRayOnShot;
  }

  setSkeletonVisible(visible: boolean): void {
    this.organsRig?.setSkeletonVisible(visible);
    this.organManager.reapplyUserHiddenState();
    this.callbacks.onSkeletonChanged?.(visible);
  }

  isSkeletonVisible(): boolean {
    return this.organsRig?.isSkeletonVisible() ?? true;
  }

  setBackgroundPreset(preset: BackgroundPreset): void {
    this.backgroundPreset = preset;
    this.environmentManager.setStudioTheme(preset);
    this.character?.setXRayTheme(preset);
    this.callbacks.onBackgroundChanged?.(preset);
  }

  getBackgroundPreset(): BackgroundPreset {
    return this.backgroundPreset;
  }

  getMeshLayers(): MeshLayerItem[] {
    return this.character?.layers ?? [];
  }

  setMeshLayerVisible(layerId: string, visible: boolean): void {
    this.character?.setLayerVisible(layerId, visible);
  }

  setLandmarksVisible(visible: boolean): void {
    this.landmarksRig?.setVisible(visible);
    if (visible) {
      this.landmarksRig?.updateScreenLabels(this.camera, this.canvas);
    }
    this.callbacks.onLandmarksChanged?.(visible);
  }

  getLandmarksVisible(): boolean {
    return this.landmarksRig?.isVisible() ?? false;
  }

  // --- Calibration ---
  getCalibration(): CalibrationConfig {
    return JSON.parse(JSON.stringify(this.calibration)) as CalibrationConfig;
  }

  applyCalibration(config: CalibrationConfig, persist = true): void {
    this.calibration = JSON.parse(JSON.stringify(config)) as CalibrationConfig;
    if (persist) {
      saveCalibration(this.activeCharacterId, this.calibration);
    }
    if (!this.organsRig) return;

    this.organVitality?.restoreRestTransforms();

    if (!this.organsRig.isEmbeddedAnatomy) {
      const { position, rotation, scale } = this.calibration.organRoot;
      this.organsRig.organRoot.position.set(position.x, position.y, position.z);
      this.organsRig.organRoot.rotation.set(rotation.x, rotation.y, rotation.z);
      this.organsRig.organRoot.scaling.set(scale.x, scale.y, scale.z);

      // Apply independent per-organ offsets and scales (resetting defaults so switching characters stays isolated)
      const bs = this.calibration.brainScale ?? { x: 1, y: 1, z: 1 };
      const scales = this.calibration.perOrganScales ?? {};
      const offsets = this.calibration.perOrganOffsets ?? {};
      for (const [id, grp] of Object.entries(this.organsRig.organGroups) as [OrganId, TransformNode][]) {
        const off = offsets[id];
        grp.position.set(off?.x ?? 0, off?.y ?? 0, off?.z ?? 0);
        const sc = scales[id] ?? (id === 'brain' ? bs : undefined);
        grp.scaling.set(sc?.x ?? 1, sc?.y ?? 1, sc?.z ?? 1);
      }
    }

    this.landmarksRig?.updatePositions(
      this.calibration.landmarksNormalizedY,
      this.calibration.organRoot.position.z
    );
    this.livingAnatomy?.syncBasePositionsFromCalibration();
    this.organPhysics?.recaptureRestTransforms();
    this.organVitality?.recaptureRestTransforms();
  }

  resetCalibration(): CalibrationConfig {
    clearStoredCalibration(this.activeCharacterId);
    const defaults = getDefaultCalibration(this.activeCharacterId);
    this.applyCalibration(defaults, false);
    return defaults;
  }

  /**
   * Captures a crisp PNG data URL of the 3D Babylon.js canvas immediately after a fresh `scene.render()`
   * so it never produces a blank/black frame even if `preserveDrawingBuffer` is false.
   */
  captureScreenshotDataUrl(): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (this.scene.isDisposed) {
        reject(new Error('Scene is disposed'));
        return;
      }
      this.scene.onAfterRenderObservable.addOnce(() => {
        try {
          const dataUrl = this.canvas.toDataURL('image/png');
          if (dataUrl && dataUrl.startsWith('data:image/png;base64,') && dataUrl.length > 100) {
            resolve(dataUrl);
            return;
          }
        } catch {
          // Fall through to render-target capture below
        }
        const width = Math.max(1, this.canvas.width || this.engine.getRenderWidth());
        const height = Math.max(1, this.canvas.height || this.engine.getRenderHeight());
        Tools.CreateScreenshotUsingRenderTarget(
          this.engine,
          this.camera,
          { width, height },
          (data) => resolve(data),
          'image/png'
        );
      });
      this.scene.render();
    });
  }

  get enableViscoelasticShader(): boolean { return this.viscoelasticCut.enableViscoelasticShader; }
  set enableViscoelasticShader(enabled: boolean) { this.viscoelasticCut.enableViscoelasticShader = enabled; }

  /** Clean teardown of organ physics, weapon controllers, character, scene, and engine */
  dispose(): void {
    this.domListeners.abort();
    this.engine.stopRenderLoop();
    this.killCam.dispose();
    this.traumaRegistry.resetAll();
    this.organManager.dispose();
    this.livingAnatomy?.dispose();
    this.livingAnatomy = null;
    this.organPhysics?.dispose();
    this.organPhysics = null;
    this.organVitality?.dispose();
    this.organVitality = null;
    this.stabController?.dispose();
    this.stabController = null;
    this.slashController?.dispose();
    this.slashController = null;
    this.weaponModels?.dispose();
    this.weaponModels = null;
    this.orificeBleeding?.dispose();
    this.orificeBleeding = null;
    this.dismembermentController?.dispose();
    this.dismembermentController = null;
    this.visceralPhysics?.dispose();
    this.visceralPhysics = null;
    this.envBloodUnsub?.();
    this.envBloodUnsub = null;
    this.bloodSystem?.dispose();
    this.bloodSystem = null;
    this.impactRecoil.dispose();
    this.viscoelasticCut.dispose();
    this.character?.dispose();
    this.character = null;
    this.stabImpulseMap.clear();
    this.ballistics?.dispose();
    this.ballistics = null;
    this.environmentManager.dispose();
    this.scene.dispose();
    this.engine.dispose();
  }

  getOrganBoundsReport(): {
    characterBounds: { min: number[]; max: number[]; size: number[] } | null;
    organRootTransform: CalibrationConfig['organRoot'];
    organs: OrganBoundEntry[];
  } {
    const round = (n: number) => Math.round(n * 10000) / 10000;
    const organs: OrganBoundEntry[] = [];

    if (this.organsRig) {
      this.organsRig.organRoot.computeWorldMatrix(true);
      for (const [id, meshes] of Object.entries(this.organsRig.organMeshes)) {
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (const m of meshes) {
          m.computeWorldMatrix(true);
          m.refreshBoundingInfo(false, false);
          const bb = m.getBoundingInfo().boundingBox;
          minX = Math.min(minX, bb.minimumWorld.x);
          minY = Math.min(minY, bb.minimumWorld.y);
          minZ = Math.min(minZ, bb.minimumWorld.z);
          maxX = Math.max(maxX, bb.maximumWorld.x);
          maxY = Math.max(maxY, bb.maximumWorld.y);
          maxZ = Math.max(maxZ, bb.maximumWorld.z);
        }
        if (Number.isFinite(minX)) {
          organs.push({
            organId: id as OrganId,
            min: [round(minX), round(minY), round(minZ)],
            max: [round(maxX), round(maxY), round(maxZ)],
            center: [
              round((minX + maxX) * 0.5),
              round((minY + maxY) * 0.5),
              round((minZ + maxZ) * 0.5),
            ],
            size: [round(maxX - minX), round(maxY - minY), round(maxZ - minZ)],
          });
        }
      }
    }

    const cb = this.character?.worldBounds;
    return {
      characterBounds: cb
        ? {
            min: [round(cb.min.x), round(cb.min.y), round(cb.min.z)],
            max: [round(cb.max.x), round(cb.max.y), round(cb.max.z)],
            size: [round(cb.size.x), round(cb.size.y), round(cb.size.z)],
          }
        : null,
      organRootTransform: this.calibration.organRoot,
      organs,
    };
  }
}
