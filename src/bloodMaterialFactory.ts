import {
  Color3,
  Constants,
  DynamicTexture,
  PBRMaterial,
  RawCubeTexture,
  Scene,
  Texture,
} from '@babylonjs/core';
import { BLOOD_HEX, BLOOD_PRESETS } from './scene/bloodPalette';

/**
 * Shared, scene-cached PBR blood material bundle with an isolated procedural
 * studio reflection cube (never attached to `scene.environmentTexture`).
 */
export interface BloodMaterialBundle {
  readonly studioReflectionCube: RawCubeTexture;
  readonly arterialOpaqueMat: PBRMaterial;
  readonly venousOpaqueMat: PBRMaterial;
  readonly pooledAlphaMat: PBRMaterial;
  readonly splatterAlphaMat: PBRMaterial;
  readonly weaponStainAlphaMat: PBRMaterial;
  dispose(): void;
}

export interface WetSurfaceOpticsOptions {
  readonly hexColor?: string;
  readonly roughness?: number;
  readonly clearCoatIntensity?: number;
  readonly clearCoatRoughness?: number;
  readonly envIntensity?: number;
}

const sceneBundleCache = new WeakMap<Scene, BloodMaterialBundle>();

const CUBE_SIZE = 64;
const TEX_SIZE = 256;

// Dark neutral studio room (#0E1015) and crisp overhead/rim softbox panels (#F4F7FF)
const ROOM_R = 14;
const ROOM_G = 16;
const ROOM_B = 21;
const SOFTBOX_R = 244;
const SOFTBOX_G = 247;
const SOFTBOX_B = 255;

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function detHash(seed: number): number {
  const s = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

/**
 * Evaluates a crisp, softly anti-aliased rectangular softbox panel on the unit sphere
 * defined by its unit center normal `c`, tangent axes `uAxis` and `vAxis`, and angular
 * half-extents `(halfU, halfV)`.
 */
function sampleSoftboxPanel(
  dx: number,
  dy: number,
  dz: number,
  cx: number,
  cy: number,
  cz: number,
  ux: number,
  uy: number,
  uz: number,
  vx: number,
  vy: number,
  vz: number,
  halfU: number,
  halfV: number
): number {
  const fwd = dx * cx + dy * cy + dz * cz;
  if (fwd <= 0.1) return 0;
  const u = Math.abs(dx * ux + dy * uy + dz * uz);
  const v = Math.abs(dx * vx + dy * vy + dz * vz);
  const edgeU = 1 - smoothstep(halfU - 0.045, halfU + 0.02, u);
  const edgeV = 1 - smoothstep(halfV - 0.045, halfV + 0.02, v);
  return edgeU * edgeV;
}

/**
 * Maps cube face index (0:+X, 1:-X, 2:+Y, 3:-Y, 4:+Z, 5:-Z) and normalized face
 * coordinates `u, v in [-1, 1]` to a unit 3D direction vector.
 */
function cubeFaceDirection(
  face: number,
  u: number,
  v: number,
  out: [number, number, number]
): void {
  let x = 0;
  let y = 0;
  let z = 0;
  switch (face) {
    case 0: // +X
      x = 1;
      y = -v;
      z = -u;
      break;
    case 1: // -X
      x = -1;
      y = -v;
      z = u;
      break;
    case 2: // +Y
      x = u;
      y = 1;
      z = v;
      break;
    case 3: // -Y
      x = u;
      y = -1;
      z = -v;
      break;
    case 4: // +Z
      x = u;
      y = -v;
      z = 1;
      break;
    default: // -Z
      x = -u;
      y = -v;
      z = -1;
      break;
  }
  const invLen = 1 / Math.sqrt(x * x + y * y + z * z);
  out[0] = x * invLen;
  out[1] = y * invLen;
  out[2] = z * invLen;
}

/**
 * Builds ONE cached 64x64 RGBA8 procedural studio reflection cube (~98 KB VRAM,
 * zero network requests). Painted as a dark neutral room (#0E1015) with 3 crisp
 * high-contrast overhead & rim softbox panels (#F4F7FF) so wet clearcoat blood and
 * organs catch realistic liquid specular highlights from every camera orbit angle.
 */
function createStudioReflectionCube(scene: Scene): RawCubeTexture {
  const faces: Uint8Array[] = [];
  const dir: [number, number, number] = [0, 0, 0];

  // 1. Overhead key softbox: center (0.04, 0.94, 0.34) normalized
  const kLen = Math.hypot(0.04, 0.94, 0.34);
  const kCx = 0.04 / kLen;
  const kCy = 0.94 / kLen;
  const kCz = 0.34 / kLen;
  // Tangent U ~ (1, 0, 0) orthogonalized; V = C x U
  const kUx = 0.9992;
  const kUy = -0.04;
  const kUz = 0;
  const kULen = Math.hypot(kUx, kUy, kUz);
  const kU0 = kUx / kULen;
  const kU1 = kUy / kULen;
  const kU2 = kUz / kULen;
  const kV0 = kCy * kU2 - kCz * kU1;
  const kV1 = kCz * kU0 - kCx * kU2;
  const kV2 = kCx * kU1 - kCy * kU0;

  // 2. Left-front rim softbox: center (-0.78, 0.42, -0.46) normalized
  const lLen = Math.hypot(-0.78, 0.42, -0.46);
  const lCx = -0.78 / lLen;
  const lCy = 0.42 / lLen;
  const lCz = -0.46 / lLen;
  // Horizontal tangent around world up (0, 1, 0)
  const lULen = Math.hypot(lCz, -lCx);
  const lU0 = lCz / lULen;
  const lU1 = 0;
  const lU2 = -lCx / lULen;
  const lV0 = lCy * lU2 - lCz * lU1;
  const lV1 = lCz * lU0 - lCx * lU2;
  const lV2 = lCx * lU1 - lCy * lU0;

  // 3. Right-rear rim softbox: center (0.76, 0.36, 0.54) normalized
  const rLen = Math.hypot(0.76, 0.36, 0.54);
  const rCx = 0.76 / rLen;
  const rCy = 0.36 / rLen;
  const rCz = 0.54 / rLen;
  const rULen = Math.hypot(rCz, -rCx);
  const rU0 = rCz / rULen;
  const rU1 = 0;
  const rU2 = -rCx / rULen;
  const rV0 = rCy * rU2 - rCz * rU1;
  const rV1 = rCz * rU0 - rCx * rU2;
  const rV2 = rCx * rU1 - rCy * rU0;

  for (let face = 0; face < 6; face++) {
    const pixels = new Uint8Array(CUBE_SIZE * CUBE_SIZE * 4);
    for (let py = 0; py < CUBE_SIZE; py++) {
      const v = ((py + 0.5) / CUBE_SIZE) * 2 - 1;
      for (let px = 0; px < CUBE_SIZE; px++) {
        const u = ((px + 0.5) / CUBE_SIZE) * 2 - 1;
        cubeFaceDirection(face, u, v, dir);
        const dx = dir[0];
        const dy = dir[1];
        const dz = dir[2];

        // Subtle studio floor-to-ceiling luminance gradient centered on #0E1015
        const roomShade = 0.78 + 0.38 * smoothstep(-0.85, 0.85, dy);
        let r = ROOM_R * roomShade;
        let g = ROOM_G * roomShade;
        let b = ROOM_B * roomShade;

        // 3 crisp high-contrast softbox panels (#F4F7FF)
        const pOverhead = sampleSoftboxPanel(
          dx, dy, dz,
          kCx, kCy, kCz,
          kU0, kU1, kU2,
          kV0, kV1, kV2,
          0.38, 0.24
        );
        const pLeftRim = sampleSoftboxPanel(
          dx, dy, dz,
          lCx, lCy, lCz,
          lU0, lU1, lU2,
          lV0, lV1, lV2,
          0.19, 0.34
        );
        const pRightRim = sampleSoftboxPanel(
          dx, dy, dz,
          rCx, rCy, rCz,
          rU0, rU1, rU2,
          rV0, rV1, rV2,
          0.21, 0.32
        );

        const panelMask = clamp01(Math.max(pOverhead, Math.max(pLeftRim * 0.96, pRightRim * 0.92)));
        r = r + (SOFTBOX_R - r) * panelMask;
        g = g + (SOFTBOX_G - g) * panelMask;
        b = b + (SOFTBOX_B - b) * panelMask;

        const idx = (py * CUBE_SIZE + px) * 4;
        pixels[idx] = Math.round(r);
        pixels[idx + 1] = Math.round(g);
        pixels[idx + 2] = Math.round(b);
        pixels[idx + 3] = 255;
      }
    }
    faces.push(pixels);
  }

  const cube = new RawCubeTexture(
    scene,
    faces,
    CUBE_SIZE,
    Constants.TEXTUREFORMAT_RGBA,
    Constants.TEXTURETYPE_UNSIGNED_BYTE,
    true,
    false,
    Texture.TRILINEAR_SAMPLINGMODE,
    null
  );
  cube.name = 'blood_studio_reflection_cube';
  cube.coordinatesMode = Texture.CUBIC_MODE;
  cube.gammaSpace = true;
  return cube;
}

/**
 * Ensures all transparent pixels preserve crimson RGB (118, 8, 12) instead of (0, 0, 0)
 * so mipmap/bilinear filtering never produces dark halos around thin blood rims.
 */
function initializeCrimsonTransparentPixels(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number
): ImageData {
  const img = ctx.createImageData(width, height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    d[i] = 118;
    d[i + 1] = 8;
    d[i + 2] = 12;
    d[i + 3] = 0;
  }
  return img;
}

/**
 * Organic 256x256 Beer-Lambert floor blood pool DynamicTexture:
 * - Irregular noise-warped non-circular contour
 * - Thick opaque wine-black crimson core (#1E0203 -> #360305)
 * - Rich venous crimson mid-body (#540407)
 * - Thin translucent meniscus rim (rgba(122, 9, 13, 0.72) -> rgba(118, 8, 12, 0))
 * - Subtle darker micro-clot mottling inside the core
 */
function createPooledBloodTexture(scene: Scene): DynamicTexture {
  const tex = new DynamicTexture(
    'tex_blood_factory_pooled',
    { width: TEX_SIZE, height: TEX_SIZE },
    scene,
    true
  );
  tex.hasAlpha = true;
  tex.wrapU = Texture.CLAMP_ADDRESSMODE;
  tex.wrapV = Texture.CLAMP_ADDRESSMODE;

  const ctx = tex.getContext() as unknown as CanvasRenderingContext2D;
  const img = initializeCrimsonTransparentPixels(ctx, TEX_SIZE, TEX_SIZE);
  const data = img.data;
  const half = TEX_SIZE * 0.5;

  // Color stops in sRGB (decoded automatically by Babylon PBR albedoTexture)
  // Core #1E0203 (30, 2, 3) -> #360305 (54, 3, 5) -> Mid #540407 (84, 4, 7) -> Rim (122, 9, 13) -> Edge (118, 8, 12, 0)
  for (let py = 0; py < TEX_SIZE; py++) {
    const ny = (py + 0.5 - half) / half;
    for (let px = 0; px < TEX_SIZE; px++) {
      const nx = (px + 0.5 - half) / half;

      // Slight organic elongation + off-center pool gravity skew
      const sx = nx * 1.04 - 0.03;
      const sy = ny * 0.96 + 0.02;
      const r = Math.hypot(sx, sy);
      const angle = Math.atan2(sy, sx);

      // Multi-harmonic irregular lobe contour (strictly non-circular)
      const contourRadius =
        0.74 +
        0.105 * Math.sin(angle * 2 + 0.6) +
        0.078 * Math.cos(angle * 3 - 0.85) +
        0.048 * Math.sin(angle * 5 + 1.4) +
        0.028 * Math.cos(angle * 7 - 0.35) +
        0.014 * Math.sin(angle * 11 + 2.1);

      const u = r / Math.max(0.25, contourRadius);
      if (u >= 1.0) continue;

      let cr: number;
      let cg: number;
      let cb: number;
      let ca: number;

      if (u < 0.42) {
        // Thick core: #1E0203 -> #360305 (fully opaque)
        const t = smoothstep(0.0, 0.42, u);
        cr = 30 + (54 - 30) * t;
        cg = 2 + (3 - 2) * t;
        cb = 3 + (5 - 3) * t;
        ca = 1.0;
      } else if (u < 0.74) {
        // Mid body: #360305 -> #540407
        const t = smoothstep(0.42, 0.74, u);
        cr = 54 + (84 - 54) * t;
        cg = 3 + (4 - 3) * t;
        cb = 5 + (7 - 5) * t;
        ca = 1.0 - 0.08 * t;
      } else if (u < 0.90) {
        // Thinning meniscus shoulder: #540407 -> rgba(122, 9, 13, 0.72)
        const t = smoothstep(0.74, 0.90, u);
        cr = 84 + (122 - 84) * t;
        cg = 4 + (9 - 4) * t;
        cb = 7 + (13 - 7) * t;
        ca = 0.92 + (0.6 - 0.92) * t;
      } else {
        // Outer meniscus edge: thin translucent film rgba(122, 9, 13, 0.6) -> rgba(118, 8, 12, 0)
        const t = smoothstep(0.90, 1.0, u);
        cr = 122 + (118 - 122) * t;
        cg = 9 + (8 - 9) * t;
        cb = 13 + (12 - 13) * t;
        ca = 0.6 * (1 - t);
      }

      // Subtle micro-clot darkening inside core (u < 0.68)
      if (u < 0.68) {
        const clotWave =
          Math.sin(nx * 19.3 + ny * 11.7) *
          Math.cos(nx * 13.1 - ny * 23.5);
        const clotMask = smoothstep(0.25, 0.85, clotWave) * (1 - smoothstep(0.42, 0.68, u));
        cr *= 1 - 0.24 * clotMask;
        cg *= 1 - 0.28 * clotMask;
        cb *= 1 - 0.24 * clotMask;
      }

      const idx = (py * TEX_SIZE + px) * 4;
      data[idx] = Math.round(cr);
      data[idx + 1] = Math.round(cg);
      data[idx + 2] = Math.round(cb);
      data[idx + 3] = Math.round(clamp01(ca) * 255);
    }
  }

  ctx.putImageData(img, 0, 0);

  // Subtle layered organic micro-clot flecks inside the core (strictly crimson transparent stop)
  for (let i = 0; i < 16; i++) {
    const a = detHash(i * 3.17 + 1.2) * Math.PI * 2;
    const dist = detHash(i * 5.41 + 2.7) * 56;
    const cx = half + Math.cos(a) * dist;
    const cy = half + Math.sin(a) * dist;
    const rad = 4 + detHash(i * 7.83 + 4.1) * 11;
    const g = ctx.createRadialGradient(cx, cy, 0.5, cx, cy, rad);
    g.addColorStop(0.0, 'rgba(24, 1, 2, 0.42)');
    g.addColorStop(0.6, 'rgba(42, 3, 4, 0.18)');
    g.addColorStop(1.0, 'rgba(118, 8, 12, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.fill();
  }

  tex.update(true);
  return tex;
}

/**
 * Organic 256x256 directional splatter / floor drag smear DynamicTexture:
 * - Thick dark crimson droplets (#2A0204) tapering into translucent crimson trails
 * - Anti-dark-halo rule: every transparent stop preserves rgba(118, 8, 12, 0)
 */
function createSplatterSmearTexture(scene: Scene): DynamicTexture {
  const tex = new DynamicTexture(
    'tex_blood_factory_splatter',
    { width: TEX_SIZE, height: TEX_SIZE },
    scene,
    true
  );
  tex.hasAlpha = true;
  tex.wrapU = Texture.CLAMP_ADDRESSMODE;
  tex.wrapV = Texture.CLAMP_ADDRESSMODE;

  const ctx = tex.getContext() as unknown as CanvasRenderingContext2D;
  const baseImg = initializeCrimsonTransparentPixels(ctx, TEX_SIZE, TEX_SIZE);
  ctx.putImageData(baseImg, 0, 0);

  // Primary directional smear / impact body along vertical axis (v)
  const streaks: readonly [number, number, number, number, number][] = [
    [128, 126, 30, 96, 0.04],
    [114, 118, 14, 72, -0.07],
    [143, 134, 15, 76, 0.08],
    [126, 92, 22, 48, -0.03],
    [131, 162, 16, 56, 0.05],
  ];

  for (const [cx, cy, rx, ry, rot] of streaks) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(rot);
    ctx.scale(1, ry / rx);
    const g = ctx.createRadialGradient(0, 0, rx * 0.08, 0, 0, rx);
    g.addColorStop(0.0, 'rgba(42, 2, 4, 0.96)');
    g.addColorStop(0.45, 'rgba(72, 4, 7, 0.84)');
    g.addColorStop(0.76, 'rgba(118, 8, 12, 0.42)');
    g.addColorStop(1.0, 'rgba(118, 8, 12, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, rx, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // Thick dark directional droplets (#2A0204) + tapered satellite spray tails
  for (let i = 0; i < 36; i++) {
    const spreadX = (detHash(i * 4.13 + 0.7) - 0.5) * 144;
    const spreadY = (detHash(i * 6.71 + 1.9) - 0.5) * 196;
    const cx = 128 + spreadX;
    const cy = 128 + spreadY;
    const distNorm = Math.hypot(spreadX / 96, spreadY / 112);
    if (distNorm > 1.05) continue;

    const rx = (2.6 + detHash(i * 9.17 + 3.1) * 7.8) * (1.15 - 0.45 * distNorm);
    const stretch = 1.4 + detHash(i * 11.43 + 5.3) * 2.6;
    const tilt = Math.atan2(spreadX, spreadY + 0.001) * 0.22;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(tilt);
    ctx.scale(1, stretch);
    const g = ctx.createRadialGradient(0, -rx * 0.12, rx * 0.06, 0, 0, rx);
    g.addColorStop(0.0, 'rgba(42, 2, 4, 0.98)');
    g.addColorStop(0.55, 'rgba(84, 5, 8, 0.78)');
    g.addColorStop(0.84, 'rgba(122, 9, 13, 0.35)');
    g.addColorStop(1.0, 'rgba(118, 8, 12, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, rx, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  tex.update(true);
  return tex;
}

/**
 * Organic 256x256 directional smeared weapon-blade crimson film DynamicTexture:
 * - u = 0 (blade tip / cutting edge) carries rich clotted crimson (#320204 -> #4E0407)
 * - Tapers organically along +u into thin translucent directional streaks ending in
 *   rgba(118, 8, 12, 0) with zero black-halo edges.
 */
function createWeaponStainTexture(scene: Scene): DynamicTexture {
  const tex = new DynamicTexture(
    'tex_blood_factory_weapon_stain',
    { width: TEX_SIZE, height: TEX_SIZE },
    scene,
    true
  );
  tex.hasAlpha = true;
  tex.wrapU = Texture.CLAMP_ADDRESSMODE;
  tex.wrapV = Texture.WRAP_ADDRESSMODE;

  const ctx = tex.getContext() as unknown as CanvasRenderingContext2D;
  const img = initializeCrimsonTransparentPixels(ctx, TEX_SIZE, TEX_SIZE);
  const data = img.data;

  for (let py = 0; py < TEX_SIZE; py++) {
    const v = py / TEX_SIZE;
    const twoPiV = v * Math.PI * 2;
    // Irregular organic wavy wipe boundary along blade width/faces
    const boundaryU =
      0.56 +
      0.13 * Math.sin(twoPiV * 2 + 0.5) +
      0.08 * Math.cos(twoPiV * 5 - 1.1) +
      0.05 * Math.sin(twoPiV * 9 + 0.3) +
      0.03 * Math.cos(twoPiV * 13 + 2.2);

    // Fine directional drag filaments extending slightly past the main film edge
    const streakBoost =
      Math.pow(
        0.5 + 0.5 * Math.sin(twoPiV * 17 + 0.9) * Math.cos(twoPiV * 7 - 0.4),
        2
      ) * 0.22;
    const effectiveEnd = Math.min(0.95, boundaryU + streakBoost);

    for (let px = 0; px < TEX_SIZE; px++) {
      const u = px / TEX_SIZE;
      if (u >= effectiveEnd) continue;

      const t = u / effectiveEnd;
      let cr: number;
      let cg: number;
      let cb: number;
      let ca: number;

      if (t < 0.42) {
        // Clotted tip/edge film: #320204 (50, 2, 4) -> #4E0407 (78, 4, 7)
        const s = smoothstep(0.0, 0.42, t);
        cr = 50 + (78 - 50) * s;
        cg = 2 + (4 - 2) * s;
        cb = 4 + (7 - 4) * s;
        ca = 0.95 - 0.08 * s;
      } else if (t < 0.78) {
        // Mid smeared crimson film
        const s = smoothstep(0.42, 0.78, t);
        cr = 78 + (116 - 78) * s;
        cg = 4 + (8 - 4) * s;
        cb = 7 + (12 - 7) * s;
        ca = 0.87 - 0.35 * s;
      } else {
        // Wispy translucent trail tapering to rgba(118, 8, 12, 0)
        const s = smoothstep(0.78, 1.0, t);
        cr = 116 + (118 - 116) * s;
        cg = 8;
        cb = 12;
        ca = 0.52 * (1 - s);
      }

      // Subtle mottled thickness pooling across blade flat
      const mottle = Math.sin(u * 28 + Math.cos(twoPiV * 4) * 2.2) * Math.cos(twoPiV * 6 + u * 12);
      const darkFactor = 1 - 0.16 * clamp01(mottle * 0.5 + 0.5) * (1 - t);
      cr *= darkFactor;
      cg *= darkFactor;
      cb *= darkFactor;

      const idx = (py * TEX_SIZE + px) * 4;
      data[idx] = Math.round(cr);
      data[idx + 1] = Math.round(cg);
      data[idx + 2] = Math.round(cb);
      data[idx + 3] = Math.round(clamp01(ca) * 255);
    }
  }

  ctx.putImageData(img, 0, 0);

  // Subtle clotted streaks along the blade tip edge (strictly crimson transparent stop)
  for (let i = 0; i < 14; i++) {
    const cx = 8 + detHash(i * 3.7 + 0.5) * 92;
    const cy = detHash(i * 6.3 + 1.4) * TEX_SIZE;
    const rx = 14 + detHash(i * 8.9 + 2.1) * 34;
    const ry = 4 + detHash(i * 11.1 + 3.8) * 10;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(1, ry / rx);
    const g = ctx.createRadialGradient(0, 0, rx * 0.1, 0, 0, rx);
    g.addColorStop(0.0, 'rgba(50, 2, 4, 0.55)');
    g.addColorStop(0.65, 'rgba(92, 6, 10, 0.24)');
    g.addColorStop(1.0, 'rgba(118, 8, 12, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, rx, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  tex.update(true);
  return tex;
}

function configureCommonBloodOptics(
  mat: PBRMaterial,
  studioCube: RawCubeTexture
): void {
  mat.emissiveColor = Color3.Black();
  mat.metallic = 0;
  mat.reflectionTexture = studioCube;
  mat.environmentIntensity = 1.35;
  mat.directIntensity = 1.15;
  mat.clearCoat.isEnabled = true;
  mat.clearCoat.isTintEnabled = false;
  mat.clearCoat.indexOfRefraction = 1.38;
}

/**
 * Returns the scene-cached shared PBR blood material bundle (zero per-frame allocations).
 * Cleaned up automatically once when `scene` disposes.
 */
export function getSharedBloodMaterials(scene: Scene): BloodMaterialBundle {
  const cached = sceneBundleCache.get(scene);
  if (cached) return cached;

  const studioReflectionCube = createStudioReflectionCube(scene);
  const pooledTex = createPooledBloodTexture(scene);
  const splatterTex = createSplatterSmearTexture(scene);
  const weaponStainTex = createWeaponStainTexture(scene);

  // 1. Arterial Opaque (volumetric 3D spurts, pulsatile jets, active sprays)
  const arterialOpaqueMat = new PBRMaterial('blood_factory_arterial_opaque', scene);
  arterialOpaqueMat.transparencyMode = PBRMaterial.PBRMATERIAL_OPAQUE;
  arterialOpaqueMat.albedoColor = Color3.FromHexString(BLOOD_HEX.arterial).toLinearSpace();
  configureCommonBloodOptics(arterialOpaqueMat, studioReflectionCube);
  arterialOpaqueMat.roughness = 0.06;
  arterialOpaqueMat.clearCoat.intensity = 1.0;
  arterialOpaqueMat.clearCoat.roughness = 0.025;
  arterialOpaqueMat.backFaceCulling = false;
  // Blood trail layer sits above bruise (-2) and wound slit (-4) decals
  arterialOpaqueMat.zOffset = -6;

  // 2. Venous Opaque (volumetric 3D skin ribbons, mouth/nose/ear/eye trails, thick drips)
  const venousOpaqueMat = new PBRMaterial('blood_factory_venous_opaque', scene);
  venousOpaqueMat.transparencyMode = PBRMaterial.PBRMATERIAL_OPAQUE;
  venousOpaqueMat.albedoColor = Color3.FromHexString(BLOOD_PRESETS.freshFlow.hex).toLinearSpace();
  configureCommonBloodOptics(venousOpaqueMat, studioReflectionCube);
  venousOpaqueMat.roughness = 0.09;
  venousOpaqueMat.clearCoat.intensity = 0.95;
  venousOpaqueMat.clearCoat.roughness = 0.035;
  venousOpaqueMat.backFaceCulling = false;
  // Blood trail layer sits above bruise (-2) and wound slit (-4) decals
  venousOpaqueMat.zOffset = -6;

  // 3. Pooled AlphaBlend (organic Beer-Lambert floor pools: torso, head-side, limb pools)
  const pooledAlphaMat = new PBRMaterial('blood_factory_pooled_alpha', scene);
  pooledAlphaMat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
  pooledAlphaMat.albedoTexture = pooledTex;
  pooledAlphaMat.useAlphaFromAlbedoTexture = true;
  pooledAlphaMat.albedoColor = Color3.White();
  configureCommonBloodOptics(pooledAlphaMat, studioReflectionCube);
  pooledAlphaMat.roughness = 0.07;
  pooledAlphaMat.clearCoat.intensity = 1.0;
  pooledAlphaMat.clearCoat.roughness = 0.025;
  pooledAlphaMat.backFaceCulling = false;
  pooledAlphaMat.forceDepthWrite = false;
  pooledAlphaMat.zOffset = -2;

  // 4. Splatter AlphaBlend (skin splatter decals, slash sprays, floor drag smears)
  const splatterAlphaMat = new PBRMaterial('blood_factory_splatter_alpha', scene);
  splatterAlphaMat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
  splatterAlphaMat.albedoTexture = splatterTex;
  splatterAlphaMat.useAlphaFromAlbedoTexture = true;
  splatterAlphaMat.albedoColor = Color3.White();
  configureCommonBloodOptics(splatterAlphaMat, studioReflectionCube);
  splatterAlphaMat.roughness = 0.11;
  splatterAlphaMat.clearCoat.intensity = 0.9;
  splatterAlphaMat.clearCoat.roughness = 0.045;
  splatterAlphaMat.backFaceCulling = false;
  splatterAlphaMat.forceDepthWrite = false;
  splatterAlphaMat.disableDepthWrite = true;
  splatterAlphaMat.zOffset = -6;

  // 5. Weapon Stain AlphaBlend (wet blade blood film)
  const weaponStainAlphaMat = new PBRMaterial('blood_factory_weapon_stain_alpha', scene);
  weaponStainAlphaMat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
  weaponStainAlphaMat.albedoTexture = weaponStainTex;
  weaponStainAlphaMat.useAlphaFromAlbedoTexture = true;
  weaponStainAlphaMat.albedoColor = Color3.White();
  configureCommonBloodOptics(weaponStainAlphaMat, studioReflectionCube);
  weaponStainAlphaMat.roughness = 0.08;
  weaponStainAlphaMat.clearCoat.intensity = 0.95;
  weaponStainAlphaMat.clearCoat.roughness = 0.03;
  weaponStainAlphaMat.backFaceCulling = false;
  weaponStainAlphaMat.forceDepthWrite = false;
  weaponStainAlphaMat.zOffset = -1;

  let disposed = false;
  const allMaterials: readonly PBRMaterial[] = [
    arterialOpaqueMat,
    venousOpaqueMat,
    pooledAlphaMat,
    splatterAlphaMat,
    weaponStainAlphaMat,
  ];

  const bundle: BloodMaterialBundle = {
    studioReflectionCube,
    arterialOpaqueMat,
    venousOpaqueMat,
    pooledAlphaMat,
    splatterAlphaMat,
    weaponStainAlphaMat,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (let i = 0; i < allMaterials.length; i++) {
        const m = allMaterials[i];
        m.reflectionTexture = null;
        m.albedoTexture = null;
        m.dispose(false, false);
      }
      pooledTex.dispose();
      splatterTex.dispose();
      weaponStainTex.dispose();
      studioReflectionCube.dispose();
      sceneBundleCache.delete(scene);
    },
  };

  sceneBundleCache.set(scene, bundle);
  scene.onDisposeObservable.addOnce(() => {
    bundle.dispose();
  });

  return bundle;
}

/**
 * Applies unified wet-surface PBR optics (isolated studio reflection cube, zero emissive,
 * physically calibrated non-tinted clearcoat, and optional linear-space hex albedo) to any
 * visceral organ or wound PBRMaterial without touching `scene.environmentTexture`.
 */
export function applyWetSurfaceOptics(
  mat: PBRMaterial,
  scene: Scene,
  options?: WetSurfaceOpticsOptions
): void {
  const { studioReflectionCube } = getSharedBloodMaterials(scene);

  if (options?.hexColor !== undefined) {
    mat.albedoColor = Color3.FromHexString(options.hexColor).toLinearSpace();
  }
  mat.emissiveColor = Color3.Black();
  mat.metallic = 0;
  if (options?.roughness !== undefined) {
    mat.roughness = options.roughness;
  }
  mat.reflectionTexture = studioReflectionCube;
  mat.environmentIntensity = options?.envIntensity ?? 1.35;
  mat.directIntensity = 1.15;
  mat.clearCoat.isEnabled = true;
  mat.clearCoat.isTintEnabled = false;
  mat.clearCoat.indexOfRefraction = 1.38;
  mat.clearCoat.intensity = options?.clearCoatIntensity ?? 0.92;
  mat.clearCoat.roughness = options?.clearCoatRoughness ?? 0.05;
}
