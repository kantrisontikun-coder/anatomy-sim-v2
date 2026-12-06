import { AbstractMesh, Color3, Material, Mesh, MeshBuilder, Scene, StandardMaterial, TransformNode, Vector3 } from '@babylonjs/core';
import type { WeaponSpec } from '../types';
import type { KillCamAmmoCategory, KillCamBulletPhase, KillCamBulletState } from './killCamTargets';

/**
 * Deterministic bullet path sampling + non-linear velocity physics + deformation / fragmentation visuals.
 *
 * Everything here is a pure function of the shot timeline u (0..1): scrubbing backward / forward always yields the
 * same pose, velocity curve, deformation and fragment positions (no accumulated state). The kinematics formulas
 * mirror bullet placement inside BallisticsEngine.applyShotAtProgress so Kill-Cam Bullet-Chase never drifts.
 */

/** Timeline phase boundaries shared with BallisticsEngine.applyShotAtProgress */
export const BULLET_IMPACT_T = 0.35;
export const BULLET_EXIT_T = 0.85;
const SETTLED_T = 0.99;
const EPS = 1e-6;

/** Frozen (cloned) path description & physical velocity parameters of one projectile */
export interface BulletKinematics {
  readonly muzzle: Vector3;
  readonly entry: Vector3;
  /** Only set when the engine renders the 2-segment deflected path */
  readonly deflection: Vector3 | null;
  readonly deflectFrac: number;
  readonly end: Vector3;
  readonly exitOut: Vector3;
  readonly airDir: Vector3;
  readonly tissueDir: Vector3;
  readonly seg2Dir: Vector3;
  readonly isRetained: boolean;
  readonly isThroughAndThrough: boolean;
  readonly impactVelocityMs: number;
  readonly residualVelocityMs: number;
  readonly hitBone: boolean;
  readonly boneFrac: number | null;
  readonly expandsOnImpact: boolean;
  readonly isRifle: boolean;
}

export function createBulletKinematics(src: {
  muzzle: Vector3;
  entry: Vector3;
  deflection: Vector3 | null;
  deflectFrac: number;
  end: Vector3;
  exitOut: Vector3;
  airDir: Vector3;
  tissueDir: Vector3;
  seg2Dir: Vector3;
  isRetained: boolean;
  isThroughAndThrough: boolean;
  impactVelocityMs?: number;
  residualVelocityMs?: number;
  hitBone?: boolean;
  boneFrac?: number | null;
  expandsOnImpact?: boolean;
  isRifle?: boolean;
}): BulletKinematics {
  const hitBone = Boolean(src.hitBone);
  const rawBoneFrac = src.boneFrac;
  const boneFrac =
    hitBone && rawBoneFrac !== null && rawBoneFrac !== undefined && Number.isFinite(rawBoneFrac)
      ? Math.max(0.08, Math.min(0.9, rawBoneFrac))
      : null;

  return Object.freeze({
    muzzle: src.muzzle.clone(),
    entry: src.entry.clone(),
    deflection: src.deflection ? src.deflection.clone() : null,
    deflectFrac: Number.isFinite(src.deflectFrac) ? src.deflectFrac : 1,
    end: src.end.clone(),
    exitOut: src.exitOut.clone(),
    airDir: src.airDir.clone(),
    tissueDir: src.tissueDir.clone(),
    seg2Dir: src.seg2Dir.clone(),
    isRetained: src.isRetained,
    isThroughAndThrough: src.isThroughAndThrough,
    impactVelocityMs: Number.isFinite(src.impactVelocityMs) ? Math.max(50, src.impactVelocityMs!) : 400,
    residualVelocityMs: Number.isFinite(src.residualVelocityMs)
      ? Math.max(0, src.residualVelocityMs!)
      : src.isRetained
        ? 0
        : 240,
    hitBone,
    boneFrac,
    expandsOnImpact: Boolean(src.expandsOnImpact),
    isRifle: Boolean(src.isRifle),
  });
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);
const smooth01 = (v: number) => {
  const x = clamp01(v);
  return x * x * (3 - 2 * x);
};

function isFiniteVec(v: Vector3): boolean {
  return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}

function safeDir(v: Vector3, fallback: Vector3): Vector3 {
  const len = isFiniteVec(v) ? v.length() : 0;
  if (len > EPS) return v.scale(1 / len);
  const fl = isFiniteVec(fallback) ? fallback.length() : 0;
  return fl > EPS ? fallback.scale(1 / fl) : new Vector3(0, 0, 1);
}

/** Computes timeline fraction tauB ∈ (0, 1) within Phase 2 when the bullet hits bone */
function computeBoneImpactTau(k: BulletKinematics): number | null {
  if (!k.hitBone || k.boneFrac === null) return null;
  const sb = clamp(k.boneFrac, 0.08, 0.9);
  const rv = k.isRetained ? 0 : clamp(k.residualVelocityMs / Math.max(1, k.impactVelocityMs), 0.18, 0.92);
  const v0 = 1.0;
  const vbMinus = Math.max(0.62, 1 - 0.32 * sb);
  const vBar1 = 0.5 * (v0 + vbMinus);
  const t1 = sb / vBar1;
  const boneDropMult = k.isRifle ? 0.5 : k.expandsOnImpact ? 0.38 : 0.44;
  const vbPlus = vbMinus * boneDropMult;
  let vBar2: number;
  if (k.isRetained) {
    const p = k.expandsOnImpact ? 2.15 : 1.85;
    vBar2 = vbPlus / p;
  } else {
    const v1 = Math.min(vbPlus * 0.85, Math.max(0.14, rv));
    vBar2 = 0.5 * (vbPlus + v1);
  }
  const t2 = (1 - sb) / Math.max(0.05, vBar2);
  return clamp(t1 / (t1 + t2), 0.05, 0.95);
}

/**
 * Closed-form physical deceleration curve s(tau) across tissue penetration tau ∈ [0, 1].
 * Shows monotonic slowdown through soft tissue, sharper arrest for expanding/lodged JHP,
 * and a crisp velocity step-drop at cortical bone impact while preserving pen(0)=0 and pen(1)=1.
 */
function penetrationEase(k: BulletKinematics, tauRaw: number): { pen: number; speedRatio: number } {
  const tau = clamp01(tauRaw);
  const rv = k.isRetained ? 0 : clamp(k.residualVelocityMs / Math.max(1, k.impactVelocityMs), 0.18, 0.92);

  if (!k.hitBone || k.boneFrac === null) {
    if (k.isRetained) {
      const p = k.expandsOnImpact ? 2.35 : 1.95;
      return {
        pen: 1 - Math.pow(1 - tau, p),
        speedRatio: Math.pow(1 - tau, p - 1),
      };
    }
    const alpha = 0.85;
    const c = (1 - rv) / (1 + alpha);
    const denom = Math.max(0.1, 1 - c);
    return {
      pen: clamp01((tau - c * Math.pow(tau, 1 + alpha)) / denom),
      speedRatio: Math.max(0.1, 1 - (1 - rv) * Math.pow(tau, alpha)),
    };
  }

  const sb = clamp(k.boneFrac, 0.08, 0.9);
  const v0 = 1.0;
  const vbMinus = Math.max(0.62, 1 - 0.32 * sb);
  const vBar1 = 0.5 * (v0 + vbMinus);
  const t1 = sb / vBar1;
  const boneDropMult = k.isRifle ? 0.5 : k.expandsOnImpact ? 0.38 : 0.44;
  const vbPlus = vbMinus * boneDropMult;
  const pRet = k.expandsOnImpact ? 2.15 : 1.85;
  const v1 = Math.min(vbPlus * 0.85, Math.max(0.14, rv));
  const vBar2 = k.isRetained ? vbPlus / pRet : 0.5 * (vbPlus + v1);
  const t2 = (1 - sb) / Math.max(0.05, vBar2);
  const tauB = clamp(t1 / (t1 + t2), 0.05, 0.95);

  if (tau <= tauB) {
    const q = tau / tauB;
    return {
      pen: clamp01((sb * (v0 * q + 0.5 * (vbMinus - v0) * q * q)) / vBar1),
      speedRatio: v0 + (vbMinus - v0) * q,
    };
  }

  const q = (tau - tauB) / Math.max(0.05, 1 - tauB);
  if (k.isRetained) {
    return {
      pen: clamp01(sb + (1 - sb) * (1 - Math.pow(1 - q, pRet))),
      speedRatio: vbPlus * Math.pow(1 - q, pRet - 1),
    };
  }
  return {
    pen: clamp01(sb + ((1 - sb) * (vbPlus * q + 0.5 * (v1 - vbPlus) * q * q)) / vBar2),
    speedRatio: vbPlus + (v1 - vbPlus) * q,
  };
}

/** Point + segment direction along the wound channel at eased penetration `pen` (0 = entry, 1 = end) */
export function pointAtPenetration(k: BulletKinematics, pen: number): { pos: Vector3; dir: Vector3 } {
  const e = clamp01(pen);
  if (k.deflection) {
    if (e <= k.deflectFrac) {
      const lt = e / Math.max(0.01, k.deflectFrac);
      return { pos: Vector3.Lerp(k.entry, k.deflection, lt), dir: k.tissueDir.clone() };
    }
    const lt = (e - k.deflectFrac) / Math.max(0.01, 1 - k.deflectFrac);
    return { pos: Vector3.Lerp(k.deflection, k.end, lt), dir: k.seg2Dir.clone() };
  }
  return { pos: Vector3.Lerp(k.entry, k.end, e), dir: k.tissueDir.clone() };
}

export interface BulletKinematicSample {
  pos: Vector3;
  dir: Vector3;
  phase: KillCamBulletPhase;
  /** Eased channel progress 0..1 */
  penetration: number;
  /** 0..1 progress through the post-exit window (0 before exit) */
  exitProgress: number;
  visible: boolean;
}

/** Exact bullet placement at timeline u (identical formulas to BallisticsEngine.applyShotAtProgress) */
export function sampleBulletKinematics(k: BulletKinematics, uRaw: number): BulletKinematicSample {
  const u = Number.isFinite(uRaw) ? Math.max(0, Math.min(1, uRaw)) : 1;
  if (u < BULLET_IMPACT_T) {
    const tau = u / BULLET_IMPACT_T;
    const airFrac = Math.pow(tau, 0.94);
    return {
      pos: Vector3.Lerp(k.muzzle, k.entry, airFrac),
      dir: k.airDir.clone(),
      phase: 'flight',
      penetration: 0,
      exitProgress: 0,
      visible: true,
    };
  }
  if (u < BULLET_EXIT_T) {
    const tau = (u - BULLET_IMPACT_T) / (BULLET_EXIT_T - BULLET_IMPACT_T);
    const { pen } = penetrationEase(k, tau);
    const p = pointAtPenetration(k, pen);
    return { pos: p.pos, dir: p.dir, phase: 'penetration', penetration: pen, exitProgress: 0, visible: true };
  }
  const t = (u - BULLET_EXIT_T) / (1 - BULLET_EXIT_T);
  if (k.isThroughAndThrough) {
    const exitFrac = 1 - Math.pow(1 - t, 1.15);
    return {
      pos: Vector3.Lerp(k.end, k.exitOut, exitFrac),
      dir: k.seg2Dir.clone(),
      phase: 'exit',
      penetration: 1,
      exitProgress: clamp01(t),
      visible: u < SETTLED_T,
    };
  }
  return { pos: k.end.clone(), dir: k.seg2Dir.clone(), phase: 'stopped', penetration: 1, exitProgress: 0, visible: true };
}

/** Read-only Kill-Cam bullet state (velocity from a symmetric finite difference of the pure path) */
export function sampleBulletState(k: BulletKinematics, u: number): KillCamBulletState | null {
  const s = sampleBulletKinematics(k, u);
  if (!isFiniteVec(s.pos)) return null;
  const d = 0.004;
  const uu = Number.isFinite(u) ? Math.max(0, Math.min(1, u)) : 1;
  const u0 = Math.max(0, uu - d);
  const u1 = Math.min(1, uu + d);
  const delta = sampleBulletKinematics(k, u1).pos.subtract(sampleBulletKinematics(k, u0).pos);
  const span = u1 - u0;
  const len = isFiniteVec(delta) ? delta.length() : 0;
  return {
    position: s.pos,
    velocityDir: safeDir(len > EPS ? delta : s.dir, s.dir),
    speed: span > EPS && Number.isFinite(len) ? len / span : 0,
    phase: s.phase,
    penetration: s.penetration,
    visible: s.visible,
  };
}

export function resolveAmmoCategory(weapon: WeaponSpec): KillCamAmmoCategory {
  if (weapon.category === 'shotgun' && !weapon.isSlug) return 'shotgun';
  if (weapon.category === 'rifle') return 'rifle_hv';
  if (weapon.expandsOnImpact) return 'hollowpoint';
  return 'fmj';
}

/** Small deterministic PRNG (mulberry32) */
function seededRandom(seed: number): () => number {
  let a = (Math.floor(Math.abs(seed)) >>> 0) || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Two unit vectors perpendicular to `d` */
function perpBasis(d: Vector3): [Vector3, Vector3] {
  const ref = Math.abs(d.y) < 0.9 ? Vector3.Up() : new Vector3(1, 0, 0);
  const e1 = safeDir(Vector3.Cross(ref, d), new Vector3(1, 0, 0));
  const e2 = safeDir(Vector3.Cross(d, e1), new Vector3(0, 0, 1));
  return [e1, e2];
}

interface SharedFxMaterials {
  wake: StandardMaterial;
  spark: StandardMaterial;
}

/** Shared FX materials per scene (never disposed by a rig; they live as long as the scene) */
const sharedFx = new WeakMap<Scene, SharedFxMaterials>();

function getSharedFx(scene: Scene): SharedFxMaterials {
  let fx = sharedFx.get(scene);
  if (fx) return fx;
  const wake = new StandardMaterial('mat_bullet_air_wake', scene);
  wake.emissiveColor = new Color3(0.85, 0.9, 1.0);
  wake.diffuseColor = new Color3(0.85, 0.9, 1.0);
  wake.disableLighting = true;
  wake.alpha = 0.25;
  wake.disableDepthWrite = true;
  wake.backFaceCulling = false;
  const spark = new StandardMaterial('mat_bullet_bone_spark', scene);
  spark.emissiveColor = new Color3(1.0, 0.93, 0.72);
  spark.diffuseColor = new Color3(1.0, 0.93, 0.72);
  spark.disableLighting = true;
  fx = { wake, spark };
  sharedFx.set(scene, fx);
  return fx;
}

interface FragmentVisual {
  mesh: Mesh;
  origin: Vector3;
  dir: Vector3;
  reach: number;
  startPen: number;
  spanPen: number;
  spin: number;
  /** Bone sparks fade out; jacket/lead fragments stay lodged in the channel */
  transient: boolean;
}

export interface BulletDeformationOptions {
  scene: Scene;
  category: KillCamAmmoCategory;
  kinematics: BulletKinematics;
  bulletRoot: TransformNode;
  bulletCore: Mesh;
  jhpPetals: Mesh[];
  /** World-space parent for jacket / lead fragments and bone sparks (disposed with the shot) */
  fragmentParent: TransformNode;
  jacketMaterial: Material;
  leadMaterial: Material;
  caliberRadius: number;
  bulletLength: number;
  muzzleVelocityMs: number;
  isSlug?: boolean;
  helicalWakeMaterial?: Material;
  seed: number;
  hitBone: boolean;
  /** Fraction of the channel where high-velocity yaw starts (> 1 = no early yaw) */
  yawStartFrac: number;
  /** Shotgun: only the primary (tracked) pellet gets a rig */
  isPrimary: boolean;
}

/**
 * Per-projectile deformation rig: wraps the bullet's geometry in a pivot (caliber-accurate rifling spin,
 * tissue/bone spin damping, tumble & blunting), adds a wispy double-helix vapor wake behind the spinning tail,
 * a JHP mushroom cap, and seeded internal fragments. `apply(u, xrayVisible)` is a pure function of u.
 */
export class BulletDeformationRig {
  private readonly pivot: TransformNode;
  private readonly wakePivot: TransformNode;
  private readonly wakeStrands: Mesh[] = [];
  private readonly cap: Mesh | null;
  private readonly noseMeshes: { mesh: AbstractMesh; baseY: number }[] = [];
  private readonly fragments: FragmentVisual[] = [];
  private readonly tumbleSide: number;
  private readonly petalJitter: number[] = [];
  private readonly airSpinRate: number;
  private readonly boneTau: number | null;
  private readonly wakePeakAlpha: number;
  private disposed = false;

  constructor(private readonly o: BulletDeformationOptions) {
    const rng = seededRandom(o.seed);
    this.tumbleSide = rng() < 0.5 ? -1 : 1;
    this.boneTau = computeBoneImpactTau(o.kinematics);

    this.airSpinRate =
      o.category === 'rifle_hv'
        ? 85
        : o.category === 'fmj' || o.category === 'hollowpoint'
          ? 58
          : o.isSlug
            ? 32
            : 12;

    // Velocity-scaled helical wake strength (fainter for subsonic .45, crisper for supersonic rifles)
    this.wakePeakAlpha = clamp(0.14 + ((o.muzzleVelocityMs - 240) / 700) * 0.24, 0.12, 0.38);

    // Pivot owns spin / tumble / blunting so the engine's root alignment (position + forward axis) stays untouched.
    // Skip VFX overlays tagged with `metadata.isBulletVfx` (halos, Mach cones) so they do not tumble with the bullet.
    this.pivot = new TransformNode(`${o.bulletRoot.name}_deform_pivot`, o.scene);
    this.pivot.parent = o.bulletRoot;
    for (const child of [...o.bulletRoot.getChildren()]) {
      if (child instanceof AbstractMesh) {
        if (child.metadata?.isBulletVfx) continue;
        child.parent = this.pivot;
        if (child !== o.bulletCore && !o.jhpPetals.includes(child as Mesh) && child.position.y > 0.002) {
          this.noseMeshes.push({ mesh: child, baseY: child.position.y });
        }
      }
    }

    // Double-strand helical vapor wake spiraling smoothly behind the spinning tail during air flight
    this.wakePivot = new TransformNode(`${o.bulletRoot.name}_wake_pivot`, o.scene);
    this.wakePivot.parent = o.bulletRoot;
    const wakeMat = o.helicalWakeMaterial ?? getSharedFx(o.scene).wake;
    this.buildHelicalWakeStrands(wakeMat);

    if (o.category === 'hollowpoint') {
      this.cap = MeshBuilder.CreateCylinder(
        `${o.bulletRoot.name}_mushroom_cap`,
        { height: Math.max(0.0014, o.bulletLength * 0.14), diameter: 1, tessellation: 18 },
        o.scene
      );
      this.cap.material = o.leadMaterial;
      this.cap.parent = this.pivot;
      this.cap.isPickable = false;
      this.cap.isVisible = false;
      for (let i = 0; i < o.jhpPetals.length; i++) this.petalJitter.push((rng() - 0.5) * 0.5);
    } else {
      this.cap = null;
    }

    if (o.category === 'rifle_hv') this.buildRifleFragments(rng);
  }

  private buildHelicalWakeStrands(material: Material): void {
    const o = this.o;
    const r = Math.max(0.0024, o.caliberRadius);
    const wakeLen = clamp(o.bulletLength * 3.8, 0.055, 0.13);
    const startY = -o.bulletLength * 0.52;
    const steps = 22;
    const turns = 2.65;
    const halfWidth = Math.max(0.0005, r * 0.22);

    for (let s = 0; s < 2; s++) {
      const phaseOffset = s * Math.PI;
      const edgeA: Vector3[] = [];
      const edgeB: Vector3[] = [];
      for (let i = 0; i <= steps; i++) {
        const f = i / steps;
        const y = startY - wakeLen * (1 - f);
        const progress = 1 - f;
        const rad = r * (0.72 + 1.45 * Math.pow(progress, 0.72));
        const theta = progress * turns * Math.PI * 2 + phaseOffset;
        const w = halfWidth * (0.65 + 0.9 * progress);
        const cx = Math.cos(theta) * rad;
        const cz = Math.sin(theta) * rad;
        const nx = Math.cos(theta) * w;
        const nz = Math.sin(theta) * w;
        edgeA.push(new Vector3(cx - nx * 0.45, y - w * 0.4, cz - nz * 0.45));
        edgeB.push(new Vector3(cx + nx * 0.45, y + w * 0.4, cz + nz * 0.45));
      }
      const strand = MeshBuilder.CreateRibbon(
        `${o.bulletRoot.name}_helical_wake_${s}`,
        {
          pathArray: [edgeA, edgeB],
          closeArray: false,
          closePath: false,
          invertUV: true,
          sideOrientation: Mesh.DOUBLESIDE,
        },
        o.scene
      );
      strand.material = material;
      strand.parent = this.wakePivot;
      strand.isPickable = false;
      strand.isVisible = false;
      strand.metadata = { isBulletVfx: true };
      this.wakeStrands.push(strand);
    }
  }

  private buildRifleFragments(rng: () => number): void {
    const o = this.o;
    const k = o.kinematics;
    const startPen = Math.max(0.18, Math.min(0.7, (o.yawStartFrac <= 1 ? o.yawStartFrac : 0.3) + 0.06));
    const at = pointAtPenetration(k, startPen);
    const endPt = pointAtPenetration(k, 1).pos;
    const remain = Vector3.Distance(at.pos, endPt);
    const d = safeDir(at.dir, k.tissueDir);
    const [e1, e2] = perpBasis(d);

    // 3–6 jacket / lead fragments shed along narrow cones inside the channel
    const count = 3 + Math.floor(rng() * 4);
    const template = MeshBuilder.CreateBox(`${o.bulletRoot.name}_frag_tpl`, { size: 1 }, o.scene);
    template.isPickable = false;
    for (let i = 0; i < count; i++) {
      const mesh = i === 0 ? template : template.clone(`${o.bulletRoot.name}_frag_${i}`);
      mesh.name = `${o.bulletRoot.name}_frag_${i}`;
      mesh.material = i % 2 === 0 ? o.jacketMaterial : o.leadMaterial;
      mesh.parent = o.fragmentParent;
      mesh.scaling.set(0.0014 + rng() * 0.0018, 0.0011 + rng() * 0.0014, 0.0018 + rng() * 0.0022);
      mesh.isVisible = false;
      const az = rng() * Math.PI * 2;
      const cone = (6 + rng() * 14) * (Math.PI / 180);
      const dir = safeDir(
        d.scale(Math.cos(cone)).addInPlace(e1.scale(Math.cos(az) * Math.sin(cone))).addInPlace(e2.scale(Math.sin(az) * Math.sin(cone))),
        d
      );
      this.fragments.push({
        mesh,
        origin: at.pos.clone(),
        dir,
        reach: Math.max(0.012, Math.min(0.09, remain * (0.25 + rng() * 0.35))),
        startPen: startPen + rng() * 0.04,
        spanPen: Math.max(0.08, (1 - startPen) * (0.55 + rng() * 0.4)),
        spin: 6 + rng() * 10,
        transient: false,
      });
    }

    // Bright bone-chip sparks where the bullet strikes bone (deflection point when known)
    if (o.hitBone) {
      const bonePen = k.deflection ? Math.max(0.05, Math.min(0.95, k.deflectFrac)) : startPen;
      const bone = pointAtPenetration(k, bonePen);
      const bd = safeDir(bone.dir, d);
      const [b1, b2] = perpBasis(bd);
      const sparkTpl = MeshBuilder.CreatePolyhedron(`${o.bulletRoot.name}_spark_tpl`, { type: 0, size: 1 }, o.scene);
      sparkTpl.isPickable = false;
      const sparks = 4 + Math.floor(rng() * 3);
      for (let i = 0; i < sparks; i++) {
        const mesh = i === 0 ? sparkTpl : sparkTpl.clone(`${o.bulletRoot.name}_spark_${i}`);
        mesh.name = `${o.bulletRoot.name}_spark_${i}`;
        mesh.material = getSharedFx(o.scene).spark;
        mesh.parent = o.fragmentParent;
        mesh.scaling.setAll(0.0008 + rng() * 0.0011);
        mesh.isVisible = false;
        const az = rng() * Math.PI * 2;
        const cone = (25 + rng() * 30) * (Math.PI / 180);
        const dir = safeDir(
          bd.scale(Math.cos(cone)).addInPlace(b1.scale(Math.cos(az) * Math.sin(cone))).addInPlace(b2.scale(Math.sin(az) * Math.sin(cone))),
          bd
        );
        this.fragments.push({
          mesh,
          origin: bone.pos.clone(),
          dir,
          reach: 0.012 + rng() * 0.026,
          startPen: bonePen,
          spanPen: 0.12 + rng() * 0.1,
          spin: 14 + rng() * 12,
          transient: true,
        });
      }
    }
  }

  /** Analytical piecewise-integrated rifling spin (continuous across entry, bone strike, and exit) */
  private computeSpinAngle(uu: number): number {
    const r = this.airSpinRate;
    const uImp = BULLET_IMPACT_T;
    const uExit = BULLET_EXIT_T;
    const pSpan = uExit - uImp;

    if (uu <= uImp) {
      return uu * r;
    }

    const baseAirSpin = uImp * r;
    const k = this.o.kinematics;

    if (k.isRetained) {
      const t = Math.min(1, (uu - uImp) / pSpan);
      const tissuePeak = 0.36 * r;
      const tissueSpin = tissuePeak * pSpan * (t - 0.5 * t * t);
      return baseAirSpin + tissueSpin;
    }

    let tissueSpin = 0;
    const softRate = 0.34 * r;
    const postBoneRate = 0.11 * r;
    if (this.boneTau !== null) {
      const uBone = uImp + this.boneTau * pSpan;
      const tBefore = Math.min(uu, uBone) - uImp;
      const tAfter = Math.max(0, Math.min(uu, uExit) - uBone);
      tissueSpin = tBefore * softRate + tAfter * postBoneRate;
    } else {
      const t = Math.min(uu, uExit) - uImp;
      tissueSpin = t * softRate;
    }

    if (uu <= uExit) {
      return baseAirSpin + tissueSpin;
    }

    const postRate = k.hitBone ? 0.1 * r : 0.2 * r;
    return baseAirSpin + tissueSpin + (uu - uExit) * postRate;
  }

  /** Pure f(u): rifling spin, deformation, helical vapor wake, and X-Ray-gated fragments */
  apply(u: number, xrayVisible = true, hideBodyMeshes = false): void {
    if (this.disposed) return;
    const o = this.o;
    const s = sampleBulletKinematics(o.kinematics, u);
    const uu = Number.isFinite(u) ? Math.max(0, Math.min(1, u)) : 1;
    const inFlight = s.phase === 'flight';
    const pen = inFlight ? 0 : s.penetration;

    const spin = this.computeSpinAngle(uu);
    let tumble = 0;
    let sx = 1;
    let sy = 1;

    switch (o.category) {
      case 'hollowpoint': {
        const bloom = smooth01(pen * 1.25);
        this.applyMushroom(bloom, hideBodyMeshes);
        tumble = 0.12 * bloom;
        break;
      }
      case 'fmj': {
        const flat = smooth01(pen * 2);
        this.applyNoseBlunt(0.35 * flat);
        sx = 1 + 0.05 * flat;
        tumble = smooth01((pen - 0.3) / 0.7) * 1.1 + 0.12 * Math.sin(pen * Math.PI * 3) * smooth01(pen * 3);
        tumble += s.exitProgress * 0.5;
        break;
      }
      case 'rifle_hv': {
        o.bulletCore.rotation.x = 0;
        const ys = o.yawStartFrac <= 1 ? o.yawStartFrac : 0.3;
        const tt = smooth01((pen - ys) / Math.max(0.12, 1 - ys));
        this.applyNoseBlunt(0.28 * tt);
        tumble = tt * Math.PI * 0.92 + s.exitProgress * Math.PI * 0.6;
        break;
      }
      case 'shotgun': {
        const flat = o.isPrimary ? smooth01(pen * 1.5) : 0;
        sx = 1 + 0.18 * flat;
        sy = 1 - 0.3 * flat;
        break;
      }
    }

    if (o.category !== 'hollowpoint') {
      const showCore = !hideBodyMeshes;
      if (!o.bulletCore.isDisposed()) o.bulletCore.isVisible = showCore;
      for (const n of this.noseMeshes) {
        if (!n.mesh.isDisposed()) n.mesh.isVisible = showCore;
      }
    }

    this.pivot.rotationQuaternion = null;
    this.pivot.rotation.set(tumble, spin, tumble * 0.25 * this.tumbleSide);
    this.pivot.scaling.set(sx, sy, sx);

    // Wispy double-helix vapor wake trailing behind spinning tail during air flight only
    const wakeOn = inFlight && s.visible && uu > 0.015;
    if (wakeOn) {
      this.wakePivot.rotation.set(0, spin * 0.85, 0);
      const vis =
        this.wakePeakAlpha *
        smooth01(uu / 0.06) *
        smooth01((BULLET_IMPACT_T - uu) / 0.03);
      for (const strand of this.wakeStrands) {
        if (strand.isDisposed()) continue;
        strand.isVisible = vis > 0.005;
        strand.visibility = vis;
      }
    } else {
      for (const strand of this.wakeStrands) {
        if (!strand.isDisposed()) strand.isVisible = false;
      }
    }

    // Internal rifle fragments & bone-chip sparks stay strictly hidden when X-Ray is OFF
    for (const f of this.fragments) {
      if (f.mesh.isDisposed()) continue;
      const k = inFlight ? 0 : clamp01((pen - f.startPen) / f.spanPen);
      const show = xrayVisible && !inFlight && pen > f.startPen && (!f.transient || k < 1);
      f.mesh.isVisible = show;
      if (!show) continue;
      const travel = 1 - Math.pow(1 - k, 2.2);
      f.mesh.position.set(
        f.origin.x + f.dir.x * f.reach * travel,
        f.origin.y + f.dir.y * f.reach * travel,
        f.origin.z + f.dir.z * f.reach * travel
      );
      f.mesh.rotation.set(k * f.spin, k * f.spin * 0.7, k * f.spin * 0.4);
      f.mesh.visibility = f.transient ? 1 - k : 1;
    }
  }

  /** JHP: petals peel back and flare outward from the caliber-accurate nose; flattened lead face widens */
  private applyMushroom(bloom: number, hideBodyMeshes: boolean): void {
    const o = this.o;
    const r = Math.max(0.003, o.caliberRadius);
    const halfLen = Math.max(0.005, o.bulletLength * 0.5);
    const showBody = !hideBodyMeshes;

    if (!o.bulletCore.isDisposed()) {
      o.bulletCore.isVisible = showBody;
      o.bulletCore.scaling.set(1 + 0.42 * bloom, 1 - 0.28 * bloom, 1 + 0.42 * bloom);
    }
    const n = o.jhpPetals.length;
    for (let i = 0; i < n; i++) {
      const petal = o.jhpPetals[i];
      if (petal.isDisposed()) continue;
      petal.isVisible = showBody;
      const ang = (i / n) * Math.PI * 2;
      const rad = r * (0.62 + 1.05 * bloom);
      petal.position.set(Math.cos(ang) * rad, halfLen * (0.52 - 0.22 * bloom), Math.sin(ang) * rad);
      petal.rotation.x = 1.48 * bloom;
      petal.rotation.z = (this.petalJitter[i] ?? 0) * bloom;
      petal.scaling.set(1, 1 + 0.18 * bloom, 1);
    }
    if (this.cap && !this.cap.isDisposed()) {
      this.cap.isVisible = showBody && bloom > 0.01;
      const d = r * (1.2 + 1.75 * bloom);
      this.cap.scaling.set(d, 1, d);
      this.cap.position.set(0, halfLen * (0.68 - 0.2 * bloom), 0);
    }
  }

  /** FMJ / rifle: blunt nose caps + subtly compress monolith core along travel axis */
  private applyNoseBlunt(amount: number): void {
    const a = clamp01(amount);
    if (!this.o.bulletCore.isDisposed()) {
      this.o.bulletCore.scaling.set(1 + 0.08 * a, 1 - 0.12 * a, 1 + 0.08 * a);
    }
    for (const n of this.noseMeshes) {
      if (n.mesh.isDisposed()) continue;
      n.mesh.scaling.y = 1 - a;
      n.mesh.position.y = n.baseY * (1 - 0.25 * a);
    }
  }

  /** Disposes transient air-flight wake strands once a shot is committed/finalized */
  disposeTransientFlight(): void {
    for (const w of this.wakeStrands) {
      if (!w.isDisposed()) w.dispose(false, false);
    }
    this.wakeStrands.length = 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const f of this.fragments) {
      if (!f.mesh.isDisposed()) f.mesh.dispose(false, false);
    }
    this.fragments.length = 0;
    this.disposeTransientFlight();
    if (this.cap && !this.cap.isDisposed()) this.cap.dispose(false, false);
    // The pivot and the bullet meshes under it are disposed with the shot root
  }
}
