import { DynamicTexture, PBRMaterial, Scene, Texture } from '@babylonjs/core';
import type { EnvironmentQualityMode } from '../types';

/**
 * Shared canvas-based procedural PBR generator for every environment preset.
 *
 * One `sample(u, v, texel)` callback per pixel fills albedo + height (-> tangent-space bump) + roughness/metal/AO
 * (+ optional emissive) in a single pass. All noise helpers are periodic so every map tiles seamlessly.
 * Packing matches Babylon's metallic workflow: R = AO, G = roughness, B = metallic.
 */

export type PbrTextureRole = 'hero' | 'prop';

/** Tier-scaled resolution: hero (ground) maps 1024px on High / 512px on Performance; props stay at 512px. */
export function pbrTextureSize(quality: EnvironmentQualityMode, role: PbrTextureRole = 'hero'): number {
  if (role === 'prop') return 512;
  return quality === 'high' ? 1024 : 512;
}

// ---------------------------------------------------------------------------
// Periodic noise toolkit
// ---------------------------------------------------------------------------

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0 || 1e-5));
  return t * t * (3 - 2 * t);
}

export function hash2(ix: number, iy: number, seed: number): number {
  let n = Math.imul(ix | 0, 374761393) ^ Math.imul(iy | 0, 668265263) ^ Math.imul(seed | 0, 1442695041);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function wrapInt(i: number, p: number): number {
  const m = i % p;
  return m < 0 ? m + p : m;
}

/** Tileable value noise in [0, 1]; `period` lattice cells span the unit square. */
export function tileNoise(u: number, v: number, period: number, seed: number): number {
  const x = u * period;
  const y = v * period;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  let fx = x - x0;
  let fy = y - y0;
  fx = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  fy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const ix0 = wrapInt(x0, period);
  const iy0 = wrapInt(y0, period);
  const ix1 = (ix0 + 1) % period;
  const iy1 = (iy0 + 1) % period;
  const a = hash2(ix0, iy0, seed);
  const b = hash2(ix1, iy0, seed);
  const c = hash2(ix0, iy1, seed);
  const d = hash2(ix1, iy1, seed);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

/** Anisotropic tileable value noise (different lattice periods along u and v, e.g. bark fibres / wood grain). */
export function tileNoiseXY(u: number, v: number, periodU: number, periodV: number, seed: number): number {
  const x = u * periodU;
  const y = v * periodV;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  let fx = x - x0;
  let fy = y - y0;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  const ix0 = wrapInt(x0, periodU);
  const iy0 = wrapInt(y0, periodV);
  const ix1 = (ix0 + 1) % periodU;
  const iy1 = (iy0 + 1) % periodV;
  const a = hash2(ix0, iy0, seed);
  const b = hash2(ix1, iy0, seed);
  const c = hash2(ix0, iy1, seed);
  const d = hash2(ix1, iy1, seed);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

/** Tileable fractal Brownian motion in [0, 1]. */
export function tileFbm(u: number, v: number, period: number, octaves: number, seed: number, gain = 0.5): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let p = period;
  for (let i = 0; i < octaves; i++) {
    sum += tileNoise(u, v, p, seed + i * 131) * amp;
    norm += amp;
    amp *= gain;
    p *= 2;
  }
  return sum / norm;
}

export interface CellSample {
  /** Distance to the nearest feature point (cell units). */
  f1: number;
  /** Distance to the second nearest feature point (cell units). */
  f2: number;
  /** Stable [0, 1) id of the nearest cell. */
  id: number;
  /** Offset from the nearest feature point (cell units). */
  dx: number;
  dy: number;
}

/** Tileable Worley / cellular noise. Writes into `out` to stay allocation-free in per-pixel loops. */
export function tileCellular(u: number, v: number, period: number, seed: number, out: CellSample): CellSample {
  const x = u * period;
  const y = v * period;
  const cx = Math.floor(x);
  const cy = Math.floor(y);
  let f1 = 9;
  let f2 = 9;
  let id = 0;
  let bdx = 0;
  let bdy = 0;
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const gx = cx + ox;
      const gy = cy + oy;
      const wx = wrapInt(gx, period);
      const wy = wrapInt(gy, period);
      const px = gx + hash2(wx, wy, seed);
      const py = gy + hash2(wx, wy, seed + 17);
      const dx = x - px;
      const dy = y - py;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d < f1) {
        f2 = f1;
        f1 = d;
        id = hash2(wx, wy, seed + 53);
        bdx = dx;
        bdy = dy;
      } else if (d < f2) {
        f2 = d;
      }
    }
  }
  out.f1 = f1;
  out.f2 = f2;
  out.id = id;
  out.dx = bdx;
  out.dy = bdy;
  return out;
}

export function newCellSample(): CellSample {
  return { f1: 0, f2: 0, id: 0, dx: 0, dy: 0 };
}

// ---------------------------------------------------------------------------
// Generator
// ---------------------------------------------------------------------------

/** Per-pixel output written by a sampler. Colors are 0..1 sRGB. */
export interface PbrTexel {
  r: number;
  g: number;
  b: number;
  /** Height 0..1 used to derive the tangent-space bump map. */
  height: number;
  roughness: number;
  metallic: number;
  ao: number;
  er: number;
  eg: number;
  eb: number;
}

export interface ProceduralPbrSpec {
  readonly name: string;
  readonly size: number;
  /** Height-to-normal slope gain (larger = deeper relief). */
  readonly bumpStrength?: number;
  /** Also produce an emissive map from texel.er/eg/eb. */
  readonly emissive?: boolean;
  /** Rectangular maps: height = size * aspect (e.g. 0.5 for a wide strip). */
  readonly aspect?: number;
  sample(u: number, v: number, texel: PbrTexel): void;
}

export interface ProceduralPbrSet {
  readonly albedo: DynamicTexture;
  readonly bump: DynamicTexture;
  readonly metallicRoughness: DynamicTexture;
  readonly emissive: DynamicTexture | null;
  setTiling(uScale: number, vScale: number): void;
  dispose(): void;
}

export function createCanvasTexture(
  scene: Scene,
  name: string,
  width: number,
  height: number,
  opts: { alpha?: boolean; wrap?: boolean; mipmaps?: boolean } = {}
): DynamicTexture {
  const tex = new DynamicTexture(
    name,
    { width, height },
    scene,
    opts.mipmaps ?? true,
    Texture.TRILINEAR_SAMPLINGMODE
  );
  tex.hasAlpha = !!opts.alpha;
  const mode = opts.wrap === false ? Texture.CLAMP_ADDRESSMODE : Texture.WRAP_ADDRESSMODE;
  tex.wrapU = mode;
  tex.wrapV = mode;
  tex.anisotropicFilteringLevel = 4;
  return tex;
}

export function canvasContext(tex: DynamicTexture): CanvasRenderingContext2D {
  return tex.getContext() as unknown as CanvasRenderingContext2D;
}

function to8(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 255 : (v * 255 + 0.5) | 0;
}

export function createProceduralPbr(scene: Scene, spec: ProceduralPbrSpec): ProceduralPbrSet {
  const w = spec.size;
  const h = Math.max(4, Math.round(spec.size * (spec.aspect ?? 1)));
  const albedo = createCanvasTexture(scene, `${spec.name}_albedo`, w, h);
  const bump = createCanvasTexture(scene, `${spec.name}_bump`, w, h);
  const mr = createCanvasTexture(scene, `${spec.name}_mr`, w, h);
  const emissive = spec.emissive ? createCanvasTexture(scene, `${spec.name}_emissive`, w, h) : null;
  bump.gammaSpace = false;
  mr.gammaSpace = false;

  const aCtx = canvasContext(albedo);
  const mCtx = canvasContext(mr);
  const aImg = aCtx.createImageData(w, h);
  const mImg = mCtx.createImageData(w, h);
  const eCtx = emissive ? canvasContext(emissive) : null;
  const eImg = eCtx ? eCtx.createImageData(w, h) : null;
  const heights = new Float32Array(w * h);

  const t: PbrTexel = { r: 0, g: 0, b: 0, height: 0, roughness: 1, metallic: 0, ao: 1, er: 0, eg: 0, eb: 0 };
  const ad = aImg.data;
  const md = mImg.data;
  const ed = eImg ? eImg.data : null;

  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      t.r = 0.5;
      t.g = 0.5;
      t.b = 0.5;
      t.height = 0.5;
      t.roughness = 0.8;
      t.metallic = 0;
      t.ao = 1;
      t.er = 0;
      t.eg = 0;
      t.eb = 0;
      spec.sample(u, v, t);
      const p = y * w + x;
      const i = p * 4;
      ad[i] = to8(t.r);
      ad[i + 1] = to8(t.g);
      ad[i + 2] = to8(t.b);
      ad[i + 3] = 255;
      md[i] = to8(t.ao);
      md[i + 1] = to8(t.roughness);
      md[i + 2] = to8(t.metallic);
      md[i + 3] = 255;
      if (ed) {
        ed[i] = to8(t.er);
        ed[i + 1] = to8(t.eg);
        ed[i + 2] = to8(t.eb);
        ed[i + 3] = 255;
      }
      heights[p] = t.height;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  mCtx.putImageData(mImg, 0, 0);
  albedo.update(true);
  mr.update(true);
  if (eCtx && eImg && emissive) {
    eCtx.putImageData(eImg, 0, 0);
    emissive.update(true);
  }

  // Tangent-space normal map from the height field (wrapping central differences -> seamless)
  const strength = (spec.bumpStrength ?? 2.5) * (w / 256);
  const bCtx = canvasContext(bump);
  const bImg = bCtx.createImageData(w, h);
  const bd = bImg.data;
  for (let y = 0; y < h; y++) {
    const ym = ((y - 1 + h) % h) * w;
    const yp = ((y + 1) % h) * w;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const xm = (x - 1 + w) % w;
      const xp = (x + 1) % w;
      const dx = (heights[row + xm] - heights[row + xp]) * strength;
      const dy = (heights[ym + x] - heights[yp + x]) * strength;
      const inv = 1 / Math.sqrt(dx * dx + dy * dy + 1);
      const i = (row + x) * 4;
      bd[i] = to8(dx * inv * 0.5 + 0.5);
      bd[i + 1] = to8(dy * inv * 0.5 + 0.5);
      bd[i + 2] = to8(inv * 0.5 + 0.5);
      bd[i + 3] = 255;
    }
  }
  bCtx.putImageData(bImg, 0, 0);
  bump.update(true);

  const all = emissive ? [albedo, bump, mr, emissive] : [albedo, bump, mr];
  return {
    albedo,
    bump,
    metallicRoughness: mr,
    emissive,
    setTiling(uScale: number, vScale: number): void {
      for (const tex of all) {
        tex.uScale = uScale;
        tex.vScale = vScale;
      }
    },
    dispose(): void {
      for (const tex of all) tex.dispose();
    },
  };
}

export interface ApplyPbrOptions {
  readonly bumpLevel?: number;
  readonly environmentIntensity?: number;
  /** Keep the albedo texture but override roughness/metal with scalar values (e.g. wet sand). */
  readonly scalarRoughness?: number;
}

/** Wires a procedural set into a PBRMaterial using the AO/Roughness/Metal packed map. */
export function applyPbrSet(mat: PBRMaterial, set: ProceduralPbrSet, opts: ApplyPbrOptions = {}): PBRMaterial {
  mat.albedoTexture = set.albedo;
  mat.bumpTexture = set.bump;
  mat.bumpTexture.level = opts.bumpLevel ?? 0.8;
  if (opts.scalarRoughness !== undefined) {
    mat.metallicTexture = null;
    mat.metallic = 0;
    mat.roughness = opts.scalarRoughness;
  } else {
    mat.metallicTexture = set.metallicRoughness;
    mat.useAmbientOcclusionFromMetallicTextureRed = true;
    mat.useRoughnessFromMetallicTextureGreen = true;
    mat.useMetallnessFromMetallicTextureBlue = true;
    mat.useRoughnessFromMetallicTextureAlpha = false;
    mat.metallic = 1;
    mat.roughness = 1;
  }
  if (set.emissive) {
    mat.emissiveTexture = set.emissive;
  }
  if (opts.environmentIntensity !== undefined) {
    mat.environmentIntensity = opts.environmentIntensity;
  }
  return mat;
}

/** Alpha "card" texture painted with the 2D canvas API (leaf clusters, fern fronds, palm fronds, foam lace). */
export function createCardTexture(
  scene: Scene,
  name: string,
  width: number,
  height: number,
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
  wrap = false
): DynamicTexture {
  const tex = createCanvasTexture(scene, name, width, height, { alpha: true, wrap });
  const ctx = canvasContext(tex);
  ctx.clearRect(0, 0, width, height);
  draw(ctx, width, height);
  tex.update(true);
  return tex;
}

/** Writes an RGBA buffer produced per pixel into a (possibly alpha) DynamicTexture. */
export function fillTexturePixels(
  tex: DynamicTexture,
  width: number,
  height: number,
  fn: (u: number, v: number, out: Float32Array) => void
): void {
  const ctx = canvasContext(tex);
  const img = ctx.createImageData(width, height);
  const d = img.data;
  const px = new Float32Array(4);
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    for (let x = 0; x < width; x++) {
      px[0] = 0;
      px[1] = 0;
      px[2] = 0;
      px[3] = 1;
      fn((x + 0.5) / width, v, px);
      const i = (y * width + x) * 4;
      d[i] = to8(px[0]);
      d[i + 1] = to8(px[1]);
      d[i + 2] = to8(px[2]);
      d[i + 3] = to8(px[3]);
    }
  }
  ctx.putImageData(img, 0, 0);
  tex.update(true);
}
