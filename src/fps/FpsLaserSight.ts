import {
  Color3,
  Mesh,
  MeshBuilder,
  Quaternion,
  StandardMaterial,
  Vector3,
  type AbstractMesh,
  type Scene,
} from '@babylonjs/core';

const BEAM_DIAMETER = 0.0032;
const DOT_DIAMETER = 0.014;
const HALO_DIAMETER = 0.05;

function prep(m: AbstractMesh): void {
  m.isPickable = false;
  m.receiveShadows = false;
  m.alwaysSelectAsActiveMesh = true;
  m.metadata = { ...(m.metadata ?? {}), isFpsViewmodel: true };
}

/**
 * Tactical laser: a thin emissive red beam from the muzzle to the exact centre-ray hit point, plus a glowing
 * dot + halo on the surface. Pure visuals (never pickable, never casts shadows); emissive so it blooms at night.
 */
export class FpsLaserSight {
  private readonly beam: Mesh;
  private readonly dot: Mesh;
  private readonly halo: Mesh;
  private readonly tmpDir = new Vector3();
  private readonly tmpQ = new Quaternion();
  private visible = false;

  constructor(scene: Scene) {
    const beamMat = new StandardMaterial('fps_laser_beam_mat', scene);
    beamMat.disableLighting = true;
    beamMat.emissiveColor = new Color3(1, 0.06, 0.04);
    beamMat.alpha = 0.55;
    beamMat.backFaceCulling = false;

    const dotMat = new StandardMaterial('fps_laser_dot_mat', scene);
    dotMat.disableLighting = true;
    dotMat.emissiveColor = new Color3(1, 0.2, 0.15);
    dotMat.disableDepthWrite = true;
    dotMat.zOffset = -4;

    const haloMat = new StandardMaterial('fps_laser_halo_mat', scene);
    haloMat.disableLighting = true;
    haloMat.emissiveColor = new Color3(1, 0.05, 0.05);
    haloMat.alpha = 0.32;
    haloMat.disableDepthWrite = true;
    haloMat.zOffset = -4;

    this.beam = MeshBuilder.CreateCylinder('fps_laser_beam', { height: 1, diameter: BEAM_DIAMETER, tessellation: 6 }, scene);
    this.beam.material = beamMat;
    this.beam.rotationQuaternion = new Quaternion();
    this.dot = MeshBuilder.CreateSphere('fps_laser_dot', { diameter: DOT_DIAMETER, segments: 6 }, scene);
    this.dot.material = dotMat;
    this.halo = MeshBuilder.CreateDisc('fps_laser_halo', { radius: HALO_DIAMETER * 0.5, tessellation: 18 }, scene);
    this.halo.material = haloMat;
    this.halo.billboardMode = Mesh.BILLBOARDMODE_ALL;
    for (const m of [this.beam, this.dot, this.halo]) {
      prep(m);
      m.setEnabled(false);
    }
  }

  setVisible(visible: boolean): void {
    if (visible === this.visible) return;
    this.visible = visible;
    if (!visible) for (const m of [this.beam, this.dot, this.halo]) m.setEnabled(false);
  }

  isVisible(): boolean {
    return this.visible;
  }

  /** `hit` = the beam terminates on a surface (dot shown); otherwise it fades out at max range. */
  update(from: Vector3, to: Vector3, hit: boolean, camDist: number): void {
    if (!this.visible) return;
    to.subtractToRef(from, this.tmpDir);
    const len = this.tmpDir.length();
    if (len < 1e-3) {
      this.beam.setEnabled(false);
    } else {
      this.tmpDir.scaleInPlace(1 / len);
      Quaternion.FromUnitVectorsToRef(Vector3.UpReadOnly, this.tmpDir, this.tmpQ);
      this.beam.rotationQuaternion!.copyFrom(this.tmpQ);
      this.beam.position.set((from.x + to.x) * 0.5, (from.y + to.y) * 0.5, (from.z + to.z) * 0.5);
      this.beam.scaling.set(1, len, 1);
      this.beam.setEnabled(true);
    }
    this.dot.setEnabled(hit);
    this.halo.setEnabled(hit);
    if (hit) {
      // Keep the dot a constant-ish apparent size regardless of distance
      const s = Math.max(0.6, Math.min(3, camDist / 2.2));
      this.dot.position.copyFrom(to);
      this.halo.position.copyFrom(to);
      this.dot.scaling.setAll(s);
      this.halo.scaling.setAll(s);
    }
  }

  dispose(): void {
    for (const m of [this.beam, this.dot, this.halo]) {
      m.material?.dispose();
      m.dispose();
    }
  }
}
