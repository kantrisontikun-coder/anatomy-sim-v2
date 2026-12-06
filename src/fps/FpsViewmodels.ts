import {
  AbstractMesh,
  Color3,
  MeshBuilder,
  Quaternion,
  SceneLoader,
  StandardMaterial,
  TransformNode,
  Vector3,
  type AssetContainer,
  type Node,
  type Scene,
  type UniversalCamera,
} from '@babylonjs/core';
import '@babylonjs/loaders/glTF';
import { configureDracoSupport } from '../scene/characterLoader';
import { FPS_CONFIG, type FpsMeleeAttack, type FpsSwingOrientation } from './fpsConfig';
import { getPoseSet, type FpsPose, type FpsWeaponDef } from './fpsWeaponTable';

/** Katana-style swing keyframes (left → right sweep through screen centre; rolled per orientation). Depth follows the hold pose. */
const SWING_WINDUP = { fx: -0.2, fy: -0.16, rx: -0.15, ry: -1.25, rz: 0 };
const SWING_CUT_END = { fx: 0.4, fy: -0.3, rx: -0.05, ry: 1.2, rz: 0 };
const SWING_ROLL: Record<FpsSwingOrientation, number> = { horizontal: 0, diag_down: -0.7, diag_up: 0.7 };

const STAB = { total: 0.45, windEnd: 0.09, thrustEnd: 0.17, impact: 0.16, holdEnd: 0.24 };
const SWING = { total: 0.62, windEnd: 0.14, cutEnd: 0.3, impact: 0.24 };
const SWAP_LOWER_S = 0.16;
const SWAP_RAISE_S = 0.2;
const STANCE_RATE = 12;

interface WeaponRig {
  readonly root: TransformNode;
  readonly tip: TransformNode;
  readonly container: AssetContainer | null;
  readonly fallbackMeshes: AbstractMesh[];
  /** Height (m) of the model's top above the grip pivot: used to put the sight line on the crosshair when aiming. */
  readonly sightHeight: number;
}

type Action =
  | { kind: 'stab'; t: number; impactFired: boolean; onImpact: () => void }
  | { kind: 'swing'; t: number; impactFired: boolean; onImpact: () => void; orientation: FpsSwingOrientation };

interface Cycle {
  readonly kind: 'bolt' | 'pump';
  readonly dur: number;
  t: number;
}

export interface ViewmodelFrame {
  /** Real seconds (bob, sway, swap). */
  readonly dt: number;
  /** Time-dilated seconds (attacks, recoil, bolt/pump cycle) so tactical slow-mo slows the action. */
  readonly worldDt: number;
  readonly aspect: number;
  readonly tanHalfH: number;
  readonly tanHalfV: number;
  readonly speed01: number;
  readonly lookYaw: number;
  readonly lookPitch: number;
  /** 0 = hip, 1 = sights aligned on the crosshair. */
  readonly aimK: number;
  /** Hide the 3D viewmodel (sniper scope overlay active). */
  readonly hidden: boolean;
}

const ease = (t: number): number => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const lerpPose = (a: FpsPose, b: FpsPose, t: number): FpsPose => ({
  fx: lerp(a.fx, b.fx, t),
  fy: lerp(a.fy, b.fy, t),
  d: lerp(a.d, b.d, t),
  rx: lerp(a.rx, b.rx, t),
  ry: lerp(a.ry, b.ry, t),
  rz: lerp(a.rz, b.rz, t),
  scale: lerp(a.scale, b.scale, t),
});

function modelsRootUrl(): string {
  const base = import.meta.env.BASE_URL.endsWith('/') ? import.meta.env.BASE_URL : `${import.meta.env.BASE_URL}/`;
  return `${base}models/`;
}

/**
 * First-person viewmodels parented to the FPS camera, rendered in a depth-cleared rendering group.
 * Any registry weapon loads lazily into its OWN container (never the world/replay meshes) and is cached.
 * Procedural idle sway, walk bob, swap, ADS sight alignment, recoil, bolt/pump cycle, stab thrust and swing.
 */
export class FpsViewmodels {
  private readonly vmRoot: TransformNode;
  private readonly rollNode: TransformNode;
  private readonly rigs = new Map<string, WeaponRig>();
  private readonly loading = new Map<string, Promise<WeaponRig>>();
  private enabled = false;
  private disposed = false;
  private hidden = false;

  private shown: FpsWeaponDef | null = null;
  private target: FpsWeaponDef | null = null;
  private swapPhase: 'none' | 'lower' | 'wait' | 'raise' = 'none';
  private swapT = 0;
  private recoil = 0;
  private action: Action | null = null;
  private cycle: Cycle | null = null;
  private stance: FpsMeleeAttack = 'stab';
  private stanceK = 0;
  private bobPhase = 0;
  private bobAmp = 0;
  private swayX = 0;
  private swayY = 0;
  private time = 0;

  constructor(
    private readonly scene: Scene,
    camera: UniversalCamera
  ) {
    this.vmRoot = new TransformNode('fps_vm_root', scene);
    this.vmRoot.parent = camera;
    this.rollNode = new TransformNode('fps_vm_roll', scene);
    this.rollNode.parent = this.vmRoot;
    this.vmRoot.setEnabled(false);
    configureDracoSupport();
  }

  /** Loads (once) and caches a weapon's viewmodel. Failed GLBs fall back to a simple procedural shape. */
  ensure(def: FpsWeaponDef): Promise<WeaponRig> {
    const ready = this.rigs.get(def.id);
    if (ready) return Promise.resolve(ready);
    let p = this.loading.get(def.id);
    if (!p) {
      p = this.loadRig(def)
        .catch((err) => {
          console.warn(`[FPS] viewmodel ${def.id} failed to load, using fallback`, err);
          return this.buildFallback(def);
        })
        .then((rig) => {
          this.loading.delete(def.id);
          if (this.disposed) {
            this.disposeRig(rig);
            return rig;
          }
          rig.root.setEnabled(false);
          this.rigs.set(def.id, rig);
          this.syncVisibility();
          if (this.swapPhase === 'wait' && this.target?.id === def.id) this.beginRaise();
          return rig;
        });
      this.loading.set(def.id, p);
    }
    return p;
  }

  isLoading(def: FpsWeaponDef): boolean {
    return !this.rigs.has(def.id);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.vmRoot.setEnabled(enabled);
    if (!enabled) {
      this.action = null;
      this.cycle = null;
      this.recoil = 0;
      this.swapPhase = 'none';
      this.shown = this.target;
      this.syncVisibility();
    }
  }

  /** True while swapping or an attack / cycle animation is running. */
  isBusy(): boolean {
    return this.swapPhase !== 'none' || this.action !== null;
  }

  /** True while a stab / swing timeline is running (its impact frame may still be pending). */
  isAttacking(): boolean {
    return this.action !== null;
  }

  setWeapon(def: FpsWeaponDef, instant = false): void {
    this.target = def;
    this.action = null;
    this.cycle = null;
    this.stance = def.defaultStance;
    void this.ensure(def);
    if (instant || !this.enabled || !this.shown) {
      this.shown = def;
      this.stanceK = this.stance === 'slash' ? 1 : 0;
      this.swapPhase = this.rigs.has(def.id) ? 'none' : 'wait';
      this.swapT = 0;
      this.syncVisibility();
      return;
    }
    if (def.id === this.shown.id && this.swapPhase === 'none') return;
    if (this.swapPhase === 'wait') {
      // Already lowered: show the new pick as soon as it is ready
      this.shown = def;
      this.stanceK = this.stance === 'slash' ? 1 : 0;
      this.syncVisibility();
      if (this.rigs.has(def.id)) this.beginRaise();
    } else if (this.swapPhase === 'none' || this.swapPhase === 'raise') {
      this.swapT = this.swapPhase === 'raise' ? Math.max(0, 1 - this.swapT) : 0;
      this.swapPhase = 'lower';
    }
  }

  /** Melee posture: slash-ready (raised guard) vs stab-ready (point forward). */
  setStance(stance: FpsMeleeAttack): void {
    this.stance = stance;
  }

  setHidden(hidden: boolean): void {
    if (this.hidden === hidden) return;
    this.hidden = hidden;
    this.syncVisibility();
  }

  playRecoil(strength = 1): void {
    this.recoil = Math.min(1.8, this.recoil + strength);
  }

  playCycle(kind: 'bolt' | 'pump', dur: number): void {
    this.cycle = { kind, dur: Math.max(0.1, dur), t: 0 };
  }

  playStab(onImpact: () => void): boolean {
    if (this.isBusy()) return false;
    this.action = { kind: 'stab', t: 0, impactFired: false, onImpact };
    return true;
  }

  playSwing(orientation: FpsSwingOrientation, onImpact: () => void): boolean {
    if (this.isBusy()) return false;
    this.action = { kind: 'swing', t: 0, impactFired: false, onImpact, orientation };
    return true;
  }

  /** World-space muzzle (firearm) / blade tip (melee) of the visible viewmodel. */
  getTipWorld(): Vector3 | null {
    const rig = this.shown ? this.rigs.get(this.shown.id) : undefined;
    if (!rig || !this.enabled) return null;
    rig.tip.computeWorldMatrix(true);
    return rig.tip.getAbsolutePosition().clone();
  }

  update(f: ViewmodelFrame): void {
    if (!this.enabled) return;
    const dt = f.dt;
    const wdt = f.worldDt;
    this.time += dt;
    this.setHidden(f.hidden);

    // Swap state machine (lower → [wait for GLB] → raise)
    let swapK = 0;
    if (this.swapPhase === 'lower') {
      this.swapT += dt / SWAP_LOWER_S;
      swapK = ease(this.swapT);
      if (this.swapT >= 1) {
        this.shown = this.target;
        this.stanceK = this.stance === 'slash' ? 1 : 0;
        this.syncVisibility();
        swapK = 1;
        if (this.shown && this.rigs.has(this.shown.id)) this.beginRaise();
        else this.swapPhase = 'wait';
      }
    } else if (this.swapPhase === 'wait') {
      swapK = 1;
    } else if (this.swapPhase === 'raise') {
      this.swapT += dt / SWAP_RAISE_S;
      swapK = 1 - ease(this.swapT);
      if (this.swapT >= 1) {
        this.swapPhase = 'none';
        swapK = 0;
        if (this.target && this.shown && this.shown.id !== this.target.id) {
          this.swapPhase = 'lower';
          this.swapT = 0;
        }
      }
    }

    const def = this.shown;
    if (!def) return;

    // Bob / sway / recoil (steadier while aiming)
    const steady = 1 - 0.8 * f.aimK;
    this.bobAmp += (Math.min(1.6, f.speed01) - this.bobAmp) * Math.min(1, dt * 8);
    this.bobPhase += dt * (5.5 + 3.5 * this.bobAmp) * (this.bobAmp > 0.02 ? 1 : 0);
    this.swayX += (Math.max(-0.035, Math.min(0.035, -f.lookYaw * 0.9)) * steady - this.swayX) * Math.min(1, dt * 10);
    this.swayY += (Math.max(-0.035, Math.min(0.035, f.lookPitch * 0.9)) * steady - this.swayY) * Math.min(1, dt * 10);
    this.recoil *= Math.exp(-wdt * 13);
    const stanceTarget = this.stance === 'slash' ? 1 : 0;
    this.stanceK += (stanceTarget - this.stanceK) * (1 - Math.exp(-STANCE_RATE * dt));

    const portrait = f.aspect < 1;
    const set = getPoseSet(def, 'stab');
    const slashSet = def.slashPoses ? getPoseSet(def, 'slash') : null;
    const stabBase = portrait ? set.portrait : set.landscape;
    const base = slashSet ? lerpPose(stabBase, portrait ? slashSet.portrait : slashSet.landscape, ease(this.stanceK)) : stabBase;
    let pose: FpsPose = base;
    let roll = 0;
    let thrustZ = 0;

    // Attack timelines (impact callbacks fire exactly once, on the impact frame; time-dilated by slow-mo)
    const act = this.action;
    if (act) {
      act.t += wdt;
      if (act.kind === 'stab') {
        const t = act.t;
        if (t < STAB.windEnd) thrustZ = -0.06 * ease(t / STAB.windEnd);
        else if (t < STAB.thrustEnd) thrustZ = lerp(-0.06, 0.26, ease((t - STAB.windEnd) / (STAB.thrustEnd - STAB.windEnd)));
        else if (t < STAB.holdEnd) thrustZ = 0.26;
        else thrustZ = 0.26 * (1 - ease((t - STAB.holdEnd) / (STAB.total - STAB.holdEnd)));
        const centerK = Math.max(0, thrustZ) / 0.26;
        pose = { ...base, fx: lerp(base.fx, 0.08, centerK), fy: lerp(base.fy, -0.12, centerK), ry: lerp(base.ry, 0, centerK) };
        if (!act.impactFired && t >= STAB.impact) {
          act.impactFired = true;
          act.onImpact();
        }
        if (t >= STAB.total) this.action = null;
      } else {
        const t = act.t;
        const windup: FpsPose = { ...SWING_WINDUP, d: base.d, scale: base.scale };
        const cutEnd: FpsPose = { ...SWING_CUT_END, d: base.d, scale: base.scale };
        if (t < SWING.windEnd) pose = lerpPose(base, windup, ease(t / SWING.windEnd));
        else if (t < SWING.cutEnd) pose = lerpPose(windup, cutEnd, ease((t - SWING.windEnd) / (SWING.cutEnd - SWING.windEnd)));
        else pose = lerpPose(cutEnd, base, ease((t - SWING.cutEnd) / (SWING.total - SWING.cutEnd)));
        const rollK = t < SWING.windEnd ? ease(t / SWING.windEnd) : t < SWING.cutEnd ? 1 : 1 - ease((t - SWING.cutEnd) / (SWING.total - SWING.cutEnd));
        roll = SWING_ROLL[act.orientation] * rollK;
        if (!act.impactFired && t >= SWING.impact) {
          act.impactFired = true;
          act.onImpact();
        }
        if (t >= SWING.total) this.action = null;
      }
    }

    // Bolt throw / pump slide (additive)
    let cx = 0;
    let cy = 0;
    let cz = 0;
    let crx = 0;
    let crz = 0;
    const cyc = this.cycle;
    if (cyc) {
      cyc.t += wdt;
      const k = Math.min(1, cyc.t / cyc.dur);
      const env = Math.sin(Math.PI * k);
      if (cyc.kind === 'bolt') {
        crz = 0.5 * env;
        crx = 0.14 * env;
        cy = -0.035 * env;
        cx = 0.02 * env;
      } else {
        const slide = k < 0.7 ? Math.sin((Math.PI * k) / 0.7) : 0;
        cz = -0.055 * slide;
        cy = -0.012 * env;
        crx = 0.05 * env;
      }
      if (cyc.t >= cyc.dur) this.cycle = null;
    }

    const rig = this.rigs.get(def.id);
    this.rollNode.rotation.set(0, 0, roll);
    if (!rig) return;

    const bobX = Math.sin(this.bobPhase) * 0.007 * this.bobAmp * steady;
    const bobY = -Math.abs(Math.cos(this.bobPhase)) * 0.009 * this.bobAmp * steady;
    const breathe = Math.sin(this.time * 1.7) * 0.0022 * steady;
    const kick = def.viewKick || 1;

    const hipX = pose.fx * pose.d * f.tanHalfH + bobX + this.swayX * pose.d;
    const hipY = pose.fy * pose.d * f.tanHalfV + bobY + breathe + this.swayY * pose.d;
    const hipZ = pose.d;
    // Sight line on the crosshair: grip pivot dropped by the measured top height (+ per-weapon nudge)
    const scale = pose.scale * def.fpsScale;
    const adsX = def.adsOffset.x;
    const adsY = -(rig.sightHeight * scale) - 0.004 + def.adsOffset.y;
    const adsZ = Math.max(FPS_CONFIG.minZ + 0.12, pose.d * 0.9) + def.adsOffset.z;
    const a = f.aimK;

    const x = lerp(hipX, adsX, a) + cx;
    const y = lerp(hipY, adsY, a) + cy - 0.22 * swapK;
    const z = lerp(hipZ, adsZ, a) - 0.045 * this.recoil * kick + thrustZ + cz;
    rig.root.position.set(x, y, z);
    const hipRx = pose.rx - 0.2 * this.recoil * kick;
    rig.root.rotation.set(
      lerp(hipRx, -0.12 * this.recoil * kick, a) + 0.7 * swapK + crx + def.fpsRotation.x,
      lerp(pose.ry + this.swayX * 1.5, 0, a) + def.fpsRotation.y,
      lerp(pose.rz + Math.sin(this.time * 1.1) * 0.01 + bobX * 2, 0, a) + crz + def.fpsRotation.z
    );
    rig.root.scaling.setAll(scale);
  }

  dispose(): void {
    this.disposed = true;
    for (const rig of this.rigs.values()) this.disposeRig(rig);
    this.rigs.clear();
    this.vmRoot.dispose();
  }

  // ---------- internals ----------

  private beginRaise(): void {
    this.swapPhase = 'raise';
    this.swapT = 0;
  }

  private syncVisibility(): void {
    const id = this.shown?.id;
    for (const [rid, rig] of this.rigs) rig.root.setEnabled(!this.hidden && rid === id);
  }

  private prepareMesh(m: AbstractMesh): void {
    m.isPickable = false;
    m.receiveShadows = false;
    m.alwaysSelectAsActiveMesh = true;
    m.renderingGroupId = FPS_CONFIG.viewmodelRenderingGroup;
    m.metadata = { ...(m.metadata ?? {}), isFpsViewmodel: true };
  }

  private async loadRig(def: FpsWeaponDef): Promise<WeaponRig> {
    const container = await SceneLoader.LoadAssetContainerAsync(modelsRootUrl(), encodeURIComponent(def.file), this.scene);
    if (this.disposed) {
      container.dispose();
      throw new Error('disposed');
    }
    for (const g of container.animationGroups) g.stop();
    container.addAllToScene();

    const key = `fps_vm_${def.id}`;
    const root = new TransformNode(key, this.scene);
    const fit = new TransformNode(`${key}_fit`, this.scene);
    const offset = new TransformNode(`${key}_offset`, this.scene);
    offset.parent = fit;

    const topNodes: Node[] = [
      ...container.meshes.filter((m) => !m.parent),
      ...container.transformNodes.filter((n) => !n.parent),
    ];
    for (const n of topNodes) n.parent = offset;
    for (const m of container.meshes) this.prepareMesh(m);

    // Measure in the un-rotated, un-scaled frame
    fit.computeWorldMatrix(true);
    offset.computeWorldMatrix(true);
    for (const n of offset.getDescendants(false)) {
      if (n instanceof TransformNode) n.computeWorldMatrix(true);
    }
    const min = new Vector3(Infinity, Infinity, Infinity);
    const max = new Vector3(-Infinity, -Infinity, -Infinity);
    for (const m of container.meshes) {
      if (m.getTotalVertices() <= 0) continue;
      const bb = m.getBoundingInfo().boundingBox;
      min.minimizeInPlace(bb.minimumWorld);
      max.maximizeInPlace(bb.maximumWorld);
    }
    if (!Number.isFinite(min.x) || !Number.isFinite(max.x)) throw new Error(`no renderable meshes in ${def.file}`);

    const markerNode = [...container.transformNodes, ...container.meshes].find((n) => def.markerPattern.test(n.name));
    const markerPos = markerNode ? markerNode.getAbsolutePosition().clone() : null;

    const center = min.add(max).scale(0.5);
    const ext = max.subtract(min);
    const comps = [ext.x, ext.y, ext.z];
    const order = [0, 1, 2].sort((a, b) => comps[b] - comps[a]);
    const fi = order[0];
    const ui = order[1];
    const axis = (i: number): Vector3 => (i === 0 ? Vector3.Right() : i === 1 ? Vector3.Up() : Vector3.Forward());
    const comp = (v: Vector3, i: number): number => (i === 0 ? v.x : i === 1 ? v.y : v.z);
    const signOr1 = (v: number): number => (Math.abs(v) < 1e-6 ? 1 : Math.sign(v));
    const sf = markerPos ? signOr1(comp(markerPos, fi) - comp(center, fi)) : 1;
    const su = markerPos && def.markerDefinesUp ? signOr1(comp(markerPos, ui) - comp(center, ui)) : 1;
    const F = axis(fi).scale(sf);
    const U = axis(ui).scale(su);
    const R = Vector3.Cross(U, F);
    const isGun = def.kind === 'firearm';

    // Tip/muzzle reference (source frame)
    const tip = new TransformNode(`${key}_tip`, this.scene);
    tip.parent = offset;
    tip.position.copyFrom(markerPos ?? center.add(F.scale(comps[fi] * 0.5)).add(U.scale(comps[ui] * (isGun ? 0.3 : 0))));

    // Grip pivot at the rig origin; rotate source forward → +Z, source up → +Y; scale to real length
    const pivot = center.add(F.scale(comps[fi] * def.fpsGripOffset.along)).add(U.scale(comps[ui] * def.fpsGripOffset.up));
    offset.position.copyFrom(pivot.scale(-1));
    fit.rotationQuaternion = Quaternion.Inverse(Quaternion.RotationQuaternionFromAxis(R, U, F));
    const s = def.lengthM / Math.max(1e-4, comps[fi]);
    fit.scaling.setAll(s);
    fit.parent = root;
    root.parent = this.rollNode;

    const topAlongU = su > 0 ? comp(max, ui) : -comp(min, ui);
    const pivotAlongU = comp(pivot, ui) * su;
    const sightHeight = Math.max(0.01, (topAlongU - pivotAlongU) * s);
    return { root, tip, container, fallbackMeshes: [], sightHeight };
  }

  private buildFallback(def: FpsWeaponDef): WeaponRig {
    const key = `fps_vm_${def.id}_fallback`;
    const isGun = def.kind === 'firearm';
    const root = new TransformNode(key, this.scene);
    root.parent = this.rollNode;
    const mat = new StandardMaterial(`${key}_mat`, this.scene);
    mat.diffuseColor = isGun ? new Color3(0.12, 0.12, 0.13) : new Color3(0.72, 0.74, 0.78);
    mat.specularColor = new Color3(0.4, 0.4, 0.4);
    const len = def.lengthM;
    const body = MeshBuilder.CreateBox(
      `${key}_body`,
      isGun ? { width: 0.03, height: 0.04, depth: len } : { width: 0.006, height: def.category === 'longblade' ? 0.03 : 0.028, depth: len },
      this.scene
    );
    body.material = mat;
    body.parent = root;
    body.position.z = len * 0.5 - 0.04;
    this.prepareMesh(body);
    const tip = new TransformNode(`${key}_tip`, this.scene);
    tip.parent = root;
    tip.position.z = len - 0.04;
    return { root, tip, container: null, fallbackMeshes: [body], sightHeight: isGun ? 0.02 : 0.015 };
  }

  private disposeRig(rig: WeaponRig): void {
    if (rig.container) {
      for (const g of rig.container.animationGroups) g.dispose();
    }
    for (const m of rig.fallbackMeshes) m.dispose(false, true);
    rig.root.dispose(false, true);
  }
}
