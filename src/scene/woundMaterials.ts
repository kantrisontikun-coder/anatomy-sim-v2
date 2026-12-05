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
  const key = `stab_${spec.edgeType}_${spec.tier}_${spec.cue}_${spec.hiltBruise ? 'hilt' : 'clean'}_${spec.isExit ? 'exit' : 'entry'}`;
  const existing = cache.materials.get(key);
  if (existing) return existing;

  const size = 256;
  const tex = new DynamicTexture(`tex_wound_${key}`, { width: size, height: size }, scene, true);
  tex.hasAlpha = true;
  const ctx = tex.getContext();
  ctx.clearRect(0, 0, size, size);

  const cx = size * 0.5;
  const cy = size * 0.5;

  // NOTE: no baked purple bruise here — the subcutaneous bruise is a separate skin-only decal layer
  // (stabDecalLayers.ts) so the slit texture only carries the wound itself.

  // Soft dark crimson/venous-arterial hemorrhagic halo scaled to depth tier (matching Gun)
  const haloRadius =
    spec.tier === 'superficial'
      ? size * 0.28
      : spec.isExit
        ? size * 0.43
        : spec.tier === 'deep'
          ? size * 0.41
          : size * 0.36;
  const haloGrad = ctx.createRadialGradient(cx, cy, 3, cx, cy, haloRadius);
  haloGrad.addColorStop(0.0, spec.tier === 'superficial' ? 'rgba(130, 14, 22, 0.88)' : 'rgba(115, 10, 16, 0.94)');
  haloGrad.addColorStop(0.44, spec.tier === 'superficial' ? 'rgba(98, 12, 20, 0.48)' : 'rgba(78, 6, 12, 0.68)');
  haloGrad.addColorStop(0.76, 'rgba(54, 4, 9, 0.25)');
  haloGrad.addColorStop(1.0, 'rgba(48, 4, 8, 0.0)');
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(1, spec.edgeType === 'round' ? 0.9 : spec.isExit ? 0.7 : spec.tier === 'deep' ? 0.64 : 0.52);
  ctx.fillStyle = haloGrad;
  ctx.beginPath();
  ctx.arc(0, 0, haloRadius, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Exit wound radiating everted smear droplets
  if (spec.isExit) {
    ctx.fillStyle = 'rgba(110, 8, 15, 0.86)';
    for (let i = 0; i < 8; i++) {
      const ang = (i / 8) * Math.PI * 2 + 0.35;
      const dist = size * (0.24 + (i % 3) * 0.055);
      const sx = cx + Math.cos(ang) * dist;
      const sy = cy + Math.sin(ang) * dist * 0.72;
      ctx.beginPath();
      ctx.arc(sx, sy, 4.2 + (i % 3) * 2.0, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Depth-tier gaping multiplier so superficial / moderate / deep are unmistakable
  const gapeMult = spec.tier === 'superficial' ? 0.48 : spec.tier === 'moderate' ? 1.05 : 1.52;

  const drawSlitShape = (
    halfLen: number,
    halfGap: number,
    bluntHalf: number,
    fillStyle: string | CanvasGradient
  ): void => {
    ctx.fillStyle = fillStyle;
    ctx.beginPath();
    if (spec.edgeType === 'round') {
      ctx.arc(cx, cy, halfGap * 1.45, 0, Math.PI * 2);
    } else if (spec.edgeType === 'double') {
      ctx.moveTo(cx - halfLen, cy);
      ctx.quadraticCurveTo(cx, cy - halfGap, cx + halfLen, cy);
      ctx.quadraticCurveTo(cx, cy + halfGap, cx - halfLen, cy);
    } else {
      ctx.moveTo(cx + halfLen, cy);
      ctx.quadraticCurveTo(cx + halfLen * 0.12, cy - halfGap, cx - halfLen + 4, cy - bluntHalf);
      ctx.quadraticCurveTo(cx - halfLen - 6, cy, cx - halfLen + 4, cy + bluntHalf);
      ctx.quadraticCurveTo(cx + halfLen * 0.12, cy + halfGap, cx + halfLen, cy);
    }
    ctx.closePath();
    ctx.fill();
  };

  const baseLen = spec.edgeType === 'round' ? size * 0.14 : size * (spec.tier === 'superficial' ? 0.31 : 0.38);
  const baseGap =
    (spec.edgeType === 'round' ? size * 0.105 : size * (spec.isExit ? 0.088 : 0.072)) * gapeMult;
  const baseBlunt = size * (spec.isExit ? 0.044 : 0.036) * gapeMult;

  if (spec.tier === 'superficial') {
    // Tier 1: tight narrow hairline slit, dark crimson margins
    drawSlitShape(baseLen + 4, baseGap * 1.55, baseBlunt * 1.4, 'rgba(130, 14, 24, 0.92)');
    drawSlitShape(baseLen, baseGap * 0.72, baseBlunt * 0.65, 'rgba(42, 4, 8, 0.99)');
  } else if (spec.tier === 'moderate') {
    // Tier 2: flush dark bruised dermal rim -> glossy dark-crimson lip -> recessed wall -> near-black AO slit core
    drawSlitShape(baseLen + 8, baseGap * 1.48, baseBlunt * 1.50, 'rgba(82, 12, 22, 0.94)');
    drawSlitShape(baseLen + 5, baseGap * 1.20, baseBlunt * 1.22, 'rgba(118, 10, 16, 0.98)');
    drawSlitShape(baseLen + 2, baseGap * 0.92, baseBlunt * 0.92, 'rgba(52, 4, 8, 0.99)');
    const coreGrad = ctx.createRadialGradient(cx, cy, 1, cx, cy, baseLen * 0.85);
    coreGrad.addColorStop(0.0, 'rgba(10, 2, 4, 1.0)');
    coreGrad.addColorStop(0.7, 'rgba(32, 3, 6, 0.99)');
    coreGrad.addColorStop(1.0, 'rgba(58, 5, 10, 0.98)');
    drawSlitShape(baseLen - 2, baseGap * 0.56, baseBlunt * 0.52, coreGrad);
  } else {
    // Tier 3: flush dark bruised dermal rim -> glossy dark-crimson arterial/venous lip -> recessed wall -> near-black AO slit core
    drawSlitShape(baseLen + 11, baseGap * 1.48, baseBlunt * 1.48, 'rgba(82, 12, 22, 0.94)');
    drawSlitShape(baseLen + 6, baseGap * 1.22, baseBlunt * 1.22, 'rgba(118, 10, 16, 0.98)');
    drawSlitShape(baseLen + 2, baseGap * 0.94, baseBlunt * 0.94, 'rgba(52, 4, 8, 0.99)');
    const aoGrad = ctx.createRadialGradient(cx, cy, 2, cx, cy, baseLen * 0.86);
    aoGrad.addColorStop(0.0, 'rgba(10, 2, 4, 1.0)');
    aoGrad.addColorStop(0.55, 'rgba(24, 2, 5, 1.0)');
    aoGrad.addColorStop(1.0, 'rgba(54, 4, 9, 0.99)');
    drawSlitShape(baseLen - 3, baseGap * 0.64, baseBlunt * 0.60, aoGrad);

    // Subtle dark-crimson wet sheen inside recessed core (zero yellow/ivory blobs)
    if (spec.cue === 'visceral') {
      const rx = Math.max(5, baseLen * 0.42);
      const ry = Math.max(4, baseGap * 0.36);
      const viscGrad = ctx.createRadialGradient(0, 0, 1, 0, 0, rx);
      viscGrad.addColorStop(0.0, 'rgba(110, 10, 20, 0.68)');
      viscGrad.addColorStop(0.7, 'rgba(52, 4, 9, 0.42)');
      viscGrad.addColorStop(1.0, 'rgba(12, 1, 3, 0.0)');
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(1, ry / rx);
      ctx.fillStyle = viscGrad;
      ctx.beginPath();
      ctx.arc(0, 0, rx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  // Wet specular rim highlight along upper lip (glossy dark blood)
  if (spec.edgeType !== 'round') {
    ctx.strokeStyle = 'rgba(235, 155, 165, 0.30)';
    ctx.lineWidth = spec.tier === 'deep' ? 2.2 : 1.6;
    ctx.beginPath();
    ctx.moveTo(cx - baseLen * 0.62, cy - baseGap * 0.62);
    ctx.quadraticCurveTo(cx, cy - baseGap * 1.16, cx + baseLen * 0.62, cy - baseGap * 0.56);
    ctx.stroke();
  } else {
    // Radiating micro-splits for circular ice-pick puncture
    ctx.strokeStyle = 'rgba(118, 9, 16, 0.90)';
    ctx.lineWidth = 2.0;
    for (let i = 0; i < 4; i++) {
      const a = (i * Math.PI) / 2 + 0.4;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * baseGap * 0.5, cy + Math.sin(a) * baseGap * 0.5);
      ctx.lineTo(cx + Math.cos(a) * baseGap * 1.75, cy + Math.sin(a) * baseGap * 1.75);
      ctx.stroke();
    }
  }

  // Serrated spine drag abrasions at blunt (-X) corner
  if (spec.edgeType === 'serrated') {
    ctx.fillStyle = 'rgba(156, 16, 26, 0.92)';
    for (let i = 0; i < 6; i++) {
      const sx = cx - baseLen - 3 - (i % 2) * 5;
      const sy = cy - baseBlunt * 1.8 + i * (baseBlunt * 0.72);
      ctx.beginPath();
      ctx.arc(sx, sy, 3.0, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Thin moist red rim hugging the dark-crimson inner core (wet tissue edge)
  if (spec.edgeType !== 'round') {
    ctx.strokeStyle = 'rgba(176, 22, 30, 0.82)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(cx + baseLen, cy);
    ctx.quadraticCurveTo(cx, cy - baseGap * 1.02, cx - baseLen + 4, cy - baseBlunt * 0.95);
    ctx.moveTo(cx + baseLen, cy);
    ctx.quadraticCurveTo(cx, cy + baseGap * 1.02, cx - baseLen + 4, cy + baseBlunt * 0.95);
    ctx.stroke();
  } else {
    ctx.strokeStyle = 'rgba(176, 22, 30, 0.82)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(cx, cy, baseGap * 1.5, 0, Math.PI * 2);
    ctx.stroke();
  }

  tex.update();
  cache.textures.set(key, tex);

  const mat = buildWetWoundPBRMaterial(scene, `mat_wound_${key}`, tex, spec.tier);
  // Stab slit layer: wet low-roughness PBR, sits above the bruise (-2) and below blood stains (-6)
  mat.roughness = spec.tier === 'superficial' ? 0.14 : spec.tier === 'moderate' ? 0.1 : 0.07;
  mat.clearCoat.roughness = 0.06;
  mat.zOffset = STAB_DECAL_Z_OFFSET.woundSlit;
  mat.disableDepthWrite = true;
  mat.backFaceCulling = false;
  cache.materials.set(key, mat);
  return mat;
}

/**
 * Decal layer polygon offsets (more negative = drawn on top). Shared by every stab decal layer so the
 * hierarchy bruise < wound slit < blood stain is fixed and never z-fights on mobile WebGL depth buffers.
 */
export const STAB_DECAL_Z_OFFSET = {
  bruise: -2,
  woundSlit: -4,
  bloodStain: -6,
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
