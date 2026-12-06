import {
  AbstractMesh,
  Color3,
  DynamicTexture,
  PBRMaterial,
  Scene,
  StandardMaterial,
} from '@babylonjs/core';
import type { BladeEdgeType } from './bladePresets';

export type WoundDepthTier = 'superficial' | 'moderate' | 'deep';
export type DeepAnatomyCue = 'none' | 'bone' | 'visceral';

export interface SlashWoundMaterialSpec {
  readonly isChop: boolean;
  readonly tier: WoundDepthTier;
  readonly cue: DeepAnatomyCue;
}

export interface StabWoundMaterialSpec {
  readonly edgeType: BladeEdgeType;
  readonly tier: WoundDepthTier;
  readonly cue: DeepAnatomyCue;
  readonly hiltBruise: boolean;
  readonly isExit: boolean;
  /** Slit gape multiplier from blade thickness (quantised; 1 = ~6 mm thick blade) */
  readonly gape?: number;
}

interface SceneWoundCache {
  readonly materials: Map<string, PBRMaterial>;
  readonly textures: Map<string, DynamicTexture>;
}

const sceneWoundCacheMap = new WeakMap<Scene, SceneWoundCache>();

function getSceneWoundCache(scene: Scene): SceneWoundCache {
  let cache = sceneWoundCacheMap.get(scene);
  if (!cache) {
    cache = {
      materials: new Map<string, PBRMaterial>(),
      textures: new Map<string, DynamicTexture>(),
    };
    sceneWoundCacheMap.set(scene, cache);
    scene.onDisposeObservable.addOnce(() => {
      for (const mat of cache!.materials.values()) {
        mat.albedoTexture = null;
        mat.emissiveTexture = null;
        mat.dispose(false, false);
      }
      for (const tex of cache!.textures.values()) {
        tex.dispose();
      }
      cache!.materials.clear();
      cache!.textures.clear();
      sceneWoundCacheMap.delete(scene);
    });
  }
  return cache;
}

/**
 * Classifies actual wound penetration / cut depth into 3 unmistakable visual tiers:
 * - superficial: < 1.5 cm (tight hairline slit, pink-red margins, light ooze)
 * - moderate: 1.5 - 4.0 cm (gaping edges, bruised lip -> pale-yellow fat rim -> glossy dark-crimson muscle)
 * - deep: > 4.0 cm or bone/organ hit (wide recessed AO core + rolled wet edges + flush bone/visceral cue)
 */
export function classifyWoundDepthTier(
  depthCm: number,
  hasBoneHit: boolean,
  hasOrganHit: boolean
): { tier: WoundDepthTier; cue: DeepAnatomyCue } {
  if (depthCm > 4.0 || hasBoneHit || hasOrganHit) {
    return {
      tier: 'deep',
      cue: hasBoneHit ? 'bone' : 'visceral',
    };
  }
  if (depthCm >= 1.5) {
    return { tier: 'moderate', cue: 'none' };
  }
  return { tier: 'superficial', cue: 'none' };
}

function buildWetWoundPBRMaterial(
  scene: Scene,
  name: string,
  tex: DynamicTexture,
  tier: WoundDepthTier
): PBRMaterial {
  const mat = new PBRMaterial(name, scene);
  mat.albedoTexture = tex;
  mat.albedoColor = new Color3(1.0, 1.0, 1.0);
  mat.useAlphaFromAlbedoTexture = true;
  mat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
  mat.metallic = 0.02;
  mat.roughness = tier === 'superficial' ? 0.22 : tier === 'moderate' ? 0.16 : 0.13;
  mat.clearCoat.isEnabled = true;
  mat.clearCoat.intensity = tier === 'superficial' ? 0.85 : tier === 'moderate' ? 0.92 : 0.96;
  mat.clearCoat.roughness = tier === 'superficial' ? 0.12 : 0.08;
  mat.emissiveColor =
    tier === 'superficial'
      ? new Color3(0.035, 0.004, 0.006)
      : tier === 'moderate'
        ? new Color3(0.028, 0.003, 0.005)
        : new Color3(0.022, 0.002, 0.004);
  mat.backFaceCulling = false;
  mat.needDepthPrePass = false;
  mat.zOffset = -2;
  mat.metadata = { usesCachedTexture: true, isSharedCachedMaterial: true };
  return mat;
}

/**
 * Generates a cached 3-tier procedural Slash wound texture (256x128) with tapered pointed ends
 * and glossy wet PBR/clearcoat material (allocated ONCE per scene & depth tier).
 */
export function getCachedSlashWoundMaterial(
  scene: Scene,
  spec: SlashWoundMaterialSpec
): PBRMaterial {
  const cache = getSceneWoundCache(scene);
  const key = `slash_${spec.isChop ? 'chop' : 'inc'}_${spec.tier}_${spec.cue}`;
  const existing = cache.materials.get(key);
  if (existing) return existing;

  const w = 256;
  const h = 128;
  const tex = new DynamicTexture(`tex_wound_${key}`, { width: w, height: h }, scene, true);
  tex.hasAlpha = true;
  const ctx = tex.getContext();
  ctx.clearRect(0, 0, w, h);

  const cy = h * 0.5;
  const maxFrac =
    spec.tier === 'superficial'
      ? spec.isChop
        ? 0.22
        : 0.18
      : spec.tier === 'moderate'
        ? spec.isChop
          ? 0.38
          : 0.34
        : spec.isChop
          ? 0.48
          : 0.45;

  for (let x = 0; x < w; x++) {
    const u = x / (w - 1);
    // Pointed tapered ends at u=0 and u=1 (zero flat rectangular cap)
    const endTaper = spec.isChop
      ? Math.pow(Math.sin(u * Math.PI), 0.48)
      : Math.pow(Math.sin(Math.pow(u, 0.88) * Math.PI), 0.62);
    if (endTaper < 0.02) continue;

    // Subtle organic wave along edges so deep wounds read as stretched dermis
    const wave = 1 + 0.04 * Math.sin(u * Math.PI * 11) + 0.025 * Math.cos(u * Math.PI * 23);
    const halfH = Math.max(1.2, endTaper * h * maxFrac * wave);
    const g = ctx.createLinearGradient(0, cy - halfH, 0, cy + halfH);

    if (spec.tier === 'superficial') {
      // Tier 1 (< 1.5 cm): tight narrow hairline slit, dark crimson margins
      g.addColorStop(0.0, 'rgba(116, 12, 20, 0.0)');
      g.addColorStop(0.22, 'rgba(132, 16, 24, 0.62)');
      g.addColorStop(0.38, 'rgba(128, 12, 20, 0.92)');
      g.addColorStop(0.5, 'rgba(64, 5, 10, 0.98)');
      g.addColorStop(0.62, 'rgba(128, 12, 20, 0.92)');
      g.addColorStop(0.78, 'rgba(132, 16, 24, 0.62)');
      g.addColorStop(1.0, 'rgba(116, 12, 20, 0.0)');
    } else if (spec.tier === 'moderate') {
      // Tier 2 (1.5-4.0 cm): dark bruised lip -> dark-crimson blood rim -> deep muscle + shadowed center seam
      g.addColorStop(0.0, 'rgba(72, 10, 20, 0.0)');
      g.addColorStop(0.11, 'rgba(82, 12, 22, 0.68)');
      g.addColorStop(0.20, 'rgba(118, 12, 20, 0.92)');
      g.addColorStop(0.26, 'rgba(128, 14, 24, 0.95)');
      g.addColorStop(0.34, 'rgba(92, 8, 15, 0.98)');
      g.addColorStop(0.45, 'rgba(44, 4, 8, 1.0)');
      g.addColorStop(0.5, 'rgba(16, 2, 4, 1.0)'); // shadowed center seam
      g.addColorStop(0.55, 'rgba(44, 4, 8, 1.0)');
      g.addColorStop(0.66, 'rgba(92, 8, 15, 0.98)');
      g.addColorStop(0.74, 'rgba(128, 14, 24, 0.95)');
      g.addColorStop(0.80, 'rgba(118, 12, 20, 0.92)');
      g.addColorStop(0.89, 'rgba(82, 12, 22, 0.68)');
      g.addColorStop(1.0, 'rgba(72, 10, 20, 0.0)');
    } else {
      // Tier 3 (> 4.0 cm or bone/organ): wide gaping with strong recessed 3D AO core + dark wet crimson edges
      g.addColorStop(0.0, 'rgba(64, 8, 18, 0.0)');
      g.addColorStop(0.08, 'rgba(78, 12, 22, 0.78)'); // bruised outer skin
      g.addColorStop(0.15, 'rgba(118, 10, 18, 0.96)'); // rolled wet crimson lip
      g.addColorStop(0.21, 'rgba(128, 14, 24, 0.95)'); // dark crimson dermal-muscle transition
      g.addColorStop(0.29, 'rgba(84, 7, 14, 0.99)'); // deep dark muscle slope
      g.addColorStop(0.39, 'rgba(38, 3, 6, 1.0)'); // recessed AO wall
      g.addColorStop(0.5, 'rgba(10, 2, 4, 1.0)'); // deep dark AO core
      g.addColorStop(0.61, 'rgba(38, 3, 6, 1.0)');
      g.addColorStop(0.71, 'rgba(84, 7, 14, 0.99)');
      g.addColorStop(0.79, 'rgba(128, 14, 24, 0.95)');
      g.addColorStop(0.85, 'rgba(118, 10, 18, 0.96)');
      g.addColorStop(0.92, 'rgba(78, 12, 22, 0.78)');
      g.addColorStop(1.0, 'rgba(64, 8, 18, 0.0)');
    }

    ctx.fillStyle = g;
    ctx.fillRect(x, cy - halfH, 1.25, halfH * 2);

    // Chop abraded margin serrations
    if (spec.isChop && x % 8 === 0 && endTaper > 0.35) {
      ctx.fillStyle = 'rgba(74, 8, 16, 0.56)';
      ctx.fillRect(x, cy - halfH * 0.96, 3, halfH * 0.18);
      ctx.fillRect(x + 2, cy + halfH * 0.78, 3, halfH * 0.18);
    }
  }

  // Wet specular highlight along rolled upper dermal edge
  if (spec.tier !== 'superficial') {
    ctx.strokeStyle = 'rgba(235, 155, 165, 0.30)';
    ctx.lineWidth = spec.tier === 'deep' ? 2.4 : 1.7;
    ctx.beginPath();
    for (let x = 18; x < w - 18; x += 4) {
      const u = x / (w - 1);
      const endTaper = Math.pow(Math.sin(u * Math.PI), 0.58);
      const yTop = cy - endTaper * h * maxFrac * 0.72;
      if (x === 18) ctx.moveTo(x, yTop);
      else ctx.lineTo(x, yTop);
    }
    ctx.stroke();
  }

  // Subtle recessed inner anatomical cue strictly inside the deep AO core (100% flush)
  if (spec.tier === 'deep' && spec.cue === 'bone') {
    // Pale ivory-cream rib/bone gleam recessed inside the central dark cavity
    const boneGrad = ctx.createLinearGradient(-w * 0.28, 0, w * 0.28, 0);
    boneGrad.addColorStop(0.0, 'rgba(232, 220, 196, 0.0)');
    boneGrad.addColorStop(0.2, 'rgba(238, 226, 200, 0.68)');
    boneGrad.addColorStop(0.5, 'rgba(246, 236, 214, 0.82)');
    boneGrad.addColorStop(0.8, 'rgba(238, 226, 200, 0.65)');
    boneGrad.addColorStop(1.0, 'rgba(232, 220, 196, 0.0)');
    ctx.save();
    ctx.translate(w * 0.5, cy);
    ctx.scale(1, (h * 0.055) / (w * 0.24));
    ctx.fillStyle = boneGrad;
    ctx.beginPath();
    ctx.arc(0, 0, w * 0.24, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    // Fine crimson kerf fissure across bone gleam
    ctx.strokeStyle = 'rgba(72, 6, 12, 0.88)';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(w * 0.30, cy + 0.5);
    ctx.lineTo(w * 0.70, cy - 0.5);
    ctx.stroke();
  } else if (spec.tier === 'deep' && spec.cue === 'visceral') {
    // Deep wet dark-crimson visceral core bulge sheen recessed inside AO cavity
    const viscGrad = ctx.createRadialGradient(0, 0, 2, 0, 0, w * 0.26);
    viscGrad.addColorStop(0.0, 'rgba(134, 14, 26, 0.78)');
    viscGrad.addColorStop(0.55, 'rgba(74, 5, 13, 0.56)');
    viscGrad.addColorStop(1.0, 'rgba(22, 2, 4, 0.0)');
    ctx.save();
    ctx.translate(w * 0.5, cy);
    ctx.scale(1, (h * 0.11) / (w * 0.26));
    ctx.fillStyle = viscGrad;
    ctx.beginPath();
    ctx.arc(0, 0, w * 0.26, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = 'rgba(255, 170, 178, 0.26)';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(w * 0.35, cy - 3);
    ctx.quadraticCurveTo(w * 0.5, cy - 6, w * 0.65, cy - 2);
    ctx.stroke();
  }

  tex.update();
  cache.textures.set(key, tex);

  const mat = buildWetWoundPBRMaterial(scene, `mat_wound_${key}`, tex, spec.tier);
  cache.materials.set(key, mat);
  return mat;
}

/**
 * Generates a cached 3-tier procedural Stab wound decal texture (256x256) and glossy wet
 * PBR/clearcoat material (allocated ONCE per scene & variant).
 */
export function getCachedStabWoundMaterial(
  scene: Scene,
  spec: StabWoundMaterialSpec
): PBRMaterial {
  const cache = getSceneWoundCache(scene);
  const key = `stab_${spec.edgeType}_${spec.tier}_${spec.cue}_${spec.hiltBruise ? 'hilt' : 'clean'}_${spec.isExit ? 'exit' : 'entry'}_g${(spec.gape ?? 1).toFixed(1)}`;
  const existing = cache.materials.get(key);
  if (existing) return existing;

  const size = 256;
  const tex = new DynamicTexture(`tex_wound_${key}`, { width: size, height: size }, scene, true);
  tex.hasAlpha = true;
  const ctx = tex.getContext() as unknown as CanvasRenderingContext2D;
  ctx.clearRect(0, 0, size, size);

  const cx = size * 0.5;
  const cy = size * 0.5;

  // Crisp fusiform / almond blade slit (Layer 3). NO broad radial halo: the subcutaneous bruise is its own
  // translucent skin-only layer (stabDecalLayers.ts), so the slit never reads as a blurry smudge.
  // +U (canvas +X) = sharp cutting-edge apex; -U = spine (blunted for single-edged / serrated blades).
  const gape = Math.max(0.5, Math.min(1.8, spec.gape ?? 1));
  const halfLen = spec.edgeType === 'round' ? size * 0.1 : size * 0.4;
  const tierGap = spec.tier === 'superficial' ? 0.026 : spec.tier === 'moderate' ? 0.046 : 0.064;
  const halfGap = size * tierGap * gape * (spec.isExit ? 1.12 : 1);
  const blunt = spec.edgeType === 'single' || spec.edgeType === 'serrated' ? 0.62 : 0;

  const fusiform = (hl: number, hg: number): void => {
    ctx.beginPath();
    if (spec.edgeType === 'round') {
      ctx.ellipse(cx, cy, hl, Math.max(hg, hl * 0.8), 0, 0, Math.PI * 2);
      ctx.closePath();
      return;
    }
    const k = 1.33; // cubic controls at 1.33 x gape -> max opening = gape
    if (blunt <= 0) {
      ctx.moveTo(cx - hl, cy);
      ctx.bezierCurveTo(cx - hl * 0.5, cy - hg * k, cx + hl * 0.5, cy - hg * k, cx + hl, cy);
      ctx.bezierCurveTo(cx + hl * 0.5, cy + hg * k, cx - hl * 0.5, cy + hg * k, cx - hl, cy);
    } else {
      const bh = hg * blunt;
      ctx.moveTo(cx + hl, cy);
      ctx.bezierCurveTo(cx + hl * 0.45, cy - hg * k, cx - hl * 0.55, cy - hg * 1.12, cx - hl, cy - bh);
      ctx.quadraticCurveTo(cx - hl - bh * 0.9, cy, cx - hl, cy + bh);
      ctx.bezierCurveTo(cx - hl * 0.55, cy + hg * 1.12, cx + hl * 0.45, cy + hg * k, cx + hl, cy);
    }
    ctx.closePath();
  };

  // 1. Narrow feathered dermal margin hugging the slit (translucent, tight)
  ctx.save();
  ctx.shadowColor = 'rgba(150, 22, 34, 0.45)';
  ctx.shadowBlur = 5;
  ctx.fillStyle = 'rgba(150, 26, 36, 0.3)';
  fusiform(halfLen + 7, halfGap * 1.9 + 3);
  ctx.fill();
  ctx.restore();
  // 2. Exit: slightly everted fresh lips
  if (spec.isExit) {
    ctx.fillStyle = 'rgba(160, 26, 36, 0.62)';
    fusiform(halfLen + 4, halfGap * 1.65 + 2);
    ctx.fill();
  }
  // 3. Clean fresh-red dermal lips
  ctx.fillStyle = 'rgba(172, 22, 33, 0.97)';
  fusiform(halfLen + 2, halfGap * 1.4 + 1.5);
  ctx.fill();
  // 4. Recessed wound wall (deep ruby-crimson)
  ctx.fillStyle = 'rgba(70, 6, 14, 0.99)';
  fusiform(halfLen - 1, halfGap * 1.02 + 0.6);
  ctx.fill();
  // 5. Dark recessed core (depth shading, not black ink)
  const coreGrad = ctx.createRadialGradient(cx, cy, 1, cx, cy, Math.max(6, halfLen * 0.9));
  coreGrad.addColorStop(0, 'rgba(16, 1, 4, 1)');
  coreGrad.addColorStop(0.6, 'rgba(34, 3, 8, 1)');
  coreGrad.addColorStop(1, 'rgba(58, 5, 12, 0.99)');
  ctx.fillStyle = coreGrad;
  fusiform(Math.max(4, halfLen - 5), halfGap * (spec.tier === 'superficial' ? 0.45 : 0.62));
  ctx.fill();
  if (spec.cue === 'visceral' && spec.tier === 'deep') {
    ctx.fillStyle = 'rgba(120, 12, 24, 0.4)';
    fusiform(Math.max(3, halfLen * 0.45), halfGap * 0.28);
    ctx.fill();
  }
  // 6. Wet specular glint along the upper lip
  if (spec.edgeType !== 'round') {
    ctx.strokeStyle = 'rgba(255, 190, 196, 0.34)';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(cx - halfLen * 0.6, cy - halfGap * 1.1);
    ctx.quadraticCurveTo(cx, cy - halfGap * 1.55, cx + halfLen * 0.6, cy - halfGap * 1.0);
    ctx.stroke();
  }
  // 7. Serrated spine: small drag notches at the blunt end
  if (spec.edgeType === 'serrated') {
    ctx.fillStyle = 'rgba(120, 12, 22, 0.85)';
    for (let i = 0; i < 4; i++) {
      ctx.beginPath();
      ctx.arc(cx - halfLen - 2 - (i % 2) * 3, cy - halfGap * 0.9 + i * halfGap * 0.6, 1.8, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  tex.update();
  cache.textures.set(key, tex);

  const mat = buildWetWoundPBRMaterial(scene, `mat_wound_${key}`, tex, spec.tier);
  // Stab slit layer (Layer 3): wet low-roughness PBR, the TOP of the hierarchy (bruise -2 < soak -3 < flow -4)
  mat.roughness = spec.tier === 'superficial' ? 0.14 : spec.tier === 'moderate' ? 0.1 : 0.07;
  mat.clearCoat.roughness = 0.06;
  mat.zOffset = STAB_DECAL_Z_OFFSET.woundSlit;
  mat.disableDepthWrite = true;
  mat.backFaceCulling = false;
  cache.materials.set(key, mat);
  return mat;
}

/**
 * Decal layer polygon offsets (more negative = drawn on top). Shared by every stab decal layer so the 3-layer
 * hierarchy is fixed and never z-fights on mobile WebGL depth buffers:
 * Layer 1 bruise (skin) / cloth soak (garment) < Layer 2 rivulets < Layer 3 wound slit / fabric tear.
 */
export const STAB_DECAL_Z_OFFSET = {
  bruise: -2,
  bloodStain: -3,
  flow: -4,
  woundSlit: -6,
} as const;

/**
 * Safely disposes a wound mesh without destroying shared cached PBR materials or DynamicTextures.
 */
export function disposeWoundMeshSafely(mesh: AbstractMesh | null | undefined): void {
  if (!mesh || mesh.isDisposed()) return;
  const mat = mesh.material;
  const meta =
    mat?.metadata && typeof mat.metadata === 'object'
      ? (mat.metadata as { usesCachedTexture?: boolean; isSharedCachedMaterial?: boolean })
      : null;

  if (meta?.isSharedCachedMaterial) {
    mesh.material = null;
    mesh.dispose(false, false);
    return;
  }

  if (meta?.usesCachedTexture) {
    if (mat instanceof StandardMaterial) {
      mat.diffuseTexture = null;
      mat.emissiveTexture = null;
    } else if (mat instanceof PBRMaterial) {
      mat.albedoTexture = null;
      mat.emissiveTexture = null;
    }
  }
  mesh.dispose(false, true);
}
