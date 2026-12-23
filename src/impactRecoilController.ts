/**
 * impactRecoilController.ts
 * -------------------------
 * Extensible, shared, deterministic Impact Recoil Controller for Firearm, Stab, Slash,
 * Extraction, and future attack modes (Blunt, Blast, Custom).
 *
 * Guarantees:
 * - Single owner of character root (`subjectRig`) flinch/recoil transform.
 * - Pre-allocated 8 impulse slots + pre-allocated scratch Vector3/Quaternion
 *   (ZERO per-frame heap allocations in `evaluate(t)`, `onScrub(t)`, and `update(dt)`).
 * - Pure analytical damped-sine evaluation (`restPose + clampedDelta`, NEVER incremental `+=`)
 *   for 100% deterministic Slow-Mo scrubbing (`0 -> 1 -> 0`) and ZERO cumulative drift
 *   on `t = 0`, `t = 1`, `commitLatestToFinal()`, and `reset()`.
 * - Synchronous `withRestPose(fn)` guard so raycasts, `CreateDecal`, and embedded-knife
 *   placement always evaluate against the exact unshifted rest pose.
 * - Dismemberment guard so post-sever root motion never fights `severedUpperNode` fall physics.
 */

import { Quaternion, TransformNode, Vector3 } from '@babylonjs/core';

export type ImpactStyle =
  | 'bullet'
  | 'stab'
  | 'slash'
  | 'extract'
  | 'blunt'
  | 'blast'
  | 'custom';

export type ImpactClockDomain = 'timeline' | 'realtime';

export interface ImpactPresetConfig {
  /** Default active window in timeline units (or seconds for realtime domain) */
  readonly durationT: number;
  /** Exponential damping coefficient in `exp(-decay * u)` */
  readonly decay: number;
  /** Half-cycle frequency multiplier in `sin(PI * freq * u)` (integer => exact 0 at u=1) */
  readonly frequency: number;
  /** Peak horizontal/directional translation scale (meters at intensity = 1, before curve peak) */
  readonly translateAmp: number;
  /** Subtle vertical compression/tug scale (meters at intensity = 1) */
  readonly verticalAmp: number;
  /** Pitch/roll body lean scale (radians at intensity = 1, before curve peak) */
  readonly tiltAmp: number;
  /** Torso yaw twist scale (radians at intensity = 1, before curve peak) */
  readonly twistAmp: number;
  /** High-frequency lateral micro-shiver amplitude (meters at intensity = 1) */
  readonly shiverAmp: number;
  /** Micro-shiver oscillation cycles across durationT */
  readonly shiverFreq: number;
  /** Minimum twist coupling even for centered hits (e.g., wide slashing cuts) */
  readonly baseTwistBias: number;
}

export interface ImpactTriggerParams {
  readonly style: ImpactStyle;
  /** World-space impulse direction (normalized internally without mutating caller's vector) */
  readonly direction: Vector3;
  /** Normalized intensity multiplier (typically 0.2 .. 1.0, clamped to [0, 1.5]) */
  readonly intensity?: number;
  /** Start time in timeline [0, 1] (or wall-clock seconds if domain === 'realtime') */
  readonly startT: number;
  /** Optional override for impulse active duration */
  readonly durationT?: number;
  /** Optional world-space impact point for height leverage & off-center yaw twist */
  readonly hitPoint?: Vector3 | null;
  /** Optional override for exponential decay rate */
  readonly decay?: number;
  /** Optional override for damped-sine frequency */
  readonly frequency?: number;
  /** Optional amplitude overrides (useful for style === 'custom' or future modes) */
  readonly translateAmp?: number;
  readonly verticalAmp?: number;
  readonly tiltAmp?: number;
  readonly twistAmp?: number;
  readonly shiverAmp?: number;
  readonly shiverFreq?: number;
  /**
   * Evaluation clock domain:
   * - `'timeline'` (default): deterministic normalized scrub timeline `t in [0, 1]`
   * - `'realtime'`: auto-advancing wall-clock seconds via `update(dt)`
   */
  readonly domain?: ImpactClockDomain;
}

export const IMPACT_STYLE_PRESETS: Readonly<Record<ImpactStyle, ImpactPresetConfig>> = {
  // Sharp fast jolt matching existing firearm feel (9mm ~0.35 -> ~1cm, 12G ~1.0 -> ~2.7cm)
  bullet: {
    durationT: 0.52,
    decay: 4.2,
    frequency: 2.0,
    translateAmp: 0.062,
    verticalAmp: -0.004,
    tiltAmp: 0.115,
    twistAmp: 0.028,
    shiverAmp: 0.0048,
    shiverFreq: 14.0,
    baseTwistBias: 0.0,
  },
  // Tight inward puncture jolt + brief blade-entry micro-shiver
  stab: {
    durationT: 0.36,
    decay: 5.0,
    frequency: 2.0,
    translateAmp: 0.036,
    verticalAmp: -0.003,
    tiltAmp: 0.068,
    twistAmp: 0.024,
    shiverAmp: 0.004,
    shiverFreq: 16.0,
    baseTwistBias: 0.0,
  },
  // Crisp lateral displacement + noticeable torso twist along swing vector
  slash: {
    durationT: 0.5,
    decay: 4.0,
    frequency: 2.0,
    translateAmp: 0.044,
    verticalAmp: -0.002,
    tiltAmp: 0.072,
    twistAmp: 0.105,
    shiverAmp: 0.0024,
    shiverFreq: 12.0,
    baseTwistBias: 0.48,
  },
  // Smaller sharp reverse tug along knife pull-out vector
  extract: {
    durationT: 0.26,
    decay: 5.4,
    frequency: 2.0,
    translateAmp: 0.026,
    verticalAmp: 0.0025,
    tiltAmp: 0.048,
    twistAmp: 0.02,
    shiverAmp: 0.0022,
    shiverFreq: 14.0,
    baseTwistBias: 0.0,
  },
  // Heavier knockback + slower settle (ready for future blunt/melee modes)
  blunt: {
    durationT: 0.62,
    decay: 3.1,
    frequency: 2.0,
    translateAmp: 0.074,
    verticalAmp: -0.008,
    tiltAmp: 0.138,
    twistAmp: 0.072,
    shiverAmp: 0.0028,
    shiverFreq: 10.0,
    baseTwistBias: 0.15,
  },
  // Heavy shockwave knockback + slowest settle + high-frequency concussion shiver (future explosives)
  blast: {
    durationT: 0.65,
    decay: 2.8,
    frequency: 2.0,
    translateAmp: 0.084,
    verticalAmp: -0.011,
    tiltAmp: 0.155,
    twistAmp: 0.06,
    shiverAmp: 0.0056,
    shiverFreq: 18.0,
    baseTwistBias: 0.1,
  },
  // Neutral baseline for custom caller-tuned impulses
  custom: {
    durationT: 0.45,
    decay: 4.0,
    frequency: 2.0,
    translateAmp: 0.045,
    verticalAmp: 0.0,
    tiltAmp: 0.08,
    twistAmp: 0.035,
    shiverAmp: 0.0025,
    shiverFreq: 12.0,
    baseTwistBias: 0.0,
  },
};

const MAX_IMPULSE_SLOTS = 8;

// Safety clamps so stacked impulses never lift feet off floor or clip camera/organs
const MAX_OFFSET_XZ = 0.036; // meters (3.6 cm)
const MAX_OFFSET_Y = 0.012; // meters (1.2 cm)
const MAX_ROT_XZ = 0.068; // radians (~3.9 deg)
const MAX_ROT_Y = 0.078; // radians (~4.5 deg)

const EPS_SQ = 1e-8;
const TAIL_FADE_START = 0.92;
const TAIL_FADE_SPAN = 1.0 - TAIL_FADE_START;

interface ImpactSlot {
  active: boolean;
  sequence: number;
  domain: ImpactClockDomain;
  style: ImpactStyle;
  startT: number;
  durationT: number;
  decay: number;
  frequency: number;
  intensity: number;
  horizX: number;
  horizZ: number;
  perpX: number;
  perpZ: number;
  dirY: number;
  heightLeverage: number;
  twistFactor: number;
  translateAmp: number;
  verticalAmp: number;
  tiltAmp: number;
  twistAmp: number;
  shiverAmp: number;
  shiverFreq: number;
}

function createEmptySlot(): ImpactSlot {
  return {
    active: false,
    sequence: 0,
    domain: 'timeline',
    style: 'bullet',
    startT: 0,
    durationT: 0.5,
    decay: 4.0,
    frequency: 2.0,
    intensity: 0,
    horizX: 0,
    horizZ: -1,
    perpX: 1,
    perpZ: 0,
    dirY: 0,
    heightLeverage: 0.75,
    twistFactor: 0,
    translateAmp: 0,
    verticalAmp: 0,
    tiltAmp: 0,
    twistAmp: 0,
    shiverAmp: 0,
    shiverFreq: 12,
  };
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export class ImpactRecoilController {
  private root: TransformNode | null = null;
  private usesQuaternion = false;

  // Exact rest pose captured once on bind (never mutated by recoil)
  private readonly restPosition = Vector3.Zero();
  private readonly restRotation = Vector3.Zero();
  private readonly restQuaternion = Quaternion.Identity();

  // Pre-allocated scratch math objects (ZERO per-frame allocations)
  private readonly scratchOffset = Vector3.Zero();
  private readonly scratchEuler = Vector3.Zero();
  private readonly scratchDeltaQuat = Quaternion.Identity();
  private readonly scratchFinalQuat = Quaternion.Identity();

  // Pre-allocated saved pose buffers for synchronous `withRestPose(fn)`
  private readonly savedPos = Vector3.Zero();
  private readonly savedRot = Vector3.Zero();
  private readonly savedQuat = Quaternion.Identity();
  private restPoseDepth = 0;
  private poseRevision = 0;

  // Fixed pool of 8 pre-allocated impulse slots
  private readonly slots: ImpactSlot[];
  private sequenceCounter = 0;

  private dismembered = false;
  private hasActiveDisplacement = false;
  private realtimeClock = 0;

  constructor(root?: TransformNode | null) {
    this.slots = new Array<ImpactSlot>(MAX_IMPULSE_SLOTS);
    for (let i = 0; i < MAX_IMPULSE_SLOTS; i++) {
      this.slots[i] = createEmptySlot();
    }
    if (root) {
      this.bind(root);
    }
  }

  /**
   * Binds the controller to the character root transform (`subjectRig`) and captures
   * its exact `restPosition` and `restRotation`/`restQuaternion` once.
   */
  bind(root: TransformNode): void {
    this.root = root;
    this.restPosition.copyFrom(root.position);
    this.restRotation.copyFrom(root.rotation);
    this.usesQuaternion = root.rotationQuaternion !== null;
    if (root.rotationQuaternion) {
      this.restQuaternion.copyFrom(root.rotationQuaternion);
    } else {
      this.restQuaternion.copyFromFloats(0, 0, 0, 1);
    }
    this.clearImpulses();
    this.dismembered = false;
    this.hasActiveDisplacement = false;
    this.realtimeClock = 0;
    this.poseRevision++;
  }

  /**
   * Enables or clears the Dismemberment Guard.
   * When dismembered, post-sever root motion is skipped and the root snaps to exact rest pose
   * so it never fights `severedUpperNode` fall physics or world-space standing split meshes.
   */
  setDismembered(dismembered: boolean): void {
    this.dismembered = dismembered;
    if (dismembered) {
      this.clearImpulses();
      this.snapToExactRestPose();
    }
  }

  /**
   * Registers an impact impulse into one of the 8 pre-allocated slots (zero heap allocations).
   * Returns the slot index (`0..7`), or `-1` if suppressed by the Dismemberment Guard or invalid input.
   */
  triggerImpact(params: ImpactTriggerParams): number {
    if (this.dismembered) {
      return -1;
    }

    const preset = IMPACT_STYLE_PRESETS[params.style];
    const domain: ImpactClockDomain = params.domain ?? 'timeline';
    const durationT =
      params.durationT !== undefined && Number.isFinite(params.durationT) && params.durationT > 1e-4
        ? params.durationT
        : preset.durationT;
    const rawIntensity = params.intensity ?? 1.0;
    const intensity = Number.isFinite(rawIntensity) ? clamp(rawIntensity, 0, 1.5) : 0;
    if (intensity <= 1e-4) {
      return -1;
    }

    const startT =
      domain === 'realtime'
        ? Number.isFinite(params.startT)
          ? params.startT
          : this.realtimeClock
        : Number.isFinite(params.startT)
          ? params.startT
          : 0;

    // Pick first free slot, or recycle the oldest slot if all 8 are occupied
    let chosenIdx = -1;
    let oldestIdx = 0;
    let oldestSeq = Number.MAX_SAFE_INTEGER;
    for (let i = 0; i < MAX_IMPULSE_SLOTS; i++) {
      const s = this.slots[i];
      if (!s.active) {
        chosenIdx = i;
        break;
      }
      if (s.sequence < oldestSeq) {
        oldestSeq = s.sequence;
        oldestIdx = i;
      }
    }
    if (chosenIdx < 0) {
      chosenIdx = oldestIdx;
    }

    // Extract normalized horizontal direction & perpendicular shiver axis (zero allocations)
    const dx = Number.isFinite(params.direction.x) ? params.direction.x : 0;
    const dy = Number.isFinite(params.direction.y) ? params.direction.y : 0;
    const dz = Number.isFinite(params.direction.z) ? params.direction.z : -1;
    const hLenSq = dx * dx + dz * dz;
    let horizX = 0;
    let horizZ = -1;
    if (hLenSq > EPS_SQ) {
      const invH = 1 / Math.sqrt(hLenSq);
      horizX = dx * invH;
      horizZ = dz * invH;
    }
    const fullLenSq = hLenSq + dy * dy;
    const dirY = fullLenSq > EPS_SQ ? dy / Math.sqrt(fullLenSq) : 0;

    // Height leverage & off-center yaw torque from hitPoint (relative to restPosition)
    const hitY = params.hitPoint && Number.isFinite(params.hitPoint.y) ? params.hitPoint.y : 1.1;
    const heightLeverage = clamp((hitY - 0.55) / 0.85, 0.35, 1.15);

    let twistFactor = 0;
    if (params.hitPoint && Number.isFinite(params.hitPoint.x) && Number.isFinite(params.hitPoint.z)) {
      const relX = params.hitPoint.x - this.restPosition.x;
      const relZ = params.hitPoint.z - this.restPosition.z;
      // Left-handed Babylon Y-torque: +rotY rotates +Z toward +X => torque ~ relZ * horizX - relX * horizZ
      const rawTorque = (relZ * horizX - relX * horizZ) * 4.5;
      twistFactor = clamp(rawTorque, -1, 1);
    }
    // For sweeping slashes/blunt hits, guarantee crisp yaw twist aligned to lateral swing direction
    if (preset.baseTwistBias > 0 && Math.abs(horizX) > 0.12) {
      const sweepSign = horizX >= 0 ? 1 : -1;
      const blended = twistFactor * 0.55 + sweepSign * Math.abs(horizX) * preset.baseTwistBias;
      twistFactor = clamp(blended, -1, 1);
    }

    const slot = this.slots[chosenIdx];
    slot.active = true;
    slot.sequence = ++this.sequenceCounter;
    slot.domain = domain;
    slot.style = params.style;
    slot.startT = startT;
    slot.durationT = durationT;
    slot.decay =
      params.decay !== undefined && Number.isFinite(params.decay) ? params.decay : preset.decay;
    slot.frequency =
      params.frequency !== undefined && Number.isFinite(params.frequency)
        ? params.frequency
        : preset.frequency;
    slot.intensity = intensity;
    slot.horizX = horizX;
    slot.horizZ = horizZ;
    slot.perpX = -horizZ;
    slot.perpZ = horizX;
    slot.dirY = dirY;
    slot.heightLeverage = heightLeverage;
    slot.twistFactor = twistFactor;
    slot.translateAmp =
      params.translateAmp !== undefined && Number.isFinite(params.translateAmp)
        ? params.translateAmp
        : preset.translateAmp;
    slot.verticalAmp =
      params.verticalAmp !== undefined && Number.isFinite(params.verticalAmp)
        ? params.verticalAmp
        : preset.verticalAmp;
    slot.tiltAmp =
      params.tiltAmp !== undefined && Number.isFinite(params.tiltAmp)
        ? params.tiltAmp
        : preset.tiltAmp;
    slot.twistAmp =
      params.twistAmp !== undefined && Number.isFinite(params.twistAmp)
        ? params.twistAmp
        : preset.twistAmp;
    slot.shiverAmp =
      params.shiverAmp !== undefined && Number.isFinite(params.shiverAmp)
        ? params.shiverAmp
        : preset.shiverAmp;
    slot.shiverFreq =
      params.shiverFreq !== undefined && Number.isFinite(params.shiverFreq)
        ? params.shiverFreq
        : preset.shiverFreq;

    return chosenIdx;
  }

  /**
   * Deterministically evaluates all active timeline impulses at `t` (typically `t in [0, 1]`)
   * and applies `restPose + clampedDelta` to the bound root transform (ZERO allocations).
   */
  evaluate(t: number): void {
    this.evaluateDomain(t, 'timeline');
  }

  /**
   * Slow-Mo scrubber entry point (`0 -> 1 -> 0`).
   * Identical deterministic evaluation to `evaluate(t)` with clamped `[0, 1]` bounds.
   */
  onScrub(t: number): void {
    const clampedT = Number.isFinite(t) ? clamp(t, 0, 1) : 0;
    this.evaluateDomain(clampedT, 'timeline');
  }

  /**
   * Per-frame render-loop update (ZERO allocations).
   * Only advances and evaluates `'realtime'` impulses so paused Slow-Mo timeline poses
   * stay 100% frozen and deterministic without drifting.
   */
  update(dt: number): void {
    if (!this.root || this.dismembered) return;
    const safeDt = dt > 0 && Number.isFinite(dt) ? Math.min(dt, 0.05) : 0;
    let hasRealtime = false;
    for (let i = 0; i < MAX_IMPULSE_SLOTS; i++) {
      const s = this.slots[i];
      if (s.active && s.domain === 'realtime') {
        hasRealtime = true;
        break;
      }
    }
    if (!hasRealtime) return;

    this.realtimeClock += safeDt;
    this.evaluateDomain(this.realtimeClock, 'realtime');

    // Expire completed realtime slots cleanly without allocations
    for (let i = 0; i < MAX_IMPULSE_SLOTS; i++) {
      const s = this.slots[i];
      if (s.active && s.domain === 'realtime' && this.realtimeClock >= s.startT + s.durationT) {
        s.active = false;
      }
    }
  }

  /**
   * Temporarily snaps the character root to its exact `restPose` + `computeWorldMatrix(true)`,
   * runs `fn()`, and synchronously restores the active recoil transform afterward.
   * Prevents raycasts, `CreateDecal`, and embedded-knife placement from baking onto a shifted pose.
   */
  withRestPose<T>(fn: () => T): T {
    const root = this.root;
    if (!root) {
      return fn();
    }
    if (this.restPoseDepth > 0) {
      this.restPoseDepth++;
      try {
        return fn();
      } finally {
        this.restPoseDepth--;
      }
    }

    const hadDelta = this.hasActiveDisplacement;
    const revBefore = this.poseRevision;
    this.restPoseDepth = 1;

    if (hadDelta) {
      this.savedPos.copyFrom(root.position);
      if (this.usesQuaternion && root.rotationQuaternion) {
        this.savedQuat.copyFrom(root.rotationQuaternion);
      } else {
        this.savedRot.copyFrom(root.rotation);
      }
      this.applyExactRestPoseToNode(root);
      root.computeWorldMatrix(true);
      const childMeshes = root.getChildMeshes(false);
      for (let i = 0; i < childMeshes.length; i++) {
        childMeshes[i].computeWorldMatrix(true);
      }
    }

    try {
      return fn();
    } finally {
      this.restPoseDepth = 0;
      if (hadDelta && this.root === root && this.poseRevision === revBefore) {
        root.position.copyFrom(this.savedPos);
        if (this.usesQuaternion && root.rotationQuaternion) {
          root.rotationQuaternion.copyFrom(this.savedQuat);
        } else {
          root.rotation.copyFrom(this.savedRot);
        }
        root.computeWorldMatrix(true);
      }
    }
  }

  /**
   * Clears active impulse slots (optionally filtered by domain) without mutating rest pose.
   */
  clearImpulses(domain?: ImpactClockDomain): void {
    for (let i = 0; i < MAX_IMPULSE_SLOTS; i++) {
      const s = this.slots[i];
      if (!domain || s.domain === domain) {
        s.active = false;
      }
    }
  }

  /**
   * Commits any in-progress/scrubbed recoil cleanly to final settled rest pose (`t = 1`).
   * Guarantees zero residual offset or cumulative drift when switching modes or starting a new attack.
   */
  commitLatestToFinal(): void {
    this.clearImpulses('realtime');
    this.snapToExactRestPose();
  }

  /**
   * Full session reset: clears all 8 impulse slots, clears the dismemberment guard,
   * and snaps the bound root back to its exact captured rest pose.
   */
  reset(): void {
    this.clearImpulses();
    this.dismembered = false;
    this.realtimeClock = 0;
    this.snapToExactRestPose();
  }

  dispose(): void {
    this.reset();
    this.root = null;
  }

  private evaluateDomain(t: number, domain: ImpactClockDomain): void {
    const root = this.root;
    if (!root) return;

    if (this.dismembered) {
      if (this.hasActiveDisplacement) {
        this.snapToExactRestPose();
      }
      return;
    }

    let sumDx = 0;
    let sumDy = 0;
    let sumDz = 0;
    let sumRx = 0;
    let sumRy = 0;
    let sumRz = 0;
    let anyActive = false;

    for (let i = 0; i < MAX_IMPULSE_SLOTS; i++) {
      const slot = this.slots[i];
      if (!slot.active || slot.domain !== domain) continue;

      const dt = t - slot.startT;
      if (dt <= 0 || dt >= slot.durationT) continue;

      anyActive = true;
      const u = dt / slot.durationT;

      // Smooth tail taper over the final 8% so even custom non-integer frequencies hit exact 0 at u = 1
      let tail = 1;
      if (u > TAIL_FADE_START) {
        const s = (1 - u) / TAIL_FADE_SPAN;
        tail = s * s * (3 - 2 * s);
      }

      const env = Math.exp(-slot.decay * u) * tail;
      const curve = env * Math.sin(Math.PI * slot.frequency * u);
      const weighted = curve * slot.intensity;

      // Translational displacement along horizontal impact vector + subtle vertical component
      const push = slot.translateAmp * weighted;
      sumDx += slot.horizX * push;
      sumDz += slot.horizZ * push;
      sumDy += (slot.verticalAmp + slot.dirY * slot.translateAmp * 0.14) * weighted;

      // High-frequency lateral micro-shiver (0 at u = 0 and u = 1)
      if (slot.shiverAmp > 0) {
        const shiverEnv = Math.exp(-slot.decay * 1.15 * u) * Math.sin(Math.PI * u) * tail;
        const shiverLat = Math.sin(Math.PI * slot.shiverFreq * u) * slot.shiverAmp * slot.intensity * shiverEnv;
        const shiverAx = Math.cos(Math.PI * (slot.shiverFreq * 0.82) * u) * slot.shiverAmp * 0.45 * slot.intensity * shiverEnv;
        sumDx += slot.perpX * shiverLat + slot.horizX * shiverAx;
        sumDz += slot.perpZ * shiverLat + slot.horizZ * shiverAx;
      }

      // Upper-body tilt away from impact direction (matches existing firearm orientation signs)
      const tilt = slot.tiltAmp * slot.heightLeverage * weighted;
      sumRx += slot.horizZ * tilt;
      sumRz -= slot.horizX * tilt;

      // Anatomical torso yaw twist along swing / off-center torque
      if (slot.twistAmp > 0 && slot.twistFactor !== 0) {
        sumRy += slot.twistAmp * slot.twistFactor * weighted;
      }
    }

    if (!anyActive) {
      if (this.hasActiveDisplacement) {
        this.snapToExactRestPose();
      }
      return;
    }

    this.scratchOffset.set(
      clamp(sumDx, -MAX_OFFSET_XZ, MAX_OFFSET_XZ),
      clamp(sumDy, -MAX_OFFSET_Y, MAX_OFFSET_Y),
      clamp(sumDz, -MAX_OFFSET_XZ, MAX_OFFSET_XZ)
    );
    this.scratchEuler.set(
      clamp(sumRx, -MAX_ROT_XZ, MAX_ROT_XZ),
      clamp(sumRy, -MAX_ROT_Y, MAX_ROT_Y),
      clamp(sumRz, -MAX_ROT_XZ, MAX_ROT_XZ)
    );

    // Apply absolute `restPose + clampedDelta` (NEVER incremental +=)
    root.position.set(
      this.restPosition.x + this.scratchOffset.x,
      this.restPosition.y + this.scratchOffset.y,
      this.restPosition.z + this.scratchOffset.z
    );

    if (this.usesQuaternion && root.rotationQuaternion) {
      Quaternion.FromEulerAnglesToRef(
        this.scratchEuler.x,
        this.scratchEuler.y,
        this.scratchEuler.z,
        this.scratchDeltaQuat
      );
      this.restQuaternion.multiplyToRef(this.scratchDeltaQuat, this.scratchFinalQuat);
      root.rotationQuaternion.copyFrom(this.scratchFinalQuat);
    } else {
      root.rotation.set(
        this.restRotation.x + this.scratchEuler.x,
        this.restRotation.y + this.scratchEuler.y,
        this.restRotation.z + this.scratchEuler.z
      );
    }

    this.hasActiveDisplacement = true;
    this.poseRevision++;
  }

  private snapToExactRestPose(): void {
    const root = this.root;
    if (root) {
      this.applyExactRestPoseToNode(root);
      root.computeWorldMatrix(true);
    }
    this.hasActiveDisplacement = false;
    this.poseRevision++;
  }

  private applyExactRestPoseToNode(root: TransformNode): void {
    root.position.copyFrom(this.restPosition);
    if (this.usesQuaternion && root.rotationQuaternion) {
      root.rotationQuaternion.copyFrom(this.restQuaternion);
    } else {
      root.rotation.copyFrom(this.restRotation);
    }
  }
}
