import { Quaternion, Vector3 } from '@babylonjs/core';
import type { ModelWorldBounds, SeverSubRegion, SeverableZoneId } from '../dismembermentEngine';
import type { BuiltOrgansRig } from './organBuilder';

/** Normalized phase boundaries for the 4-phase biomechanical slice choreography. */
export const SLICE_PHASE_T = {
  /** Phase 1 (0.00–0.22): Wind-up strictly outside the torso/zone bounding box. */
  entry: 0.22,
  /** Phase 2 (0.22–0.38): Entry & tangential draw-cut with progressive crimson incision slit. */
  drawEnd: 0.38,
  /** Phase 3 (0.38–0.74): Layered tissue cleave (aorta jet + spine resistance) to rear exit. */
  exit: 0.74,
  /** Phase 4a (0.74–0.78): Brief inertial lag before the upper mass starts sliding. */
  hangEnd: 0.78,
  /** Phase 4b (0.78–0.89): Blood-lubricated slide along the cut-plane gravity slope v_slide. */
  slideEnd: 0.89,
} as const;

export type SlicePhaseId = 'windup' | 'entry_draw' | 'cleave' | 'inertial_slide';

export interface SlicePoseSample {
  readonly u: number;
  readonly pos: Vector3;
  readonly rot: Quaternion;
}

/**
 * Read-only per-frame biomechanical slice state updated inside `applySliceAt(t, plan)`.
 * Exported as a stable hook for PR 2 (GPU vertex-shader skin indentation / deformation plugin)
 * so future shaders can subscribe cleanly without refactoring `SlashController`.
 */
export interface SliceFrameState {
  readonly isActive: boolean;
  readonly t: number;
  /** Nonlinear cut-through progress s(t) in [0, 1] across entry -> rear exit (0 during windup, 1 after exit). */
  readonly s: number;
  readonly phase: SlicePhaseId;
  /** World-space cutting edge contact point along the cut plane. */
  readonly bladeEdgeWorld: Vector3;
  /** Unit vector pointing in the blade's instantaneous travel direction. */
  readonly bladeTravelDir: Vector3;
  /** Unit vector along the katana's draw-cut tangent axis. */
  readonly bladeTangentDir: Vector3;
  readonly cutPlanePoint: Vector3;
  readonly cutPlaneNormal: Vector3;
  /** True once the blade clears the rear exit (t >= tExit). */
  readonly hasClearedExit: boolean;
  /** True while the blade edge is grinding through cortical bone around tSpine. */
  readonly isCrossingSpine: boolean;
  /** True once the blade has crossed the aorta/major vessel depth (t >= tAorta). */
  readonly hasCrossedAorta: boolean;
  /** Lateral micro-vibration offset (metres) induced by cortical bone resistance. */
  readonly microVibrationOffset: number;
}

/** Mutable backing object for zero-allocation updates inside `applySliceAt`. */
export interface MutableSliceFrameState {
  isActive: boolean;
  t: number;
  s: number;
  phase: SlicePhaseId;
  readonly bladeEdgeWorld: Vector3;
  readonly bladeTravelDir: Vector3;
  readonly bladeTangentDir: Vector3;
  readonly cutPlanePoint: Vector3;
  readonly cutPlaneNormal: Vector3;
  hasClearedExit: boolean;
  isCrossingSpine: boolean;
  hasCrossedAorta: boolean;
  microVibrationOffset: number;
}

export function createIdleSliceFrameState(): MutableSliceFrameState {
  return {
    isActive: false,
    t: 0,
    s: 0,
    phase: 'windup',
    bladeEdgeWorld: Vector3.Zero(),
    bladeTravelDir: new Vector3(0, 0, -1),
    bladeTangentDir: new Vector3(1, 0, 0),
    cutPlanePoint: Vector3.Zero(),
    cutPlaneNormal: Vector3.Up(),
    hasClearedExit: false,
    isCrossingSpine: false,
    hasCrossedAorta: false,
    microVibrationOffset: 0,
  };
}

/**
 * Immutable precomputed biomechanical slice plan.
 * Every frame of live slow-mo playback, pause, and forward/backward scrubbing is evaluated purely from
 * `(t, plan)` with zero physics drift.
 */
export interface SlicePlan {
  readonly zone: SeverableZoneId;
  readonly subRegion: SeverSubRegion;
  readonly cutPlanePoint: Vector3;
  /** Unit normal pointing from lower/standing body into the upper/severed piece. */
  readonly cutPlaneNormal: Vector3;
  /** Unit forward sweep vector from entry surface through the body to the rear exit. */
  readonly sweepForward: Vector3;
  /** Unit lateral draw-cut tangent in the cut plane (`cross(cutPlaneNormal, sweepForward)`). */
  readonly sweepSide: Vector3;
  /** Wind-up start point strictly outside the expanded body bounding box. */
  readonly windupStartTip: Vector3;
  /** Wind-up mid Bezier control point strictly outside the expanded body bounding box. */
  readonly windupMidTip: Vector3;
  /** Front/side entry point on the body perimeter. */
  readonly entryPoint: Vector3;
  /** Rear exit point cleanly past the back surface of the body. */
  readonly exitPoint: Vector3;
  /** Follow-through stop point well past the rear exit. */
  readonly followThroughTip: Vector3;
  /** Total linear cleave distance from entryPoint to exitPoint (metres). */
  readonly cleaveDistance: number;
  /** Phase timestamps (all normalized in [0, 1]). */
  readonly tEntry: number;
  readonly tDrawEnd: number;
  readonly tExit: number;
  readonly tHangEnd: number;
  readonly tSlideEnd: number;
  /** Normalized depth s in [0, 1] and corresponding normalized time t where the blade crosses major vessels. */
  readonly sAorta: number;
  readonly tAorta: number;
  readonly aortaWorldPos: Vector3;
  readonly aortaJetDir: Vector3;
  /** Normalized depth s in [0, 1] and corresponding normalized time t where the blade crosses spine/bone. */
  readonly sSpine: number;
  readonly tSpine: number;
  readonly spineBandHalfWidthS: number;
  /** 96-sample monotonic tissue-resistance LUT mapping normalized cleave time u in [0, 1] -> cut depth s in [0, 1]. */
  readonly progressLut: Float32Array;
  /** 96-sample normalized blade speed ds/du (drops 40-60% inside the cortical bone band). */
  readonly speedLut: Float32Array;
  /** Cut-plane gravity slope acceleration `v_slide = g - dot(g, n) * n` (m/s²). */
  readonly vSlide: Vector3;
  /** Effective unit direction along which the severed upper mass slides on the wet cut plane. */
  readonly slideDir: Vector3;
  /** Steepness factor [0..1] derived from |v_slide| / |g| (0 = horizontal flat cut, 1 = steep slope). */
  readonly slopeFactor: number;
  /** Precomputed 64-sample deterministic Phase 4 pose LUT (populated once sever COM & hull bounds are known). */
  readonly fallPoseLut: readonly SlicePoseSample[];
}

export interface BuildSlicePlanParams {
  readonly zone: SeverableZoneId;
  readonly subRegion: SeverSubRegion;
  readonly cutPlanePoint: Vector3;
  readonly cutPlaneNormal: Vector3;
  readonly slashDirection: Vector3;
  readonly cutDir: Vector3;
  readonly arcPoints: readonly Vector3[];
  readonly modelBounds: ModelWorldBounds;
  readonly organsRig?: BuiltOrgansRig | null;
}

export interface BuildFallPoseLutParams {
  readonly plan: SlicePlan;
  readonly initialCom: Vector3;
  readonly initialRot: Quaternion;
  readonly hullPoints: readonly Vector3[];
  readonly floorY: number;
  readonly flatRestHeight: number;
  readonly worldScale: number;
}

export interface EvaluatedBladeSample {
  readonly phase: SlicePhaseId;
  readonly s: number;
  readonly speedNorm: number;
  readonly arcSwingAngleRad: number;
  readonly drawRollRad: number;
  readonly microVibrationOffset: number;
  readonly isCrossingSpine: boolean;
  readonly hasCrossedAorta: boolean;
  readonly hasClearedExit: boolean;
  readonly incisionReveal01: number;
  readonly bladeStain01: number;
}

const RESISTANCE_LUT_SAMPLES = 96;
const FALL_LUT_SAMPLES = 64;
const GRAVITY_Y = -9.81;

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep01(v: number): number {
  const x = clamp01(v);
  return x * x * (3 - 2 * x);
}

/**
 * Intersects a line `origin + d * dir` with an axis-aligned box `[min, max]`, returning `[dMin, dMax]`
 * (possibly negative if origin is inside the box) or null when the line misses the box.
 */
function lineAabbInterval(
  origin: Vector3,
  dir: Vector3,
  min: Vector3,
  max: Vector3
): [number, number] | null {
  let t0 = -Infinity;
  let t1 = Infinity;
  const o = [origin.x, origin.y, origin.z];
  const d = [dir.x, dir.y, dir.z];
  const lo = [min.x, min.y, min.z];
  const hi = [max.x, max.y, max.z];
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-8) {
      if (o[i] < lo[i] || o[i] > hi[i]) return null;
      continue;
    }
    let a = (lo[i] - o[i]) / d[i];
    let b = (hi[i] - o[i]) / d[i];
    if (a > b) {
      const tmp = a;
      a = b;
      b = tmp;
    }
    t0 = Math.max(t0, a);
    t1 = Math.min(t1, b);
    if (t0 > t1) return null;
  }
  return [t0, t1];
}

/**
 * Tighter anatomical cross-section AABB for the target zone around `planePoint` so A-pose arms
 * don't bloat a torso cut box, while torso wind-up STILL clears the full outer torso envelope.
 */
function computeZoneSectionBounds(
  zone: SeverableZoneId,
  planePoint: Vector3,
  modelBounds: ModelWorldBounds
): { readonly sectionMin: Vector3; readonly sectionMax: Vector3; readonly safetyMin: Vector3; readonly safetyMax: Vector3 } {
  const height = Math.max(0.5, modelBounds.max.y - modelBounds.min.y);
  const scale = height / 1.62;
  const cx = (modelBounds.min.x + modelBounds.max.x) * 0.5;
  const cz = (modelBounds.min.z + modelBounds.max.z) * 0.5;
  const halfZ = Math.max(0.11 * scale, (modelBounds.max.z - modelBounds.min.z) * 0.5);

  let halfX = 0.165 * scale;
  let boxCx = cx;
  let boxCz = cz;
  let boxHalfZ = Math.min(0.155 * scale, halfZ);

  if (zone === 'neck_head') {
    halfX = 0.068 * scale;
    boxHalfZ = 0.068 * scale;
  } else if (zone === 'left_arm' || zone === 'right_arm') {
    boxCx = planePoint.x;
    boxCz = planePoint.z;
    halfX = 0.06 * scale;
    boxHalfZ = 0.06 * scale;
  } else if (zone === 'left_leg' || zone === 'right_leg') {
    boxCx = planePoint.x;
    boxCz = planePoint.z;
    halfX = 0.082 * scale;
    boxHalfZ = 0.082 * scale;
  }

  const bandY = 0.14 * scale;
  const sectionMin = new Vector3(boxCx - halfX, planePoint.y - bandY, boxCz - boxHalfZ);
  const sectionMax = new Vector3(boxCx + halfX, planePoint.y + bandY, boxCz + boxHalfZ);

  // Safety envelope for wind-up clearance (always encompasses full torso/shoulder width on torso cuts)
  const safetyHalfX = zone === 'torso_waist' ? Math.max(halfX + 0.08 * scale, 0.24 * scale) : halfX + 0.06 * scale;
  const safetyHalfZ = boxHalfZ + 0.07 * scale;
  const safetyMin = new Vector3(boxCx - safetyHalfX, planePoint.y - bandY * 1.5, boxCz - safetyHalfZ);
  const safetyMax = new Vector3(boxCx + safetyHalfX, planePoint.y + bandY * 1.5, boxCz + safetyHalfZ);

  return { sectionMin, sectionMax, safetyMin, safetyMax };
}

/** Projects an organ mesh group's world center onto the cut line [entryPoint -> exitPoint] -> s in [0, 1]. */
function resolveOrganDepthS(
  organsRig: BuiltOrgansRig | null | undefined,
  organIds: readonly string[],
  entryPoint: Vector3,
  sweepForward: Vector3,
  cleaveDistance: number,
  fallbackS: number
): { readonly s: number; readonly worldPos: Vector3 } {
  if (organsRig && cleaveDistance > 1e-4) {
    let sumX = 0;
    let sumY = 0;
    let sumZ = 0;
    let count = 0;
    for (const id of organIds) {
      const list = (organsRig.organMeshes as Record<string, readonly { isDisposed(): boolean; getBoundingInfo(): { boundingBox: { centerWorld: Vector3 } } }[]>)[id];
      if (!list) continue;
      for (const m of list) {
        if (!m || m.isDisposed()) continue;
        const c = m.getBoundingInfo().boundingBox.centerWorld;
        if (!Number.isFinite(c.x) || !Number.isFinite(c.y) || !Number.isFinite(c.z)) continue;
        sumX += c.x;
        sumY += c.y;
        sumZ += c.z;
        count++;
      }
    }
    if (count > 0) {
      const avg = new Vector3(sumX / count, sumY / count, sumZ / count);
      const projDist = Vector3.Dot(avg.subtract(entryPoint), sweepForward);
      const s = Math.max(0.24, Math.min(0.84, projDist / cleaveDistance));
      const onCutPos = entryPoint.add(sweepForward.scale(s * cleaveDistance));
      return { s, worldPos: onCutPos };
    }
  }
  const s = Math.max(0.24, Math.min(0.84, fallbackS));
  return { s, worldPos: entryPoint.add(sweepForward.scale(s * cleaveDistance)) };
}

/**
 * Builds the 96-sample nonlinear tissue-resistance LUT mapping normalized cleave time u in [0, 1] -> depth s in [0, 1].
 * Drops instantaneous blade speed by ~52% (within 40–60% cortical bone resistance spec) while crossing `sSpine`.
 */
function buildTissueResistanceLut(
  sSpine: number,
  spineBandHalfWidthS: number
): { readonly progressLut: Float32Array; readonly speedLut: Float32Array } {
  const N = RESISTANCE_LUT_SAMPLES;
  const ds = 1 / (N - 1);
  // Cumulative time tau(s) = integral_0^s dt/ds ds = integral (1 / v(s)) ds
  const tauAtS = new Float64Array(N);
  const velAtS = new Float64Array(N);

  const inv2SigmaSq = 1 / Math.max(1e-4, 2 * spineBandHalfWidthS * spineBandHalfWidthS);
  for (let i = 0; i < N; i++) {
    const s = i * ds;
    // Slight entry skin bite resistance around s ~ 0.06, fast soft-tissue sweep, 52% drop across cortical bone
    const entryDrag = 0.16 * Math.exp(-((s - 0.06) * (s - 0.06)) / (2 * 0.05 * 0.05));
    const boneDrag = 0.52 * Math.exp(-((s - sSpine) * (s - sSpine)) * inv2SigmaSq);
    const exitBoost = s > sSpine + spineBandHalfWidthS ? 0.12 * smoothstep01((s - sSpine) / Math.max(0.12, 1 - sSpine)) : 0;
    const v = Math.max(0.38, 1.0 - entryDrag - boneDrag + exitBoost);
    velAtS[i] = v;
    if (i > 0) {
      const invVAvg = 0.5 * (1 / velAtS[i - 1] + 1 / v);
      tauAtS[i] = tauAtS[i - 1] + invVAvg * ds;
    }
  }

  const totalTau = Math.max(1e-6, tauAtS[N - 1]);
  for (let i = 0; i < N; i++) {
    tauAtS[i] /= totalTau;
  }

  // Invert tau(s) -> s(u) onto uniform u grid in [0, 1]
  const progressLut = new Float32Array(N);
  const speedLut = new Float32Array(N);
  let cursor = 0;
  for (let i = 0; i < N; i++) {
    const u = i / (N - 1);
    while (cursor < N - 2 && tauAtS[cursor + 1] < u) {
      cursor++;
    }
    const t0 = tauAtS[cursor];
    const t1 = tauAtS[cursor + 1];
    const frac = t1 > t0 ? (u - t0) / (t1 - t0) : 0;
    const sVal = (cursor + Math.max(0, Math.min(1, frac))) * ds;
    progressLut[i] = Math.max(0, Math.min(1, sVal));
    const vInterp = velAtS[cursor] + (velAtS[cursor + 1] - velAtS[cursor]) * frac;
    speedLut[i] = vInterp;
  }
  progressLut[0] = 0;
  progressLut[N - 1] = 1;
  return { progressLut, speedLut };
}

/** Finds normalized time u in [0, 1] where progressLut(u) === targetS. */
function findLutUForS(progressLut: Float32Array, targetS: number): number {
  const n = progressLut.length;
  const s = clamp01(targetS);
  for (let i = 1; i < n; i++) {
    if (progressLut[i] >= s) {
      const s0 = progressLut[i - 1];
      const s1 = progressLut[i];
      const frac = s1 > s0 ? (s - s0) / (s1 - s0) : 0;
      return (i - 1 + frac) / (n - 1);
    }
  }
  return 1;
}

/** Precomputes an immutable biomechanical SlicePlan from the user's slash geometry and body/organ bounds. */
export function buildSlicePlan(params: BuildSlicePlanParams): SlicePlan {
  const cutPlaneNormal = params.cutPlaneNormal.clone();
  if (cutPlaneNormal.lengthSquared() < 1e-8) cutPlaneNormal.set(0, 1, 0);
  else cutPlaneNormal.normalize();
  if ((params.zone === 'torso_waist' || params.zone === 'neck_head') && cutPlaneNormal.y < 0) {
    cutPlaneNormal.scaleInPlace(-1);
  }

  // Project inward cut direction onto the cut plane -> sweepForward (from front entry toward rear exit)
  const rawFwd = params.cutDir.clone();
  if (rawFwd.lengthSquared() < 1e-8) rawFwd.set(0, 0, -1);
  else rawFwd.normalize();
  const fwdDotN = Vector3.Dot(rawFwd, cutPlaneNormal);
  const sweepForward = rawFwd.subtract(cutPlaneNormal.scale(fwdDotN));
  if (sweepForward.lengthSquared() < 1e-6) {
    sweepForward.set(0, 0, -1);
    const d2 = Vector3.Dot(sweepForward, cutPlaneNormal);
    sweepForward.subtractInPlace(cutPlaneNormal.scale(d2));
  }
  sweepForward.normalize();

  // Tangential draw-cut axis aligned with the user's lateral slash swipe direction
  const rawSide = params.slashDirection.clone();
  const sideDotN = Vector3.Dot(rawSide, cutPlaneNormal);
  rawSide.subtractInPlace(cutPlaneNormal.scale(sideDotN));
  const sweepSide = Vector3.Cross(cutPlaneNormal, sweepForward);
  if (sweepSide.lengthSquared() < 1e-6) sweepSide.set(1, 0, 0);
  else sweepSide.normalize();
  if (rawSide.lengthSquared() > 1e-6 && Vector3.Dot(rawSide, sweepSide) < 0) {
    sweepSide.scaleInPlace(-1);
  }

  const { sectionMin, sectionMax, safetyMin, safetyMax } = computeZoneSectionBounds(
    params.zone,
    params.cutPlanePoint,
    params.modelBounds
  );

  // Anchor the cut line through the center of the anatomical cross-section projected onto the cut plane
  const sectionCenter = sectionMin.add(sectionMax).scale(0.5);
  const centerToPlane = Vector3.Dot(params.cutPlanePoint.subtract(sectionCenter), cutPlaneNormal);
  const cutAnchor = sectionCenter.add(cutPlaneNormal.scale(centerToPlane));

  // Intersect the cut line with the zone's section bounding box -> exact front entry and rear exit
  const interval = lineAabbInterval(cutAnchor, sweepForward, sectionMin, sectionMax);
  const defaultHalfDepth = params.zone === 'torso_waist' ? 0.14 : params.zone === 'neck_head' ? 0.065 : 0.07;
  const dMin = interval ? interval[0] : -defaultHalfDepth;
  const dMax = interval ? interval[1] : defaultHalfDepth;

  // Also ensure entryPoint is never inside the user's front surface arc points
  let arcFrontD = dMin;
  for (let i = 0; i < params.arcPoints.length; i++) {
    const d = Vector3.Dot(params.arcPoints[i].subtract(cutAnchor), sweepForward);
    if (Number.isFinite(d) && d < arcFrontD) arcFrontD = d;
  }

  const entryD = Math.min(dMin, arcFrontD) - 0.012;
  const exitD = Math.max(dMax, entryD + 0.09) + 0.045; // clear rear skin by 4.5 cm at t_exit
  const entryPoint = cutAnchor.add(sweepForward.scale(entryD));
  const exitPoint = cutAnchor.add(sweepForward.scale(exitD));
  const cleaveDistance = Math.max(0.08, Vector3.Distance(entryPoint, exitPoint));

  // Wind-up points strictly OUTSIDE the expanded safety AABB (guaranteed zero clipping during 0.00–0.22)
  const safetyInterval = lineAabbInterval(cutAnchor, sweepForward, safetyMin, safetyMax);
  const safeFrontD = (safetyInterval ? safetyInterval[0] : entryD - 0.06) - 0.16;
  const sideSpan = Math.max(
    0.26,
    0.5 * Math.hypot(safetyMax.x - safetyMin.x, safetyMax.z - safetyMin.z) + 0.14
  );

  const windupStartTip = cutAnchor
    .add(sweepForward.scale(safeFrontD - 0.12))
    .subtract(sweepSide.scale(sideSpan + 0.08))
    .add(cutPlaneNormal.scale(0.11));

  const windupMidTip = cutAnchor
    .add(sweepForward.scale(safeFrontD - 0.04))
    .subtract(sweepSide.scale(sideSpan * 0.58))
    .add(cutPlaneNormal.scale(0.03));

  const followThroughTip = exitPoint
    .add(sweepForward.scale(0.22))
    .add(sweepSide.scale(sideSpan * 0.55))
    .subtract(cutPlaneNormal.scale(0.03));

  // Organ intersection depths along [entryPoint -> exitPoint]
  const isCore = params.zone === 'torso_waist' || params.zone === 'neck_head';
  const aortaRes = resolveOrganDepthS(
    params.organsRig,
    params.zone === 'neck_head' ? ['trachea', 'heart'] : ['aorta', 'heart', 'liver'],
    entryPoint,
    sweepForward,
    cleaveDistance,
    isCore ? 0.54 : 0.46
  );
  const spineRes = resolveOrganDepthS(
    params.organsRig,
    params.zone === 'torso_waist' || params.zone === 'neck_head' ? ['spine', 'ribcage'] : ['spine'],
    entryPoint,
    sweepForward,
    cleaveDistance,
    isCore ? 0.68 : 0.52
  );

  // Ensure aorta is encountered slightly ahead of or near the anterior face of the spine on frontal cuts
  const sSpine = Math.max(0.45, Math.min(0.82, spineRes.s));
  const sAorta = Math.max(0.28, Math.min(sSpine - 0.06, aortaRes.s));
  const spineBandHalfWidthS = params.zone === 'torso_waist' ? 0.095 : 0.085;

  const { progressLut, speedLut } = buildTissueResistanceLut(sSpine, spineBandHalfWidthS);
  const cutSpanT = SLICE_PHASE_T.exit - SLICE_PHASE_T.entry;
  const tAorta = SLICE_PHASE_T.entry + findLutUForS(progressLut, sAorta) * cutSpanT;
  const tSpine = SLICE_PHASE_T.entry + findLutUForS(progressLut, sSpine) * cutSpanT;

  // Directional arterial jet shoots outward along the cut plane (slightly upward & forward/lateral)
  const aortaJetDir = sweepForward
    .scale(-0.45)
    .add(sweepSide.scale(0.65))
    .add(cutPlaneNormal.scale(0.42));
  if (aortaJetDir.lengthSquared() < 1e-6) aortaJetDir.set(0.5, 0.5, 0.7);
  aortaJetDir.normalize();

  // Cut-plane gravity slide vector: v_slide = g - dot(g, n) * n
  const g = new Vector3(0, GRAVITY_Y, 0);
  const gDotN = Vector3.Dot(g, cutPlaneNormal);
  const vSlide = g.subtract(cutPlaneNormal.scale(gDotN));
  const vSlideLen = vSlide.length();
  const slopeFactor = clamp01(vSlideLen / Math.abs(GRAVITY_Y));

  let slideDir: Vector3;
  if (vSlideLen > 0.55) {
    slideDir = vSlide.scale(1 / vSlideLen);
  } else {
    // Nearly horizontal flat cut: blood-lubricated residual shear follows the blade sweep + lateral momentum
    slideDir = sweepForward.scale(0.75).add(sweepSide.scale(0.66));
    const sdDotN = Vector3.Dot(slideDir, cutPlaneNormal);
    slideDir.subtractInPlace(cutPlaneNormal.scale(sdDotN));
    if (slideDir.lengthSquared() < 1e-6) slideDir.set(0, 0, -1);
    else slideDir.normalize();
  }

  return {
    zone: params.zone,
    subRegion: params.subRegion,
    cutPlanePoint: cutAnchor,
    cutPlaneNormal,
    sweepForward,
    sweepSide,
    windupStartTip,
    windupMidTip,
    entryPoint,
    exitPoint,
    followThroughTip,
    cleaveDistance,
    tEntry: SLICE_PHASE_T.entry,
    tDrawEnd: SLICE_PHASE_T.drawEnd,
    tExit: SLICE_PHASE_T.exit,
    tHangEnd: SLICE_PHASE_T.hangEnd,
    tSlideEnd: SLICE_PHASE_T.slideEnd,
    sAorta,
    tAorta,
    aortaWorldPos: aortaRes.worldPos,
    aortaJetDir,
    sSpine,
    tSpine,
    spineBandHalfWidthS,
    progressLut,
    speedLut,
    vSlide,
    slideDir,
    slopeFactor,
    fallPoseLut: [],
  };
}

/**
 * Precomputes the deterministic 64-sample Phase 4 trajectory (`t = 0.74 -> 1.00`):
 * - `0.74–0.78`: inertial lag (micro-hesitation on the cut seam while arterial jets erupt)
 * - `0.78–0.89`: blood-lubricated slide strictly along `v_slide` (angled cuts glide visibly down the slope;
 *   flat horizontal cuts shift slightly with friction before tipping)
 * - `0.89–1.00`: gravity tip & floor-rest clamp (exact hull floor contact, zero live physics drift)
 */
export function attachFallPoseLut(plan: SlicePlan, params: BuildFallPoseLutParams): SlicePlan {
  const { initialCom, initialRot, hullPoints, floorY, flatRestHeight, worldScale } = params;
  const samples: SlicePoseSample[] = [];

  const hangSpan = Math.max(0.01, plan.tHangEnd - plan.tExit);
  const slideSpan = Math.max(0.01, plan.tSlideEnd - plan.tHangEnd);
  const fallSpan = Math.max(0.01, 1 - plan.tSlideEnd);
  const totalPhase4 = Math.max(0.01, 1 - plan.tExit);

  // Slide distance scales smoothly with cut slope steepness (flat cuts shift ~3.5 cm; angled cuts slide ~11–18 cm)
  const slideDist = (0.036 + 0.145 * Math.pow(plan.slopeFactor, 0.72)) * worldScale;
  const isLimb =
    plan.zone === 'left_arm' ||
    plan.zone === 'right_arm' ||
    plan.zone === 'left_leg' ||
    plan.zone === 'right_leg';
  const effectiveSlideDist = isLimb ? slideDist * 0.75 : slideDist;

  // Roll/topple axis orthogonal to slideDir and world Up
  const tipAxis = Vector3.Cross(Vector3.Up(), plan.slideDir);
  if (tipAxis.lengthSquared() < 1e-6) tipAxis.set(1, 0, 0);
  else tipAxis.normalize();

  const slideEndTiltRad = (isLimb ? 0.34 : 0.24) + 0.16 * plan.slopeFactor;
  const finalTipRad = Math.PI * (0.48 + 0.08 * plan.slopeFactor);
  const yawTwistRad = (plan.zone === 'left_arm' || plan.zone === 'left_leg' ? -1 : 1) * (0.28 + 0.22 * plan.slopeFactor);

  const qSlideEnd = Quaternion.RotationAxis(tipAxis, slideEndTiltRad).multiply(initialRot);
  const qFinal = Quaternion.RotationAxis(Vector3.Up(), yawTwistRad)
    .multiply(Quaternion.RotationAxis(tipAxis, finalTipRad))
    .multiply(initialRot);

  // Exact floor rest height for the final orientation using the real baked convex hull vertices
  let minHullYFinal = 0;
  const tmpPt = new Vector3();
  for (let i = 0; i < hullPoints.length; i++) {
    hullPoints[i].rotateByQuaternionToRef(qFinal, tmpPt);
    if (tmpPt.y < minHullYFinal) minHullYFinal = tmpPt.y;
  }
  const restComY = Math.max(floorY + flatRestHeight, floorY - minHullYFinal + 0.004 * worldScale);

  // Position at end of lubricated slide
  const slideEndPos = initialCom.add(plan.slideDir.scale(effectiveSlideDist));
  // Horizontal drift during gravity tip & tumble
  const fallHorizDir = new Vector3(plan.slideDir.x, 0, plan.slideDir.z);
  if (fallHorizDir.lengthSquared() < 1e-6) fallHorizDir.set(0, 0, -1);
  else fallHorizDir.normalize();
  const extraFallHoriz = (isLimb ? 0.16 : 0.22 + 0.12 * plan.slopeFactor) * worldScale;
  const finalPos = new Vector3(
    slideEndPos.x + fallHorizDir.x * extraFallHoriz,
    Math.min(slideEndPos.y, restComY),
    slideEndPos.z + fallHorizDir.z * extraFallHoriz
  );

  for (let i = 0; i < FALL_LUT_SAMPLES; i++) {
    const u4 = i / (FALL_LUT_SAMPLES - 1);
    const t = plan.tExit + u4 * totalPhase4;
    const pos = new Vector3();
    const rot = new Quaternion();

    if (t <= plan.tHangEnd) {
      // Phase 4a: Inertial lag (micro-creep <= 1.8 mm so the cleave seam visibly holds for a beat)
      const uh = clamp01((t - plan.tExit) / hangSpan);
      const creep = uh * uh * 0.0018 * worldScale;
      pos.copyFrom(initialCom).addInPlace(plan.slideDir.scale(creep));
      Quaternion.SlerpToRef(initialRot, qSlideEnd, uh * uh * 0.05, rot);
    } else if (t <= plan.tSlideEnd) {
      // Phase 4b: Lubricated cut-plane slide along v_slide
      const us = clamp01((t - plan.tHangEnd) / slideSpan);
      const slideEase = 0.0018 * worldScale + (effectiveSlideDist - 0.0018 * worldScale) * (us * us * (1.35 - 0.35 * us));
      pos.copyFrom(initialCom).addInPlace(plan.slideDir.scale(slideEase));
      Quaternion.SlerpToRef(initialRot, qSlideEnd, 0.05 + 0.95 * smoothstep01(us), rot);
    } else {
      // Phase 4c: Gravity tip & deterministic floor contact with tiny damped settle at u > 0.92
      const uf = clamp01((t - plan.tSlideEnd) / fallSpan);
      const horizU = Math.min(1, uf * 1.06);
      const fallYFrac = Math.min(1, uf * uf * 1.18);
      pos.x = slideEndPos.x + (finalPos.x - slideEndPos.x) * (1 - Math.pow(1 - horizU, 1.8));
      pos.z = slideEndPos.z + (finalPos.z - slideEndPos.z) * (1 - Math.pow(1 - horizU, 1.8));
      let y = slideEndPos.y + (finalPos.y - slideEndPos.y) * fallYFrac;
      // Subtle damped settle bounce right after landing (zero penetration below restComY)
      if (fallYFrac >= 1 && uf < 1) {
        const bU = (uf - Math.sqrt(1 / 1.18)) / Math.max(0.01, 1 - Math.sqrt(1 / 1.18));
        y += Math.sin(Math.max(0, Math.min(1, bU)) * Math.PI) * 0.012 * worldScale * (1 - bU);
      }
      pos.y = y;
      const rotU = smoothstep01(Math.min(1, uf * 1.12));
      Quaternion.SlerpToRef(qSlideEnd, qFinal, rotU, rot);
    }

    // Clamp every hull vertex strictly above floorY so the falling upper half never clips through the floor
    let minY = Infinity;
    for (let h = 0; h < hullPoints.length; h++) {
      hullPoints[h].rotateByQuaternionToRef(rot, tmpPt);
      const wy = pos.y + tmpPt.y;
      if (wy < minY) minY = wy;
    }
    if (Number.isFinite(minY) && minY < floorY) {
      pos.y += floorY - minY;
    }

    samples.push({ u: u4, pos, rot });
  }

  return {
    ...plan,
    fallPoseLut: samples,
  };
}

/** Samples the 96-entry progress & speed LUT cleanly at normalized cleave parameter u in [0, 1]. */
export function sampleResistanceLut(
  plan: SlicePlan,
  u01: number
): { readonly s: number; readonly speed: number } {
  const u = clamp01(u01);
  const n = plan.progressLut.length;
  const f = u * (n - 1);
  const i0 = Math.floor(f);
  const i1 = Math.min(n - 1, i0 + 1);
  const frac = f - i0;
  return {
    s: plan.progressLut[i0] + (plan.progressLut[i1] - plan.progressLut[i0]) * frac,
    speed: plan.speedLut[i0] + (plan.speedLut[i1] - plan.speedLut[i0]) * frac,
  };
}

const _tmpPrev = new Vector3();
const _tmpNext = new Vector3();

/**
 * Pure deterministic evaluation of blade position, travel direction, draw-cut tangent, spine micro-vibration,
 * and PR 2 `SliceFrameState` at normalized timeline progress `t` in `[0, 1]`. Zero allocations per call.
 */
export function evaluateSliceAt(
  tRaw: number,
  plan: SlicePlan,
  outState: MutableSliceFrameState
): EvaluatedBladeSample {
  const t = clamp01(tRaw);
  outState.isActive = true;
  outState.t = t;
  outState.cutPlanePoint.copyFrom(plan.cutPlanePoint);
  outState.cutPlaneNormal.copyFrom(plan.cutPlaneNormal);

  const cutSpanT = Math.max(1e-4, plan.tExit - plan.tEntry);
  const hasClearedExit = t >= plan.tExit;
  const hasCrossedAorta = t >= plan.tAorta;
  outState.hasClearedExit = hasClearedExit;
  outState.hasCrossedAorta = hasCrossedAorta;

  if (t < plan.tEntry) {
    // Phase 1 (0.00–0.22): Wind-up strictly OUTSIDE the torso bounding box along a quadratic Bezier arc
    const u = clamp01(t / Math.max(1e-4, plan.tEntry));
    const eased = u * u * (2 - u);
    const omt = 1 - eased;
    // B(u) = (1-u)^2 P0 + 2(1-u)u P1 + u^2 P2
    outState.bladeEdgeWorld.set(
      omt * omt * plan.windupStartTip.x + 2 * omt * eased * plan.windupMidTip.x + eased * eased * plan.entryPoint.x,
      omt * omt * plan.windupStartTip.y + 2 * omt * eased * plan.windupMidTip.y + eased * eased * plan.entryPoint.y,
      omt * omt * plan.windupStartTip.z + 2 * omt * eased * plan.windupMidTip.z + eased * eased * plan.entryPoint.z
    );
    // Analytic Bezier derivative -> blade travel direction
    _tmpPrev.set(
      2 * omt * (plan.windupMidTip.x - plan.windupStartTip.x) + 2 * eased * (plan.entryPoint.x - plan.windupMidTip.x),
      2 * omt * (plan.windupMidTip.y - plan.windupStartTip.y) + 2 * eased * (plan.entryPoint.y - plan.windupMidTip.y),
      2 * omt * (plan.windupMidTip.z - plan.windupStartTip.z) + 2 * eased * (plan.entryPoint.z - plan.windupMidTip.z)
    );
    if (_tmpPrev.lengthSquared() > 1e-8) _tmpPrev.normalize();
    else _tmpPrev.copyFrom(plan.sweepForward);
    outState.bladeTravelDir.copyFrom(_tmpPrev);
    outState.bladeTangentDir.copyFrom(plan.sweepSide);
    outState.s = 0;
    outState.phase = 'windup';
    outState.isCrossingSpine = false;
    outState.microVibrationOffset = 0;

    return {
      phase: 'windup',
      s: 0,
      speedNorm: 1,
      arcSwingAngleRad: 0.56 - 0.34 * eased,
      drawRollRad: 0,
      microVibrationOffset: 0,
      isCrossingSpine: false,
      hasCrossedAorta: false,
      hasClearedExit: false,
      incisionReveal01: 0,
      bladeStain01: 0,
    };
  }

  if (t < plan.tExit) {
    // Phase 2 (0.22–0.38): Entry & Draw-Cut  |  Phase 3 (0.38–0.74): Layered Tissue Cleave
    const uCut = clamp01((t - plan.tEntry) / cutSpanT);
    const { s, speed } = sampleResistanceLut(plan, uCut);
    const phase: SlicePhaseId = t < plan.tDrawEnd ? 'entry_draw' : 'cleave';

    // Combine forward push s(t) with tangential curved draw-cut glide along sweepSide
    // (sweeps from -lateralOffset at entry -> 0 at midpoint -> +lateralOffset at exit)
    const drawOffset = (uCut - 0.42) * 0.14;
    outState.bladeEdgeWorld.set(
      plan.entryPoint.x + (plan.exitPoint.x - plan.entryPoint.x) * s + plan.sweepSide.x * drawOffset,
      plan.entryPoint.y + (plan.exitPoint.y - plan.entryPoint.y) * s + plan.sweepSide.y * drawOffset,
      plan.entryPoint.z + (plan.exitPoint.z - plan.entryPoint.z) * s + plan.sweepSide.z * drawOffset
    );

    // Compute exact instantaneous travel direction (forward + tangential draw-cut component)
    const uNext = Math.min(1, uCut + 0.01);
    const sNext = sampleResistanceLut(plan, uNext).s;
    const drawNext = (uNext - 0.42) * 0.14;
    _tmpNext.set(
      plan.entryPoint.x + (plan.exitPoint.x - plan.entryPoint.x) * sNext + plan.sweepSide.x * drawNext,
      plan.entryPoint.y + (plan.exitPoint.y - plan.entryPoint.y) * sNext + plan.sweepSide.y * drawNext,
      plan.entryPoint.z + (plan.exitPoint.z - plan.entryPoint.z) * sNext + plan.sweepSide.z * drawNext
    );
    _tmpNext.subtractToRef(outState.bladeEdgeWorld, outState.bladeTravelDir);
    if (outState.bladeTravelDir.lengthSquared() > 1e-10) {
      outState.bladeTravelDir.normalize();
    } else {
      outState.bladeTravelDir.copyFrom(plan.sweepForward);
    }

    // Blade tangent blends tangential draw angle cleanly across the cut
    outState.bladeTangentDir.copyFrom(plan.sweepSide);

    // Cortical bone resistance band around sSpine: high-frequency micro-vibration along cutPlaneNormal
    const distSpine = Math.abs(s - plan.sSpine);
    const spineFactor =
      distSpine < plan.spineBandHalfWidthS * 1.45
        ? Math.exp(-((distSpine * distSpine) / Math.max(1e-5, 2 * plan.spineBandHalfWidthS * plan.spineBandHalfWidthS)))
        : 0;
    const isCrossingSpine = spineFactor > 0.28;
    const microVibrationOffset = isCrossingSpine
      ? Math.sin(t * 340) * 0.0024 * spineFactor
      : 0;

    outState.s = s;
    outState.phase = phase;
    outState.isCrossingSpine = isCrossingSpine;
    outState.microVibrationOffset = microVibrationOffset;

    return {
      phase,
      s,
      speedNorm: speed,
      arcSwingAngleRad: 0.22 * (1 - 2 * uCut),
      drawRollRad: 0.14 * Math.sin(uCut * Math.PI),
      microVibrationOffset,
      isCrossingSpine,
      hasCrossedAorta,
      hasClearedExit: false,
      incisionReveal01: clamp01(s * 1.15),
      bladeStain01: clamp01(s * 1.25),
    };
  }

  // Phase 4 (0.74–1.00): Blade clears rear exit & follows through while upper torso lags, slides, and tips
  const uPost = clamp01((t - plan.tExit) / Math.max(1e-4, 1 - plan.tExit));
  const bladeFollowU = clamp01(uPost / 0.65);
  const easedFollow = 1 - Math.pow(1 - bladeFollowU, 2.4);
  const exitSideEnd = 0.58 * 0.14;
  _tmpPrev.set(
    plan.exitPoint.x + plan.sweepSide.x * exitSideEnd,
    plan.exitPoint.y + plan.sweepSide.y * exitSideEnd,
    plan.exitPoint.z + plan.sweepSide.z * exitSideEnd
  );
  Vector3.LerpToRef(_tmpPrev, plan.followThroughTip, easedFollow, outState.bladeEdgeWorld);
  plan.followThroughTip.subtractToRef(_tmpPrev, outState.bladeTravelDir);
  if (outState.bladeTravelDir.lengthSquared() > 1e-8) outState.bladeTravelDir.normalize();
  else outState.bladeTravelDir.copyFrom(plan.sweepForward);
  outState.bladeTangentDir.copyFrom(plan.sweepSide);
  outState.s = 1;
  outState.phase = 'inertial_slide';
  outState.isCrossingSpine = false;
  outState.microVibrationOffset = 0;

  return {
    phase: 'inertial_slide',
    s: 1,
    speedNorm: Math.max(0.1, 1 - easedFollow),
    arcSwingAngleRad: -0.22 - 0.28 * easedFollow,
    drawRollRad: 0,
    microVibrationOffset: 0,
    isCrossingSpine: false,
    hasCrossedAorta: true,
    hasClearedExit: true,
    incisionReveal01: 1,
    bladeStain01: 1,
  };
}
