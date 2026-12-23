import { DynamicTexture, Scene, Texture } from '@babylonjs/core';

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

// ---------------------------------------------------------------------------
// BEACH: Ocean Normal
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// NEON CITY: Neon Signs
// ---------------------------------------------------------------------------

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
