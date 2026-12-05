import { Vector3 } from '@babylonjs/core';
import type { ShotReport, Vec3Config } from '../types';

/** Ammo behaviour category driving bullet deformation + Bullet-Chase framing */
export type KillCamAmmoCategory = 'hollowpoint' | 'fmj' | 'rifle_hv' | 'shotgun';

/** Bullet phase at timeline t (flight -> penetration -> post-exit flight, or stopped/retained) */
export type KillCamBulletPhase = 'flight' | 'penetration' | 'exit' | 'stopped';

/** Exact projectile state at timeline t (fresh vectors; identical formula to the rendered bullet mesh) */
export interface KillCamBulletState {
  readonly position: Vector3;
  /** Unit velocity direction (finite-difference of the sampled path; falls back to the segment direction) */
  readonly velocityDir: Vector3;
  /** Approximate world speed in units per timeline unit (drops inside tissue for retained bullets) */
  readonly speed: number;
  readonly phase: KillCamBulletPhase;
  /** 0..1 progress through the wound channel (0 in flight, 1 once through / stopped) */
  readonly penetration: number;
  /** Whether the bullet mesh is rendered at this t */
  readonly visible: boolean;
}

export type KillCamBulletSampler = (t?: number) => KillCamBulletState | null;

/**
 * Read-only Kill-Cam view of one wound. Every vector is a fresh clone: mutating a target can never
 * touch wound, blood, organ, decal or X-Ray state.
 */
export interface KillCamWoundTarget {
  /** Stable id across frames ('gun-<shotNumber>' or the stab woundId) */
  readonly id: string;
  readonly source: 'gun' | 'stab';
  readonly entry: Vector3;
  readonly exit: Vector3 | null;
  /** Unit trajectory / thrust direction (into the body) */
  readonly dir: Vector3;
  /** World-space length of the wound track (entry -> exit / end point), always > 0 */
  readonly depth: number;
  /** Normalized timeline t of this wound (1 when it is not the wound owning the timeline) */
  readonly t: number;
  /** True when this wound's timeline is actively advancing (live or replay playback) */
  readonly playing: boolean;
  /** Timeline t where the weapon reaches skin (choreography / slow-mo start) */
  readonly contactT: number;
  /** Timeline t where penetration ends (stab withdraw start; gun exit phase) */
  readonly penetrationEndT: number;
  /** Gun only: ammo behaviour category (null for stab) */
  readonly ammo: KillCamAmmoCategory | null;
  /** Gun only: whether the tracked projectile struck bone */
  readonly hitBone: boolean;
  /**
   * Gun only: read-only sampler of the tracked projectile at timeline t (defaults to the current `t`).
   * Pure f(t): never mutates engine state.
   */
  readonly sampleBullet: KillCamBulletSampler | null;
}

const EPS = 1e-6;

export function isFiniteVec(v: Vector3 | null | undefined): v is Vector3 {
  return !!v && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}

function fromConfig(v: Vec3Config | null | undefined): Vector3 | null {
  if (!v) return null;
  const out = new Vector3(v.x, v.y, v.z);
  return isFiniteVec(out) ? out : null;
}

function clamp01(v: number): number {
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
}

/** Normalized copy of `v`, or `fallback` when `v` is NaN / zero-length */
export function safeNormalize(v: Vector3, fallback: Vector3): Vector3 {
  const len = isFiniteVec(v) ? v.length() : 0;
  return len > EPS ? v.scale(1 / len) : fallback.clone();
}

/** Gun-shot timeline state needed for one shot (read from the engine's visual record) */
export interface GunShotTimeline {
  progress: number;
  playing: boolean;
  ammo?: KillCamAmmoCategory;
  /** Sampler taking an explicit timeline t (0..1) */
  sampleAt?: (t: number) => KillCamBulletState | null;
}

/**
 * One target per shot that struck the character (first hitting projectile / pellet).
 * `timelineByShot` maps shotNumber -> current visual timeline (missing => settled at t = 1).
 */
export function buildGunKillCamTargets(
  reports: readonly ShotReport[],
  timelineByShot: ReadonlyMap<number, GunShotTimeline>
): KillCamWoundTarget[] {
  const out: KillCamWoundTarget[] = [];
  for (const report of reports) {
    const proj = report.projectiles.find((p) => p.hitCharacter && p.entryPoint);
    if (!proj) continue;
    const entry = fromConfig(proj.entryPoint);
    if (!entry) continue;
    const exit = proj.isThroughAndThrough ? fromConfig(proj.exitPoint) : null;
    const end = exit ?? fromConfig(proj.endPoint) ?? fromConfig(proj.deflectionPoint);
    const span = end ? end.subtract(entry) : Vector3.Zero();
    const spanLen = isFiniteVec(span) ? span.length() : 0;
    let dir = spanLen > EPS ? span.scale(1 / spanLen) : null;
    if (!dir) {
      // Fallback: reversed entry surface normal points into the body
      const n = fromConfig(proj.entryNormal);
      dir = n ? safeNormalize(n.scale(-1), new Vector3(0, 0, 1)) : new Vector3(0, 0, 1);
    }
    const tl = timelineByShot.get(report.shotNumber);
    const progress = tl ? clamp01(tl.progress) : 1;
    const sampleAt = tl?.sampleAt;
    out.push({
      id: `gun-${report.shotNumber}`,
      source: 'gun',
      entry,
      exit,
      dir,
      depth: Math.max(0.02, spanLen > EPS ? spanLen : (proj.trackLengthCm || 4) * 0.01),
      t: progress,
      playing: tl ? tl.playing : false,
      contactT: 0.35,
      penetrationEndT: 0.85,
      ammo: tl?.ammo ?? null,
      hitBone: !!proj.hitBone,
      sampleBullet: sampleAt ? (t?: number) => sampleAt(t === undefined ? progress : clamp01(t)) : null,
    });
  }
  return out;
}

/** Plain read-only description of one committed stab wound */
export interface StabWoundSample {
  woundId: string;
  entry: Vector3;
  exit: Vector3 | null;
  forward: Vector3;
  depthWorld: number;
  t: number;
  playing: boolean;
  penetrationEndT: number;
}

export function buildStabKillCamTargets(samples: readonly StabWoundSample[]): KillCamWoundTarget[] {
  const out: KillCamWoundTarget[] = [];
  for (const s of samples) {
    if (!isFiniteVec(s.entry)) continue;
    const exit = isFiniteVec(s.exit) ? s.exit.clone() : null;
    const dir = safeNormalize(s.forward, new Vector3(0, 0, 1));
    const exitLen = exit ? Vector3.Distance(s.entry, exit) : 0;
    const depth = Math.max(0.02, Number.isFinite(exitLen) && exitLen > EPS ? exitLen : s.depthWorld || 0.05);
    out.push({
      id: s.woundId,
      source: 'stab',
      entry: s.entry.clone(),
      exit,
      dir,
      depth,
      t: clamp01(s.t),
      playing: s.playing,
      contactT: 0.25,
      penetrationEndT: Number.isFinite(s.penetrationEndT) ? s.penetrationEndT : 0.75,
      ammo: null,
      hitBone: false,
      sampleBullet: null,
    });
  }
  return out;
}
