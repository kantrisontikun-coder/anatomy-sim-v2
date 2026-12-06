import type { UniversalCamera } from '@babylonjs/core';
import { FPS_CONFIG } from './fpsConfig';

/**
 * Kinematic first-person walker: yaw/pitch look, smoothed planar velocity, walk plane locked at Y = floorY,
 * square arena clamp and a cylindrical standoff around the dummy.
 */
export class FpsMovement {
  yaw = Math.PI;
  pitch = 0;
  private x = 0;
  private z: number = FPS_CONFIG.spawnDistance;
  private vx = 0;
  private vz = 0;
  private obstacle: { x: number; z: number; r: number } = { x: 0, z: 0, r: FPS_CONFIG.standoffMin };

  setObstacle(x: number, z: number, radius: number): void {
    this.obstacle = { x, z, r: radius };
  }

  /** Places the player in front (+Z, the dummy's front) of the obstacle, facing it. */
  spawnFacingObstacle(): void {
    const o = this.obstacle;
    this.x = o.x;
    this.z = o.z + FPS_CONFIG.spawnDistance;
    this.vx = 0;
    this.vz = 0;
    this.yaw = Math.atan2(o.x - this.x, o.z - this.z);
    // Aim roughly at chest height
    this.pitch = Math.atan2(FPS_CONFIG.eyeHeight - 1.25, FPS_CONFIG.spawnDistance);
    this.constrain();
  }

  addLook(dYaw: number, dPitch: number): void {
    this.yaw += dYaw;
    if (this.yaw > Math.PI) this.yaw -= Math.PI * 2;
    else if (this.yaw < -Math.PI) this.yaw += Math.PI * 2;
    this.pitch = Math.max(-FPS_CONFIG.pitchLimit, Math.min(FPS_CONFIG.pitchLimit, this.pitch + dPitch));
  }

  /** Integrates movement; returns normalized planar speed (0..1+) for view bob. */
  update(dt: number, move: { x: number; y: number }, sprint: boolean): number {
    const speed = sprint && move.y > 0 ? FPS_CONFIG.sprintSpeed : FPS_CONFIG.walkSpeed;
    const sin = Math.sin(this.yaw);
    const cos = Math.cos(this.yaw);
    // forward = (sin, cos), right = (cos, -sin) in Babylon's left-handed XZ plane
    const tx = (sin * move.y + cos * move.x) * speed;
    const tz = (cos * move.y - sin * move.x) * speed;
    const k = 1 - Math.exp(-FPS_CONFIG.accel * dt);
    this.vx += (tx - this.vx) * k;
    this.vz += (tz - this.vz) * k;
    this.x += this.vx * dt;
    this.z += this.vz * dt;
    this.constrain();
    return Math.hypot(this.vx, this.vz) / FPS_CONFIG.walkSpeed;
  }

  private constrain(): void {
    const o = this.obstacle;
    let dx = this.x - o.x;
    let dz = this.z - o.z;
    const d = Math.hypot(dx, dz);
    if (d < o.r) {
      if (d < 1e-4) {
        dx = -Math.sin(this.yaw);
        dz = -Math.cos(this.yaw);
      } else {
        dx /= d;
        dz /= d;
      }
      this.x = o.x + dx * o.r;
      this.z = o.z + dz * o.r;
      // Remove the inward velocity component (slide along the cylinder)
      const vn = this.vx * dx + this.vz * dz;
      if (vn < 0) {
        this.vx -= vn * dx;
        this.vz -= vn * dz;
      }
    }
    const h = FPS_CONFIG.arenaHalfExtent;
    if (this.x > h || this.x < -h) this.vx = 0;
    if (this.z > h || this.z < -h) this.vz = 0;
    this.x = Math.max(-h, Math.min(h, this.x));
    this.z = Math.max(-h, Math.min(h, this.z));
  }

  /** @param eyeHeight current eye height above the floor (standing / crouching blend). */
  applyTo(camera: UniversalCamera, eyeHeight: number = FPS_CONFIG.eyeHeight): void {
    camera.position.set(this.x, FPS_CONFIG.floorY + eyeHeight, this.z);
    camera.rotation.set(this.pitch, this.yaw, 0);
  }
}
