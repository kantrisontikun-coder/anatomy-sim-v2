import {
  Color3,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  Scene,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import { getSharedBloodMaterials } from '../../bloodMaterialFactory';
import type { BloodVfxTextureAtlas } from './bloodTextures';

interface WetFloorPoolSlot {
  readonly mesh: Mesh;
  readonly material: PBRMaterial;
  active: boolean;
  x: number;
  z: number;
  rotY: number;
  aspectX: number;
  aspectZ: number;
  /** Accumulated fluid volume (ml) from droplets + direct hemorrhage */
  volumeMl: number;
  /** Target radius in metres */
  targetRadius: number;
  /** Current smoothly interpolated radius in metres */
  currentRadius: number;
  /** Max allowed radius for this slot */
  maxRadius: number;
  /** Current wet opacity (scales gently as pool thickens) */
  opacity: number;
  /** Slight vertical stagger above environment overlays (0.016..0.0195) */
  yOffset: number;
  /** True for the primary body hemorrhage cluster */
  isPrimary: boolean;
  /** Growth speed multiplier */
  growSpeed: number;
}

/**
 * Dynamic glossy wet PBR floor blood pool manager.
 *
 * - Sits cleanly at `y = 0.016..0.0195` with `zOffset = -4`, `alphaIndex = 12`, `disableDepthWrite = true`
 *   so it is strictly above every environment floor overlay (`0.008..0.015`, `alphaIndex = 0`)
 *   with ZERO Z-fighting and ZERO floating geometry across all 8 environments.
 * - Multi-lobe organic pooling: main central pool + staggered organic satellite lobes + severed-part pools
 *   allowing total coverage up to 1.5-2.5m diameter under heavy hemorrhage/dismemberment.
 */
export class DynamicBloodPoolManager {
  private readonly scene: Scene;
  private readonly root: TransformNode;
  private readonly textures: BloodVfxTextureAtlas;
  private readonly slots: WetFloorPoolSlot[] = [];
  private maxPools: number;
  private writeCursor = 0;
  private totalFloorVolumeMl = 0;
  private replayPoolT: number | null = null;
  private primaryCenterX = 0;
  private primaryCenterZ = 0.04;
  private hasPrimaryActivity = false;

  constructor(
    scene: Scene,
    worldBloodRoot: TransformNode,
    textures: BloodVfxTextureAtlas,
    maxPools: number
  ) {
    this.scene = scene;
    this.textures = textures;
    this.maxPools = maxPools;
    this.root = new TransformNode('vfx_blood_pools_root', scene);
    this.root.parent = worldBloodRoot;
    this.allocatePoolSlots(maxPools);
  }

  private allocatePoolSlots(count: number): void {
    const shared = getSharedBloodMaterials(this.scene);
    for (let i = 0; i < count; i++) {
      const mat = new PBRMaterial(`vfx_wet_pool_mat_${i}`, this.scene);
      mat.albedoTexture = this.textures.floorPoolTex;
      mat.albedoTexture.hasAlpha = true;
      mat.useAlphaFromAlbedoTexture = true;
      mat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
      // Texture already carries deep ruby center -> crimson rim RGB; multiply slightly for forensic richness
      mat.albedoColor = new Color3(0.95, 0.92, 0.94);
      mat.emissiveColor = Color3.Black();
      mat.metallic = 0.0;
      mat.roughness = 0.045;
      mat.clearCoat.isEnabled = true;
      mat.clearCoat.isTintEnabled = false;
      mat.clearCoat.indexOfRefraction = 1.38;
      mat.clearCoat.intensity = 1.0;
      mat.clearCoat.roughness = 0.022;
      mat.reflectionTexture = shared.studioReflectionCube;
      mat.environmentIntensity = 1.15;
      mat.backFaceCulling = false;
      mat.disableDepthWrite = true;
      mat.needDepthPrePass = false;
      mat.zOffset = -4 - (i % 4) * 0.25;
      mat.alpha = 0;

      const mesh = MeshBuilder.CreateGround(
        `vfx_wet_blood_pool_${i}`,
        { width: 2, height: 2, subdivisions: 1 },
        this.scene
      );
      mesh.material = mat;
      mesh.isPickable = false;
      mesh.checkCollisions = false;
      mesh.alphaIndex = 12 + (i % 4);
      mesh.metadata = { isBloodVisual: true, isDynamicFloorPool: true };
      mesh.parent = this.root;
      mesh.setEnabled(false);

      this.slots.push({
        mesh,
        material: mat,
        active: false,
        x: 0,
        z: 0,
        rotY: (i * 2.399963) % (Math.PI * 2),
        aspectX: 1,
        aspectZ: 1,
        volumeMl: 0,
        targetRadius: 0,
        currentRadius: 0,
        maxRadius: 0.72,
        opacity: 0,
        yOffset: 0.0162 + (i % 12) * 0.00028,
        isPrimary: i < 4,
        growSpeed: 0.85,
      });
    }
  }

  setMaxPools(maxPools: number): void {
    this.maxPools = Math.min(this.slots.length, Math.max(4, maxPools));
  }

  setReplayPoolT(t: number | null): void {
    this.replayPoolT = t;
  }

  /** Biases the primary central hemorrhage pool under an active bleeding wound/stump. */
  biasPrimaryCenter(x: number, z: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return;
    if (!this.hasPrimaryActivity) {
      this.primaryCenterX = x;
      this.primaryCenterZ = z;
      this.hasPrimaryActivity = true;
    } else {
      this.primaryCenterX = this.primaryCenterX * 0.7 + x * 0.3;
      this.primaryCenterZ = this.primaryCenterZ * 0.7 + z * 0.3;
    }
  }

  /**
   * Registers a droplet or blood surge impacting the floor at `(x, z)`.
   * Merges into an existing nearby puddle if within merge radius, or spawns/recycles a new organic puddle lobe.
   */
  addFloorBloodVolume(
    x: number,
    z: number,
    volumeMl: number,
    opts?: { maxRadius?: number; growSpeed?: number; initialRadius?: number }
  ): void {
    if (!Number.isFinite(x) || !Number.isFinite(z) || !(volumeMl > 0)) return;
    this.totalFloorVolumeMl += volumeMl;

    // 1. Try merging into nearest active non-primary pool within 0.42m (or primary pool within 0.55m)
    let bestSlot: WetFloorPoolSlot | null = null;
    let bestDistSq = Infinity;
    const activeLimit = Math.min(this.maxPools, this.slots.length);

    for (let i = 0; i < activeLimit; i++) {
      const s = this.slots[i];
      if (!s.active) continue;
      const dx = x - s.x;
      const dz = z - s.z;
      const dSq = dx * dx + dz * dz;
      const mergeR = s.isPrimary ? Math.max(0.52, s.currentRadius * 0.72) : Math.max(0.32, s.currentRadius * 0.75);
      if (dSq <= mergeR * mergeR && dSq < bestDistSq) {
        bestDistSq = dSq;
        bestSlot = s;
      }
    }

    if (bestSlot) {
      bestSlot.volumeMl += volumeMl;
      // Gently drift center toward incoming drops
      const pull = Math.min(0.12, volumeMl / Math.max(25, bestSlot.volumeMl));
      bestSlot.x += (x - bestSlot.x) * pull;
      bestSlot.z += (z - bestSlot.z) * pull;
      const volRadius = Math.sqrt(bestSlot.volumeMl) * 0.036;
      bestSlot.targetRadius = Math.min(
        bestSlot.maxRadius,
        Math.max(bestSlot.targetRadius, volRadius)
      );
      if (opts?.maxRadius && opts.maxRadius > bestSlot.maxRadius) {
        bestSlot.maxRadius = opts.maxRadius;
      }
      return;
    }

    // 2. Allocate a new satellite pool slot (indices 4..maxPools-1, ring-buffer recycling if full)
    const satStart = Math.min(4, activeLimit - 1);
    const satCount = Math.max(1, activeLimit - satStart);
    let targetSlot: WetFloorPoolSlot | null = null;
    for (let i = satStart; i < activeLimit; i++) {
      if (!this.slots[i].active) {
        targetSlot = this.slots[i];
        break;
      }
    }
    if (!targetSlot) {
      const idx = satStart + (this.writeCursor % satCount);
      this.writeCursor = (this.writeCursor + 1) % satCount;
      targetSlot = this.slots[idx];
    }

    const maxR = opts?.maxRadius ?? 0.56;
    const initR = opts?.initialRadius ?? Math.min(maxR, Math.max(0.06, Math.sqrt(volumeMl) * 0.032));
    targetSlot.active = true;
    targetSlot.x = x;
    targetSlot.z = z;
    targetSlot.rotY = Math.random() * Math.PI * 2;
    targetSlot.aspectX = 0.88 + Math.random() * 0.28;
    targetSlot.aspectZ = 0.88 + Math.random() * 0.28;
    targetSlot.volumeMl = volumeMl;
    targetSlot.maxRadius = maxR;
    targetSlot.targetRadius = Math.min(maxR, Math.max(initR, Math.sqrt(volumeMl) * 0.038));
    targetSlot.currentRadius = Math.min(targetSlot.targetRadius, initR * 0.45);
    targetSlot.opacity = 0.65;
    targetSlot.growSpeed = opts?.growSpeed ?? 0.72;
    targetSlot.mesh.setEnabled(true);
  }

  /** Spawns a heavy expanding hemorrhage cluster beneath a dismemberment stump or fallen torso. */
  spawnHeavyHemorrhagePool(worldPos: Vector3, maxRadius: number, initialVolumeMl: number): void {
    this.biasPrimaryCenter(worldPos.x, worldPos.z);
    this.addFloorBloodVolume(worldPos.x, worldPos.z, initialVolumeMl, {
      maxRadius,
      growSpeed: 0.95,
      initialRadius: Math.min(maxRadius * 0.38, 0.24),
    });
    // Add 2 overlapping organic offset lobes for realistic spreading puddle silhouette
    for (let i = 0; i < 2; i++) {
      const ang = Math.random() * Math.PI * 2;
      const dist = maxRadius * (0.28 + Math.random() * 0.22);
      this.addFloorBloodVolume(
        worldPos.x + Math.cos(ang) * dist,
        worldPos.z + Math.sin(ang) * dist,
        initialVolumeMl * 0.52,
        {
          maxRadius: maxRadius * 0.72,
          growSpeed: 0.62,
          initialRadius: Math.min(maxRadius * 0.22, 0.14),
        }
      );
    }
  }

  /**
   * Advances smooth organic pool expansion each frame.
   * Primary cluster (slots 0..3) scales cleanly up to 1.5-2.5m diameter (`radius 0.75-1.25m` + lobes)
   * directly from cumulative ATLS `bloodLossMl` + floor droplet accumulation.
   */
  update(dt: number, cumulativeBloodLossMl: number, hasActiveWounds: boolean): void {
    const safeDt = Math.min(0.05, Math.max(0.001, dt));
    const effectiveLossMl = hasActiveWounds
      ? Math.max(cumulativeBloodLossMl, this.totalFloorVolumeMl * 0.85)
      : this.totalFloorVolumeMl;

    // Primary multi-lobe body hemorrhage cluster (slots 0..3)
    // Reaches ~1.18m core radius + overlapping offset lobes => 1.8m–2.4m organic floor spread at massive blood loss!
    const primaryNorm =
      effectiveLossMl <= 8
        ? 0
        : Math.min(1, Math.pow(Math.min(2600, effectiveLossMl) / 2600, 0.56));

    const lobeConfigs = [
      { ox: 0, oz: 0, minLoss: 8, maxR: 1.12, ax: 1.04, az: 0.96, rot: 0.35 },
      { ox: 0.34, oz: -0.22, minLoss: 110, maxR: 0.76, ax: 1.15, az: 0.88, rot: 1.85 },
      { ox: -0.32, oz: 0.24, minLoss: 240, maxR: 0.72, ax: 0.92, az: 1.14, rot: 3.4 },
      { ox: 0.14, oz: 0.38, minLoss: 480, maxR: 0.68, ax: 1.08, az: 0.94, rot: 4.95 },
    ];

    for (let i = 0; i < 4 && i < this.slots.length; i++) {
      const slot = this.slots[i];
      const cfg = lobeConfigs[i];
      const activeForLoss = effectiveLossMl >= cfg.minLoss && primaryNorm > 0.01;
      if (!activeForLoss) {
        slot.active = false;
        slot.currentRadius = 0;
        slot.mesh.setEnabled(false);
        continue;
      }

      slot.active = true;
      slot.x = this.primaryCenterX + cfg.ox * (0.45 + primaryNorm * 0.75);
      slot.z = this.primaryCenterZ + cfg.oz * (0.45 + primaryNorm * 0.75);
      slot.aspectX = cfg.ax;
      slot.aspectZ = cfg.az;
      slot.rotY = cfg.rot;

      const lobeT = Math.max(0, Math.min(1, (effectiveLossMl - cfg.minLoss) / 2200));
      let targetR = (0.16 + Math.pow(lobeT, 0.52) * (cfg.maxR - 0.16)) * (i === 0 ? 1.0 : 0.96);

      if (this.replayPoolT !== null) {
        const g = Math.max(0, Math.min(1, (this.replayPoolT - 0.42) / 0.58));
        targetR = this.replayPoolT < 0.42 ? 0 : targetR * g * g * (3 - 2 * g);
        slot.currentRadius = targetR;
      } else {
        const k = Math.min(1, safeDt * 1.45);
        slot.currentRadius += (targetR - slot.currentRadius) * k;
      }

      slot.opacity = Math.min(0.96, 0.48 + primaryNorm * 0.48);
      if (slot.currentRadius <= 0.012) {
        slot.mesh.setEnabled(false);
      } else {
        slot.mesh.setEnabled(true);
        slot.mesh.position.set(slot.x, slot.yOffset, slot.z);
        slot.mesh.rotation.y = slot.rotY;
        slot.mesh.scaling.set(
          slot.currentRadius * slot.aspectX,
          1,
          slot.currentRadius * slot.aspectZ
        );
        slot.material.alpha = slot.opacity;
      }
    }

    // Satellite / droplet-accumulated / severed-impact pools (slots 4..maxPools-1)
    const activeLimit = Math.min(this.maxPools, this.slots.length);
    for (let i = 4; i < activeLimit; i++) {
      const s = this.slots[i];
      if (!s.active) continue;
      const step = Math.min(1, safeDt * s.growSpeed * 1.6);
      s.currentRadius += (s.targetRadius - s.currentRadius) * step;
      const targetOpacity = Math.min(0.95, 0.58 + Math.min(1, s.volumeMl / 120) * 0.37);
      s.opacity += (targetOpacity - s.opacity) * Math.min(1, safeDt * 3.0);

      if (s.currentRadius <= 0.01) {
        s.mesh.setEnabled(false);
      } else {
        s.mesh.setEnabled(true);
        s.mesh.position.set(s.x, s.yOffset, s.z);
        s.mesh.rotation.y = s.rotY;
        s.mesh.scaling.set(s.currentRadius * s.aspectX, 1, s.currentRadius * s.aspectZ);
        s.material.alpha = s.opacity;
      }
    }
  }

  getActivePoolCount(): number {
    let n = 0;
    for (let i = 0; i < this.slots.length; i++) {
      if (this.slots[i].active && this.slots[i].mesh.isEnabled()) n++;
    }
    return n;
  }

  getTotalFloorVolumeMl(): number {
    return this.totalFloorVolumeMl;
  }

  clear(): void {
    this.totalFloorVolumeMl = 0;
    this.writeCursor = 0;
    this.replayPoolT = null;
    this.primaryCenterX = 0;
    this.primaryCenterZ = 0.04;
    this.hasPrimaryActivity = false;
    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      s.active = false;
      s.volumeMl = 0;
      s.targetRadius = 0;
      s.currentRadius = 0;
      s.opacity = 0;
      s.mesh.setEnabled(false);
    }
  }

  dispose(): void {
    this.clear();
    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      if (!s.mesh.isDisposed()) {
        s.mesh.material = null;
        s.mesh.dispose(false, false);
      }
      s.material.albedoTexture = null;
      s.material.reflectionTexture = null;
      s.material.dispose(false, false);
    }
    this.slots.length = 0;
    if (!this.root.isDisposed()) {
      this.root.dispose(false, false);
    }
  }
}
