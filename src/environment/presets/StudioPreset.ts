import {
  AbstractMesh,
  Color3,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  StandardMaterial,
  Vector3,
} from '@babylonjs/core';
import type { BackgroundPreset } from '../../types';
import { createStudioFloorTextures } from '../ProceduralTextures';
import type {
  EnvironmentPresetContext,
  EnvironmentPresetInstance,
  EnvironmentQualityMode,
  TimeOfDayLighting,
} from '../types';

export function buildStudioPreset(ctx: EnvironmentPresetContext): EnvironmentPresetInstance {
  const { scene, rootNode } = ctx;
  let currentTheme: BackgroundPreset = ctx.studioTheme;
  const texSize = ctx.quality === 'high' ? 512 : 256;
  const floorTex = createStudioFloorTextures(scene, texSize);
  floorTex.albedo.uScale = 5;
  floorTex.albedo.vScale = 5;
  floorTex.normal.uScale = 5;
  floorTex.normal.vScale = 5;
  floorTex.metallicRoughness.uScale = 5;
  floorTex.metallicRoughness.vScale = 5;

  // Walkable matte lab floor locked strictly at Y = 0
  const floor = MeshBuilder.CreateDisc(
    'env_studio_floor',
    { radius: 22, tessellation: 64 },
    scene
  );
  floor.parent = rootNode;
  floor.rotation.x = Math.PI / 2;
  floor.position.y = 0;
  floor.isPickable = false;
  floor.receiveShadows = true;

  const floorMat = new PBRMaterial('env_studio_floor_mat', scene);
  floorMat.albedoTexture = floorTex.albedo;
  floorMat.bumpTexture = floorTex.normal;
  floorMat.bumpTexture.level = 0.25;
  floorMat.metallicTexture = floorTex.metallicRoughness;
  floorMat.useAmbientOcclusionFromMetallicTextureRed = true;
  floorMat.useRoughnessFromMetallicTextureGreen = true;
  floorMat.useMetallnessFromMetallicTextureBlue = true;
  floorMat.useRoughnessFromMetallicTextureAlpha = false;
  floorMat.metallic = 1.0;
  floorMat.roughness = 1.0;
  floorMat.environmentIntensity = 0.45;
  floor.material = floorMat;

  // Subtle forensic calibration ring flush on floor
  const ring = MeshBuilder.CreateTorus(
    'env_studio_ring',
    { diameter: 1.35, thickness: 0.0045, tessellation: 64 },
    scene
  );
  ring.parent = rootNode;
  ring.position.y = 0.0025;
  ring.isPickable = false;

  const ringMat = new PBRMaterial('env_studio_ring_mat', scene);
  ringMat.metallic = 0.2;
  ringMat.roughness = 0.35;
  ring.material = ringMat;

  // Matte cyclorama backdrop cylinder surrounding the lab seamlessly
  const cyc = MeshBuilder.CreateCylinder(
    'env_studio_cyclorama',
    {
      diameterTop: 28,
      diameterBottom: 28,
      height: 14,
      tessellation: 48,
      sideOrientation: Mesh.BACKSIDE,
      cap: Mesh.NO_CAP,
    },
    scene
  );
  cyc.parent = rootNode;
  cyc.position.y = 6.95;
  cyc.isPickable = false;
  cyc.receiveShadows = true;

  const cycMat = new PBRMaterial('env_studio_cyc_mat', scene);
  cycMat.metallic = 0.0;
  cycMat.roughness = 0.92;
  cycMat.environmentIntensity = 0.3;
  cyc.material = cycMat;

  // Unlit photographic softbox reflector panels (high overhead & side strips)
  // Rendered into ReflectionProbe IBL so steel/gun metal/blood get crisp softbox highlights
  const softboxSpecs: Array<{ pos: Vector3; rot: Vector3; w: number; h: number; tint: Color3 }> = [
    { pos: new Vector3(0, 8.2, 0.8), rot: new Vector3(Math.PI / 2, 0, 0), w: 5.5, h: 4.0, tint: new Color3(1.0, 0.99, 0.97) },
    { pos: new Vector3(4.8, 4.4, 5.2), rot: new Vector3(0.45, Math.PI * 0.78, 0), w: 3.4, h: 2.6, tint: new Color3(1.0, 0.96, 0.92) },
    { pos: new Vector3(-5.2, 3.8, 4.4), rot: new Vector3(0.4, -Math.PI * 0.75, 0), w: 3.0, h: 2.2, tint: new Color3(0.88, 0.94, 1.0) },
    { pos: new Vector3(-4.5, 4.2, -5.4), rot: new Vector3(0.42, -Math.PI * 0.22, 0), w: 3.6, h: 2.4, tint: new Color3(0.86, 0.94, 1.0) },
    { pos: new Vector3(5.0, 3.8, -5.0), rot: new Vector3(0.38, Math.PI * 0.24, 0), w: 3.2, h: 2.2, tint: new Color3(0.98, 0.97, 0.95) },
  ];

  const softboxMeshes: Mesh[] = [];
  const softboxMats: StandardMaterial[] = [];

  softboxSpecs.forEach((spec, i) => {
    const panel = MeshBuilder.CreatePlane(
      `env_studio_softbox_${i}`,
      { width: spec.w, height: spec.h },
      scene
    );
    panel.parent = rootNode;
    panel.position.copyFrom(spec.pos);
    panel.rotation.copyFrom(spec.rot);
    panel.isPickable = false;

    const mat = new StandardMaterial(`env_studio_softbox_mat_${i}`, scene);
    mat.disableLighting = true;
    mat.emissiveColor = spec.tint.scale(0.95);
    mat.backFaceCulling = false;
    panel.material = mat;

    softboxMeshes.push(panel);
    softboxMats.push(mat);
  });

  const applyThemeColors = (dimMultiplier: number): void => {
    if (currentTheme === 'light') {
      floorMat.albedoColor = new Color3(0.84, 0.87, 0.90).scale(dimMultiplier);
      cycMat.albedoColor = new Color3(0.82, 0.85, 0.89).scale(dimMultiplier);
      ringMat.albedoColor = new Color3(0.75, 0.2, 0.28).scale(dimMultiplier);
      ringMat.emissiveColor = new Color3(0.18, 0.04, 0.07).scale(dimMultiplier);
    } else if (currentTheme === 'neutral') {
      floorMat.albedoColor = new Color3(0.22, 0.25, 0.29).scale(dimMultiplier);
      cycMat.albedoColor = new Color3(0.21, 0.24, 0.28).scale(dimMultiplier);
      ringMat.albedoColor = new Color3(0.90, 0.26, 0.38).scale(dimMultiplier);
      ringMat.emissiveColor = new Color3(0.30, 0.07, 0.12).scale(dimMultiplier);
    } else {
      floorMat.albedoColor = new Color3(0.085, 0.115, 0.15).scale(dimMultiplier);
      cycMat.albedoColor = new Color3(0.055, 0.078, 0.105).scale(dimMultiplier);
      ringMat.albedoColor = new Color3(0.94, 0.25, 0.37).scale(dimMultiplier);
      ringMat.emissiveColor = new Color3(0.38, 0.08, 0.14).scale(dimMultiplier);
    }

    const panelGain = (currentTheme === 'light' ? 0.98 : 0.88) * dimMultiplier;
    softboxMats.forEach((mat, i) => {
      mat.emissiveColor = softboxSpecs[i].tint.scale(panelGain);
    });
  };

  applyThemeColors(1.0);

  return {
    id: 'studio',
    probeRenderMeshes: (): readonly AbstractMesh[] => softboxMeshes,
    update(
      _dt: number,
      _elapsedSec: number,
      _lighting: TimeOfDayLighting,
      _quality: EnvironmentQualityMode,
      dimMultiplier: number
    ): void {
      applyThemeColors(dimMultiplier);
    },
    setQuality(_quality: EnvironmentQualityMode): void {
      // Studio geometry is already ultra-lightweight
    },
    setStudioTheme(theme: BackgroundPreset): void {
      currentTheme = theme;
    },
    dispose(): void {
      floor.dispose(false, false);
      ring.dispose(false, false);
      cyc.dispose(false, false);
      for (const m of softboxMeshes) m.dispose(false, false);
      for (const mat of softboxMats) mat.dispose(true, true);
      floorMat.dispose(true, true);
      ringMat.dispose(true, true);
      cycMat.dispose(true, true);
      floorTex.dispose();
    },
  };
}
