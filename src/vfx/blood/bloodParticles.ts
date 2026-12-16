import {
  Color3,
  Matrix,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  Quaternion,
  Scene,
  StandardMaterial,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import { getSharedBloodMaterials } from '../../bloodMaterialFactory';
import type { BloodDecalAndDripSystem } from './bloodDecalsAndDrips';
import type { DynamicBloodPoolManager } from './bloodPools';
import type { BloodVfxTextureAtlas } from './bloodTextures';
import type { BloodSurfaceCollider } from './surfaceCollider';
import { FORENSIC_BLOOD_COLORS, type BloodVfxCaps } from './types';

interface FluidParticleSlot {
  active: boolean;
  px: number;
  py: number;
  pz: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  lifetime: number;
  radius: number;
  gravity: number;
  linearDrag: number;
  quadDrag: number;
  turbulence: number;
  seed: number;
  isArterial: boolean;
  r: number;
  g: number;
  b: number;
  /** True for Layer 3 heavy drops (leave bigger splatters + add more floor pool volume) */
  isHeavy: boolean;
  /** Probability [0..1] of spawning a surface splatter decal on impact */
  decalChance: number;
  /** Volume contributed to dynamic wet floor pool on floor hit (ml) */
  poolVolumeMl: number;
  /** Minimum flight age before self-colliding with character meshes */
  minCharHitAge: number;
}

interface MistParticleSlot {
  active: boolean;
  px: number;
  py: number;
  pz: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  lifetime: number;
  startSize: number;
  endSize: number;
  drag: number;
  gravity: number;
  rotZ: number;
  rotSpeed: number;
  baseAlpha: number;
  r: number;
  g: number;
  b: number;
}

/**
 * Multi-Layer GPU-Instanced (`ThinInstance`) Blood Fluid & Mist Physics Engine.
 *
 * - **Layer 1 — High-Velocity Aerosol / Mist:** Fine translucent crimson mist bursts that rapidly
 *   decelerate via high air drag, expand organically, and dissipate smoothly.
 * - **Layer 2 — Mid-Air Droplet Streams & Streaks:** Velocity-stretched glossy droplets oriented
 *   along their exact 3D travel vector so fast jets, exit cones, and cast-off arcs read as continuous
 *   fluid ribbons & streaks rather than spheres.
 * - **Layer 3 — Heavy Gravity Droplets:** Larger, denser dark-red drops with low drag that arc
 *   strongly under gravity, collide with floor/walls/props/character, spawn directional splatter
 *   decals, and accumulate into dynamic wet floor pools.
 *
 * Uses strict fixed-capacity ring buffers with zero per-frame mesh or heap allocations.
 */
export class BloodParticlePhysicsEngine {
  private readonly scene: Scene;
  private readonly root: TransformNode;
  private readonly collider: BloodSurfaceCollider;
  private readonly decals: BloodDecalAndDripSystem;
  private readonly pools: DynamicBloodPoolManager;

  // Layer 2: Velocity-stretched glossy droplet streaks
  private readonly streakMesh: Mesh;
  private readonly streakMat: PBRMaterial;
  private readonly streakMaxCap: number;
  private streakActiveCap: number;
  private readonly streakSlots: FluidParticleSlot[];
  private readonly streakMatrices: Float32Array;
  private readonly streakColors: Float32Array;
  private streakCursor = 0;
  private activeStreakCount = 0;

  // Layer 3: Heavy gravity drops
  private readonly heavyMesh: Mesh;
  private readonly heavyMat: PBRMaterial;
  private readonly heavyMaxCap: number;
  private heavyActiveCap: number;
  private readonly heavySlots: FluidParticleSlot[];
  private readonly heavyMatrices: Float32Array;
  private readonly heavyColors: Float32Array;
  private heavyCursor = 0;
  private activeHeavyCount = 0;

  // Layer 1: High-velocity crimson aerosol mist billboards
  private readonly mistMesh: Mesh;
  private readonly mistMat: StandardMaterial;
  private readonly mistMaxCap: number;
  private mistActiveCap: number;
  private readonly mistSlots: MistParticleSlot[];
  private readonly mistMatrices: Float32Array;
  private readonly mistColors: Float32Array;
  private mistCursor = 0;
  private activeMistCount = 0;

  // Zero-alloc scratch vectors & matrices
  private readonly scratchPrev = Vector3.Zero();
  private readonly scratchNext = Vector3.Zero();
  private readonly scratchVel = Vector3.Zero();
  private readonly scratchHitPt = Vector3.Zero();
  private readonly scratchHitNorm = Vector3.Zero();
  private readonly scratchDir = Vector3.Zero();
  private readonly scratchAxisX = Vector3.Zero();
  private readonly scratchAxisZ = Vector3.Zero();
  private readonly scratchScale = Vector3.Zero();
  private readonly scratchPos = Vector3.Zero();
  private readonly scratchRotMat = Matrix.Identity();
  private readonly scratchQuat = Quaternion.Identity();
  private readonly scratchMat = Matrix.Identity();
  private readonly scratchCamPos = Vector3.Zero();
  private readonly scratchToCam = Vector3.Zero();
  private readonly scratchCamRight = Vector3.Zero();
  private readonly scratchCamUp = Vector3.Zero();

  private clockSec = 0;

  constructor(
    scene: Scene,
    worldBloodRoot: TransformNode,
    textures: BloodVfxTextureAtlas,
    collider: BloodSurfaceCollider,
    decals: BloodDecalAndDripSystem,
    pools: DynamicBloodPoolManager,
    caps: BloodVfxCaps
  ) {
    this.scene = scene;
    this.collider = collider;
    this.decals = decals;
    this.pools = pools;

    this.root = new TransformNode('vfx_blood_particles_root', scene);
    this.root.parent = worldBloodRoot;

    const shared = getSharedBloodMaterials(scene);

    // Layer 2: Glossy stretched streak mesh (unit capsule/ellipsoid aligned on +Y)
    this.streakMaxCap = caps.maxStreaks;
    this.streakActiveCap = caps.maxStreaks;
    this.streakMat = this.createFluidMaterial('vfx_blood_streak_mat', shared.studioReflectionCube, 0.055);
    this.streakMesh = MeshBuilder.CreateSphere(
      'vfx_blood_streaks_instanced',
      { diameter: 1, segments: 5 },
      scene
    );
    this.streakMesh.material = this.streakMat;
    this.streakMesh.isPickable = false;
    this.streakMesh.checkCollisions = false;
    this.streakMesh.alwaysSelectAsActiveMesh = true;
    this.streakMesh.metadata = { isBloodVisual: true, isBloodStreak: true };
    this.streakMesh.parent = this.root;
    this.streakMatrices = new Float32Array(this.streakMaxCap * 16);
    this.streakColors = new Float32Array(this.streakMaxCap * 4);
    this.streakMesh.thinInstanceSetBuffer('matrix', this.streakMatrices, 16, false);
    this.streakMesh.thinInstanceSetBuffer('color', this.streakColors, 4, false);
    this.streakMesh.thinInstanceCount = 0;
    this.streakMesh.isVisible = false;
    this.streakSlots = this.allocFluidSlots(this.streakMaxCap, false);

    // Layer 3: Heavy dark gravity drop mesh
    this.heavyMaxCap = caps.maxHeavyDrops;
    this.heavyActiveCap = caps.maxHeavyDrops;
    this.heavyMat = this.createFluidMaterial('vfx_blood_heavy_mat', shared.studioReflectionCube, 0.045);
    this.heavyMesh = MeshBuilder.CreateSphere(
      'vfx_blood_heavy_instanced',
      { diameter: 1, segments: 6 },
      scene
    );
    this.heavyMesh.material = this.heavyMat;
    this.heavyMesh.isPickable = false;
    this.heavyMesh.checkCollisions = false;
    this.heavyMesh.alwaysSelectAsActiveMesh = true;
    this.heavyMesh.metadata = { isBloodVisual: true, isBloodHeavyDrop: true };
    this.heavyMesh.parent = this.root;
    this.heavyMatrices = new Float32Array(this.heavyMaxCap * 16);
    this.heavyColors = new Float32Array(this.heavyMaxCap * 4);
    this.heavyMesh.thinInstanceSetBuffer('matrix', this.heavyMatrices, 16, false);
    this.heavyMesh.thinInstanceSetBuffer('color', this.heavyColors, 4, false);
    this.heavyMesh.thinInstanceCount = 0;
    this.heavyMesh.isVisible = false;
    this.heavySlots = this.allocFluidSlots(this.heavyMaxCap, true);

    // Layer 1: High-velocity translucent crimson aerosol mist billboards
    this.mistMaxCap = caps.maxMist;
    this.mistActiveCap = caps.maxMist;
    this.mistMat = new StandardMaterial('vfx_blood_mist_mat', scene);
    this.mistMat.diffuseTexture = textures.mistTex;
    this.mistMat.diffuseTexture.hasAlpha = true;
    this.mistMat.useAlphaFromDiffuseTexture = true;
    this.mistMat.diffuseColor = Color3.White();
    this.mistMat.emissiveColor = new Color3(0.06, 0.002, 0.003);
    this.mistMat.specularColor = Color3.Black();
    this.mistMat.backFaceCulling = false;
    this.mistMat.disableDepthWrite = true;
    this.mistMat.needDepthPrePass = false;

    this.mistMesh = MeshBuilder.CreatePlane('vfx_blood_mist_instanced', { width: 1, height: 1 }, scene);
    this.mistMesh.material = this.mistMat;
    this.mistMesh.isPickable = false;
    this.mistMesh.checkCollisions = false;
    this.mistMesh.alwaysSelectAsActiveMesh = true;
    this.mistMesh.alphaIndex = 35;
    this.mistMesh.metadata = { isBloodVisual: true, isBloodMist: true };
    this.mistMesh.parent = this.root;
    this.mistMatrices = new Float32Array(this.mistMaxCap * 16);
    this.mistColors = new Float32Array(this.mistMaxCap * 4);
    this.mistMesh.thinInstanceSetBuffer('matrix', this.mistMatrices, 16, false);
    this.mistMesh.thinInstanceSetBuffer('color', this.mistColors, 4, false);
    this.mistMesh.thinInstanceCount = 0;
    this.mistMesh.isVisible = false;
    this.mistSlots = [];
    for (let i = 0; i < this.mistMaxCap; i++) {
      this.mistSlots.push({
        active: false,
        px: 0,
        py: 0,
        pz: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        age: 0,
        lifetime: 0.7,
        startSize: 0.08,
        endSize: 0.42,
        drag: 6.5,
        gravity: 1.2,
        rotZ: 0,
        rotSpeed: 0,
        baseAlpha: 0.42,
        r: 0.52,
        g: 0.02,
        b: 0.025,
      });
    }
  }

  private createFluidMaterial(
    name: string,
    reflectionCube: PBRMaterial['reflectionTexture'],
    roughness: number
  ): PBRMaterial {
    const mat = new PBRMaterial(name, this.scene);
    mat.albedoColor = Color3.White();
    mat.emissiveColor = Color3.Black();
    mat.metallic = 0.0;
    mat.roughness = roughness;
    mat.clearCoat.isEnabled = true;
    mat.clearCoat.isTintEnabled = false;
    mat.clearCoat.indexOfRefraction = 1.38;
    mat.clearCoat.intensity = 1.0;
    mat.clearCoat.roughness = 0.022;
    mat.reflectionTexture = reflectionCube;
    mat.environmentIntensity = 1.25;
    return mat;
  }

  private allocFluidSlots(count: number, isHeavy: boolean): FluidParticleSlot[] {
    const arr: FluidParticleSlot[] = [];
    for (let i = 0; i < count; i++) {
      arr.push({
        active: false,
        px: 0,
        py: 0,
        pz: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        age: 0,
        lifetime: 1.2,
        radius: isHeavy ? 0.009 : 0.0055,
        gravity: isHeavy ? 9.4 : 8.2,
        linearDrag: isHeavy ? 0.35 : 1.15,
        quadDrag: isHeavy ? 0.04 : 0.14,
        turbulence: isHeavy ? 0.08 : 0.28,
        seed: i * 1.6180339,
        isArterial: true,
        r: FORENSIC_BLOOD_COLORS.arterialCore[0],
        g: FORENSIC_BLOOD_COLORS.arterialCore[1],
        b: FORENSIC_BLOOD_COLORS.arterialCore[2],
        isHeavy,
        decalChance: isHeavy ? 0.92 : 0.62,
        poolVolumeMl: isHeavy ? 2.4 : 0.9,
        minCharHitAge: 0.06,
      });
    }
    return arr;
  }

  applyCaps(caps: BloodVfxCaps): void {
    this.streakActiveCap = Math.min(this.streakMaxCap, caps.maxStreaks);
    this.heavyActiveCap = Math.min(this.heavyMaxCap, caps.maxHeavyDrops);
    this.mistActiveCap = Math.min(this.mistMaxCap, caps.maxMist);
  }

  /** Spawns Layer 1 translucent high-velocity crimson aerosol mist puff(s). */
  spawnMistBurst(
    origin: Vector3,
    direction: Vector3,
    count: number,
    opts: {
      spreadRad: number;
      minSpeed: number;
      maxSpeed: number;
      startSize: number;
      endSize: number;
      lifetimeMin?: number;
      lifetimeMax?: number;
      alpha?: number;
      isArterial: boolean;
      drag?: number;
      inheritVelocity?: Vector3;
    }
  ): void {
    const cap = this.mistActiveCap;
    if (cap <= 0 || count <= 0) return;

    this.scratchDir.copyFrom(direction);
    if (this.scratchDir.lengthSquared() < 1e-6) {
      this.scratchDir.set(0, 0.2, 1);
    } else {
      this.scratchDir.normalize();
    }
    const ref = Math.abs(this.scratchDir.y) < 0.9 ? Vector3.Up() : Vector3.Right();
    Vector3.CrossToRef(this.scratchDir, ref, this.scratchAxisX);
    this.scratchAxisX.normalize();
    Vector3.CrossToRef(this.scratchAxisX, this.scratchDir, this.scratchAxisZ);
    this.scratchAxisZ.normalize();

    const inhX = opts.inheritVelocity?.x ?? 0;
    const inhY = opts.inheritVelocity?.y ?? 0;
    const inhZ = opts.inheritVelocity?.z ?? 0;
    const baseCol = opts.isArterial
      ? FORENSIC_BLOOD_COLORS.mistArterial
      : FORENSIC_BLOOD_COLORS.mistVenous;

    for (let i = 0; i < count; i++) {
      const idx = this.mistCursor % cap;
      this.mistCursor = (this.mistCursor + 1) % cap;
      const slot = this.mistSlots[idx];

      const ang = Math.random() * Math.PI * 2;
      const cone = Math.pow(Math.random(), 0.65) * opts.spreadRad;
      const sinC = Math.sin(cone);
      const cosC = Math.cos(cone);
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);

      const dx =
        this.scratchDir.x * cosC + (this.scratchAxisX.x * ca + this.scratchAxisZ.x * sa) * sinC;
      const dy =
        this.scratchDir.y * cosC + (this.scratchAxisX.y * ca + this.scratchAxisZ.y * sa) * sinC;
      const dz =
        this.scratchDir.z * cosC + (this.scratchAxisX.z * ca + this.scratchAxisZ.z * sa) * sinC;

      const spd = opts.minSpeed + Math.random() * (opts.maxSpeed - opts.minSpeed);
      const jitter = 0.014;
      slot.active = true;
      slot.px = origin.x + (Math.random() - 0.5) * jitter;
      slot.py = Math.max(0.03, origin.y + (Math.random() - 0.5) * jitter);
      slot.pz = origin.z + (Math.random() - 0.5) * jitter;
      slot.vx = dx * spd + inhX;
      slot.vy = dy * spd + inhY;
      slot.vz = dz * spd + inhZ;
      slot.age = 0;
      const ltMin = opts.lifetimeMin ?? 0.42;
      const ltMax = opts.lifetimeMax ?? 1.15;
      slot.lifetime = ltMin + Math.random() * (ltMax - ltMin);
      slot.startSize = opts.startSize * (0.75 + Math.random() * 0.55);
      slot.endSize = opts.endSize * (0.8 + Math.random() * 0.65);
      slot.drag = (opts.drag ?? 6.2) * (0.8 + Math.random() * 0.45);
      slot.gravity = 0.9 + Math.random() * 0.8;
      slot.rotZ = Math.random() * Math.PI * 2;
      slot.rotSpeed = (Math.random() - 0.5) * 1.4;
      slot.baseAlpha = (opts.alpha ?? 0.42) * (0.78 + Math.random() * 0.35);

      const shade = 0.82 + Math.random() * 0.32;
      slot.r = Math.min(0.68, baseCol[0] * shade);
      slot.g = baseCol[1] * shade;
      slot.b = baseCol[2] * shade;
    }
  }

  /**
   * Spawns Layer 2 (velocity-stretched fluid streaks) and/or Layer 3 (heavy gravity drops).
   */
  spawnFluidCone(
    origin: Vector3,
    direction: Vector3,
    count: number,
    opts: {
      layer: 'streak' | 'heavy';
      spreadRad: number;
      minSpeed: number;
      maxSpeed: number;
      radiusMin: number;
      radiusMax: number;
      isArterial: boolean;
      gravity?: number;
      linearDrag?: number;
      quadDrag?: number;
      turbulence?: number;
      decalChance?: number;
      poolVolumeMl?: number;
      inheritVelocity?: Vector3;
      positionJitter?: number;
    }
  ): void {
    const isHeavy = opts.layer === 'heavy';
    const slots = isHeavy ? this.heavySlots : this.streakSlots;
    const cap = isHeavy ? this.heavyActiveCap : this.streakActiveCap;
    if (cap <= 0 || count <= 0) return;

    this.scratchDir.copyFrom(direction);
    if (this.scratchDir.lengthSquared() < 1e-6) {
      this.scratchDir.set(0, 0.25, 1);
    } else {
      this.scratchDir.normalize();
    }
    const ref = Math.abs(this.scratchDir.y) < 0.9 ? Vector3.Up() : Vector3.Right();
    Vector3.CrossToRef(this.scratchDir, ref, this.scratchAxisX);
    this.scratchAxisX.normalize();
    Vector3.CrossToRef(this.scratchAxisX, this.scratchDir, this.scratchAxisZ);
    this.scratchAxisZ.normalize();

    const inhX = opts.inheritVelocity?.x ?? 0;
    const inhY = opts.inheritVelocity?.y ?? 0;
    const inhZ = opts.inheritVelocity?.z ?? 0;
    const posJitter = opts.positionJitter ?? 0.008;

    for (let i = 0; i < count; i++) {
      let idx: number;
      if (isHeavy) {
        idx = this.heavyCursor % cap;
        this.heavyCursor = (this.heavyCursor + 1) % cap;
      } else {
        idx = this.streakCursor % cap;
        this.streakCursor = (this.streakCursor + 1) % cap;
      }
      const slot = slots[idx];

      const ang = Math.random() * Math.PI * 2;
      const cone = Math.pow(Math.random(), 0.72) * opts.spreadRad;
      const sinC = Math.sin(cone);
      const cosC = Math.cos(cone);
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);

      const dx =
        this.scratchDir.x * cosC + (this.scratchAxisX.x * ca + this.scratchAxisZ.x * sa) * sinC;
      const dy =
        this.scratchDir.y * cosC + (this.scratchAxisX.y * ca + this.scratchAxisZ.y * sa) * sinC;
      const dz =
        this.scratchDir.z * cosC + (this.scratchAxisX.z * ca + this.scratchAxisZ.z * sa) * sinC;

      const spd = opts.minSpeed + Math.random() * (opts.maxSpeed - opts.minSpeed);
      const radius = opts.radiusMin + Math.random() * (opts.radiusMax - opts.radiusMin);

      // Drag scales inversely with droplet radius (small droplets slow faster, heavy drops carry further)
      const sizeNorm = Math.max(0.45, Math.min(2.2, 0.007 / Math.max(0.0025, radius)));

      slot.active = true;
      slot.px = origin.x + (Math.random() - 0.5) * posJitter;
      slot.py = Math.max(0.025, origin.y + (Math.random() - 0.5) * posJitter);
      slot.pz = origin.z + (Math.random() - 0.5) * posJitter;
      slot.vx = dx * spd + inhX;
      slot.vy = dy * spd + inhY;
      slot.vz = dz * spd + inhZ;
      slot.age = 0;
      slot.lifetime = (isHeavy ? 1.8 : 1.35) + Math.random() * 0.9;
      slot.radius = radius;
      slot.gravity = opts.gravity ?? (isHeavy ? 9.4 : 8.1);
      slot.linearDrag = (opts.linearDrag ?? (isHeavy ? 0.36 : 1.05)) * sizeNorm;
      slot.quadDrag = (opts.quadDrag ?? (isHeavy ? 0.045 : 0.14)) * sizeNorm;
      slot.turbulence = opts.turbulence ?? (isHeavy ? 0.1 : 0.34);
      slot.seed = Math.random() * 100;
      slot.isArterial = opts.isArterial;
      slot.decalChance = opts.decalChance ?? (isHeavy ? 0.9 : 0.58);
      slot.poolVolumeMl = opts.poolVolumeMl ?? (isHeavy ? 2.6 : 0.95);
      slot.minCharHitAge = 0.065;

      const tone = Math.random();
      if (opts.isArterial) {
        slot.r =
          FORENSIC_BLOOD_COLORS.arterialCore[0] +
          (FORENSIC_BLOOD_COLORS.arterialBright[0] - FORENSIC_BLOOD_COLORS.arterialCore[0]) * tone;
        slot.g =
          FORENSIC_BLOOD_COLORS.arterialCore[1] +
          (FORENSIC_BLOOD_COLORS.arterialBright[1] - FORENSIC_BLOOD_COLORS.arterialCore[1]) * tone;
        slot.b =
          FORENSIC_BLOOD_COLORS.arterialCore[2] +
          (FORENSIC_BLOOD_COLORS.arterialBright[2] - FORENSIC_BLOOD_COLORS.arterialCore[2]) * tone;
      } else {
        slot.r =
          FORENSIC_BLOOD_COLORS.venousDark[0] +
          (FORENSIC_BLOOD_COLORS.venousCore[0] - FORENSIC_BLOOD_COLORS.venousDark[0]) * tone;
        slot.g =
          FORENSIC_BLOOD_COLORS.venousDark[1] +
          (FORENSIC_BLOOD_COLORS.venousCore[1] - FORENSIC_BLOOD_COLORS.venousDark[1]) * tone;
        slot.b =
          FORENSIC_BLOOD_COLORS.venousDark[2] +
          (FORENSIC_BLOOD_COLORS.venousCore[2] - FORENSIC_BLOOD_COLORS.venousDark[2]) * tone;
      }
    }
  }

  /**
   * Advances ballistic fluid physics for all 3 layers, resolves surface impacts,
   * spawns directional splatter decals & feeds wet floor pools, and uploads GPU ThinInstance buffers.
   */
  update(dt: number): void {
    const safeDt = Math.min(0.04, Math.max(0.001, dt));
    this.clockSec += safeDt;
    this.collider.beginFrame();

    this.activeStreakCount = this.stepFluidLayer(
      this.streakSlots,
      this.streakActiveCap,
      this.streakMatrices,
      this.streakColors,
      this.streakMesh,
      safeDt,
      false
    );
    this.activeHeavyCount = this.stepFluidLayer(
      this.heavySlots,
      this.heavyActiveCap,
      this.heavyMatrices,
      this.heavyColors,
      this.heavyMesh,
      safeDt,
      true
    );
    this.activeMistCount = this.stepMistLayer(safeDt);
  }

  private stepFluidLayer(
    slots: FluidParticleSlot[],
    cap: number,
    matrices: Float32Array,
    colors: Float32Array,
    mesh: Mesh,
    dt: number,
    isHeavy: boolean
  ): number {
    let writeCount = 0;

    for (let i = 0; i < cap; i++) {
      const s = slots[i];
      if (!s.active) continue;

      s.age += dt;
      if (s.age >= s.lifetime) {
        s.active = false;
        continue;
      }

      this.scratchPrev.set(s.px, s.py, s.pz);

      // Realistic ballistic fluid motion: gravity + linear/quadratic air drag + subtle organic turbulence
      const speedSq = s.vx * s.vx + s.vy * s.vy + s.vz * s.vz;
      const speed = Math.sqrt(speedSq);
      const dragDecel = s.linearDrag + s.quadDrag * speed;
      const dragFactor = Math.max(0.15, 1 - dragDecel * dt);

      s.vx *= dragFactor;
      s.vy = s.vy * dragFactor - s.gravity * dt;
      s.vz *= dragFactor;

      if (s.turbulence > 0.001) {
        const t = this.clockSec * 7.5 + s.seed;
        s.vx += Math.sin(t * 1.37) * s.turbulence * dt;
        s.vz += Math.cos(t * 1.71) * s.turbulence * dt;
      }

      s.px += s.vx * dt;
      s.py += s.vy * dt;
      s.pz += s.vz * dt;
      this.scratchNext.set(s.px, s.py, s.pz);

      // Collision detection against environment walls/pillars/props, character, and floor plane
      const hit = this.collider.testSegment(
        this.scratchPrev,
        this.scratchNext,
        s.age >= s.minCharHitAge,
        this.scratchHitPt,
        this.scratchHitNorm
      );

      if (hit) {
        s.active = false;
        this.scratchVel.set(s.vx, s.vy, s.vz);

        if (Math.random() <= s.decalChance) {
          this.decals.spawnImpactSplatter(
            hit.point,
            hit.normal,
            this.scratchVel,
            hit.kind,
            s.isArterial,
            s.radius
          );
        }

        if (hit.kind === 'floor') {
          this.pools.addFloorBloodVolume(hit.point.x, hit.point.z, s.poolVolumeMl);
        }
        continue;
      }

      // Cull far out-of-bounds particles
      if (s.px * s.px + s.pz * s.pz > 196 || s.py > 9) {
        s.active = false;
        continue;
      }

      // Build velocity-aligned stretched transform matrix (+Y axis = velocity direction)
      const curSpd = Math.hypot(s.vx, s.vy, s.vz);
      if (curSpd > 1e-4) {
        this.scratchDir.set(s.vx / curSpd, s.vy / curSpd, s.vz / curSpd);
      } else {
        this.scratchDir.set(0, -1, 0);
      }

      const ref = Math.abs(this.scratchDir.y) < 0.92 ? Vector3.Up() : Vector3.Right();
      Vector3.CrossToRef(this.scratchDir, ref, this.scratchAxisX);
      this.scratchAxisX.normalize();
      Vector3.CrossToRef(this.scratchAxisX, this.scratchDir, this.scratchAxisZ);
      this.scratchAxisZ.normalize();

      Matrix.FromXYZAxesToRef(
        this.scratchAxisX,
        this.scratchDir,
        this.scratchAxisZ,
        this.scratchRotMat
      );
      Quaternion.FromRotationMatrixToRef(this.scratchRotMat, this.scratchQuat);

      const lifeT = s.age / s.lifetime;
      const taper = 1 - lifeT * 0.25;
      const diam = s.radius * 2 * taper;
      // Velocity stretch: organic liquid elongation along travel vector without looking like rigid spears
      const stretch = isHeavy
        ? Math.min(2.6, 1.1 + curSpd * 0.34)
        : Math.min(5.2, 1.55 + curSpd * 1.15);
      const widthScale = isHeavy ? diam * 0.92 : diam * 0.62;

      this.scratchScale.set(widthScale, diam * stretch, widthScale);
      this.scratchPos.set(s.px, s.py, s.pz);
      Matrix.ComposeToRef(this.scratchScale, this.scratchQuat, this.scratchPos, this.scratchMat);
      this.scratchMat.copyToArray(matrices, writeCount * 16);

      const cOff = writeCount * 4;
      colors[cOff] = s.r;
      colors[cOff + 1] = s.g;
      colors[cOff + 2] = s.b;
      colors[cOff + 3] = 1.0;
      writeCount++;
    }

    mesh.isVisible = writeCount > 0;
    mesh.thinInstanceCount = writeCount;
    if (writeCount > 0) {
      mesh.thinInstanceBufferUpdated('matrix');
      mesh.thinInstanceBufferUpdated('color');
    }
    return writeCount;
  }

  private stepMistLayer(dt: number): number {
    const cam = this.scene.activeCamera;
    if (cam) {
      this.scratchCamPos.copyFrom(cam.globalPosition);
    } else {
      this.scratchCamPos.set(0, 1.4, 3.2);
    }

    let writeCount = 0;
    const cap = this.mistActiveCap;

    for (let i = 0; i < cap; i++) {
      const m = this.mistSlots[i];
      if (!m.active) continue;

      m.age += dt;
      if (m.age >= m.lifetime) {
        m.active = false;
        continue;
      }

      // Exponential aerodynamic braking: fine mist explodes outward then rapidly stalls in mid-air
      const brake = Math.exp(-m.drag * dt);
      m.vx *= brake;
      m.vy = m.vy * brake - m.gravity * dt;
      m.vz *= brake;

      m.px += m.vx * dt;
      m.py = Math.max(0.03, m.py + m.vy * dt);
      m.pz += m.vz * dt;
      m.rotZ += m.rotSpeed * dt;

      const t = m.age / m.lifetime;
      const expand = 1 - Math.pow(1 - t, 2.3);
      const size = m.startSize + (m.endSize - m.startSize) * expand;
      // Crisp pop-in then smooth translucent dissipation
      const fadeIn = Math.min(1, t * 9.0);
      const fadeOut = Math.pow(1 - t, 1.55);
      const alpha = m.baseAlpha * fadeIn * fadeOut;
      if (alpha <= 0.004) continue;

      // Camera-facing billboard matrix with per-puff Z roll
      this.scratchToCam.set(
        this.scratchCamPos.x - m.px,
        this.scratchCamPos.y - m.py,
        this.scratchCamPos.z - m.pz
      );
      if (this.scratchToCam.lengthSquared() < 1e-6) {
        this.scratchToCam.set(0, 0, 1);
      } else {
        this.scratchToCam.normalize();
      }

      const upRef = Math.abs(this.scratchToCam.y) < 0.96 ? Vector3.Up() : Vector3.Right();
      Vector3.CrossToRef(upRef, this.scratchToCam, this.scratchCamRight);
      this.scratchCamRight.normalize();
      Vector3.CrossToRef(this.scratchToCam, this.scratchCamRight, this.scratchCamUp);
      this.scratchCamUp.normalize();

      const c = Math.cos(m.rotZ);
      const s = Math.sin(m.rotZ);
      this.scratchAxisX.set(
        this.scratchCamRight.x * c + this.scratchCamUp.x * s,
        this.scratchCamRight.y * c + this.scratchCamUp.y * s,
        this.scratchCamRight.z * c + this.scratchCamUp.z * s
      );
      this.scratchAxisZ.set(
        -this.scratchCamRight.x * s + this.scratchCamUp.x * c,
        -this.scratchCamRight.y * s + this.scratchCamUp.y * c,
        -this.scratchCamRight.z * s + this.scratchCamUp.z * c
      );

      Matrix.FromXYZAxesToRef(
        this.scratchAxisX,
        this.scratchAxisZ,
        this.scratchToCam,
        this.scratchRotMat
      );
      Quaternion.FromRotationMatrixToRef(this.scratchRotMat, this.scratchQuat);

      this.scratchScale.set(size, size, 1);
      this.scratchPos.set(m.px, m.py, m.pz);
      Matrix.ComposeToRef(this.scratchScale, this.scratchQuat, this.scratchPos, this.scratchMat);
      this.scratchMat.copyToArray(this.mistMatrices, writeCount * 16);

      const cOff = writeCount * 4;
      this.mistColors[cOff] = m.r;
      this.mistColors[cOff + 1] = m.g;
      this.mistColors[cOff + 2] = m.b;
      this.mistColors[cOff + 3] = alpha;
      writeCount++;
    }

    this.mistMesh.isVisible = writeCount > 0;
    this.mistMesh.thinInstanceCount = writeCount;
    if (writeCount > 0) {
      this.mistMesh.thinInstanceBufferUpdated('matrix');
      this.mistMesh.thinInstanceBufferUpdated('color');
    }
    return writeCount;
  }

  getActiveStreakCount(): number {
    return this.activeStreakCount;
  }

  getActiveHeavyCount(): number {
    return this.activeHeavyCount;
  }

  getActiveMistCount(): number {
    return this.activeMistCount;
  }

  clear(): void {
    for (let i = 0; i < this.streakSlots.length; i++) this.streakSlots[i].active = false;
    for (let i = 0; i < this.heavySlots.length; i++) this.heavySlots[i].active = false;
    for (let i = 0; i < this.mistSlots.length; i++) this.mistSlots[i].active = false;
    this.streakCursor = 0;
    this.heavyCursor = 0;
    this.mistCursor = 0;
    this.activeStreakCount = 0;
    this.activeHeavyCount = 0;
    this.activeMistCount = 0;
    this.streakMesh.thinInstanceCount = 0;
    this.streakMesh.isVisible = false;
    this.heavyMesh.thinInstanceCount = 0;
    this.heavyMesh.isVisible = false;
    this.mistMesh.thinInstanceCount = 0;
    this.mistMesh.isVisible = false;
  }

  dispose(): void {
    this.clear();
    for (const m of [this.streakMesh, this.heavyMesh, this.mistMesh]) {
      if (!m.isDisposed()) {
        m.material = null;
        m.dispose(false, false);
      }
    }
    this.streakMat.reflectionTexture = null;
    this.streakMat.dispose(false, false);
    this.heavyMat.reflectionTexture = null;
    this.heavyMat.dispose(false, false);
    this.mistMat.diffuseTexture = null;
    this.mistMat.dispose(false, false);
    if (!this.root.isDisposed()) {
      this.root.dispose(false, false);
    }
  }
}
