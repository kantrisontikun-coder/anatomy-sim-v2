import {
  AbstractMesh,
  Color3,
  Matrix,
  Mesh,
  MeshBuilder,
  Observer,
  PickingInfo,
  type Ray,
  Quaternion,
  Scene,
  StandardMaterial,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import { meleeAudioEngine } from '../meleeAudioEngine';
import {
  alignNodeToBladeBasis,
  buildBladeAssembly,
  type BuiltBladeAssembly,
  buildWoundChannelMesh,
  createWoundDecalMesh,
  disposeStabMeshSafely,
} from './bladeBuilder';
import { type BladePresetId, getBladePreset } from './bladePresets';
import type { BloodSimulationSystem } from './bloodSystem';
import type { BuiltOrgansRig } from './organBuilder';
import {
  type BladeBasis,
  buildBladeBasis,
  CM_TO_WORLD,
  isFiniteVector3,
  isOuterBodySkinMesh,
  simulateStab,
  type StabSimulationResult,
  type StabTraumaReport,
} from './stabEngine';
import { multiPickFlesh } from './meshClassifier';
import { pickOuterBodySurface } from './bodySurfacePick';
import {
  computeOuterShellAlpha,
  isSkinDecalTarget,
  STAB_DECAL_ALPHA_INDEX,
  StabDecalLayerSet,
  type StabDecalSideInput,
} from './stabDecalLayers';
import type { ReplayScrubberState, SlowMoSpeed } from '../types';
import { computeStabBleedSeverity } from './stabHemodynamics';
import { buildStabKillCamTargets, type KillCamWoundTarget, type StabWoundSample } from './killCamTargets';
import {
  createStabReplayPhases,
  getMeleePhaseLabel,
  MELEE_REPLAY_DURATIONS_SEC,
  type StabReplaySnapshot,
} from './meleeReplayTypes';
import type { CommittedOrganDamage, TraumaRegistry } from './traumaRegistry';
import type { StabKatanaPose } from './weaponModelController';
export type { StabKatanaPose };

export type StabAimDirectionMode = 'camera' | 'normal';

export interface StabAimTarget {
  readonly entryPoint: Vector3;
  readonly surfaceNormal: Vector3;
  readonly thrustDir: Vector3;
  readonly cameraDirection: Vector3;
  readonly pickedMesh: AbstractMesh;
}

export interface StabPunctureEvent {
  readonly woundId: string;
  readonly result: StabSimulationResult;
  readonly isEmbedded: boolean;
  readonly zOffsetSlot: number;
}

export interface StabWithdrawStartEvent {
  readonly woundId: string;
  readonly result: StabSimulationResult;
  readonly isImmediate: boolean;
  readonly isLatestReplay: boolean;
}

export interface StabControllerCallbacks {
  readonly onAimChanged?: (hasTarget: boolean) => void;
  readonly onStabPuncture?: (event: StabPunctureEvent) => void;
  readonly onStabExitPuncture?: (event: StabPunctureEvent) => void;
  readonly onStabWithdrawStart?: (event: StabWithdrawStartEvent) => void;
  readonly onStabEmbeddedChanged?: (woundId: string, isEmbedded: boolean) => void;
  readonly onStabCompleted?: (report: StabTraumaReport) => void;
  readonly onAnimationStateChanged?: (isAnimating: boolean) => void;
  readonly onAutoXRayRequest?: () => void;
  readonly onReplayStateChanged?: (state: ReplayScrubberState) => void;
  readonly onLiveProgress?: (progress01: number) => void;
  readonly onKatanaPose?: (pose: StabKatanaPose | null) => void;
  readonly withRestPose?: <T>(fn: () => T) => T;
  /** True while new input must be ignored (e.g. a character model swap is loading) */
  readonly isInputBlocked?: () => boolean;
}

/** Max pointer travel (px) for a mobile/desktop tap to place the stab aim target */
const TAP_DRAG_THRESHOLD_PX = 8;
/** Ghost blade hover distance outside skin (m) */
const GHOST_HOVER_OFFSET_WORLD = 0.022;
/** Blade approach pullback distance before thrust starts (m) */
const THRUST_PULLBACK_WORLD = 0.12;
/** Damped recoil/vibration duration upon cortical bone arrest (s) */
const BONE_RECOIL_DURATION_SEC = 0.06;

/**
 * Exact Physical Guard-Stop Placement Formula:
 * Weapon origin z = 0 is the guard/ricasso; blade spans [0, +bladeLength], handle spans [-handleLength, 0].
 * Hard-clamps `actualEmbedDepth <= bladeLengthWorld` so the guard NEVER passes past entryPoint
 * and the handle NEVER clips inside the body.
 */
function computeHiltPosForEmbedDepth(
  entryPoint: Vector3,
  thrustDir: Vector3,
  bladeLengthWorld: number,
  embedDepthWorld: number
): Vector3 {
  const actualEmbed = Math.min(embedDepthWorld, bladeLengthWorld);
  return entryPoint.subtract(thrustDir.scale(bladeLengthWorld - actualEmbed));
}

/** Blade blood coat opacity from the wound stain target (deeper / bloodier stabs -> fully wet film). */
function bladeCoatIntensity(stainTarget: number): number {
  return Math.max(0.82, Math.min(1, stainTarget));
}

/** Timeline t at which the blade tip reaches the exit wall (> 1 when there is no exit wound). */
function computeStabExitProgress(
  result: StabSimulationResult,
  hasExit: boolean,
  penetrationEndT: number
): number {
  if (!hasExit || !result.isPerforating || result.bodyThicknessCm === null || result.actualDepthCm <= 0) {
    return 1.1;
  }
  const exitFrac = Math.max(0.05, Math.min(1, result.bodyThicknessCm / result.actualDepthCm));
  return 0.25 + (penetrationEndT - 0.25) * exitFrac;
}

/** Independent committed stab wound container owned across mode switches until FIFO eviction or Reset */
class CommittedStabWound {
  public readonly woundId: string;
  public readonly result: StabSimulationResult;
  public readonly rootNode: TransformNode;
  public readonly blade: BuiltBladeAssembly;
  public readonly woundChannel: Mesh | null;
  public readonly entryDecal: Mesh | null;
  public readonly exitDecal: Mesh | null;
  /** Validated perforating exit (skin slit OR rear garment-shell tear): drives the exit timeline */
  public readonly hasExit: boolean;
  /** Skin bruise + soaked clothing stain layers (t-driven, X-Ray synced) */
  public readonly decalLayers: StabDecalLayerSet | null;
  public isEmbedded: boolean;
  /** Strictly idempotent withdrawal latch: once withdrawn, NEVER re-embedded or multiplied twice */
  public withdrawn: boolean;
  private activeObserver: Observer<Scene> | null = null;
  private finalizeFn: (() => void) | null = null;
  private disposed = false;
  private readonly scene: Scene;

  constructor(opts: {
    scene: Scene;
    parentRig: TransformNode | null;
    woundId: string;
    result: StabSimulationResult;
    blade: BuiltBladeAssembly;
    woundChannel: Mesh | null;
    entryDecal: Mesh | null;
    exitDecal: Mesh | null;
    hasExit: boolean;
    decalLayers: StabDecalLayerSet | null;
    isEmbedded: boolean;
    outerShell: { skin: number; cloth: number };
  }) {
    this.scene = opts.scene;
    this.woundId = opts.woundId;
    this.result = opts.result;
    this.blade = opts.blade;
    this.woundChannel = opts.woundChannel;
    this.entryDecal = opts.entryDecal;
    this.exitDecal = opts.exitDecal;
    this.hasExit = opts.hasExit;
    this.decalLayers = opts.decalLayers;
    this.isEmbedded = opts.isEmbedded;
    this.withdrawn = !opts.isEmbedded;

    this.rootNode = new TransformNode(`stab_committed_${opts.woundId}`, opts.scene);
    if (opts.parentRig) {
      this.rootNode.parent = opts.parentRig;
    }
    this.rootNode.computeWorldMatrix(true);

    opts.blade.root.parent = this.rootNode;
    if (opts.woundChannel) opts.woundChannel.parent = this.rootNode;
    if (opts.entryDecal) opts.entryDecal.setParent(this.rootNode);
    if (opts.exitDecal) opts.exitDecal.setParent(this.rootNode);
    opts.decalLayers?.setParent(this.rootNode);
    this.decalLayers?.setOuterOpacity(opts.outerShell.skin, opts.outerShell.cloth);
    this.applyDecalTimeline(0, 1.1, 0.75);
  }

  /**
   * Deterministic decal state for timeline t (slit reveal, bruise growth, cloth soak) times X-Ray shell opacity.
   * Visibility only — decal geometry is never scaled.
   */
  applyDecalTimeline(t: number, exitProgress: number, penetrationEndT: number): void {
    if (this.disposed) return;
    this.decalLayers?.applyTimeline(t, exitProgress, penetrationEndT);
    this.applySlitAlpha();
  }

  /** X-Ray outer-shell opacity sync for every outer decal of this wound */
  setOuterOpacity(skin: number, cloth: number): void {
    if (this.disposed) return;
    this.decalLayers?.setOuterOpacity(skin, cloth);
    this.applySlitAlpha();
  }

  private slitReveal(isExit: boolean): number {
    return this.decalLayers ? this.decalLayers.getSlitReveal(isExit) : 1;
  }

  private applySlitAlpha(): void {
    const skin = this.decalLayers ? this.decalLayers.getSkinAlpha() : 1;
    const pairs: [Mesh | null, boolean][] = [
      [this.entryDecal, false],
      [this.exitDecal, true],
    ];
    for (const [decal, isExit] of pairs) {
      if (!decal || decal.isDisposed()) continue;
      const a = this.slitReveal(isExit) * skin;
      decal.visibility = a;
      decal.isVisible = a > 0.002;
    }
  }

  setActiveAnimation(observer: Observer<Scene> | null, finalizeFn: (() => void) | null): void {
    if (this.activeObserver) {
      this.scene.onBeforeRenderObservable.remove(this.activeObserver);
    }
    this.activeObserver = observer;
    this.finalizeFn = finalizeFn;
  }

  clearActiveAnimation(): void {
    if (this.activeObserver) {
      this.scene.onBeforeRenderObservable.remove(this.activeObserver);
      this.activeObserver = null;
    }
    this.finalizeFn = null;
  }

  finalizeImmediately(): void {
    const fn = this.finalizeFn;
    this.clearActiveAnimation();
    fn?.();
  }

  setXRayVisible(enabled: boolean): void {
    if (this.disposed) return;
    if (this.woundChannel && !this.woundChannel.isDisposed()) {
      this.woundChannel.isVisible = enabled;
      if (this.woundChannel.material instanceof StandardMaterial) {
        this.woundChannel.material.alpha = enabled ? 0.72 : 0.0;
      }
    }
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearActiveAnimation();
    this.blade.dispose();
    disposeStabMeshSafely(this.woundChannel);
    disposeStabMeshSafely(this.entryDecal);
    disposeStabMeshSafely(this.exitDecal);
    this.decalLayers?.dispose();
    if (!this.rootNode.isDisposed()) {
      this.rootNode.dispose(false, false);
    }
  }
}

/**
 * Manages Stab Mode aiming preview (transient) separately from committed stab wounds (persistent).
 * Committed blades, decals, X-Ray channels, and blood persist across mode switches until explicit Reset.
 */
export class StabController {
  private readonly scene: Scene;
  private readonly canvas: HTMLCanvasElement;
  private organsRig: BuiltOrgansRig | null;
  private readonly subjectRig: TransformNode | null;
  private readonly traumaRegistry: TraumaRegistry | null;
  private readonly bloodSystem: BloodSimulationSystem | null;
  private readonly callbacks: StabControllerCallbacks;

  private enabled = false;
  private presetId: BladePresetId = 'katana';
  private thrustForceN = 260;
  private rollAngleDeg = 0;
  private aimDirectionMode: StabAimDirectionMode = 'camera';
  private withdrawAfterImpact = false;

  private isAnimating = false;
  private stabCounter = 0;
  private xrayEnabled = false;
  /** X-Ray outer-shell alpha (skin / clothing) multiplied into every outer stab decal */
  private outerShell = { skin: 1, cloth: 1 };
  private externalKatanaEnabled = true;

  // Transient aim preview only (bullseye ring + dotted trajectory line + shaded preview blade)
  private readonly previewRoot: TransformNode;
  private ghostAssembly: BuiltBladeAssembly | null = null;
  private readonly previewGuideMeshes: Mesh[] = [];
  private readonly previewTrajectoryMeshes: Mesh[] = [];
  private currentAimTarget: StabAimTarget | null = null;

  // Persistent committed stab wounds (never cleared on mode switch or new stab)
  private readonly committedWounds: CommittedStabWound[] = [];
  private latestCommitted: CommittedStabWound | null = null;

  // Pure visual/kinematic slow-motion replay state (never re-runs trauma, blood, or audio)
  private replaySnapshot: StabReplaySnapshot | null = null;
  private replayWound: CommittedStabWound | null = null;
  private replayProgress = 0;
  private replayPlaying = false;
  private replaySpeed: SlowMoSpeed = 'ultra';
  private replayObserver: Observer<Scene> | null = null;
  private readonly replayScratchPos = new Vector3();
  private readonly replayScratchNegWidth = new Vector3();
  private readonly replayScratchRotMat = Matrix.Identity();

  // Mobile Tap vs. Drag & Multi-Touch pointer state
  private readonly activePointers = new Map<number, { x: number; y: number }>();
  private primaryPointerId: number | null = null;
  private pointerDownX = 0;
  private pointerDownY = 0;
  private hadMultiTouch = false;
  private dragExceeded = false;

  private readonly onPointerDownBound: (ev: PointerEvent) => void;
  private readonly onPointerMoveBound: (ev: PointerEvent) => void;
  private readonly onPointerUpBound: (ev: PointerEvent) => void;
  private readonly onPointerCancelBound: (ev: PointerEvent) => void;

  constructor(
    scene: Scene,
    canvas: HTMLCanvasElement,
    organsRig: BuiltOrgansRig | null,
    subjectRig: TransformNode | null,
    callbacks: StabControllerCallbacks = {},
    traumaRegistry: TraumaRegistry | null = null,
    bloodSystem: BloodSimulationSystem | null = null
  ) {
    this.scene = scene;
    this.canvas = canvas;
    this.organsRig = organsRig;
    this.subjectRig = subjectRig;
    this.traumaRegistry = traumaRegistry;
    this.bloodSystem = bloodSystem;
    this.callbacks = callbacks;

    this.previewRoot = new TransformNode('stab_preview_root', scene);
    if (subjectRig) {
      this.previewRoot.parent = subjectRig;
    }

    this.onPointerDownBound = (ev) => this.handlePointerDown(ev);
    this.onPointerMoveBound = (ev) => this.handlePointerMove(ev);
    this.onPointerUpBound = (ev) => this.handlePointerEnd(ev, false);
    this.onPointerCancelBound = (ev) => this.handlePointerEnd(ev, true);

    this.canvas.addEventListener('pointerdown', this.onPointerDownBound);
    window.addEventListener('pointermove', this.onPointerMoveBound);
    window.addEventListener('pointerup', this.onPointerUpBound);
    window.addEventListener('pointercancel', this.onPointerCancelBound);
  }

  private clearTrajectoryOnly(): void {
    for (const m of this.previewTrajectoryMeshes) {
      disposeStabMeshSafely(m);
    }
    this.previewTrajectoryMeshes.length = 0;
  }

  /** Clears ONLY the transient bullseye, trajectory line, and ghost blade; NEVER touches committed wounds */
  clearPreviewOnly(): void {
    if (this.ghostAssembly) {
      this.ghostAssembly.dispose();
      this.ghostAssembly = null;
    }
    for (const m of this.previewGuideMeshes) {
      disposeStabMeshSafely(m);
    }
    this.previewGuideMeshes.length = 0;
    this.clearTrajectoryOnly();
    if (
      !this.isAnimating &&
      !(this.latestCommitted && this.latestCommitted.isEmbedded && !this.latestCommitted.withdrawn)
    ) {
      this.callbacks.onKatanaPose?.(null);
    }
  }

  private resetPointerTracking(): void {
    this.activePointers.clear();
    this.primaryPointerId = null;
    this.hadMultiTouch = false;
    this.dragExceeded = false;
  }

  setExternalKatanaEnabled(enabled: boolean): void {
    this.externalKatanaEnabled = enabled;
    if (enabled) {
      this.ghostAssembly?.setVisible(false);
      for (const w of this.committedWounds) {
        w.blade.setVisible(false);
      }
      if (this.enabled && this.currentAimTarget) {
        this.updateGhostTransform();
      }
    }
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    this.resetPointerTracking();

    if (!enabled) {
      // Finish any active thrust animation immediately so the committed wound persists cleanly
      if (this.isAnimating && this.latestCommitted) {
        this.latestCommitted.finalizeImmediately();
      }
      // Cleanly stop replay, restore blade to committed pose, clear snapshot & reset playback bar
      this.clearReplayState(true);
      // Clear ONLY transient aim target and ghost blade; committed stab wounds & embedded blades PERSIST
      this.currentAimTarget = null;
      this.clearPreviewOnly();
      this.callbacks.onKatanaPose?.(null);
      this.callbacks.onAimChanged?.(false);
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getIsAnimating(): boolean {
    return this.isAnimating;
  }

  hasAimTarget(): boolean {
    return this.currentAimTarget !== null;
  }

  getPresetId(): BladePresetId {
    return this.presetId;
  }

  setPresetId(presetId: BladePresetId): void {
    if (this.presetId === presetId) return;
    this.presetId = presetId;
    if (this.enabled && this.currentAimTarget && !this.isAnimating) {
      this.rebuildGhostPreview();
    }
  }

  getThrustForceN(): number {
    return this.thrustForceN;
  }

  setThrustForceN(forceN: number): void {
    if (!Number.isFinite(forceN)) return;
    this.thrustForceN = Math.max(50, Math.min(600, Math.round(forceN)));
  }

  getRollAngleDeg(): number {
    return this.rollAngleDeg;
  }

  setRollAngleDeg(deg: number): void {
    if (!Number.isFinite(deg)) return;
    this.rollAngleDeg = Math.max(-180, Math.min(180, Math.round(deg)));
    if (this.enabled && this.currentAimTarget && !this.isAnimating) {
      this.updateGhostTransform();
    }
  }

  getAimDirectionMode(): StabAimDirectionMode {
    return this.aimDirectionMode;
  }

  setAimDirectionMode(mode: StabAimDirectionMode): void {
    if (this.aimDirectionMode === mode) return;
    this.aimDirectionMode = mode;
    if (this.currentAimTarget) {
      const nextThrust = this.computeThrustDir(
        this.currentAimTarget.surfaceNormal,
        this.currentAimTarget.cameraDirection,
        mode
      );
      this.currentAimTarget = {
        ...this.currentAimTarget,
        thrustDir: nextThrust,
      };
      if (this.enabled && !this.isAnimating) {
        this.updateGhostTransform();
      }
    }
  }

  isWithdrawMode(): boolean {
    return this.withdrawAfterImpact;
  }

  setWithdrawMode(withdraw: boolean): void {
    this.withdrawAfterImpact = withdraw;
    if (!this.enabled || this.isAnimating || !this.latestCommitted) {
      return;
    }

    if (this.replaySnapshot && (this.replayPlaying || this.replayProgress < 0.999)) {
      this.stopReplayObserver();
      this.replayPlaying = false;
      this.replayProgress = 1;
      if (this.replayWound && !this.replayWound.isDisposed()) {
        this.restoreStabReplayVisuals(this.replaySnapshot, this.replayWound);
      }
      this.emitReplayState();
    }

    const wound = this.latestCommitted;
    // Path B manual withdraw: strictly idempotent — NEVER multiply twice and NEVER re-embed an already-withdrawn blade
    if (withdraw && wound.isEmbedded && !wound.withdrawn) {
      this.animateWithdrawOnly(wound);
    }
  }

  /** Syncs ALL committed stab X-Ray wound channels & preview dotted trajectory line with X-Ray toggle */
  setXRayState(enabled: boolean, opacity?: number): void {
    this.xrayEnabled = enabled;
    this.outerShell = computeOuterShellAlpha(enabled, opacity ?? 1);
    for (const w of this.committedWounds) {
      w.setXRayVisible(enabled);
      w.setOuterOpacity(this.outerShell.skin, this.outerShell.cloth);
    }
    if (this.enabled && this.currentAimTarget && !this.isAnimating) {
      this.updateGhostTransform();
    }
  }

  getLatestReport(): StabTraumaReport | null {
    return this.latestCommitted?.result.report ?? null;
  }

  // --- Pure Visual/Kinematic Slow-Motion Replay & Timeline Scrubbing ---

  getReplayScrubberState(): ReplayScrubberState {
    if (!this.replaySnapshot || !this.replayWound || this.replayWound.isDisposed()) {
      return {
        hasShot: false,
        progress: 0,
        playing: false,
        speed: this.replaySpeed,
        phaseLabelTh: 'พร้อมจำลอง',
      };
    }
    return {
      hasShot: true,
      progress: this.replayProgress,
      playing: this.replayPlaying,
      speed: this.replaySpeed,
      phaseLabelTh: getMeleePhaseLabel(
        this.replaySnapshot.phases,
        this.replayProgress,
        this.replaySnapshot.penetrationEndT
      ),
    };
  }

  /** Kill-Cam replay dt multiplier (speed only; f(t) unchanged) */
  private replayTimeScale = 1;

  setReplayTimeScale(scale: number): void {
    this.replayTimeScale = Number.isFinite(scale) ? Math.max(0.05, Math.min(1, scale)) : 1;
  }

  /**
   * Read-only Kill-Cam targets for every committed stab wound. `liveProgress` is the live thrust t of the
   * latest wound while it is still animating (null when idle).
   */
  getKillCamTargets(liveProgress: number | null): KillCamWoundTarget[] {
    const samples: StabWoundSample[] = [];
    for (const w of this.committedWounds) {
      if (w.isDisposed()) continue;
      const isLive = this.isAnimating && w === this.latestCommitted && liveProgress !== null;
      const isReplay = !isLive && w === this.replayWound && this.replaySnapshot !== null;
      samples.push({
        woundId: w.woundId,
        entry: w.result.entryPoint,
        exit: w.result.exitPoint,
        forward: w.result.basis.forward,
        depthWorld: w.result.actualDepthCm * CM_TO_WORLD,
        t: isLive ? (liveProgress ?? 1) : isReplay ? this.replayProgress : 1,
        playing: isLive || (isReplay && this.replayPlaying),
        penetrationEndT: isReplay && this.replaySnapshot ? this.replaySnapshot.penetrationEndT : 0.75,
      });
    }
    return buildStabKillCamTargets(samples);
  }

  private emitReplayState(): void {
    this.callbacks.onReplayStateChanged?.(this.getReplayScrubberState());
  }

  setReplaySpeed(speed: SlowMoSpeed): void {
    this.replaySpeed = speed;
    this.emitReplayState();
  }

  getReplaySpeed(): SlowMoSpeed {
    return this.replaySpeed;
  }

  setReplayProgress(u01: number): void {
    if (!this.replaySnapshot || !this.replayWound || this.replayWound.isDisposed() || this.isAnimating) {
      return;
    }
    this.stopReplayObserver();
    this.replayPlaying = false;
    this.replayProgress = Math.max(0, Math.min(1, Number.isFinite(u01) ? u01 : 0));
    this.applyStabReplayAtProgress(this.replayProgress);
    this.emitReplayState();
  }

  setReplayPlaying(playing: boolean): void {
    if (!this.replaySnapshot || !this.replayWound || this.replayWound.isDisposed() || this.isAnimating) {
      return;
    }
    if (!playing) {
      this.stopReplayObserver();
      this.replayPlaying = false;
      this.emitReplayState();
      return;
    }
    if (this.replayProgress >= 0.995) {
      this.replayProgress = 0;
      this.applyStabReplayAtProgress(0);
    }
    this.replayPlaying = true;
    this.startReplayObserver();
    this.emitReplayState();
  }

  replayLastStab(): boolean {
    if (!this.replaySnapshot || !this.replayWound || this.replayWound.isDisposed() || this.isAnimating) {
      return false;
    }
    this.stopReplayObserver();
    this.replayProgress = 0;
    this.replayPlaying = true;
    this.applyStabReplayAtProgress(0);
    this.startReplayObserver();
    this.emitReplayState();
    return true;
  }

  private restoreStabReplayVisuals(snap: StabReplaySnapshot, wound: CommittedStabWound): void {
    wound.applyDecalTimeline(1, snap.exitProgress, snap.penetrationEndT);
    const ch = wound.woundChannel;
    if (ch && !ch.isDisposed()) {
      ch.scaling.z = 1;
      ch.isVisible = this.xrayEnabled;
    }
    wound.blade.applyBloodStain(snap.stainTarget, snap.maxDepthRatio);
    this.bloodSystem?.restoreWoundReplayVisuals(snap.woundId);
  }

  clearReplayState(restoreFinalPose: boolean): void {
    this.stopReplayObserver();
    const prevSnap = this.replaySnapshot;
    const prevWound = this.replayWound;
    this.replaySnapshot = null;
    this.replayWound = null;
    this.replayProgress = 0;
    this.replayPlaying = false;

    if (restoreFinalPose && prevSnap && prevWound && !prevWound.isDisposed()) {
      this.restoreStabReplayVisuals(prevSnap, prevWound);
      if (prevWound.isEmbedded && !prevWound.withdrawn) {
        prevWound.blade.setVisible(!this.externalKatanaEnabled);
        this.applyBladeTransformZeroAlloc(
          prevWound.blade.root,
          prevSnap,
          prevSnap.clampedEmbedDepthWorld
        );
        if (this.enabled) {
          this.callbacks.onKatanaPose?.({
            phase: 'embedded',
            entryPoint: prevWound.result.entryPoint,
            basis: prevWound.result.basis,
            embedDepthWorld: prevSnap.clampedEmbedDepthWorld,
            visible: true,
            bloodCoatDepthWorld: prevSnap.clampedEmbedDepthWorld,
            bloodCoatIntensity: bladeCoatIntensity(prevSnap.stainTarget),
          });
        }
      } else {
        // Keep withdrawn blades permanently hidden (never re-embed) while wound/bruise/blood stay visible
        prevWound.blade.setVisible(false);
        this.callbacks.onKatanaPose?.(null);
      }
    }

    this.emitReplayState();
  }

  private stopReplayObserver(): void {
    if (this.replayObserver) {
      this.scene.onBeforeRenderObservable.remove(this.replayObserver);
      this.replayObserver = null;
    }
  }

  private startReplayObserver(): void {
    this.stopReplayObserver();
    this.replayObserver = this.scene.onBeforeRenderObservable.add(() => {
      if (!this.replayPlaying || !this.replaySnapshot || !this.replayWound || this.replayWound.isDisposed()) {
        this.stopReplayObserver();
        this.replayPlaying = false;
        return;
      }
      const dtSec = Math.min(this.scene.getEngine().getDeltaTime() / 1000, 0.05);
      const durSec = MELEE_REPLAY_DURATIONS_SEC[this.replaySpeed];
      this.replayProgress = Math.min(1, this.replayProgress + (dtSec * this.replayTimeScale) / durSec);
      this.applyStabReplayAtProgress(this.replayProgress);
      if (this.replayProgress >= 1) {
        this.replayPlaying = false;
        this.stopReplayObserver();
      }
      this.emitReplayState();
    });
  }

  private recordReplaySnapshot(
    wound: CommittedStabWound,
    bladeLenWorld: number,
    targetVisualEmbedWorld: number,
    stainTarget: number,
    maxDepthRatio: number,
    withdrawInTimeline: boolean
  ): StabReplaySnapshot {
    const basis = wound.result.basis;
    this.replayScratchNegWidth.set(-basis.widthAxis.x, -basis.widthAxis.y, -basis.widthAxis.z);
    Matrix.FromXYZAxesToRef(
      basis.thicknessAxis,
      this.replayScratchNegWidth,
      basis.forward,
      this.replayScratchRotMat
    );
    const orientation = Quaternion.FromRotationMatrix(this.replayScratchRotMat);
    const clampedEmbed = Math.min(targetVisualEmbedWorld, bladeLenWorld);
    const isHiltStopped = clampedEmbed >= bladeLenWorld * 0.95;
    const penetrationEndT = withdrawInTimeline ? 0.70 : 0.75;

    const exitProgress = computeStabExitProgress(wound.result, wound.hasExit, penetrationEndT);

    return {
      kind: 'stab',
      woundId: wound.woundId,
      weaponId: wound.result.preset.id,
      entryPoint: wound.result.entryPoint.clone(),
      forward: basis.forward.clone(),
      orientation,
      bladeLengthWorld: bladeLenWorld,
      clampedEmbedDepthWorld: clampedEmbed,
      approachPullbackWorld: THRUST_PULLBACK_WORLD,
      exitProgress,
      withdrawInTimeline,
      penetrationEndT,
      stainTarget,
      maxDepthRatio,
      latestEntryWound: wound.entryDecal,
      latestExitWound: wound.exitDecal,
      latestBloodMeshes: this.bloodSystem?.getWoundBloodMeshes(wound.woundId) ?? [],
      severed: false,
      phases: createStabReplayPhases(isHiltStopped, wound.result.actualDepthCm, withdrawInTimeline),
    };
  }

  private activateReplaySnapshot(wound: CommittedStabWound, snapshot: StabReplaySnapshot): void {
    this.stopReplayObserver();
    this.replayWound = wound;
    this.replaySnapshot = snapshot;
    this.replayProgress = 1;
    this.replayPlaying = false;
    this.emitReplayState();
  }

  /**
   * Zero-allocation blade transform enforcing strict z = 0 hilt-stop clamp
   * (`actualEmbed <= bladeLengthWorld`, so guard/handle never clips into skin).
   */
  private applyBladeTransformZeroAlloc(
    bladeRoot: TransformNode,
    snap: StabReplaySnapshot,
    embedDepthWorld: number
  ): void {
    const clampedEmbed = Math.min(embedDepthWorld, snap.bladeLengthWorld);
    const offset = snap.bladeLengthWorld - clampedEmbed;
    this.replayScratchPos.set(
      snap.entryPoint.x - snap.forward.x * offset,
      snap.entryPoint.y - snap.forward.y * offset,
      snap.entryPoint.z - snap.forward.z * offset
    );
    bladeRoot.position.copyFrom(this.replayScratchPos);
    if (!bladeRoot.rotationQuaternion) {
      bladeRoot.rotationQuaternion = snap.orientation.clone();
    } else {
      bladeRoot.rotationQuaternion.copyFrom(snap.orientation);
    }
  }

  /**
   * Pure kinematic stab replay driven solely by normalized progress t in [0, 1] (zero allocations):
   * - t < 0.25: Approach before touching skin — hide ONLY latest entry/exit wound, bruise & blood
   * - 0.25 <= t <= penEndT (0.70 withdraw / 0.75 embedded): Drive blade to exact penetration depth,
   *   reveal decals strictly via isVisible + visibility (0 -> 1, NEVER scaling CreateDecal!), and ramp blade bloodstain
   * - t > penEndT: KEEP entry/exit decals, purple bruise & ALL surface blood 100% visible (visibility = 1);
   *   if withdrawInTimeline, smoothly pull blade back out along reverse entry vector and hide cleanly at t >= 0.99
   */
  private applyStabReplayAtProgress(progress01: number): void {
    const snap = this.replaySnapshot;
    const wound = this.replayWound;
    if (!snap || !wound || wound.isDisposed()) return;

    const penEndT = snap.penetrationEndT;
    let embedDepthWorld: number;
    let channelScaleZ: number;
    let showBlade = true;
    // Blade blood coat = maximum penetration reached up to t (clean before contact, stays coated on withdrawal)
    let coatDepthWorld = 0;

    const ch = wound.woundChannel;

    if (progress01 < 0.25) {
      const u = progress01 / 0.25;
      embedDepthWorld = -snap.approachPullbackWorld * (1 - u);
      channelScaleZ = 0.01;
      for (let i = 0; i < snap.latestBloodMeshes.length; i++) {
        const bm = snap.latestBloodMeshes[i];
        if (!bm.isDisposed()) {
          bm.isVisible = false;
          bm.visibility = 0;
        }
      }
      if (ch && !ch.isDisposed()) {
        ch.isVisible = false;
      }
      wound.blade.applyBloodStain(0, 0.1);
    } else if (progress01 <= penEndT) {
      const penSpan = Math.max(0.05, penEndT - 0.25);
      const u = (progress01 - 0.25) / penSpan;
      embedDepthWorld = snap.clampedEmbedDepthWorld * u;
      coatDepthWorld = Math.max(0, embedDepthWorld);
      channelScaleZ = Math.max(0.02, Math.min(1, u));

      if (ch && !ch.isDisposed()) {
        ch.isVisible = this.xrayEnabled;
      }
      wound.blade.applyBloodStain(
        snap.stainTarget * Math.min(1, u * 1.2),
        Math.max(0.12, Math.min(1, u * snap.maxDepthRatio))
      );
    } else {
      channelScaleZ = 1;
      coatDepthWorld = snap.clampedEmbedDepthWorld;
      if (snap.withdrawInTimeline) {
        // Path A / post-withdraw Path B: smoothly withdraw blade along reverse entry vector and hide at t >= 0.99
        const wSpan = Math.max(0.01, 1.0 - penEndT);
        const wU = Math.max(0, Math.min(1, (progress01 - penEndT) / wSpan));
        const eased = wU * wU * (3 - 2 * wU);
        embedDepthWorld =
          snap.clampedEmbedDepthWorld * (1 - eased) - snap.approachPullbackWorld * 1.15 * eased;
        showBlade = progress01 < 0.99;
      } else {
        embedDepthWorld = snap.clampedEmbedDepthWorld;
        showBlade = true;
      }

      if (ch && !ch.isDisposed()) {
        ch.isVisible = this.xrayEnabled;
      }
      wound.blade.applyBloodStain(snap.stainTarget, snap.maxDepthRatio);
    }

    // CRITICAL: decals (slit, bruise, cloth stain) are a pure function of t via alpha/UV — NEVER scaling
    wound.applyDecalTimeline(progress01, snap.exitProgress, penEndT);

    wound.blade.setVisible(!this.externalKatanaEnabled && showBlade);
    this.callbacks.onKatanaPose?.(
      showBlade
        ? {
            phase: 'replay',
            entryPoint: wound.result.entryPoint,
            basis: wound.result.basis,
            embedDepthWorld,
            visible: true,
            bloodCoatDepthWorld: coatDepthWorld,
            bloodCoatIntensity: bladeCoatIntensity(snap.stainTarget),
          }
        : null
    );
    this.bloodSystem?.syncStabReplayProgress(
      snap.woundId,
      progress01,
      snap.exitProgress,
      penEndT,
      snap.withdrawInTimeline
    );
    this.applyBladeTransformZeroAlloc(wound.blade.root, snap, embedDepthWorld);
    if (ch && !ch.isDisposed()) {
      ch.scaling.z = channelScaleZ;
    }
  }

  /** Explicit full session reset (invoked ONLY by user Reset button or character swap) */
  resetSession(): void {
    this.clearReplayState(false);
    this.isAnimating = false;
    this.callbacks.onAnimationStateChanged?.(false);
    this.resetPointerTracking();
    this.currentAimTarget = null;
    this.clearPreviewOnly();
    for (const w of this.committedWounds) {
      w.dispose();
    }
    this.committedWounds.length = 0;
    this.latestCommitted = null;
    this.stabCounter = 0;
    this.callbacks.onKatanaPose?.(null);
    this.callbacks.onAimChanged?.(false);
  }

  private handlePointerDown(ev: PointerEvent): void {
    if (!this.enabled || this.isInputBlocked()) return;
    // Ignore non-primary mouse buttons (e.g. right-click pan or middle-click)
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;

    if (this.activePointers.size === 0) {
      this.primaryPointerId = ev.pointerId;
      this.pointerDownX = ev.clientX;
      this.pointerDownY = ev.clientY;
      this.hadMultiTouch = false;
      this.dragExceeded = false;
    }
    this.activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (this.activePointers.size > 1) {
      this.hadMultiTouch = true;
    }
  }

  private handlePointerMove(ev: PointerEvent): void {
    if (!this.enabled || !this.activePointers.has(ev.pointerId)) return;
    this.activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (this.activePointers.size > 1) {
      this.hadMultiTouch = true;
    }
    if (ev.pointerId === this.primaryPointerId) {
      const movedPx = Math.hypot(ev.clientX - this.pointerDownX, ev.clientY - this.pointerDownY);
      if (movedPx > TAP_DRAG_THRESHOLD_PX) {
        this.dragExceeded = true;
      }
    }
  }

  private handlePointerEnd(ev: PointerEvent, isCancel: boolean): void {
    if (!this.enabled) return;
    const wasActive = this.activePointers.delete(ev.pointerId);
    if (!wasActive) return;

    if (ev.pointerId === this.primaryPointerId) {
      const movedPx = Math.hypot(ev.clientX - this.pointerDownX, ev.clientY - this.pointerDownY);
      if (movedPx > TAP_DRAG_THRESHOLD_PX) {
        this.dragExceeded = true;
      }
    }

    // Still holding another finger (pinch/zoom): NEVER update aim target
    if (this.activePointers.size > 0) {
      this.hadMultiTouch = true;
      return;
    }

    const allowTap =
      !isCancel &&
      !this.hadMultiTouch &&
      !this.dragExceeded &&
      ev.pointerId === this.primaryPointerId &&
      !this.isAnimating;

    this.primaryPointerId = null;
    this.hadMultiTouch = false;
    this.dragExceeded = false;

    if (!allowTap) return;

    this.placeAimAtScreenPoint(ev.clientX, ev.clientY);
  }

  private computeThrustDir(
    surfaceNormal: Vector3,
    cameraDirection: Vector3,
    mode: StabAimDirectionMode
  ): Vector3 {
    if (mode === 'normal') {
      return surfaceNormal.scale(-1).normalize();
    }
    return cameraDirection.clone().normalize();
  }

  private resolveCurrentBasis(): BladeBasis | null {
    if (!this.currentAimTarget) return null;
    const rollRad = (this.rollAngleDeg * Math.PI) / 180;
    return buildBladeBasis(this.currentAimTarget.thrustDir, rollRad);
  }

  /**
   * Strict nearest-skin picking at screen coordinates via sorted `multiPickWithRay`.
   * ONLY moves the transient preview bullseye & ghost blade — NEVER spawns wound decals or blood.
   */
  placeAimAtScreenPoint(clientX: number, clientY: number): boolean {
    if (!this.enabled || this.isAnimating || this.isInputBlocked()) return false;
    const rect = this.canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0 || x > rect.width || y > rect.height) {
      return false;
    }

    const camera = this.scene.activeCamera;
    if (!camera) return false;

    const pickRay = this.scene.createPickingRay(x, y, null, camera, false);
    if (!isFiniteVector3(pickRay.direction) || pickRay.direction.lengthSquared() < 1e-8) {
      return false;
    }

    const rawHits =
      (this.callbacks.withRestPose
        ? this.callbacks.withRestPose(() =>
            multiPickFlesh(this.scene, pickRay, isOuterBodySkinMesh)
          )
        : multiPickFlesh(this.scene, pickRay, isOuterBodySkinMesh)) ?? [];
    const sortedSkinHits = rawHits
      .filter(
        (h): h is PickingInfo =>
          Boolean(
            h &&
              h.hit &&
              h.pickedMesh &&
              isFiniteVector3(h.pickedPoint) &&
              Number.isFinite(h.distance) &&
              h.distance > 0
          )
      )
      .sort((a, b) => a.distance - b.distance);

    let pickInfo: PickingInfo | undefined = sortedSkinHits[0];
    // Garment-shell fallback: some body regions are modelled ONLY as an outer garment/body shell (e.g. Qingxiao
    // chest `UNKNOWN_Up`, no skin underneath). If internal anatomy is hit before any flesh, the first flesh hit is
    // the far (back) wall: enter through the innermost outer shell in front of the organs instead.
    const shellHit = this.callbacks.withRestPose
      ? this.callbacks.withRestPose(() => this.pickGarmentShellEntry(pickRay, pickInfo))
      : this.pickGarmentShellEntry(pickRay, pickInfo);
    if (shellHit) pickInfo = shellHit;
    // Body-layer garment surface (shared with slash arcs): Qingxiao's sock-only legs give no flesh hit at all, and
    // its chest garment sits > 6 cm in front of the ribs, so the stab above entered at the back wall from inside.
    // Only taken when it is clearly in front of (or replaces a missing) entry; skinned characters are unchanged.
    const surfaceHit = this.callbacks.withRestPose
      ? this.callbacks.withRestPose(() => pickOuterBodySurface(this.scene, pickRay, isOuterBodySkinMesh, this.organsRig))
      : pickOuterBodySurface(this.scene, pickRay, isOuterBodySkinMesh, this.organsRig);
    if (surfaceHit && (!pickInfo || surfaceHit.distance < pickInfo.distance - 0.02)) pickInfo = surfaceHit;
    if (!pickInfo || !pickInfo.pickedMesh || !isFiniteVector3(pickInfo.pickedPoint)) {
      return false;
    }

    const cameraDirection = pickRay.direction.clone().normalize();
    const worldNormRaw = pickInfo.getNormal(true);
    const surfaceNormal =
      isFiniteVector3(worldNormRaw) && worldNormRaw.lengthSquared() > 1e-6
        ? worldNormRaw.normalize()
        : cameraDirection.scale(-1).normalize();

    // Ensure outward skin normal always faces toward the picking camera/ray origin
    if (Vector3.Dot(surfaceNormal, cameraDirection) > 0) {
      surfaceNormal.scaleInPlace(-1);
    }

    const thrustDir = this.computeThrustDir(surfaceNormal, cameraDirection, this.aimDirectionMode);

    this.currentAimTarget = {
      entryPoint: pickInfo.pickedPoint.clone(),
      surfaceNormal,
      thrustDir,
      cameraDirection,
      pickedMesh: pickInfo.pickedMesh,
    };

    this.rebuildGhostPreview();
    this.callbacks.onAimChanged?.(true);
    return true;
  }

  /**
   * Returns the innermost outer shell (clothing / mixed / flesh character mesh, no hair) hit in front of the
   * first internal-anatomy hit, ONLY when that anatomy lies in front of the first flesh hit; otherwise null.
   */
  private pickGarmentShellEntry(pickRay: Ray, firstFlesh: PickingInfo | undefined): PickingInfo | null {
    const organSet = new Set<AbstractMesh>();
    if (this.organsRig) {
      for (const list of Object.values(this.organsRig.organMeshes)) {
        for (const m of list) if (m && !m.isDisposed()) organSet.add(m);
      }
    }
    const isAnatomy = (m: AbstractMesh): boolean => {
      if (!m.isEnabled() || m.getTotalVertices() <= 0) return false;
      if (organSet.has(m)) return true;
      const meta = (m.metadata ?? {}) as { isOrgan?: boolean; isSkeleton?: boolean; organId?: string };
      return Boolean(meta.isOrgan || meta.isSkeleton || meta.organId);
    };
    let firstAnatomyDist = Infinity;
    for (const h of this.scene.multiPickWithRay(pickRay, isAnatomy) ?? []) {
      if (h.hit && Number.isFinite(h.distance) && h.distance > 0) firstAnatomyDist = Math.min(firstAnatomyDist, h.distance);
    }
    if (!Number.isFinite(firstAnatomyDist)) return null;
    if (firstFlesh && firstFlesh.distance <= firstAnatomyDist) return null;

    const isShell = (m: AbstractMesh): boolean => {
      if (!m.isEnabled() || !m.isVisible || m.getTotalVertices() <= 0) return false;
      const meta = (m.metadata ?? {}) as {
        isCharacterMesh?: boolean;
        meshClass?: string;
        category?: string;
        userHidden?: boolean;
        isBloodVisual?: boolean;
        isWoundDecal?: boolean;
      };
      if (!meta.isCharacterMesh || meta.userHidden || meta.isBloodVisual || meta.isWoundDecal) return false;
      if (meta.category === 'hair' || /hair|eye/i.test(m.name)) return false;
      return meta.meshClass === 'clothing' || meta.meshClass === 'mixed' || meta.meshClass === 'flesh';
    };
    let best: PickingInfo | null = null;
    for (const h of this.scene.multiPickWithRay(pickRay, isShell) ?? []) {
      if (!h.hit || !h.pickedMesh || !isFiniteVector3(h.pickedPoint) || !(h.distance > 0)) continue;
      if (h.distance >= firstAnatomyDist) continue;
      // Shell must hug the body (<= 6 cm outside the anatomy): skips floating sleeves/ribbons/accessories
      if (firstAnatomyDist - h.distance > 0.06) continue;
      if (!best || h.distance > best.distance) best = h;
    }
    return best;
  }

  private rebuildGhostPreview(): void {
    if (!this.currentAimTarget) return;
    this.clearPreviewOnly();

    const preset = getBladePreset(this.presetId);
    const ghost = buildBladeAssembly(this.scene, preset, true, `stab_ghost_${preset.id}`);
    ghost.root.parent = this.previewRoot;
    if (this.externalKatanaEnabled) {
      ghost.setVisible(false);
    }
    this.ghostAssembly = ghost;

    // Build crisp red/white target bullseye ring aligned flush to the skin surface normal
    const norm = this.currentAimTarget.surfaceNormal.clone().normalize();
    const ringPos = this.currentAimTarget.entryPoint.add(norm.scale(0.0032));
    const refUp = Math.abs(Vector3.Dot(norm, Vector3.Up())) > 0.96 ? Vector3.Right() : Vector3.Up();
    const tanX = Vector3.Cross(refUp, norm).normalize();
    const tanZ = Vector3.Cross(norm, tanX).normalize();
    const ringRotMat = Matrix.Identity();
    // CreateTorus lies in XZ plane with normal along local +Y -> map local Y = surfaceNormal
    Matrix.FromXYZAxesToRef(tanX, norm, tanZ, ringRotMat);
    const ringQuat = Quaternion.FromRotationMatrix(ringRotMat);

    const makeGuideMat = (name: string, r: number, g: number, b: number, alpha: number): StandardMaterial => {
      const m = new StandardMaterial(name, this.scene);
      m.emissiveColor = new Color3(r, g, b);
      m.diffuseColor = new Color3(r, g, b);
      m.disableLighting = true;
      m.alpha = alpha;
      return m;
    };

    const outerRing = MeshBuilder.CreateTorus(
      'stab_bullseye_outer',
      { diameter: 0.034, thickness: 0.0024, tessellation: 24 },
      this.scene
    );
    outerRing.material = makeGuideMat('mat_stab_bullseye_outer', 0.96, 0.14, 0.24, 0.92);
    outerRing.position.copyFrom(ringPos);
    outerRing.rotationQuaternion = ringQuat.clone();
    outerRing.isPickable = false;
    outerRing.metadata = { isStabVisual: true };
    outerRing.renderingGroupId = 1;
    outerRing.parent = this.previewRoot;
    this.previewGuideMeshes.push(outerRing);

    const innerRing = MeshBuilder.CreateTorus(
      'stab_bullseye_inner',
      { diameter: 0.017, thickness: 0.0017, tessellation: 20 },
      this.scene
    );
    innerRing.material = makeGuideMat('mat_stab_bullseye_inner', 1.0, 1.0, 1.0, 0.9);
    innerRing.position.copyFrom(ringPos.add(norm.scale(0.0004)));
    innerRing.rotationQuaternion = ringQuat.clone();
    innerRing.isPickable = false;
    innerRing.metadata = { isStabVisual: true };
    innerRing.renderingGroupId = 1;
    innerRing.parent = this.previewRoot;
    this.previewGuideMeshes.push(innerRing);

    const centerDot = MeshBuilder.CreateSphere(
      'stab_bullseye_dot',
      { diameter: 0.0055, segments: 10 },
      this.scene
    );
    centerDot.material = makeGuideMat('mat_stab_bullseye_dot', 0.98, 0.16, 0.26, 0.96);
    centerDot.position.copyFrom(ringPos.add(norm.scale(0.0008)));
    centerDot.isPickable = false;
    centerDot.metadata = { isStabVisual: true };
    centerDot.renderingGroupId = 1;
    centerDot.parent = this.previewRoot;
    this.previewGuideMeshes.push(centerDot);

    this.updateGhostTransform();
  }

  private rebuildDottedTrajectory(basis: BladeBasis, bladeLengthWorld: number): void {
    this.clearTrajectoryOnly();
    if (!this.currentAimTarget) return;

    // Subtle dotted trajectory line: shows short entry axis outside & full entry-to-reach path inside in X-Ray
    const entry = this.currentAimTarget.entryPoint;
    const maxLen = this.xrayEnabled ? Math.min(bladeLengthWorld, 0.36) : Math.min(bladeLengthWorld, 0.22);
    const stepWorld = 0.022;
    const count = Math.max(4, Math.min(16, Math.floor(maxLen / stepWorld)));

    for (let i = 1; i <= count; i++) {
      const d = i * stepWorld;
      const isEven = i % 2 === 0;
      const dot = MeshBuilder.CreateSphere(
        `stab_traj_dot_${i}`,
        { diameter: this.xrayEnabled ? 0.0044 : 0.0036, segments: 6 },
        this.scene
      );
      const mat = new StandardMaterial(`mat_stab_traj_${i}`, this.scene);
      const col = isEven ? new Color3(1.0, 0.94, 0.94) : new Color3(0.96, 0.18, 0.28);
      mat.emissiveColor = col;
      mat.diffuseColor = col.clone();
      mat.disableLighting = true;
      mat.alpha = this.xrayEnabled ? 0.85 : 0.45;
      dot.material = mat;
      dot.position.copyFrom(entry.add(basis.forward.scale(d)));
      dot.isPickable = false;
      dot.metadata = { isStabVisual: true };
      dot.renderingGroupId = 1;
      dot.parent = this.previewRoot;
      this.previewTrajectoryMeshes.push(dot);
    }
  }

  private updateGhostTransform(): void {
    if (!this.currentAimTarget || !this.ghostAssembly) return;
    const basis = this.resolveCurrentBasis();
    if (!basis) return;

    const preset = getBladePreset(this.presetId);
    const bladeLenWorld = preset.bladeLengthCm * CM_TO_WORLD;
    // Tip hovers cleanly GHOST_HOVER_OFFSET_WORLD outside skin -> hilt sits at entryPoint - forward * (bladeLen + hover)
    const hoverHiltPos = computeHiltPosForEmbedDepth(
      this.currentAimTarget.entryPoint,
      basis.forward,
      bladeLenWorld,
      -GHOST_HOVER_OFFSET_WORLD
    );
    alignNodeToBladeBasis(this.ghostAssembly.root, hoverHiltPos, basis);
    this.rebuildDottedTrajectory(basis, bladeLenWorld);
    if (this.externalKatanaEnabled) {
      this.callbacks.onKatanaPose?.({
        phase: 'aim',
        entryPoint: this.currentAimTarget.entryPoint,
        basis,
        embedDepthWorld: -GHOST_HOVER_OFFSET_WORLD,
        visible: true,
      });
    }
  }

  private isValidatedExitWound(result: StabSimulationResult): boolean {
    if (
      !result.isPerforating ||
      result.bodyThicknessCm === null ||
      result.actualDepthCm < result.bodyThicknessCm ||
      !result.exitPoint ||
      !result.exitNormal ||
      !result.exitMesh
    ) {
      return false;
    }
    const forwardDist = Vector3.Dot(
      result.exitPoint.subtract(result.entryPoint),
      result.basis.forward
    );
    return Number.isFinite(forwardDist) && forwardDist > 0.02;
  }

  /**
   * Executes a full forensic stab simulation and commits it as an independent persistent wound
   * without disposing any previous stab, slash, or gunshot wounds.
   * Uses the exact validated `currentAimTarget` and immediately clears it so stale coordinates can never fire.
   */
  executeStab(): StabTraumaReport | null {
    if (!this.enabled || this.isAnimating || !this.currentAimTarget || this.isInputBlocked()) {
      return null;
    }

    const aim = this.currentAimTarget;
    if (
      aim.pickedMesh.isDisposed() ||
      !isFiniteVector3(aim.entryPoint) ||
      !isFiniteVector3(aim.surfaceNormal) ||
      !isFiniteVector3(aim.thrustDir)
    ) {
      this.currentAimTarget = null;
      this.clearPreviewOnly();
      this.callbacks.onAimChanged?.(false);
      return null;
    }

    const rollRad = (this.rollAngleDeg * Math.PI) / 180;
    const preset = getBladePreset(this.presetId);

    const runAtRest = <T>(fn: () => T): T =>
      this.callbacks.withRestPose ? this.callbacks.withRestPose(fn) : fn();

    const previewStabNum = this.stabCounter + 1;
    const result = runAtRest(() =>
      simulateStab({
        scene: this.scene,
        organsRig: this.organsRig,
        entryPoint: aim.entryPoint.clone(),
        entryNormal: aim.surfaceNormal.clone(),
        entryMesh: aim.pickedMesh,
        direction: aim.thrustDir.clone(),
        rollAngleRad: rollRad,
        thrustForceN: this.thrustForceN,
        preset,
        stabNumber: previewStabNum,
      })
    );

    // Strict entry coordinate assertion: NEVER spawn an entry wound at an unrelated or drifted coordinate (> 0.5 cm)
    if (!result || Vector3.Distance(result.entryPoint, aim.entryPoint) > 0.005) {
      return null;
    }

    // Stop any previous slow-mo replay & restore previous blade before executing a new stab
    this.clearReplayState(true);

    // Consume currentAimTarget immediately so Execute disables until user taps a fresh validated skin point
    this.currentAimTarget = null;
    this.clearPreviewOnly();
    this.callbacks.onAimChanged?.(false);

    const slot = this.traumaRegistry?.allocateSlot('stab') ?? {
      sequenceNumber: previewStabNum,
      modeWoundNumber: previewStabNum,
      zOffset: -2.0 - (this.stabCounter % 30) * 0.18,
      normalLiftSlot: this.stabCounter % 30,
    };
    this.stabCounter = slot.modeWoundNumber;
    const woundId = `stab_${slot.sequenceNumber}`;

    this.isAnimating = true;
    this.callbacks.onAnimationStateChanged?.(true);

    // Path A (withdrawAfterImpact === true): immediately mark withdrawn -> 2.0x hemorrhage from start!
    // Path B (withdrawAfterImpact === false): stay embedded -> 1.0x hemorrhage until manual withdraw!
    const immediateWithdraw = this.withdrawAfterImpact;

    // Build blade, wound channel, CreateDecal meshes & parent to subjectRig strictly at exact restPose
    const committed = runAtRest(() => {
      // Build active solid 3D blade with blood stain overlay support and orient at impact pose
      const builtBlade = buildBladeAssembly(this.scene, preset, false, `stab_active_${slot.sequenceNumber}`);
      alignNodeToBladeBasis(builtBlade.root, result.entryPoint, result.basis);
      builtBlade.root.computeWorldMatrix(true);
      const bladeImpactWorldMatrix = builtBlade.root.getWorldMatrix().clone();
      if (this.externalKatanaEnabled) {
        builtBlade.setVisible(false);
      }

      // Build X-Ray wound channel (revealed progressively during thrust)
      const builtChannel = buildWoundChannelMesh(
        this.scene,
        preset,
        result.entryPoint,
        result.basis,
        result.channelLengthCm,
        this.xrayEnabled,
        `stab_channel_${slot.sequenceNumber}`
      );
      if (builtChannel) {
        builtChannel.scaling.z = 0.01;
      }

      // Determine 3-tier depth cues (bone / organ hit) from actual penetration results
      const hasBoneHit =
        result.boneStop ||
        result.report.penetratedStructures.some(
          (s) => s.organId === 'ribcage' || s.organId === 'spine' || s.tissueClass === 'bone'
        );
      const hasOrganHit = result.report.penetratedStructures.some(
        (s) => s.organId !== null && s.organId !== 'ribcage' && s.organId !== 'spine'
      );

      // Pre-create entry & validated exit decals oriented directly from the blade's ACTUAL world-space +Y
      // Wound slit always goes on the SKIN mesh only (never organs/hair/eyes/cloth/weapon/VFX)
      const builtEntryDecal = !isSkinDecalTarget(result.entryMesh) ? null : createWoundDecalMesh({
        scene: this.scene,
        sourceMesh: result.entryMesh,
        position: result.entryPoint,
        worldNormal: result.entryNormal,
        basis: result.basis,
        bladeWorldMatrix: bladeImpactWorldMatrix,
        slitWidthCm: result.report.entrySlitWidthCm,
        depthCm: result.actualDepthCm,
        hasBoneHit,
        hasOrganHit,
        edgeType: preset.edgeType,
        bladeThicknessCm: preset.thicknessCm,
        hiltBruise: result.hiltBruise,
        isExit: false,
        name: `stab_decal_entry_${slot.sequenceNumber}`,
        zOffset: slot.zOffset,
      });
      if (builtEntryDecal) {
        builtEntryDecal.isVisible = false;
        builtEntryDecal.visibility = 0;
        builtEntryDecal.alphaIndex = STAB_DECAL_ALPHA_INDEX.woundSlit;
      }

      let builtExitDecal: Mesh | null = null;
      if (
        this.isValidatedExitWound(result) &&
        result.exitPoint &&
        result.exitNormal &&
        isSkinDecalTarget(result.exitMesh)
      ) {
        builtExitDecal = createWoundDecalMesh({
          scene: this.scene,
          sourceMesh: result.exitMesh,
          position: result.exitPoint,
          worldNormal: result.exitNormal,
          basis: result.basis,
          bladeWorldMatrix: bladeImpactWorldMatrix,
          slitWidthCm: result.report.exitSlitWidthCm ?? result.report.entrySlitWidthCm * 0.75,
          depthCm: result.actualDepthCm,
          hasBoneHit,
          hasOrganHit,
          edgeType: preset.edgeType,
          bladeThicknessCm: preset.thicknessCm,
          hiltBruise: false,
          isExit: true,
          name: `stab_decal_exit_${slot.sequenceNumber}`,
          zOffset: slot.zOffset,
        });
        if (builtExitDecal) {
          builtExitDecal.isVisible = false;
          builtExitDecal.visibility = 0;
          builtExitDecal.alphaIndex = STAB_DECAL_ALPHA_INDEX.woundSlit;
        }
      }

      // Skin-only bruise + soaked stain on every clothing layer the stab line crosses (entry & exit)
      const decalSides: StabDecalSideInput[] = [
        {
          skinMesh: result.entryMesh,
          point: result.entryPoint,
          normal: result.entryNormal,
          slitWidthCm: result.report.entrySlitWidthCm,
          isExit: false,
        },
      ];
      // Every validated perforating exit gets its outer layers, also when the rear surface is a garment shell
      // (no skin slit there): matching outward-facing fabric tear + cloth soak + rear streams
      if (this.isValidatedExitWound(result) && result.exitPoint && result.exitNormal) {
        decalSides.push({
          skinMesh: result.exitMesh,
          point: result.exitPoint,
          normal: result.exitNormal,
          slitWidthCm: result.report.exitSlitWidthCm ?? result.report.entrySlitWidthCm * 0.75,
          isExit: true,
        });
      }
      const builtLayers = new StabDecalLayerSet({
        scene: this.scene,
        namePrefix: `stab_layers_${slot.sequenceNumber}`,
        basis: result.basis,
        bladeWorldMatrix: bladeImpactWorldMatrix,
        forward: result.basis.forward,
        heavyBruise: result.hiltBruise || result.actualDepthCm >= 6,
        seed: slot.sequenceNumber * 1.618,
        // Same organ / vessel severity as the hemodynamics release: drives cloth soak size, streams & splatter
        severity: computeStabBleedSeverity(
          result.report.penetratedStructures
            .filter((ps) => !ps.isBoneStopImpact && ps.organId)
            .map((ps) => ps.organId!),
          result.report.isArterialHit,
          result.actualDepthCm
        ),
        sides: decalSides,
      });

      return new CommittedStabWound({
        scene: this.scene,
        parentRig: this.subjectRig,
        woundId,
        result,
        blade: builtBlade,
        woundChannel: builtChannel,
        entryDecal: builtEntryDecal,
        exitDecal: builtExitDecal,
        hasExit: this.isValidatedExitWound(result),
        decalLayers: builtLayers,
        isEmbedded: !immediateWithdraw,
        outerShell: this.outerShell,
      });
    });
    this.committedWounds.push(committed);
    this.latestCommitted = committed;

    // Register into unified TraumaRegistry (up to 30-wound FIFO cap)
    const damagedOrgans: CommittedOrganDamage[] = [];
    const organKeySet = new Set<string>();
    const vesselSet = new Set<string>();
    const boneSet = new Set<string>();
    const boneMarks: ('score' | 'kerf' | 'fracture' | 'perforation')[] = [];

    for (const s of result.report.penetratedStructures) {
      if (s.organId) {
        damagedOrgans.push({
          organId: s.organId,
          hitType: s.isBoneStopImpact ? 'shockwave' : 'direct',
        });
      }
      const lowerName = s.name.toLowerCase();
      const lowerMesh = s.meshName.toLowerCase();
      if (s.organId === 'lungs' || s.tissueClass === 'lung') {
        if (lowerName.includes('left') || lowerMesh.includes('left')) organKeySet.add('lung_left');
        else if (lowerName.includes('right') || lowerMesh.includes('right')) organKeySet.add('lung_right');
        else organKeySet.add(result.entryPoint.x >= 0 ? 'lung_right' : 'lung_left');
      } else if (s.organId === 'aorta' || s.tissueClass === 'vessel') {
        vesselSet.add(s.organId ?? 'aorta');
      } else if (s.organId === 'ribcage' || s.organId === 'spine' || s.tissueClass === 'bone') {
        const boneKey =
          s.organId ??
          (lowerMesh.includes('spine')
            ? 'spine'
            : lowerMesh.includes('sternum')
              ? 'sternum'
              : lowerMesh.includes('skull')
                ? 'skull'
                : 'ribcage');
        boneSet.add(boneKey);
      } else if (s.organId) {
        organKeySet.add(s.organId);
      }
    }
    if (result.boneStop) {
      boneMarks.push('score');
      if (boneSet.size === 0) boneSet.add('ribcage');
    }

    const entryY = result.entryPoint.y;
    const entryZone =
      entryY >= 1.4
        ? 'head'
        : entryY >= 1.28
          ? 'neck'
          : entryY >= 1.05
            ? 'thorax'
            : entryY >= 0.82
              ? 'abdomen'
              : entryY >= 0.72
                ? 'pelvis'
                : 'limb';

    this.traumaRegistry?.registerWound({
      id: woundId,
      sequenceNumber: slot.sequenceNumber,
      mode: 'stab',
      modeWoundNumber: this.stabCounter,
      timestampIso: result.report.timestampIso,
      labelTh: `แผลแทง #${this.stabCounter}`,
      weaponNameTh: preset.nameTh,
      zOffset: slot.zOffset,
      normalLiftSlot: slot.normalLiftSlot,
      damagedOrgans,
      isArterial: result.report.isArterialHit,
      summaryTh: `${preset.shortNameTh} ลึก ${result.actualDepthCm.toFixed(1)} ซม.`,
      depthCm: result.actualDepthCm,
      lengthCm: result.report.entrySlitWidthCm,
      isPerforating: result.isPerforating,
      isEmbedded: !immediateWithdraw,
      withdrawn: immediateWithdraw,
      entryZone,
      damagedOrganKeys: Array.from(organKeySet),
      damagedVessels: Array.from(vesselSet),
      damagedBones: Array.from(boneSet),
      boneTraumaMarks: boneMarks,
      disposeVisuals: () => {
        if (this.replayWound === committed) {
          this.clearReplayState(false);
        }
        const idx = this.committedWounds.indexOf(committed);
        if (idx >= 0) this.committedWounds.splice(idx, 1);
        if (this.latestCommitted === committed) {
          this.latestCommitted =
            this.committedWounds.length > 0
              ? this.committedWounds[this.committedWounds.length - 1]
              : null;
        }
        committed.dispose();
        this.bloodSystem?.removeWoundBlood(woundId);
      },
      setXRayVisible: (enabled) => committed.setXRayVisible(enabled),
    });

    this.callbacks.onAutoXRayRequest?.();
    this.startThrustAnimation(committed, slot.normalLiftSlot, immediateWithdraw);
    return result.report;
  }

  private startThrustAnimation(
    wound: CommittedStabWound,
    zOffsetSlot: number,
    immediateWithdraw: boolean
  ): void {
    const result = wound.result;
    const blade = wound.blade;
    const channel = wound.woundChannel;

    const bladeLenCm = Math.max(1, result.preset.bladeLengthCm);
    const bladeLenWorld = bladeLenCm * CM_TO_WORLD;
    // Visual blade embed is strictly clamped <= bladeLength so guard/handle never clips inside the body
    const targetVisualEmbedWorld = Math.min(result.visualEmbedDepthCm, bladeLenCm) * CM_TO_WORLD;
    const targetInternalReachWorld = result.actualDepthCm * CM_TO_WORLD;
    const channelLenWorld = Math.max(0.004, result.channelLengthCm * CM_TO_WORLD);
    const bodyThickWorld =
      result.bodyThicknessCm !== null ? result.bodyThicknessCm * CM_TO_WORLD : Infinity;
    const maxDepthRatio = Math.max(0.14, Math.min(1, result.visualEmbedDepthCm / bladeLenCm));
    const stainTarget = Math.min(1, 0.58 + (result.actualDepthCm / 12) * 0.42);

    const approachDuration = 0.16;
    const thrustDuration = Math.max(0.32, Math.min(0.75, 0.24 + result.actualDepthCm * 0.015));
    const recoilDuration = result.boneStop ? BONE_RECOIL_DURATION_SEC : 0;
    const holdBeforeWithdraw = immediateWithdraw ? 0.18 : 0;
    const withdrawDuration = immediateWithdraw ? 0.38 : 0;
    const penEndT = immediateWithdraw ? 0.7 : 0.75;
    const liveExitProgress = computeStabExitProgress(result, wound.hasExit, penEndT);
    // Live thrust drives decals through the SAME pure f(t) as replay scrubbing
    const emitLive = (t: number) => {
      wound.applyDecalTimeline(t, liveExitProgress, penEndT);
      // 3-phase stab hemodynamics (seep -> tamponade trickle -> withdrawal release) = same f(t) as replay
      this.bloodSystem?.syncStabLiveProgress(wound.woundId, t, immediateWithdraw, liveExitProgress, penEndT);
      this.callbacks.onLiveProgress?.(t);
    };

    let elapsed = 0;
    let entryShown = false;
    let punctureEmitted = false;
    let exitShown = false;
    let exitPunctureEmitted = false;
    let organsHighlighted = false;
    let withdrawalTriggered = false;
    let completionEmitted = false;
    let punctureAudioPlayed = false;
    let arterialAudioPlayed = false;
    let withdrawAudioPlayed = false;
    let recordedSnapshot: StabReplaySnapshot | null = null;
    // Live thrust is monotonic in t, so the running max equals the replay's analytic max-penetration coat
    let liveCoatDepthWorld = 0;

    const placeAtEmbedDepth = (
      embedDepthWorld: number,
      lateralJitterWorld = 0,
      phase: StabKatanaPose['phase'] = 'thrust'
    ) => {
      const hiltPos = computeHiltPosForEmbedDepth(
        result.entryPoint,
        result.basis.forward,
        bladeLenWorld,
        embedDepthWorld
      ).add(result.basis.thicknessAxis.scale(lateralJitterWorld));
      alignNodeToBladeBasis(blade.root, hiltPos, result.basis);
      liveCoatDepthWorld = Math.max(liveCoatDepthWorld, Math.min(embedDepthWorld, targetVisualEmbedWorld));
      if (this.externalKatanaEnabled) {
        this.callbacks.onKatanaPose?.({
          phase,
          entryPoint: result.entryPoint,
          basis: result.basis,
          embedDepthWorld,
          lateralJitterWorld,
          visible: true,
          bloodCoatDepthWorld: liveCoatDepthWorld,
          bloodCoatIntensity: bladeCoatIntensity(stainTarget),
        });
      }
    };

    const emitPunctureOnce = (withAudio: boolean) => {
      if (withAudio && !punctureAudioPlayed) {
        punctureAudioPlayed = true;
        meleeAudioEngine.playStabPuncture(result.preset.id, result.actualDepthCm, result.boneStop);
      }
      if (punctureEmitted) return;
      punctureEmitted = true;
      this.callbacks.onStabPuncture?.({
        woundId: wound.woundId,
        result,
        isEmbedded: !immediateWithdraw,
        zOffsetSlot,
      });
      recordedSnapshot = this.recordReplaySnapshot(
        wound,
        bladeLenWorld,
        targetVisualEmbedWorld,
        stainTarget,
        maxDepthRatio,
        immediateWithdraw
      );
    };

    const emitExitPunctureOnce = () => {
      if (exitPunctureEmitted || !this.isValidatedExitWound(result)) return;
      exitPunctureEmitted = true;
      this.callbacks.onStabExitPuncture?.({
        woundId: wound.woundId,
        result,
        isEmbedded: wound.isEmbedded,
        zOffsetSlot,
      });
      if (recordedSnapshot) {
        recordedSnapshot.latestBloodMeshes = this.bloodSystem?.getWoundBloodMeshes(wound.woundId) ?? [];
      }
    };

    const triggerWithdrawalAudioOnce = (withAudio: boolean) => {
      if (withAudio && !withdrawAudioPlayed) {
        withdrawAudioPlayed = true;
        meleeAudioEngine.playBladeWithdraw(result.actualDepthCm);
        if (result.report.isArterialHit) {
          meleeAudioEngine.playArterialSpurt(0.88);
        }
      }
      if (withdrawalTriggered) return;
      withdrawalTriggered = true;
      wound.isEmbedded = false;
      wound.withdrawn = true;
      this.callbacks.onStabWithdrawStart?.({
        woundId: wound.woundId,
        result,
        isImmediate: true,
        isLatestReplay: true,
      });
    };

    const finalize = () => {
      entryShown = true;
      emitPunctureOnce(false);
      if (!exitShown && result.isPerforating) {
        exitShown = true;
        emitExitPunctureOnce();
      }
      if (channel && !channel.isDisposed()) {
        channel.scaling.z = 1;
        channel.isVisible = this.xrayEnabled;
      }
      blade.applyBloodStain(stainTarget, maxDepthRatio);
      if (!organsHighlighted) {
        organsHighlighted = true;
        this.syncOrganHighlights(result);
      }
      if (immediateWithdraw) {
        triggerWithdrawalAudioOnce(false);
        // Hide withdrawn blade cleanly at t >= 0.99, leaving gaping wound, bruise & ×2 blood permanently visible
        blade.setVisible(false);
        this.callbacks.onKatanaPose?.(null);
      } else {
        blade.setVisible(!this.externalKatanaEnabled);
        placeAtEmbedDepth(targetVisualEmbedWorld, 0, 'embedded');
      }
      emitLive(1);
      wound.clearActiveAnimation();
      this.isAnimating = false;
      this.callbacks.onAnimationStateChanged?.(false);
      if (this.enabled && recordedSnapshot && !wound.isDisposed()) {
        recordedSnapshot.latestBloodMeshes = this.bloodSystem?.getWoundBloodMeshes(wound.woundId) ?? [];
        this.activateReplaySnapshot(wound, recordedSnapshot);
      }
      if (!completionEmitted) {
        completionEmitted = true;
        this.callbacks.onStabCompleted?.(result.report);
      }
    };

    placeAtEmbedDepth(-0.04, 0, 'windup');
    emitLive(0);
    meleeAudioEngine.playSwing(result.preset.id, result.report.thrustForceN * 0.72);

    const observer = this.scene.onBeforeRenderObservable.add(() => {
      const dtSec = Math.min(this.scene.getEngine().getDeltaTime() / 1000, 0.05);
      elapsed += dtSec;

      if (elapsed < approachDuration) {
        const t = elapsed / approachDuration;
        let depth: number;
        if (t < 0.38) {
          const w = t / 0.38;
          const easeOut = 1 - (1 - w) * (1 - w);
          depth = -0.04 - 0.13 * easeOut;
        } else {
          const s = (t - 0.38) / 0.62;
          depth = -0.17 * (1 - s * s);
        }
        placeAtEmbedDepth(depth, 0, 'windup');
        emitLive(t * 0.25);
        return;
      }

      const thrustT = elapsed - approachDuration;
      if (thrustT < thrustDuration) {
        const u = thrustT / thrustDuration;
        const eased = 1 - Math.pow(1 - u, 2.6);
        const visualDepth = targetVisualEmbedWorld * eased;
        const internalDepth = targetInternalReachWorld * eased;
        placeAtEmbedDepth(visualDepth, 0, 'thrust');

        if (!entryShown && visualDepth >= 0.002) {
          entryShown = true;
          emitPunctureOnce(true);
        }
        if (visualDepth >= 0.002) {
          const liveDepthRatio = Math.max(0.12, Math.min(1, visualDepth / bladeLenWorld));
          blade.applyBloodStain(stainTarget * Math.min(1, eased * 1.2), liveDepthRatio);
        }
        if (channel && !channel.isDisposed()) {
          channel.isVisible = this.xrayEnabled;
          channel.scaling.z = Math.max(0.02, Math.min(1, internalDepth / channelLenWorld));
        }
        if (!exitShown && result.isPerforating && internalDepth >= bodyThickWorld) {
          exitShown = true;
          emitExitPunctureOnce();
        }
        emitLive(0.25 + u * (penEndT - 0.25));
        return;
      }

      if (!entryShown) {
        entryShown = true;
        emitPunctureOnce(true);
      }
      if (!exitShown && result.isPerforating) {
        exitShown = true;
        emitExitPunctureOnce();
      }
      if (channel && !channel.isDisposed()) {
        channel.isVisible = this.xrayEnabled;
        channel.scaling.z = 1;
      }
      blade.applyBloodStain(stainTarget, maxDepthRatio);
      if (!organsHighlighted) {
        organsHighlighted = true;
        this.syncOrganHighlights(result);
        if (result.report.isArterialHit && !arterialAudioPlayed) {
          arterialAudioPlayed = true;
          meleeAudioEngine.playArterialSpurt(0.55);
        }
      }

      // Phase 3: Instant halt + 60 ms damped recoil/vibration on cortical bone arrest
      const recoilT = thrustT - thrustDuration;
      if (recoilDuration > 0 && recoilT < recoilDuration) {
        const decay = Math.exp(-recoilT / 0.022);
        const bounceBack = -0.0045 * decay * Math.sin((recoilT / recoilDuration) * Math.PI * 2.5);
        const lateralVib = 0.0018 * decay * Math.sin(recoilT * 310);
        placeAtEmbedDepth(Math.max(0, targetVisualEmbedWorld + bounceBack), lateralVib, 'thrust');
        emitLive(penEndT);
        return;
      }

      // Phase 4: Path A immediate withdrawal smoothly along reverse entry vector
      const postT = recoilT - recoilDuration;
      if (immediateWithdraw) {
        if (postT < holdBeforeWithdraw) {
          placeAtEmbedDepth(targetVisualEmbedWorld, 0, 'embedded');
          emitLive(penEndT);
          return;
        }
        triggerWithdrawalAudioOnce(true);
        const wT = postT - holdBeforeWithdraw;
        if (wT < withdrawDuration) {
          const u = wT / withdrawDuration;
          const eased = u * u * (3 - 2 * u);
          const depth = targetVisualEmbedWorld * (1 - eased) - THRUST_PULLBACK_WORLD * 1.15 * eased;
          placeAtEmbedDepth(depth, 0, 'withdraw');
          emitLive(penEndT + u * (1.0 - penEndT));
          return;
        }
      }

      finalize();
    });

    wound.setActiveAnimation(observer, finalize);
  }

  private animateWithdrawOnly(wound: CommittedStabWound): void {
    // Strictly idempotent guard: never multiply hemorrhage twice
    if (wound.withdrawn) return;
    wound.withdrawn = true;
    wound.isEmbedded = false;

    this.isAnimating = true;
    this.callbacks.onAnimationStateChanged?.(true);

    // Upgrade hemorrhage 1.0x -> 2.0x, spawn extraction blood burst & refresh ATLS badge + forensic report
    this.callbacks.onStabEmbeddedChanged?.(wound.woundId, false);
    this.callbacks.onStabWithdrawStart?.({
      woundId: wound.woundId,
      result: wound.result,
      isImmediate: false,
      isLatestReplay: this.replayWound === wound,
    });
    meleeAudioEngine.playBladeWithdraw(wound.result.actualDepthCm);
    if (wound.result.report.isArterialHit) {
      meleeAudioEngine.playArterialSpurt(0.88);
    }

    // Update replay snapshot so scrubbing afterward NEVER re-embeds this blade at t = 1.0
    if (this.replaySnapshot && this.replayWound === wound) {
      this.replaySnapshot.withdrawInTimeline = true;
      this.replaySnapshot.penetrationEndT = 0.70;
      const isHiltStopped =
        this.replaySnapshot.clampedEmbedDepthWorld >= this.replaySnapshot.bladeLengthWorld * 0.95;
      this.replaySnapshot.phases = createStabReplayPhases(
        isHiltStopped,
        wound.result.actualDepthCm,
        true
      );
      this.replayProgress = 1;
      this.emitReplayState();
    }

    const bladeLenWorld = wound.result.preset.bladeLengthCm * CM_TO_WORLD;
    const startDepth = Math.min(wound.result.visualEmbedDepthCm, wound.result.preset.bladeLengthCm) * CM_TO_WORLD;
    const duration = 0.38;
    let elapsed = 0;
    const withdrawExitProgress = computeStabExitProgress(wound.result, wound.hasExit, 0.7);
    // Delayed withdrawal: Phase 3 pressure-release droplets only (surface blood keeps its committed extent)
    const syncWithdrawBlood = (t: number) =>
      this.bloodSystem?.syncStabLiveProgress(wound.woundId, t, true, withdrawExitProgress, 0.7, false);

    const finalize = () => {
      // Hide withdrawn blade cleanly (never leaves a floating knife or re-embeds)
      wound.blade.setVisible(false);
      this.callbacks.onKatanaPose?.(null);
      syncWithdrawBlood(1);
      this.callbacks.onLiveProgress?.(1);
      wound.clearActiveAnimation();
      this.isAnimating = false;
      this.callbacks.onAnimationStateChanged?.(false);
    };

    const observer = this.scene.onBeforeRenderObservable.add(() => {
      const dtSec = Math.min(this.scene.getEngine().getDeltaTime() / 1000, 0.05);
      elapsed += dtSec;
      const u = Math.min(1, elapsed / duration);
      const eased = u * u * (3 - 2 * u);
      const depth = startDepth * (1 - eased) - THRUST_PULLBACK_WORLD * 1.15 * eased;
      const hiltPos = computeHiltPosForEmbedDepth(
        wound.result.entryPoint,
        wound.result.basis.forward,
        bladeLenWorld,
        depth
      );
      alignNodeToBladeBasis(wound.blade.root, hiltPos, wound.result.basis);
      if (this.externalKatanaEnabled) {
        this.callbacks.onKatanaPose?.({
          phase: 'withdraw',
          entryPoint: wound.result.entryPoint,
          basis: wound.result.basis,
          embedDepthWorld: depth,
          visible: true,
        });
      }
      syncWithdrawBlood(0.7 + u * 0.3);
      this.callbacks.onLiveProgress?.(0.7 + u * 0.3);

      if (u >= 1) {
        finalize();
      }
    });

    wound.setActiveAnimation(observer, finalize);
  }

  private syncOrganHighlights(result: StabSimulationResult): void {
    if (!this.organsRig) return;
    if (this.traumaRegistry) {
      this.traumaRegistry.syncAllOrganHighlights(this.organsRig);
      return;
    }
    for (const s of result.report.penetratedStructures) {
      if (s.organId) {
        this.organsRig.setOrganDamageState(s.organId, s.isBoneStopImpact ? 'shockwave' : 'direct');
      }
    }
  }

  setOrgansRig(rig: BuiltOrgansRig | null): void {
    this.organsRig = rig;
  }

  private isInputBlocked(): boolean {
    return this.callbacks.isInputBlocked?.() ?? false;
  }

  dispose(): void {
    this.canvas.removeEventListener('pointerdown', this.onPointerDownBound);
    window.removeEventListener('pointermove', this.onPointerMoveBound);
    window.removeEventListener('pointerup', this.onPointerUpBound);
    window.removeEventListener('pointercancel', this.onPointerCancelBound);
    this.resetSession();
    if (!this.previewRoot.isDisposed()) {
      this.previewRoot.dispose(false, false);
    }
  }
}
