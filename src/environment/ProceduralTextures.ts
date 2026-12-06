import { DynamicTexture, Scene, Texture } from '@babylonjs/core';

export interface PbrTextureSet {
  readonly albedo: DynamicTexture;
  readonly normal: DynamicTexture;
  readonly metallicRoughness: DynamicTexture;
  readonly emissive?: DynamicTexture;
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Deterministic Periodic Noise Helpers (100% seamless tiling, zero external I/O)
// ---------------------------------------------------------------------------

function hash2i(ix: number, iy: number, seed: number): number {
  let n = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) * 1274126177;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function fade(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / Math.max(1e-5, e1 - e0));
  return t * t * (3 - 2 * t);
}

function periodicNoise(u: number, v: number, period: number, seed: number): number {
  const x = u * period;
  const y = v * period;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = fade(x - x0);
  const fy = fade(y - y0);

  const ix0 = ((x0 % period) + period) % period;
  const iy0 = ((y0 % period) + period) % period;
  const ix1 = (ix0 + 1) % period;
  const iy1 = (iy0 + 1) % period;

  const n00 = hash2i(ix0, iy0, seed);
  const n10 = hash2i(ix1, iy0, seed);
  const n01 = hash2i(ix0, iy1, seed);
  const n11 = hash2i(ix1, iy1, seed);

  return lerp(lerp(n00, n10, fx), lerp(n01, n11, fx), fy);
}

function periodicFbm(
  u: number,
  v: number,
  basePeriod: number,
  octaves: number,
  seed: number
): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let period = basePeriod;
  for (let i = 0; i < octaves; i++) {
    sum += periodicNoise(u, v, period, seed + i * 97) * amp;
    norm += amp;
    amp *= 0.5;
    period *= 2;
  }
  return sum / Math.max(1e-5, norm);
}

function createCanvasTexture(
  scene: Scene,
  name: string,
  size: number,
  hasAlpha = false,
  wrap = true
): DynamicTexture {
  const tex = new DynamicTexture(name, { width: size, height: size }, scene, true, Texture.TRILINEAR_SAMPLINGMODE);
  tex.hasAlpha = hasAlpha;
  if (wrap) {
    tex.wrapU = Texture.WRAP_ADDRESSMODE;
    tex.wrapV = Texture.WRAP_ADDRESSMODE;
  } else {
    tex.wrapU = Texture.CLAMP_ADDRESSMODE;
    tex.wrapV = Texture.CLAMP_ADDRESSMODE;
  }
  tex.anisotropicFilteringLevel = 8;
  return tex;
}

function get2dContext(tex: DynamicTexture): CanvasRenderingContext2D {
  return tex.getContext() as unknown as CanvasRenderingContext2D;
}

function buildNormalTextureFromHeights(
  scene: Scene,
  name: string,
  heights: Float32Array,
  size: number,
  strength: number
): DynamicTexture {
  const tex = createCanvasTexture(scene, name, size, false, true);
  const ctx = get2dContext(tex);
  const img = ctx.createImageData(size, size);
  const data = img.data;

  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    const row = y * size;
    const rowM = ym * size;
    const rowP = yp * size;

    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;

      const hL = heights[row + xm];
      const hR = heights[row + xp];
      const hU = heights[rowM + x];
      const hD = heights[rowP + x];

      const dx = (hL - hR) * strength;
      const dy = (hU - hD) * strength;
      const dz = 1.0;
      const invLen = 1 / Math.hypot(dx, dy, dz);

      const idx = (row + x) * 4;
      data[idx] = Math.round((dx * invLen * 0.5 + 0.5) * 255);
      data[idx + 1] = Math.round((dy * invLen * 0.5 + 0.5) * 255);
      data[idx + 2] = Math.round((dz * invLen * 0.5 + 0.5) * 255);
      data[idx + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
  tex.update(true);
  return tex;
}

function disposeSet(
  albedo: DynamicTexture,
  normal: DynamicTexture,
  metallicRoughness: DynamicTexture,
  emissive?: DynamicTexture
): () => void {
  return () => {
    albedo.dispose();
    normal.dispose();
    metallicRoughness.dispose();
    emissive?.dispose();
  };
}

// ---------------------------------------------------------------------------
// 1. BEACH TEXTURES (Rippled Wet/Dry Sand, Ocean Normal, Shore Foam, Rock)
// ---------------------------------------------------------------------------

export function createBeachSandTextures(scene: Scene, size = 512): PbrTextureSet {
  const albedo = createCanvasTexture(scene, 'env_beach_sand_albedo', size);
  const mr = createCanvasTexture(scene, 'env_beach_sand_mr', size);
  const heights = new Float32Array(size * size);

  const aCtx = get2dContext(albedo);
  const aImg = aCtx.createImageData(size, size);
  const aData = aImg.data;

  const mCtx = get2dContext(mr);
  const mImg = mCtx.createImageData(size, size);
  const mData = mImg.data;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const p = idx * 4;

      const macro = periodicFbm(u, v, 4, 4, 11);
      const grain = periodicNoise(u, v, 64, 29) * 0.65 + periodicNoise(u, v, 128, 43) * 0.35;
      const rippleWarp = periodicFbm(u, v, 6, 3, 53) * 2.4;
      const ripple = Math.sin((v * 10 + u * 2) * Math.PI * 2 + rippleWarp) * 0.5 + 0.5;
      const dampPatch = smoothstep(0.56, 0.78, periodicFbm(u, v, 3, 3, 71));

      // Height combines wind/tidal ripples + fine sand grain
      const h = ripple * 0.58 + macro * 0.25 + grain * 0.17;
      heights[idx] = h;

      // Warm coastal sand palette darkened naturally in damp tide patches
      const shade = 0.88 + ripple * 0.08 + (grain - 0.5) * 0.12 - dampPatch * 0.24;
      const r = clamp01(0.76 * shade + macro * 0.06);
      const g = clamp01(0.67 * shade + macro * 0.05);
      const b = clamp01(0.53 * shade + macro * 0.03);

      aData[p] = Math.round(r * 255);
      aData[p + 1] = Math.round(g * 255);
      aData[p + 2] = Math.round(b * 255);
      aData[p + 3] = 255;

      // R = AO, G = Roughness (damp sand ~0.24, dry sand ~0.84), B = Metallic (0)
      const ao = clamp01(0.76 + ripple * 0.24);
      const rough = lerp(0.84 - grain * 0.08, 0.22, dampPatch);
      mData[p] = Math.round(ao * 255);
      mData[p + 1] = Math.round(clamp01(rough) * 255);
      mData[p + 2] = 0;
      mData[p + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  albedo.update(true);
  mCtx.putImageData(mImg, 0, 0);
  mr.update(true);

  const normal = buildNormalTextureFromHeights(scene, 'env_beach_sand_normal', heights, size, 3.2);
  return { albedo, normal, metallicRoughness: mr, dispose: disposeSet(albedo, normal, mr) };
}

export function createOceanNormalTexture(scene: Scene, size = 512): DynamicTexture {
  const heights = new Float32Array(size * size);
  const twoPi = Math.PI * 2;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // Layered directional ocean swells + cross-wavelets for believable glints
      const w1 = Math.sin((u * 3 + v * 5) * twoPi) * 0.26;
      const w2 = Math.sin((u * 7 - v * 4) * twoPi + 1.1) * 0.18;
      const w3 = Math.sin((u * 11 + v * 9) * twoPi + 2.4) * 0.11;
      const w4 = Math.sin((-u * 15 + v * 13) * twoPi + 0.7) * 0.08;
      const chop = periodicFbm(u, v, 12, 4, 107) * 0.37;
      heights[y * size + x] = w1 + w2 + w3 + w4 + chop;
    }
  }

  return buildNormalTextureFromHeights(scene, 'env_beach_ocean_normal', heights, size, 4.6);
}

export function createShoreFoamTexture(scene: Scene, size = 256): DynamicTexture {
  const tex = createCanvasTexture(scene, 'env_beach_shore_foam', size, true, true);
  const ctx = get2dContext(tex);
  const img = ctx.createImageData(size, size);
  const data = img.data;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    // Taper foam softly at both v edges so strip blends cleanly into sand and sea
    const band = Math.sin(v * Math.PI);
    const bandMask = Math.pow(clamp01(band), 1.45);
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const n1 = periodicFbm(u, v, 8, 4, 151);
      const lacy = periodicNoise(u, v, 32, 163);
      const crest = smoothstep(0.32, 0.78, n1 * 0.72 + lacy * 0.28 + bandMask * 0.22);
      const alpha = clamp01(crest * bandMask * 0.88);

      const p = (y * size + x) * 4;
      data[p] = 242;
      data[p + 1] = 248;
      data[p + 2] = 252;
      data[p + 3] = Math.round(alpha * 255);
    }
  }

  ctx.putImageData(img, 0, 0);
  tex.update(true);
  return tex;
}

export function createCoastalRockTextures(scene: Scene, size = 256): PbrTextureSet {
  const albedo = createCanvasTexture(scene, 'env_beach_rock_albedo', size);
  const mr = createCanvasTexture(scene, 'env_beach_rock_mr', size);
  const heights = new Float32Array(size * size);

  const aCtx = get2dContext(albedo);
  const aImg = aCtx.createImageData(size, size);
  const mCtx = get2dContext(mr);
  const mImg = mCtx.createImageData(size, size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const p = idx * 4;

      const f1 = periodicFbm(u, v, 5, 4, 211);
      const ridge = 1 - Math.abs(periodicFbm(u, v, 8, 3, 223) * 2 - 1);
      const h = f1 * 0.6 + ridge * ridge * 0.4;
      heights[idx] = h;

      const base = 0.14 + h * 0.22;
      aImg.data[p] = Math.round(clamp01(base * 1.02) * 255);
      aImg.data[p + 1] = Math.round(clamp01(base * 0.99) * 255);
      aImg.data[p + 2] = Math.round(clamp01(base * 0.95) * 255);
      aImg.data[p + 3] = 255;

      // Wet coastal stone sheen in recesses
      mImg.data[p] = Math.round(clamp01(0.55 + h * 0.45) * 255);
      mImg.data[p + 1] = Math.round(clamp01(0.52 + (1 - ridge) * 0.36) * 255);
      mImg.data[p + 2] = 0;
      mImg.data[p + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  albedo.update(true);
  mCtx.putImageData(mImg, 0, 0);
  mr.update(true);

  const normal = buildNormalTextureFromHeights(scene, 'env_beach_rock_normal', heights, size, 6.2);
  return { albedo, normal, metallicRoughness: mr, dispose: disposeSet(albedo, normal, mr) };
}

// ---------------------------------------------------------------------------
// 2. BAMBOO FOREST TEXTURES (Moss/Leaf Earth, Segmented Culm, Leaf Cluster)
// ---------------------------------------------------------------------------

export function createForestFloorTextures(scene: Scene, size = 512): PbrTextureSet {
  const albedo = createCanvasTexture(scene, 'env_bamboo_floor_albedo', size);
  const mr = createCanvasTexture(scene, 'env_bamboo_floor_mr', size);
  const heights = new Float32Array(size * size);

  const aCtx = get2dContext(albedo);
  const aImg = aCtx.createImageData(size, size);
  const mCtx = get2dContext(mr);
  const mImg = mCtx.createImageData(size, size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const p = idx * 4;

      const soil = periodicFbm(u, v, 8, 4, 307);
      const mossMask = smoothstep(0.46, 0.72, periodicFbm(u, v, 4, 4, 317));
      const fine = periodicNoise(u, v, 64, 331);
      const damp = smoothstep(0.55, 0.82, periodicFbm(u, v, 3, 3, 349));

      // Rich loamy soil blended with lush woodland moss
      let r = lerp(0.16, 0.14, mossMask) + (soil - 0.5) * 0.08 + (fine - 0.5) * 0.04;
      let g = lerp(0.13, 0.25, mossMask) + (soil - 0.5) * 0.09 + (fine - 0.5) * 0.04;
      let b = lerp(0.09, 0.10, mossMask) + (soil - 0.5) * 0.05;

      const dampScale = 1 - damp * 0.26;
      r *= dampScale;
      g *= dampScale;
      b *= dampScale;

      aImg.data[p] = Math.round(clamp01(r) * 255);
      aImg.data[p + 1] = Math.round(clamp01(g) * 255);
      aImg.data[p + 2] = Math.round(clamp01(b) * 255);
      aImg.data[p + 3] = 255;

      heights[idx] = soil * 0.55 + mossMask * 0.28 + fine * 0.17;

      mImg.data[p] = Math.round(clamp01(0.65 + soil * 0.35) * 255);
      mImg.data[p + 1] = Math.round(clamp01(lerp(0.84, 0.42, damp) + mossMask * 0.08) * 255);
      mImg.data[p + 2] = 0;
      mImg.data[p + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);

  // Scatter subtle fallen golden-tan bamboo leaves onto the earth albedo
  for (let i = 0; i < 240; i++) {
    const lx = hash2i(i, 1, 353) * size;
    const ly = hash2i(i, 2, 359) * size;
    const angle = hash2i(i, 3, 367) * Math.PI * 2;
    const len = 10 + hash2i(i, 4, 373) * 16;
    const wid = 2.0 + hash2i(i, 5, 379) * 1.8;
    const tone = hash2i(i, 6, 383);

    aCtx.save();
    aCtx.translate(lx, ly);
    aCtx.rotate(angle);
    aCtx.fillStyle =
      tone > 0.55
        ? 'rgba(138, 118, 66, 0.58)'
        : tone > 0.25
          ? 'rgba(98, 92, 48, 0.52)'
          : 'rgba(164, 138, 80, 0.48)';
    aCtx.beginPath();
    aCtx.ellipse(0, 0, len * 0.5, wid * 0.5, 0, 0, Math.PI * 2);
    aCtx.fill();
    aCtx.restore();
  }

  albedo.update(true);
  mCtx.putImageData(mImg, 0, 0);
  mr.update(true);

  const normal = buildNormalTextureFromHeights(scene, 'env_bamboo_floor_normal', heights, size, 4.4);
  return { albedo, normal, metallicRoughness: mr, dispose: disposeSet(albedo, normal, mr) };
}

export function createBambooCulmTextures(scene: Scene, size = 256): PbrTextureSet {
  const albedo = createCanvasTexture(scene, 'env_bamboo_culm_albedo', size);
  const mr = createCanvasTexture(scene, 'env_bamboo_culm_mr', size);
  const heights = new Float32Array(size * size);

  const aCtx = get2dContext(albedo);
  const aImg = aCtx.createImageData(size, size);
  const mCtx = get2dContext(mr);
  const mImg = mCtx.createImageData(size, size);

  const segments = 5;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    const segPhase = (v * segments) % 1;
    // Prominent bamboo nodal ring + subtle sheath collar
    const nodeCenter = Math.min(segPhase, 1 - segPhase);
    const nodeRidge = Math.exp(-Math.pow(nodeCenter / 0.042, 2));
    const nodeGroove = Math.exp(-Math.pow((nodeCenter - 0.055) / 0.025, 2));
    const sheathBand = Math.exp(-Math.pow((segPhase - 0.08) / 0.055, 2));

    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const p = idx * 4;

      const fiber = periodicNoise(u, v * 0.15, 48, 401);
      const mottle = periodicFbm(u, v, 6, 3, 409);

      // Jade-olive bamboo stalk with pale dusty nodal collar & darker groove
      let r = 0.24 + mottle * 0.10 + fiber * 0.03 + sheathBand * 0.14 - nodeGroove * 0.10;
      let g = 0.42 + mottle * 0.14 + fiber * 0.04 + sheathBand * 0.11 - nodeGroove * 0.14;
      let b = 0.18 + mottle * 0.06 + sheathBand * 0.09 - nodeGroove * 0.07;

      aImg.data[p] = Math.round(clamp01(r) * 255);
      aImg.data[p + 1] = Math.round(clamp01(g) * 255);
      aImg.data[p + 2] = Math.round(clamp01(b) * 255);
      aImg.data[p + 3] = 255;

      heights[idx] = 0.5 + nodeRidge * 0.42 - nodeGroove * 0.24 + fiber * 0.06;

      // Natural waxy silica sheen on bamboo internodes, rougher on nodal sheath
      const rough = clamp01(0.36 + sheathBand * 0.34 + (1 - fiber) * 0.1);
      mImg.data[p] = Math.round(clamp01(0.92 - nodeGroove * 0.35) * 255);
      mImg.data[p + 1] = Math.round(rough * 255);
      mImg.data[p + 2] = 0;
      mImg.data[p + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  albedo.update(true);
  mCtx.putImageData(mImg, 0, 0);
  mr.update(true);

  const normal = buildNormalTextureFromHeights(scene, 'env_bamboo_culm_normal', heights, size, 5.2);
  return { albedo, normal, metallicRoughness: mr, dispose: disposeSet(albedo, normal, mr) };
}

export function createBambooLeafTexture(scene: Scene, size = 256): DynamicTexture {
  const tex = createCanvasTexture(scene, 'env_bamboo_leaf_alpha', size, true, false);
  const ctx = get2dContext(tex);
  ctx.clearRect(0, 0, size, size);

  const cx = size * 0.5;
  const baseY = size * 0.92;

  // Slender twig stem
  ctx.strokeStyle = '#3b572c';
  ctx.lineWidth = size * 0.016;
  ctx.beginPath();
  ctx.moveTo(cx, baseY);
  ctx.quadraticCurveTo(cx + size * 0.02, size * 0.52, cx - size * 0.01, size * 0.18);
  ctx.stroke();

  const leaves: Array<{ x: number; y: number; angle: number; len: number; wid: number; hue: string }> = [
    { x: cx, y: size * 0.78, angle: -2.35, len: size * 0.36, wid: size * 0.055, hue: '#3d6b2e' },
    { x: cx, y: size * 0.74, angle: -0.78, len: size * 0.38, wid: size * 0.056, hue: '#4a7c36' },
    { x: cx, y: size * 0.58, angle: -2.05, len: size * 0.42, wid: size * 0.062, hue: '#4e8338' },
    { x: cx, y: size * 0.54, angle: -1.05, len: size * 0.44, wid: size * 0.062, hue: '#598f3f' },
    { x: cx, y: size * 0.38, angle: -1.85, len: size * 0.38, wid: size * 0.054, hue: '#5d9642' },
    { x: cx, y: size * 0.36, angle: -1.28, len: size * 0.38, wid: size * 0.052, hue: '#477833' },
    { x: cx, y: size * 0.24, angle: -1.56, len: size * 0.32, wid: size * 0.048, hue: '#68a14a' },
  ];

  for (const lf of leaves) {
    ctx.save();
    ctx.translate(lf.x, lf.y);
    ctx.rotate(lf.angle);

    const grad = ctx.createLinearGradient(0, 0, lf.len, 0);
    grad.addColorStop(0, '#2a4d22');
    grad.addColorStop(0.55, lf.hue);
    grad.addColorStop(1, '#79ad55');

    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.quadraticCurveTo(lf.len * 0.38, -lf.wid, lf.len, 0);
    ctx.quadraticCurveTo(lf.len * 0.38, lf.wid, 0, 0);
    ctx.closePath();
    ctx.fill();

    // Fine central midrib
    ctx.strokeStyle = 'rgba(180, 224, 130, 0.36)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(2, 0);
    ctx.lineTo(lf.len * 0.88, 0);
    ctx.stroke();

    ctx.restore();
  }

  tex.update(true);
  return tex;
}

// ---------------------------------------------------------------------------
// 3. NEON CITY TEXTURES (Wet Puddle Asphalt, Sidewalk, Facade, Neon Signs)
// ---------------------------------------------------------------------------

export function createWetAsphaltTextures(scene: Scene, size = 512): PbrTextureSet {
  const albedo = createCanvasTexture(scene, 'env_neon_asphalt_albedo', size);
  const mr = createCanvasTexture(scene, 'env_neon_asphalt_mr', size);
  const heights = new Float32Array(size * size);

  const aCtx = get2dContext(albedo);
  const aImg = aCtx.createImageData(size, size);
  const mCtx = get2dContext(mr);
  const mImg = mCtx.createImageData(size, size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const p = idx * 4;

      const puddleField = periodicFbm(u, v, 3, 4, 503);
      // Distinct rain puddles with crisp wet margins
      const puddleMask = smoothstep(0.49, 0.62, puddleField);
      const dampHalo = smoothstep(0.38, 0.56, puddleField);

      const aggregate = periodicNoise(u, v, 96, 521) * 0.6 + periodicNoise(u, v, 192, 541) * 0.4;
      const grime = periodicFbm(u, v, 6, 3, 547);

      // Subtle weathered asphalt crack lines
      const crackN = Math.abs(periodicFbm(u, v, 10, 3, 557) * 2 - 1);
      const crack = 1 - smoothstep(0.015, 0.045, crackN);

      // Dark rain-soaked asphalt base; water puddles physically darken the porous substrate
      let base = 0.075 + grime * 0.055 + (aggregate - 0.5) * 0.045 - crack * 0.035;
      base *= lerp(1.0, 0.56, puddleMask);

      aImg.data[p] = Math.round(clamp01(base * 0.96) * 255);
      aImg.data[p + 1] = Math.round(clamp01(base * 1.0) * 255);
      aImg.data[p + 2] = Math.round(clamp01(base * 1.08) * 255);
      aImg.data[p + 3] = 255;

      // Flatten micro-aggregate normal completely inside standing water puddles for mirror reflections!
      const rawHeight = aggregate * 0.65 + grime * 0.25 - crack * 0.45;
      heights[idx] = lerp(rawHeight, 0.5, puddleMask * 0.96);

      // R = AO, G = Puddle Roughness Mask (0.055 inside puddles -> 0.34 damp -> 0.66 dry), B = Metallic (0)
      const rough = lerp(lerp(0.66, 0.34, dampHalo), 0.055, puddleMask);
      mImg.data[p] = Math.round(clamp01(0.75 + aggregate * 0.25 - crack * 0.3) * 255);
      mImg.data[p + 1] = Math.round(clamp01(rough) * 255);
      mImg.data[p + 2] = 0;
      mImg.data[p + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  albedo.update(true);
  mCtx.putImageData(mImg, 0, 0);
  mr.update(true);

  const normal = buildNormalTextureFromHeights(scene, 'env_neon_asphalt_normal', heights, size, 3.6);
  return { albedo, normal, metallicRoughness: mr, dispose: disposeSet(albedo, normal, mr) };
}

export function createSidewalkTextures(scene: Scene, size = 256): PbrTextureSet {
  const albedo = createCanvasTexture(scene, 'env_neon_sidewalk_albedo', size);
  const mr = createCanvasTexture(scene, 'env_neon_sidewalk_mr', size);
  const heights = new Float32Array(size * size);

  const aCtx = get2dContext(albedo);
  const aImg = aCtx.createImageData(size, size);
  const mCtx = get2dContext(mr);
  const mImg = mCtx.createImageData(size, size);

  const tiles = 4;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    const tv = (v * tiles) % 1;
    const jointV = tv < 0.032 || tv > 0.968 ? 1 : 0;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const tu = (u * tiles) % 1;
      const jointU = tu < 0.032 || tu > 0.968 ? 1 : 0;
      const joint = Math.max(jointU, jointV);

      const idx = y * size + x;
      const p = idx * 4;
      const grain = periodicFbm(u, v, 12, 3, 601);
      const damp = smoothstep(0.45, 0.72, periodicFbm(u, v, 3, 3, 613));

      let base = (0.17 + grain * 0.08 - joint * 0.09) * lerp(1.0, 0.68, damp);
      aImg.data[p] = Math.round(clamp01(base * 0.98) * 255);
      aImg.data[p + 1] = Math.round(clamp01(base * 1.0) * 255);
      aImg.data[p + 2] = Math.round(clamp01(base * 1.06) * 255);
      aImg.data[p + 3] = 255;

      heights[idx] = grain * 0.35 + (1 - joint) * 0.65;

      mImg.data[p] = Math.round(clamp01(1 - joint * 0.45) * 255);
      mImg.data[p + 1] = Math.round(clamp01(lerp(0.68, 0.24, damp)) * 255);
      mImg.data[p + 2] = 0;
      mImg.data[p + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  albedo.update(true);
  mCtx.putImageData(mImg, 0, 0);
  mr.update(true);

  const normal = buildNormalTextureFromHeights(scene, 'env_neon_sidewalk_normal', heights, size, 4.0);
  return { albedo, normal, metallicRoughness: mr, dispose: disposeSet(albedo, normal, mr) };
}

export function createBuildingFacadeTextures(scene: Scene, variant: number, size = 256): PbrTextureSet {
  const albedo = createCanvasTexture(scene, `env_neon_facade_albedo_${variant}`, size);
  const mr = createCanvasTexture(scene, `env_neon_facade_mr_${variant}`, size);
  const emissive = createCanvasTexture(scene, `env_neon_facade_emissive_${variant}`, size);
  const heights = new Float32Array(size * size);

  const aCtx = get2dContext(albedo);
  const mCtx = get2dContext(mr);
  const eCtx = get2dContext(emissive);

  // Base dark wet architectural concrete
  aCtx.fillStyle = variant === 0 ? '#181e27' : '#1b1a26';
  aCtx.fillRect(0, 0, size, size);

  // MetallicRoughness base: concrete matte (G ~ 195), non-metal (B ~ 15)
  mCtx.fillStyle = 'rgb(210, 195, 16)';
  mCtx.fillRect(0, 0, size, size);

  // Emissive base: black
  eCtx.fillStyle = '#000000';
  eCtx.fillRect(0, 0, size, size);

  heights.fill(0.72);

  const cols = variant === 0 ? 6 : 8;
  const rows = variant === 0 ? 10 : 12;
  const cellW = size / cols;
  const cellH = size / rows;
  const padX = Math.max(3, Math.floor(cellW * 0.16));
  const padY = Math.max(3, Math.floor(cellH * 0.22));

  const warmPalettes = ['#ffd79a', '#ffbe73', '#fff0cf', '#80e8ff', '#f79be8'];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const rnd = hash2i(c + variant * 31, r + variant * 17, 701);
      const wx = Math.floor(c * cellW + padX);
      const wy = Math.floor(r * cellH + padY);
      const ww = Math.max(4, Math.floor(cellW - padX * 2));
      const wh = Math.max(4, Math.floor(cellH - padY * 2));

      // Glass window pane albedo
      aCtx.fillStyle = '#0c131d';
      aCtx.fillRect(wx, wy, ww, wh);

      // Glossy glass roughness (low green = reflective)
      mCtx.fillStyle = 'rgb(180, 32, 30)';
      mCtx.fillRect(wx, wy, ww, wh);

      // Recessed window height
      for (let py = wy; py < Math.min(size, wy + wh); py++) {
        for (let px = wx; px < Math.min(size, wx + ww); px++) {
          heights[py * size + px] = 0.28;
        }
      }

      // Lit interior office/apartment windows
      if (rnd > 0.62) {
        const palIdx = Math.floor(hash2i(c, r, 733 + variant) * warmPalettes.length);
        const col = warmPalettes[palIdx];
        const intensity = 0.35 + hash2i(c, r, 751 + variant) * 0.65;
        eCtx.globalAlpha = intensity;
        eCtx.fillStyle = col;
        eCtx.fillRect(wx + 1, wy + 1, Math.max(2, ww - 2), Math.max(2, wh - 2));
        eCtx.globalAlpha = 1;
      }
    }
  }

  albedo.update(true);
  mr.update(true);
  emissive.update(true);

  const normal = buildNormalTextureFromHeights(
    scene,
    `env_neon_facade_normal_${variant}`,
    heights,
    size,
    4.5
  );
  return {
    albedo,
    normal,
    metallicRoughness: mr,
    emissive,
    dispose: disposeSet(albedo, normal, mr, emissive),
  };
}

export function createNeonBillboardTexture(scene: Scene, variant: number): DynamicTexture {
  const w = 256;
  const h = 512;
  const tex = new DynamicTexture(`env_neon_sign_${variant}`, { width: w, height: h }, scene, true);
  tex.wrapU = Texture.CLAMP_ADDRESSMODE;
  tex.wrapV = Texture.CLAMP_ADDRESSMODE;
  const ctx = get2dContext(tex);

  const themes = [
    { bg: '#090612', border: '#ff2e97', glow: '#ff4db2', accent: '#00f0ff', lines: ['ฉุกเฉิน', 'MED-24H', 'ネオン', 'LAB 09'] },
    { bg: '#050e16', border: '#00e5ff', glow: '#38f4ff', accent: '#ff3b8d', lines: ['CYBER', 'CLINIC', 'คลินิก', '24/7'] },
    { bg: '#130905', border: '#ff9500', glow: '#ffae2b', accent: '#ff2e97', lines: ['TOKYO', 'RAMEN', 'ราเมง', '夜街'] },
    { bg: '#06120e', border: '#10f5a0', glow: '#34ffc0', accent: '#38bdf8', lines: ['BIO', 'SYNTH', 'ชีวเวช', 'X-RAY'] },
  ];
  const t = themes[variant % themes.length];

  ctx.fillStyle = t.bg;
  ctx.fillRect(0, 0, w, h);

  // Scanline texture
  ctx.fillStyle = 'rgba(255,255,255,0.035)';
  for (let y = 0; y < h; y += 6) {
    ctx.fillRect(0, y, w, 2);
  }

  // Outer glowing neon tube frame
  ctx.save();
  ctx.strokeStyle = t.border;
  ctx.shadowColor = t.glow;
  ctx.shadowBlur = 22;
  ctx.lineWidth = 8;
  ctx.strokeRect(14, 14, w - 28, h - 28);

  // Inner accent bars
  ctx.strokeStyle = t.accent;
  ctx.shadowColor = t.accent;
  ctx.shadowBlur = 14;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(28, 128);
  ctx.lineTo(w - 28, 128);
  ctx.moveTo(28, h - 118);
  ctx.lineTo(w - 28, h - 118);
  ctx.stroke();

  // Bold illuminated neon typography
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  t.lines.forEach((line, idx) => {
    const py = 74 + idx * 116;
    const isAlt = idx % 2 === 1;
    ctx.font = idx === 0 ? '900 44px sans-serif' : '800 38px sans-serif';
    ctx.fillStyle = isAlt ? t.accent : '#ffffff';
    ctx.shadowColor = isAlt ? t.accent : t.glow;
    ctx.shadowBlur = 26;
    ctx.fillText(line, w * 0.5, py);
    ctx.fillText(line, w * 0.5, py);
  });
  ctx.restore();

  tex.update(true);
  return tex;
}

// ---------------------------------------------------------------------------
// 4. ANATOMICAL STUDIO TEXTURES (Clean Matte Lab Floor)
// ---------------------------------------------------------------------------

export function createStudioFloorTextures(scene: Scene, size = 512): PbrTextureSet {
  const albedo = createCanvasTexture(scene, 'env_studio_floor_albedo', size);
  const mr = createCanvasTexture(scene, 'env_studio_floor_mr', size);
  const heights = new Float32Array(size * size);

  const aCtx = get2dContext(albedo);
  const aImg = aCtx.createImageData(size, size);
  const mCtx = get2dContext(mr);
  const mImg = mCtx.createImageData(size, size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;
      const p = idx * 4;

      const micro = periodicFbm(u, v, 16, 3, 809);
      const gX = Math.abs(((u * 8) % 1) - 0.5);
      const gY = Math.abs(((v * 8) % 1) - 0.5);
      const gridLine = gX > 0.492 || gY > 0.492 ? 1 : 0;

      const val = 0.88 + (micro - 0.5) * 0.045 - gridLine * 0.05;
      aImg.data[p] = Math.round(clamp01(val) * 255);
      aImg.data[p + 1] = Math.round(clamp01(val) * 255);
      aImg.data[p + 2] = Math.round(clamp01(val * 1.02) * 255);
      aImg.data[p + 3] = 255;

      heights[idx] = 0.5 + micro * 0.12 - gridLine * 0.08;

      // High matte roughness (~0.76) so studio cyclorama never looks glossy/plastic
      mImg.data[p] = 245;
      mImg.data[p + 1] = Math.round(clamp01(0.75 + micro * 0.08) * 255);
      mImg.data[p + 2] = 0;
      mImg.data[p + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  albedo.update(true);
  mCtx.putImageData(mImg, 0, 0);
  mr.update(true);

  const normal = buildNormalTextureFromHeights(scene, 'env_studio_floor_normal', heights, size, 1.1);
  return { albedo, normal, metallicRoughness: mr, dispose: disposeSet(albedo, normal, mr) };
}

// ---------------------------------------------------------------------------
// SHARED PARTICLE SPRITE (Dust motes, fireflies, subtle rain streaks)
// ---------------------------------------------------------------------------

export function createSoftParticleTexture(scene: Scene, name: string, streak = false): DynamicTexture {
  const w = streak ? 16 : 64;
  const h = streak ? 96 : 64;
  const tex = new DynamicTexture(name, { width: w, height: h }, scene, true);
  tex.hasAlpha = true;
  const ctx = get2dContext(tex);
  ctx.clearRect(0, 0, w, h);

  if (streak) {
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(200, 230, 255, 0)');
    grad.addColorStop(0.25, 'rgba(210, 238, 255, 0.42)');
    grad.addColorStop(0.75, 'rgba(225, 245, 255, 0.72)');
    grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(w * 0.35, 0, w * 0.3, h);
  } else {
    const cx = w * 0.5;
    const cy = h * 0.5;
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, cx);
    grad.addColorStop(0, 'rgba(255, 255, 255, 1)');
    grad.addColorStop(0.32, 'rgba(255, 255, 255, 0.72)');
    grad.addColorStop(0.7, 'rgba(255, 255, 255, 0.16)');
    grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
  }

  tex.update(true);
  return tex;
}
