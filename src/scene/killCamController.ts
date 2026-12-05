import { ArcRotateCamera, Observer, Scene, Vector3 } from '@babylonjs/core';
import { isFiniteVec, safeNormalize, type KillCamWoundTarget } from './killCamTargets';

/**
 * Kill-Cam: deterministic wound follow-cam for Gun & Stab timelines.
 *
 * - Auto-Follow pose = pure f(target, t): scrubbing forward/backward always yields the same framing.
 * - Read-only: only the ArcRotateCamera (+ playback dt scale) is touched; never wounds, blood, organs or X-Ray.
 * - Every camera value it changes is saved on enable and restored exactly on disable.
 */

export type KillCamViewMode = 'follow' | 'entry' | 'exit' | 'side' | 'bullet';

export interface KillCamPresetBlend {
  alpha: number;
  beta: number;
  radius: number;
  target: Vector3;
}

export interface KillCamHost {
  getTargets(): KillCamWoundTarget[];
  /** Character bounding-box height (world units) */
  getCharacterHeight(): number;
  /** Playback dt multiplier for live/replay timelines (speed only) */
  setPlaybackTimeScale(scale: number): void;
  getPresetBlend(): KillCamPresetBlend | null;
  setPresetBlend(blend: KillCamPresetBlend | null): void;
}

export interface KillCamUiState {
  enabled: boolean;
  viewMode: KillCamViewMode;
  manual: boolean;
  count: number;
  index: number;
  hasExit: boolean;
  /** Bullet-Chase (`กระสุน`) is available: active wound is a gun shot with a bullet sampler */
  canBullet: boolean;
}

interface SavedCameraState {
  alpha: number;
  beta: number;
  radius: number;
  target: Vector3;
  lowerRadiusLimit: number | null;
  upperRadiusLimit: number | null;
  lowerBetaLimit: number | null;
  upperBetaLimit: number | null;
  minZ: number;
  presetBlend: KillCamPresetBlend | null;
}

interface Pose {
  alpha: number;
  beta: number;
  radius: number;
  target: Vector3;
}

interface Keyframe {
  t: number;
  /** Camera offset direction as (along dir, along side, along up) weights */
  off: [number, number, number];
  /** Radius as a fraction of character height */
  r: number;
  focus: Vector3;
}

interface WoundFrame {
  d: Vector3;
  s: Vector3;
  u: Vector3;
}

const BETA_MIN = 0.25;
const BETA_MAX = Math.PI - 0.25;
const CLOSE_MIN_Z = 0.015;
const DRAG_PAUSE_PX = 4;
const BLEND_SEC = 0.35;
const SLOWMO_SCALE = 0.35;
/** Safe minimum camera distance as a fraction of character height (outside torso half-depth) */
const MIN_RADIUS_FRAC = 0.16;
/** Only used if the character bounds are unavailable / invalid */
const FALLBACK_HEIGHT = 1.7;

// --- Bullet-Chase (`กระสุน`) macro framing (world units; bullets are ~1–3 cm) ---
const BULLET_MIN_Z = 0.003;
const BULLET_LOWER_RADIUS = 0.012;
const BULLET_SLOWMO_SCALE = 0.25;
/** ~15° off the bullet axis for the over-the-shoulder flight chase */
const CHASE_OFF_AXIS = (15 * Math.PI) / 180;
const CHASE_BACK = 0.07;
const CHASE_LOOK_AHEAD = 0.12;
const IMPACT_RADIUS = 0.075;
const EXIT_RADIUS = 0.11;
/** Finite-difference half window (timeline units) used to smooth the chase direction across deflection / exit */
const DIR_SMOOTH_T = 0.012;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const smooth = (u: number) => {
  const x = clamp(u, 0, 1);
  return x * x * (3 - 2 * x);
};
const wrapPi = (a: number) => {
  let x = (a + Math.PI) % (Math.PI * 2);
  if (x < 0) x += Math.PI * 2;
  return x - Math.PI;
};
const lerpAngle = (a: number, b: number, k: number) => a + wrapPi(b - a) * k;

/** Orthonormal wound frame; falls back to a horizontal world axis when dir is near-vertical */
function buildFrame(dir: Vector3, sideSign: number): WoundFrame {
  const d = safeNormalize(dir, new Vector3(0, 0, 1));
  const up = Vector3.Up();
  let ref = up;
  if (Math.abs(Vector3.Dot(d, up)) > 0.95) {
    ref = Math.abs(d.x) < Math.abs(d.z) ? new Vector3(1, 0, 0) : new Vector3(0, 0, 1);
  }
  const s = safeNormalize(Vector3.Cross(ref, d), new Vector3(1, 0, 0)).scale(sideSign);
  const u = safeNormalize(Vector3.Cross(d, s), up);
  // Keep "u" pointing generally upward so the camera never flips below the wound
  if (Vector3.Dot(u, up) < 0) u.scaleInPlace(-1);
  return { d, s, u };
}

function offsetDir(f: WoundFrame, w: [number, number, number]): Vector3 {
  const v = f.d.scale(w[0]).addInPlace(f.s.scale(w[1])).addInPlace(f.u.scale(w[2]));
  return safeNormalize(v, f.s);
}

function poseFromOffset(focus: Vector3, off: Vector3, radius: number): Pose {
  return {
    alpha: Math.atan2(off.z, off.x),
    beta: Math.acos(clamp(off.y, -1, 1)),
    radius,
    target: focus.clone(),
  };
}

function lerpPose(a: Pose, b: Pose, k: number): Pose {
  return {
    alpha: lerpAngle(a.alpha, b.alpha, k),
    beta: a.beta + (b.beta - a.beta) * k,
    radius: a.radius + (b.radius - a.radius) * k,
    target: Vector3.Lerp(a.target, b.target, k),
  };
}

function isFinitePose(p: Pose): boolean {
  return (
    Number.isFinite(p.alpha) &&
    Number.isFinite(p.beta) &&
    Number.isFinite(p.radius) &&
    p.radius > 0 &&
    isFiniteVec(p.target)
  );
}

export class KillCamController {
  private enabled = false;
  private viewMode: KillCamViewMode = 'follow';
  private manual = false;
  private targets: KillCamWoundTarget[] = [];
  private activeId: string | null = null;
  private readonly knownIds = new Set<string>();
  private readonly sideSigns = new Map<string, number>();
  private saved: SavedCameraState | null = null;
  private observer: Observer<Scene> | null = null;
  private blendFrom: Pose | null = null;
  private blendU = 1;
  private timeScale = 1;
  /** Camera near-plane / radius limit saved while Bullet-Chase lowers them (null when not applied) */
  private bulletLimitsSaved: { minZ: number; lowerRadiusLimit: number | null } | null = null;
  private lastUiKey = '';
  private readonly listeners = new Set<(s: KillCamUiState) => void>();

  // Touch-to-inspect pointer tracking (listeners only attached while enabled)
  private readonly pointers = new Map<number, { x0: number; y0: number }>();
  private readonly onPointerDown = (ev: PointerEvent) => {
    this.pointers.set(ev.pointerId, { x0: ev.clientX, y0: ev.clientY });
    if (this.pointers.size >= 2) this.pauseForInspect();
  };
  private readonly onPointerMove = (ev: PointerEvent) => {
    const p = this.pointers.get(ev.pointerId);
    if (!p) return;
    if (Math.hypot(ev.clientX - p.x0, ev.clientY - p.y0) > DRAG_PAUSE_PX) this.pauseForInspect();
  };
  private readonly onPointerEnd = (ev: PointerEvent) => {
    this.pointers.delete(ev.pointerId);
  };
  private readonly onWheel = () => this.pauseForInspect();

  constructor(
    private readonly scene: Scene,
    private readonly camera: ArcRotateCamera,
    private readonly canvas: HTMLCanvasElement,
    private readonly host: KillCamHost
  ) {}

  // --- Public API ---

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    if (enabled) this.activate();
    else this.deactivate();
  }

  toggle(): void {
    this.setEnabled(!this.enabled);
  }

  /** Restores the exact pre-Kill-Cam camera state and turns Kill-Cam off (no-op when off) */
  deactivate(): void {
    if (!this.enabled) return;
    this.enabled = false;
    this.detachRuntime();
    this.setBulletLimits(false);
    this.restoreCamera();
    this.timeScale = 1;
    this.host.setPlaybackTimeScale(1);
    this.manual = false;
    this.viewMode = 'follow';
    this.blendFrom = null;
    this.emit(true);
  }

  /**
   * Resume Auto-Follow (timeline scrub, Play/Replay, `ตามวิถี`, or a new shot/stab).
   * Bullet-Chase is itself a pure f(t) auto-chase: a scrub / Play keeps it (only resuming from a manual drag);
   * pass `forceFollow` (the `ตามวิถี` button) to switch back to trajectory follow.
   */
  resumeFollow(forceFollow = false): void {
    if (!this.enabled) return;
    if (this.viewMode === 'bullet' && !forceFollow && this.canBullet(this.getActiveTarget())) {
      if (!this.manual) return;
      this.manual = false;
      this.startBlend();
      this.emit(true);
      return;
    }
    // Already following: keep the pure f(t) pose (no re-blend on every scrub event)
    if (!this.manual && this.viewMode === 'follow') return;
    this.manual = false;
    this.viewMode = 'follow';
    this.setBulletLimits(false);
    this.startBlend();
    this.emit(true);
  }

  setViewMode(mode: KillCamViewMode): void {
    if (!this.enabled) return;
    const active = this.getActiveTarget();
    if (mode === 'exit' && !active?.exit) return;
    if (mode === 'bullet' && !this.canBullet(active)) return;
    this.viewMode = mode;
    this.manual = false;
    this.setBulletLimits(mode === 'bullet');
    this.startBlend();
    this.emit(true);
  }

  cycleWound(step: number): void {
    if (!this.enabled || this.targets.length < 2) return;
    const idx = this.getActiveIndex();
    const n = this.targets.length;
    const next = (((idx + step) % n) + n) % n;
    this.activeId = this.targets[next].id;
    if (this.viewMode === 'exit' && !this.targets[next].exit) this.viewMode = 'follow';
    if (this.viewMode === 'bullet' && !this.canBullet(this.targets[next])) this.viewMode = 'follow';
    this.setBulletLimits(this.viewMode === 'bullet');
    this.manual = false;
    this.startBlend();
    this.emit(true);
  }

  getUiState(): KillCamUiState {
    const active = this.getActiveTarget();
    return {
      enabled: this.enabled,
      viewMode: this.viewMode,
      manual: this.manual,
      count: this.targets.length,
      index: this.getActiveIndex(),
      hasExit: !!active?.exit,
      canBullet: this.canBullet(active),
    };
  }

  onStateChanged(fn: (s: KillCamUiState) => void): () => void {
    this.listeners.add(fn);
    fn(this.getUiState());
    return () => this.listeners.delete(fn);
  }

  dispose(): void {
    this.deactivate();
    this.detachRuntime();
    this.listeners.clear();
  }

  // --- Lifecycle ---

  private activate(): void {
    if (this.enabled) return;
    const cam = this.camera;
    const blend = this.host.getPresetBlend();
    this.saved = {
      alpha: cam.alpha,
      beta: cam.beta,
      radius: cam.radius,
      target: cam.target.clone(),
      lowerRadiusLimit: cam.lowerRadiusLimit,
      upperRadiusLimit: cam.upperRadiusLimit,
      lowerBetaLimit: cam.lowerBetaLimit,
      upperBetaLimit: cam.upperBetaLimit,
      minZ: cam.minZ,
      presetBlend: blend ? { ...blend, target: blend.target.clone() } : null,
    };
    this.host.setPresetBlend(null);
    this.enabled = true;
    this.manual = false;
    this.viewMode = 'follow';
    this.timeScale = 1;

    const h = this.getHeight();
    cam.minZ = CLOSE_MIN_Z;
    cam.lowerRadiusLimit = h * MIN_RADIUS_FRAC * 0.6;
    cam.lowerBetaLimit = BETA_MIN;
    cam.upperBetaLimit = BETA_MAX;

    this.refreshTargets(false);
    const last = this.targets[this.targets.length - 1];
    this.activeId = last ? last.id : null;
    this.startBlend();

    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('pointermove', this.onPointerMove);
    this.canvas.addEventListener('pointerup', this.onPointerEnd);
    this.canvas.addEventListener('pointercancel', this.onPointerEnd);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: true });
    this.observer = this.scene.onBeforeRenderObservable.add(() => this.tick());
    this.emit(true);
  }

  private detachRuntime(): void {
    if (this.observer) {
      this.scene.onBeforeRenderObservable.remove(this.observer);
      this.observer = null;
    }
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerup', this.onPointerEnd);
    this.canvas.removeEventListener('pointercancel', this.onPointerEnd);
    this.canvas.removeEventListener('wheel', this.onWheel);
    this.pointers.clear();
  }

  private restoreCamera(): void {
    const s = this.saved;
    this.saved = null;
    if (!s) return;
    const cam = this.camera;
    cam.inertialAlphaOffset = 0;
    cam.inertialBetaOffset = 0;
    cam.inertialRadiusOffset = 0;
    cam.inertialPanningX = 0;
    cam.inertialPanningY = 0;
    cam.lowerRadiusLimit = s.lowerRadiusLimit;
    cam.upperRadiusLimit = s.upperRadiusLimit;
    cam.lowerBetaLimit = s.lowerBetaLimit;
    cam.upperBetaLimit = s.upperBetaLimit;
    cam.minZ = s.minZ;
    cam.alpha = s.alpha;
    cam.beta = s.beta;
    cam.radius = s.radius;
    cam.target.copyFrom(s.target);
    this.host.setPresetBlend(s.presetBlend);
  }

  private pauseForInspect(): void {
    if (!this.enabled || this.manual) return;
    // Keep the current (wound-centred) target; the user's orbit takes over without any snap
    this.manual = true;
    this.blendFrom = null;
    this.blendU = 1;
    this.emit(true);
  }

  // --- Per-frame ---

  private tick(): void {
    if (!this.enabled) return;
    const dt = Math.min(this.scene.getEngine().getDeltaTime() / 1000, 0.1);
    this.refreshTargets(true);
    const active = this.getActiveTarget();

    // Live playback slow-mo (speed only; f(t) untouched). Scrubbing pauses playback => scale returns to 1.
    let desiredScale = 1;
    if (active && active.playing) {
      const ramp = smooth((active.t - (active.contactT - 0.08)) / 0.08);
      desiredScale = 1 + (SLOWMO_SCALE - 1) * ramp;
      // Bullet-Chase: deepen to ~0.25x right across the impact & deformation window
      if (this.viewMode === 'bullet' && active.source === 'gun') {
        const into = smooth((active.t - (active.contactT - 0.05)) / 0.05);
        const out = 1 - smooth((active.t - (active.penetrationEndT + 0.02)) / 0.06);
        const deep = 1 + (BULLET_SLOWMO_SCALE - 1) * into * out;
        desiredScale = Math.min(desiredScale, deep);
      }
    }
    this.timeScale += (desiredScale - this.timeScale) * Math.min(1, dt * 6);
    if (Math.abs(this.timeScale - desiredScale) < 0.002) this.timeScale = desiredScale;
    this.host.setPlaybackTimeScale(this.timeScale);

    if (!active || this.manual) {
      this.emit(false);
      return;
    }

    // Kill-Cam owns the camera: preset blends must never fight it
    this.host.setPresetBlend(null);

    let pose = this.computePose(active);
    if (!pose) {
      this.emit(false);
      return;
    }
    if (this.blendFrom && this.blendU < 1) {
      this.blendU = Math.min(1, this.blendU + dt / BLEND_SEC);
      pose = lerpPose(this.blendFrom, pose, smooth(this.blendU));
      if (this.blendU >= 1) this.blendFrom = null;
    }
    this.applyPose(pose);
    this.emit(false);
  }

  private refreshTargets(selectNew: boolean): void {
    const next = this.host.getTargets();
    let newest: KillCamWoundTarget | null = null;
    for (const t of next) {
      if (!this.knownIds.has(t.id)) {
        this.knownIds.add(t.id);
        newest = t;
      }
    }
    this.targets = next;
    if (next.length === 0) {
      this.knownIds.clear();
      this.sideSigns.clear();
      this.activeId = null;
      // Reset / character switch: leave Bullet-Chase and restore the saved near plane + radius limit
      if (this.viewMode === 'bullet') {
        this.viewMode = 'follow';
        this.setBulletLimits(false);
      }
      return;
    }
    // A fresh shot / stab resumes Auto-Follow on the newest wound (Bullet-Chase stays on for a new gun shot)
    if (selectNew && newest) {
      this.activeId = newest.id;
      this.manual = false;
      if (!(this.viewMode === 'bullet' && this.canBullet(newest))) this.viewMode = 'follow';
      this.startBlend();
    } else if (!this.activeId || !next.some((t) => t.id === this.activeId)) {
      this.activeId = next[next.length - 1].id;
    }
    if (this.viewMode === 'bullet' && !this.canBullet(this.getActiveTarget())) {
      this.viewMode = 'follow';
      this.startBlend();
    }
    this.setBulletLimits(this.viewMode === 'bullet');
  }

  private getActiveIndex(): number {
    const idx = this.targets.findIndex((t) => t.id === this.activeId);
    return idx >= 0 ? idx : Math.max(0, this.targets.length - 1);
  }

  private getActiveTarget(): KillCamWoundTarget | null {
    return this.targets[this.getActiveIndex()] ?? null;
  }

  private getHeight(): number {
    const h = this.host.getCharacterHeight();
    return Number.isFinite(h) && h > 0.2 ? h : FALLBACK_HEIGHT;
  }

  /** Side sign fixed per wound (towards the user's view at Kill-Cam start) => deterministic per wound */
  private getSideSign(target: KillCamWoundTarget): number {
    let sign = this.sideSigns.get(target.id);
    if (sign === undefined) {
      const ref = this.saved
        ? new Vector3(
            this.saved.target.x + this.saved.radius * Math.cos(this.saved.alpha) * Math.sin(this.saved.beta),
            this.saved.target.y + this.saved.radius * Math.cos(this.saved.beta),
            this.saved.target.z + this.saved.radius * Math.sin(this.saved.alpha) * Math.sin(this.saved.beta)
          )
        : this.camera.position.clone();
      const f = buildFrame(target.dir, 1);
      const toCam = ref.subtract(target.entry);
      const dot = isFiniteVec(toCam) ? Vector3.Dot(toCam, f.s) : 1;
      sign = dot < 0 ? -1 : 1;
      this.sideSigns.set(target.id, sign);
    }
    return sign;
  }

  private computePose(target: KillCamWoundTarget): Pose | null {
    const h = this.getHeight();
    const minR = h * MIN_RADIUS_FRAC;
    const f = buildFrame(target.dir, this.getSideSign(target));
    const E = target.entry;
    const X = target.exit;
    const end = X ?? E.add(f.d.scale(target.depth));
    const mid = Vector3.Lerp(E, end, 0.5);

    let pose: Pose;
    switch (this.viewMode) {
      case 'entry':
        pose = poseFromOffset(E, offsetDir(f, [-0.85, 0.4, 0.3]), h * 0.22);
        break;
      case 'exit':
        pose = X
          ? poseFromOffset(X, offsetDir(f, [0.85, 0.4, 0.3]), h * 0.24)
          : poseFromOffset(E, offsetDir(f, [-0.85, 0.4, 0.3]), h * 0.22);
        break;
      case 'side':
        pose = poseFromOffset(mid, offsetDir(f, [0, 1, 0.12]), Math.max(h * 0.34, target.depth * 1.4));
        break;
      case 'bullet': {
        const bp = this.bulletPose(target);
        if (!bp) return null;
        bp.beta = clamp(bp.beta, BETA_MIN, BETA_MAX);
        // Macro framing: the torso-safe minimum radius does not apply to the bullet close-up
        bp.radius = Math.max(BULLET_LOWER_RADIUS, bp.radius);
        return isFinitePose(bp) ? bp : null;
      }
      default:
        pose = this.sampleKeyframes(
          target.source === 'gun' ? this.gunKeys(target, f, h, mid, end) : this.stabKeys(target, f, h, end),
          target.t,
          f,
          h
        );
    }
    pose.beta = clamp(pose.beta, BETA_MIN, BETA_MAX);
    pose.radius = Math.max(minR, pose.radius);
    return isFinitePose(pose) ? pose : null;
  }

  private canBullet(target: KillCamWoundTarget | null | undefined): boolean {
    return !!target && target.source === 'gun' && !!target.sampleBullet;
  }

  /** Lowers near plane + radius limit for the bullet macro close-up; restores the saved values when turned off */
  private setBulletLimits(on: boolean): void {
    const cam = this.camera;
    if (on && this.enabled) {
      if (!this.bulletLimitsSaved) {
        this.bulletLimitsSaved = { minZ: cam.minZ, lowerRadiusLimit: cam.lowerRadiusLimit };
      }
      cam.minZ = BULLET_MIN_Z;
      cam.lowerRadiusLimit = BULLET_LOWER_RADIUS;
    } else if (this.bulletLimitsSaved) {
      cam.minZ = this.bulletLimitsSaved.minZ;
      cam.lowerRadiusLimit = this.bulletLimitsSaved.lowerRadiusLimit;
      this.bulletLimitsSaved = null;
    }
  }

  /**
   * Bullet-Chase pose = pure f(t) of the sampled projectile:
   *  - flight: over-the-shoulder macro chase ~15° off-axis behind the spinning bullet, looking ahead along its path
   *  - impact / penetration: arc out into a tight 3/4 side macro framing the deforming bullet
   *  - post-exit: trail the deformed bullet out of the back with the exit plume
   */
  private bulletPose(target: KillCamWoundTarget): Pose | null {
    const sampler = target.sampleBullet;
    if (!sampler) return null;
    const t = clamp(Number.isFinite(target.t) ? target.t : 1, 0, 1);
    const st = sampler(t);
    if (!st || !isFiniteVec(st.position)) return null;
    const pos = st.position;

    // Direction smoothed across deflection / exit kinks (pure f(t): symmetric window of the same pure sampler)
    const a = sampler(Math.max(0, t - DIR_SMOOTH_T));
    const b = sampler(Math.min(1, t + DIR_SMOOTH_T));
    const span = a && b ? b.position.subtract(a.position) : Vector3.Zero();
    const fallback = isFiniteVec(st.velocityDir) ? st.velocityDir : target.dir;
    const dir = safeNormalize(span.lengthSquared() > 1e-10 ? span : fallback, target.dir);
    const f = buildFrame(dir, this.getSideSign(target));

    const c = target.contactT;
    const p = target.penetrationEndT;
    const sin15 = Math.sin(CHASE_OFF_AXIS);
    const cos15 = Math.cos(CHASE_OFF_AXIS);

    // Flight: camera behind + 15° off-axis, target looks ahead along the path
    const flightCam = pos.add(offsetDir(f, [-cos15, sin15 * 0.9, sin15 * 0.45]).scale(CHASE_BACK));
    const flight = this.poseFromPoints(flightCam, pos.add(f.d.scale(CHASE_LOOK_AHEAD)));

    // Impact / deformation: tight 3/4 side macro on the bullet itself
    const pen = clamp(st.penetration, 0, 1);
    const impactR = IMPACT_RADIUS * (1 + 0.25 * pen);
    const impact = poseFromOffset(pos, offsetDir(f, [-0.35, 0.85, 0.35]), impactR);

    let pose = lerpPose(flight, impact, smooth((t - (c - 0.02)) / 0.08));
    if (t > p) {
      if (target.exit && st.phase === 'exit') {
        const k = smooth((t - p) / (1 - p));
        const exitPose = poseFromOffset(
          pos.add(f.d.scale(0.02)),
          offsetDir(f, [-0.55, 0.7, 0.35]),
          EXIT_RADIUS + (EXIT_RADIUS * 0.5) * k
        );
        pose = lerpPose(pose, exitPose, smooth((t - p) / 0.05));
      } else {
        // Retained: hold the 3/4 framing, easing out slightly on the stopped bullet
        pose.radius *= 1 + 0.35 * smooth((t - p) / (1 - p));
      }
    }
    return pose;
  }

  private poseFromPoints(camPos: Vector3, focus: Vector3): Pose {
    const off = camPos.subtract(focus);
    const len = isFiniteVec(off) ? off.length() : 0;
    const dirOff = len > 1e-6 ? off.scale(1 / len) : new Vector3(0, 0, 1);
    return poseFromOffset(focus, dirOff, Math.max(BULLET_LOWER_RADIUS, len));
  }

  /** Gun: approach behind/beside trajectory -> arc to tight 3/4 side on entry & path -> frame exit */
  private gunKeys(target: KillCamWoundTarget, f: WoundFrame, h: number, mid: Vector3, end: Vector3): Keyframe[] {
    const E = target.entry;
    const hasExit = !!target.exit;
    const c = target.contactT;
    const p = target.penetrationEndT;
    return [
      { t: 0, off: [-0.85, 0.45, 0.25], r: 0.55, focus: E.subtract(f.d.scale(h * 0.18)) },
      { t: c, off: [-0.6, 0.7, 0.22], r: 0.38, focus: E },
      { t: (c + p) * 0.5, off: [-0.35, 0.9, 0.18], r: 0.3, focus: Vector3.Lerp(E, mid, 0.6) },
      {
        t: p,
        off: hasExit ? [0.05, 0.95, 0.2] : [-0.3, 0.92, 0.2],
        r: 0.3,
        focus: hasExit ? Vector3.Lerp(mid, end, 0.5) : mid,
      },
      {
        t: 1,
        off: hasExit ? [0.35, 0.88, 0.22] : [-0.3, 0.92, 0.2],
        r: hasExit ? 0.36 : 0.3,
        focus: hasExit ? Vector3.Lerp(E, end, 0.72) : Vector3.Lerp(E, mid, 0.8),
      },
    ];
  }

  /** Stab: tight 3/4 entry close-up -> arc showing depth / back exit -> gentle pullback during withdrawal */
  private stabKeys(target: KillCamWoundTarget, f: WoundFrame, _h: number, end: Vector3): Keyframe[] {
    const E = target.entry;
    const hasExit = !!target.exit;
    const c = target.contactT;
    const p = clamp(target.penetrationEndT, c + 0.05, 0.95);
    const depthPt = E.add(f.d.scale(target.depth * 0.45));
    return [
      { t: 0, off: [-0.7, 0.65, 0.28], r: 0.28, focus: E },
      { t: c, off: [-0.6, 0.75, 0.25], r: 0.22, focus: E },
      { t: (c + p) * 0.5, off: [-0.15, 0.97, 0.2], r: 0.27, focus: depthPt },
      {
        t: p,
        off: hasExit ? [0.3, 0.9, 0.2] : [-0.1, 0.97, 0.2],
        r: 0.3,
        focus: hasExit ? Vector3.Lerp(E, end, 0.6) : E.add(f.d.scale(target.depth * 0.5)),
      },
      { t: 1, off: [-0.55, 0.75, 0.32], r: 0.4, focus: E.add(f.d.scale(target.depth * 0.15)) },
    ];
  }

  /** Pure f(t): smoothstep between neighbouring keyframes (shortest-angle alpha) */
  private sampleKeyframes(keys: Keyframe[], tRaw: number, f: WoundFrame, h: number): Pose {
    const t = clamp(Number.isFinite(tRaw) ? tRaw : 1, 0, 1);
    const toPose = (k: Keyframe) => poseFromOffset(k.focus, offsetDir(f, k.off), k.r * h);
    let i = 0;
    while (i < keys.length - 2 && t > keys[i + 1].t) i++;
    const a = keys[i];
    const b = keys[i + 1];
    const span = b.t - a.t;
    const u = span > 1e-6 ? smooth((t - a.t) / span) : 1;
    return lerpPose(toPose(a), toPose(b), u);
  }

  private startBlend(): void {
    const cam = this.camera;
    this.blendFrom = {
      alpha: cam.alpha,
      beta: cam.beta,
      radius: cam.radius,
      target: cam.target.clone(),
    };
    this.blendU = isFinitePose(this.blendFrom) ? 0 : 1;
  }

  private applyPose(p: Pose): void {
    const cam = this.camera;
    cam.inertialAlphaOffset = 0;
    cam.inertialBetaOffset = 0;
    cam.inertialRadiusOffset = 0;
    cam.inertialPanningX = 0;
    cam.inertialPanningY = 0;
    // Keep the camera's alpha continuous (no 2*PI jumps) while matching the pose angle
    cam.alpha = lerpAngle(cam.alpha, p.alpha, 1);
    cam.beta = p.beta;
    cam.radius = p.radius;
    cam.target.copyFrom(p.target);
  }

  private emit(force: boolean): void {
    const s = this.getUiState();
    const key = `${s.enabled}|${s.viewMode}|${s.manual}|${s.count}|${s.index}|${s.hasExit}|${s.canBullet}`;
    if (!force && key === this.lastUiKey) return;
    this.lastUiKey = key;
    for (const fn of this.listeners) fn(s);
  }
}

// --- Mobile UI: 🎥 toggle (inside #replay-scrubber-bar) + floating inspector pill ---

const VIEW_LABELS: ReadonlyArray<[KillCamViewMode, string, string]> = [
  ['follow', 'ตามวิถี', 'ติดตามวิถีกระสุน/ใบมีดอัตโนมัติ'],
  ['entry', 'เข้า', 'ซูมแผลทางเข้า'],
  ['exit', 'ออก', 'ซูมแผลทางออก'],
  ['side', 'ข้าง', 'มุมมองด้านข้างของแนวบาดแผล'],
  ['bullet', 'กระสุน', 'กล้องไล่ตามกระสุน: เห็นการบาน/พลิกคว่ำ/แตกกระจายของหัวกระสุน'],
];

/**
 * Wires the `#btn-killcam` toggle and mounts the floating inspector pill above `#replay-scrubber-bar`.
 * Returns a disposer that removes every listener and the pill element.
 */
export function mountKillCamUi(root: HTMLElement, killCam: KillCamController): () => void {
  const toggleBtn = root.querySelector<HTMLButtonElement>('#btn-killcam');
  const wrap = root.querySelector<HTMLElement>('#replay-scrubber-wrap');
  if (!toggleBtn || !wrap) return () => {};

  const pill = document.createElement('div');
  pill.className = 'killcam-pill glass-panel hud-interactive hidden';
  pill.setAttribute('role', 'toolbar');
  pill.setAttribute('aria-label', 'Kill-Cam');

  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = 'killcam-nav-btn';
  prevBtn.textContent = '‹';
  prevBtn.title = 'แผลก่อนหน้า';
  const counter = document.createElement('span');
  counter.className = 'killcam-counter';
  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'killcam-nav-btn';
  nextBtn.textContent = '›';
  nextBtn.title = 'แผลถัดไป';

  const viewBtns = new Map<KillCamViewMode, HTMLButtonElement>();
  for (const [mode, label, title] of VIEW_LABELS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'killcam-view-btn';
    b.textContent = label;
    b.title = title;
    b.dataset.view = mode;
    viewBtns.set(mode, b);
    pill.appendChild(b);
  }
  pill.append(prevBtn, counter, nextBtn);
  wrap.insertBefore(pill, wrap.firstChild);

  const onToggle = () => killCam.toggle();
  const onPill = (ev: Event) => {
    const el = (ev.target as HTMLElement | null)?.closest('button');
    if (!el || el.disabled) return;
    if (el === prevBtn) killCam.cycleWound(-1);
    else if (el === nextBtn) killCam.cycleWound(1);
    else if (el.dataset.view === 'follow') killCam.resumeFollow(true);
    else if (el.dataset.view) killCam.setViewMode(el.dataset.view as KillCamViewMode);
  };
  toggleBtn.addEventListener('click', onToggle);
  pill.addEventListener('click', onPill);

  const unsubscribe = killCam.onStateChanged((s) => {
    toggleBtn.classList.toggle('active', s.enabled);
    toggleBtn.setAttribute('aria-pressed', String(s.enabled));
    pill.classList.toggle('hidden', !s.enabled || s.count < 1);
    for (const [mode, b] of viewBtns) {
      b.classList.toggle('active', !s.manual && s.viewMode === mode);
      if (mode === 'exit') b.disabled = !s.hasExit;
      if (mode === 'bullet') {
        // Gun mode only: hidden for stab wounds
        b.disabled = !s.canBullet;
        b.classList.toggle('hidden', !s.canBullet);
      }
    }
    const multi = s.count > 1;
    prevBtn.classList.toggle('hidden', !multi);
    nextBtn.classList.toggle('hidden', !multi);
    counter.classList.toggle('hidden', !multi);
    counter.textContent = `${s.index + 1}/${s.count}`;
  });

  return () => {
    unsubscribe();
    toggleBtn.removeEventListener('click', onToggle);
    pill.removeEventListener('click', onPill);
    pill.remove();
  };
}
