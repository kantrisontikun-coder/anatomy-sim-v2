import {
  AbstractMesh,
  Color3,
  Color4,
  Matrix,
  Mesh,
  MeshBuilder,
  ParticleSystem,
  PBRMaterial,
  PointLight,
  Quaternion,
  StandardMaterial,
  Vector3,
} from '@babylonjs/core';
import {
  createBuildingFacadeTextures,
  createNeonBillboardTexture,
  createSidewalkTextures,
  createSoftParticleTexture,
  createWetAsphaltTextures,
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

export function buildNeonCityPreset(ctx: EnvironmentPresetContext): EnvironmentPresetInstance {
  const { scene, rootNode } = ctx;
  const texSize = ctx.quality === 'high' ? 512 : 256;

  const asphaltTex = createWetAsphaltTextures(scene, texSize);
  asphaltTex.albedo.uScale = 7;
  asphaltTex.albedo.vScale = 9;
  asphaltTex.normal.uScale = 7;
  asphaltTex.normal.vScale = 9;
  asphaltTex.metallicRoughness.uScale = 7;
  asphaltTex.metallicRoughness.vScale = 9;

  const sidewalkTex = createSidewalkTextures(scene, 256);
  sidewalkTex.albedo.uScale = 2.5;
  sidewalkTex.albedo.vScale = 14;
  sidewalkTex.normal.uScale = 2.5;
  sidewalkTex.normal.vScale = 14;
  sidewalkTex.metallicRoughness.uScale = 2.5;
  sidewalkTex.metallicRoughness.vScale = 14;

  const facadeTex0 = createBuildingFacadeTextures(scene, 0, 256);
  facadeTex0.albedo.uScale = 2;
  facadeTex0.albedo.vScale = 3;
  facadeTex0.normal.uScale = 2;
  facadeTex0.normal.vScale = 3;
  facadeTex0.metallicRoughness.uScale = 2;
  facadeTex0.metallicRoughness.vScale = 3;
  if (facadeTex0.emissive) {
    facadeTex0.emissive.uScale = 2;
    facadeTex0.emissive.vScale = 3;
  }

  const facadeTex1 = createBuildingFacadeTextures(scene, 1, 256);
  facadeTex1.albedo.uScale = 2;
  facadeTex1.albedo.vScale = 4;
  facadeTex1.normal.uScale = 2;
  facadeTex1.normal.vScale = 4;
  facadeTex1.metallicRoughness.uScale = 2;
  facadeTex1.metallicRoughness.vScale = 4;
  if (facadeTex1.emissive) {
    facadeTex1.emissive.uScale = 2;
    facadeTex1.emissive.vScale = 4;
  }

  const signTextures = [0, 1, 2, 3].map((v) => createNeonBillboardTexture(scene, v));
  const rainTex = createSoftParticleTexture(scene, 'env_neon_rain_tex', true);

  // 1. Rain-slicked wet asphalt street locked strictly at Y = 0
  const road = MeshBuilder.CreateGround(
    'env_neon_road',
    { width: 34, height: 48, subdivisions: 2 },
    scene
  );
  road.parent = rootNode;
  road.position.y = 0;
  road.isPickable = false;
  road.receiveShadows = true;

  const roadMat = new PBRMaterial('env_neon_road_mat', scene);
  roadMat.albedoTexture = asphaltTex.albedo;
  roadMat.bumpTexture = asphaltTex.normal;
  roadMat.bumpTexture.level = 0.75;
  roadMat.metallicTexture = asphaltTex.metallicRoughness;
  roadMat.useAmbientOcclusionFromMetallicTextureRed = true;
  roadMat.useRoughnessFromMetallicTextureGreen = true;
  roadMat.useMetallnessFromMetallicTextureBlue = true;
  roadMat.useRoughnessFromMetallicTextureAlpha = false;
  roadMat.metallic = 1.0;
  roadMat.roughness = 1.0;
  roadMat.clearCoat.isEnabled = true;
  roadMat.clearCoat.intensity = 0.45;
  roadMat.clearCoat.roughness = 0.14;
  roadMat.clearCoat.indexOfRefraction = 1.333;
  roadMat.environmentIntensity = 1.38;
  road.material = roadMat;

  // Subtle dashed wet lane markings flush on Y = 0.002
  const stripeMat = new PBRMaterial('env_neon_stripe_mat', scene);
  stripeMat.albedoColor = new Color3(0.45, 0.42, 0.30);
  stripeMat.metallic = 0.0;
  stripeMat.roughness = 0.35;

  const stripeMaster = MeshBuilder.CreateBox(
    'env_neon_lane_stripe',
    { width: 0.14, height: 0.003, depth: 1.85 },
    scene
  );
  stripeMaster.parent = rootNode;
  stripeMaster.isPickable = false;
  stripeMaster.receiveShadows = true;
  stripeMaster.material = stripeMat;

  const stripeMatsArr = new Float32Array(12 * 16);
  for (let i = 0; i < 12; i++) {
    const z = -20 + i * 3.7;
    Matrix.Translation(0, 0.002, z).copyToArray(stripeMatsArr, i * 16);
  }
  stripeMaster.thinInstanceSetBuffer('matrix', stripeMatsArr, 16, true);
  stripeMaster.alwaysSelectAsActiveMesh = true;

  // 2. Flanking wet concrete sidewalks outside central 10.4m street clearing
  const sidewalkMat = new PBRMaterial('env_neon_sidewalk_mat', scene);
  sidewalkMat.albedoTexture = sidewalkTex.albedo;
  sidewalkMat.bumpTexture = sidewalkTex.normal;
  sidewalkMat.bumpTexture.level = 0.72;
  sidewalkMat.metallicTexture = sidewalkTex.metallicRoughness;
  sidewalkMat.useAmbientOcclusionFromMetallicTextureRed = true;
  sidewalkMat.useRoughnessFromMetallicTextureGreen = true;
  sidewalkMat.useMetallnessFromMetallicTextureBlue = true;
  sidewalkMat.useRoughnessFromMetallicTextureAlpha = false;
  sidewalkMat.metallic = 1.0;
  sidewalkMat.roughness = 1.0;
  sidewalkMat.environmentIntensity = 0.95;

  const leftSidewalk = MeshBuilder.CreateBox(
    'env_neon_sidewalk_left',
    { width: 6.5, height: 0.14, depth: 48 },
    scene
  );
  leftSidewalk.parent = rootNode;
  leftSidewalk.position = new Vector3(-8.5, 0.07, 0);
  leftSidewalk.isPickable = false;
  leftSidewalk.receiveShadows = true;
  leftSidewalk.material = sidewalkMat;

  const rightSidewalk = MeshBuilder.CreateBox(
    'env_neon_sidewalk_right',
    { width: 6.5, height: 0.14, depth: 48 },
    scene
  );
  rightSidewalk.parent = rootNode;
  rightSidewalk.position = new Vector3(8.5, 0.07, 0);
  rightSidewalk.isPickable = false;
  rightSidewalk.receiveShadows = true;
  rightSidewalk.material = sidewalkMat;

  // 3. ThinInstance Urban High-Rise Buildings (2 facade variants)
  const buildingMaster0 = MeshBuilder.CreateBox('env_neon_bldg_master_0', { size: 1 }, scene);
  buildingMaster0.bakeTransformIntoVertices(Matrix.Translation(0, 0.5, 0));
  buildingMaster0.parent = rootNode;
  buildingMaster0.isPickable = false;
  buildingMaster0.receiveShadows = true;

  const buildingMat0 = new PBRMaterial('env_neon_bldg_mat_0', scene);
  buildingMat0.albedoTexture = facadeTex0.albedo;
  buildingMat0.bumpTexture = facadeTex0.normal;
  buildingMat0.bumpTexture.level = 0.65;
  buildingMat0.metallicTexture = facadeTex0.metallicRoughness;
  buildingMat0.useAmbientOcclusionFromMetallicTextureRed = true;
  buildingMat0.useRoughnessFromMetallicTextureGreen = true;
  buildingMat0.useMetallnessFromMetallicTextureBlue = true;
  buildingMat0.useRoughnessFromMetallicTextureAlpha = false;
  buildingMat0.emissiveTexture = facadeTex0.emissive ?? null;
  buildingMat0.emissiveColor = new Color3(0.9, 0.9, 0.95);
  buildingMat0.metallic = 1.0;
  buildingMat0.roughness = 1.0;
  buildingMaster0.material = buildingMat0;

  const buildingMaster1 = MeshBuilder.CreateBox('env_neon_bldg_master_1', { size: 1 }, scene);
  buildingMaster1.bakeTransformIntoVertices(Matrix.Translation(0, 0.5, 0));
  buildingMaster1.parent = rootNode;
  buildingMaster1.isPickable = false;
  buildingMaster1.receiveShadows = true;

  const buildingMat1 = new PBRMaterial('env_neon_bldg_mat_1', scene);
  buildingMat1.albedoTexture = facadeTex1.albedo;
  buildingMat1.bumpTexture = facadeTex1.normal;
  buildingMat1.bumpTexture.level = 0.65;
  buildingMat1.metallicTexture = facadeTex1.metallicRoughness;
  buildingMat1.useAmbientOcclusionFromMetallicTextureRed = true;
  buildingMat1.useRoughnessFromMetallicTextureGreen = true;
  buildingMat1.useMetallnessFromMetallicTextureBlue = true;
  buildingMat1.useRoughnessFromMetallicTextureAlpha = false;
  buildingMat1.emissiveTexture = facadeTex1.emissive ?? null;
  buildingMat1.emissiveColor = new Color3(0.9, 0.9, 0.95);
  buildingMat1.metallic = 1.0;
  buildingMat1.roughness = 1.0;
  buildingMaster1.material = buildingMat1;

  const populateBuildings = (): void => {
    const rng = seededRand(880142);
    const mats0: Matrix[] = [];
    const mats1: Matrix[] = [];

    // Flanking street-canyon blocks on Left (-X) and Right (+X)
    for (let side = -1; side <= 1; side += 2) {
      let zCursor = -20;
      let idx = 0;
      while (zCursor < 19) {
        const w = 4.2 + rng() * 2.6;
        const d = 3.8 + rng() * 2.6;
        const h = 8.5 + rng() * 11.5;
        const x = side * (7.2 + w * 0.5 + rng() * 0.8);
        const m = Matrix.Compose(
          new Vector3(w, h, d),
          Quaternion.Identity(),
          new Vector3(x, 0, zCursor + d * 0.5)
        );
        if ((idx + (side > 0 ? 1 : 0)) % 2 === 0) mats0.push(m);
        else mats1.push(m);
        zCursor += d + 0.55 + rng() * 0.65;
        idx++;
      }
    }

    // Distant end-of-boulevard skyline towers (back and front horizon)
    const horizonSpecs: Array<[number, number, number, number, number]> = [
      [-6.5, -23.5, 4.6, 17.5, 4.4],
      [-1.5, -24.5, 4.2, 21.0, 4.2],
      [3.8, -23.8, 4.8, 16.0, 4.4],
      [8.8, -22.8, 4.4, 14.0, 4.0],
      [-4.2, 23.2, 4.8, 15.0, 4.2],
      [2.6, 23.6, 5.0, 18.0, 4.4],
    ];
    horizonSpecs.forEach(([x, z, w, h, d], i) => {
      const m = Matrix.Compose(
        new Vector3(w, h, d),
        Quaternion.Identity(),
        new Vector3(x, 0, z)
      );
      if (i % 2 === 0) mats0.push(m);
      else mats1.push(m);
    });

    const buf0 = new Float32Array(mats0.length * 16);
    mats0.forEach((m, i) => m.copyToArray(buf0, i * 16));
    buildingMaster0.thinInstanceSetBuffer('matrix', buf0, 16, true);
    buildingMaster0.alwaysSelectAsActiveMesh = true;

    const buf1 = new Float32Array(mats1.length * 16);
    mats1.forEach((m, i) => m.copyToArray(buf1, i * 16));
    buildingMaster1.thinInstanceSetBuffer('matrix', buf1, 16, true);
    buildingMaster1.alwaysSelectAsActiveMesh = true;
  };
  populateBuildings();

  // 4. Procedural Emissive Neon Billboards (unlit StandardMaterial -> reflected into IBL probe!)
  const billboardMeshes: Mesh[] = [];
  const billboardMats: StandardMaterial[] = signTextures.map((tex, i) => {
    const mat = new StandardMaterial(`env_neon_sign_mat_${i}`, scene);
    mat.disableLighting = true;
    mat.emissiveTexture = tex;
    mat.emissiveColor = new Color3(1.15, 1.15, 1.15);
    mat.backFaceCulling = false;
    return mat;
  });

  const billboardSpecs: Array<{
    pos: Vector3;
    rotY: number;
    w: number;
    h: number;
    variant: number;
  }> = [
    { pos: new Vector3(-6.4, 3.6, -4.5), rotY: Math.PI * 0.5, w: 1.55, h: 3.1, variant: 0 },
    { pos: new Vector3(6.4, 4.0, -3.2), rotY: -Math.PI * 0.5, w: 1.65, h: 3.2, variant: 1 },
    { pos: new Vector3(-6.4, 5.2, -10.8), rotY: Math.PI * 0.5, w: 1.8, h: 3.6, variant: 2 },
    { pos: new Vector3(6.4, 3.4, -9.6), rotY: -Math.PI * 0.5, w: 1.55, h: 3.1, variant: 3 },
    { pos: new Vector3(-6.4, 3.8, 3.8), rotY: Math.PI * 0.5, w: 1.5, h: 3.0, variant: 1 },
    { pos: new Vector3(6.4, 4.4, 5.2), rotY: -Math.PI * 0.5, w: 1.6, h: 3.2, variant: 0 },
    { pos: new Vector3(-6.3, 6.2, -15.5), rotY: Math.PI * 0.35, w: 2.1, h: 4.1, variant: 3 },
    { pos: new Vector3(6.3, 5.8, -16.2), rotY: -Math.PI * 0.35, w: 2.0, h: 3.9, variant: 2 },
    { pos: new Vector3(-1.4, 7.6, -21.8), rotY: 0, w: 3.0, h: 5.2, variant: 0 },
    { pos: new Vector3(3.6, 6.4, -21.2), rotY: 0, w: 2.4, h: 4.4, variant: 1 },
  ];

  billboardSpecs.forEach((spec, idx) => {
    const plane = MeshBuilder.CreatePlane(
      `env_neon_billboard_${idx}`,
      { width: spec.w, height: spec.h },
      scene
    );
    plane.parent = rootNode;
    plane.position.copyFrom(spec.pos);
    plane.rotation.y = spec.rotY;
    plane.isPickable = false;
    plane.material = billboardMats[spec.variant % billboardMats.length];
    billboardMeshes.push(plane);
  });

  // 5. Minimalist Urban Streetlamp Poles & Glowing Lamp Heads
  const poleMat = new PBRMaterial('env_neon_pole_mat', scene);
  poleMat.albedoColor = new Color3(0.08, 0.09, 0.11);
  poleMat.metallic = 0.78;
  poleMat.roughness = 0.38;

  const lampBulbMat = new StandardMaterial('env_neon_lamp_bulb_mat', scene);
  lampBulbMat.disableLighting = true;
  lampBulbMat.emissiveColor = new Color3(1.25, 0.85, 0.48);

  const lampPositions: Array<[number, number]> = [
    [-5.35, -5.5],
    [5.35, -5.5],
    [-5.35, 5.5],
    [5.35, 5.5],
  ];
  const lampMeshes: Mesh[] = [];
  lampPositions.forEach(([lx, lz], i) => {
    const pole = MeshBuilder.CreateCylinder(
      `env_neon_pole_${i}`,
      { height: 5.2, diameterTop: 0.07, diameterBottom: 0.12, tessellation: 8 },
      scene
    );
    pole.parent = rootNode;
    pole.position = new Vector3(lx, 2.6, lz);
    pole.isPickable = false;
    pole.material = poleMat;
    lampMeshes.push(pole);

    const bulb = MeshBuilder.CreateBox(
      `env_neon_lamp_head_${i}`,
      { width: 0.55, height: 0.08, depth: 0.22 },
      scene
    );
    bulb.parent = rootNode;
    bulb.position = new Vector3(lx + (lx < 0 ? 0.32 : -0.32), 5.18, lz);
    bulb.isPickable = false;
    bulb.material = lampBulbMat;
    lampMeshes.push(bulb);
  });

  // 6. Colored Dusk/Night Neon Rim & Streetlamp Accent PointLights
  const magentaAccent = new PointLight('env_neon_accent_magenta', new Vector3(-4.2, 2.7, -1.8), scene);
  magentaAccent.parent = rootNode;
  magentaAccent.diffuse = new Color3(1.0, 0.18, 0.58);
  magentaAccent.specular = new Color3(1.0, 0.35, 0.72);
  magentaAccent.range = 15;
  magentaAccent.intensity = 0;

  const cyanAccent = new PointLight('env_neon_accent_cyan', new Vector3(4.3, 2.5, 1.5), scene);
  cyanAccent.parent = rootNode;
  cyanAccent.diffuse = new Color3(0.08, 0.88, 1.0);
  cyanAccent.specular = new Color3(0.35, 0.96, 1.0);
  cyanAccent.range = 15;
  cyanAccent.intensity = 0;

  const streetLampLight = new PointLight('env_neon_streetlamp', new Vector3(-3.8, 4.9, -4.8), scene);
  streetLampLight.parent = rootNode;
  streetLampLight.diffuse = new Color3(1.0, 0.72, 0.38);
  streetLampLight.specular = new Color3(1.0, 0.82, 0.55);
  streetLampLight.range = 16;
  streetLampLight.intensity = 0;

  // 7. Subtle Cinematic Rain Streaks (High Realism ONLY)
  const rainSystem = new ParticleSystem('env_neon_rain', 360, scene);
  rainSystem.particleTexture = rainTex;
  rainSystem.emitter = new Vector3(0, 7.2, 0);
  rainSystem.minEmitBox = new Vector3(-7.0, 0, -7.0);
  rainSystem.maxEmitBox = new Vector3(7.0, 1.2, 7.0);
  rainSystem.color1 = new Color4(0.70, 0.86, 1.0, 0.24);
  rainSystem.color2 = new Color4(0.86, 0.74, 1.0, 0.18);
  rainSystem.colorDead = new Color4(0.7, 0.86, 1.0, 0.0);
  rainSystem.minSize = 0.14;
  rainSystem.maxSize = 0.24;
  rainSystem.minScaleX = 0.08;
  rainSystem.maxScaleX = 0.12;
  rainSystem.minScaleY = 1.6;
  rainSystem.maxScaleY = 2.6;
  rainSystem.minLifeTime = 0.55;
  rainSystem.maxLifeTime = 0.9;
  rainSystem.direction1 = new Vector3(-0.35, -11.5, -0.2);
  rainSystem.direction2 = new Vector3(-0.15, -13.5, 0.2);
  rainSystem.minEmitPower = 1.0;
  rainSystem.maxEmitPower = 1.15;
  rainSystem.blendMode = ParticleSystem.BLENDMODE_ADD;
  rainSystem.billboardMode = ParticleSystem.BILLBOARDMODE_Y;
  rainSystem.emitRate = ctx.quality === 'high' ? 190 : 0;
  if (ctx.quality === 'high') {
    rainSystem.start();
  }

  let currentQuality: EnvironmentQualityMode = ctx.quality;

  return {
    id: 'neon_city',
    probeRenderMeshes: (): readonly AbstractMesh[] => [...billboardMeshes],
    update(
      _dt: number,
      elapsedSec: number,
      lighting: TimeOfDayLighting,
      quality: EnvironmentQualityMode,
      dimMultiplier: number
    ): void {
      // Smoothly ramp neon accents, billboards, and skyscraper windows at dusk & night
      const duskRamp = Math.min(1, lighting.nightFactor * 1.15 + lighting.goldenFactor * 0.42);
      const subtleFlicker = 0.94 + 0.06 * Math.sin(elapsedSec * 7.3) * Math.sin(elapsedSec * 19.1);

      const signGain = (0.35 + duskRamp * 1.08) * dimMultiplier;
      billboardMats.forEach((mat, i) => {
        const flick = i === 0 ? subtleFlicker : 1.0;
        mat.emissiveColor = new Color3(signGain * flick, signGain * flick, signGain * flick);
      });

      const winGain = (0.08 + duskRamp * 0.92) * dimMultiplier;
      buildingMat0.emissiveColor = new Color3(winGain, winGain, winGain);
      buildingMat1.emissiveColor = new Color3(winGain, winGain, winGain);

      const bulbGain = (0.15 + duskRamp * 1.15) * dimMultiplier;
      lampBulbMat.emissiveColor = new Color3(1.15 * bulbGain, 0.80 * bulbGain, 0.44 * bulbGain);

      // Colored rim/accent lights fade in automatically at dusk/night
      magentaAccent.intensity = duskRamp * 1.85 * subtleFlicker * dimMultiplier;
      cyanAccent.intensity = duskRamp * 1.95 * dimMultiplier;
      streetLampLight.intensity = duskRamp * 1.35 * dimMultiplier;

      const c = new Color3(dimMultiplier, dimMultiplier, dimMultiplier);
      roadMat.albedoColor = c;
      roadMat.environmentIntensity = (1.15 + duskRamp * 0.45) * dimMultiplier;
      sidewalkMat.albedoColor = c;
      buildingMat0.albedoColor = c;
      buildingMat1.albedoColor = c;

      // Subtle rain streaks ONLY on High Realism and suppressed while X-Ray is active
      if (quality === 'high' && dimMultiplier > 0.72) {
        if (!rainSystem.isStarted()) rainSystem.start();
        rainSystem.emitRate = 185;
      } else {
        rainSystem.emitRate = 0;
      }
    },
    setQuality(quality: EnvironmentQualityMode): void {
      currentQuality = quality;
      if (currentQuality === 'performance') {
        rainSystem.emitRate = 0;
        rainSystem.stop();
      } else if (!rainSystem.isStarted()) {
        rainSystem.emitRate = 185;
        rainSystem.start();
      }
    },
    dispose(): void {
      rainSystem.stop();
      rainSystem.dispose(false);
      magentaAccent.dispose();
      cyanAccent.dispose();
      streetLampLight.dispose();
      road.dispose(false, false);
      stripeMaster.dispose(false, false);
      leftSidewalk.dispose(false, false);
      rightSidewalk.dispose(false, false);
      buildingMaster0.dispose(false, false);
      buildingMaster1.dispose(false, false);
      for (const m of billboardMeshes) m.dispose(false, false);
      for (const m of lampMeshes) m.dispose(false, false);
      roadMat.dispose(true, true);
      stripeMat.dispose(true, true);
      sidewalkMat.dispose(true, true);
      buildingMat0.dispose(true, true);
      buildingMat1.dispose(true, true);
      poleMat.dispose(true, true);
      lampBulbMat.dispose(true, true);
      for (const mat of billboardMats) mat.dispose(true, true);
      asphaltTex.dispose();
      sidewalkTex.dispose();
      facadeTex0.dispose();
      facadeTex1.dispose();
      for (const t of signTextures) t.dispose();
      rainTex.dispose();
    },
  };
}
