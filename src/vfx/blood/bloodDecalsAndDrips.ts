import {
  Color3,
  Matrix,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  Quaternion,
  Scene,
  Texture,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import { getSharedBloodMaterials } from '../../bloodMaterialFactory';
import type { BloodVfxTextureAtlas } from './bloodTextures';
import { FORENSIC_BLOOD_COLORS, type BloodVfxCaps, type ImpactSurfaceKind } from './types';

interface DecalRingBuffer {
  readonly mesh: Mesh;
  readonly material: PBRMaterial;
  readonly maxCapacity: number;
  activeCap: number;
  readonly matrices: Float32Array;
  readonly colors: Float32Array;
  count: number;
  cursor: number;
  dirty: boolean;
}

interface GravityDripSlot {
  active: boolean;
  originX: number;
  originY: number;
  originZ: number;
  normalX: number;
  normalY: number;
  normalZ: number;
  /** Unit downward tangent along the vertical surface */
  downX: number;
  downY: number;
  downZ: number;
  width: number;
  currentLength: number;
  maxLength: number;
  speed: number;
  age: number;
  r: number;
  g: number;
  b: number;
  alpha: number;
}

/**
 * GPU-Instanced (`ThinInstance`) Ring-Buffer Splatter Decals + Vertical Gravity Drip Trails.
 *
 * - 3 specialized splatter pools (`radial`, `streak`, `blotch`) with strict ring-buffer recycling:
 *   zero per-hit mesh allocations, zero GC pressure, 1 draw call per splatter family.
 * - Directional alignment: oriented along `hitNormal` and stretched along the projected
 *   impact velocity vector (`grazing angle -> elongated streak`, `perpendicular -> radial starburst`).
 * - Gravity drip trails: slow-moving dark crimson vertical streaks sliding downward along hit walls,
 *   pillars, props, and wound areas.
 */
export class BloodDecalAndDripSystem {
  private readonly scene: Scene;
  private readonly root: TransformNode;
  private readonly radialPool: DecalRingBuffer;
  private readonly streakPool: DecalRingBuffer;
  private readonly blotchPool: DecalRingBuffer;

  // Vertical gravity drip ThinInstance ring buffer
  private readonly dripMesh: Mesh;
  private readonly dripMat: PBRMaterial;
  private readonly dripMaxCap: number;
  private dripActiveCap: number;
  private readonly dripMatrices: Float32Array;
  private readonly dripColors: Float32Array;
  private readonly drips: GravityDripSlot[];
  private dripCount = 0;
  private dripCursor = 0;
  private dripsDirty = false;

  // Zero-alloc scratch math objects
  private readonly scratchNorm = Vector3.Zero();
  private readonly scratchVelProj = Vector3.Zero();
  private readonly scratchRight = Vector3.Zero();
  private readonly scratchPos = Vector3.Zero();
  private readonly scratchScale = Vector3.Zero();
  private readonly scratchRotMat = Matrix.Identity();
  private readonly scratchQuat = Quaternion.Identity();
  private readonly scratchMat = Matrix.Identity();
  private readonly scratchDown = Vector3.Zero();

  private floorLayerCounter = 0;

  constructor(
    scene: Scene,
    worldBloodRoot: TransformNode,
    textures: BloodVfxTextureAtlas,
    caps: BloodVfxCaps
  ) {
    this.scene = scene;
    this.root = new TransformNode('vfx_blood_decals_root', scene);
    this.root.parent = worldBloodRoot;

    // Allocate for maximum desktop capacity once; tier switching simply adjusts activeCap cleanly
    this.radialPool = this.createDecalPool(
      'vfx_decal_radial',
      textures.radialSplatterTex,
      caps.maxRadialDecals,
      14,
      -5
    );
    this.streakPool = this.createDecalPool(
      'vfx_decal_streak',
      textures.streakSplatterTex,
      caps.maxStreakDecals,
      15,
      -5.5
    );
    this.blotchPool = this.createDecalPool(
      'vfx_decal_blotch',
      textures.blotchSplatterTex,
      caps.maxBlotchDecals,
      16,
      -6
    );

    // Gravity drip ThinInstance pool
    this.dripMaxCap = caps.maxDrips;
    this.dripActiveCap = caps.maxDrips;
    this.dripMatrices = new Float32Array(this.dripMaxCap * 16);
    this.dripColors = new Float32Array(this.dripMaxCap * 4);
    this.drips = [];
    for (let i = 0; i < this.dripMaxCap; i++) {
      this.drips.push({
        active: false,
        originX: 0,
        originY: 0,
        originZ: 0,
        normalX: 0,
        normalY: 0,
        normalZ: 1,
        downX: 0,
        downY: -1,
        downZ: 0,
        width: 0.012,
        currentLength: 0.01,
        maxLength: 0.25,
        speed: 0.08,
        age: 0,
        r: FORENSIC_BLOOD_COLORS.venousCore[0],
        g: FORENSIC_BLOOD_COLORS.venousCore[1],
        b: FORENSIC_BLOOD_COLORS.venousCore[2],
        alpha: 0.92,
      });
    }

    const shared = getSharedBloodMaterials(scene);
    this.dripMat = this.createWetDecalMaterial(
      'vfx_drip_mat',
      textures.dripTrailTex,
      shared.studioReflectionCube,
      -6.5
    );
    this.dripMesh = MeshBuilder.CreatePlane('vfx_blood_drips_instanced', { width: 1, height: 1 }, scene);
    this.dripMesh.material = this.dripMat;
    this.dripMesh.isPickable = false;
    this.dripMesh.checkCollisions = false;
    this.dripMesh.alwaysSelectAsActiveMesh = true;
    this.dripMesh.alphaIndex = 18;
    this.dripMesh.metadata = { isBloodVisual: true, isGravityDrip: true };
    this.dripMesh.parent = this.root;
    this.dripMesh.thinInstanceSetBuffer('matrix', this.dripMatrices, 16, false);
    this.dripMesh.thinInstanceSetBuffer('color', this.dripColors, 4, false);
    this.dripMesh.thinInstanceCount = 0;
    this.dripMesh.isVisible = false;
  }

  private createWetDecalMaterial(
    name: string,
    tex: Texture,
    reflectionCube: PBRMaterial['reflectionTexture'],
    zOffset: number
  ): PBRMaterial {
    const mat = new PBRMaterial(name, this.scene);
    mat.albedoTexture = tex;
    mat.albedoTexture.hasAlpha = true;
    mat.useAlphaFromAlbedoTexture = true;
    mat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
    // White base multiplied by per-instance linear crimson color buffer
    mat.albedoColor = Color3.White();
    mat.emissiveColor = Color3.Black();
    mat.metallic = 0.0;
    mat.roughness = 0.065;
    mat.clearCoat.isEnabled = true;
    mat.clearCoat.isTintEnabled = false;
    mat.clearCoat.indexOfRefraction = 1.38;
    mat.clearCoat.intensity = 1.0;
    mat.clearCoat.roughness = 0.03;
    mat.reflectionTexture = reflectionCube;
    mat.environmentIntensity = 1.1;
    mat.backFaceCulling = false;
    mat.disableDepthWrite = true;
    mat.zOffset = zOffset;
    return mat;
  }

  private createDecalPool(
    name: string,
    tex: Texture,
    maxCapacity: number,
    alphaIndex: number,
    zOffset: number
  ): DecalRingBuffer {
    const shared = getSharedBloodMaterials(this.scene);
    const material = this.createWetDecalMaterial(`${name}_mat`, tex, shared.studioReflectionCube, zOffset);
    const mesh = MeshBuilder.CreatePlane(name, { width: 1, height: 1 }, this.scene);
    mesh.material = material;
    mesh.isPickable = false;
    mesh.checkCollisions = false;
    mesh.alwaysSelectAsActiveMesh = true;
    mesh.alphaIndex = alphaIndex;
    mesh.metadata = { isBloodVisual: true, isSplatterDecal: true };
    mesh.parent = this.root;

    const matrices = new Float32Array(maxCapacity * 16);
    const colors = new Float32Array(maxCapacity * 4);
    mesh.thinInstanceSetBuffer('matrix', matrices, 16, false);
    mesh.thinInstanceSetBuffer('color', colors, 4, false);
    mesh.thinInstanceCount = 0;
    mesh.isVisible = false;

    return {
      mesh,
      material,
      maxCapacity,
      activeCap: maxCapacity,
      matrices,
      colors,
      count: 0,
      cursor: 0,
      dirty: false,
    };
  }

  applyCaps(caps: BloodVfxCaps): void {
    this.radialPool.activeCap = Math.min(this.radialPool.maxCapacity, caps.maxRadialDecals);
    this.streakPool.activeCap = Math.min(this.streakPool.maxCapacity, caps.maxStreakDecals);
    this.blotchPool.activeCap = Math.min(this.blotchPool.maxCapacity, caps.maxBlotchDecals);
    this.dripActiveCap = Math.min(this.dripMaxCap, caps.maxDrips);

    if (this.radialPool.count > this.radialPool.activeCap) {
      this.radialPool.count = this.radialPool.activeCap;
      this.radialPool.cursor %= this.radialPool.activeCap;
      this.radialPool.dirty = true;
    }
    if (this.streakPool.count > this.streakPool.activeCap) {
      this.streakPool.count = this.streakPool.activeCap;
      this.streakPool.cursor %= this.streakPool.activeCap;
      this.streakPool.dirty = true;
    }
    if (this.blotchPool.count > this.blotchPool.activeCap) {
      this.blotchPool.count = this.blotchPool.activeCap;
      this.blotchPool.cursor %= this.blotchPool.activeCap;
      this.blotchPool.dirty = true;
    }
    if (this.dripCount > this.dripActiveCap) {
      this.dripCount = this.dripActiveCap;
      this.dripCursor %= this.dripActiveCap;
      this.dripsDirty = true;
    }
  }

  /**
   * Spawns a physically-oriented impact splatter decal on floor, wall, prop, or character.
   * Automatically chooses `radial` vs `streak` based on grazing impact angle and stretches
   * along the projected impact velocity vector.
   */
  spawnImpactSplatter(
    hitPoint: Vector3,
    hitNormal: Vector3,
    velocity: Vector3,
    surfaceKind: ImpactSurfaceKind,
    isArterial: boolean,
    dropletRadius: number,
    forceStyle?: 'radial' | 'streak' | 'blotch'
  ): void {
    this.scratchNorm.copyFrom(hitNormal);
    if (this.scratchNorm.lengthSquared() < 1e-6) {
      this.scratchNorm.set(0, 1, 0);
    } else {
      this.scratchNorm.normalize();
    }

    const speed = velocity.length();
    const invSpeed = speed > 1e-4 ? 1 / speed : 0;
    const dotVN =
      invSpeed > 0
        ? (velocity.x * this.scratchNorm.x +
            velocity.y * this.scratchNorm.y +
            velocity.z * this.scratchNorm.z) *
          invSpeed
        : -1;
    const perpCos = Math.min(1, Math.abs(dotVN)); // 1 = straight perpendicular, 0 = pure grazing

    // Project velocity onto tangent plane of impact surface
    const vn =
      velocity.x * this.scratchNorm.x +
      velocity.y * this.scratchNorm.y +
      velocity.z * this.scratchNorm.z;
    this.scratchVelProj.set(
      velocity.x - this.scratchNorm.x * vn,
      velocity.y - this.scratchNorm.y * vn,
      velocity.z - this.scratchNorm.z * vn
    );

    const projLen = this.scratchVelProj.length();
    if (projLen > 1e-4) {
      this.scratchVelProj.scaleInPlace(1 / projLen);
    } else {
      // Perpendicular impact: pick random tangent orientation in plane
      const ang = Math.random() * Math.PI * 2;
      const refX = Math.abs(this.scratchNorm.y) < 0.9 ? 0 : 1;
      const refY = Math.abs(this.scratchNorm.y) < 0.9 ? 1 : 0;
      const rx = this.scratchNorm.y * 0 - this.scratchNorm.z * refY;
      const ry = this.scratchNorm.z * refX - this.scratchNorm.x * 0;
      const rz = this.scratchNorm.x * refY - this.scratchNorm.y * refX;
      const rLen = Math.hypot(rx, ry, rz) || 1;
      const ux = rx / rLen;
      const uy = ry / rLen;
      const uz = rz / rLen;
      const vx = this.scratchNorm.y * uz - this.scratchNorm.z * uy;
      const vy = this.scratchNorm.z * ux - this.scratchNorm.x * uz;
      const vz = this.scratchNorm.x * uy - this.scratchNorm.y * ux;
      this.scratchVelProj.set(
        ux * Math.cos(ang) + vx * Math.sin(ang),
        uy * Math.cos(ang) + vy * Math.sin(ang),
        uz * Math.cos(ang) + vz * Math.sin(ang)
      );
      this.scratchVelProj.normalize();
    }

    // Choose splatter family & aspect stretch from forensic impact angle
    let pool: DecalRingBuffer;
    let width: number;
    let length: number;
    const baseSize =
      Math.max(0.024, Math.min(0.135, dropletRadius * (10.5 + Math.min(6.5, speed * 0.95)))) *
      (surfaceKind === 'character' ? 0.42 : 1.0);

    if (forceStyle === 'blotch') {
      pool = this.blotchPool;
      width = baseSize * (1.05 + Math.random() * 0.48);
      length = width * (1.3 + Math.random() * 0.9);
    } else if (forceStyle === 'streak' || (forceStyle !== 'radial' && perpCos < 0.72)) {
      pool = this.streakPool;
      // Forensic elongation: 1 / sin(impactAngle) clamped cleanly to 1.5x..3.6x
      const stretch = Math.min(3.6, Math.max(1.5, 1.15 / Math.max(0.28, perpCos) + speed * 0.1));
      width = baseSize * (0.65 + Math.random() * 0.35);
      length = width * stretch;
    } else {
      pool = this.radialPool;
      width = baseSize * (0.9 + Math.random() * 0.55);
      length = width * (0.92 + (1 - perpCos) * 0.45 + Math.random() * 0.18);
    }

    // CreatePlane's vertex normal is (0, 0, -1), so set local +Z = -hitNormal so vertex normal points OUTWARD (+hitNormal) into lights & clearcoat!
    const negNormX = -this.scratchNorm.x;
    const negNormY = -this.scratchNorm.y;
    const negNormZ = -this.scratchNorm.z;
    this.scratchDown.set(negNormX, negNormY, negNormZ);

    Vector3.CrossToRef(this.scratchVelProj, this.scratchDown, this.scratchRight);
    if (this.scratchRight.lengthSquared() < 1e-6) {
      this.scratchRight.set(1, 0, 0);
    } else {
      this.scratchRight.normalize();
    }
    // Re-orthogonalize Y = Z x X so det([X; Y; Z]) = +1
    Vector3.CrossToRef(this.scratchDown, this.scratchRight, this.scratchVelProj);
    this.scratchVelProj.normalize();

    Matrix.FromXYZAxesToRef(
      this.scratchRight,
      this.scratchVelProj,
      this.scratchDown,
      this.scratchRotMat
    );
    Quaternion.FromRotationMatrixToRef(this.scratchRotMat, this.scratchQuat);

    // Offset slightly along normal to guarantee zero Z-fighting across all 8 environments
    this.scratchPos.copyFrom(hitPoint);
    if (surfaceKind === 'floor') {
      const layerStep = (this.floorLayerCounter++ % 28) * 0.00018;
      this.scratchPos.y = Math.max(hitPoint.y + 0.017, 0.0172) + layerStep;
    } else if (surfaceKind === 'character') {
      this.scratchPos.addInPlaceFromFloats(
        this.scratchNorm.x * 0.004,
        this.scratchNorm.y * 0.004,
        this.scratchNorm.z * 0.004
      );
    } else {
      const wallStep = (this.floorLayerCounter++ % 16) * 0.00025;
      this.scratchPos.addInPlaceFromFloats(
        this.scratchNorm.x * (0.0045 + wallStep),
        this.scratchNorm.y * (0.0045 + wallStep),
        this.scratchNorm.z * (0.0045 + wallStep)
      );
    }

    // Shift streak slightly forward along travel direction so impact bulb centers on hitPoint
    if (pool === this.streakPool) {
      this.scratchPos.addInPlaceFromFloats(
        this.scratchVelProj.x * length * 0.22,
        this.scratchVelProj.y * length * 0.22,
        this.scratchVelProj.z * length * 0.22
      );
    }

    this.scratchScale.set(width, length, 1);
    Matrix.ComposeToRef(this.scratchScale, this.scratchQuat, this.scratchPos, this.scratchMat);

    // Forensic arterial vs venous crimson with subtle natural per-splatter shade variation
    const toneMix = Math.random();
    let r: number;
    let g: number;
    let b: number;
    if (isArterial) {
      r =
        FORENSIC_BLOOD_COLORS.arterialCore[0] +
        (FORENSIC_BLOOD_COLORS.arterialBright[0] - FORENSIC_BLOOD_COLORS.arterialCore[0]) * toneMix;
      g =
        FORENSIC_BLOOD_COLORS.arterialCore[1] +
        (FORENSIC_BLOOD_COLORS.arterialBright[1] - FORENSIC_BLOOD_COLORS.arterialCore[1]) * toneMix;
      b =
        FORENSIC_BLOOD_COLORS.arterialCore[2] +
        (FORENSIC_BLOOD_COLORS.arterialBright[2] - FORENSIC_BLOOD_COLORS.arterialCore[2]) * toneMix;
    } else {
      r =
        FORENSIC_BLOOD_COLORS.venousDark[0] +
        (FORENSIC_BLOOD_COLORS.venousCore[0] - FORENSIC_BLOOD_COLORS.venousDark[0]) * toneMix;
      g =
        FORENSIC_BLOOD_COLORS.venousDark[1] +
        (FORENSIC_BLOOD_COLORS.venousCore[1] - FORENSIC_BLOOD_COLORS.venousDark[1]) * toneMix;
      b =
        FORENSIC_BLOOD_COLORS.venousDark[2] +
        (FORENSIC_BLOOD_COLORS.venousCore[2] - FORENSIC_BLOOD_COLORS.venousDark[2]) * toneMix;
    }
    const alpha = 0.72 + Math.random() * 0.18;

    this.writeDecalSlot(pool, this.scratchMat, r, g, b, alpha);

    // Spawn vertical gravity drip trail when blood strikes vertical/near-vertical surfaces (walls, pillars, character)
    if (
      surfaceKind !== 'floor' &&
      Math.abs(this.scratchNorm.y) < 0.45 &&
      hitPoint.y > 0.18 &&
      Math.random() < (surfaceKind === 'character' ? 0.28 : 0.65)
    ) {
      this.spawnGravityDrip(
        this.scratchPos,
        this.scratchNorm,
        isArterial,
        Math.min(0.85, Math.max(0.14, (hitPoint.y - 0.04) * (0.35 + Math.random() * 0.55))),
        Math.max(0.011, width * (0.18 + Math.random() * 0.16))
      );
    }
  }

  /** Spawns a direct floor cast-off streak/blotch fan aligned with slash or exit trajectory. */
  spawnDirectionalFloorCastOff(
    origin: Vector3,
    dir: Vector3,
    count: number,
    spreadRad: number,
    minDist: number,
    maxDist: number,
    isArterial: boolean,
    scaleBoost = 1.0
  ): void {
    let dx = dir.x;
    let dz = dir.z;
    const hLen = Math.hypot(dx, dz);
    if (hLen < 1e-4) {
      dx = 0.2;
      dz = 0.98;
    } else {
      dx /= hLen;
      dz /= hLen;
    }
    const baseYaw = Math.atan2(dx, dz);
    const up = new Vector3(0, 1, 0);
    const pt = Vector3.Zero();
    const vel = Vector3.Zero();

    for (let i = 0; i < count; i++) {
      const frac = count > 1 ? i / (count - 1) - 0.5 : 0;
      const yaw = baseYaw + frac * spreadRad * 2 + (Math.random() - 0.5) * 0.18;
      const dist = minDist + Math.pow(Math.random(), 0.78) * (maxDist - minDist);
      const vx = Math.sin(yaw);
      const vz = Math.cos(yaw);

      pt.set(origin.x + vx * dist, 0.002, origin.z + vz * dist);
      // Shallow grazing impact velocity so streaks elongate along the cast-off fan vector
      const spd = 2.6 + Math.random() * 3.8;
      vel.set(vx * spd, -0.75 - Math.random() * 0.85, vz * spd);

      const radius = (0.0065 + Math.random() * 0.0075) * scaleBoost;
      const style = i % 3 === 0 ? 'blotch' : 'streak';
      this.spawnImpactSplatter(pt, up, vel, 'floor', isArterial, radius, style);
    }
  }

  /** Spawns a slow-moving vertical dark-crimson gravity drip streak on a wall, pillar, or wound surface. */
  spawnGravityDrip(
    point: Vector3,
    normal: Vector3,
    isArterial: boolean,
    maxLength: number,
    width: number
  ): void {
    const cap = this.dripActiveCap;
    if (cap <= 0) return;

    const idx = this.dripCursor % cap;
    this.dripCursor = (this.dripCursor + 1) % cap;
    if (this.dripCount < cap) this.dripCount++;

    // Project gravity (0, -1, 0) onto surface tangent plane
    const ny = normal.y;
    let dx = normal.x * ny;
    let dy = -1 + ny * ny;
    let dz = normal.z * ny;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-4) {
      dx = 0;
      dy = -1;
      dz = 0;
    } else {
      dx /= len;
      dy /= len;
      dz /= len;
    }

    const slot = this.drips[idx];
    slot.active = true;
    slot.originX = point.x + normal.x * 0.0018;
    slot.originY = point.y + normal.y * 0.0018;
    slot.originZ = point.z + normal.z * 0.0018;
    slot.normalX = normal.x;
    slot.normalY = normal.y;
    slot.normalZ = normal.z;
    slot.downX = dx;
    slot.downY = dy;
    slot.downZ = dz;
    slot.width = Math.max(0.008, Math.min(0.045, width));
    slot.currentLength = 0.014;
    slot.maxLength = Math.max(0.08, Math.min(point.y - 0.025, maxLength));
    slot.speed = 0.065 + Math.random() * 0.095;
    slot.age = 0;

    // Drips run darker/thicker crimson
    const base = isArterial ? FORENSIC_BLOOD_COLORS.arterialCore : FORENSIC_BLOOD_COLORS.venousDark;
    slot.r = base[0] * (0.8 + Math.random() * 0.35);
    slot.g = base[1];
    slot.b = base[2];
    slot.alpha = 0.88 + Math.random() * 0.1;

    this.writeDripSlot(idx, slot);
    this.dripsDirty = true;
  }

  private writeDecalSlot(
    pool: DecalRingBuffer,
    mat: Matrix,
    r: number,
    g: number,
    b: number,
    a: number
  ): void {
    const cap = pool.activeCap;
    if (cap <= 0) return;
    const idx = pool.cursor % cap;
    pool.cursor = (pool.cursor + 1) % cap;
    if (pool.count < cap) pool.count++;

    mat.copyToArray(pool.matrices, idx * 16);
    const cOff = idx * 4;
    pool.colors[cOff] = r;
    pool.colors[cOff + 1] = g;
    pool.colors[cOff + 2] = b;
    pool.colors[cOff + 3] = a;
    pool.dirty = true;
  }

  private writeDripSlot(idx: number, slot: GravityDripSlot): void {
    // CreatePlane's vertex normal is (0, 0, -1), so set local +Z = -normal so normal points OUTWARD (+normal).
    // Local +Y points UP (-down) so the beaded bottom of the drip texture leads downward.
    this.scratchNorm.set(-slot.normalX, -slot.normalY, -slot.normalZ);
    this.scratchDown.set(-slot.downX, -slot.downY, -slot.downZ);
    Vector3.CrossToRef(this.scratchDown, this.scratchNorm, this.scratchRight);
    if (this.scratchRight.lengthSquared() < 1e-6) {
      this.scratchRight.set(1, 0, 0);
    } else {
      this.scratchRight.normalize();
    }
    Vector3.CrossToRef(this.scratchNorm, this.scratchRight, this.scratchDown);
    this.scratchDown.normalize();

    Matrix.FromXYZAxesToRef(this.scratchRight, this.scratchDown, this.scratchNorm, this.scratchRotMat);
    Quaternion.FromRotationMatrixToRef(this.scratchRotMat, this.scratchQuat);

    // Anchor top of drip at origin, extending downward by currentLength
    const halfLen = slot.currentLength * 0.5;
    this.scratchPos.set(
      slot.originX + slot.downX * halfLen,
      slot.originY + slot.downY * halfLen,
      slot.originZ + slot.downZ * halfLen
    );
    this.scratchScale.set(slot.width, slot.currentLength, 1);
    Matrix.ComposeToRef(this.scratchScale, this.scratchQuat, this.scratchPos, this.scratchMat);
    this.scratchMat.copyToArray(this.dripMatrices, idx * 16);

    const cOff = idx * 4;
    this.dripColors[cOff] = slot.r;
    this.dripColors[cOff + 1] = slot.g;
    this.dripColors[cOff + 2] = slot.b;
    this.dripColors[cOff + 3] = slot.alpha;
  }

  /** Advances growing vertical gravity drip trails and flushes dirty GPU ThinInstance buffers. */
  update(dt: number): void {
    const safeDt = Math.min(0.05, Math.max(0.001, dt));

    for (let i = 0; i < this.dripCount; i++) {
      const slot = this.drips[i];
      if (!slot.active || slot.currentLength >= slot.maxLength) continue;
      slot.age += safeDt;
      // Viscous deceleration as blood film thins down the wall
      const progress = slot.currentLength / Math.max(0.02, slot.maxLength);
      const step = slot.speed * (1 - progress * 0.72) * safeDt;
      slot.currentLength = Math.min(slot.maxLength, slot.currentLength + Math.max(0.003 * safeDt, step));
      this.writeDripSlot(i, slot);
      this.dripsDirty = true;
    }

    this.flushDecalPool(this.radialPool);
    this.flushDecalPool(this.streakPool);
    this.flushDecalPool(this.blotchPool);

    if (this.dripsDirty) {
      this.dripsDirty = false;
      this.dripMesh.isVisible = this.dripCount > 0;
      this.dripMesh.thinInstanceCount = this.dripCount;
      if (this.dripCount > 0) {
        this.dripMesh.thinInstanceBufferUpdated('matrix');
        this.dripMesh.thinInstanceBufferUpdated('color');
      }
    }
  }

  private flushDecalPool(pool: DecalRingBuffer): void {
    if (!pool.dirty) return;
    pool.dirty = false;
    pool.mesh.isVisible = pool.count > 0;
    pool.mesh.thinInstanceCount = pool.count;
    if (pool.count > 0) {
      pool.mesh.thinInstanceBufferUpdated('matrix');
      pool.mesh.thinInstanceBufferUpdated('color');
    }
  }

  getTotalDecalCount(): number {
    return this.radialPool.count + this.streakPool.count + this.blotchPool.count;
  }

  getActiveDripCount(): number {
    return this.dripCount;
  }

  clear(): void {
    this.floorLayerCounter = 0;
    for (const pool of [this.radialPool, this.streakPool, this.blotchPool]) {
      pool.count = 0;
      pool.cursor = 0;
      pool.dirty = false;
      pool.mesh.thinInstanceCount = 0;
      pool.mesh.isVisible = false;
    }
    for (let i = 0; i < this.drips.length; i++) {
      this.drips[i].active = false;
    }
    this.dripCount = 0;
    this.dripCursor = 0;
    this.dripsDirty = false;
    this.dripMesh.thinInstanceCount = 0;
    this.dripMesh.isVisible = false;
  }

  dispose(): void {
    this.clear();
    for (const pool of [this.radialPool, this.streakPool, this.blotchPool]) {
      if (!pool.mesh.isDisposed()) {
        pool.mesh.material = null;
        pool.mesh.dispose(false, false);
      }
      pool.material.albedoTexture = null;
      pool.material.reflectionTexture = null;
      pool.material.dispose(false, false);
    }
    if (!this.dripMesh.isDisposed()) {
      this.dripMesh.material = null;
      this.dripMesh.dispose(false, false);
    }
    this.dripMat.albedoTexture = null;
    this.dripMat.reflectionTexture = null;
    this.dripMat.dispose(false, false);
    if (!this.root.isDisposed()) {
      this.root.dispose(false, false);
    }
  }
}
