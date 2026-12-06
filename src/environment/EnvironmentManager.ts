import {
  AbstractMesh,
  Camera,
  Color3,
  Color4,
  DefaultRenderingPipeline,
  DirectionalLight,
  HemisphericLight,
  ImageProcessingConfiguration,
  Node,
  Observer,
  PointLight,
  Scene,
  ShadowGenerator,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import type { BackgroundPreset } from '../types';
import { buildBambooPreset } from './presets/BambooPreset';
import { buildBeachPreset } from './presets/BeachPreset';
import { buildGothicCathedralPreset } from './presets/GothicCathedralPreset';
import { buildNeonCityPreset } from './presets/NeonCityPreset';
import { buildSakuraShrinePreset } from './presets/SakuraShrinePreset';
import { buildStudioPreset } from './presets/StudioPreset';
import { buildAncientSanctuaryPreset } from './presets/AncientSanctuaryPreset';
import { buildFrozenAuroraPreset } from './presets/FrozenAuroraPreset';
import { computeTimeOfDayLighting, SkyAndIblSystem } from './SkyAndIblSystem';
import { EnvGlowController } from './shared/envGlow';
import type {
  EnvironmentPresetId,
  EnvironmentPresetInstance,
  EnvironmentQualityMode,
  EnvironmentState,
} from './types';

export interface EnvironmentManagerOptions {
  initialPreset?: EnvironmentPresetId;
  initialTimeOfDay?: number;
  initialQuality?: EnvironmentQualityMode;
  initialStudioTheme?: BackgroundPreset;
  onQualityChanged?: (quality: EnvironmentQualityMode) => void;
}

const SHADOW_EXCLUDED_SUBSTRINGS = [
  'env_',
  'decal',
  'wound',
  'blood',
  'xray',
  'slice_ribbon',
  'channel',
  'cavity',
  'landmark',
  'pin_',
  'muzzle',
  'tracer',
  'organ_',
  'skeleton_',
  'rib_',
  'spine_',
  'pelvis_',
  'skull_',
  'heart',
  'lung',
  'liver',
  'stomach',
  'kidney',
  'intestine',
  'spleen',
  'aorta',
  'trachea',
  'brain',
  'vessel',
  'artery',
  'vein',
];

function isEligibleShadowCaster(mesh: AbstractMesh): boolean {
  if (mesh.isDisposed()) return false;
  if (mesh.getTotalVertices() === 0) return false;
  const lower = mesh.name.toLowerCase();
  for (const token of SHADOW_EXCLUDED_SUBSTRINGS) {
    if (lower.includes(token)) return false;
  }
  return true;
}

export class EnvironmentManager {
  private readonly scene: Scene;
  private readonly envRootNode: TransformNode;
  private readonly skyAndIbl: SkyAndIblSystem;

  // Dynamic lighting rig
  private readonly hemiLight: HemisphericLight;
  private readonly keyLight: DirectionalLight;
  private readonly fillLight: DirectionalLight;
  private readonly rimLight: DirectionalLight;
  private readonly organFrontLight: PointLight;

  // Grounded soft shadows
  private shadowGenerator: ShadowGenerator | null = null;
  private readonly shadowCasterSet = new Set<AbstractMesh>();

  // Filmic ACES + Selective Bloom + MSAA pipeline
  private readonly pipeline: DefaultRenderingPipeline;
  // Single shared include-only environment GlowLayer (neon, lanterns, monitors, foam)
  private readonly glow: EnvGlowController;
  private readonly attachedCameras = new Set<Camera>();
  private readonly newCamObserver: Observer<Camera> | null;
  private readonly removeCamObserver: Observer<Camera> | null;
  private readonly activeCamObserver: Observer<Scene> | null;
  private readonly newMeshObserver: Observer<AbstractMesh> | null;

  // Active state
  private currentPresetId: EnvironmentPresetId;
  private activePreset: EnvironmentPresetInstance | null = null;
  private timeOfDay: number;
  private quality: EnvironmentQualityMode;
  private studioTheme: BackgroundPreset;
  private xrayDimmingEnabled = false;
  private currentDimMultiplier = 1.0;
  private elapsedSec = 0;
  private disposed = false;

  private readonly onQualityChangedCb?: (quality: EnvironmentQualityMode) => void;
  private readonly listeners = new Set<(state: EnvironmentState) => void>();

  constructor(scene: Scene, options: EnvironmentManagerOptions = {}) {
    this.scene = scene;
    this.currentPresetId = options.initialPreset ?? 'studio';
    this.timeOfDay = options.initialTimeOfDay ?? 12.5; // 12:30 Noon
    this.quality = options.initialQuality ?? 'high';
    this.studioTheme = options.initialStudioTheme ?? 'dark';
    this.onQualityChangedCb = options.onQualityChanged;

    this.envRootNode = new TransformNode('env_root_node', scene);

    // 1. Procedural Sky Dome + Throttled REFRESHRATE_RENDER_ONCE Calibrated IBL
    this.skyAndIbl = new SkyAndIblSystem(scene);

    // 2. Dynamic Physically-Calibrated Lighting Rig
    this.hemiLight = new HemisphericLight('env_hemi_light', new Vector3(0, 1, 0.2), scene);

    this.keyLight = new DirectionalLight('env_key_light', new Vector3(-0.36, -0.58, -0.73), scene);
    this.keyLight.position = new Vector3(3.2, 5.2, 5.8);
    this.keyLight.shadowMinZ = 1.2;
    this.keyLight.shadowMaxZ = 19.0;
    this.keyLight.autoCalcShadowZBounds = false;
    this.keyLight.shadowFrustumSize = 6.2;

    this.fillLight = new DirectionalLight('env_fill_light', new Vector3(0.68, -0.25, -0.52), scene);
    this.fillLight.position = new Vector3(-3.5, 2.4, 2.8);

    this.rimLight = new DirectionalLight('env_rim_light', new Vector3(0.45, -0.28, 0.85), scene);
    this.rimLight.position = new Vector3(-2.6, 2.8, -4.2);

    // Subtle interior organ readability fill preserved for X-Ray inspection
    this.organFrontLight = new PointLight('env_organ_front_light', new Vector3(0.14, 1.18, 0.48), scene);
    this.organFrontLight.intensity = 0.32;
    this.organFrontLight.range = 1.8;
    this.organFrontLight.diffuse = new Color3(1.0, 0.95, 0.9);

    // 3. Atmospheric Fog Defaults
    this.scene.fogMode = Scene.FOGMODE_EXP2;
    this.scene.fogDensity = 0.008;

    // 4. ShadowGenerator (2048 High Realism / 1024 Performance)
    this.rebuildShadowGenerator();

    // 5. Filmic DefaultRenderingPipeline (ACES + Selective Bloom + MSAA)
    const initialCameras = scene.cameras.slice();
    this.pipeline = new DefaultRenderingPipeline('env_filmic_pipeline', true, scene, initialCameras);
    for (const c of initialCameras) {
      this.attachedCameras.add(c);
    }

    this.pipeline.imageProcessingEnabled = true;
    this.pipeline.imageProcessing.toneMappingEnabled = true;
    this.pipeline.imageProcessing.toneMappingType = ImageProcessingConfiguration.TONEMAPPING_ACES;
    this.pipeline.imageProcessing.exposure = 1.04;
    this.pipeline.imageProcessing.contrast = 1.14;

    this.pipeline.bloomEnabled = true;
    this.pipeline.bloomThreshold = 0.85;
    this.pipeline.bloomWeight = 0.20;
    this.pipeline.bloomKernel = this.quality === 'high' ? 48 : 28;
    this.pipeline.bloomScale = 0.5;
    this.pipeline.samples = this.quality === 'high' ? 4 : 1;

    this.glow = new EnvGlowController(scene, this.quality);

    // Dynamically attach any future cameras (e.g. PR 3 FPS camera) automatically
    this.newCamObserver = scene.onNewCameraAddedObservable.add((cam) => {
      this.attachCameraToPipeline(cam);
    });
    this.removeCamObserver = scene.onCameraRemovedObservable.add((cam) => {
      if (this.attachedCameras.has(cam)) {
        this.attachedCameras.delete(cam);
        try {
          this.pipeline.removeCamera(cam);
        } catch {
          // Ignore if camera already detached
        }
      }
    });
    this.activeCamObserver = scene.onActiveCameraChanged.add(() => {
      if (scene.activeCamera) {
        this.attachCameraToPipeline(scene.activeCamera);
      }
    });

    // Automatically register newly spawned dynamic character/sever/weapon meshes as shadow casters
    this.newMeshObserver = scene.onNewMeshAddedObservable.add((mesh) => {
      if (this.disposed) return;
      if (this.isUnderEnvRoot(mesh)) {
        mesh.isPickable = false;
        return;
      }
      const lower = mesh.name.toLowerCase();
      if (
        (lower.includes('sever') ||
          lower.includes('upper_half') ||
          lower.includes('lower_half') ||
          lower.includes('dismember') ||
          lower.includes('weapon') ||
          lower.includes('katana') ||
          lower.includes('pistol')) &&
        isEligibleShadowCaster(mesh)
      ) {
        this.addShadowCaster(mesh);
      }
    });

    // 6. Build Initial Preset & Apply Lighting Immediately
    this.setPreset(this.currentPresetId);
    this.applyLightingFrame(0);
  }

  private attachCameraToPipeline(cam: Camera): void {
    if (this.disposed || this.attachedCameras.has(cam)) return;
    this.attachedCameras.add(cam);
    try {
      this.pipeline.addCamera(cam);
    } catch {
      // Ignore if camera cannot attach
    }
  }

  private isUnderEnvRoot(node: Node | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this.envRootNode) return true;
      cur = cur.parent;
    }
    return false;
  }

  private rebuildShadowGenerator(): void {
    if (this.shadowGenerator) {
      this.shadowGenerator.dispose();
      this.shadowGenerator = null;
    }

    const mapSize = this.quality === 'high' ? 2048 : 1024;
    const sg = new ShadowGenerator(mapSize, this.keyLight);
    sg.usePercentageCloserFiltering = true;
    sg.filteringQuality =
      this.quality === 'high' ? ShadowGenerator.QUALITY_MEDIUM : ShadowGenerator.QUALITY_LOW;
    sg.bias = 0.00045;
    sg.normalBias = 0.018;
    sg.darkness = 0.16;
    sg.frustumEdgeFalloff = 0.2;
    this.shadowGenerator = sg;

    // Re-attach all live shadow casters cleanly
    for (const mesh of Array.from(this.shadowCasterSet)) {
      if (mesh.isDisposed()) {
        this.shadowCasterSet.delete(mesh);
      } else {
        sg.addShadowCaster(mesh, false);
      }
    }
  }

  addShadowCaster(mesh: AbstractMesh): void {
    if (!isEligibleShadowCaster(mesh)) return;
    if (this.shadowCasterSet.has(mesh)) return;
    this.shadowCasterSet.add(mesh);
    this.shadowGenerator?.addShadowCaster(mesh, false);
    this.glow.addOccluder(mesh);
  }

  /**
   * Registers outer character meshes, weapon meshes, or severed halves as shadow casters.
   * Safe to call repeatedly after character switches, weapon loads, or dismemberment.
   */
  syncShadowCasters(meshes: readonly AbstractMesh[]): void {
    // Prune disposed meshes first
    for (const existing of Array.from(this.shadowCasterSet)) {
      if (existing.isDisposed()) {
        this.shadowCasterSet.delete(existing);
      }
    }

    for (const m of meshes) {
      if (!m || m.isDisposed() || this.isUnderEnvRoot(m)) continue;
      if (!isEligibleShadowCaster(m)) continue;
      if (!this.shadowCasterSet.has(m)) {
        this.shadowCasterSet.add(m);
        this.shadowGenerator?.addShadowCaster(m, false);
      }
      // Character / weapon outer meshes block env glow so neon never bleeds over the subject
      this.glow.addOccluder(m);
    }
    this.glow.pruneOccluders();
  }

  syncShadowCastersFromNodes(nodes: readonly (Node | null | undefined)[]): void {
    const collected: AbstractMesh[] = [];
    for (const n of nodes) {
      if (!n) continue;
      const children = n.getChildMeshes(false);
      for (const m of children) {
        collected.push(m);
      }
    }
    this.syncShadowCasters(collected);
  }

  setPreset(presetId: EnvironmentPresetId): void {
    if (this.disposed) return;

    // Dispose previous environment cleanly without touching character, wounds, weapons, or replay
    this.glow.reset();
    if (this.activePreset) {
      this.activePreset.dispose();
      this.activePreset = null;
    }
    // Defensive sweep of any stray child nodes under envRootNode
    for (const child of this.envRootNode.getChildren()) {
      if (!child.isDisposed()) {
        child.dispose(false, true);
      }
    }

    this.currentPresetId = presetId;
    const ctx = {
      scene: this.scene,
      rootNode: this.envRootNode,
      quality: this.quality,
      studioTheme: this.studioTheme,
      glow: this.glow,
    };

    switch (presetId) {
      case 'beach':
        this.activePreset = buildBeachPreset(ctx);
        break;
      case 'bamboo':
        this.activePreset = buildBambooPreset(ctx);
        break;
      case 'neon_city':
        this.activePreset = buildNeonCityPreset(ctx);
        break;
      case 'ancient_sanctuary':
        this.activePreset = buildAncientSanctuaryPreset(ctx);
        break;
      case 'frozen_aurora':
        this.activePreset = buildFrozenAuroraPreset(ctx);
        break;
      case 'gothic_cathedral':
        this.activePreset = buildGothicCathedralPreset(ctx);
        break;
      case 'sakura_shrine':
        this.activePreset = buildSakuraShrinePreset(ctx);
        break;
      case 'studio':
      default:
        this.activePreset = buildStudioPreset(ctx);
        break;
    }

    // Hard safety lock: guarantee ALL environment meshes have isPickable = false
    for (const m of this.envRootNode.getChildMeshes(false)) {
      m.isPickable = false;
      m.checkCollisions = false;
    }

    // Wire any unlit emissive/softbox backdrop meshes into the one-shot IBL probe
    const probeMeshes = this.activePreset.probeRenderMeshes?.() ?? [];
    this.skyAndIbl.setExtraProbeMeshes(probeMeshes);
    this.skyAndIbl.markIblDirty();

    this.applyLightingFrame(0);
    this.emitState();
  }

  setTimeOfDay(hour: number): void {
    if (this.disposed) return;
    this.timeOfDay = ((hour % 24) + 24) % 24;
    this.applyLightingFrame(0);
    this.emitState();
  }

  setQuality(quality: EnvironmentQualityMode, notifyExternal = true): void {
    if (this.disposed || this.quality === quality) return;
    this.quality = quality;

    this.rebuildShadowGenerator();
    this.glow.setQuality(quality);
    this.pipeline.samples = quality === 'high' ? 4 : 1;
    this.pipeline.bloomKernel = quality === 'high' ? 48 : 28;
    this.activePreset?.setQuality(quality);

    if (notifyExternal) {
      this.onQualityChangedCb?.(quality);
    }
    this.emitState();
  }

  setStudioTheme(theme: BackgroundPreset): void {
    if (this.disposed) return;
    this.studioTheme = theme;
    this.activePreset?.setStudioTheme?.(theme);
    this.skyAndIbl.markIblDirty();
    this.applyLightingFrame(0);
    this.emitState();
  }

  setXRayDimming(enabled: boolean): void {
    if (this.disposed) return;
    this.xrayDimmingEnabled = enabled;
    this.glow.setSuppressed(enabled);
    // Restore immediately when X-Ray turns OFF so backdrop feels responsive
    if (!enabled) {
      this.currentDimMultiplier = 1.0;
      this.applyLightingFrame(0);
    }
    this.emitState();
  }

  getState(): EnvironmentState {
    return {
      preset: this.currentPresetId,
      timeOfDay: this.timeOfDay,
      quality: this.quality,
      xrayDimming: this.xrayDimmingEnabled,
      studioTheme: this.studioTheme,
    };
  }

  subscribe(listener: (state: EnvironmentState) => void): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitState(): void {
    const snap = this.getState();
    for (const cb of this.listeners) {
      cb(snap);
    }
  }

  update(dt: number): void {
    if (this.disposed) return;
    this.elapsedSec += dt;

    // Smooth ~65% X-Ray backdrop dimming when ON (target 0.35), instant/crisp restore when OFF
    const targetDim = this.xrayDimmingEnabled ? 0.35 : 1.0;
    const blend = Math.min(1, dt * (this.xrayDimmingEnabled ? 8.0 : 14.0));
    this.currentDimMultiplier += (targetDim - this.currentDimMultiplier) * blend;
    if (Math.abs(targetDim - this.currentDimMultiplier) < 0.002) {
      this.currentDimMultiplier = targetDim;
    }

    this.applyLightingFrame(dt);
  }

  private applyLightingFrame(dt: number): void {
    const lighting = computeTimeOfDayLighting(
      this.timeOfDay,
      this.currentPresetId,
      this.studioTheme
    );
    const dim = this.currentDimMultiplier;

    // 1. Directional & Hemispheric Lights
    this.keyLight.direction.copyFrom(lighting.keyLightDirection);
    this.keyLight.position.copyFrom(lighting.keyLightDirection.scale(-8.5));
    this.keyLight.position.y = Math.max(2.2, this.keyLight.position.y + 0.9);
    this.keyLight.diffuse.copyFrom(lighting.keyColor);
    this.keyLight.specular.copyFrom(lighting.keyColor);
    // Keep subject cleanly lit even when environment backdrop dims during X-Ray
    this.keyLight.intensity = lighting.keyIntensity * (this.xrayDimmingEnabled ? 0.88 : 1.0);

    // Fill opposes key azimuth softly; rim sculpts silhouette from behind
    const fillDir = new Vector3(
      -lighting.keyLightDirection.x * 0.75 + 0.25,
      -0.35,
      -0.62
    ).normalize();
    this.fillLight.direction.copyFrom(fillDir);
    this.fillLight.diffuse.copyFrom(lighting.fillColor);
    this.fillLight.intensity = lighting.fillIntensity;

    const rimDir = new Vector3(
      -lighting.keyLightDirection.x * 0.5,
      -0.32,
      0.86
    ).normalize();
    this.rimLight.direction.copyFrom(rimDir);
    this.rimLight.diffuse.copyFrom(lighting.rimColor);
    this.rimLight.intensity = lighting.rimIntensity;

    this.hemiLight.diffuse.copyFrom(lighting.hemiSkyColor);
    this.hemiLight.groundColor.copyFrom(lighting.hemiGroundColor);
    this.hemiLight.intensity = lighting.hemiIntensity;

    // Boost subtle internal organ light slightly during X-Ray for anatomical clarity
    this.organFrontLight.intensity = this.xrayDimmingEnabled ? 0.42 : 0.30;

    // 2. Fog & Clear Color (dimmed cleanly by 65% in X-Ray mode)
    const dimmedFog = lighting.fogColor.scale(dim);
    this.scene.fogColor = dimmedFog;
    this.scene.fogDensity = lighting.fogDensity * (this.xrayDimmingEnabled ? 0.75 : 1.0);
    this.scene.clearColor = new Color4(dimmedFog.r, dimmedFog.g, dimmedFog.b, 1.0);

    // Calibrated IBL intensity: dramatic steel/blood/puddle reflections without plastic skin
    this.scene.environmentIntensity = lighting.iblIntensity * (0.65 + 0.35 * dim);

    // 3. Filmic Tone Mapping & Selective Bloom
    this.pipeline.imageProcessing.exposure = lighting.exposure;
    this.pipeline.imageProcessing.contrast = lighting.contrast;
    // Suppress bloom during X-Ray so glowing internal organs never wash out
    this.pipeline.bloomWeight = this.xrayDimmingEnabled ? 0.0 : lighting.bloomWeight;
    this.pipeline.bloomThreshold = this.currentPresetId === 'neon_city' ? 0.82 : 0.86;

    // 4. Sky Dome & Throttled One-Shot IBL Update
    this.skyAndIbl.update(
      lighting,
      this.currentPresetId,
      this.studioTheme,
      this.elapsedSec,
      dim
    );

    // 5. Active Preset Per-Frame Animation (Ocean waves, foam, dust/fireflies, neon flicker/rain)
    this.activePreset?.update(dt, this.elapsedSec, lighting, this.quality, dim);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();

    if (this.newCamObserver) {
      this.scene.onNewCameraAddedObservable.remove(this.newCamObserver);
    }
    if (this.removeCamObserver) {
      this.scene.onCameraRemovedObservable.remove(this.removeCamObserver);
    }
    if (this.activeCamObserver) {
      this.scene.onActiveCameraChanged.remove(this.activeCamObserver);
    }
    if (this.newMeshObserver) {
      this.scene.onNewMeshAddedObservable.remove(this.newMeshObserver);
    }

    this.glow.reset();
    this.activePreset?.dispose();
    this.activePreset = null;
    this.envRootNode.dispose(false, true);
    this.glow.dispose();

    this.shadowGenerator?.dispose();
    this.shadowGenerator = null;
    this.shadowCasterSet.clear();

    this.pipeline.dispose();
    this.skyAndIbl.dispose();

    this.hemiLight.dispose();
    this.keyLight.dispose();
    this.fillLight.dispose();
    this.rimLight.dispose();
    this.organFrontLight.dispose();
  }
}

export function initEnvironmentManager(
  scene: Scene,
  options?: EnvironmentManagerOptions
): EnvironmentManager {
  return new EnvironmentManager(scene, options);
}
