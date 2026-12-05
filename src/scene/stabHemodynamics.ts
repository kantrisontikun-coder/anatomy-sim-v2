import {
  type AbstractMesh,
  InstancedMesh,
  Matrix,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  Quaternion,
  type Scene,
  type TransformNode,
  Vector3,
} from '@babylonjs/core';
import type { GraphicsQualityMode, OrganId } from '../types';
import { applyWetSurfaceOptics } from '../bloodMaterialFactory';

/**
 * Stab-mode hemodynamics driven by the deterministic stab timeline `t` in [0, 1]:
 *  - Phase 1 Entry      (contact .. 0.30): seep along the blade seam only, no airborne particles.
 *  - Phase 2 Tamponade  (0.30 .. 0.65):    blade plugs the wound; slow skin-hugging trickle + rare slow drops.
 *  - Phase 3 Withdrawal (0.65 .. 1.00):    tamponade release along the wound normal + heavy downward gush and
 *                                          lower-clothing splatter, scaled by organ/vessel severity
 *                                          (pulsatile bursts for heart / major artery hits).
 * Emission events are pre-baked per wound from a seeded RNG, so scrubbing / replay always shows the same blood.
 * Droplets are GPU instances (1 draw call per material) of a low-poly sphere stretched along their velocity.
 */

export const STAB_PHASE_ENTRY_END = 0.3;
export const STAB_PHASE_TAMPONADE_END = 0.65;

const CONTACT_T = 0.25;
const MAX_FORWARD_STEP_T = 0.06; // larger forward jumps count as a scrub: skipped events are not burst-replayed
const FLOOR_Y = 0.004;
const UP_AXIS = new Vector3(0, 1, 0);

function smooth01(x: number): number {
  const c = Math.max(0, Math.min(1, x));
  return c * c * (3 - 2 * c);
}

/** Deterministic 32-bit string hash -> seed */
export function seedFromString(str: string, salt: number): number {
  let h = (2166136261 ^ salt) >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** Mulberry32 PRNG (deterministic per wound/event) */
export function createSeededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Fraction (0..1) of a stab wound's final surface-blood extent visible at timeline `t`.
 * Used to gate skin trickle ribbons / cloth wicking so they follow the three phases.
 */
export function computeStabPhaseRevealFrac(
  t: number,
  contactT: number,
  withdrawn: boolean,
  penetrationEndT: number
): number {
  if (t < contactT) return 0;
  if (t >= 0.999) return 1;
  const phase2End = Math.max(STAB_PHASE_TAMPONADE_END, Math.min(0.8, penetrationEndT));
  const p1End = Math.max(contactT + 0.02, STAB_PHASE_ENTRY_END);
  const tampEndFrac = withdrawn ? 0.42 : 0.58;
  if (t <= p1End) {
    // Phase 1: seam seep only (tiny)
    return 0.05 * smooth01((t - contactT) / Math.max(0.01, p1End - contactT));
  }
  if (t <= phase2End) {
    // Phase 2: slow skin-hugging downward trickle under tamponade
    return 0.05 + (tampEndFrac - 0.05) * smooth01((t - p1End) / Math.max(0.02, phase2End - p1End));
  }
  // Phase 3: tamponade release surge (steep ease-out) when withdrawn, slow continued trickle when embedded
  const u = Math.max(0, Math.min(1, (t - phase2End) / Math.max(0.02, 1 - phase2End)));
  const eased = withdrawn ? 1 - Math.pow(1 - u, 3.4) : smooth01(u);
  return tampEndFrac + (1 - tampEndFrac) * eased;
}

/**
 * Capillary wicking of blood through clothing (0..1 of the final soaked extent) at timeline `t`.
 * Pure function of `t` (scrubbing back shrinks the patch exactly):
 *  - Phase 1 (contact .. 0.30): blood barely reaches the fabric around the seam.
 *  - Phase 2 (.. 0.65): Washburn-like sqrt(time) capillary spread while the blade plugs the wound.
 *  - Phase 3: embedded -> slow continued wicking; withdrawn -> tamponade release, accelerated soak to 1.
 * `contactT` is the moment the blade crosses this layer (0.25 entry, exitProgress for the exit side).
 */
export function computeStabClothSoakFrac(
  t: number,
  contactT: number,
  withdrawn: boolean,
  severity: number
): number {
  if (t < contactT) return 0;
  const sev = Math.max(0, Math.min(1, severity));
  const entryLike = (tt: number): number => {
    const p1End = STAB_PHASE_ENTRY_END;
    if (tt <= p1End) return 0.1 * smooth01((tt - 0.25) / Math.max(0.01, p1End - 0.25));
    const tampPeak = 0.34 + 0.08 * sev;
    if (tt <= STAB_PHASE_TAMPONADE_END) {
      const u = (tt - p1End) / (STAB_PHASE_TAMPONADE_END - p1End);
      return 0.1 + (tampPeak - 0.1) * Math.sqrt(Math.max(0, u));
    }
    const u = Math.max(0, Math.min(1, (tt - STAB_PHASE_TAMPONADE_END) / (1 - STAB_PHASE_TAMPONADE_END)));
    if (!withdrawn) return tampPeak + (0.6 - tampPeak) * Math.sqrt(u);
    // Withdrawal: wicking accelerates sharply once the blade clears the wound (~t 0.70-0.73)
    const surge = 1 - Math.pow(1 - u, 2.2 + 1.2 * sev);
    return tampPeak + (1 - tampPeak) * surge;
  };
  const base = entryLike(Math.max(0.25, Math.min(1, t)));
  if (contactT <= 0.2501) return Math.max(0, Math.min(1, base));
  // Exit side: same phase curve, gated in after the tip breaches the back wall
  const gate = smooth01((t - contactT) / 0.14);
  return Math.max(0, Math.min(1, base * gate * 0.9));
}

/** Severity 0..1 from the organs / vessels the blade crossed (drives Phase 3 release volume). */
export function computeStabBleedSeverity(
  organIds: readonly OrganId[] | undefined,
  isArterial: boolean,
  depthCm: number
): number {
  let sev = 0.22;
  if (organIds) {
    for (const id of organIds) {
      let s = 0.38;
      if (id === 'heart' || id === 'aorta') s = 1.0;
      else if (id === 'liver' || id === 'spleen' || id === 'kidneys' || id === 'lungs') s = 0.62;
      else if (id === 'brain') s = 0.55;
      if (s > sev) sev = s;
    }
  }
  if (isArterial) sev = Math.max(sev, 0.86);
  sev *= 0.85 + 0.15 * Math.min(1, depthCm / 12);
  return Math.max(0.1, Math.min(1, sev));
}

type EventSite = 'entry' | 'exit';
type EventGate = 'always' | 'embedded' | 'withdrawn';

interface HemoEvent {
  readonly t: number;
  readonly site: EventSite;
  readonly gate: EventGate;
  readonly count: number;
  readonly speed: number;
  readonly spreadRad: number;
  /** Downward bias added to the wound normal (0 = straight out, 1+ = mostly falling) */
  readonly downBias: number;
  readonly upBias: number;
  readonly radius: number;
  readonly arterial: boolean;
  readonly seed: number;
}

interface HemoTrack {
  readonly woundId: string;
  readonly entryLocal: Vector3;
  readonly entryNormalLocal: Vector3;
  exitLocal: Vector3 | null;
  exitNormalLocal: Vector3 | null;
  exitProgress: number;
  readonly severity: number;
  readonly pulsatile: boolean;
  readonly events: HemoEvent[];
  lastT: number;
  timelineActive: boolean;
}

interface StretchedDroplet {
  readonly mesh: InstancedMesh;
  readonly woundId: string;
  readonly velocity: Vector3;
  readonly radius: number;
  age: number;
  readonly lifetime: number;
  readonly gravity: number;
  readonly drag: number;
}

export interface StabHemoWoundInput {
  readonly woundId: string;
  readonly entryPoint: Vector3;
  readonly entryNormal: Vector3;
  readonly isArterial: boolean;
  readonly depthCm: number;
  readonly hitOrganIds?: readonly OrganId[];
}

export class StabHemodynamics {
  private readonly bodyRoot: TransformNode;
  private readonly worldRoot: TransformNode;
  private readonly matVenous: PBRMaterial;
  private readonly matArterial: PBRMaterial;
  private readonly baseVenous: Mesh;
  private readonly baseArterial: Mesh;
  private readonly tracks = new Map<string, HemoTrack>();
  private readonly droplets: StretchedDroplet[] = [];
  private graphicsMode: GraphicsQualityMode = 'high';
  private dropSeq = 0;

  // Zero-alloc scratch
  private readonly sOrigin = Vector3.Zero();
  private readonly sNormal = Vector3.Zero();
  private readonly sDir = Vector3.Zero();
  private readonly sU = Vector3.Zero();
  private readonly sV = Vector3.Zero();
  private readonly sRef = Vector3.Zero();
  private readonly sStep = Vector3.Zero();
  private readonly sInv = new Matrix();

  constructor(scene: Scene, bodyRoot: TransformNode, worldRoot: TransformNode) {
    this.bodyRoot = bodyRoot;
    this.worldRoot = worldRoot;

    // Glossy, dark, wet blood (deoxygenated venous vs brighter oxygenated arterial)
    this.matVenous = new PBRMaterial('mat_stab_droplet_wet_venous', scene);
    applyWetSurfaceOptics(this.matVenous, scene, {
      hexColor: '#3A0206',
      roughness: 0.12,
      clearCoatIntensity: 1.0,
      clearCoatRoughness: 0.03,
      envIntensity: 1.5,
    });
    this.matArterial = new PBRMaterial('mat_stab_droplet_wet_arterial', scene);
    applyWetSurfaceOptics(this.matArterial, scene, {
      hexColor: '#5E040C',
      roughness: 0.1,
      clearCoatIntensity: 1.0,
      clearCoatRoughness: 0.03,
      envIntensity: 1.5,
    });

    // Unit-diameter low-poly source spheres; droplets are instances (shared geometry + 1 draw call each)
    this.baseVenous = MeshBuilder.CreateSphere('stab_droplet_src_venous', { diameter: 1, segments: 4 }, scene);
    this.baseArterial = MeshBuilder.CreateSphere('stab_droplet_src_arterial', { diameter: 1, segments: 4 }, scene);
    for (const [base, mat] of [
      [this.baseVenous, this.matVenous],
      [this.baseArterial, this.matArterial],
    ] as const) {
      base.material = mat;
      base.isPickable = false;
      base.isVisible = false;
      base.parent = worldRoot;
      base.metadata = { isBloodVisual: true };
      base.alwaysSelectAsActiveMesh = false;
    }
  }

  setGraphicsMode(mode: GraphicsQualityMode): void {
    this.graphicsMode = mode;
  }

  /** Registers a stab wound at puncture and pre-bakes its deterministic emission schedule. */
  registerWound(input: StabHemoWoundInput): void {
    this.removeWound(input.woundId);
    this.bodyRoot.computeWorldMatrix(true);
    this.bodyRoot.getWorldMatrix().invertToRef(this.sInv);
    const entryLocal = Vector3.TransformCoordinates(input.entryPoint, this.sInv);
    const nLocal = Vector3.TransformNormal(input.entryNormal, this.sInv);
    if (nLocal.lengthSquared() < 1e-8) nLocal.set(0, 0, 1);
    nLocal.normalize();

    const severity = computeStabBleedSeverity(input.hitOrganIds, input.isArterial, input.depthCm);
    const pulsatile =
      input.isArterial ||
      Boolean(input.hitOrganIds?.some((id) => id === 'heart' || id === 'aorta'));

    const track: HemoTrack = {
      woundId: input.woundId,
      entryLocal,
      entryNormalLocal: nLocal,
      exitLocal: null,
      exitNormalLocal: null,
      exitProgress: 2,
      severity,
      pulsatile,
      events: [],
      lastT: CONTACT_T,
      timelineActive: true,
    };
    this.bakeEvents(track);
    this.tracks.set(input.woundId, track);
  }

  /** Adds the perforating exit wound (blade tip breach) to an existing track. */
  registerExit(woundId: string, exitPoint: Vector3, exitNormal: Vector3): void {
    const track = this.tracks.get(woundId);
    if (!track) return;
    this.bodyRoot.computeWorldMatrix(true);
    this.bodyRoot.getWorldMatrix().invertToRef(this.sInv);
    track.exitLocal = Vector3.TransformCoordinates(exitPoint, this.sInv);
    const n = Vector3.TransformNormal(exitNormal, this.sInv);
    if (n.lengthSquared() < 1e-8) n.set(0, 0, -1);
    track.exitNormalLocal = n.normalize();
  }

  hasWound(woundId: string): boolean {
    return this.tracks.has(woundId);
  }

  /** True while the wound's timeline (live thrust or replay scrub) is mid-flight: realtime emitters stay silent. */
  isTimelineActive(woundId: string): boolean {
    return this.tracks.get(woundId)?.timelineActive ?? false;
  }

  getSeverity(woundId: string): number {
    return this.tracks.get(woundId)?.severity ?? 0;
  }

  isPulsatile(woundId: string): boolean {
    return this.tracks.get(woundId)?.pulsatile ?? false;
  }

  /**
   * Pure timeline sync. Fires every pre-baked event in (lastT, t]; rewinds / scrub jumps clear this wound's
   * airborne droplets without re-firing skipped events, so any `t` always renders the same blood state.
   */
  sync(woundId: string, tRaw: number, withdrawn: boolean, exitProgress: number): void {
    const track = this.tracks.get(woundId);
    if (!track) return;
    const t = Math.max(0, Math.min(1, tRaw));
    track.exitProgress = exitProgress;

    const isRewind = t < track.lastT - 1e-4;
    const isJump = t - track.lastT > MAX_FORWARD_STEP_T;
    if (isRewind) {
      // Rewind: droplets spawned after the new t must vanish (they re-fire deterministically on forward play)
      this.clearDroplets(woundId);
    } else if (!isJump) {
      for (let i = 0; i < track.events.length; i++) {
        const ev = track.events[i];
        if (ev.t <= track.lastT || ev.t > t) continue;
        if (ev.gate === 'withdrawn' && !withdrawn) continue;
        if (ev.gate === 'embedded' && withdrawn) continue;
        if (ev.site === 'exit' && (!track.exitLocal || ev.t < exitProgress)) continue;
        this.fireEvent(track, ev);
      }
    }
    track.lastT = t;
    track.timelineActive = t < 0.999;
  }

  /** Marks the timeline finished (t = 1) without firing anything (restore after replay). */
  finishTimeline(woundId: string): void {
    const track = this.tracks.get(woundId);
    if (!track) return;
    track.lastT = 1;
    track.timelineActive = false;
  }

  /** Realtime (post-timeline) drip / pulsatile spurt from a stab wound site, as stretched droplets. */
  spawnRealtime(
    originWorld: Vector3,
    dirWorld: Vector3,
    count: number,
    spreadRad: number,
    speed: number,
    arterial: boolean,
    radius: number,
    woundId: string
  ): void {
    this.spawnBurst(originWorld, dirWorld, count, spreadRad, speed, arterial, radius, woundId, Math.random);
  }

  update(dt: number): void {
    if (this.droplets.length === 0) return;
    const step = Math.min(0.05, Math.max(0, dt));
    for (let i = this.droplets.length - 1; i >= 0; i--) {
      const d = this.droplets[i];
      d.age += step;
      const m = d.mesh;
      if (d.age >= d.lifetime || m.position.y <= FLOOR_Y || m.isDisposed()) {
        if (!m.isDisposed()) m.dispose(false, false);
        this.droplets.splice(i, 1);
        continue;
      }
      d.velocity.y -= d.gravity * step;
      const dragK = Math.max(0, 1 - d.drag * step);
      d.velocity.scaleInPlace(dragK);
      this.sStep.copyFrom(d.velocity).scaleInPlace(step);
      m.position.addInPlace(this.sStep);
      this.orientStretched(m, d.velocity, d.radius);
    }
  }

  removeWound(woundId: string): void {
    this.clearDroplets(woundId);
    this.tracks.delete(woundId);
  }

  clearDroplets(woundId?: string): void {
    for (let i = this.droplets.length - 1; i >= 0; i--) {
      const d = this.droplets[i];
      if (woundId !== undefined && d.woundId !== woundId) continue;
      if (!d.mesh.isDisposed()) d.mesh.dispose(false, false);
      this.droplets.splice(i, 1);
    }
  }

  clearAll(): void {
    this.clearDroplets();
    this.tracks.clear();
  }

  dispose(): void {
    this.clearAll();
    this.baseVenous.dispose(false, false);
    this.baseArterial.dispose(false, false);
    this.matVenous.reflectionTexture = null; // shared studio cube: never disposed here
    this.matArterial.reflectionTexture = null;
    this.matVenous.dispose(false, false);
    this.matArterial.dispose(false, false);
  }

  // ------------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------------

  private bakeEvents(track: HemoTrack): void {
    const rng = createSeededRng(seedFromString(track.woundId, 0x5eed));
    const sev = track.severity;
    const smooth = this.graphicsMode === 'smooth';
    const ev = (e: Omit<HemoEvent, 'seed'>) => track.events.push({ ...e, seed: (rng() * 4294967296) >>> 0 });

    // Phase 1 (contact .. 0.30): seam seep is surface-only (ribbons/cloth); no airborne droplets.

    // Phase 2 (0.30 .. 0.65): rare, slow, heavy drops falling off the lower lip of the plugged wound
    const p2Drops = sev >= 0.6 ? 3 : 2;
    for (let i = 0; i < p2Drops; i++) {
      const base = STAB_PHASE_ENTRY_END + ((i + 0.7) / (p2Drops + 0.4)) * (STAB_PHASE_TAMPONADE_END - STAB_PHASE_ENTRY_END);
      ev({
        t: base + (rng() - 0.5) * 0.03,
        site: i === p2Drops - 1 ? 'exit' : 'entry',
        gate: 'always',
        count: 1,
        speed: 0.05 + rng() * 0.05,
        spreadRad: 0.12,
        downBias: 3.5,
        upBias: 0,
        radius: 0.0036 + rng() * 0.0012,
        arterial: false,
      });
      if (i === p2Drops - 1) {
        // Duplicate for the entry when there is no exit wound (exit events are skipped then)
        ev({
          t: base + 0.012,
          site: 'entry',
          gate: 'always',
          count: 1,
          speed: 0.05,
          spreadRad: 0.1,
          downBias: 3.5,
          upBias: 0,
          radius: 0.0034,
          arterial: false,
        });
      }
    }

    // Embedded blade (no withdrawal in timeline): tamponade continues -> a few more slow drops
    for (const tt of [0.74, 0.86, 0.97]) {
      ev({
        t: tt + (rng() - 0.5) * 0.02,
        site: 'entry',
        gate: 'embedded',
        count: 1,
        speed: 0.06,
        spreadRad: 0.12,
        downBias: 3.0,
        upBias: 0,
        radius: 0.0037,
        arterial: false,
      });
    }

    // Phase 3 (0.65 .. 1.0) withdrawal: pressure release along the wound normal, scaled by severity
    const releaseCount = Math.max(3, Math.round((smooth ? 4 : 7) + sev * (smooth ? 6 : 14)));
    const releaseT = STAB_PHASE_TAMPONADE_END + 0.075; // blade edge clears skin (withdraw starts at 0.70)
    ev({
      t: releaseT,
      site: 'entry',
      gate: 'withdrawn',
      count: releaseCount,
      speed: 0.38 + 1.1 * sev,
      spreadRad: 0.2 + 0.1 * (1 - sev),
      downBias: 0.35,
      upBias: 0,
      radius: 0.0038 + 0.002 * sev,
      arterial: track.pulsatile,
    });
    // Heavy downward gush: the released column of blood pours over skin / clothing below the wound
    ev({
      t: releaseT + 0.012,
      site: 'entry',
      gate: 'withdrawn',
      count: Math.max(2, Math.round((smooth ? 2 : 3) + sev * (smooth ? 3 : 6))),
      speed: 0.16 + 0.3 * sev,
      spreadRad: 0.22,
      downBias: 1.6,
      upBias: 0,
      radius: 0.0048 + 0.0018 * sev,
      arterial: false,
    });
    // Splatter fan onto the lower clothing (forward + down), proportional to organ / vessel severity
    ev({
      t: releaseT + 0.03,
      site: 'entry',
      gate: 'withdrawn',
      count: Math.max(2, Math.round((smooth ? 2 : 3) + sev * (smooth ? 4 : 8))),
      speed: 0.3 + 0.7 * sev,
      spreadRad: 0.5,
      downBias: 0.9,
      upBias: 0,
      radius: 0.0032 + 0.0014 * sev,
      arterial: track.pulsatile,
    });
    ev({
      t: releaseT + 0.02,
      site: 'exit',
      gate: 'withdrawn',
      count: Math.max(2, Math.round(releaseCount * 0.6)),
      speed: 0.26 + 0.7 * sev,
      spreadRad: 0.26,
      downBias: 0.6,
      upBias: 0,
      radius: 0.0036 + 0.0014 * sev,
      arterial: track.pulsatile,
    });
    // Post-release flow: heavier drops streaming off the open wound (more for organ / vessel hits)
    for (const tt of [0.78, 0.84, 0.9, 0.96]) {
      ev({
        t: tt + (rng() - 0.5) * 0.02,
        site: 'entry',
        gate: 'withdrawn',
        count: (smooth ? 1 : 2) + Math.round(sev * (smooth ? 1 : 2)),
        speed: 0.1 + 0.14 * sev,
        spreadRad: 0.18,
        downBias: 2.4,
        upBias: 0,
        radius: 0.0042 + 0.0012 * sev,
        arterial: false,
      });
    }
    // Subtle pulsatile bursts (heart / major artery): systolic jets decaying with pressure loss
    if (track.pulsatile) {
      const pulses: readonly [number, number][] = [
        [0.79, 0.72],
        [0.88, 0.55],
        [0.97, 0.4],
      ];
      for (const [tt, k] of pulses) {
        ev({
          t: tt,
          site: 'entry',
          gate: 'withdrawn',
          count: Math.max(2, Math.round(releaseCount * k * 0.7)),
          speed: (0.55 + 0.85 * sev) * (0.6 + 0.4 * k),
          spreadRad: 0.14,
          downBias: 0.1,
          upBias: 0.14,
          radius: 0.0036,
          arterial: true,
        });
      }
    }
    track.events.sort((a, b) => a.t - b.t);
  }

  private fireEvent(track: HemoTrack, ev: HemoEvent): void {
    const local = ev.site === 'exit' ? track.exitLocal : track.entryLocal;
    const nLocal = ev.site === 'exit' ? track.exitNormalLocal : track.entryNormalLocal;
    if (!local || !nLocal) return;
    const wm = this.bodyRoot.getWorldMatrix();
    Vector3.TransformCoordinatesToRef(local, wm, this.sOrigin);
    Vector3.TransformNormalToRef(nLocal, wm, this.sNormal);
    if (this.sNormal.lengthSquared() < 1e-8) this.sNormal.set(0, 0, 1);
    this.sNormal.normalize();

    // Slow drops leave from the lower lip of the slit; spurts leave from the wound centre
    const lip = ev.downBias >= 2 ? 0.006 : 0;
    this.sOrigin.addInPlaceFromFloats(
      this.sNormal.x * 0.005,
      this.sNormal.y * 0.005 - lip,
      this.sNormal.z * 0.005
    );
    this.sDir.copyFrom(this.sNormal).addInPlaceFromFloats(0, ev.upBias - ev.downBias, 0);
    if (this.sDir.lengthSquared() < 1e-8) this.sDir.set(0, -1, 0);
    this.sDir.normalize();

    const count = this.graphicsMode === 'smooth' ? Math.max(1, Math.ceil(ev.count * 0.6)) : ev.count;
    this.spawnBurst(
      this.sOrigin,
      this.sDir,
      count,
      ev.spreadRad,
      ev.speed,
      ev.arterial,
      ev.radius,
      track.woundId,
      createSeededRng(ev.seed)
    );
  }

  private spawnBurst(
    origin: Vector3,
    dir: Vector3,
    count: number,
    spreadRad: number,
    speedBase: number,
    arterial: boolean,
    radiusBase: number,
    woundId: string,
    rng: () => number
  ): void {
    const maxDroplets = this.graphicsMode === 'smooth' ? 32 : 80;
    this.sDir.copyFrom(dir).normalize();
    if (Math.abs(this.sDir.y) < 0.9) this.sRef.set(0, 1, 0);
    else this.sRef.set(1, 0, 0);
    Vector3.CrossToRef(this.sDir, this.sRef, this.sU);
    this.sU.normalize();
    Vector3.CrossToRef(this.sDir, this.sU, this.sV);
    this.sV.normalize();
    const base = arterial ? this.baseArterial : this.baseVenous;

    for (let i = 0; i < count; i++) {
      while (this.droplets.length >= maxDroplets) {
        const oldest = this.droplets.shift();
        if (oldest && !oldest.mesh.isDisposed()) oldest.mesh.dispose(false, false);
      }
      const ang = rng() * Math.PI * 2;
      const cone = (0.15 + rng() * 0.85) * spreadRad;
      const sc = Math.sin(cone);
      const vel = new Vector3(
        this.sDir.x + (this.sU.x * Math.cos(ang) + this.sV.x * Math.sin(ang)) * sc,
        this.sDir.y + (this.sU.y * Math.cos(ang) + this.sV.y * Math.sin(ang)) * sc,
        this.sDir.z + (this.sU.z * Math.cos(ang) + this.sV.z * Math.sin(ang)) * sc
      ).normalize();
      vel.scaleInPlace(speedBase * (0.55 + rng() * 0.75));
      const radius = radiusBase * (0.7 + rng() * 0.7);

      const inst = base.createInstance(`stab_drop_${this.dropSeq++}`);
      inst.parent = this.worldRoot;
      inst.isPickable = false;
      inst.metadata = { isBloodVisual: true };
      inst.position.copyFrom(origin);
      inst.rotationQuaternion = new Quaternion();
      this.orientStretched(inst, vel, radius);

      this.droplets.push({
        mesh: inst,
        woundId,
        velocity: vel,
        radius,
        age: 0,
        lifetime: 1.1 + rng() * 0.5,
        gravity: 9.0,
        drag: 0.35,
      });
    }
  }

  /** Volume-preserving stretch along the velocity vector (falling teardrop / streak look). */
  private orientStretched(m: AbstractMesh, velocity: Vector3, radius: number): void {
    const speed = velocity.length();
    const stretch = Math.min(3.2, 1 + speed * 1.25);
    const thin = 1 / Math.sqrt(stretch);
    const d = radius * 2;
    m.scaling.set(d * thin, d * stretch, d * thin);
    if (speed > 1e-5 && m.rotationQuaternion) {
      this.sStep.copyFrom(velocity).scaleInPlace(1 / speed);
      Quaternion.FromUnitVectorsToRef(UP_AXIS, this.sStep, m.rotationQuaternion);
    }
  }
}
