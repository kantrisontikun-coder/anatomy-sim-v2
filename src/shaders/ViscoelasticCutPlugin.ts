import {
  Material,
  MaterialDefines,
  MaterialPluginBase,
  MultiMaterial,
  PBRBaseMaterial,
  StandardMaterial,
  UniformBuffer,
  Vector3,
} from '@babylonjs/core';
import { SLICE_PHASE_T, type SliceFrameState } from '../scene/slicePlan';
import type { LoadedCharacter } from '../scene/characterLoader';

/**
 * Shared mutable uniform payload updated in-place from `SliceFrameState` (zero per-frame allocations).
 * Packed into 4 std140-aligned `(vec3, float)` lanes for WebGL2 UBO + mobile driver safety.
 */
interface ViscoelasticUniformState {
  readonly bladeEdgeWorld: Vector3;
  readonly bladeTravelDir: Vector3;
  readonly cutPlanePoint: Vector3;
  readonly cutPlaneNormal: Vector3;
  cutActive: number;
  indentWeight: number;
  tentWeight: number;
  gapeWeight: number;
}

export interface ViscoelasticUniformSnapshot {
  readonly enabled: boolean;
  readonly cutActive: number;
  readonly indentWeight: number;
  readonly tentWeight: number;
  readonly gapeWeight: number;
  readonly attachedMaterialCount: number;
}

export interface ViscoelasticShaderDebugHandle {
  get enabled(): boolean;
  set enabled(value: boolean);
  toggle(): boolean;
  getState(): ViscoelasticUniformSnapshot;
}

declare global {
  interface Window {
    __viscoelasticShader?: ViscoelasticShaderDebugHandle;
  }
}

const PLUGIN_NAME = 'ViscoelasticCut';

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function smoothstep01(edge0: number, edge1: number, x: number): number {
  const denom = edge1 - edge0;
  if (Math.abs(denom) < 1e-6) return x >= edge1 ? 1 : 0;
  const u = clamp01((x - edge0) / denom);
  return u * u * (3 - 2 * u);
}

function copyNormalizedSafe(src: Vector3, dst: Vector3, fallback: Vector3): void {
  const lenSq = src.lengthSquared();
  if (lenSq > 1e-10) {
    const inv = 1 / Math.sqrt(lenSq);
    dst.set(src.x * inv, src.y * inv, src.z * inv);
  } else {
    dst.copyFrom(fallback);
  }
}

const FALLBACK_TRAVEL_DIR = new Vector3(0, 0, -1);
const FALLBACK_PLANE_NORMAL = new Vector3(0, 1, 0);

/**
 * Isolated Babylon.js `MaterialPluginBase` injecting deterministic viscoelastic skin deformation
 * strictly in `CUSTOM_VERTEX_UPDATE_WORLDPOS` (after bone skinning, before `clipPlane` & view-projection).
 *
 * Compatible with `PBRMaterial` / `PBRBaseMaterial` and `StandardMaterial` on WebGL2 & mobile GPUs.
 */
export class ViscoelasticCutPlugin extends MaterialPluginBase {
  private readonly sharedState: ViscoelasticUniformState;
  private pluginEnabled = true;

  constructor(material: Material, sharedState: ViscoelasticUniformState) {
    super(material, PLUGIN_NAME, 200, { VISCOELASTIC_CUT: false });
    this.sharedState = sharedState;
    this._enable(true);
  }

  override getClassName(): string {
    return 'ViscoelasticCutPlugin';
  }

  override prepareDefines(defines: MaterialDefines): void {
    defines['VISCOELASTIC_CUT'] = this.pluginEnabled;
  }

  override getUniforms(): {
    ubo: Array<{ name: string; size: number; type: string }>;
    vertex: string;
  } {
    return {
      // 4 exact 16-byte std140 slots: (vec3 + float) x 4
      ubo: [
        { name: 'uBladeEdgeWorld', size: 3, type: 'vec3' },
        { name: 'uCutActive', size: 1, type: 'float' },
        { name: 'uBladeTravelDir', size: 3, type: 'vec3' },
        { name: 'uIndentWeight', size: 1, type: 'float' },
        { name: 'uCutPlanePoint', size: 3, type: 'vec3' },
        { name: 'uTentWeight', size: 1, type: 'float' },
        { name: 'uCutPlaneNormal', size: 3, type: 'vec3' },
        { name: 'uGapeWeight', size: 1, type: 'float' },
      ],
      // Non-UBO (WebGL1) fallback declarations
      vertex: `
        uniform vec3 uBladeEdgeWorld;
        uniform float uCutActive;
        uniform vec3 uBladeTravelDir;
        uniform float uIndentWeight;
        uniform vec3 uCutPlanePoint;
        uniform float uTentWeight;
        uniform vec3 uCutPlaneNormal;
        uniform float uGapeWeight;
      `,
    };
  }

  override bindForSubMesh(uniformBuffer: UniformBuffer): void {
    if (!this.pluginEnabled) return;
    const s = this.sharedState;
    uniformBuffer.updateVector3('uBladeEdgeWorld', s.bladeEdgeWorld);
    uniformBuffer.updateFloat('uCutActive', s.cutActive);
    uniformBuffer.updateVector3('uBladeTravelDir', s.bladeTravelDir);
    uniformBuffer.updateFloat('uIndentWeight', s.indentWeight);
    uniformBuffer.updateVector3('uCutPlanePoint', s.cutPlanePoint);
    uniformBuffer.updateFloat('uTentWeight', s.tentWeight);
    uniformBuffer.updateVector3('uCutPlaneNormal', s.cutPlaneNormal);
    uniformBuffer.updateFloat('uGapeWeight', s.gapeWeight);
  }

  override getCustomCode(shaderType: string): { [pointName: string]: string } | null {
    if (shaderType !== 'vertex') {
      return null;
    }

    return {
      CUSTOM_VERTEX_UPDATE_WORLDPOS: `
        #ifdef VISCOELASTIC_CUT
        if (uCutActive > 0.0001) {
          vec3 vc_relPlane = worldPos.xyz - uCutPlanePoint;
          float vc_h = dot(vc_relPlane, uCutPlaneNormal);
          float vc_absH = abs(vc_h);

          // Compact-support vertical cut band (~5.8 cm half-height): zero far-field deformation
          if (vc_absH < 0.062) {
            vec3 vc_relBlade = worldPos.xyz - uBladeEdgeWorld;
            float vc_ahead = dot(vc_relBlade, uBladeTravelDir);

            // Lateral distances in cut plane (prevent denting hanging arms outside cut zone)
            vec3 vc_inPlaneBlade = vc_relBlade - uCutPlaneNormal * dot(vc_relBlade, uCutPlaneNormal) - uBladeTravelDir * vc_ahead;
            float vc_latBlade = length(vc_inPlaneBlade);

            vec3 vc_inPlaneCenter = vc_relPlane - uCutPlaneNormal * vc_h;
            float vc_latCenter = length(vc_inPlaneCenter - uBladeTravelDir * dot(vc_inPlaneCenter, uBladeTravelDir));

            // 1. Pre-Cut Indentation: 3-5 cm ahead of blade compresses inward (~4.5 mm) along uBladeTravelDir
            float vc_indentBand = 1.0 - smoothstep(0.0, 0.052, vc_absH);
            float vc_aheadEnv = smoothstep(-0.006, 0.008, vc_ahead) * (1.0 - smoothstep(0.014, 0.048, vc_ahead));
            float vc_latIndent = 1.0 - smoothstep(0.06, 0.19, vc_latBlade);
            float vc_indentAmp = 0.0045 * uIndentWeight * vc_indentBand * vc_aheadEnv * vc_latIndent;

            // 2. Post-Cut Dermal Gaping: passed vertices pull apart (~2.8 mm per side) along +-uCutPlaneNormal
            float vc_gapeBand = 1.0 - smoothstep(0.002, 0.042, vc_absH);
            float vc_behindEnv = 1.0 - smoothstep(-0.020, 0.004, vc_ahead);
            float vc_latGape = 1.0 - smoothstep(0.15, 0.26, vc_latCenter);
            float vc_signH = vc_h / sqrt(vc_h * vc_h + 0.000009);
            float vc_gapeAmp = 0.0028 * uGapeWeight * vc_signH * vc_gapeBand * vc_behindEnv * vc_latGape;

            // 3. Exit-Side Tenting: rear exit bulges slightly outward (~3.8 mm) along uBladeTravelDir before t_exit
            float vc_tentBand = 1.0 - smoothstep(0.0, 0.060, vc_absH);
            float vc_exitEnv = 1.0 - smoothstep(0.0, 0.065, abs(vc_ahead - 0.015));
            float vc_latTent = 1.0 - smoothstep(0.07, 0.21, vc_latBlade);
            float vc_tentAmp = 0.0038 * uTentWeight * vc_tentBand * vc_exitEnv * vc_latTent;

            vec3 vc_disp = uBladeTravelDir * (vc_indentAmp + vc_tentAmp) + uCutPlaneNormal * vc_gapeAmp;
            worldPos.xyz += vc_disp * uCutActive;
          }
        }
        #endif
      `,
    };
  }
}

function isSupportedSkinMaterial(mat: Material | null | undefined): mat is PBRBaseMaterial | StandardMaterial {
  return mat instanceof PBRBaseMaterial || mat instanceof StandardMaterial;
}

function collectCharacterSkinMaterials(character: LoadedCharacter): Set<PBRBaseMaterial | StandardMaterial> {
  const result = new Set<PBRBaseMaterial | StandardMaterial>();

  const addMaterial = (mat: Material | null | undefined) => {
    if (!mat) return;
    if (mat instanceof MultiMaterial) {
      for (const sub of mat.subMaterials) {
        if (isSupportedSkinMaterial(sub)) {
          result.add(sub);
        }
      }
      return;
    }
    if (isSupportedSkinMaterial(mat)) {
      result.add(mat);
    }
  };

  // 1A scope: all unique PBR/Standard materials on bodyHitMeshes (flesh + mixed skin/cloth atlases like Object_557)
  for (const mesh of character.bodyHitMeshes) {
    const meta = mesh.metadata as { category?: string } | null | undefined;
    if (meta?.category === 'hair' || meta?.category === 'accessory') continue;
    addMaterial(mesh.material);
  }

  // Plus any additional outer meshes classified as surfaceType === 'skin'
  for (const mesh of character.meshes) {
    const meta = mesh.metadata as { surfaceType?: string; category?: string } | null | undefined;
    if (meta?.surfaceType !== 'skin') continue;
    if (meta?.category === 'hair' || meta?.category === 'accessory') continue;
    addMaterial(mesh.material);
  }

  return result;
}

/**
 * Manages `ViscoelasticCutPlugin` instances across character skin/body materials,
 * driven purely and deterministically by `SliceFrameState` (zero allocations per frame).
 */
export class ViscoelasticCutController {
  private readonly sharedState: ViscoelasticUniformState = {
    bladeEdgeWorld: Vector3.Zero(),
    bladeTravelDir: FALLBACK_TRAVEL_DIR.clone(),
    cutPlanePoint: Vector3.Zero(),
    cutPlaneNormal: FALLBACK_PLANE_NORMAL.clone(),
    cutActive: 0,
    indentWeight: 0,
    tentWeight: 0,
    gapeWeight: 0,
  };

  private readonly attachedPlugins: ViscoelasticCutPlugin[] = [];
  private _enabled = true;
  private debugHandleInstalled = false;

  constructor(initialEnabled = true) {
    this._enabled = initialEnabled;
    this.installDebugHandle();
  }

  get enableViscoelasticShader(): boolean {
    return this._enabled;
  }

  set enableViscoelasticShader(value: boolean) {
    const next = Boolean(value);
    if (this._enabled === next) return;
    this._enabled = next;
    if (!next) {
      // Zero-latency disable: force uCutActive = 0 without triggering mobile shader recompilation
      this.clear();
    }
  }

  /**
   * Attaches `ViscoelasticCutPlugin` to all unique skin & body-hit materials of the loaded character.
   * Safe to call on initial load and after character swaps.
   */
  attachToCharacter(character: LoadedCharacter): void {
    this.attachedPlugins.length = 0;
    this.clear();

    const targetMaterials = collectCharacterSkinMaterials(character);
    for (const mat of targetMaterials) {
      const existing = mat.pluginManager?.getPlugin(PLUGIN_NAME);
      if (existing instanceof ViscoelasticCutPlugin) {
        this.attachedPlugins.push(existing);
        continue;
      }
      const plugin = new ViscoelasticCutPlugin(mat, this.sharedState);
      this.attachedPlugins.push(plugin);
    }
  }

  /**
   * Pure deterministic uniform evaluation from `SliceFrameState`.
   * Produces identical GPU output when scrubbing timeline forward or backward.
   */
  updateFromSliceFrame(state: Readonly<SliceFrameState>): void {
    if (!this._enabled || !state.isActive || state.phase === 'windup') {
      this.clear();
      return;
    }

    const s = this.sharedState;
    s.bladeEdgeWorld.copyFrom(state.bladeEdgeWorld);
    copyNormalizedSafe(state.bladeTravelDir, s.bladeTravelDir, FALLBACK_TRAVEL_DIR);
    s.cutPlanePoint.copyFrom(state.cutPlanePoint);
    copyNormalizedSafe(state.cutPlaneNormal, s.cutPlaneNormal, FALLBACK_PLANE_NORMAL);

    if (!state.hasClearedExit) {
      // Phases 2 & 3 (entry_draw -> cleave): t in [t_entry, t_exit)
      const contactRamp = smoothstep01(SLICE_PHASE_T.entry, SLICE_PHASE_T.entry + 0.02, state.t);
      const tentWeight = smoothstep01(0.68, 0.98, state.s);
      const indentFadeAtExit = 1 - smoothstep01(0.72, 0.94, state.s);
      const indentWeight = contactRamp * indentFadeAtExit;
      const gapeWeight = smoothstep01(0.01, 0.1, state.s);

      s.indentWeight = indentWeight;
      s.gapeWeight = gapeWeight;
      s.tentWeight = tentWeight;
      s.cutActive = indentWeight > 1e-4 || gapeWeight > 1e-4 || tentWeight > 1e-4 ? 1 : 0;
      return;
    }

    // Phase 4 (inertial_slide, t >= t_exit): 2A smooth relaxation to 0 across brief hang window [0.74, 0.78]
    const hangSpan = Math.max(1e-4, SLICE_PHASE_T.hangEnd - SLICE_PHASE_T.exit);
    const uRelax = clamp01((state.t - SLICE_PHASE_T.exit) / hangSpan);
    const relax = 1 - smoothstep01(0, 1, uRelax);

    if (relax <= 1e-4) {
      this.clear();
      return;
    }

    s.indentWeight = 0;
    s.tentWeight = relax;
    s.gapeWeight = relax;
    s.cutActive = 1;
  }

  /** Forces `uCutActive = 0` immediately (wind-up, non-slice modes, Reset, toggle-off). */
  clear(): void {
    const s = this.sharedState;
    s.cutActive = 0;
    s.indentWeight = 0;
    s.tentWeight = 0;
    s.gapeWeight = 0;
  }

  getSnapshot(): ViscoelasticUniformSnapshot {
    const s = this.sharedState;
    return {
      enabled: this._enabled,
      cutActive: s.cutActive,
      indentWeight: s.indentWeight,
      tentWeight: s.tentWeight,
      gapeWeight: s.gapeWeight,
      attachedMaterialCount: this.attachedPlugins.length,
    };
  }

  dispose(): void {
    this.clear();
    this.attachedPlugins.length = 0;
    if (this.debugHandleInstalled && typeof window !== 'undefined') {
      delete window.__viscoelasticShader;
      this.debugHandleInstalled = false;
    }
  }

  private installDebugHandle(): void {
    if (typeof window === 'undefined') return;
    const self = this;
    window.__viscoelasticShader = {
      get enabled(): boolean {
        return self.enableViscoelasticShader;
      },
      set enabled(value: boolean) {
        self.enableViscoelasticShader = value;
      },
      toggle(): boolean {
        self.enableViscoelasticShader = !self.enableViscoelasticShader;
        return self.enableViscoelasticShader;
      },
      getState(): ViscoelasticUniformSnapshot {
        return self.getSnapshot();
      },
    };
    this.debugHandleInstalled = true;
  }
}
