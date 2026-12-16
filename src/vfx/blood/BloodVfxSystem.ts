import { AbstractMesh, Scene, TransformNode, Vector3 } from '@babylonjs/core';
import type { GraphicsQualityMode, VitalsSnapshot } from '../../types';
import type { SeverableZoneId } from '../../dismembermentEngine';
import { BloodDecalAndDripSystem } from './bloodDecalsAndDrips';
import { BloodParticlePhysicsEngine } from './bloodParticles';
import { DynamicBloodPoolManager } from './bloodPools';
import { createBloodVfxTextureAtlas, type BloodVfxTextureAtlas } from './bloodTextures';
import { HemodynamicEmitterController } from './hemodynamicEmitters';
import { BloodSurfaceCollider } from './surfaceCollider';
import {
  computeHemodynamicDrive,
  DESKTOP_BLOOD_CAPS,
  getCapsForTier,
  resolveBloodVfxTier,
  type BloodVfxCaps,
  type BloodVfxMetrics,
  type BloodVfxTier,
  type DismembermentBloodEvent,
  type FirearmEntryBloodEvent,
  type FirearmExitBloodEvent,
  type SlashCastOffBloodEvent,
  type StabBloodEvent,
  type WeaponBladeEmissionState,
} from './types';

/**
 * Modular 5x Forensic Cinema + Action/Samurai Gore Blood VFX Orchestrator.
 *
 * Unifies:
 * - 3-layer GPU ThinInstance fluid physics (aerosol mist, velocity-stretched fluid streaks, heavy gravity drops)
 * - Injury-specific trauma signatures (firearm entry/exit, slash cast-off arcs, dismemberment, stab extraction)
 * - Live hemodynamic arterial pulsatile jets & dark venous oozing tied to VitalsSnapshot
 * - Surface collision against floor, environment walls/pillars/props, and character meshes
 * - Directional angle-stretched splatter decals + vertical gravity drip trails
 * - Dynamic multi-lobe glossy wet PBR floor pools (expanding up to 1.5-2.5m spread, zero Z-fighting)
 * - Blood-coated weapon dripping & swing cast-off
 */
export class BloodVfxSystem {
  private readonly textures: BloodVfxTextureAtlas;
  private readonly collider: BloodSurfaceCollider;
  private readonly pools: DynamicBloodPoolManager;
  private readonly decals: BloodDecalAndDripSystem;
  private readonly particles: BloodParticlePhysicsEngine;
  private readonly emitters: HemodynamicEmitterController;

  private tier: BloodVfxTier;
  private caps: BloodVfxCaps;
  private pulseClockSec = 0;
  private hasActiveTrauma = false;
  private latestWeaponState: WeaponBladeEmissionState | null = null;
  private disposed = false;

  private readonly scratchDir = Vector3.Zero();
  private readonly scratchOrigin = Vector3.Zero();
  private readonly scratchTangent = Vector3.Zero();

  constructor(
    scene: Scene,
    bodyBloodRoot: TransformNode,
    worldBloodRoot: TransformNode,
    initialMode: GraphicsQualityMode = 'high'
  ) {
    this.tier = resolveBloodVfxTier(initialMode);
    this.caps = getCapsForTier(this.tier);

    // Always allocate ring buffers at full desktop capacity once; tier switching adjusts active caps cleanly
    this.textures = createBloodVfxTextureAtlas(scene);
    this.collider = new BloodSurfaceCollider(scene);
    this.pools = new DynamicBloodPoolManager(
      scene,
      worldBloodRoot,
      this.textures,
      DESKTOP_BLOOD_CAPS.maxPools
    );
    this.decals = new BloodDecalAndDripSystem(
      scene,
      worldBloodRoot,
      this.textures,
      DESKTOP_BLOOD_CAPS
    );
    this.particles = new BloodParticlePhysicsEngine(
      scene,
      worldBloodRoot,
      this.textures,
      this.collider,
      this.decals,
      this.pools,
      DESKTOP_BLOOD_CAPS
    );
    this.emitters = new HemodynamicEmitterController(
      bodyBloodRoot,
      this.particles,
      this.pools,
      DESKTOP_BLOOD_CAPS.maxEmitters
    );

    this.applyActiveCaps();
  }

  private applyActiveCaps(): void {
    this.collider.setMaxRaysPerFrame(this.caps.maxRaysPerFrame);
    this.pools.setMaxPools(this.caps.maxPools);
    this.decals.applyCaps(this.caps);
    this.particles.applyCaps(this.caps);
    this.emitters.configure(this.caps.maxEmitters, this.caps.volumeMultiplier);
  }

  private scaled(count: number, min = 1): number {
    return Math.max(min, Math.round(count * this.caps.volumeMultiplier));
  }

  setGraphicsMode(mode: GraphicsQualityMode): void {
    const nextTier = resolveBloodVfxTier(mode);
    if (nextTier === this.tier) return;
    this.tier = nextTier;
    this.caps = getCapsForTier(nextTier);
    this.applyActiveCaps();
  }

  bindCharacterMeshes(meshes: readonly AbstractMesh[]): void {
    this.collider.bindCharacterMeshes(meshes);
  }

  /** Must be called whenever environment preset switches so wall/pillar colliders refresh and all blood resets cleanly. */
  notifyEnvironmentChanged(): void {
    this.clearAll();
    this.collider.markEnvironmentDirty();
  }

  setReplayPoolT(t: number | null): void {
    this.pools.setReplayPoolT(t);
  }

  biasPoolCenter(x: number, z: number): void {
    this.pools.biasPrimaryCenter(x, z);
  }

  setWeaponBladeState(state: WeaponBladeEmissionState | null): void {
    this.latestWeaponState = state;
  }

  // =========================================================================
  // INJURY-SPECIFIC TRAUMA SIGNATURES
  // =========================================================================

  /**
   * Firearm Entry Wound:
   * Compact high-velocity back-spatter crimson mist + back-projected streaks + localized oozing/pulsatile emitter.
   */
  emitFirearmEntry(ev: FirearmEntryBloodEvent): void {
    if (this.disposed) return;
    this.hasActiveTrauma = true;
    this.pools.biasPrimaryCenter(ev.position.x, ev.position.z);

    const energyNorm = Math.max(0.5, Math.min(2.4, Math.sqrt(Math.max(120, ev.impactEnergyJ) / 550)));
    const contactBoost = ev.isContactRange ? 1.55 : ev.isShotgun ? 1.35 : 1.0;
    const norm = this.scratchDir.copyFrom(ev.normal);
    if (norm.lengthSquared() < 1e-6) norm.set(0, 0, 1);
    norm.normalize();
    this.scratchOrigin.copyFrom(ev.position).addInPlaceFromFloats(norm.x * 0.012, norm.y * 0.012, norm.z * 0.012);

    // Layer 1: High-velocity back-spatter crimson mist burst
    this.particles.spawnMistBurst(
      this.scratchOrigin,
      norm,
      this.scaled(16 * energyNorm * contactBoost, 6),
      {
        spreadRad: 0.68,
        minSpeed: 1.6 * energyNorm,
        maxSpeed: 4.4 * energyNorm,
        startSize: 0.055,
        endSize: 0.36 * Math.min(1.4, energyNorm),
        lifetimeMin: 0.38,
        lifetimeMax: 0.95,
        alpha: 0.44,
        isArterial: ev.isArterial,
        drag: 6.8,
      }
    );

    // Layer 2: Back-spatter velocity-stretched droplet streaks
    this.particles.spawnFluidCone(
      this.scratchOrigin,
      norm,
      this.scaled(26 * energyNorm * contactBoost, 10),
      {
        layer: 'streak',
        spreadRad: 0.58,
        minSpeed: 1.4 * energyNorm,
        maxSpeed: 4.8 * energyNorm,
        radiusMin: 0.0036,
        radiusMax: 0.0068,
        isArterial: ev.isArterial,
        decalChance: 0.72,
        poolVolumeMl: 1.4,
      }
    );

    // Layer 3: Heavy back-spatter gravity drops
    this.particles.spawnFluidCone(
      this.scratchOrigin,
      norm,
      this.scaled(12 * energyNorm, 5),
      {
        layer: 'heavy',
        spreadRad: 0.65,
        minSpeed: 0.9 * energyNorm,
        maxSpeed: 2.9 * energyNorm,
        radiusMin: 0.0058,
        radiusMax: 0.0098,
        isArterial: ev.isArterial,
        decalChance: 0.92,
        poolVolumeMl: 2.4,
      }
    );

    // Vertical dark gravity drip from entry wound
    this.decals.spawnGravityDrip(this.scratchOrigin, norm, ev.isArterial, 0.28, 0.014);

    // Sustained localized bleeding emitter (arterial pulsatile if major vessel/organ hit, otherwise dark venous ooze)
    this.emitters.addEmitter({
      woundId: ev.woundId,
      kind: ev.isArterial ? 'arterial_jet' : 'venous_ooze',
      worldPos: this.scratchOrigin,
      worldDir: norm,
      attachToBody: true,
      isArterial: ev.isArterial,
      pressureScale: ev.isArterial ? 1.15 * Math.min(1.5, energyNorm) : 0.95,
      surgeSec: ev.isArterial ? 1.8 : 0.8,
    });
  }

  /**
   * Firearm Exit Wound:
   * Violent forward spatter cone scaled by projectile kinetic energy, caliber, & exit ratio,
   * projecting dense crimson mist and high-speed fluid streaks far behind the target onto walls & floors.
   */
  emitFirearmExit(ev: FirearmExitBloodEvent): void {
    if (this.disposed) return;
    this.hasActiveTrauma = true;
    this.pools.biasPrimaryCenter(ev.position.x, ev.position.z);

    const energyScale = Math.max(0.75, Math.min(2.6, Math.sqrt(Math.max(200, ev.impactEnergyJ) / 500)));
    const velScale = Math.max(0.8, Math.min(2.2, ev.residualVelocityMs / 320));
    const exitScale = Math.max(1.0, Math.min(2.4, ev.exitToEntryRatio * 0.72)) * (ev.hitBone ? 1.25 : 1.0);
    const power = Math.min(2.8, energyScale * 0.55 + velScale * 0.45) * Math.min(1.6, exitScale * 0.75);

    const dir = this.scratchDir.copyFrom(ev.projectileDir);
    if (dir.lengthSquared() < 1e-6) dir.copyFrom(ev.normal);
    dir.normalize();
    this.scratchOrigin.copyFrom(ev.position).addInPlaceFromFloats(dir.x * 0.016, dir.y * 0.016, dir.z * 0.016);

    // Layer 1: Explosive forward crimson mist cone
    this.particles.spawnMistBurst(this.scratchOrigin, dir, this.scaled(32 * power, 14), {
      spreadRad: 0.48,
      minSpeed: 2.8 * velScale,
      maxSpeed: 8.4 * velScale,
      startSize: 0.075,
      endSize: 0.58 * Math.min(1.5, exitScale * 0.75),
      lifetimeMin: 0.52,
      lifetimeMax: 1.35,
      alpha: 0.52,
      isArterial: true,
      drag: 5.4,
    });

    // Layer 2: High-velocity forward fluid streaks flying far behind target onto background walls & floor
    this.particles.spawnFluidCone(this.scratchOrigin, dir, this.scaled(58 * power, 24), {
      layer: 'streak',
      spreadRad: 0.42,
      minSpeed: 3.0 * velScale,
      maxSpeed: 9.2 * velScale,
      radiusMin: 0.0042,
      radiusMax: 0.0085,
      isArterial: ev.isArterial || true,
      decalChance: 0.78,
      poolVolumeMl: 1.8,
    });

    // Layer 3: Heavy high-momentum exit drops painting distant walls/floor with elongated streaks
    this.particles.spawnFluidCone(this.scratchOrigin, dir, this.scaled(28 * power, 12), {
      layer: 'heavy',
      spreadRad: 0.52,
      minSpeed: 2.0 * velScale,
      maxSpeed: 6.4 * velScale,
      radiusMin: 0.0068,
      radiusMax: 0.0125,
      isArterial: ev.isArterial,
      decalChance: 0.95,
      poolVolumeMl: 3.4,
    });

    // Immediate forward floor spatter cone behind target
    this.decals.spawnDirectionalFloorCastOff(
      this.scratchOrigin,
      dir,
      this.scaled(12 * power, 6),
      0.42,
      0.45,
      2.6 * Math.min(1.4, velScale),
      ev.isArterial,
      1.1
    );

    // Sustained exit wound bleeding emitter
    this.emitters.addEmitter({
      woundId: ev.woundId,
      kind: ev.isArterial ? 'arterial_jet' : 'venous_ooze',
      worldPos: this.scratchOrigin,
      worldDir: dir,
      attachToBody: true,
      isArterial: ev.isArterial,
      pressureScale: (ev.isArterial ? 1.55 : 1.25) * Math.min(1.5, exitScale * 0.75),
      surgeSec: ev.isArterial ? 2.6 : 1.4,
    });
  }

  /**
   * Slash Cast-Off Arc (Forensic + Samurai Cinema):
   * Wide directional ribbon/fan of blood flung outward along the exact blade trajectory & velocity vector,
   * paired with sustained laceration bleeding & directional floor cast-off streaks.
   */
  emitSlashCastOff(ev: SlashCastOffBloodEvent): void {
    if (this.disposed || ev.arcPoints.length < 2) return;
    this.hasActiveTrauma = true;

    const n = ev.arcPoints.length;
    const midIdx = Math.floor(n * 0.5);
    const midPt = ev.arcPoints[midIdx];
    this.pools.biasPrimaryCenter(midPt.x, midPt.z);

    const forceNorm = Math.max(0.75, Math.min(2.2, ev.swingForceN / 680));
    const depthNorm = Math.max(0.7, Math.min(2.1, ev.maxDepthCm / 5.0));
    const intensity = Math.min(2.4, forceNorm * 0.55 + depthNorm * 0.45) * (ev.isArterial ? 1.3 : 1.0);

    const slashDir = this.scratchTangent.copyFrom(ev.slashDir);
    if (slashDir.lengthSquared() < 1e-6) {
      slashDir.copyFrom(ev.arcPoints[n - 1]).subtractInPlace(ev.arcPoints[0]);
    }
    if (slashDir.lengthSquared() < 1e-6) slashDir.set(1, 0, 0);
    slashDir.normalize();

    // Sample points along the curved slash contour to form a continuous sweeping cast-off fan!
    const sampleCount = Math.min(7, Math.max(3, Math.floor(n / 3)));
    for (let s = 0; s < sampleCount; s++) {
      const frac = sampleCount > 1 ? s / (sampleCount - 1) : 0.5;
      const idx = Math.min(n - 1, Math.floor(frac * (n - 1)));
      const pt = ev.arcPoints[idx];
      const norm = ev.arcNormals[idx] ?? Vector3.Forward();

      // Cast-off direction blends outward surface normal + blade travel vector (sweeping fan arc!)
      const sweepWeight = 0.45 + frac * 0.85;
      this.scratchDir
        .set(
          norm.x * 0.65 + slashDir.x * sweepWeight,
          norm.y * 0.55 + slashDir.y * sweepWeight + 0.16,
          norm.z * 0.65 + slashDir.z * sweepWeight
        )
        .normalize();
      this.scratchOrigin.copyFrom(pt).addInPlaceFromFloats(norm.x * 0.01, norm.y * 0.01, norm.z * 0.01);

      // Layer 2: Long sweeping velocity-stretched fluid streaks along blade trajectory
      this.particles.spawnFluidCone(
        this.scratchOrigin,
        this.scratchDir,
        this.scaled((11 + frac * 7) * intensity, 5),
        {
          layer: 'streak',
          spreadRad: 0.24,
          minSpeed: (2.4 + frac * 1.4) * forceNorm,
          maxSpeed: (5.6 + frac * 2.6) * forceNorm,
          radiusMin: 0.0042,
          radiusMax: 0.0082,
          isArterial: ev.isArterial || frac > 0.35,
          decalChance: 0.76,
          poolVolumeMl: 1.5,
        }
      );

      // Layer 3: Heavy cast-off arcs landing far across floor & walls
      this.particles.spawnFluidCone(
        this.scratchOrigin,
        this.scratchDir,
        this.scaled(5.5 * intensity, 2),
        {
          layer: 'heavy',
          spreadRad: 0.34,
          minSpeed: 1.6 * forceNorm,
          maxSpeed: 4.5 * forceNorm,
          radiusMin: 0.0065,
          radiusMax: 0.0115,
          isArterial: ev.isArterial,
          decalChance: 0.94,
          poolVolumeMl: 3.0,
        }
      );

      // Layer 1: Fine crimson mist trail along blade cut
      if (s % 2 === 0 || ev.isArterial) {
        this.particles.spawnMistBurst(
          this.scratchOrigin,
          this.scratchDir,
          this.scaled(5 * intensity, 2),
          {
            spreadRad: 0.52,
            minSpeed: 1.4 * forceNorm,
            maxSpeed: 3.8 * forceNorm,
            startSize: 0.065,
            endSize: 0.42,
            lifetimeMin: 0.42,
            lifetimeMax: 1.05,
            alpha: 0.44,
            isArterial: ev.isArterial,
            drag: 6.0,
          }
        );
      }
    }

    // Immediate directional cast-off fan streaks across floor aligned with slashDir
    this.decals.spawnDirectionalFloorCastOff(
      midPt,
      slashDir,
      this.scaled(14 * intensity, 7),
      0.55,
      0.32,
      2.5 * Math.min(1.4, forceNorm),
      ev.isArterial,
      1.15
    );

    // Sustained bleeding emitters along cut (arterial pulsatile if vessel severed, plus dark venous ooze)
    const midNorm = (ev.arcNormals[midIdx] ?? Vector3.Forward()).clone().normalize();
    this.emitters.addEmitter({
      woundId: ev.woundId,
      kind: ev.isArterial ? 'arterial_jet' : 'venous_ooze',
      worldPos: midPt.add(midNorm.scale(0.01)),
      worldDir: midNorm,
      attachToBody: true,
      isArterial: ev.isArterial,
      pressureScale: (ev.isArterial ? 1.65 : 1.15) * Math.min(1.5, depthNorm),
      surgeSec: ev.isArterial ? 2.8 : 1.2,
    });

    if (n >= 6) {
      const sideIdx = Math.floor(n * 0.78);
      const sideNorm = (ev.arcNormals[sideIdx] ?? midNorm).clone().normalize();
      this.emitters.addEmitter({
        woundId: ev.woundId,
        kind: 'venous_ooze',
        worldPos: ev.arcPoints[sideIdx].add(sideNorm.scale(0.008)),
        worldDir: sideNorm,
        attachToBody: true,
        isArterial: false,
        pressureScale: 1.1 * Math.min(1.4, depthNorm),
        surgeSec: 1.0,
      });
    }
  }

  /**
   * Dismemberment (Heavy Gore Showpiece):
   * Massive wide blade cast-off arc + explosive arterial mist cloud + sustained multi-vessel
   * rhythmic pulsatile arterial spraying + heavy venous stump pouring + large expanding glossy floor pool!
   */
  emitDismemberment(ev: DismembermentBloodEvent): void {
    if (this.disposed) return;
    this.hasActiveTrauma = true;

    const stumpPos = ev.stumpWorldPosition;
    const stumpNorm = ev.stumpOutwardNormal.clone();
    if (stumpNorm.lengthSquared() < 1e-6) stumpNorm.set(0, 1, 0);
    stumpNorm.normalize();

    const slashDir = ev.slashDir.clone();
    if (slashDir.lengthSquared() < 1e-6) slashDir.set(0.35, 0.1, 0.92);
    slashDir.normalize();

    const isCatastrophic = ev.zone === 'torso_waist' || ev.zone === 'neck_head';
    const forceNorm = Math.max(0.95, Math.min(2.3, ev.swingForceN / 700));
    const goreMult = isCatastrophic ? 1.55 : 1.15;

    this.pools.biasPrimaryCenter(stumpPos.x, stumpPos.z);

    // 1. Wide explosive samurai cast-off fan flung outward along slashDir!
    const castDir = slashDir.scale(0.85).add(stumpNorm.scale(0.45)).add(new Vector3(0, 0.18, 0)).normalize();
    this.particles.spawnMistBurst(stumpPos, castDir, this.scaled(36 * goreMult, 16), {
      spreadRad: 0.75,
      minSpeed: 2.2 * forceNorm,
      maxSpeed: 7.2 * forceNorm,
      startSize: 0.085,
      endSize: 0.68 * goreMult,
      lifetimeMin: 0.55,
      lifetimeMax: 1.45,
      alpha: 0.56,
      isArterial: true,
      drag: 5.0,
    });

    this.particles.spawnFluidCone(stumpPos, castDir, this.scaled(84 * goreMult, 38), {
      layer: 'streak',
      spreadRad: 0.58,
      minSpeed: 2.8 * forceNorm,
      maxSpeed: 8.6 * forceNorm,
      radiusMin: 0.0046,
      radiusMax: 0.0092,
      isArterial: true,
      decalChance: 0.82,
      poolVolumeMl: 2.0,
      positionJitter: 0.04,
    });

    this.particles.spawnFluidCone(stumpPos, castDir, this.scaled(42 * goreMult, 18), {
      layer: 'heavy',
      spreadRad: 0.68,
      minSpeed: 1.8 * forceNorm,
      maxSpeed: 5.8 * forceNorm,
      radiusMin: 0.0072,
      radiusMax: 0.0135,
      isArterial: true,
      decalChance: 0.96,
      poolVolumeMl: 3.8,
      positionJitter: 0.04,
    });

    // 2. Vertical upward/outward fountain spray directly from the severed stump face
    const fountainDir = stumpNorm.add(new Vector3(0, 0.55, 0)).normalize();
    this.particles.spawnFluidCone(stumpPos, fountainDir, this.scaled(48 * goreMult, 22), {
      layer: 'streak',
      spreadRad: 0.46,
      minSpeed: 2.2 * goreMult,
      maxSpeed: 5.8 * goreMult,
      radiusMin: 0.0048,
      radiusMax: 0.0088,
      isArterial: true,
      decalChance: 0.75,
      poolVolumeMl: 2.2,
      positionJitter: 0.035,
    });

    // 3. Wide forensic cast-off floor streak fan aligned with slashDir
    this.decals.spawnDirectionalFloorCastOff(
      stumpPos,
      slashDir,
      this.scaled(22 * goreMult, 10),
      0.72,
      0.35,
      3.2 * Math.min(1.4, forceNorm),
      true,
      1.35
    );

    // 4. Immediate heavy expanding wet floor pool cluster beneath severed stump
    this.pools.spawnHeavyHemorrhagePool(
      stumpPos,
      isCatastrophic ? 1.18 : 0.86,
      isCatastrophic ? 280 : 165
    );

    // 5. Sustained multi-vessel rhythmic pulsatile arterial stump emitters + heavy venous pouring
    const maxVessels = this.tier === 'mobile' ? 2 : 3;
    const vessels =
      ev.arterialSpurtPoints.length > 0
        ? ev.arterialSpurtPoints.slice(0, maxVessels)
        : [
            {
              vesselName: 'Primary Severed Artery',
              vesselNameTh: 'หลอดเลือดแดงใหญ่',
              worldPosition: stumpPos.clone(),
              outwardNormal: stumpNorm.clone(),
              pressureFactor: isCatastrophic ? 1.35 : 1.05,
              pulseBpmScale: 1.0,
            },
          ];

    for (let i = 0; i < vessels.length; i++) {
      const sp = vessels[i];
      this.emitters.addEmitter({
        woundId: ev.woundId,
        kind: 'stump_arterial',
        worldPos: sp.worldPosition,
        worldDir: sp.outwardNormal,
        attachToBody: false,
        isArterial: true,
        pressureScale: Math.max(1.1, sp.pressureFactor * (isCatastrophic ? 1.45 : 1.2)),
        surgeSec: isCatastrophic ? 4.8 : 3.8,
        maxLifetimeSec: 110,
      });
    }

    // Heavy dark venous pouring right off the stump edge
    this.emitters.addEmitter({
      woundId: ev.woundId,
      kind: 'venous_ooze',
      worldPos: stumpPos,
      worldDir: stumpNorm,
      attachToBody: false,
      isArterial: false,
      pressureScale: isCatastrophic ? 2.1 : 1.55,
      surgeSec: 4.0,
      maxLifetimeSec: 95,
    });
  }

  /**
   * Stab Wound Entry / Exit:
   * Registers localized oozing & gravity drip emitter (throttled when blade is embedded via tamponade),
   * plus immediate mist/droplet release on exit breach or deep arterial strike.
   */
  emitStabImpact(ev: StabBloodEvent): void {
    if (this.disposed) return;
    this.hasActiveTrauma = true;
    this.pools.biasPrimaryCenter(ev.position.x, ev.position.z);

    const norm = ev.normal.clone();
    if (norm.lengthSquared() < 1e-6) norm.set(0, 0, 1);
    norm.normalize();
    const origin = ev.position.add(norm.scale(0.01));
    const depthNorm = Math.max(0.7, Math.min(2.1, ev.depthCm / 8));

    // Exit breach or immediate non-embedded stab produces directional burst right away
    if (ev.isExit || !ev.isEmbedded) {
      this.particles.spawnMistBurst(origin, norm, this.scaled(12 * depthNorm, 5), {
        spreadRad: 0.55,
        minSpeed: 1.1,
        maxSpeed: 3.1,
        startSize: 0.05,
        endSize: 0.3,
        lifetimeMin: 0.35,
        lifetimeMax: 0.85,
        alpha: 0.4,
        isArterial: ev.isArterial,
      });
      this.particles.spawnFluidCone(origin, norm, this.scaled(22 * depthNorm, 9), {
        layer: 'streak',
        spreadRad: 0.38,
        minSpeed: 1.2 * depthNorm,
        maxSpeed: 3.6 * depthNorm,
        radiusMin: 0.0038,
        radiusMax: 0.007,
        isArterial: ev.isArterial,
        decalChance: 0.72,
        poolVolumeMl: 1.5,
      });
      this.particles.spawnFluidCone(origin, norm, this.scaled(12 * depthNorm, 5), {
        layer: 'heavy',
        spreadRad: 0.42,
        minSpeed: 0.55,
        maxSpeed: 1.9,
        radiusMin: 0.006,
        radiusMax: 0.0102,
        isArterial: ev.isArterial,
        decalChance: 0.9,
        poolVolumeMl: 2.6,
      });
    } else {
      // Embedded blade: localized dark oozing & heavy downward drops around the entry seam
      this.particles.spawnFluidCone(origin, new Vector3(norm.x * 0.3, -0.95, norm.z * 0.3), this.scaled(8, 3), {
        layer: 'heavy',
        spreadRad: 0.32,
        minSpeed: 0.15,
        maxSpeed: 0.55,
        radiusMin: 0.0058,
        radiusMax: 0.0094,
        isArterial: false,
        decalChance: 0.88,
        poolVolumeMl: 2.2,
      });
    }

    this.decals.spawnGravityDrip(origin, norm, ev.isArterial, 0.34 * depthNorm, 0.015);

    this.emitters.addEmitter({
      woundId: ev.woundId,
      kind: 'stab_wound',
      worldPos: origin,
      worldDir: norm,
      attachToBody: true,
      isArterial: ev.isArterial,
      pressureScale: (ev.isArterial ? 1.45 : 1.1) * Math.min(1.5, depthNorm),
      surgeSec: ev.isEmbedded ? 0 : 2.2,
      isEmbedded: ev.isEmbedded,
    });
  }

  /**
   * Stab Extraction / Withdrawal Spurt:
   * Violent directional spurt along the blade extraction vector followed by heavy localized oozing
   * and downward gravity drips once tamponade is lost!
   */
  emitStabWithdrawal(
    woundId: string,
    worldPos: Vector3,
    extractionDir: Vector3,
    isArterial: boolean
  ): void {
    if (this.disposed) return;
    this.hasActiveTrauma = true;
    this.emitters.setWoundEmbedded(woundId, false);
    this.pools.biasPrimaryCenter(worldPos.x, worldPos.z);

    const dir = extractionDir.clone();
    if (dir.lengthSquared() < 1e-6) dir.set(0, 0.15, 1);
    dir.normalize();
    const origin = worldPos.add(dir.scale(0.012));
    const mult = isArterial ? 1.45 : 1.0;

    // Layer 1: Directional crimson extraction mist burst
    this.particles.spawnMistBurst(origin, dir, this.scaled(16 * mult, 7), {
      spreadRad: 0.52,
      minSpeed: 1.5,
      maxSpeed: 4.2 * mult,
      startSize: 0.055,
      endSize: 0.38,
      lifetimeMin: 0.4,
      lifetimeMax: 0.95,
      alpha: 0.45,
      isArterial,
    });

    // Layer 2: Directional spurt streaks along extraction vector
    this.particles.spawnFluidCone(origin, dir, this.scaled(36 * mult, 16), {
      layer: 'streak',
      spreadRad: 0.34,
      minSpeed: 1.6 * mult,
      maxSpeed: 4.8 * mult,
      radiusMin: 0.004,
      radiusMax: 0.0078,
      isArterial,
      decalChance: 0.78,
      poolVolumeMl: 1.8,
    });

    // Layer 3: Heavy gravity drops pooling directly underneath
    this.particles.spawnFluidCone(origin, dir, this.scaled(20 * mult, 9), {
      layer: 'heavy',
      spreadRad: 0.45,
      minSpeed: 0.65,
      maxSpeed: 2.4 * mult,
      radiusMin: 0.0064,
      radiusMax: 0.0112,
      isArterial,
      decalChance: 0.94,
      poolVolumeMl: 3.2,
    });

    // Immediate extraction floor splatter + heavy pool seed
    this.decals.spawnDirectionalFloorCastOff(
      origin,
      dir,
      this.scaled(8 * mult, 4),
      0.42,
      0.22,
      1.6 * mult,
      isArterial,
      0.95
    );
    this.pools.addFloorBloodVolume(worldPos.x, worldPos.z, isArterial ? 55 : 28);
  }

  setStabEmbeddedState(woundId: string, isEmbedded: boolean): void {
    this.emitters.setWoundEmbedded(woundId, isEmbedded);
  }

  /**
   * Severed Limb / Torso Floor Impact:
   * Explosive radial low-angle wet splash + floor splatter ring + expanding glossy puddle!
   */
  emitSeveredFloorImpact(worldPos: Vector3, zone: SeverableZoneId): void {
    if (this.disposed) return;
    this.hasActiveTrauma = true;
    const isTorso = zone === 'torso_waist';
    const mult = isTorso ? 1.55 : zone === 'left_leg' || zone === 'right_leg' ? 1.15 : 0.95;
    const origin = new Vector3(worldPos.x, Math.max(0.03, worldPos.y + 0.03), worldPos.z);
    const up = new Vector3(0, 0.35, 0).normalize();

    this.particles.spawnMistBurst(origin, up, this.scaled(18 * mult, 8), {
      spreadRad: 1.35,
      minSpeed: 1.2,
      maxSpeed: 3.6 * mult,
      startSize: 0.07,
      endSize: 0.48 * mult,
      lifetimeMin: 0.45,
      lifetimeMax: 1.1,
      alpha: 0.46,
      isArterial: true,
    });

    this.particles.spawnFluidCone(origin, up, this.scaled(36 * mult, 16), {
      layer: 'streak',
      spreadRad: 1.32,
      minSpeed: 1.4 * mult,
      maxSpeed: 4.2 * mult,
      radiusMin: 0.0044,
      radiusMax: 0.0086,
      isArterial: true,
      decalChance: 0.85,
      poolVolumeMl: 2.2,
    });

    this.particles.spawnFluidCone(origin, up, this.scaled(24 * mult, 10), {
      layer: 'heavy',
      spreadRad: 1.38,
      minSpeed: 0.9 * mult,
      maxSpeed: 2.9 * mult,
      radiusMin: 0.007,
      radiusMax: 0.0125,
      isArterial: false,
      decalChance: 0.95,
      poolVolumeMl: 3.8,
    });

    // Radial ring of directional floor splatter streaks radiating from impact point
    const ringCount = this.scaled(12 * mult, 6);
    const radialDir = Vector3.Zero();
    for (let i = 0; i < ringCount; i++) {
      const ang = (i / ringCount) * Math.PI * 2 + (Math.random() - 0.5) * 0.25;
      radialDir.set(Math.cos(ang), 0, Math.sin(ang));
      this.decals.spawnDirectionalFloorCastOff(
        origin,
        radialDir,
        1,
        0.1,
        0.18,
        0.75 * mult,
        i % 2 === 0,
        1.1
      );
    }

    this.pools.spawnHeavyHemorrhagePool(
      origin,
      isTorso ? 0.92 : zone === 'left_leg' || zone === 'right_leg' ? 0.58 : 0.46,
      isTorso ? 210 : 95
    );
  }

  /**
   * Direct ambient splatter/drip boost used by generic spatter calls so all legacy blood bursts
   * automatically get upgraded 3-layer velocity-stretched & mist physics.
   */
  emitGenericSpatterBurst(
    origin: Vector3,
    dir: Vector3,
    count: number,
    spreadRad: number,
    speedBase: number,
    isArterial: boolean,
    radiusBase: number
  ): void {
    if (this.disposed) return;
    this.hasActiveTrauma = true;
    const total = this.scaled(Math.max(4, count * 2.2), 3);
    const streaks = Math.max(2, Math.round(total * 0.65));
    const heavy = Math.max(1, total - streaks);

    this.particles.spawnFluidCone(origin, dir, streaks, {
      layer: 'streak',
      spreadRad,
      minSpeed: speedBase * 0.72,
      maxSpeed: speedBase * 1.65,
      radiusMin: radiusBase * 0.72,
      radiusMax: radiusBase * 1.35,
      isArterial,
      decalChance: 0.68,
      poolVolumeMl: 1.2,
    });

    this.particles.spawnFluidCone(origin, dir, heavy, {
      layer: 'heavy',
      spreadRad: Math.min(1.4, spreadRad * 1.15),
      minSpeed: speedBase * 0.45,
      maxSpeed: speedBase * 1.18,
      radiusMin: radiusBase * 1.05,
      radiusMax: radiusBase * 1.85,
      isArterial,
      decalChance: 0.9,
      poolVolumeMl: 2.2,
    });

    if (speedBase >= 1.1 && count >= 5) {
      this.particles.spawnMistBurst(origin, dir, this.scaled(Math.min(14, count * 0.75), 3), {
        spreadRad: Math.min(1.2, spreadRad * 1.2),
        minSpeed: speedBase * 0.65,
        maxSpeed: speedBase * 1.45,
        startSize: 0.05,
        endSize: 0.34,
        lifetimeMin: 0.35,
        lifetimeMax: 0.85,
        alpha: 0.38,
        isArterial,
      });
    }
  }

  removeWound(woundId: string): void {
    this.emitters.removeWound(woundId);
  }

  /** Main per-frame update synced directly with live ATLS VitalsSnapshot. */
  update(dt: number, vitals: VitalsSnapshot | null | undefined, hasExternalWounds: boolean): void {
    if (this.disposed) return;
    const safeDt = Math.min(0.05, Math.max(0.001, dt));
    this.pulseClockSec += safeDt;

    const drive = computeHemodynamicDrive(vitals, this.pulseClockSec);
    this.emitters.update(safeDt, drive, this.latestWeaponState);
    this.particles.update(safeDt);
    this.decals.update(safeDt);
    this.pools.update(
      safeDt,
      drive.bloodLossMl,
      this.hasActiveTrauma || hasExternalWounds || this.emitters.getActiveEmitterCount() > 0
    );
  }

  getMetrics(): BloodVfxMetrics {
    return {
      tier: this.tier,
      activeStreaks: this.particles.getActiveStreakCount(),
      activeHeavyDrops: this.particles.getActiveHeavyCount(),
      activeMist: this.particles.getActiveMistCount(),
      totalDecals: this.decals.getTotalDecalCount(),
      activeDrips: this.decals.getActiveDripCount(),
      activePools: this.pools.getActivePoolCount(),
      activeEmitters: this.emitters.getActiveEmitterCount(),
      totalFloorVolumeMl: Math.round(this.pools.getTotalFloorVolumeMl()),
    };
  }

  /** Clean session teardown: clears all emitters, particles, splatter decals, drips, and floor pools with zero lingering meshes. */
  clearAll(): void {
    this.hasActiveTrauma = false;
    this.pulseClockSec = 0;
    this.latestWeaponState = null;
    this.emitters.clear();
    this.particles.clear();
    this.decals.clear();
    this.pools.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearAll();
    this.particles.dispose();
    this.decals.dispose();
    this.pools.dispose();
    this.textures.dispose();
  }
}
