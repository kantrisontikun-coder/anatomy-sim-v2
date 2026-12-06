/**
 * Forensically realistic firearm wound visuals (standalone module).
 *
 * Responsibilities
 *  - 4 asymmetric exit-wound morphologies selected from weapon class / ammo / residual energy / bone impact:
 *      slit_y_tear         (handgun FMJ)
 *      ragged_irregular    (handgun JHP / high-energy handgun)
 *      asymmetric_stellate (rifle 5.56 / 7.62 / sniper)
 *      blowout_scalloped   (shotgun)
 *  - Cached 12-variant texture pool (4 shapes x 3 variants) + shared PBR/clearcoat materials, built ONCE.
 *    Textures are drawn from randomized Bezier curves + multi-octave value noise (no symmetric star formulas).
 *  - Rifle / bone exits: layered cavity depth, everted fat/tissue rim and a hard-capped set of
 *    instanced bone / tissue micro-fragments.
 *  - Near-exit non-perforating bullets: subcutaneous bulge (tinted from the hit skin material) + purplish
 *    contusion decal outside, deformed bullet lodged beneath the bulge that is visible in X-Ray only.
 *  - Close-range (< 1 m) soot fouling + radial gunpowder stippling on the ENTRY wound only.
 *
 * Guardrails: no `any`, no per-frame allocations in `onScrub` / `setShotProgress`, no CSG, no external physics,
 * decals are never scaled (reveal strictly via `isVisible` + `visibility`), everything is non-pickable.
 */
import {
  AbstractMesh,
  Color3,
  DynamicTexture,
  InstancedMesh,
  Material,
  Matrix,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  Quaternion,
  Ray,
  Scene,
  StandardMaterial,
  TransformNode,
  Vector3,
  VertexBuffer,
  type BaseTexture,
} from '@babylonjs/core';
import type { WeaponSpec } from './types';
import { applyWetSurfaceOptics } from './bloodMaterialFactory';
import { BLOOD_HEX, BLOOD_PRESETS, bloodRgb } from './scene/bloodPalette';
import { isValidBodyHitMesh, measureDecalFootprintRadius, normalizeDecalScaleFactor } from './scene/decalWorldSize';
import { isFleshHit } from './scene/meshClassifier';

// ---------------------------------------------------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------------------------------------------------

export interface SkinSurfaceTarget {
  readonly mesh: AbstractMesh;
  readonly point: Vector3;
  readonly normal: Vector3;
}

export type ExitWoundMorphology =
  | 'slit_y_tear'
  | 'ragged_irregular'
  | 'asymmetric_stellate'
  | 'blowout_scalloped';

export interface ExitMorphologyContext {
  readonly weapon: WeaponSpec;
  /** Residual projectile velocity at exit (m/s) */
  readonly residualVelocityMs: number;
  readonly distanceMeters: number;
  readonly hitBone: boolean;
}

export interface FirearmWoundSpawnParams {
  /** Shot number (links wound groups to the engine's shot timeline) */
  readonly shotId: number;
  readonly pelletIndex: number;
  /** Only the primary pellet produces entry fouling (avoids stacking decals on shotgun volleys) */
  readonly isPrimaryPellet: boolean;
  readonly weapon: WeaponSpec;
  readonly distanceMeters: number;
  readonly hitBone: boolean;
  readonly residualVelocityMs: number;
  readonly isThroughAndThrough: boolean;
  readonly isRetained: boolean;
  /** World-space entry point / outward surface normal / travel direction at entry */
  readonly entryPoint: Vector3;
  readonly entryNormal: Vector3;
  readonly entryDirection: Vector3;
  /** Optional underlying skin mesh/hit resolved via pass-through raycast behind clothing layers */
  readonly entrySkinOverride?: SkinSurfaceTarget | null;
  /** World-space exit point / outward normal (through-and-through only) */
  readonly exitPoint: Vector3 | null;
  readonly exitNormal: Vector3 | null;
  /** Optional underlying exit skin target resolved via pass-through raycast behind clothing layers */
  readonly exitSkinOverride?: SkinSurfaceTarget | null;
  /** Travel direction at exit / end of track */
  readonly exitDirection: Vector3;
  /** World-space rest point of a retained bullet (non-perforating only) */
  readonly retainedEnd: Vector3 | null;
  /** Physical track length inside the body in cm (non-perforating only) */
  readonly trackLengthCm: number;
  /** Body-attached node (e.g. recoil rig child) that spawned non-decal meshes are parented to */
  readonly bodyParent: TransformNode;
  /** Entry wound decal extent (m): recessed core + abrasion collar (range-tier scaled by the engine) */
  readonly entryDiameter: number;
  /** Projectile energy ratio 0..1 at impact (scales the entry contusion halo) */
  readonly impactEnergy01: number;
}

export interface FirearmWoundSpawnResult {
  readonly morphology: ExitWoundMorphology | null;
  readonly hasExitWound: boolean;
  readonly hasEntryFouling: boolean;
  /** True when a subcutaneous bulge + hidden retained bullet replaces any legacy retained-bullet marker */
  readonly hasSubcutaneousBullet: boolean;
}

// ---------------------------------------------------------------------------------------------------------------------
// Constants / caps
// ---------------------------------------------------------------------------------------------------------------------

const MORPHOLOGIES: readonly ExitWoundMorphology[] = [
  'slit_y_tear',
  'ragged_irregular',
  'asymmetric_stellate',
  'blowout_scalloped',
];
const VARIANTS_PER_MORPHOLOGY = 3;
const TEX_SIZE = 256;
const TEX_HALF = TEX_SIZE / 2;

/** Hard caps (mobile 60 fps budget) */
const MAX_WOUND_GROUPS = 16;
const MAX_EXIT_WOUNDS_PER_SHOT = 5;
const MAX_FRAGMENTS_PER_WOUND = 5;
const MAX_TOTAL_FRAGMENTS = 40;

/** Decal clamps (world units = metres) — prevent giant hip/torso decal regressions */
const MIN_DECAL_EXTENT = 0.012;
const MAX_DECAL_EXTENT = 0.095;
const MIN_DECAL_DEPTH = 0.006;
const MAX_DECAL_DEPTH = 0.016;
/**
 * Strict 3-layer hierarchy on skin (never touches renderingGroupId, so back wounds stay occluded by the body):
 * Layer 1 contusion halo (lowest alphaIndex / zOffset) < Layer 2 rivulets (bloodSystem, 245 / -4)
 * < Layer 3 wound opening (highest alphaIndex / zOffset, crispest).
 */
const LAYER_HALO = { alphaIndex: 240, zOffset: -2 } as const;
const LAYER_FOULING = { alphaIndex: 242, zOffset: -3 } as const;
const LAYER_WOUND = { alphaIndex: 250, zOffset: -6 } as const;
const ENTRY_VARIANTS = 3;
const HALO_VARIANTS = 2;

/** Exit morphology full-texture world extents (m) */
const MORPH_EXTENT_M: Readonly<Record<ExitWoundMorphology, number>> = {
  slit_y_tear: 0.05,
  ragged_irregular: 0.062,
  asymmetric_stellate: 0.085,
  blowout_scalloped: 0.09,
};

/** Shot-timeline thresholds (shared with BallisticsEngine phases) */
const U_ENTRY = 0.35;
const U_EXIT = 0.85;

const FOULING_MAX_DISTANCE_M = 1.0;
const FOULING_NEAR_DISTANCE_M = 0.5;

/** Retained-bullet subcutaneous window: fraction of total tissue thickness reached before energy ran out */
const SUBCUT_MIN_FRACTION = 0.8;
const SUBCUT_MAX_FRACTION = 0.995;
const SUBCUT_MAX_REMAINING_M = 0.08;
const SUBCUT_PROBE_M = 0.1;

// Scratch objects (never allocate in per-frame paths)
const _scratchBaseMat = Matrix.Identity();
const _scratchBaseX = new Vector3();
const _scratchBaseY = new Vector3();

// ---------------------------------------------------------------------------------------------------------------------
// Math helpers
// ---------------------------------------------------------------------------------------------------------------------

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smooth01(x: number): number {
  const c = x < 0 ? 0 : x > 1 ? 1 : x;
  return c * c * (3 - 2 * c);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function isFiniteVec(v: Vector3): boolean {
  return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Multi-octave periodic value noise over u in [0,1) returning roughly [-1, 1] */
function makeFbm(rng: () => number, octaves: number, baseLattice: number): (u: number) => number {
  const tables: Float32Array[] = [];
  const sizes: number[] = [];
  let lattice = baseLattice;
  for (let k = 0; k < octaves; k++) {
    const t = new Float32Array(lattice);
    for (let i = 0; i < lattice; i++) t[i] = rng() * 2 - 1;
    tables.push(t);
    sizes.push(lattice);
    lattice *= 2;
  }
  return (u: number): number => {
    const wrapped = ((u % 1) + 1) % 1;
    let sum = 0;
    let amp = 1;
    let norm = 0;
    for (let k = 0; k < octaves; k++) {
      const f = wrapped * sizes[k];
      const i0 = Math.floor(f);
      const fr = f - i0;
      const s = fr * fr * (3 - 2 * fr);
      const a = tables[k][i0 % sizes[k]];
      const b = tables[k][(i0 + 1) % sizes[k]];
      sum += (a + (b - a) * s) * amp;
      norm += amp;
      amp *= 0.5;
    }
    return sum / norm;
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Morphology selection
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Selects the exit morphology dynamically from weapon class, ammo type, residual kinetic energy, range and bone impact.
 * Rifle (5.56 / 7.62 / sniper) -> asymmetric stellate; shotgun -> scalloped blowout;
 * handgun JHP / high-energy / bone-struck -> ragged irregular; handgun FMJ -> slit / Y-tear.
 */
export function selectExitMorphology(ctx: ExitMorphologyContext): ExitWoundMorphology {
  const w = ctx.weapon;
  if (w.category === 'shotgun') return 'blowout_scalloped';
  if (w.category === 'rifle') return 'asymmetric_stellate';

  const massKg = w.projectileMassGrams / 1000;
  const residualKE = 0.5 * massKg * ctx.residualVelocityMs * ctx.residualVelocityMs;
  const muzzleKE = 0.5 * massKg * w.muzzleVelocityMs * w.muzzleVelocityMs;
  // Close range keeps more of the muzzle energy -> bias towards the more violent morphology
  const closeBias = ctx.distanceMeters < 3 ? 1 : 0;
  const highEnergy = residualKE >= 220 || muzzleKE >= 560 || (closeBias === 1 && residualKE >= 160);
  if (w.expandsOnImpact || highEnergy || ctx.hitBone) return 'ragged_irregular';
  return 'slit_y_tear';
}

// ---------------------------------------------------------------------------------------------------------------------
// Procedural painting (init-time only; allocation is fine here)
// ---------------------------------------------------------------------------------------------------------------------

interface Pt {
  x: number;
  y: number;
}

interface OutlineOpts {
  readonly a: number;
  readonly b: number;
  readonly amp: number;
  readonly jitter: number;
  readonly n: number;
  readonly shear: number;
  readonly bend: number;
  readonly cx: number;
  readonly cy: number;
}

function buildOutline(rng: () => number, fbm: (u: number) => number, o: OutlineOpts): Pt[] {
  const pts: Pt[] = [];
  for (let i = 0; i < o.n; i++) {
    const u = i / o.n;
    const theta = (Math.PI * 2 * (i + (rng() - 0.5) * 0.55 * o.jitter)) / o.n;
    const r = 1 + o.amp * fbm(u) + (rng() - 0.5) * o.jitter * 0.45;
    let x = Math.cos(theta) * o.a * r;
    let y = Math.sin(theta) * o.b * r;
    x += o.shear * y;
    y += o.bend * o.b * (x / o.a) * (x / o.a);
    pts.push({ x: o.cx + x, y: o.cy + y });
  }
  return pts;
}

function scalePts(pts: readonly Pt[], sx: number, sy: number, cx: number, cy: number): Pt[] {
  return pts.map((p) => ({ x: cx + (p.x - cx) * sx, y: cy + (p.y - cy) * sy }));
}

function pathSmooth(ctx: CanvasRenderingContext2D, pts: readonly Pt[]): void {
  const n = pts.length;
  ctx.beginPath();
  ctx.moveTo((pts[n - 1].x + pts[0].x) * 0.5, (pts[n - 1].y + pts[0].y) * 0.5);
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % n];
    ctx.quadraticCurveTo(p.x, p.y, (p.x + q.x) * 0.5, (p.y + q.y) * 0.5);
  }
  ctx.closePath();
}

function pathPoly(ctx: CanvasRenderingContext2D, pts: readonly Pt[]): void {
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
}

interface Bite {
  readonly x: number;
  readonly y: number;
  readonly r: number;
}

interface ShapeLayerOpts {
  readonly smooth: boolean;
  readonly bites: readonly Bite[];
  readonly cx: number;
  readonly cy: number;
}

/** Traces outline (+ optional scallop bites) scaled around the wound centre */
function traceShape(
  ctx: CanvasRenderingContext2D,
  outline: readonly Pt[],
  so: ShapeLayerOpts,
  sx: number,
  sy: number
): void {
  const scaled = scalePts(outline, sx, sy, so.cx, so.cy);
  if (so.smooth) pathSmooth(ctx, scaled);
  else pathPoly(ctx, scaled);
  const sr = (sx + sy) * 0.5;
  for (const bite of so.bites) {
    const bx = so.cx + (bite.x - so.cx) * sx;
    const by = so.cy + (bite.y - so.cy) * sy;
    ctx.moveTo(bx + bite.r * sr, by);
    ctx.arc(bx, by, bite.r * sr, 0, Math.PI * 2);
  }
}

/** Tapered, Bezier-curved laceration; returns the centre-line for optional branching */
function paintLaceration(
  ctx: CanvasRenderingContext2D,
  rng: () => number,
  ox: number,
  oy: number,
  ang: number,
  len: number,
  w0: number
): Pt[] {
  const dx = Math.cos(ang);
  const dy = Math.sin(ang);
  const px = -dy;
  const py = dx;
  const wob = len * 0.32;
  const p0: Pt = { x: ox, y: oy };
  const p1: Pt = {
    x: ox + dx * len * 0.33 + px * (rng() - 0.5) * wob * 2,
    y: oy + dy * len * 0.33 + py * (rng() - 0.5) * wob * 2,
  };
  const p2: Pt = {
    x: ox + dx * len * 0.66 + px * (rng() - 0.5) * wob * 2,
    y: oy + dy * len * 0.66 + py * (rng() - 0.5) * wob * 2,
  };
  const p3: Pt = {
    x: ox + dx * len + px * (rng() - 0.5) * wob,
    y: oy + dy * len + py * (rng() - 0.5) * wob,
  };
  const steps = 14;
  const centers: Pt[] = [];
  const widths: number[] = [];
  const normals: Pt[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const bx = mt * mt * mt * p0.x + 3 * mt * mt * t * p1.x + 3 * mt * t * t * p2.x + t * t * t * p3.x;
    const by = mt * mt * mt * p0.y + 3 * mt * mt * t * p1.y + 3 * mt * t * t * p2.y + t * t * t * p3.y;
    const tx =
      3 * mt * mt * (p1.x - p0.x) + 6 * mt * t * (p2.x - p1.x) + 3 * t * t * (p3.x - p2.x);
    const ty =
      3 * mt * mt * (p1.y - p0.y) + 6 * mt * t * (p2.y - p1.y) + 3 * t * t * (p3.y - p2.y);
    const tl = Math.max(1e-4, Math.hypot(tx, ty));
    centers.push({ x: bx, y: by });
    normals.push({ x: -ty / tl, y: tx / tl });
    widths.push(w0 * Math.pow(1 - t, 0.85) * (0.75 + 0.5 * rng()) + 0.35);
  }
  const fillTaper = (mul: number, style: string): void => {
    ctx.beginPath();
    for (let i = 0; i <= steps; i++) {
      const w = widths[i] * mul;
      const x = centers[i].x + normals[i].x * w;
      const y = centers[i].y + normals[i].y * w;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    for (let i = steps; i >= 0; i--) {
      const w = widths[i] * mul;
      ctx.lineTo(centers[i].x - normals[i].x * w, centers[i].y - normals[i].y * w);
    }
    ctx.closePath();
    ctx.fillStyle = style;
    ctx.fill();
  };
  fillTaper(2.7, 'rgba(112, 44, 66, 0.34)'); // bruised margin
  fillTaper(1.45, 'rgba(176, 82, 62, 0.55)'); // abraded / everted flesh edge
  fillTaper(1.0, 'rgba(32, 4, 7, 0.96)'); // dark blood core
  return centers;
}

interface WoundPaintSpec {
  readonly outline: Pt[];
  readonly shape: ShapeLayerOpts;
  readonly rimX: number;
  readonly rimY: number;
  readonly rimAlpha: number;
  readonly depthLayers: number;
  readonly depthShift: number;
  readonly fatEvert: boolean;
}

function paintWoundBody(ctx: CanvasRenderingContext2D, rng: () => number, s: WoundPaintSpec): void {
  const { cx, cy } = s.shape;

  // 1. Bruised / abraded margin (soft)
  ctx.save();
  ctx.shadowColor = `rgba(104, 38, 60, ${s.rimAlpha})`;
  ctx.shadowBlur = 16;
  ctx.fillStyle = `rgba(122, 54, 64, ${s.rimAlpha * 0.9})`;
  traceShape(ctx, s.outline, s.shape, s.rimX, s.rimY);
  ctx.fill();
  ctx.restore();

  // 2. Abrasion collar
  ctx.strokeStyle = 'rgba(158, 78, 58, 0.62)';
  ctx.lineWidth = 3.4;
  traceShape(ctx, s.outline, s.shape, 1.16, 1.16);
  ctx.stroke();

  // 3. Muscle red rim + everted subcutaneous fat (partial arcs)
  ctx.fillStyle = 'rgba(166, 46, 46, 0.96)';
  traceShape(ctx, s.outline, s.shape, 1.1, 1.1);
  ctx.fill();
  if (s.fatEvert) {
    const n = s.outline.length;
    const scaled = scalePts(s.outline, 1.1, 1.1, cx, cy);
    const arcs = 2 + Math.floor(rng() * 2);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let k = 0; k < arcs; k++) {
      const i0 = Math.floor(rng() * n);
      const len = 3 + Math.floor(rng() * Math.max(2, n * 0.28));
      ctx.beginPath();
      for (let j = 0; j <= len; j++) {
        const p = scaled[(i0 + j) % n];
        if (j === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.strokeStyle = 'rgba(228, 188, 132, 0.86)';
      ctx.lineWidth = 3 + rng() * 2.4;
      ctx.stroke();
    }
  }

  // 4. Layered cavity depth / AO — darker and shifted towards a random side (parallax)
  const shiftAng = rng() * Math.PI * 2;
  const shx = Math.cos(shiftAng) * s.depthShift;
  const shy = Math.sin(shiftAng) * s.depthShift;
  const tones = ['#5a0d12', '#3a070b', '#1f0305', '#0b0102'];
  for (let k = 0; k < s.depthLayers; k++) {
    const f = k / Math.max(1, s.depthLayers);
    const sc = 1 - 0.82 * f * (s.depthLayers > 2 ? 1 : 0.7) - 0.04;
    ctx.save();
    ctx.translate(shx * f, shy * f);
    ctx.fillStyle = tones[Math.min(tones.length - 1, k)];
    traceShape(ctx, s.outline, s.shape, Math.max(0.12, sc), Math.max(0.12, sc));
    ctx.fill();
    ctx.restore();
  }
}

function paintBloodSmear(ctx: CanvasRenderingContext2D, rng: () => number, alpha: number): void {
  const ang = rng() * Math.PI * 2;
  const dx = Math.cos(ang);
  const dy = Math.sin(ang);
  const count = 2 + Math.floor(rng() * 2);
  ctx.lineCap = 'round';
  for (let i = 0; i < count; i++) {
    const sx = TEX_HALF + (rng() - 0.5) * 30;
    const sy = TEX_HALF + (rng() - 0.5) * 30;
    const len = 28 + rng() * 34;
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.bezierCurveTo(
      sx + dx * len * 0.3 - dy * 10 * (rng() - 0.5),
      sy + dy * len * 0.3 + dx * 10 * (rng() - 0.5),
      sx + dx * len * 0.7 + dy * 12 * (rng() - 0.5),
      sy + dy * len * 0.7 - dx * 12 * (rng() - 0.5),
      sx + dx * len,
      sy + dy * len
    );
    ctx.strokeStyle = `rgba(84, 10, 14, ${alpha})`;
    ctx.lineWidth = 2 + rng() * 3;
    ctx.stroke();
  }
}

function applyRadialMask(ctx: CanvasRenderingContext2D, innerFrac: number): void {
  ctx.save();
  ctx.globalCompositeOperation = 'destination-in';
  const g = ctx.createRadialGradient(TEX_HALF, TEX_HALF, TEX_HALF * innerFrac, TEX_HALF, TEX_HALF, TEX_HALF);
  g.addColorStop(0, 'rgba(0,0,0,1)');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, TEX_SIZE, TEX_SIZE);
  ctx.restore();
}

/** Picks an outline point near angle `ang` (fraction around the loop), shrunk slightly inward */
function edgeAnchor(outline: readonly Pt[], ang: number, cx: number, cy: number): Pt {
  const frac = (((ang / (Math.PI * 2)) % 1) + 1) % 1;
  const p = outline[Math.floor(frac * outline.length) % outline.length];
  return { x: cx + (p.x - cx) * 0.86, y: cy + (p.y - cy) * 0.86 };
}

function paintWoundTexture(
  ctx: CanvasRenderingContext2D,
  morph: ExitWoundMorphology,
  variant: number,
  rng: () => number
): void {
  const cx = TEX_HALF;
  const cy = TEX_HALF;
  ctx.clearRect(0, 0, TEX_SIZE, TEX_SIZE);
  const fbm = makeFbm(rng, 4, 5);

  if (morph === 'slit_y_tear') {
    const a = 31 + rng() * 8;
    const b = 6.5 + rng() * 3;
    const outline = buildOutline(rng, fbm, {
      a,
      b,
      amp: 0.16,
      jitter: 0.2,
      n: 22,
      shear: (rng() - 0.5) * 0.35,
      bend: (variant === 2 ? 1 : 0.35) * (rng() - 0.5) * 0.9,
      cx,
      cy,
    });
    const shape: ShapeLayerOpts = { smooth: true, bites: [], cx, cy };
    paintWoundBody(ctx, rng, {
      outline,
      shape,
      rimX: 1.28,
      rimY: 2.15,
      rimAlpha: 0.42,
      depthLayers: 2,
      depthShift: 2.2,
      fatEvert: variant !== 1,
    });
    // Subtle asymmetric Y-tear / hairline extensions (narrow margin)
    const endSign = variant === 2 ? -1 : 1;
    const armBase = endSign > 0 ? 0 : Math.PI;
    const armCount = variant === 1 ? 1 : 2;
    for (let k = 0; k < armCount; k++) {
      const spread = (variant === 1 ? 0.2 : 0.5 + k * 0.38) * (k % 2 === 0 ? 1 : -1) + (rng() - 0.5) * 0.2;
      const anchor = edgeAnchor(outline, armBase + spread * 0.25, cx, cy);
      paintLaceration(ctx, rng, anchor.x, anchor.y, armBase + spread, 16 + rng() * 20, 2.4 + rng());
    }
    const tailAnchor = edgeAnchor(outline, armBase + Math.PI, cx, cy);
    paintLaceration(ctx, rng, tailAnchor.x, tailAnchor.y, armBase + Math.PI + (rng() - 0.5) * 0.3, 9 + rng() * 12, 1.8);
    paintBloodSmear(ctx, rng, 0.28);
    applyRadialMask(ctx, 0.62);
    return;
  }

  if (morph === 'ragged_irregular') {
    const a = 40 + rng() * 9;
    const b = 24 + rng() * 10;
    const outline = buildOutline(rng, fbm, {
      a,
      b,
      amp: 0.36,
      jitter: 0.75,
      n: 30,
      shear: (rng() - 0.5) * 0.5,
      bend: (rng() - 0.5) * 0.5,
      cx,
      cy,
    });
    const shape: ShapeLayerOpts = { smooth: false, bites: [], cx, cy };
    paintWoundBody(ctx, rng, {
      outline,
      shape,
      rimX: 1.42,
      rimY: 1.6,
      rimAlpha: 0.55,
      depthLayers: 3,
      depthShift: 4,
      fatEvert: true,
    });
    const tears = variant === 0 ? 2 : variant === 1 ? 3 : 1;
    for (let k = 0; k < tears; k++) {
      const ang = rng() * Math.PI * 2;
      const anchor = edgeAnchor(outline, ang, cx, cy);
      paintLaceration(ctx, rng, anchor.x, anchor.y, ang + (rng() - 0.5) * 0.5, 18 + rng() * 22, 3.2 + rng() * 1.6);
    }
    paintBloodSmear(ctx, rng, 0.34);
    applyRadialMask(ctx, 0.7);
    return;
  }

  if (morph === 'asymmetric_stellate') {
    const a = 24 + rng() * 7;
    const b = 18 + rng() * 7;
    const outline = buildOutline(rng, fbm, {
      a,
      b,
      amp: 0.3,
      jitter: 0.5,
      n: 26,
      shear: (rng() - 0.5) * 0.45,
      bend: (rng() - 0.5) * 0.4,
      cx,
      cy,
    });
    const shape: ShapeLayerOpts = { smooth: true, bites: [], cx, cy };
    // Wide bruised halo behind the lacerations
    paintWoundBody(ctx, rng, {
      outline,
      shape,
      rimX: 1.7,
      rimY: 1.8,
      rimAlpha: 0.5,
      depthLayers: 4,
      depthShift: 5,
      fatEvert: true,
    });
    const count = 3 + variant; // 3, 4 or 5 irregular lacerations
    const weights: number[] = [];
    let total = 0;
    for (let k = 0; k < count; k++) {
      const w = 0.5 + rng() * 1.1;
      weights.push(w);
      total += w;
    }
    let ang = rng() * Math.PI * 2;
    const lmax = 82 + rng() * 22;
    for (let k = 0; k < count; k++) {
      ang += (weights[k] / total) * Math.PI * 2;
      const lenFrac = k === 0 ? 0.85 + rng() * 0.15 : 0.32 + rng() * 0.6;
      const useAng = ang + (rng() - 0.5) * 0.5;
      const anchor = edgeAnchor(outline, useAng, cx, cy);
      const centers = paintLaceration(ctx, rng, anchor.x, anchor.y, useAng, lmax * lenFrac, 4.4 + rng() * 2.4);
      if (lenFrac > 0.55 && rng() < 0.7) {
        const mid = centers[6 + Math.floor(rng() * 3)];
        const side = rng() < 0.5 ? -1 : 1;
        paintLaceration(ctx, rng, mid.x, mid.y, useAng + side * (0.45 + rng() * 0.7), lmax * lenFrac * (0.25 + rng() * 0.25), 2.4);
      }
    }
    paintBloodSmear(ctx, rng, 0.3);
    applyRadialMask(ctx, 0.78);
    return;
  }

  // blowout_scalloped
  const a = 49 + rng() * 9;
  const b = 38 + rng() * 10;
  const outline = buildOutline(rng, fbm, {
    a,
    b,
    amp: 0.22,
    jitter: 0.5,
    n: 28,
    shear: (rng() - 0.5) * 0.4,
    bend: (rng() - 0.5) * 0.5,
    cx,
    cy,
  });
  const biteCount = variant === 0 ? 8 : variant === 1 ? 10 : 9;
  const gaps: number[] = [];
  let gapTotal = 0;
  for (let k = 0; k < biteCount; k++) {
    const g = 0.45 + rng() * 1.2;
    gaps.push(g);
    gapTotal += g;
  }
  const bites: Bite[] = [];
  let bAng = rng() * Math.PI * 2;
  for (let k = 0; k < biteCount; k++) {
    bAng += (gaps[k] / gapTotal) * Math.PI * 2;
    const rr = 1 + (rng() - 0.35) * 0.18;
    bites.push({
      x: cx + Math.cos(bAng) * a * rr,
      y: cy + Math.sin(bAng) * b * rr,
      r: a * (0.15 + rng() * 0.17),
    });
  }
  const shape: ShapeLayerOpts = { smooth: true, bites, cx, cy };
  paintWoundBody(ctx, rng, {
    outline,
    shape,
    rimX: 1.2,
    rimY: 1.22,
    rimAlpha: 0.5,
    depthLayers: 4,
    depthShift: 6,
    fatEvert: true,
  });
  // Ragged tissue flaps tearing out of random scallops
  const flaps = 3 + Math.floor(rng() * 3);
  for (let k = 0; k < flaps; k++) {
    const bite = bites[Math.floor(rng() * bites.length)];
    const outAng = Math.atan2(bite.y - cy, bite.x - cx) + (rng() - 0.5) * 0.7;
    paintLaceration(
      ctx,
      rng,
      bite.x - Math.cos(outAng) * bite.r * 0.4,
      bite.y - Math.sin(outAng) * bite.r * 0.4,
      outAng,
      16 + rng() * 26,
      3.6 + rng() * 2
    );
  }
  paintBloodSmear(ctx, rng, 0.36);
  applyRadialMask(ctx, 0.8);
}

function paintFoulingTexture(ctx: CanvasRenderingContext2D, near: boolean, rng: () => number): void {
  ctx.clearRect(0, 0, TEX_SIZE, TEX_SIZE);
  const c = TEX_HALF;
  // Soot halo: transparent bullet-hole centre, dense collar, feathered falloff
  const soot = ctx.createRadialGradient(c, c, TEX_HALF * 0.08, c, c, TEX_HALF * 0.9);
  if (near) {
    soot.addColorStop(0, 'rgba(8, 6, 6, 0.0)');
    soot.addColorStop(0.18, 'rgba(8, 6, 6, 0.9)');
    soot.addColorStop(0.5, 'rgba(18, 14, 13, 0.52)');
    soot.addColorStop(1, 'rgba(18, 14, 13, 0)');
  } else {
    soot.addColorStop(0, 'rgba(10, 8, 8, 0.0)');
    soot.addColorStop(0.2, 'rgba(14, 10, 10, 0.2)');
    soot.addColorStop(0.6, 'rgba(20, 16, 14, 0.08)');
    soot.addColorStop(1, 'rgba(20, 16, 14, 0)');
  }
  ctx.fillStyle = soot;
  ctx.beginPath();
  ctx.arc(c, c, TEX_HALF * 0.9, 0, Math.PI * 2);
  ctx.fill();

  // Gaussian-ish soot specks
  const specks = near ? 2200 : 700;
  for (let i = 0; i < specks; i++) {
    const ang = rng() * Math.PI * 2;
    const rad = (rng() + rng() + rng()) / 3 * TEX_HALF * (near ? 0.78 : 0.95);
    ctx.fillStyle = `rgba(10, 8, 8, ${(near ? 0.28 : 0.18) + rng() * 0.3})`;
    ctx.beginPath();
    ctx.arc(c + Math.cos(ang) * rad, c + Math.sin(ang) * rad, 0.5 + rng() * 1.3, 0, Math.PI * 2);
    ctx.fill();
  }

  // Radial gunpowder stippling (punctate abrasions) — wider & sparser with distance
  const dots = near ? 190 : 120;
  const reach = near ? 0.74 : 0.95;
  for (let i = 0; i < dots; i++) {
    const ang = rng() * Math.PI * 2;
    const rad = (0.1 + Math.pow(rng(), 0.75) * reach) * TEX_HALF;
    const r = 1.1 + rng() * (near ? 2.2 : 1.7);
    ctx.fillStyle = `rgba(${52 + Math.floor(rng() * 24)}, ${14 + Math.floor(rng() * 8)}, 10, ${0.55 + rng() * 0.4})`;
    ctx.beginPath();
    ctx.ellipse(c + Math.cos(ang) * rad, c + Math.sin(ang) * rad, r, r * (0.7 + rng() * 0.4), ang, 0, Math.PI * 2);
    ctx.fill();
  }
  applyRadialMask(ctx, 0.7);
}

function paintContusionTexture(ctx: CanvasRenderingContext2D, rng: () => number): void {
  ctx.clearRect(0, 0, TEX_SIZE, TEX_SIZE);
  const fbm = makeFbm(rng, 4, 4);
  const outline = buildOutline(rng, fbm, {
    a: 70,
    b: 62,
    amp: 0.3,
    jitter: 0.4,
    n: 22,
    shear: (rng() - 0.5) * 0.3,
    bend: 0,
    cx: TEX_HALF,
    cy: TEX_HALF,
  });
  const shape: ShapeLayerOpts = { smooth: true, bites: [], cx: TEX_HALF, cy: TEX_HALF };
  ctx.save();
  ctx.shadowBlur = 26;
  ctx.shadowColor = 'rgba(88, 52, 40, 0.5)';
  ctx.fillStyle = 'rgba(112, 96, 52, 0.22)'; // faint yellow-green margin
  traceShape(ctx, outline, shape, 1.2, 1.2);
  ctx.fill();
  ctx.shadowColor = 'rgba(64, 20, 62, 0.7)';
  ctx.fillStyle = 'rgba(72, 26, 66, 0.55)'; // purplish contusion
  traceShape(ctx, outline, shape, 0.85, 0.85);
  ctx.fill();
  ctx.fillStyle = 'rgba(44, 12, 40, 0.5)';
  traceShape(ctx, outline, shape, 0.5, 0.5);
  ctx.fill();
  ctx.restore();
  // mottling
  for (let i = 0; i < 90; i++) {
    const ang = rng() * Math.PI * 2;
    const rad = rng() * 56;
    ctx.fillStyle = `rgba(${40 + Math.floor(rng() * 40)}, 14, ${44 + Math.floor(rng() * 36)}, ${0.1 + rng() * 0.18})`;
    ctx.beginPath();
    ctx.arc(TEX_HALF + Math.cos(ang) * rad, TEX_HALF + Math.sin(ang) * rad, 3 + rng() * 7, 0, Math.PI * 2);
    ctx.fill();
  }
  applyRadialMask(ctx, 0.55);
}

const rgba = (rgb: readonly number[], a: number): string => `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a})`;
const CORE_RGB = bloodRgb(BLOOD_PRESETS.woundCore.hex);
const CLOT_RGB = bloodRgb(BLOOD_HEX.clot);
const RIM_RGB = bloodRgb(BLOOD_HEX.freshRim);
const ABRASION_RGB = bloodRgb(BLOOD_HEX.abrasion);

/** Irregular closed radius path around the canvas centre (r(theta) = r0 * (1 + amp * fbm)). */
function pathIrregularCircle(ctx: CanvasRenderingContext2D, fbm: (u: number) => number, r0: number, amp: number, phase: number): void {
  const n = 48;
  ctx.beginPath();
  for (let i = 0; i <= n; i++) {
    const u = i / n;
    const th = u * Math.PI * 2;
    const r = r0 * (1 + amp * fbm(u + phase));
    const x = TEX_HALF + Math.cos(th) * r;
    const y = TEX_HALF + Math.sin(th) * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

/**
 * Forensic ENTRY wound (Layer 3): small dark recessed core with fresh crimson lips inside a thin reddish-brown
 * abrasion collar. Transparent outside the collar (the contusion halo is its own translucent Layer-1 decal).
 */
function paintEntryTexture(ctx: CanvasRenderingContext2D, rng: () => number): void {
  ctx.clearRect(0, 0, TEX_SIZE, TEX_SIZE);
  const fbm = makeFbm(rng, 3, 6);
  const ph = rng();
  // Thin abrasion collar (feathered outer edge, slightly eccentric like a real marginal abrasion)
  ctx.save();
  ctx.shadowColor = rgba(ABRASION_RGB, 0.55);
  ctx.shadowBlur = 10;
  ctx.fillStyle = rgba(ABRASION_RGB, 0.82);
  pathIrregularCircle(ctx, fbm, TEX_HALF * 0.56, 0.08, ph);
  ctx.fill();
  ctx.restore();
  // Fresh crimson dermal lips
  ctx.fillStyle = rgba(RIM_RGB, 0.96);
  pathIrregularCircle(ctx, fbm, TEX_HALF * 0.42, 0.1, ph + 0.37);
  ctx.fill();
  // Dark recessed core (deep ruby -> almost black at the centre: depth, not ink)
  const g = ctx.createRadialGradient(TEX_HALF, TEX_HALF, 1, TEX_HALF, TEX_HALF, TEX_HALF * 0.34);
  g.addColorStop(0, rgba(CLOT_RGB.map((c) => Math.round(c * 0.45)), 1));
  g.addColorStop(0.6, rgba(CLOT_RGB, 1));
  g.addColorStop(1, rgba(CORE_RGB, 0.98));
  ctx.fillStyle = g;
  pathIrregularCircle(ctx, fbm, TEX_HALF * 0.32, 0.12, ph + 0.71);
  ctx.fill();
  // Wet specular glint on the upper lip
  ctx.strokeStyle = 'rgba(255, 196, 200, 0.32)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(TEX_HALF, TEX_HALF, TEX_HALF * 0.37, Math.PI * 1.15, Math.PI * 1.65);
  ctx.stroke();
}

/** Layer-1 contusion halo: soft translucent purplish-crimson bruise, feathered to zero (no hard blotch edge). */
function paintHaloTexture(ctx: CanvasRenderingContext2D, rng: () => number): void {
  ctx.clearRect(0, 0, TEX_SIZE, TEX_SIZE);
  const fbm = makeFbm(rng, 3, 5);
  ctx.save();
  ctx.filter = 'blur(10px)';
  ctx.fillStyle = 'rgba(96, 30, 52, 0.42)';
  pathIrregularCircle(ctx, fbm, TEX_HALF * 0.62, 0.16, rng());
  ctx.fill();
  ctx.fillStyle = 'rgba(112, 22, 38, 0.36)';
  pathIrregularCircle(ctx, fbm, TEX_HALF * 0.36, 0.2, rng());
  ctx.fill();
  ctx.restore();
  applyRadialMask(ctx, 0.45);
}

// ---------------------------------------------------------------------------------------------------------------------
// Runtime records
// ---------------------------------------------------------------------------------------------------------------------

interface WoundGroup {
  readonly shotId: number;
  /** Layer 3 entry opening + Layer 1 entry / exit contusion halos (skin) */
  readonly entryDecal: Mesh | null;
  readonly entryHalo: Mesh | null;
  readonly entryHaloIntensity: number;
  readonly exitHalo: Mesh | null;
  readonly entryFouling: Mesh | null;
  readonly foulingIntensity: number;
  readonly exitDecal: Mesh | null;
  readonly contusion: Mesh | null;
  readonly fragments: InstancedMesh[];
  readonly bulge: Mesh | null;
  readonly bulgeBase: Vector3;
  readonly bulgeNormal: Vector3;
  readonly bulgeHeight: number;
  readonly bulgeHalfThickness: number;
  readonly retainedBullet: InstancedMesh | null;
  appliedU: number;
  appliedXray: boolean;
  appliedShell: number;
}

// ---------------------------------------------------------------------------------------------------------------------
// Main controller
// ---------------------------------------------------------------------------------------------------------------------

export class FirearmWoundVisuals {
  private readonly scene: Scene;
  private disposed = false;
  private xrayEnabled = false;
  private activeShotId = -1;

  // Cached pools (built ONCE)
  private readonly woundTextures: DynamicTexture[] = [];
  private readonly woundMaterials: PBRMaterial[] = []; // index = morphIdx * 3 + variant
  private readonly foulingTextures: DynamicTexture[] = [];
  private readonly foulingMaterials: PBRMaterial[] = []; // index = tier * 2 + variant
  private readonly contusionTextures: DynamicTexture[] = [];
  private readonly contusionMaterials: PBRMaterial[] = [];
  private readonly entryTextures: DynamicTexture[] = [];
  private readonly entryMaterials: PBRMaterial[] = [];
  private readonly haloTextures: DynamicTexture[] = [];
  private readonly haloMaterials: PBRMaterial[] = [];
  /** X-Ray outer skin opacity multiplier for every skin decal (slider-synced, never toggles X-Ray) */
  private shellAlpha = 1;

  private readonly boneTemplate: Mesh;
  private readonly tissueTemplate: Mesh;
  private readonly bulgeTemplate: Mesh;
  private readonly bulletTemplate: Mesh;
  private readonly matBone: StandardMaterial;
  private readonly matTissue: StandardMaterial;
  private readonly matBullet: StandardMaterial;
  private readonly skinTintMaterials = new Map<Material | null, StandardMaterial>();

  private readonly groups: WoundGroup[] = [];
  private totalFragments = 0;

  // Pre-allocated scratch (hot paths)
  private readonly scratchPos = new Vector3();
  /** Valid body surfaces only (enabled/visible flesh, never hair, accessories, blood or decal visuals) */
  private readonly skinPredicate = (m: AbstractMesh): boolean => isValidBodyHitMesh(m);

  constructor(scene: Scene) {
    this.scene = scene;

    // 12 wound textures + shared PBR/clearcoat materials
    for (let m = 0; m < MORPHOLOGIES.length; m++) {
      for (let v = 0; v < VARIANTS_PER_MORPHOLOGY; v++) {
        const name = `fw_exit_${MORPHOLOGIES[m]}_${v}`;
        const tex = this.makeTexture(name, (ctx, rng) => paintWoundTexture(ctx, MORPHOLOGIES[m], v, rng), 1000 * (m + 1) + 37 * v + 11);
        this.woundTextures.push(tex);
        this.woundMaterials.push(this.makeDecalMaterial(`${name}_mat`, tex, true, LAYER_WOUND.zOffset));
      }
    }
    // Entry fouling (near soot+stipple / far stipple) x 2 variants — entry only
    for (let tier = 0; tier < 2; tier++) {
      for (let v = 0; v < 2; v++) {
        const name = `fw_foul_${tier === 0 ? 'near' : 'far'}_${v}`;
        const tex = this.makeTexture(name, (ctx, rng) => paintFoulingTexture(ctx, tier === 0, rng), 7000 + tier * 100 + v * 13);
        this.foulingTextures.push(tex);
        this.foulingMaterials.push(this.makeDecalMaterial(`${name}_mat`, tex, false, LAYER_FOULING.zOffset));
      }
    }
    // Contusion decals for subcutaneous bulge
    for (let v = 0; v < 2; v++) {
      const name = `fw_contusion_${v}`;
      const tex = this.makeTexture(name, (ctx, rng) => paintContusionTexture(ctx, rng), 9100 + v * 17);
      this.contusionTextures.push(tex);
      this.contusionMaterials.push(this.makeDecalMaterial(`${name}_mat`, tex, false, LAYER_HALO.zOffset));
    }

    // Entry openings (Layer 3) + contusion halos (Layer 1)
    for (let v = 0; v < ENTRY_VARIANTS; v++) {
      const name = `fw_entry_${v}`;
      const tex = this.makeTexture(name, (ctx, rng) => paintEntryTexture(ctx, rng), 5300 + v * 29);
      this.entryTextures.push(tex);
      this.entryMaterials.push(this.makeDecalMaterial(`${name}_mat`, tex, true, LAYER_WOUND.zOffset));
    }
    for (let v = 0; v < HALO_VARIANTS; v++) {
      const name = `fw_halo_${v}`;
      const tex = this.makeTexture(name, (ctx, rng) => paintHaloTexture(ctx, rng), 6100 + v * 41);
      this.haloTextures.push(tex);
      this.haloMaterials.push(this.makeDecalMaterial(`${name}_mat`, tex, false, LAYER_HALO.zOffset));
    }
    for (const m of this.foulingMaterials) {
      m.zOffset = LAYER_FOULING.zOffset;
      m.zOffsetUnits = LAYER_FOULING.zOffset;
    }

    // Shared fragment / bulge / retained bullet templates (instanced; hidden sources)
    this.matBone = new StandardMaterial('fw_mat_bone', scene);
    this.matBone.diffuseColor = new Color3(0.9, 0.86, 0.76);
    this.matBone.specularColor = new Color3(0.2, 0.2, 0.18);
    this.matTissue = new StandardMaterial('fw_mat_tissue', scene);
    this.matTissue.diffuseColor = new Color3(0.62, 0.14, 0.14);
    this.matTissue.specularColor = new Color3(0.35, 0.22, 0.22);
    this.matBullet = new StandardMaterial('fw_mat_retained_bullet', scene);
    this.matBullet.diffuseColor = new Color3(0.72, 0.5, 0.3);
    this.matBullet.emissiveColor = new Color3(0.2, 0.12, 0.05);
    this.matBullet.specularColor = new Color3(0.9, 0.8, 0.6);

    this.boneTemplate = MeshBuilder.CreateCylinder(
      'fw_tpl_bone',
      { height: 0.006, diameterTop: 0, diameterBottom: 0.0026, tessellation: 4 },
      scene
    );
    this.boneTemplate.material = this.matBone;
    this.tissueTemplate = MeshBuilder.CreateSphere('fw_tpl_tissue', { diameter: 0.004, segments: 6 }, scene);
    this.tissueTemplate.material = this.matTissue;

    // Bulge: unit sphere, scaled per wound; material is swapped for the skin-tinted shared material per hit mesh
    this.bulgeTemplate = MeshBuilder.CreateSphere('fw_tpl_bulge', { diameter: 1, segments: 16 }, scene);

    // Mushroomed bullet: shank + flattened head merged into one mesh
    const shank = MeshBuilder.CreateCylinder('fw_tpl_shank', { height: 0.009, diameter: 0.0092, tessellation: 12 }, scene);
    shank.position.y = -0.004;
    const head = MeshBuilder.CreateSphere('fw_tpl_head', { diameter: 0.0205, segments: 10 }, scene);
    head.scaling.y = 0.42;
    head.position.y = 0.0015;
    head.bakeCurrentTransformIntoVertices();
    shank.bakeCurrentTransformIntoVertices();
    const merged = Mesh.MergeMeshes([shank, head], true, true, undefined, false, false);
    this.bulletTemplate = merged ?? MeshBuilder.CreateCylinder('fw_tpl_bullet_fallback', { height: 0.012, diameter: 0.01 }, scene);
    this.bulletTemplate.name = 'fw_tpl_bullet';
    this.bulletTemplate.material = this.matBullet;

    for (const tpl of [this.boneTemplate, this.tissueTemplate, this.bulgeTemplate, this.bulletTemplate]) {
      tpl.isPickable = false;
      tpl.isVisible = false;
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Pool construction helpers
  // -------------------------------------------------------------------------------------------------------------------

  private makeTexture(
    name: string,
    paint: (ctx: CanvasRenderingContext2D, rng: () => number) => void,
    seed: number
  ): DynamicTexture {
    const tex = new DynamicTexture(name, { width: TEX_SIZE, height: TEX_SIZE }, this.scene, true);
    tex.hasAlpha = true;
    tex.wrapU = 0; // CLAMP
    tex.wrapV = 0;
    const ctx = tex.getContext() as CanvasRenderingContext2D;
    paint(ctx, mulberry32(seed));
    tex.update(true);
    return tex;
  }

  private makeDecalMaterial(name: string, tex: DynamicTexture, wet: boolean, zOffset: number): PBRMaterial {
    const m = new PBRMaterial(name, this.scene);
    m.albedoTexture = tex;
    m.useAlphaFromAlbedoTexture = true;
    m.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
    m.metallic = 0;
    m.roughness = wet ? 0.4 : 0.88;
    m.environmentIntensity = 0.55;
    m.clearCoat.isEnabled = wet;
    if (wet) {
      applyWetSurfaceOptics(m, this.scene, {
        roughness: 0.12,
        clearCoatIntensity: 0.9,
        clearCoatRoughness: 0.04,
        envIntensity: 1.25,
      });
    }
    m.backFaceCulling = false;
    m.disableDepthWrite = true;
    m.zOffset = zOffset;
    m.zOffsetUnits = zOffset;
    return m;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Geometry helpers
  // -------------------------------------------------------------------------------------------------------------------

  /**
   * Resolves the underlying character skin surface at `point`.
   * 1. Tight probe (±1.5 cm along -outwardNormal) requiring `isFleshHit` (passes through mixed-atlas cloth texels).
   * 2. Pass-through fallback along `travelDir` (up to 7 cm) so shots penetrating waist/layered clothing always
   *    project the crisp skin bullet wound onto the body mesh beneath (`Object_557` / `Object_559`).
   */
  private resolveSkinSurface(
    point: Vector3,
    outwardNormal: Vector3,
    travelDir?: Vector3,
    isExit = false
  ): SkinSurfaceTarget | null {
    const PROBE_LIFT = 0.03;
    const origin = point.add(outwardNormal.scale(PROBE_LIFT));
    const ray = new Ray(origin, outwardNormal.scale(-1), 0.09);
    let best: SkinSurfaceTarget | null = null;
    let bestErr = 0.015;
    for (const hit of this.scene.multiPickWithRay(ray, this.skinPredicate) ?? []) {
      if (!hit.hit || !hit.pickedMesh || !hit.pickedPoint || !Number.isFinite(hit.distance)) continue;
      if (!isFleshHit(hit)) continue;
      const err = Math.abs(hit.distance - PROBE_LIFT);
      if (err <= bestErr) {
        bestErr = err;
        const n = hit.getNormal(true)?.clone() ?? outwardNormal.clone();
        if (n.lengthSquared() < 1e-8) n.copyFrom(outwardNormal);
        else n.normalize();
        best = { mesh: hit.pickedMesh, point: hit.pickedPoint.clone(), normal: n };
      }
    }
    if (best) return best;

    if (travelDir && travelDir.lengthSquared() > 1e-8) {
      const dir = travelDir.clone().normalize();
      const probeDir = isExit ? dir.scale(-1) : dir;
      const start = point.subtract(probeDir.scale(0.015));
      const passRay = new Ray(start, probeDir, 0.085);
      let nearestDist = Infinity;
      for (const hit of this.scene.multiPickWithRay(passRay, this.skinPredicate) ?? []) {
        if (!hit.hit || !hit.pickedMesh || !hit.pickedPoint || !Number.isFinite(hit.distance)) continue;
        if (!isFleshHit(hit)) continue;
        if (hit.distance < nearestDist) {
          nearestDist = hit.distance;
          const n = hit.getNormal(true)?.clone() ?? outwardNormal.clone();
          if (n.lengthSquared() < 1e-8) n.copyFrom(outwardNormal);
          else n.normalize();
          best = { mesh: hit.pickedMesh, point: hit.pickedPoint.clone(), normal: n };
        }
      }
    }
    return best;
  }

  /** Decal roll so decal +U (long wound axis) aligns with tangent `t` (same math as Babylon's decal builder). */
  private computeDecalAngle(n: Vector3, t: Vector3): number {
    const yaw = -Math.atan2(n.z, n.x) - Math.PI / 2;
    const len = Math.sqrt(n.x * n.x + n.z * n.z);
    const pitch = Math.atan2(n.y, len);
    Matrix.RotationYawPitchRollToRef(yaw, pitch, 0, _scratchBaseMat);
    Vector3.TransformNormalToRef(Vector3.Right(), _scratchBaseMat, _scratchBaseX);
    Vector3.TransformNormalToRef(Vector3.Up(), _scratchBaseMat, _scratchBaseY);
    return Math.atan2(Vector3.Dot(t, _scratchBaseY), Vector3.Dot(t, _scratchBaseX));
  }

  /**
   * Projects a hard-clamped decal. `hitMesh.computeWorldMatrix(true)` is ALWAYS called immediately before
   * `CreateDecal`. The decal is parented to `hitMesh` (localMode) so it follows recoil/skeleton and is never scaled.
   */
  private projectDecal(
    name: string,
    hitMesh: AbstractMesh,
    point: Vector3,
    surfaceNormal: Vector3,
    travelDir: Vector3,
    outward: boolean,
    width: number,
    height: number,
    rollJitter: number,
    flipU: boolean,
    material: PBRMaterial,
    alphaIndex: number = LAYER_WOUND.alphaIndex
  ): Mesh | null {
    if (!isFiniteVec(point) || !isFiniteVec(surfaceNormal) || surfaceNormal.lengthSquared() < 1e-8) return null;

    // Validate / orient the surface normal against the bullet travel direction
    const n = surfaceNormal.clone().normalize();
    const d = travelDir.lengthSquared() > 1e-8 ? travelDir.clone().normalize() : n.scale(outward ? 1 : -1);
    const facing = Vector3.Dot(n, d);
    if (outward ? facing < 0 : facing > 0) n.scaleInPlace(-1);
    const incidence = clamp(Math.abs(Vector3.Dot(n, d)), 0.2, 1);

    // Oblique elongation along the (tangent-projected) trajectory; hard clamps even at grazing angles
    const obl = Math.min(1.6, 1 / incidence);
    const w = clamp(width * obl, MIN_DECAL_EXTENT, MAX_DECAL_EXTENT);
    const h = clamp(height, MIN_DECAL_EXTENT, MAX_DECAL_EXTENT);
    const depth = clamp(Math.min(w, h) * 0.3, MIN_DECAL_DEPTH, incidence < 0.45 ? MIN_DECAL_DEPTH + 0.002 : MAX_DECAL_DEPTH);

    // Tangent along bullet trajectory (fallback: arbitrary tangent)
    const dn = Vector3.Dot(d, n);
    const tangent = new Vector3(d.x - n.x * dn, d.y - n.y * dn, d.z - n.z * dn);
    if (tangent.lengthSquared() < 1e-6) {
      Vector3.CrossToRef(Math.abs(n.y) > 0.95 ? Vector3.Right() : Vector3.Up(), n, tangent);
    }
    tangent.normalize();
    const roll = this.computeDecalAngle(n, tangent) + rollJitter + (Math.random() < 0.5 ? Math.PI : 0);

    const build = (bw: number, bh: number): Mesh | null => {
      let built: Mesh | null = null;
      try {
        hitMesh.computeWorldMatrix(true);
        built = MeshBuilder.CreateDecal(name, hitMesh, {
          position: point.clone(),
          normal: n,
          size: new Vector3(bw, bh, depth),
          angle: roll,
          cullBackFaces: true,
          localMode: true,
        });
      } catch {
        built = null;
      }
      if (built && built.getTotalVertices() === 0) {
        built.dispose(false, false);
        built = null;
      }
      return built;
    };
    let decal = build(w, h);
    if (!decal) return null;
    // World-space size normalization: skin and garment sub-meshes (different world scale / skinning) must
    // produce the same physical footprint for the same requested extent -> re-project once if off.
    const sizeFix = normalizeDecalScaleFactor(measureDecalFootprintRadius(decal, point, n), w, h);
    if (sizeFix !== 1) {
      const fixed = build(w * sizeFix, h * sizeFix);
      if (fixed) {
        decal.dispose(false, false);
        decal = fixed;
      }
    }
    decal.computeWorldMatrix(true);
    decal.refreshBoundingInfo(true, true);
    const bb = decal.getBoundingInfo().boundingBox;
    const maxExt = Math.max(bb.extendSizeWorld.x, bb.extendSizeWorld.y, bb.extendSizeWorld.z) * 2;
    const centerDist = Vector3.Distance(bb.centerWorld, point);
    if (
      !Number.isFinite(maxExt) ||
      !Number.isFinite(centerDist) ||
      maxExt > MAX_DECAL_EXTENT * 1.7 ||
      centerDist > Math.max(0.04, Math.max(w, h) * 0.85)
    ) {
      decal.dispose(false, false);
      return null;
    }

    // Optional UV flip: mutate the decal's own UV buffer ONCE (never touches the shared material)
    if (flipU) {
      const uvs = decal.getVerticesData(VertexBuffer.UVKind);
      if (uvs) {
        for (let i = 0; i < uvs.length; i += 2) uvs[i] = 1 - uvs[i];
        decal.updateVerticesData(VertexBuffer.UVKind, uvs);
      }
    }

    decal.material = material;
    decal.isPickable = false;
    decal.alphaIndex = alphaIndex;
    decal.metadata = { isBloodVisual: true, isWoundDecal: true };
    decal.scaling.set(1, 1, 1); // decals are NEVER scaled afterwards
    decal.isVisible = false;
    decal.visibility = 0;
    return decal;
  }

  private worldToLocalPoint(inv: Matrix, p: Vector3): Vector3 {
    return Vector3.TransformCoordinates(p, inv);
  }

  private worldToLocalDir(inv: Matrix, d: Vector3): Vector3 {
    return Vector3.TransformNormal(d, inv).normalize();
  }

  private getSkinTintMaterial(skin: Material | null): StandardMaterial {
    const cached = this.skinTintMaterials.get(skin);
    if (cached) return cached;

    const mat = new StandardMaterial(`fw_mat_skin_tint_${this.skinTintMaterials.size}`, this.scene);
    const fallback = new Color3(0.88, 0.68, 0.6);
    let base = fallback.clone();
    let tex: BaseTexture | null = null;
    if (skin instanceof PBRMaterial) {
      tex = skin.albedoTexture;
      if (!tex) base = skin.albedoColor.clone();
    } else if (skin instanceof StandardMaterial) {
      tex = skin.diffuseTexture;
      if (!tex) base = skin.diffuseColor.clone();
    }
    // Barely-there purple tint so the lump reads as bruised tissue
    mat.diffuseColor = Color3.Lerp(base, new Color3(0.36, 0.18, 0.3), 0.07).scale(0.97);
    mat.specularColor = new Color3(0.12, 0.1, 0.1);
    mat.specularPower = 48;
    mat.backFaceCulling = true;
    this.skinTintMaterials.set(skin, mat);

    if (tex) this.sampleSkinTexture(tex, mat, fallback);
    return mat;
  }

  /** One-time async average of skin-like pixels in the material's texture (ignores hair / clothes / eyes). */
  private sampleSkinTexture(tex: BaseTexture, target: StandardMaterial, fallback: Color3): void {
    let pending: Promise<ArrayBufferView> | null = null;
    try {
      pending = tex.readPixels() ?? null;
    } catch {
      pending = null;
    }
    if (!pending) {
      target.diffuseColor = Color3.Lerp(fallback, new Color3(0.36, 0.18, 0.3), 0.07).scale(0.97);
      return;
    }
    pending
      .then((buf) => {
        if (this.disposed) return;
        const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        const count = Math.floor(bytes.length / 4);
        const stride = Math.max(1, Math.floor(count / 6000));
        let r = 0;
        let g = 0;
        let b = 0;
        let n = 0;
        for (let i = 0; i < count; i += stride) {
          const o = i * 4;
          const pr = bytes[o];
          const pg = bytes[o + 1];
          const pb = bytes[o + 2];
          if (bytes[o + 3] < 200) continue;
          if (pr > 110 && pr >= pg && pg >= pb * 0.95 && pr - pb > 22 && pr - pb < 125) {
            r += pr;
            g += pg;
            b += pb;
            n++;
          }
        }
        const avg = n >= 24 ? new Color3(r / n / 255, g / n / 255, b / n / 255) : fallback;
        target.diffuseColor = Color3.Lerp(avg, new Color3(0.36, 0.18, 0.3), 0.07).scale(0.97);
      })
      .catch(() => {
        target.diffuseColor = Color3.Lerp(fallback, new Color3(0.36, 0.18, 0.3), 0.07).scale(0.97);
      });
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Spawn (called once per pellet when the shot visuals are created — NOT per frame)
  // -------------------------------------------------------------------------------------------------------------------

  spawnWound(p: FirearmWoundSpawnParams): FirearmWoundSpawnResult {
    const none: FirearmWoundSpawnResult = {
      morphology: null,
      hasExitWound: false,
      hasEntryFouling: false,
      hasSubcutaneousBullet: false,
    };
    if (this.disposed) return none;

    while (this.groups.length >= MAX_WOUND_GROUPS) {
      const oldest = this.groups.shift();
      if (oldest) this.disposeGroup(oldest);
    }

    const parent = p.bodyParent;
    parent.computeWorldMatrix(true);
    const inv = new Matrix();
    parent.getWorldMatrix().invertToRef(inv);

    const entrySkinTarget =
      p.entrySkinOverride ?? this.resolveSkinSurface(p.entryPoint, p.entryNormal, p.entryDirection, false);

    // --- Entry fouling (ENTRY ONLY; exit wounds are always clean) ---
    let entryFouling: Mesh | null = null;
    let foulingIntensity = 0;
    if (p.isPrimaryPellet && p.distanceMeters < FOULING_MAX_DISTANCE_M && entrySkinTarget) {
      const d = Math.max(0.0, p.distanceMeters);
      const near = d < FOULING_NEAR_DISTANCE_M;
      const size = near ? lerp(0.05, 0.075, d / FOULING_NEAR_DISTANCE_M) : lerp(0.078, 0.095, (d - FOULING_NEAR_DISTANCE_M) / (FOULING_MAX_DISTANCE_M - FOULING_NEAR_DISTANCE_M));
      foulingIntensity = d <= 0.2 ? 1 : near ? lerp(1, 0.6, (d - 0.2) / 0.3) : lerp(0.5, 0.12, (d - FOULING_NEAR_DISTANCE_M) / (FOULING_MAX_DISTANCE_M - FOULING_NEAR_DISTANCE_M));
      const variant = Math.floor(Math.random() * 2);
      entryFouling = this.projectDecal(
        `fw_entry_fouling_${p.shotId}_${p.pelletIndex}`,
        entrySkinTarget.mesh,
        entrySkinTarget.point,
        entrySkinTarget.normal,
        p.entryDirection,
        false,
        size,
        size,
        (Math.random() - 0.5) * Math.PI,
        Math.random() < 0.5,
        this.foulingMaterials[(near ? 0 : 1) * 2 + variant],
        LAYER_FOULING.alphaIndex
      );
    }

    // --- Entry opening (Layer 3) + energy-scaled contusion halo (Layer 1), conformal skin decals ---
    // (pass-through ensures shots penetrating waist/layered clothing always mark the underlying body skin)
    let entryDecal: Mesh | null = null;
    let entryHalo: Mesh | null = null;
    const energy = clamp(p.impactEnergy01, 0, 1);
    const entryHaloIntensity = clamp(0.45 + 0.4 * energy + (p.hitBone ? 0.1 : 0), 0, 0.95);
    if (entrySkinTarget) {
      const ext = clamp(p.entryDiameter, 0.009, 0.036);
      entryDecal = this.projectDecal(
        `fw_entry_${p.shotId}_${p.pelletIndex}`,
        entrySkinTarget.mesh,
        entrySkinTarget.point,
        entrySkinTarget.normal,
        p.entryDirection,
        false,
        ext,
        ext,
        0,
        false,
        this.entryMaterials[Math.floor(Math.random() * ENTRY_VARIANTS)],
        LAYER_WOUND.alphaIndex
      );
      const haloExt = clamp(ext * (2.0 + 1.6 * energy), 0.024, 0.07);
      entryHalo = this.projectDecal(
        `fw_entry_halo_${p.shotId}_${p.pelletIndex}`,
        entrySkinTarget.mesh,
        entrySkinTarget.point,
        entrySkinTarget.normal,
        p.entryDirection,
        false,
        haloExt,
        haloExt,
        (Math.random() - 0.5) * Math.PI,
        Math.random() < 0.5,
        this.haloMaterials[Math.floor(Math.random() * HALO_VARIANTS)],
        LAYER_HALO.alphaIndex
      );
    }

    // --- Exit wound (through-and-through) ---
    let exitDecal: Mesh | null = null;
    let exitHalo: Mesh | null = null;
    const fragments: InstancedMesh[] = [];
    let morphology: ExitWoundMorphology | null = null;
    if (p.isThroughAndThrough && p.exitPoint && p.exitNormal) {
      let exitsThisShot = 0;
      for (const g of this.groups) if (g.shotId === p.shotId && g.exitDecal) exitsThisShot++;
      if (exitsThisShot < MAX_EXIT_WOUNDS_PER_SHOT) {
        morphology = selectExitMorphology({
          weapon: p.weapon,
          residualVelocityMs: p.residualVelocityMs,
          distanceMeters: p.distanceMeters,
          hitBone: p.hitBone,
        });
        const exitSkinTarget =
          p.exitSkinOverride ?? this.resolveSkinSurface(p.exitPoint, p.exitNormal, p.exitDirection, true);
        if (exitSkinTarget) {
          const morphIdx = MORPHOLOGIES.indexOf(morphology);
          const variant = Math.floor(Math.random() * VARIANTS_PER_MORPHOLOGY);
          const massKg = p.weapon.projectileMassGrams / 1000;
          const muzzleKE = Math.max(1, 0.5 * massKg * p.weapon.muzzleVelocityMs * p.weapon.muzzleVelocityMs);
          const eRatio = clamp((0.5 * massKg * p.residualVelocityMs * p.residualVelocityMs) / muzzleKE, 0, 1);
          const pelletScale = p.weapon.category === 'shotgun' && !p.weapon.isSlug && p.weapon.pelletCount > 1 ? 0.55 : 1;
          const jitter = 1 + (Math.random() * 2 - 1) * 0.08; // natural size variance +-8%
          const extent = MORPH_EXTENT_M[morphology] * jitter * (0.96 + 0.08 * eRatio) * pelletScale;
          exitDecal = this.projectDecal(
            `fw_exit_${morphology}_${p.shotId}_${p.pelletIndex}`,
            exitSkinTarget.mesh,
            exitSkinTarget.point,
            exitSkinTarget.normal,
            p.exitDirection,
            true,
            extent,
            extent,
            (Math.random() - 0.5) * 0.6,
            Math.random() < 0.5,
            this.woundMaterials[morphIdx * VARIANTS_PER_MORPHOLOGY + variant],
            LAYER_WOUND.alphaIndex
          );
          if (exitDecal) {
            const haloExt = clamp(extent * 1.7, 0.03, MAX_DECAL_EXTENT);
            exitHalo = this.projectDecal(
              `fw_exit_halo_${p.shotId}_${p.pelletIndex}`,
              exitSkinTarget.mesh,
              exitSkinTarget.point,
              exitSkinTarget.normal,
              p.exitDirection,
              true,
              haloExt,
              haloExt,
              (Math.random() - 0.5) * Math.PI,
              Math.random() < 0.5,
              this.haloMaterials[Math.floor(Math.random() * HALO_VARIANTS)],
              LAYER_HALO.alphaIndex
            );
          }
          if (exitDecal && (p.weapon.category === 'rifle' || p.hitBone)) {
            this.spawnFragments(p, inv, extent, fragments);
          }
        }
      }
    }

    // --- Subcutaneous retained bullet (near-exit non-perforation ONLY) ---
    let bulge: Mesh | null = null;
    let contusion: Mesh | null = null;
    let retainedBullet: InstancedMesh | null = null;
    const bulgeBase = new Vector3();
    const bulgeNormal = new Vector3(0, 1, 0);
    let bulgeHeight = 0;
    let bulgeHalfThickness = 0.01;
    if (p.isRetained && !p.isThroughAndThrough && p.retainedEnd && p.trackLengthCm > 0) {
      const dir = p.exitDirection.lengthSquared() > 1e-8 ? p.exitDirection.clone().normalize() : p.entryDirection.clone().normalize();
      // Probe inward from beyond the opposite skin back towards the stopping point
      const probeOrigin = p.retainedEnd.add(dir.scale(SUBCUT_PROBE_M));
      const probe = this.scene.pickWithRay(new Ray(probeOrigin, dir.scale(-1), SUBCUT_PROBE_M), this.skinPredicate);
      if (probe && probe.hit && probe.pickedMesh && probe.pickedPoint) {
        const remaining = SUBCUT_PROBE_M - probe.distance;
        const fraction = p.trackLengthCm / (p.trackLengthCm + remaining * 100);
        if (
          remaining >= 0 &&
          remaining <= SUBCUT_MAX_REMAINING_M &&
          fraction >= SUBCUT_MIN_FRACTION &&
          fraction <= SUBCUT_MAX_FRACTION
        ) {
          const skinMesh = probe.pickedMesh;
          const worldNormal = probe.getNormal(true) ?? dir;
          const outN = worldNormal.clone().normalize();
          if (Vector3.Dot(outN, dir) < 0) outN.scaleInPlace(-1);

          const proximity = clamp(1 - remaining / SUBCUT_MAX_REMAINING_M, 0.25, 1);
          bulgeHeight = lerp(0.004, 0.011, proximity);
          bulgeHalfThickness = 0.011;
          const width = lerp(0.026, 0.036, proximity);

          bulge = this.bulgeTemplate.clone(`fw_bulge_${p.shotId}_${p.pelletIndex}`, null, true);
          if (bulge) {
            bulge.material = this.getSkinTintMaterial(skinMesh.material);
            bulge.parent = parent;
            bulge.isPickable = false;
            bulge.isVisible = false;
            bulge.scaling.set(width, bulgeHalfThickness * 2, width);
            bulgeBase.copyFrom(this.worldToLocalPoint(inv, probe.pickedPoint));
            bulgeNormal.copyFrom(this.worldToLocalDir(inv, outN));
            bulge.rotationQuaternion = new Quaternion();
            Quaternion.FromUnitVectorsToRef(Vector3.Up(), bulgeNormal, bulge.rotationQuaternion);
          }

          contusion = this.projectDecal(
            `fw_contusion_${p.shotId}_${p.pelletIndex}`,
            skinMesh,
            probe.pickedPoint,
            outN,
            dir,
            true,
            0.052,
            0.052,
            (Math.random() - 0.5) * Math.PI,
            Math.random() < 0.5,
            this.contusionMaterials[Math.floor(Math.random() * 2)],
            LAYER_HALO.alphaIndex
          );

          // Deformed bullet lodged at the exact stopping coordinate, directly beneath the bulge (X-Ray only)
          retainedBullet = this.bulletTemplate.createInstance(`fw_retained_${p.shotId}_${p.pelletIndex}`);
          retainedBullet.parent = parent;
          retainedBullet.isPickable = false;
          retainedBullet.isVisible = false;
          retainedBullet.position.copyFrom(this.worldToLocalPoint(inv, p.retainedEnd));
          retainedBullet.rotationQuaternion = new Quaternion();
          Quaternion.FromUnitVectorsToRef(Vector3.Up(), this.worldToLocalDir(inv, dir), retainedBullet.rotationQuaternion);
          const bulletScale = p.weapon.isSlug ? 1.35 : p.weapon.expandsOnImpact ? 1.0 : 0.82;
          retainedBullet.scaling.setAll(bulletScale);
        }
      }
    }

    const hasSub = Boolean(bulge && retainedBullet);
    if (!hasSub) {
      // Do not leave half-built subcutaneous pieces around
      bulge?.dispose(false, false);
      contusion?.dispose(false, false);
      retainedBullet?.dispose();
      bulge = null;
      contusion = null;
      retainedBullet = null;
    }

    const group: WoundGroup = {
      shotId: p.shotId,
      entryDecal,
      entryHalo,
      entryHaloIntensity,
      exitHalo,
      entryFouling,
      foulingIntensity,
      exitDecal,
      contusion,
      fragments,
      bulge,
      bulgeBase,
      bulgeNormal,
      bulgeHeight,
      bulgeHalfThickness,
      retainedBullet,
      appliedU: -1,
      appliedXray: !this.xrayEnabled,
      appliedShell: -1,
    };
    this.groups.push(group);
    this.activeShotId = p.shotId;
    this.applyGroup(group, 0);

    return {
      morphology: exitDecal ? morphology : null,
      hasExitWound: exitDecal !== null,
      hasEntryFouling: entryFouling !== null,
      hasSubcutaneousBullet: hasSub,
    };
  }

  /** Subtle protruding bone / tissue micro-fragments at the exit rim (hard-capped, instanced) */
  private spawnFragments(p: FirearmWoundSpawnParams, inv: Matrix, extent: number, out: InstancedMesh[]): void {
    if (!p.exitPoint || !p.exitNormal) return;
    const n = p.exitNormal.clone().normalize();
    if (Vector3.Dot(n, p.exitDirection) < 0) n.scaleInPlace(-1);
    const t1 = Vector3.Cross(Math.abs(n.y) > 0.95 ? Vector3.Right() : Vector3.Up(), n).normalize();
    const t2 = Vector3.Cross(n, t1).normalize();

    const desired = Math.min(MAX_FRAGMENTS_PER_WOUND, (p.weapon.category === 'rifle' ? 3 : 2) + (p.hitBone ? 2 : 0));
    const allowed = Math.max(0, Math.min(desired, MAX_TOTAL_FRAGMENTS - this.totalFragments));
    for (let k = 0; k < allowed; k++) {
      const isBone = p.hitBone ? k % 2 === 0 : k === 0;
      const ang = Math.random() * Math.PI * 2;
      const radial = extent * 0.5 * (0.22 + Math.random() * 0.22);
      const rx = Math.cos(ang);
      const ry = Math.sin(ang);
      const worldPos = new Vector3(
        p.exitPoint.x + (t1.x * rx + t2.x * ry) * radial + n.x * 0.0012,
        p.exitPoint.y + (t1.y * rx + t2.y * ry) * radial + n.y * 0.0012,
        p.exitPoint.z + (t1.z * rx + t2.z * ry) * radial + n.z * 0.0012
      );
      const axis = new Vector3(
        n.x * 0.55 + (t1.x * rx + t2.x * ry) * 0.45,
        n.y * 0.55 + (t1.y * rx + t2.y * ry) * 0.45,
        n.z * 0.55 + (t1.z * rx + t2.z * ry) * 0.45
      ).normalize();
      const inst = (isBone ? this.boneTemplate : this.tissueTemplate).createInstance(`fw_frag_${p.shotId}_${p.pelletIndex}_${k}`);
      inst.parent = p.bodyParent;
      inst.isPickable = false;
      inst.isVisible = false;
      inst.position.copyFrom(this.worldToLocalPoint(inv, worldPos));
      inst.rotationQuaternion = new Quaternion();
      Quaternion.FromUnitVectorsToRef(Vector3.Up(), this.worldToLocalDir(inv, axis), inst.rotationQuaternion);
      const s = 0.7 + Math.random() * 0.8;
      if (isBone) inst.scaling.set(s, s * (0.9 + Math.random() * 0.6), s);
      else inst.scaling.set(s * 1.3, s * 0.5, s);
      out.push(inst);
      this.totalFragments++;
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Deterministic timeline (NO allocations)
  // -------------------------------------------------------------------------------------------------------------------

  /** Deterministic reveal of the active (latest) shot's wounds at normalized progress t in [0, 1]. */
  onScrub(t: number): void {
    this.setShotProgress(this.activeShotId, t);
  }

  /** Deterministic reveal for a specific shot (Play / Pause / reverse scrub all map here). */
  setShotProgress(shotId: number, t: number): void {
    const u = t < 0 ? 0 : t > 1 ? 1 : t;
    for (let i = 0; i < this.groups.length; i++) {
      const g = this.groups[i];
      if (g.shotId === shotId) this.applyGroup(g, u);
    }
  }

  /** Snaps the latest shot's wounds to t = 1.0 (new shot fired / mode switched while t < 1.0). */
  commitLatestToFinal(): void {
    this.setShotProgress(this.activeShotId, 1);
  }

  /** X-Ray toggle hook: retained subcutaneous bullet is only visible while X-Ray is enabled. */
  setXRayVisible(enabled: boolean): void {
    if (this.xrayEnabled === enabled) return;
    this.xrayEnabled = enabled;
    for (let i = 0; i < this.groups.length; i++) {
      const g = this.groups[i];
      this.applyGroup(g, g.appliedU < 0 ? 0 : g.appliedU);
    }
  }

  /** X-Ray slider sync: every skin wound decal fades with the outer skin shell opacity. */
  setShellAlpha(skinAlpha: number): void {
    const a = clamp(skinAlpha, 0, 1);
    if (a === this.shellAlpha) return;
    this.shellAlpha = a;
    for (let i = 0; i < this.groups.length; i++) {
      const g = this.groups[i];
      this.applyGroup(g, g.appliedU < 0 ? 0 : g.appliedU);
    }
  }

  private applyGroup(g: WoundGroup, u: number): void {
    if (g.appliedU === u && g.appliedXray === this.xrayEnabled && g.appliedShell === this.shellAlpha) return;
    g.appliedU = u;
    g.appliedXray = this.xrayEnabled;
    g.appliedShell = this.shellAlpha;
    const shell = this.shellAlpha;
    const setVis = (m: Mesh | null, vis: number): void => {
      if (!m || m.isDisposed()) return;
      const v = vis * shell;
      m.isVisible = v > 0.01;
      m.visibility = v;
    };

    // Entry: opening snaps in at impact (crisp), halo spreads slowly afterwards (pure f(u))
    setVis(g.entryDecal, smooth01((u - U_ENTRY) / 0.03));
    setVis(g.entryHalo, smooth01((u - U_ENTRY) / 0.45) * g.entryHaloIntensity);
    setVis(g.entryFouling, smooth01((u - U_ENTRY) / 0.05) * g.foulingIntensity);
    setVis(g.exitDecal, smooth01((u - U_EXIT) / 0.06));
    setVis(g.exitHalo, smooth01((u - U_EXIT) / 0.14) * 0.85);

    const showFragments = u >= U_EXIT + 0.03;
    for (let i = 0; i < g.fragments.length; i++) {
      const f = g.fragments[i];
      if (!f.isDisposed()) f.isVisible = showFragments;
    }

    const bulge = g.bulge;
    if (bulge && !bulge.isDisposed()) {
      const grow = smooth01((u - 0.72) / 0.22);
      bulge.isVisible = grow > 0.02;
      if (bulge.isVisible) {
        const off = g.bulgeHeight * grow - g.bulgeHalfThickness;
        this.scratchPos.copyFrom(g.bulgeNormal).scaleInPlace(off).addInPlace(g.bulgeBase);
        bulge.position.copyFrom(this.scratchPos);
      }
    }

    setVis(g.contusion, smooth01((u - 0.86) / 0.07) * 0.92);

    const bullet = g.retainedBullet;
    if (bullet && !bullet.isDisposed()) {
      bullet.isVisible = this.xrayEnabled && u >= U_EXIT;
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Cleanup
  // -------------------------------------------------------------------------------------------------------------------

  private disposeGroup(g: WoundGroup): void {
    const killMesh = (m: AbstractMesh | null): void => {
      if (m && !m.isDisposed()) m.dispose(false, false);
    };
    killMesh(g.entryFouling);
    killMesh(g.entryDecal);
    killMesh(g.entryHalo);
    killMesh(g.exitHalo);
    killMesh(g.exitDecal);
    killMesh(g.contusion);
    killMesh(g.bulge);
    killMesh(g.retainedBullet);
    for (const f of g.fragments) killMesh(f);
    this.totalFragments = Math.max(0, this.totalFragments - g.fragments.length);
    g.fragments.length = 0;
  }

  /** Releases every wound belonging to one shot (engine evicts / removes that shot's visuals). */
  releaseShot(shotId: number): void {
    for (let i = this.groups.length - 1; i >= 0; i--) {
      if (this.groups[i].shotId === shotId) {
        this.disposeGroup(this.groups[i]);
        this.groups.splice(i, 1);
      }
    }
    if (this.activeShotId === shotId) {
      this.activeShotId = this.groups.length > 0 ? this.groups[this.groups.length - 1].shotId : -1;
    }
  }

  /** Disposes ALL spawned meshes/instances and skin-tint materials; the cached texture/material pool is kept. */
  reset(): void {
    for (const g of this.groups) this.disposeGroup(g);
    this.groups.length = 0;
    this.totalFragments = 0;
    this.activeShotId = -1;
    for (const mat of this.skinTintMaterials.values()) mat.dispose(false, false);
    this.skinTintMaterials.clear();
  }

  /** Full teardown including the cached pool (scene shutdown only). */
  dispose(): void {
    this.reset();
    this.disposed = true;
    for (const m of this.woundMaterials) {
      m.reflectionTexture = null;
      m.dispose(false, false);
    }
    for (const m of this.foulingMaterials) m.dispose(false, false);
    for (const m of this.contusionMaterials) m.dispose(false, false);
    for (const m of this.entryMaterials) {
      m.reflectionTexture = null;
      m.dispose(false, false);
    }
    for (const m of this.haloMaterials) m.dispose(false, false);
    for (const t of this.entryTextures) t.dispose();
    for (const t of this.haloTextures) t.dispose();
    this.entryMaterials.length = 0;
    this.haloMaterials.length = 0;
    this.entryTextures.length = 0;
    this.haloTextures.length = 0;
    for (const t of this.woundTextures) t.dispose();
    for (const t of this.foulingTextures) t.dispose();
    for (const t of this.contusionTextures) t.dispose();
    this.woundMaterials.length = 0;
    this.foulingMaterials.length = 0;
    this.contusionMaterials.length = 0;
    this.woundTextures.length = 0;
    this.foulingTextures.length = 0;
    this.contusionTextures.length = 0;
    for (const tpl of [this.boneTemplate, this.tissueTemplate, this.bulgeTemplate, this.bulletTemplate]) {
      tpl.dispose(false, false);
    }
    this.matBone.dispose();
    this.matTissue.dispose();
    this.matBullet.dispose();
  }

  /** Diagnostics: number of live spawned meshes (decals, fragments, bulges, retained bullets). */
  getSpawnedMeshCount(): number {
    let n = 0;
    for (const g of this.groups) {
      n += (g.entryFouling ? 1 : 0) + (g.exitDecal ? 1 : 0) + (g.contusion ? 1 : 0);
      n += (g.entryDecal ? 1 : 0) + (g.entryHalo ? 1 : 0) + (g.exitHalo ? 1 : 0);
      n += (g.bulge ? 1 : 0) + (g.retainedBullet ? 1 : 0) + g.fragments.length;
    }
    return n;
  }
}
