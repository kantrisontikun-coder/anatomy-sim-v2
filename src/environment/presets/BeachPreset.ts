import {
  Color3,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  StandardMaterial,
  Texture,
  Vector3,
  VertexBuffer,
} from '@babylonjs/core';
import {
  createBeachSandTextures,
  createCoastalRockTextures,
  createOceanNormalTexture,
  createShoreFoamTexture,
} from '../ProceduralTextures';
import type {
  EnvironmentPresetContext,
  EnvironmentPresetInstance,
  EnvironmentQualityMode,
  TimeOfDayLighting,
} from '../types';

function sculptRockMesh(
  scene: EnvironmentPresetContext['scene'],
  name: string,
  radiusX: number,
  radiusY: number,
  radiusZ: number,
  seed: number,
  subdivisions: number
): Mesh {
  const mesh = MeshBuilder.CreateIcoSphere(
    name,
    { radius: 1, subdivisions, flat: false },
    scene
  );
  const pos = mesh.getVerticesData(VertexBuffer.PositionKind);
  if (pos) {
    for (let i = 0; i < pos.length; i += 3) {
      const vx = pos[i];
      const vy = pos[i + 1];
      const vz = pos[i + 2];
      // Deterministic stratified coastal basalt displacement
      const n1 = Math.sin(vx * 3.1 + seed) * Math.cos(vy * 4.3 + seed * 1.7) * Math.sin(vz * 2.9 - seed);
      const n2 = Math.sin((vx + vz) * 6.7 + seed * 2.3) * 0.12;
      const strata = Math.sin(vy * 9.5 + seed) * 0.08;
      const disp = 1.0 + n1 * 0.24 + n2 + strata;

      // Flatten bottom slightly so rocks sit solidly grounded in sand/water
      const yFlat = vy < -0.2 ? vy * 0.65 : vy;
      pos[i] = vx * radiusX * disp;
      pos[i + 1] = yFlat * radiusY * disp;
      pos[i + 2] = vz * radiusZ * disp;
    }
    mesh.updateVerticesData(VertexBuffer.PositionKind, pos);
    mesh.createNormals(false);
  }
  mesh.isPickable = false;
  return mesh;
}

export function buildBeachPreset(ctx: EnvironmentPresetContext): EnvironmentPresetInstance {
  const { scene, rootNode } = ctx;
  const texSize = ctx.quality === 'high' ? 512 : 256;

  const sandTex = createBeachSandTextures(scene, texSize);
  sandTex.albedo.uScale = 9;
  sandTex.albedo.vScale = 7;
  sandTex.normal.uScale = 9;
  sandTex.normal.vScale = 7;
  sandTex.metallicRoughness.uScale = 9;
  sandTex.metallicRoughness.vScale = 7;

  const oceanNormal1 = createOceanNormalTexture(scene, texSize);
  oceanNormal1.uScale = 8;
  oceanNormal1.vScale = 6;

  const oceanNormal2 = createOceanNormalTexture(scene, Math.min(256, texSize));
  oceanNormal2.uScale = 14;
  oceanNormal2.vScale = 11;

  const foamTex = createShoreFoamTexture(scene, 256);
  foamTex.uScale = 7;
  foamTex.vScale = 1;

  const rockTex = createCoastalRockTextures(scene, 256);
  rockTex.albedo.uScale = 2.5;
  rockTex.albedo.vScale = 2.5;
  rockTex.normal.uScale = 2.5;
  rockTex.normal.vScale = 2.5;
  rockTex.metallicRoughness.uScale = 2.5;
  rockTex.metallicRoughness.vScale = 2.5;

  // 1. Walkable rippled sand beach locked strictly at Y = 0
  const sandGround = MeshBuilder.CreateGround(
    'env_beach_sand',
    { width: 52, height: 24, subdivisions: 2 },
    scene
  );
  sandGround.parent = rootNode;
  sandGround.position = new Vector3(0, 0, 6.6); // Covers Z = -5.4 .. +18.6 (combat zone at Z=0 is dead center)
  sandGround.isPickable = false;
  sandGround.receiveShadows = true;

  const sandMat = new PBRMaterial('env_beach_sand_mat', scene);
  sandMat.albedoTexture = sandTex.albedo;
  sandMat.bumpTexture = sandTex.normal;
  sandMat.bumpTexture.level = 0.72;
  sandMat.metallicTexture = sandTex.metallicRoughness;
  sandMat.useAmbientOcclusionFromMetallicTextureRed = true;
  sandMat.useRoughnessFromMetallicTextureGreen = true;
  sandMat.useMetallnessFromMetallicTextureBlue = true;
  sandMat.useRoughnessFromMetallicTextureAlpha = false;
  sandMat.metallic = 1.0;
  sandMat.roughness = 1.0;
  sandMat.environmentIntensity = 0.78;
  sandGround.material = sandMat;

  // 2. Wet reflective swash zone along the shoreline (reflects sunset & moonlight!)
  const wetApron = MeshBuilder.CreateGround(
    'env_beach_wet_swash',
    { width: 52, height: 3.4, subdivisions: 1 },
    scene
  );
  wetApron.parent = rootNode;
  wetApron.position = new Vector3(0, 0.002, -4.5);
  wetApron.isPickable = false;
  wetApron.receiveShadows = true;

  const wetMat = new PBRMaterial('env_beach_wet_mat', scene);
  wetMat.albedoTexture = sandTex.albedo;
  wetMat.albedoColor = new Color3(0.54, 0.50, 0.45);
  wetMat.bumpTexture = sandTex.normal;
  wetMat.bumpTexture.level = 0.25;
  wetMat.metallic = 0.02;
  wetMat.roughness = 0.14;
  wetMat.clearCoat.isEnabled = true;
  wetMat.clearCoat.intensity = 0.78;
  wetMat.clearCoat.roughness = 0.08;
  wetMat.clearCoat.indexOfRefraction = 1.333;
  wetMat.alpha = 0.72;
  wetApron.material = wetMat;

  // 3. Animated scrolling normal-map Ocean with physical Fresnel IOR 1.333
  const ocean = MeshBuilder.CreateGround(
    'env_beach_ocean',
    { width: 64, height: 26, subdivisions: 2 },
    scene
  );
  ocean.parent = rootNode;
  ocean.position = new Vector3(0, -0.025, -17.5); // Z = -4.5 .. -30.5
  ocean.isPickable = false;
  ocean.receiveShadows = false;

  const oceanMat = new PBRMaterial('env_beach_ocean_mat', scene);
  oceanMat.albedoColor = new Color3(0.03, 0.14, 0.20);
  oceanMat.bumpTexture = oceanNormal1;
  oceanMat.bumpTexture.level = 0.85;
  oceanMat.metallic = 0.08;
  oceanMat.roughness = 0.10;
  oceanMat.clearCoat.isEnabled = true;
  oceanMat.clearCoat.intensity = 0.96;
  oceanMat.clearCoat.roughness = 0.04;
  oceanMat.clearCoat.indexOfRefraction = 1.333;
  oceanMat.clearCoat.bumpTexture = oceanNormal2;
  oceanMat.clearCoat.bumpTexture.level = 0.45;
  oceanMat.environmentIntensity = 1.32;
  ocean.material = oceanMat;

  // 4. Breathing Shoreline Foam ribbons
  const foamMat1 = new StandardMaterial('env_beach_foam_mat_1', scene);
  foamMat1.diffuseTexture = foamTex;
  foamMat1.diffuseTexture.hasAlpha = true;
  foamMat1.useAlphaFromDiffuseTexture = true;
  foamMat1.specularColor = new Color3(0.25, 0.28, 0.32);
  foamMat1.backFaceCulling = false;
  foamMat1.disableDepthWrite = true;
  foamMat1.alpha = 0.72;

  const foamTex2 = foamTex.clone() as Texture;
  foamTex2.uScale = 5.5;
  foamTex2.uOffset = 0.37;
  const foamMat2 = new StandardMaterial('env_beach_foam_mat_2', scene);
  foamMat2.diffuseTexture = foamTex2;
  foamMat2.diffuseTexture.hasAlpha = true;
  foamMat2.useAlphaFromDiffuseTexture = true;
  foamMat2.specularColor = new Color3(0.22, 0.25, 0.28);
  foamMat2.backFaceCulling = false;
  foamMat2.disableDepthWrite = true;
  foamMat2.alpha = 0.56;

  const foamPrimary = MeshBuilder.CreateGround(
    'env_beach_foam_1',
    { width: 52, height: 1.9, subdivisions: 1 },
    scene
  );
  foamPrimary.parent = rootNode;
  foamPrimary.position = new Vector3(0, 0.006, -5.2);
  foamPrimary.isPickable = false;
  foamPrimary.material = foamMat1;

  const foamSecondary = MeshBuilder.CreateGround(
    'env_beach_foam_2',
    { width: 52, height: 1.5, subdivisions: 1 },
    scene
  );
  foamSecondary.parent = rootNode;
  foamSecondary.position = new Vector3(0, 0.005, -6.4);
  foamSecondary.isPickable = false;
  foamSecondary.material = foamMat2;

  // 5. Coastal Rock Silhouettes & Headland Outcrops (outside center play radius)
  const rockMat = new PBRMaterial('env_beach_rock_mat', scene);
  rockMat.albedoTexture = rockTex.albedo;
  rockMat.bumpTexture = rockTex.normal;
  rockMat.bumpTexture.level = 0.95;
  rockMat.metallicTexture = rockTex.metallicRoughness;
  rockMat.useAmbientOcclusionFromMetallicTextureRed = true;
  rockMat.useRoughnessFromMetallicTextureGreen = true;
  rockMat.useMetallnessFromMetallicTextureBlue = true;
  rockMat.useRoughnessFromMetallicTextureAlpha = false;
  rockMat.metallic = 1.0;
  rockMat.roughness = 1.0;

  const rockConfigs: Array<{ pos: Vector3; rx: number; ry: number; rz: number; rotY: number; seed: number }> = [
    // Left coastal headland silhouette
    { pos: new Vector3(-11.5, 1.0, -9.5), rx: 3.8, ry: 2.3, rz: 3.1, rotY: 0.4, seed: 1.2 },
    { pos: new Vector3(-15.5, 1.8, -14.2), rx: 5.2, ry: 3.6, rz: 4.0, rotY: 1.1, seed: 2.7 },
    { pos: new Vector3(-8.4, 0.42, -5.2), rx: 1.4, ry: 0.72, rz: 1.1, rotY: 0.8, seed: 3.9 },
    // Right sea-stacks & shore boulders
    { pos: new Vector3(12.2, 1.35, -10.8), rx: 4.1, ry: 2.8, rz: 3.2, rotY: -0.6, seed: 5.1 },
    { pos: new Vector3(17.2, 2.2, -16.5), rx: 5.4, ry: 4.2, rz: 3.8, rotY: -1.3, seed: 6.4 },
    { pos: new Vector3(7.6, 0.36, -3.6), rx: 1.25, ry: 0.62, rz: 0.95, rotY: 1.9, seed: 7.8 },
    // Subtle back-shore rocks framing wide orbits
    { pos: new Vector3(-9.2, 0.5, 6.8), rx: 1.9, ry: 0.85, rz: 1.4, rotY: 2.2, seed: 9.1 },
    { pos: new Vector3(10.5, 0.65, 8.0), rx: 2.2, ry: 1.05, rz: 1.7, rotY: -0.9, seed: 10.6 },
  ];

  const sub = ctx.quality === 'high' ? 3 : 2;
  const rockMeshes: Mesh[] = rockConfigs.map((cfg, i) => {
    const m = sculptRockMesh(scene, `env_beach_rock_${i}`, cfg.rx, cfg.ry, cfg.rz, cfg.seed, sub);
    m.parent = rootNode;
    m.position.copyFrom(cfg.pos);
    m.rotation.y = cfg.rotY;
    m.receiveShadows = true;
    m.material = rockMat;
    return m;
  });

  return {
    id: 'beach',
    update(
      dt: number,
      elapsedSec: number,
      lighting: TimeOfDayLighting,
      _quality: EnvironmentQualityMode,
      dimMultiplier: number
    ): void {
      // Smooth dual-layer wave normal scrolling
      oceanNormal1.uOffset = (oceanNormal1.uOffset + dt * 0.022) % 1;
      oceanNormal1.vOffset = (oceanNormal1.vOffset - dt * 0.038) % 1;
      oceanNormal2.uOffset = (oceanNormal2.uOffset - dt * 0.031) % 1;
      oceanNormal2.vOffset = (oceanNormal2.vOffset - dt * 0.024) % 1;

      // Breathing shoreline surf surge & recession
      const surge1 = Math.sin(elapsedSec * 0.82);
      const surge2 = Math.sin(elapsedSec * 0.82 + 2.15);
      foamPrimary.position.z = -5.15 + surge1 * 0.42;
      foamSecondary.position.z = -6.25 + surge2 * 0.36;
      foamTex.uOffset = (foamTex.uOffset + dt * 0.008) % 1;

      // Dynamic water & foam tinting across Dawn / Noon / Golden Hour / Moonlit Night
      const dayWater = new Color3(0.025, 0.17, 0.24);
      const goldenWater = new Color3(0.06, 0.11, 0.16);
      const nightWater = new Color3(0.012, 0.032, 0.065);
      let waterCol = Color3.Lerp(dayWater, nightWater, lighting.nightFactor);
      waterCol = Color3.Lerp(waterCol, goldenWater, lighting.goldenFactor * 0.65);
      oceanMat.albedoColor = waterCol.scale(dimMultiplier);
      oceanMat.environmentIntensity = (1.15 + lighting.goldenFactor * 0.35 + lighting.nightFactor * 0.18) * dimMultiplier;

      sandMat.albedoColor = new Color3(dimMultiplier, dimMultiplier, dimMultiplier);
      wetMat.albedoColor = new Color3(0.54, 0.50, 0.45).scale(dimMultiplier);
      rockMat.albedoColor = new Color3(dimMultiplier, dimMultiplier, dimMultiplier);

      const foamTint = Color3.Lerp(
        Color3.Lerp(new Color3(0.95, 0.98, 1.0), new Color3(0.28, 0.38, 0.56), lighting.nightFactor),
        new Color3(1.0, 0.78, 0.60),
        lighting.goldenFactor * 0.55
      ).scale(dimMultiplier);
      foamMat1.diffuseColor = foamTint;
      foamMat1.emissiveColor = foamTint.scale(0.18);
      foamMat1.alpha = (0.48 + (surge1 * 0.5 + 0.5) * 0.34) * dimMultiplier;
      foamMat2.diffuseColor = foamTint;
      foamMat2.emissiveColor = foamTint.scale(0.14);
      foamMat2.alpha = (0.36 + (surge2 * 0.5 + 0.5) * 0.28) * dimMultiplier;
    },
    setQuality(_quality: EnvironmentQualityMode): void {
      // Beach geometry & textures stay silky smooth on both tiers
    },
    dispose(): void {
      sandGround.dispose(false, false);
      wetApron.dispose(false, false);
      ocean.dispose(false, false);
      foamPrimary.dispose(false, false);
      foamSecondary.dispose(false, false);
      for (const r of rockMeshes) r.dispose(false, false);
      sandMat.dispose(true, true);
      wetMat.dispose(true, true);
      oceanMat.dispose(true, true);
      foamMat1.dispose(true, true);
      foamMat2.dispose(true, true);
      rockMat.dispose(true, true);
      sandTex.dispose();
      oceanNormal1.dispose();
      oceanNormal2.dispose();
      foamTex.dispose();
      foamTex2.dispose();
      rockTex.dispose();
    },
  };
}
