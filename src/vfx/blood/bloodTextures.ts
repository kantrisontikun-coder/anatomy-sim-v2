import { DynamicTexture, Scene, Texture } from '@babylonjs/core';

/**
 * Procedural offscreen Canvas2D blood textures generated once per Scene.
 * Zero external network fetches, zero blocky quads, organic forensic silhouettes.
 */
export interface BloodVfxTextureAtlas {
  /** Soft turbulent crimson aerosol mist puff */
  readonly mistTex: DynamicTexture;
  /** Steep perpendicular impact: starburst splash with spines & satellite droplets */
  readonly radialSplatterTex: DynamicTexture;
  /** Shallow grazing impact: elongated exclamation-mark streak with directional tail */
  readonly streakSplatterTex: DynamicTexture;
  /** Cast-off / heavy impact cluster blotch */
  readonly blotchSplatterTex: DynamicTexture;
  /** Vertical gravity drip streak with beaded head at bottom */
  readonly dripTrailTex: DynamicTexture;
  /** Organic multi-lobed glossy floor puddle alpha & thickness mask */
  readonly floorPoolTex: DynamicTexture;
  dispose(): void;
}

function detRand(seed: number): number {
  const s = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

/** Soft organic radial mist puff with fine atomized spray speckles. */
function createMistTexture(scene: Scene): DynamicTexture {
  const size = 256;
  const tex = new DynamicTexture('vfx_blood_mist_tex', { width: size, height: size }, scene, true);
  tex.hasAlpha = true;
  tex.wrapU = Texture.CLAMP_ADDRESSMODE;
  tex.wrapV = Texture.CLAMP_ADDRESSMODE;

  const ctx = tex.getContext();
  ctx.clearRect(0, 0, size, size);
  const c = size * 0.5;

  // Multi-lobe turbulent vapor cloud (white RGB, modulated by material/instance crimson tint)
  for (let i = 0; i < 18; i++) {
    const a = detRand(i * 11.3 + 1) * Math.PI * 2;
    const dist = detRand(i * 17.7 + 3) * size * 0.22;
    const x = c + Math.cos(a) * dist;
    const y = c + Math.sin(a) * dist;
    const r = size * (0.14 + detRand(i * 23.1 + 5) * 0.2);
    const alpha = 0.14 + detRand(i * 7.9 + 9) * 0.16;

    const grad = ctx.createRadialGradient(x, y, 0, x, y, r);
    grad.addColorStop(0, `rgba(255,255,255,${alpha.toFixed(3)})`);
    grad.addColorStop(0.5, `rgba(255,255,255,${(alpha * 0.45).toFixed(3)})`);
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Fine high-velocity atomized micro-droplets embedded in the mist cloud
  for (let i = 0; i < 140; i++) {
    const a = detRand(i * 31.7 + 41) * Math.PI * 2;
    const d = Math.pow(detRand(i * 19.3 + 13), 0.72) * size * 0.44;
    const x = c + Math.cos(a) * d;
    const y = c + Math.sin(a) * d;
    const rad = 0.9 + detRand(i * 53.1) * 2.6;
    const al = (1 - d / (size * 0.48)) * (0.28 + detRand(i * 29.3) * 0.45);
    ctx.fillStyle = `rgba(255,255,255,${Math.max(0, al).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(x, y, rad, 0, Math.PI * 2);
    ctx.fill();
  }

  tex.update(false);
  return tex;
}

/** Steep perpendicular impact starburst splash with jagged spines & satellite drops. */
function createRadialSplatterTexture(scene: Scene): DynamicTexture {
  const size = 256;
  const tex = new DynamicTexture('vfx_blood_radial_tex', { width: size, height: size }, scene, true);
  tex.hasAlpha = true;
  tex.wrapU = Texture.CLAMP_ADDRESSMODE;
  tex.wrapV = Texture.CLAMP_ADDRESSMODE;

  const ctx = tex.getContext() as unknown as CanvasRenderingContext2D;
  ctx.clearRect(0, 0, size, size);
  const c = size * 0.5;

  // Irregular wet core polygon
  ctx.beginPath();
  const lobes = 28;
  for (let i = 0; i <= lobes; i++) {
    const ang = (i / lobes) * Math.PI * 2;
    const n1 = Math.sin(ang * 3 + 0.7) * 0.12 + Math.cos(ang * 7 - 1.2) * 0.08;
    const n2 = (detRand(i * 13.7 + 4) - 0.5) * 0.16;
    const r = size * (0.22 + n1 + n2);
    const x = c + Math.cos(ang) * r;
    const y = c + Math.sin(ang) * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();

  const coreGrad = ctx.createRadialGradient(c, c, size * 0.03, c, c, size * 0.34);
  coreGrad.addColorStop(0, 'rgba(255,255,255,0.98)');
  coreGrad.addColorStop(0.65, 'rgba(255,255,255,0.92)');
  coreGrad.addColorStop(1, 'rgba(255,255,255,0.72)');
  ctx.fillStyle = coreGrad;
  ctx.fill();

  // Radiating forensic spines + teardrop tips
  const spineCount = 20;
  for (let i = 0; i < spineCount; i++) {
    const ang = (i / spineCount) * Math.PI * 2 + (detRand(i * 19.1) - 0.5) * 0.25;
    const len = size * (0.26 + detRand(i * 41.3 + 2) * 0.21);
    const baseW = 2.5 + detRand(i * 7.3) * 4.5;
    const tipR = 1.6 + detRand(i * 23.9) * 3.4;

    const ex = c + Math.cos(ang) * len;
    const ey = c + Math.sin(ang) * len;
    const px = -Math.sin(ang);
    const py = Math.cos(ang);

    ctx.fillStyle = 'rgba(255,255,255,0.90)';
    ctx.beginPath();
    ctx.moveTo(c + px * baseW, c + py * baseW);
    ctx.lineTo(ex + px * (tipR * 0.5), ey + py * (tipR * 0.5));
    ctx.lineTo(ex - px * (tipR * 0.5), ey - py * (tipR * 0.5));
    ctx.lineTo(c - px * baseW, c - py * baseW);
    ctx.closePath();
    ctx.fill();

    ctx.beginPath();
    ctx.arc(ex, ey, tipR, 0, Math.PI * 2);
    ctx.fill();
  }

  // Detached satellite micro-droplets around perimeter
  for (let i = 0; i < 42; i++) {
    const ang = detRand(i * 59.3 + 7) * Math.PI * 2;
    const dist = size * (0.29 + detRand(i * 37.1 + 11) * 0.19);
    const rx = 1.4 + detRand(i * 13.9) * 4.2;
    const ry = rx * (0.65 + detRand(i * 29.7) * 0.45);
    const x = c + Math.cos(ang) * dist;
    const y = c + Math.sin(ang) * dist;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(ang);
    ctx.fillStyle = `rgba(255,255,255,${(0.75 + detRand(i * 17.1) * 0.22).toFixed(2)})`;
    ctx.beginPath();
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  tex.update(false);
  return tex;
}

/**
 * Shallow grazing impact: directional elongated exclamation-mark spatter.
 * Oriented along +Y (top of canvas = forward travel direction / tapered tail & satellite droplets).
 */
function createStreakSplatterTexture(scene: Scene): DynamicTexture {
  const size = 256;
  const tex = new DynamicTexture('vfx_blood_streak_tex', { width: size, height: size }, scene, true);
  tex.hasAlpha = true;
  tex.wrapU = Texture.CLAMP_ADDRESSMODE;
  tex.wrapV = Texture.CLAMP_ADDRESSMODE;

  const ctx = tex.getContext() as unknown as CanvasRenderingContext2D;
  ctx.clearRect(0, 0, size, size);
  const cx = size * 0.5;

  // Main impact bulb toward bottom (y = 0.72 * size) tapering up toward y = 0.14 * size
  const grad = ctx.createLinearGradient(cx, size * 0.84, cx, size * 0.08);
  grad.addColorStop(0, 'rgba(255,255,255,0.96)');
  grad.addColorStop(0.5, 'rgba(255,255,255,0.92)');
  grad.addColorStop(0.85, 'rgba(255,255,255,0.78)');
  grad.addColorStop(1, 'rgba(255,255,255,0.25)');

  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.moveTo(cx, size * 0.85);
  ctx.bezierCurveTo(cx + size * 0.19, size * 0.84, cx + size * 0.16, size * 0.56, cx + size * 0.06, size * 0.36);
  ctx.bezierCurveTo(cx + size * 0.03, size * 0.24, cx + size * 0.015, size * 0.14, cx, size * 0.10);
  ctx.bezierCurveTo(cx - size * 0.015, size * 0.14, cx - size * 0.03, size * 0.24, cx - size * 0.06, size * 0.36);
  ctx.bezierCurveTo(cx - size * 0.16, size * 0.56, cx - size * 0.19, size * 0.84, cx, size * 0.85);
  ctx.closePath();
  ctx.fill();

  // Secondary side scallops & forward-projected exclamation dots
  for (let i = 0; i < 16; i++) {
    const side = i % 2 === 0 ? 1 : -1;
    const t = detRand(i * 19.3 + 2);
    const y = size * (0.2 + t * 0.58);
    const spread = size * (0.04 + (1 - t) * 0.14 + detRand(i * 31.7) * 0.09);
    const x = cx + side * spread;
    const rx = 2.0 + detRand(i * 43.1) * 4.5;
    const ry = rx * (1.6 + (1 - t) * 2.2);
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(side * -0.18);
    ctx.fillStyle = `rgba(255,255,255,${(0.72 + detRand(i * 11.9) * 0.24).toFixed(2)})`;
    ctx.beginPath();
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // Leading cast-off exclamation droplets ahead of the main streak
  for (let i = 0; i < 8; i++) {
    const x = cx + (detRand(i * 71.1 + 5) - 0.5) * size * 0.22;
    const y = size * (0.03 + detRand(i * 17.3 + 9) * 0.14);
    const rx = 1.6 + detRand(i * 23.7) * 3.0;
    const ry = rx * (1.8 + detRand(i * 47.3) * 1.4);
    ctx.fillStyle = 'rgba(255,255,255,0.88)';
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  tex.update(false);
  return tex;
}

/** Multi-droplet cast-off blotch cluster for slash fans and dense floor scatter. */
function createBlotchSplatterTexture(scene: Scene): DynamicTexture {
  const size = 256;
  const tex = new DynamicTexture('vfx_blood_blotch_tex', { width: size, height: size }, scene, true);
  tex.hasAlpha = true;
  tex.wrapU = Texture.CLAMP_ADDRESSMODE;
  tex.wrapV = Texture.CLAMP_ADDRESSMODE;

  const ctx = tex.getContext() as unknown as CanvasRenderingContext2D;
  ctx.clearRect(0, 0, size, size);
  const cx = size * 0.5;
  const cy = size * 0.5;

  // Cluster of overlapping directional cast-off drops aligned roughly along Y
  for (let i = 0; i < 24; i++) {
    const u = (detRand(i * 13.3 + 1) - 0.5) * size * 0.62;
    const v = (detRand(i * 29.1 + 7) - 0.5) * size * 0.78;
    const rx = 4 + detRand(i * 41.7) * 14;
    const ry = rx * (1.35 + detRand(i * 53.9) * 2.1);
    const rot = (detRand(i * 17.9) - 0.5) * 0.45;
    const x = cx + u * (0.55 + Math.abs(v) / size);
    const y = cy + v;

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, ry);
    g.addColorStop(0, 'rgba(255,255,255,0.96)');
    g.addColorStop(0.7, 'rgba(255,255,255,0.88)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  tex.update(false);
  return tex;
}

/** Tapered vertical gravity drip streak with glossy bulbous droplet bead at the bottom. */
function createDripTrailTexture(scene: Scene): DynamicTexture {
  const w = 64;
  const h = 256;
  const tex = new DynamicTexture('vfx_blood_drip_tex', { width: w, height: h }, scene, true);
  tex.hasAlpha = true;
  tex.wrapU = Texture.CLAMP_ADDRESSMODE;
  tex.wrapV = Texture.CLAMP_ADDRESSMODE;

  const ctx = tex.getContext();
  ctx.clearRect(0, 0, w, h);
  const cx = w * 0.5;

  // Slight organic wobble running top (y=4) down to bulbous bead (y=h-18)
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, 'rgba(255,255,255,0.0)');
  grad.addColorStop(0.08, 'rgba(255,255,255,0.72)');
  grad.addColorStop(0.55, 'rgba(255,255,255,0.92)');
  grad.addColorStop(0.92, 'rgba(255,255,255,0.98)');
  grad.addColorStop(1, 'rgba(255,255,255,0.0)');

  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.moveTo(cx - 5, 4);
  for (let i = 1; i <= 18; i++) {
    const t = i / 18;
    const y = 4 + t * (h - 28);
    const wobble = Math.sin(t * Math.PI * 3.1) * 2.2;
    const halfW = 3.2 + Math.pow(t, 2.2) * 5.2;
    ctx.lineTo(cx + wobble + halfW, y);
  }
  // Rounded gravity droplet bead at the bottom
  ctx.arc(cx, h - 18, 11.5, 0, Math.PI, false);
  for (let i = 18; i >= 1; i--) {
    const t = i / 18;
    const y = 4 + t * (h - 28);
    const wobble = Math.sin(t * Math.PI * 3.1) * 2.2;
    const halfW = 3.2 + Math.pow(t, 2.2) * 5.2;
    ctx.lineTo(cx + wobble - halfW, y);
  }
  ctx.closePath();
  ctx.fill();

  tex.update(false);
  return tex;
}

/**
 * Rich organic multi-lobed glossy floor puddle texture:
 * Dense dark ruby center fading smoothly to thin translucent glossy crimson meniscus edges,
 * with subtle organic coastal fingers so puddles never read as circular discs.
 */
function createFloorPoolTexture(scene: Scene): DynamicTexture {
  const size = 256;
  const tex = new DynamicTexture('vfx_blood_pool_tex', { width: size, height: size }, scene, true);
  tex.hasAlpha = true;
  tex.wrapU = Texture.CLAMP_ADDRESSMODE;
  tex.wrapV = Texture.CLAMP_ADDRESSMODE;

  const ctx = tex.getContext();
  ctx.clearRect(0, 0, size, size);
  const c = size * 0.5;

  // Build organic multi-harmonic puddle boundary
  const drawOrganicLobe = (
    ox: number,
    oy: number,
    baseRadius: number,
    phase: number,
    alphaCenter: number,
    alphaMid: number
  ) => {
    ctx.save();
    ctx.beginPath();
    const steps = 64;
    for (let i = 0; i <= steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      const harmonic =
        Math.sin(a * 2 + phase) * 0.11 +
        Math.cos(a * 3 - phase * 1.4) * 0.09 +
        Math.sin(a * 5 + phase * 0.7) * 0.055 +
        Math.cos(a * 7 - phase * 2.1) * 0.03;
      const r = baseRadius * (1 + harmonic);
      const x = ox + Math.cos(a) * r;
      const y = oy + Math.sin(a) * r;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();

    const grad = ctx.createRadialGradient(ox, oy, baseRadius * 0.06, ox, oy, baseRadius * 1.18);
    // Dark ruby thick center transitioning to brighter thin crimson rim
    grad.addColorStop(0.0, `rgba(68, 4, 9, ${alphaCenter.toFixed(3)})`);
    grad.addColorStop(0.55, `rgba(104, 7, 15, ${alphaMid.toFixed(3)})`);
    grad.addColorStop(0.84, `rgba(148, 12, 22, ${(alphaMid * 0.92).toFixed(3)})`);
    grad.addColorStop(0.95, 'rgba(176, 18, 28, 0.58)');
    grad.addColorStop(1.0, 'rgba(176, 18, 28, 0.0)');
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.restore();
  };

  // Main central pool + 3 subtle organic sub-lobes for natural viscous flow shape
  drawOrganicLobe(c, c, size * 0.36, 0.4, 0.98, 0.95);
  drawOrganicLobe(c + size * 0.11, c - size * 0.07, size * 0.24, 1.9, 0.92, 0.88);
  drawOrganicLobe(c - size * 0.12, c + size * 0.09, size * 0.22, 3.6, 0.92, 0.86);
  drawOrganicLobe(c + size * 0.04, c + size * 0.13, size * 0.18, 5.1, 0.86, 0.80);

  // Subtle wet perimeter droplets just outside main meniscus
  for (let i = 0; i < 16; i++) {
    const a = detRand(i * 23.1 + 4) * Math.PI * 2;
    const dist = size * (0.41 + detRand(i * 41.3) * 0.06);
    const r = 1.8 + detRand(i * 19.7) * 3.5;
    ctx.fillStyle = 'rgba(135, 10, 18, 0.78)';
    ctx.beginPath();
    ctx.arc(c + Math.cos(a) * dist, c + Math.sin(a) * dist, r, 0, Math.PI * 2);
    ctx.fill();
  }

  tex.update(false);
  return tex;
}

export function createBloodVfxTextureAtlas(scene: Scene): BloodVfxTextureAtlas {
  const mistTex = createMistTexture(scene);
  const radialSplatterTex = createRadialSplatterTexture(scene);
  const streakSplatterTex = createStreakSplatterTexture(scene);
  const blotchSplatterTex = createBlotchSplatterTexture(scene);
  const dripTrailTex = createDripTrailTexture(scene);
  const floorPoolTex = createFloorPoolTexture(scene);

  return {
    mistTex,
    radialSplatterTex,
    streakSplatterTex,
    blotchSplatterTex,
    dripTrailTex,
    floorPoolTex,
    dispose() {
      mistTex.dispose();
      radialSplatterTex.dispose();
      streakSplatterTex.dispose();
      blotchSplatterTex.dispose();
      dripTrailTex.dispose();
      floorPoolTex.dispose();
    },
  };
}
