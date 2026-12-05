import { AbstractMesh, Color3, Mesh, MeshBuilder, Scene, StandardMaterial, TransformNode, Vector3 } from '@babylonjs/core';
import type { WeaponSpec } from '../types';
import type { KillCamAmmoCategory, KillCamBulletPhase, KillCamBulletState } from './killCamTargets';

/**
 * Deterministic bullet path sampling + deformation / fragmentation visuals.
 *
 * Everything here is a pure function of the shot timeline u (0..1): scrubbing backward / forward always yields the
 * same pose, deformation and fragment positions (no accumulated state). The kinematics formulas mirror the bullet
 * placement inside BallisticsEngine.applyShotAtProgress exactly, so the Kill-Cam Bullet-Chase never drifts.
 */

/** Timeline phase boundaries shared with BallisticsEngine.applyShotAtProgress */
export const BULLET_IMPACT_T = 0.35;
export const BULLET_EXIT_T = 0.85;
const SETTLED_T = 0.99;
const EPS = 1e-6;

/** Frozen (cloned) path description of one projectile */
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
}): BulletKinematics {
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
  });
}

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
    return {
      pos: Vector3.Lerp(k.muzzle, k.entry, u / BULLET_IMPACT_T),
      dir: k.airDir.clone(),
      phase: 'flight',
      penetration: 0,
      exitProgress: 0,
      visible: true,
    };
  }
  if (u < BULLET_EXIT_T) {
    const t = (u - BULLET_IMPACT_T) / (BULLET_EXIT_T - BULLET_IMPACT_T);
    const eased = k.isRetained ? 1 - Math.pow(1 - t, 1.55) : t;
    const p = pointAtPenetration(k, eased);
    return { pos: p.pos, dir: p.dir, phase: 'penetration', penetration: eased, exitProgress: 0, visible: true };
  }
  const t = (u - BULLET_EXIT_T) / (1 - BULLET_EXIT_T);
  if (k.isThroughAndThrough) {
    return {
      pos: Vector3.Lerp(k.end, k.exitOut, t),
      dir: k.seg2Dir.clone(),
      phase: 'exit',
      penetration: 1,
      exitProgress: clamp01(t),
      visible: u < SETTLED_T,
    };
  }
  return { pos: k.end.clone(), dir: k.seg2Dir.clone(), phase: 'stopped', penetration: 1, exitProgress: 0, visible: false };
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
  wake.alpha = 0.35;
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
  jacketMaterial: StandardMaterial;
  leadMaterial: StandardMaterial;
  seed: number;
  hitBone: boolean;
  /** Fraction of the channel where high-velocity yaw starts (> 1 = no early yaw) */
  yawStartFrac: number;
  /** Shotgun: only the primary (tracked) pellet gets a rig */
  isPrimary: boolean;
}

/** Rifling spin (radians per timeline unit) in air; damped inside tissue */
const SPIN_RATE = 160;
const TISSUE_SPIN_DAMP = 0.3;

/**
 * Per-projectile deformation rig: wraps the bullet's meshes in a pivot (spin / tumble / blunting), adds a faint
 * air-wake ring, a JHP mushroom cap and seeded fragments. `apply(u)` is a pure function of u.
 */
export class BulletDeformationRig {
  private readonly pivot: TransformNode;
  private readonly wake: Mesh;
  private readonly cap: Mesh | null;
  private readonly noseMeshes: { mesh: AbstractMesh; baseY: number }[] = [];
  private readonly fragments: FragmentVisual[] = [];
  private readonly tumbleSide: number;
  private readonly petalJitter: number[] = [];
  private disposed = false;

  constructor(private readonly o: BulletDeformationOptions) {
    const rng = seededRandom(o.seed);
    this.tumbleSide = rng() < 0.5 ? -1 : 1;

    // Pivot owns spin / tumble / blunting so the engine's root alignment (position + forward axis) stays untouched
    this.pivot = new TransformNode(`${o.bulletRoot.name}_deform_pivot`, o.scene);
    this.pivot.parent = o.bulletRoot;
    for (const child of [...o.bulletRoot.getChildren()]) {
      if (child instanceof AbstractMesh) {
        child.parent = this.pivot;
        if (child !== o.bulletCore && !o.jhpPetals.includes(child as Mesh) && child.position.y > 0.002) {
          this.noseMeshes.push({ mesh: child, baseY: child.position.y });
        }
      }
    }

    const fx = getSharedFx(o.scene);
    this.wake = MeshBuilder.CreateTorus(
      `${o.bulletRoot.name}_air_wake`,
      { diameter: 0.024, thickness: 0.0011, tessellation: 20 },
      o.scene
    );
    this.wake.material = fx.wake;
    this.wake.parent = o.bulletRoot;
    this.wake.isPickable = false;
    this.wake.isVisible = false;

    if (o.category === 'hollowpoint') {
      this.cap = MeshBuilder.CreateCylinder(
        `${o.bulletRoot.name}_mushroom_cap`,
        { height: 0.0024, diameter: 1, tessellation: 18 },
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
      mesh.scaling.set(0.0016 + rng() * 0.0022, 0.0012 + rng() * 0.0016, 0.002 + rng() * 0.0026);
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
        mesh.scaling.setAll(0.0009 + rng() * 0.0012);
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

  /** Pure f(u): spin, deformation, wake and fragments for timeline u */
  apply(u: number): void {
    if (this.disposed) return;
    const o = this.o;
    const s = sampleBulletKinematics(o.kinematics, u);
    const uu = Number.isFinite(u) ? Math.max(0, Math.min(1, u)) : 1;
    const inFlight = s.phase === 'flight';
    const pen = inFlight ? 0 : s.penetration;

    // Rifling spin around the forward (local Y) axis, damped once inside tissue
    const spin =
      uu < BULLET_IMPACT_T
        ? uu * SPIN_RATE
        : BULLET_IMPACT_T * SPIN_RATE + (uu - BULLET_IMPACT_T) * SPIN_RATE * TISSUE_SPIN_DAMP;
    let tumble = 0;
    let sx = 1;
    let sy = 1;

    switch (o.category) {
      case 'hollowpoint': {
        const bloom = smooth01(pen * 1.25);
        this.applyMushroom(bloom);
        tumble = 0.12 * bloom;
        break;
      }
      case 'fmj': {
        const flat = smooth01(pen * 2);
        this.applyNoseBlunt(0.4 * flat);
        sx = 1 + 0.06 * flat;
        tumble = smooth01((pen - 0.3) / 0.7) * 1.1 + 0.12 * Math.sin(pen * Math.PI * 3) * smooth01(pen * 3);
        tumble += s.exitProgress * 0.5;
        break;
      }
      case 'rifle_hv': {
        // The pivot owns the yaw: keep the engine's legacy core yaw neutral so the whole projectile tumbles as one
        o.bulletCore.rotation.x = 0;
        const ys = o.yawStartFrac <= 1 ? o.yawStartFrac : 0.3;
        const tt = smooth01((pen - ys) / Math.max(0.12, 1 - ys));
        this.applyNoseBlunt(0.3 * tt);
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

    this.pivot.rotationQuaternion = null;
    this.pivot.rotation.set(tumble, spin, tumble * 0.25 * this.tumbleSide);
    this.pivot.scaling.set(sx, sy, sx);

    // Faint air-wake / tracer ring trailing the nose in flight (periodic in u => deterministic)
    const wakeOn = inFlight && s.visible && uu > 0.01;
    this.wake.isVisible = wakeOn;
    if (wakeOn) {
      const ph = (uu * 36) % 1;
      const sc = 1 + ph * 0.7;
      this.wake.scaling.set(sc, 1, sc);
      this.wake.position.set(0, -0.016 - ph * 0.012, 0);
      this.wake.visibility = 0.55 * (1 - ph);
    }

    for (const f of this.fragments) {
      const k = inFlight ? 0 : clamp01((pen - f.startPen) / f.spanPen);
      const show = !inFlight && pen > f.startPen && (!f.transient || k < 1);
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

  /** JHP: petals peel back and flare outward from the nose; a flattened lead face widens */
  private applyMushroom(bloom: number): void {
    const o = this.o;
    o.bulletCore.scaling.set(1 + 0.55 * bloom, 1 - 0.3 * bloom, 1 + 0.55 * bloom);
    const n = o.jhpPetals.length;
    for (let i = 0; i < n; i++) {
      const petal = o.jhpPetals[i];
      const ang = (i / n) * Math.PI * 2;
      const rad = 0.006 + 0.0085 * bloom;
      petal.position.set(Math.cos(ang) * rad, 0.009 - 0.0035 * bloom, Math.sin(ang) * rad);
      petal.rotation.x = 1.5 * bloom;
      petal.rotation.z = (this.petalJitter[i] ?? 0) * bloom;
      petal.scaling.set(1, 1 + 0.2 * bloom, 1);
    }
    if (this.cap) {
      this.cap.isVisible = bloom > 0.01;
      const d = 0.009 + 0.017 * bloom;
      this.cap.scaling.set(d, 1, d);
      this.cap.position.set(0, 0.0105 - 0.003 * bloom, 0);
    }
  }

  /** FMJ / rifle: blunt the nose meshes along the forward axis */
  private applyNoseBlunt(amount: number): void {
    const a = clamp01(amount);
    for (const n of this.noseMeshes) {
      n.mesh.scaling.y = 1 - a;
      n.mesh.position.y = n.baseY * (1 - 0.25 * a);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const f of this.fragments) {
      if (!f.mesh.isDisposed()) f.mesh.dispose(false, false);
    }
    this.fragments.length = 0;
    if (!this.wake.isDisposed()) this.wake.dispose(false, false);
    if (this.cap && !this.cap.isDisposed()) this.cap.dispose(false, false);
    // The pivot and the bullet meshes under it are disposed with the shot root
  }
}
