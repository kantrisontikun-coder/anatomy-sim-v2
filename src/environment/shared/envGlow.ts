import { AbstractMesh, Color3, GlowLayer, Mesh, Scene, type Color4, type Material, type SubMesh } from '@babylonjs/core';
import type { EnvironmentQualityMode } from '../types';

/**
 * StandardMaterial ADDS its emissive texture on top of `emissiveColor`, so textured emissive panels (signs, monitors)
 * keep `emissiveColor` black and scale brightness through `emissiveTexture.level`. This stores the matching glow tint
 * (multiplied with the emissive texture inside the glow map) on the material.
 */
export function setGlowTint(material: Material, tint: Color3): void {
  const meta = (material.metadata ?? {}) as { envGlowTint?: Color3 };
  if (meta.envGlowTint) meta.envGlowTint.copyFrom(tint);
  else meta.envGlowTint = tint.clone();
  material.metadata = meta;
}

/** API handed to presets through `EnvironmentPresetContext.glow`. */
export interface EnvGlowApi {
  /** Opt a mesh (neon tube, lantern, monitor, foam...) into the shared environment GlowLayer. */
  include(mesh: AbstractMesh): void;
  /** Per-frame glow strength requested by the active preset (0 disables the layer entirely). */
  setIntensity(intensity: number): void;
}

/**
 * The single shared environment GlowLayer.
 *
 * Strictly include-only (`addIncludedOnlyMesh`): character skin, organs, wounds, blood and weapons never bloom
 * through it. Because an include-only GlowLayer does not render any other mesh into its glow map, the character's
 * outer meshes (the same set the EnvironmentManager registers as shadow casters) are also included as pure-black
 * OCCLUDERS via `customEmissiveColorSelector`, so neon behind the subject never bleeds over skin/organs.
 * A GlowLayer with an EMPTY include list would glow every emissive mesh, so the layer is only enabled while at least
 * one environment mesh is included and the requested intensity is above zero (and never during X-Ray dimming).
 */
export class EnvGlowController implements EnvGlowApi {
  private layer: GlowLayer;
  private readonly included = new Set<AbstractMesh>();
  private readonly occluders = new Set<AbstractMesh>();
  private intensity = 0;
  private suppressed = false;
  private quality: EnvironmentQualityMode;

  constructor(
    private readonly scene: Scene,
    quality: EnvironmentQualityMode
  ) {
    this.quality = quality;
    this.layer = this.createLayer();
  }

  private createLayer(): GlowLayer {
    const high = this.quality === 'high';
    const layer = new GlowLayer('env_glow_layer', this.scene, {
      mainTextureFixedSize: high ? 512 : 256,
      blurKernelSize: high ? 20 : 12,
    });
    layer.intensity = 0;
    layer.isEnabled = false;
    layer.customEmissiveColorSelector = (mesh: Mesh, _subMesh: SubMesh, material: Material, result: Color4): void => {
      const tint = (material.metadata as { envGlowTint?: Color3 } | null)?.envGlowTint;
      const emissive = tint ?? (material as Material & { emissiveColor?: { r: number; g: number; b: number } }).emissiveColor;
      if (this.included.has(mesh) && emissive) {
        result.set(emissive.r, emissive.g, emissive.b, material.alpha);
      } else {
        result.set(0, 0, 0, 1); // occluder (character / weapon): blocks glow, never glows itself
      }
    };
    return layer;
  }

  include(mesh: AbstractMesh): void {
    if (this.included.has(mesh)) return;
    this.included.add(mesh);
    if (mesh instanceof Mesh) {
      this.layer.addIncludedOnlyMesh(mesh);
    }
    this.refresh();
  }

  /** Registers a non-environment mesh (character body, weapon, severed part) as a black glow occluder. */
  addOccluder(mesh: AbstractMesh): void {
    if (this.occluders.has(mesh) || this.included.has(mesh) || mesh.isDisposed()) return;
    this.occluders.add(mesh);
    if (mesh instanceof Mesh) {
      this.layer.addIncludedOnlyMesh(mesh);
    }
  }

  /** Drops occluders that were disposed (character switch, dismemberment cleanup). */
  pruneOccluders(): void {
    for (const m of Array.from(this.occluders)) {
      if (m.isDisposed()) {
        this.occluders.delete(m);
        if (m instanceof Mesh) this.layer.removeIncludedOnlyMesh(m);
      }
    }
  }

  setIntensity(intensity: number): void {
    this.intensity = Math.max(0, intensity);
    this.refresh();
  }

  setSuppressed(suppressed: boolean): void {
    this.suppressed = suppressed;
    this.refresh();
  }

  setQuality(quality: EnvironmentQualityMode): void {
    if (quality === this.quality) return;
    this.quality = quality;
    // Main texture size is fixed at construction -> rebuild and re-register both lists
    this.layer.dispose();
    this.layer = this.createLayer();
    for (const m of [...this.included, ...this.occluders]) {
      if (!m.isDisposed() && m instanceof Mesh) this.layer.addIncludedOnlyMesh(m);
    }
    this.refresh();
  }

  /** Clears the environment include list (called before a preset is disposed / rebuilt). Occluders stay. */
  reset(): void {
    for (const m of this.included) {
      if (m instanceof Mesh) this.layer.removeIncludedOnlyMesh(m);
    }
    this.included.clear();
    this.intensity = 0;
    this.refresh();
  }

  private refresh(): void {
    const active = this.included.size > 0 && this.intensity > 0.01 && !this.suppressed;
    this.layer.isEnabled = active;
    this.layer.intensity = active ? this.intensity : 0;
  }

  dispose(): void {
    this.included.clear();
    this.occluders.clear();
    this.layer.dispose();
  }
}
