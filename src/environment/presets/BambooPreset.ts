import {
  Color3,
  Color4,
  Matrix,
  Mesh,
  MeshBuilder,
  ParticleSystem,
  PBRMaterial,
  Quaternion,
  Vector3,
  VertexBuffer,
} from '@babylonjs/core';
import {
  createBambooCulmTextures,
  createBambooLeafTexture,
  createForestFloorTextures,
  createSoftParticleTexture,
} from '../ProceduralTextures';
import type {
  EnvironmentPresetContext,
  EnvironmentPresetInstance,
  EnvironmentQualityMode,
  TimeOfDayLighting,
} from '../types';

function seededRand(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function createSegmentedBambooBaseMesh(scene: EnvironmentPresetContext['scene']): Mesh {
  // Base unit stalk: height = 10m (centered at y = 5 so bottom sits cleanly at Y = 0), diameter ~0.16m
  const stalk = MeshBuilder.CreateCylinder(
    'env_bamboo_stalk_master',
    {
      height: 10,
      diameterTop: 0.105,
      diameterBottom: 0.175,
      tessellation: 10,
      subdivisions: 24,
    },
    scene
  );
  // Shift geometry so local origin sits at ground level Y = 0
  stalk.bakeTransformIntoVertices(Matrix.Translation(0, 5, 0));

  // Add subtle physical bamboo nodal rings along the height
  const pos = stalk.getVerticesData(VertexBuffer.PositionKind);
  if (pos) {
    const segments = 12;
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i];
      const y = pos[i + 1];
      const z = pos[i + 2];
      const phase = ((y / 10) * segments) % 1;
      const distToNode = Math.min(phase, 1 - phase);
      const bulge = 1.0 + Math.exp(-Math.pow(distToNode / 0.08, 2)) * 0.11;
      pos[i] = x * bulge;
      pos[i + 2] = z * bulge;
    }
    stalk.updateVerticesData(VertexBuffer.PositionKind, pos);
    stalk.createNormals(false);
  }

  stalk.isPickable = false;
  return stalk;
}

function createFoliageClusterMaster(scene: EnvironmentPresetContext['scene']): Mesh {
  const p1 = MeshBuilder.CreatePlane('env_bamboo_leaf_p1', { width: 1.55, height: 1.55 }, scene);
  const p2 = MeshBuilder.CreatePlane('env_bamboo_leaf_p2', { width: 1.55, height: 1.55 }, scene);
  p2.rotation.y = Math.PI * 0.42;
  p2.rotation.x = 0.22;
  p1.rotation.z = 0.14;

  const merged = Mesh.MergeMeshes([p1, p2], true, true, undefined, false, false);
  const master = merged ?? p1;
  master.name = 'env_bamboo_foliage_master';
  master.isPickable = false;
  return master;
}

export function buildBambooPreset(ctx: EnvironmentPresetContext): EnvironmentPresetInstance {
  const { scene, rootNode } = ctx;
  const texSize = ctx.quality === 'high' ? 512 : 256;

  const floorTex = createForestFloorTextures(scene, texSize);
  floorTex.albedo.uScale = 10;
  floorTex.albedo.vScale = 10;
  floorTex.normal.uScale = 10;
  floorTex.normal.vScale = 10;
  floorTex.metallicRoughness.uScale = 10;
  floorTex.metallicRoughness.vScale = 10;

  const culmTex = createBambooCulmTextures(scene, 256);
  culmTex.albedo.uScale = 1;
  culmTex.albedo.vScale = 2.4;
  culmTex.normal.uScale = 1;
  culmTex.normal.vScale = 2.4;
  culmTex.metallicRoughness.uScale = 1;
  culmTex.metallicRoughness.vScale = 2.4;

  const leafTex = createBambooLeafTexture(scene, 256);
  const particleTex = createSoftParticleTexture(scene, 'env_bamboo_particle_tex', false);

  // 1. Walkable moss & fallen-leaf forest floor locked strictly at Y = 0
  const floor = MeshBuilder.CreateDisc(
    'env_bamboo_floor',
    { radius: 26, tessellation: 48 },
    scene
  );
  floor.parent = rootNode;
  floor.rotation.x = Math.PI / 2;
  floor.position.y = 0;
  floor.isPickable = false;
  floor.receiveShadows = true;

  const floorMat = new PBRMaterial('env_bamboo_floor_mat', scene);
  floorMat.albedoTexture = floorTex.albedo;
  floorMat.bumpTexture = floorTex.normal;
  floorMat.bumpTexture.level = 0.82;
  floorMat.metallicTexture = floorTex.metallicRoughness;
  floorMat.useAmbientOcclusionFromMetallicTextureRed = true;
  floorMat.useRoughnessFromMetallicTextureGreen = true;
  floorMat.useMetallnessFromMetallicTextureBlue = true;
  floorMat.useRoughnessFromMetallicTextureAlpha = false;
  floorMat.metallic = 1.0;
  floorMat.roughness = 1.0;
  floorMat.environmentIntensity = 0.62;
  floor.material = floorMat;

  // 2. Segmented Bamboo Stalks via ThinInstance (165 stalks High / 115 Performance)
  const stalkMaster = createSegmentedBambooBaseMesh(scene);
  stalkMaster.parent = rootNode;
  stalkMaster.receiveShadows = true;

  const stalkMat = new PBRMaterial('env_bamboo_stalk_mat', scene);
  stalkMat.albedoTexture = culmTex.albedo;
  stalkMat.bumpTexture = culmTex.normal;
  stalkMat.bumpTexture.level = 0.85;
  stalkMat.metallicTexture = culmTex.metallicRoughness;
  stalkMat.useAmbientOcclusionFromMetallicTextureRed = true;
  stalkMat.useRoughnessFromMetallicTextureGreen = true;
  stalkMat.useMetallnessFromMetallicTextureBlue = true;
  stalkMat.useRoughnessFromMetallicTextureAlpha = false;
  stalkMat.metallic = 1.0;
  stalkMat.roughness = 1.0;
  stalkMat.environmentIntensity = 0.72;
  stalkMaster.material = stalkMat;

  // 3. Bamboo Foliage Canopy Clusters via ThinInstance
  const leafMaster = createFoliageClusterMaster(scene);
  leafMaster.parent = rootNode;

  const leafMat = new PBRMaterial('env_bamboo_leaf_mat', scene);
  leafMat.albedoTexture = leafTex;
  leafMat.useAlphaFromAlbedoTexture = true;
  leafMat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHATEST;
  leafMat.alphaCutOff = 0.36;
  leafMat.backFaceCulling = false;
  leafMat.metallic = 0.0;
  leafMat.roughness = 0.62;
  leafMat.environmentIntensity = 0.68;
  leafMaster.material = leafMat;

  const populateThinInstances = (quality: EnvironmentQualityMode): void => {
    const stalkCount = quality === 'high' ? 168 : 112;
    const rng = seededRand(202604);
    const stalkMatrices = new Float32Array(stalkCount * 16);
    const foliageList: Matrix[] = [];

    // Generate organic clusters outside the central combat clearance radius (r >= 4.2m)
    const clusterCenters: Array<{ x: number; z: number }> = [];
    for (let c = 0; c < 22; c++) {
      const ang = (c / 22) * Math.PI * 2 + (rng() - 0.5) * 0.28;
      const dist = 4.6 + Math.pow(rng(), 0.72) * 14.5;
      clusterCenters.push({ x: Math.cos(ang) * dist, z: Math.sin(ang) * dist });
    }

    for (let i = 0; i < stalkCount; i++) {
      const cluster = clusterCenters[i % clusterCenters.length];
      let px = cluster.x + (rng() - 0.5) * 3.1;
      let pz = cluster.z + (rng() - 0.5) * 3.1;
      const r = Math.hypot(px, pz);
      if (r < 4.25) {
        const push = 4.35 / Math.max(0.01, r);
        px *= push;
        pz *= push;
      }

      const scaleXZ = 0.68 + rng() * 0.68;
      const scaleY = 0.72 + rng() * 0.66; // 7.2m .. 13.8m tall
      const leanX = (rng() - 0.5) * 0.14;
      const leanZ = (rng() - 0.5) * 0.14;
      const yaw = rng() * Math.PI * 2;

      const mat = Matrix.Compose(
        new Vector3(scaleXZ, scaleY, scaleXZ),
        Quaternion.FromEulerAngles(leanX, yaw, leanZ),
        new Vector3(px, -0.04, pz)
      );
      mat.copyToArray(stalkMatrices, i * 16);

      // Attach 1-2 leafy foliage clusters along mid-to-upper canopy of each stalk
      const clustersOnStalk = quality === 'high' ? 2 : 1;
      for (let f = 0; f < clustersOnStalk; f++) {
        const fy = (3.2 + f * 2.4 + rng() * 2.2) * scaleY;
        const fOffset = 0.35 + rng() * 0.45;
        const fAng = rng() * Math.PI * 2;
        const fScale = 0.85 + rng() * 0.85;
        foliageList.push(
          Matrix.Compose(
            new Vector3(fScale, fScale, fScale),
            Quaternion.FromEulerAngles((rng() - 0.5) * 0.5, fAng, (rng() - 0.5) * 0.45),
            new Vector3(px + Math.cos(fAng) * fOffset, fy, pz + Math.sin(fAng) * fOffset)
          )
        );
      }
    }

    stalkMaster.thinInstanceSetBuffer('matrix', stalkMatrices, 16, true);
    stalkMaster.alwaysSelectAsActiveMesh = true;

    const foliageMatrices = new Float32Array(foliageList.length * 16);
    foliageList.forEach((m, idx) => m.copyToArray(foliageMatrices, idx * 16));
    leafMaster.thinInstanceSetBuffer('matrix', foliageMatrices, 16, true);
    leafMaster.alwaysSelectAsActiveMesh = true;
  };

  populateThinInstances(ctx.quality);

  // 4. Atmospheric Particle Systems: Daytime Dust Motes & Nighttime Bioluminescent Fireflies
  const dustSystem = new ParticleSystem('env_bamboo_dust', 120, scene);
  dustSystem.particleTexture = particleTex;
  dustSystem.emitter = new Vector3(0, 2.2, 0);
  dustSystem.minEmitBox = new Vector3(-7.5, -1.6, -7.5);
  dustSystem.maxEmitBox = new Vector3(7.5, 2.6, 7.5);
  dustSystem.color1 = new Color4(1.0, 0.96, 0.82, 0.36);
  dustSystem.color2 = new Color4(0.86, 0.96, 0.78, 0.24);
  dustSystem.colorDead = new Color4(1.0, 0.96, 0.82, 0.0);
  dustSystem.minSize = 0.018;
  dustSystem.maxSize = 0.045;
  dustSystem.minLifeTime = 4.0;
  dustSystem.maxLifeTime = 8.5;
  dustSystem.emitRate = ctx.quality === 'high' ? 18 : 9;
  dustSystem.direction1 = new Vector3(-0.18, -0.08, -0.15);
  dustSystem.direction2 = new Vector3(0.22, 0.14, 0.18);
  dustSystem.minEmitPower = 0.08;
  dustSystem.maxEmitPower = 0.24;
  dustSystem.blendMode = ParticleSystem.BLENDMODE_ADD;
  dustSystem.start();

  const fireflySystem = new ParticleSystem('env_bamboo_fireflies', 100, scene);
  fireflySystem.particleTexture = particleTex;
  fireflySystem.emitter = new Vector3(0, 1.5, 0);
  fireflySystem.minEmitBox = new Vector3(-9.5, -1.1, -9.5);
  fireflySystem.maxEmitBox = new Vector3(9.5, 2.8, 9.5);
  // Bright emissive chartreuse-gold so fireflies trigger selective bloom at night
  fireflySystem.color1 = new Color4(0.88, 1.0, 0.30, 0.95);
  fireflySystem.color2 = new Color4(0.55, 1.0, 0.42, 0.85);
  fireflySystem.colorDead = new Color4(0.4, 0.9, 0.2, 0.0);
  fireflySystem.minSize = 0.032;
  fireflySystem.maxSize = 0.072;
  fireflySystem.minLifeTime = 3.2;
  fireflySystem.maxLifeTime = 6.5;
  fireflySystem.emitRate = 0;
  fireflySystem.direction1 = new Vector3(-0.35, -0.18, -0.35);
  fireflySystem.direction2 = new Vector3(0.35, 0.28, 0.35);
  fireflySystem.minEmitPower = 0.14;
  fireflySystem.maxEmitPower = 0.38;
  fireflySystem.blendMode = ParticleSystem.BLENDMODE_ADD;
  fireflySystem.start();

  return {
    id: 'bamboo',
    update(
      _dt: number,
      elapsedSec: number,
      lighting: TimeOfDayLighting,
      quality: EnvironmentQualityMode,
      dimMultiplier: number
    ): void {
      const qScale = quality === 'high' ? 1.0 : 0.55;
      const xraySuppress = dimMultiplier < 0.7 ? 0.22 : 1.0;

      // Daytime sunlit pollen / dust motes
      dustSystem.emitRate = Math.round(20 * lighting.dayFactor * qScale * xraySuppress);
      const dustAlpha = (0.28 + lighting.goldenFactor * 0.16) * dimMultiplier;
      dustSystem.color1 = new Color4(1.0, 0.94 - lighting.goldenFactor * 0.16, 0.78 - lighting.goldenFactor * 0.24, dustAlpha);

      // Nighttime drifting fireflies
      const nightPop = Math.max(0, (lighting.nightFactor - 0.18) / 0.82);
      const pulse = 0.82 + 0.18 * Math.sin(elapsedSec * 2.4);
      fireflySystem.emitRate = Math.round(16 * nightPop * qScale * xraySuppress);
      fireflySystem.color1 = new Color4(0.92 * pulse, 1.0 * pulse, 0.32, 0.95 * dimMultiplier);
      fireflySystem.color2 = new Color4(0.62 * pulse, 1.0 * pulse, 0.45, 0.82 * dimMultiplier);

      // Dim backdrop materials cleanly when X-Ray is enabled
      const c = new Color3(dimMultiplier, dimMultiplier, dimMultiplier);
      floorMat.albedoColor = c;
      stalkMat.albedoColor = c;
      leafMat.albedoColor = c;
    },
    setQuality(quality: EnvironmentQualityMode): void {
      populateThinInstances(quality);
    },
    dispose(): void {
      dustSystem.stop();
      dustSystem.dispose(false);
      fireflySystem.stop();
      fireflySystem.dispose(false);
      stalkMaster.dispose(false, false);
      leafMaster.dispose(false, false);
      floor.dispose(false, false);
      floorMat.dispose(true, true);
      stalkMat.dispose(true, true);
      leafMat.dispose(true, true);
      floorTex.dispose();
      culmTex.dispose();
      leafTex.dispose();
      particleTex.dispose();
    },
  };
}
