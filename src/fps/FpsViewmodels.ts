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
import { FPS_CONFIG, type FpsSwingOrientation, type FpsWeaponSlot } from './fpsConfig';

/** Per-slot GLB source + auto-fit hints. Each FPS slot loads its OWN container (never the world/replay meshes). */
const SLOT_MODELS: Record<FpsWeaponSlot, { file: string; marker: RegExp; lengthM: number; gripAlong: number; gripUp: number; markerDefinesUp: boolean }> = {
  gun: { file: 'weapon_pistol.glb', marker: /muzzle/i, lengthM: 0.21, gripAlong: -0.18, gripUp: -0.22, markerDefinesUp: true },
  knife: { file: 'weapon_kabar.glb', marker: /BladeTip|blade_tip/i, lengthM: 0.3, gripAlong: -0.36, gripUp: 0, markerDefinesUp: false },
  katana: { file: 'weapon_katana.glb', marker: /BladeTip|blade_tip|tip/i, lengthM: 0.95, gripAlong: -0.4, gripUp: 0, markerDefinesUp: false },
};

interface Pose {
  /** Screen-frustum fractions (x right, y up) at camera-space depth d. */
  fx: number;
  fy: number;
  d: number;
  /** Euler (pitch, yaw, roll) in camera space. */
  rx: number;
  ry: number;
  rz: number;
}

interface SlotPoses {
  landscape: Pose & { scale: number };
  portrait: Pose & { scale: number };
}

/** Portrait poses nudge weapons inward / down and shrink them so they never clip off narrow screens. */
const SLOT_POSES: Record<FpsWeaponSlot, SlotPoses> = {
  gun: {
    landscape: { fx: 0.4, fy: -0.62, d: 0.5, rx: 0, ry: -0.05, rz: 0, scale: 1 },
    portrait: { fx: 0.28, fy: -0.5, d: 0.48, rx: 0, ry: -0.08, rz: 0, scale: 0.9 },
  },
  knife: {
    landscape: { fx: 0.44, fy: -0.62, d: 0.46, rx: -0.12, ry: -0.2, rz: -0.25, scale: 1 },
    portrait: { fx: 0.3, fy: -0.5, d: 0.44, rx: -0.12, ry: -0.24, rz: -0.25, scale: 0.9 },
  },
  katana: {
    landscape: { fx: 0.52, fy: -0.78, d: 0.62, rx: -0.95, ry: -0.25, rz: 0.35, scale: 1 },
    portrait: { fx: 0.36, fy: -0.64, d: 0.6, rx: -0.85, ry: -0.3, rz: 0.3, scale: 0.82 },
  },
};

/** Katana swing keyframes (left → right sweep through screen centre; rolled per orientation). */
const KATANA_WINDUP: Pose = { fx: -0.2, fy: -0.16, d: 0.62, rx: -0.15, ry: -1.25, rz: 0 };
const KATANA_CUT_END: Pose = { fx: 0.4, fy: -0.3, d: 0.62, rx: -0.05, ry: 1.2, rz: 0 };
const SWING_ROLL: Record<FpsSwingOrientation, number> = { horizontal: 0, diag_down: -0.7, diag_up: 0.7 };

const STAB = { total: 0.45, windEnd: 0.09, thrustEnd: 0.17, impact: 0.16, holdEnd: 0.24 };
const SWING = { total: 0.62, windEnd: 0.14, cutEnd: 0.3, impact: 0.24 };
const SWAP_LOWER_S = 0.16;
const SWAP_RAISE_S = 0.2;

interface SlotRig {
  readonly root: TransformNode;
  readonly tip: TransformNode;
  readonly container: AssetContainer | null;
  readonly fallbackMeshes: AbstractMesh[];
}

type Action =
  | { kind: 'stab'; t: number; impactFired: boolean; onImpact: () => void }
  | { kind: 'swing'; t: number; impactFired: boolean; onImpact: () => void; orientation: FpsSwingOrientation };

export interface ViewmodelFrame {
  readonly dt: number;
  readonly aspect: number;
  readonly tanHalfH: number;
  readonly tanHalfV: number;
  readonly speed01: number;
  readonly lookYaw: number;
  readonly lookPitch: number;
}

const ease = (t: number): number => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const lerpPose = (a: Pose, b: Pose, t: number): Pose => ({
  fx: lerp(a.fx, b.fx, t),
  fy: lerp(a.fy, b.fy, t),
  d: lerp(a.d, b.d, t),
  rx: lerp(a.rx, b.rx, t),
  ry: lerp(a.ry, b.ry, t),
  rz: lerp(a.rz, b.rz, t),
});

function modelsRootUrl(): string {
  const base = import.meta.env.BASE_URL.endsWith('/') ? import.meta.env.BASE_URL : `${import.meta.env.BASE_URL}/`;
  return `${base}models/`;
}

/**
 * First-person viewmodels parented to the FPS camera, rendered in a depth-cleared rendering group.
 * Procedural idle sway, walk bob, swap, recoil kick, stab thrust and katana swing with impact-frame callbacks.
 */
export class FpsViewmodels {
  private readonly vmRoot: TransformNode;
  private readonly rollNode: TransformNode;
  private readonly rigs = new Map<FpsWeaponSlot, SlotRig>();
  private loadPromise: Promise<void> | null = null;
  private enabled = false;
  private disposed = false;

  private shownSlot: FpsWeaponSlot = 'gun';
  private targetSlot: FpsWeaponSlot = 'gun';
  private swapPhase: 'none' | 'lower' | 'raise' = 'none';
  private swapT = 0;
  private recoil = 0;
  private action: Action | null = null;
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
  }

  /** Loads all three viewmodels once (parallel). Failed GLBs fall back to a simple procedural shape. */
  load(): Promise<void> {
    if (!this.loadPromise) {
      configureDracoSupport();
      const slots: FpsWeaponSlot[] = ['gun', 'knife', 'katana'];
      this.loadPromise = Promise.all(
        slots.map(async (slot) => {
          let rig: SlotRig;
          try {
            rig = await this.loadSlot(slot);
          } catch (err) {
            console.warn(`[FPS] viewmodel ${slot} failed to load, using fallback`, err);
            rig = this.buildFallback(slot);
          }
          if (this.disposed) {
            this.disposeRig(rig);
            return;
          }
          rig.root.setEnabled(slot === this.shownSlot);
          this.rigs.set(slot, rig);
        })
      ).then(() => undefined);
    }
    return this.loadPromise;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.vmRoot.setEnabled(enabled);
    if (!enabled) {
      this.action = null;
      this.recoil = 0;
      this.swapPhase = 'none';
      this.shownSlot = this.targetSlot;
      this.syncSlotVisibility();
    }
  }

  getSlot(): FpsWeaponSlot {
    return this.targetSlot;
  }

  /** True while swapping or an attack animation is running. */
  isBusy(): boolean {
    return this.swapPhase !== 'none' || this.action !== null;
  }

  /** True while a stab / swing timeline is running (its impact frame may still be pending). */
  isAttacking(): boolean {
    return this.action !== null;
  }

  setSlot(slot: FpsWeaponSlot, instant = false): void {
    this.targetSlot = slot;
    this.action = null;
    if (instant || !this.enabled) {
      this.shownSlot = slot;
      this.swapPhase = 'none';
      this.syncSlotVisibility();
      return;
    }
    if (slot === this.shownSlot && this.swapPhase === 'none') return;
    if (this.swapPhase === 'none') {
      this.swapPhase = 'lower';
      this.swapT = 0;
    }
  }

  playRecoil(): void {
    this.recoil = Math.min(1.4, this.recoil + 1);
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

  /** World-space muzzle (gun) / blade tip (melee) of the visible viewmodel. */
  getTipWorld(): Vector3 | null {
    const rig = this.rigs.get(this.shownSlot);
    if (!rig || !this.enabled) return null;
    rig.tip.computeWorldMatrix(true);
    return rig.tip.getAbsolutePosition().clone();
  }

  update(f: ViewmodelFrame): void {
    if (!this.enabled) return;
    const dt = f.dt;
    this.time += dt;

    // Swap state machine
    let swapK = 0;
    if (this.swapPhase === 'lower') {
      this.swapT += dt / SWAP_LOWER_S;
      swapK = ease(this.swapT);
      if (this.swapT >= 1) {
        this.shownSlot = this.targetSlot;
        this.syncSlotVisibility();
        this.swapPhase = 'raise';
        this.swapT = 0;
        swapK = 1;
      }
    } else if (this.swapPhase === 'raise') {
      this.swapT += dt / SWAP_RAISE_S;
      swapK = 1 - ease(this.swapT);
      if (this.swapT >= 1) {
        this.swapPhase = 'none';
        swapK = 0;
        if (this.shownSlot !== this.targetSlot) {
          this.swapPhase = 'lower';
          this.swapT = 0;
        }
      }
    }

    // Bob / sway / recoil
    this.bobAmp += (Math.min(1.6, f.speed01) - this.bobAmp) * Math.min(1, dt * 8);
    this.bobPhase += dt * (5.5 + 3.5 * this.bobAmp) * (this.bobAmp > 0.02 ? 1 : 0);
    this.swayX += (Math.max(-0.035, Math.min(0.035, -f.lookYaw * 0.9)) - this.swayX) * Math.min(1, dt * 10);
    this.swayY += (Math.max(-0.035, Math.min(0.035, f.lookPitch * 0.9)) - this.swayY) * Math.min(1, dt * 10);
    this.recoil *= Math.exp(-dt * 13);

    const portrait = f.aspect < 1;
    const slotPoses = SLOT_POSES[this.shownSlot];
    const base = portrait ? slotPoses.portrait : slotPoses.landscape;
    let pose: Pose = base;
    let roll = 0;
    let thrustZ = 0;

    // Attack timelines (impact callbacks fire exactly once, on the impact frame)
    const act = this.action;
    if (act) {
      act.t += dt;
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
        if (t < SWING.windEnd) pose = lerpPose(base, KATANA_WINDUP, ease(t / SWING.windEnd));
        else if (t < SWING.cutEnd) pose = lerpPose(KATANA_WINDUP, KATANA_CUT_END, ease((t - SWING.windEnd) / (SWING.cutEnd - SWING.windEnd)));
        else pose = lerpPose(KATANA_CUT_END, base, ease((t - SWING.cutEnd) / (SWING.total - SWING.cutEnd)));
        const rollK = t < SWING.windEnd ? ease(t / SWING.windEnd) : t < SWING.cutEnd ? 1 : 1 - ease((t - SWING.cutEnd) / (SWING.total - SWING.cutEnd));
        roll = SWING_ROLL[act.orientation] * rollK;
        if (!act.impactFired && t >= SWING.impact) {
          act.impactFired = true;
          act.onImpact();
        }
        if (t >= SWING.total) this.action = null;
      }
    }

    const rig = this.rigs.get(this.shownSlot);
    this.rollNode.rotation.set(0, 0, roll);
    if (!rig) return;

    const bobX = Math.sin(this.bobPhase) * 0.007 * this.bobAmp;
    const bobY = -Math.abs(Math.cos(this.bobPhase)) * 0.009 * this.bobAmp;
    const breathe = Math.sin(this.time * 1.7) * 0.0022;

    const x = pose.fx * pose.d * f.tanHalfH + bobX + this.swayX * pose.d;
    const y = pose.fy * pose.d * f.tanHalfV + bobY + breathe + this.swayY * pose.d - 0.22 * swapK;
    const z = pose.d - 0.045 * this.recoil + thrustZ;
    rig.root.position.set(x, y, z);
    rig.root.rotation.set(
      pose.rx - 0.2 * this.recoil + 0.7 * swapK,
      pose.ry + this.swayX * 1.5,
      pose.rz + Math.sin(this.time * 1.1) * 0.01 + bobX * 2
    );
    rig.root.scaling.setAll(base.scale);
  }

  dispose(): void {
    this.disposed = true;
    for (const rig of this.rigs.values()) this.disposeRig(rig);
    this.rigs.clear();
    this.vmRoot.dispose();
  }

  // ---------- internals ----------

  private syncSlotVisibility(): void {
    for (const [slot, rig] of this.rigs) rig.root.setEnabled(slot === this.shownSlot);
  }

  private prepareMesh(m: AbstractMesh): void {
    m.isPickable = false;
    m.receiveShadows = false;
    m.alwaysSelectAsActiveMesh = true;
    m.renderingGroupId = FPS_CONFIG.viewmodelRenderingGroup;
    m.metadata = { ...(m.metadata ?? {}), isFpsViewmodel: true };
  }

  private async loadSlot(slot: FpsWeaponSlot): Promise<SlotRig> {
    const spec = SLOT_MODELS[slot];
    const container = await SceneLoader.LoadAssetContainerAsync(modelsRootUrl(), encodeURIComponent(spec.file), this.scene);
    for (const g of container.animationGroups) g.stop();
    container.addAllToScene();

    const root = new TransformNode(`fps_vm_${slot}`, this.scene);
    const fit = new TransformNode(`fps_vm_${slot}_fit`, this.scene);
    const offset = new TransformNode(`fps_vm_${slot}_offset`, this.scene);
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
    if (!Number.isFinite(min.x) || !Number.isFinite(max.x)) throw new Error(`no renderable meshes in ${spec.file}`);

    const markerNode = [...container.transformNodes, ...container.meshes].find((n) => spec.marker.test(n.name));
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
    const su = markerPos && spec.markerDefinesUp ? signOr1(comp(markerPos, ui) - comp(center, ui)) : 1;
    const F = axis(fi).scale(sf);
    const U = axis(ui).scale(su);
    const R = Vector3.Cross(U, F);

    // Tip/muzzle reference (source frame)
    const tip = new TransformNode(`fps_vm_${slot}_tip`, this.scene);
    tip.parent = offset;
    tip.position.copyFrom(markerPos ?? center.add(F.scale(comps[fi] * 0.5)).add(U.scale(comps[ui] * (slot === 'gun' ? 0.3 : 0))));

    // Grip pivot at the slot origin; rotate source forward → +Z, source up → +Y; scale to real length
    const pivot = center.add(F.scale(comps[fi] * spec.gripAlong)).add(U.scale(comps[ui] * spec.gripUp));
    offset.position.copyFrom(pivot.scale(-1));
    fit.rotationQuaternion = Quaternion.Inverse(Quaternion.RotationQuaternionFromAxis(R, U, F));
    fit.scaling.setAll(spec.lengthM / Math.max(1e-4, comps[fi]));
    fit.parent = root;
    root.parent = this.rollNode;
    return { root, tip, container, fallbackMeshes: [] };
  }

  private buildFallback(slot: FpsWeaponSlot): SlotRig {
    const spec = SLOT_MODELS[slot];
    const root = new TransformNode(`fps_vm_${slot}_fallback`, this.scene);
    root.parent = this.rollNode;
    const mat = new StandardMaterial(`fps_vm_${slot}_fallback_mat`, this.scene);
    mat.diffuseColor = slot === 'gun' ? new Color3(0.12, 0.12, 0.13) : new Color3(0.72, 0.74, 0.78);
    mat.specularColor = new Color3(0.4, 0.4, 0.4);
    const body = MeshBuilder.CreateBox(
      `fps_vm_${slot}_fallback_body`,
      slot === 'gun'
        ? { width: 0.03, height: 0.04, depth: spec.lengthM }
        : { width: 0.006, height: slot === 'katana' ? 0.03 : 0.028, depth: spec.lengthM },
      this.scene
    );
    body.material = mat;
    body.parent = root;
    body.position.z = spec.lengthM * 0.5 - 0.04;
    this.prepareMesh(body);
    const tip = new TransformNode(`fps_vm_${slot}_tip`, this.scene);
    tip.parent = root;
    tip.position.z = spec.lengthM - 0.04;
    return { root, tip, container: null, fallbackMeshes: [body] };
  }

  private disposeRig(rig: SlotRig): void {
    if (rig.container) {
      for (const g of rig.container.animationGroups) g.dispose();
    }
    for (const m of rig.fallbackMeshes) m.dispose(false, true);
    rig.root.dispose(false, true);
  }
}
