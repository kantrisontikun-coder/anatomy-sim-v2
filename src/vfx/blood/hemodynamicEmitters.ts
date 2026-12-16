import { Matrix, TransformNode, Vector3 } from '@babylonjs/core';
import type { BloodParticlePhysicsEngine } from './bloodParticles';
import type { DynamicBloodPoolManager } from './bloodPools';
import type { HemodynamicDrive, WeaponBladeEmissionState } from './types';

export type HemodynamicEmitterKind =
  | 'arterial_jet'
  | 'stump_arterial'
  | 'venous_ooze'
  | 'stab_wound';

export interface ActiveBloodEmitter {
  readonly woundId: string;
  readonly kind: HemodynamicEmitterKind;
  readonly attachToBody: boolean;
  /** Position in bodyBloodRoot local space (if attachToBody) or world space */
  readonly pos: Vector3;
  /** Outward jet/bleed direction in bodyBloodRoot local space or world space */
  readonly dir: Vector3;
  readonly isArterial: boolean;
  /** Relative hemodynamic strength (0.5..2.5) */
  pressureScale: number;
  /** Residual pressure surge timer (keeps gushing dramatically right after transection/withdrawal) */
  surgeRemainingSec: number;
  surgeDurationSec: number;
  /** Stab tamponade state */
  isEmbedded: boolean;
  /** Age in seconds (allows gradual clotting on minor wounds while major wounds follow vitals) */
  ageSec: number;
  maxLifetimeSec: number;
  emitAccum: number;
  mistAccum: number;
  poolFeedAccum: number;
}

/**
 * Sustained physiological bleeding & weapon-drip emitter manager.
 *
 * - Arterial emitters pulse rhythmically in lockstep with live `heartRateBpm` & `bpSys`
 *   (systolic spike + dicrotic notch), naturally decaying in jet distance and pressure
 *   as blood volume / BP fall toward exsanguination.
 * - Venous emitters produce slower, thicker, dark-crimson viscous oozing & heavy downward drops.
 * - Weapon blade emitter drips heavy dark-crimson drops off blood-coated katanas/knives
 *   and flings real-time cast-off streaks while the blade is moving!
 */
export class HemodynamicEmitterController {
  private readonly bodyBloodRoot: TransformNode;
  private readonly particles: BloodParticlePhysicsEngine;
  private readonly pools: DynamicBloodPoolManager;
  private readonly emitters: ActiveBloodEmitter[] = [];
  private maxEmitters: number;
  private volumeMultiplier = 1.0;

  // Live weapon blade blood dripping & swing cast-off tracker
  private bladeDripAccum = 0;
  private prevBladeTip = Vector3.Zero();
  private hasPrevBladeTip = false;
  private readonly scratchBladeVel = Vector3.Zero();
  private readonly scratchBladePos = Vector3.Zero();
  private readonly scratchDown = new Vector3(0, -1, 0);

  // Zero-alloc transforms
  private readonly scratchWorldPos = Vector3.Zero();
  private readonly scratchWorldDir = Vector3.Zero();
  private readonly scratchInvBody = Matrix.Identity();

  constructor(
    bodyBloodRoot: TransformNode,
    particles: BloodParticlePhysicsEngine,
    pools: DynamicBloodPoolManager,
    maxEmitters: number
  ) {
    this.bodyBloodRoot = bodyBloodRoot;
    this.particles = particles;
    this.pools = pools;
    this.maxEmitters = maxEmitters;
  }

  configure(maxEmitters: number, volumeMultiplier: number): void {
    this.maxEmitters = Math.max(4, maxEmitters);
    this.volumeMultiplier = Math.max(0.4, Math.min(1.5, volumeMultiplier));
    while (this.emitters.length > this.maxEmitters) {
      this.emitters.shift();
    }
  }

  addEmitter(opts: {
    woundId: string;
    kind: HemodynamicEmitterKind;
    worldPos: Vector3;
    worldDir: Vector3;
    attachToBody: boolean;
    isArterial: boolean;
    pressureScale: number;
    surgeSec?: number;
    isEmbedded?: boolean;
    maxLifetimeSec?: number;
  }): void {
    // FIFO evict oldest emitter when at capacity
    while (this.emitters.length >= this.maxEmitters) {
      this.emitters.shift();
    }

    const pos = opts.worldPos.clone();
    const dir = opts.worldDir.clone();
    if (dir.lengthSquared() < 1e-6) dir.set(0, 0.25, 1);
    dir.normalize();

    if (opts.attachToBody) {
      this.bodyBloodRoot.computeWorldMatrix(true);
      this.bodyBloodRoot.getWorldMatrix().invertToRef(this.scratchInvBody);
      Vector3.TransformCoordinatesToRef(pos, this.scratchInvBody, pos);
      Vector3.TransformNormalToRef(dir, this.scratchInvBody, dir);
      dir.normalize();
    }

    const surgeSec = opts.surgeSec ?? 0;
    this.emitters.push({
      woundId: opts.woundId,
      kind: opts.kind,
      attachToBody: opts.attachToBody,
      pos,
      dir,
      isArterial: opts.isArterial,
      pressureScale: opts.pressureScale,
      surgeRemainingSec: surgeSec,
      surgeDurationSec: Math.max(0.1, surgeSec),
      isEmbedded: Boolean(opts.isEmbedded),
      ageSec: 0,
      maxLifetimeSec: opts.maxLifetimeSec ?? (opts.isArterial ? 90 : 55),
      emitAccum: 0,
      mistAccum: 0,
      poolFeedAccum: 0,
    });
  }

  setWoundEmbedded(woundId: string, isEmbedded: boolean): void {
    for (let i = 0; i < this.emitters.length; i++) {
      const em = this.emitters[i];
      if (em.woundId !== woundId) continue;
      const wasEmbedded = em.isEmbedded;
      em.isEmbedded = isEmbedded;
      if (wasEmbedded && !isEmbedded) {
        // Withdrawal triggers an immediate loss-of-tamponade surge!
        em.surgeRemainingSec = 3.2;
        em.surgeDurationSec = 3.2;
      } else if (isEmbedded) {
        em.surgeRemainingSec = 0;
      }
    }
  }

  removeWound(woundId: string): void {
    for (let i = this.emitters.length - 1; i >= 0; i--) {
      if (this.emitters[i].woundId === woundId) {
        this.emitters.splice(i, 1);
      }
    }
  }

  /** Updates all sustained wound/stump emitters synced to live hemodynamics. */
  update(dt: number, drive: HemodynamicDrive, weaponState: WeaponBladeEmissionState | null): void {
    const safeDt = Math.min(0.05, Math.max(0.001, dt));
    const bodyMat = this.bodyBloodRoot.getWorldMatrix();

    for (let i = this.emitters.length - 1; i >= 0; i--) {
      const em = this.emitters[i];
      em.ageSec += safeDt;
      if (em.ageSec >= em.maxLifetimeSec) {
        this.emitters.splice(i, 1);
        continue;
      }

      if (em.surgeRemainingSec > 0) {
        em.surgeRemainingSec = Math.max(0, em.surgeRemainingSec - safeDt);
      }

      // Compute world origin and jet axis
      if (em.attachToBody) {
        Vector3.TransformCoordinatesToRef(em.pos, bodyMat, this.scratchWorldPos);
        Vector3.TransformNormalToRef(em.dir, bodyMat, this.scratchWorldDir);
        this.scratchWorldDir.normalize();
      } else {
        this.scratchWorldPos.copyFrom(em.pos);
        this.scratchWorldDir.copyFrom(em.dir);
      }

      // Tamponade & withdrawal/transection surge modulation
      const tamponadeMult = em.kind === 'stab_wound' ? (em.isEmbedded ? 0.35 : 1.45) : 1.0;
      const surgeFrac =
        em.surgeRemainingSec > 0 ? em.surgeRemainingSec / em.surgeDurationSec : 0;
      const surgeBoost = 1.0 + surgeFrac * (em.kind === 'stump_arterial' ? 2.6 : 1.8);

      // Natural exsanguination decay: high pressure while BP/volume hold, decaying smoothly to viscous ooze
      const ageFade =
        em.kind === 'stump_arterial'
          ? Math.max(0.18, 1 - (em.ageSec / em.maxLifetimeSec) * 0.72)
          : Math.max(0.12, 1 - (em.ageSec / em.maxLifetimeSec) * 0.85);

      if (em.isArterial) {
        // Arterial pressure: synced to live systolic pulse + BP + volume (with residual vascular surge on acute arrest)
        const pressurePower = drive.cardiacArrest
          ? surgeFrac * 0.85
          : drive.bpFactor * drive.volumeFactor * (0.28 + 0.95 * drive.systolicWave);

        const effectivePower = Math.max(
          surgeFrac * 0.6,
          pressurePower * em.pressureScale * tamponadeMult * surgeBoost * ageFade
        );

        // Emit velocity-stretched pulsatile arterial streams during systolic peaks or acute surge
        if (effectivePower > 0.14) {
          const baseDropsPerSec =
            em.kind === 'stump_arterial' ? 58 : em.kind === 'arterial_jet' ? 38 : 26;
          em.emitAccum += safeDt * baseDropsPerSec * effectivePower * this.volumeMultiplier;
          const emitCount = Math.min(8, Math.floor(em.emitAccum));
          if (emitCount > 0) {
            em.emitAccum -= emitCount;
            // Lift jet arc slightly upward for classic forensic parabolic trajectory
            this.scratchWorldDir.y += 0.22;
            this.scratchWorldDir.normalize();

            const jetSpeedBase =
              (em.kind === 'stump_arterial' ? 2.35 : 1.65) *
              Math.max(0.32, drive.bpFactor * (0.55 + 0.75 * drive.systolicWave) + surgeFrac * 0.9) *
              Math.min(1.45, Math.sqrt(em.pressureScale));

            const streakCount = Math.max(1, Math.round(emitCount * 0.7));
            const heavyCount = Math.max(0, emitCount - streakCount);

            this.particles.spawnFluidCone(this.scratchWorldPos, this.scratchWorldDir, streakCount, {
              layer: 'streak',
              spreadRad: em.kind === 'stump_arterial' ? 0.24 : 0.17,
              minSpeed: jetSpeedBase * 0.72,
              maxSpeed: jetSpeedBase * 1.38,
              radiusMin: 0.0042,
              radiusMax: 0.0078,
              isArterial: true,
              decalChance: 0.65,
              poolVolumeMl: 1.4,
            });

            if (heavyCount > 0) {
              this.particles.spawnFluidCone(this.scratchWorldPos, this.scratchWorldDir, heavyCount, {
                layer: 'heavy',
                spreadRad: 0.3,
                minSpeed: jetSpeedBase * 0.45,
                maxSpeed: jetSpeedBase * 0.98,
                radiusMin: 0.0068,
                radiusMax: 0.0115,
                isArterial: true,
                decalChance: 0.92,
                poolVolumeMl: 2.8,
              });
            }
          }

          // Fine aerosol mist puffs on strong systolic peaks / stump spurts
          if (drive.systolicWave > 0.58 || surgeFrac > 0.25) {
            em.mistAccum += safeDt * (em.kind === 'stump_arterial' ? 14 : 7.5) * effectivePower * this.volumeMultiplier;
            const mCount = Math.min(3, Math.floor(em.mistAccum));
            if (mCount > 0) {
              em.mistAccum -= mCount;
              this.particles.spawnMistBurst(this.scratchWorldPos, this.scratchWorldDir, mCount, {
                spreadRad: 0.42,
                minSpeed: 1.1,
                maxSpeed: 2.6,
                startSize: 0.06,
                endSize: 0.34,
                lifetimeMin: 0.32,
                lifetimeMax: 0.72,
                alpha: 0.34,
                isArterial: true,
              });
            }
          }
        } else {
          // Low BP / exsanguinated transition: arterial wound transitions smoothly to slow dark venous dripping
          em.emitAccum += safeDt * 4.5 * ageFade * this.volumeMultiplier;
          if (em.emitAccum >= 1) {
            em.emitAccum -= 1;
            this.particles.spawnFluidCone(this.scratchWorldPos, this.scratchDown, 1, {
              layer: 'heavy',
              spreadRad: 0.18,
              minSpeed: 0.08,
              maxSpeed: 0.28,
              radiusMin: 0.0065,
              radiusMax: 0.0105,
              isArterial: false,
              decalChance: 0.85,
              poolVolumeMl: 2.2,
            });
          }
        }
      } else {
        // Venous oozing & heavy downward gravity drips (darker, slower, viscous)
        const oozeRate =
          (em.kind === 'stab_wound' ? 7.5 : 6.0) *
          em.pressureScale *
          tamponadeMult *
          surgeBoost *
          Math.max(0.2, drive.volumeFactor) *
          ageFade *
          this.volumeMultiplier;

        em.emitAccum += safeDt * oozeRate;
        const dropCount = Math.min(4, Math.floor(em.emitAccum));
        if (dropCount > 0) {
          em.emitAccum -= dropCount;
          this.scratchWorldDir.set(
            this.scratchWorldDir.x * 0.25,
            -0.85,
            this.scratchWorldDir.z * 0.25
          );
          this.scratchWorldDir.normalize();

          this.particles.spawnFluidCone(this.scratchWorldPos, this.scratchWorldDir, dropCount, {
            layer: 'heavy',
            spreadRad: 0.26,
            minSpeed: 0.14 + surgeFrac * 0.75,
            maxSpeed: 0.42 + surgeFrac * 1.15,
            radiusMin: 0.0062,
            radiusMax: 0.0112,
            isArterial: false,
            decalChance: 0.88,
            poolVolumeMl: 2.5,
          });
        }
      }

      // Continuous subtle floor pool feeding right beneath active heavy wounds/stumps
      em.poolFeedAccum += safeDt * (em.kind === 'stump_arterial' ? 18 : 6.5) * ageFade;
      if (em.poolFeedAccum >= 2.5) {
        const vol = em.poolFeedAccum;
        em.poolFeedAccum = 0;
        this.pools.addFloorBloodVolume(this.scratchWorldPos.x, this.scratchWorldPos.z, vol);
      }
    }

    // Live weapon blood dripping & motion cast-off from blood-coated katana / knife
    this.updateWeaponBladeEmitter(safeDt, weaponState);
  }

  private updateWeaponBladeEmitter(dt: number, state: WeaponBladeEmissionState | null): void {
    if (!state || !state.active || state.intensity01 <= 0.05 || state.coatLengthWorld <= 0.02) {
      this.hasPrevBladeTip = false;
      this.bladeDripAccum = 0;
      return;
    }

    if (this.hasPrevBladeTip) {
      this.scratchBladeVel
        .copyFrom(state.tipWorld)
        .subtractInPlace(this.prevBladeTip)
        .scaleInPlace(1 / Math.max(0.004, dt));
    } else {
      this.scratchBladeVel.set(0, 0, 0);
    }
    this.prevBladeTip.copyFrom(state.tipWorld);
    this.hasPrevBladeTip = true;

    const bladeSpeed = this.scratchBladeVel.length();

    // 1. High-speed swing cast-off droplets flung right off the blood-coated edge!
    if (state.isSwinging && bladeSpeed > 1.6) {
      const flingRate = Math.min(45, bladeSpeed * 6.5) * state.intensity01 * this.volumeMultiplier;
      this.bladeDripAccum += dt * flingRate;
      const count = Math.min(6, Math.floor(this.bladeDripAccum));
      if (count > 0) {
        this.bladeDripAccum -= count;
        const along = Math.random() * Math.min(0.45, state.coatLengthWorld);
        this.scratchBladePos.set(
          state.tipWorld.x - state.forwardWorld.x * along,
          state.tipWorld.y - state.forwardWorld.y * along,
          state.tipWorld.z - state.forwardWorld.z * along
        );
        const dir = this.scratchBladeVel.clone().normalize();
        const cappedSpeed = Math.min(6.2, Math.max(2.0, bladeSpeed * 0.65));
        this.particles.spawnFluidCone(this.scratchBladePos, dir, count, {
          layer: 'streak',
          spreadRad: 0.28,
          minSpeed: cappedSpeed * 0.7,
          maxSpeed: cappedSpeed * 1.25,
          radiusMin: 0.004,
          radiusMax: 0.0072,
          isArterial: true,
          decalChance: 0.72,
          poolVolumeMl: 1.1,
        });
      }
      return;
    }

    // 2. Idle / slow blood-coated blade: periodic heavy dark-crimson gravity drops dripping off the steel!
    const dripRate = (1.6 + state.intensity01 * 2.4) * this.volumeMultiplier;
    this.bladeDripAccum += dt * dripRate;
    if (this.bladeDripAccum >= 1.0) {
      this.bladeDripAccum -= 1.0;
      const along = Math.random() * Math.min(0.28, state.coatLengthWorld * 0.7);
      this.scratchBladePos.set(
        state.tipWorld.x - state.forwardWorld.x * along,
        state.tipWorld.y - state.forwardWorld.y * along,
        state.tipWorld.z - state.forwardWorld.z * along
      );
      if (this.scratchBladePos.y > 0.08) {
        this.particles.spawnFluidCone(this.scratchBladePos, this.scratchDown, 1, {
          layer: 'heavy',
          spreadRad: 0.06,
          minSpeed: 0.05,
          maxSpeed: 0.16,
          radiusMin: 0.0058,
          radiusMax: 0.0092,
          isArterial: false,
          decalChance: 0.92,
          poolVolumeMl: 1.8,
        });
      }
    }
  }

  getActiveEmitterCount(): number {
    return this.emitters.length;
  }

  clear(): void {
    this.emitters.length = 0;
    this.bladeDripAccum = 0;
    this.hasPrevBladeTip = false;
  }
}
