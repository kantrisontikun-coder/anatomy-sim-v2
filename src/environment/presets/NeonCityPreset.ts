import {
  AbstractMesh,
  Color3,
  Color4,
  Curve3,
  Matrix,
  Mesh,
  MeshBuilder,
  ParticleSystem,
  PBRMaterial,
  PointLight,
  StandardMaterial,
  Vector3,
} from '@babylonjs/core';
import { createNeonBillboardTexture, createSoftParticleTexture } from '../ProceduralTextures';
import { setGlowTint } from '../shared/envGlow';
import {
  applyBoxProjectedUVs,
  applyPlanarWorldUVs,
  composeInstance,
  createEnvParticles,
  EnvTracker,
  hourWindow,
  markFloorOverlay,
  scaledColor,
  seededRand,
  setThinInstances,
  type ThinInstanceSpec,
} from '../shared/envSceneKit';
import {
  applyPbrSet,
  clamp01,
  createCanvasTexture,
  createProceduralPbr,
  fillTexturePixels,
  hash2,
  lerp,
  newCellSample,
  pbrTextureSize,
  smoothstep,
  tileCellular,
  tileFbm,
  tileNoise,
  type ProceduralPbrSet,
} from '../shared/proceduralPbr';
import type {
  EnvironmentPresetContext,
  EnvironmentPresetInstance,
  EnvironmentQualityMode,
  TimeOfDayLighting,
} from '../types';

/**
 * Cyberpunk rainy avenue running along Z.
 * Y = 0 wet asphalt (procedural puddle roughness mask) | curbs + paver sidewalks |x| 6.3-12 | layered skyline beyond.
 * 0-24h: overcast day with dimmed signage; 18:00-06:00 ignites cyan/magenta/amber neon (shared GlowLayer), lit window
 * grids, light rain and rising manhole steam. Every building stays inside the 35 m orbit-camera far plane.
 */

const ROAD_HALF = 6.3;
const WALK_OUTER = 12.0;
const ROAD_LEN = 66;
const FAR_LIMIT = 33; // keep geometry inside the orbit camera's maxZ (35 m) to avoid far-plane cuts

const WINDOWS_U = 8; // windows per facade texture tile (horizontal)
const FLOORS_V = 6; // floors per facade texture tile (vertical)
const WINDOW_PITCH = 1.7; // meters per window column
const FLOOR_PITCH = 3.4; // meters per floor

const NEON_CYAN = new Color3(0.1, 0.95, 1.0);
const NEON_MAGENTA = new Color3(1.0, 0.16, 0.62);
const NEON_AMBER = new Color3(1.0, 0.62, 0.12);

type FacadeStyle = 0 | 1 | 2;

function createFacadeSet(scene: EnvironmentPresetContext['scene'], style: FacadeStyle, size: number): ProceduralPbrSet {
  const seed = 900 + style * 37;
  return createProceduralPbr(scene, {
    name: `env_neon_facade_${style}`,
    size,
    bumpStrength: 2.2,
    emissive: true,
    sample(u, v, t): void {
      // Texture v = 1 at the canvas top -> flip so floor 0 sits at the bottom of the tile
      const fy = (1 - v) * FLOORS_V;
      const fx = u * WINDOWS_U;
      const col = Math.floor(fx);
      const row = Math.floor(fy);
      const lx = fx - col;
      const ly = fy - row;
      const grime = tileFbm(u, v, 6, 3, seed + 1);
      const streak = tileNoise(u * 1, v, 64, seed + 2) * 0.5 + 0.5 * tileNoise(u, v, 128, seed + 3);
      // Window opening per style
      const wx0 = style === 1 ? 0.04 : 0.2;
      const wx1 = style === 1 ? 0.96 : 0.8;
      const wy0 = style === 1 ? 0.06 : 0.3;
      const wy1 = style === 1 ? 0.94 : 0.86;
      const inWin = lx > wx0 && lx < wx1 && ly > wy0 && ly < wy1;
      const frame =
        !inWin &&
        lx > wx0 - 0.04 &&
        lx < wx1 + 0.04 &&
        ly > wy0 - 0.04 &&
        ly < wy1 + 0.04;
      if (inWin) {
        const id = hash2(col, row, seed + 5);
        const tone = hash2(col, row, seed + 7);
        const lit = id < (style === 1 ? 0.48 : 0.58);
        const mull = style === 1 && Math.abs(lx - 0.5) < 0.012; // curtain-wall mullion
        const blinds = tone > 0.7 && Math.sin(ly * 60) > 0.2;
        const glass = 0.05 + grime * 0.03;
        t.r = glass;
        t.g = glass * 1.05;
        t.b = glass * 1.2;
        t.roughness = 0.06 + grime * 0.05;
        t.metallic = 0.6;
        t.height = 0.25;
        if (lit && !mull) {
          const grad = 0.65 + 0.35 * (1 - (ly - wy0) / (wy1 - wy0));
          const k = (blinds ? 0.55 : 1) * grad * (0.65 + hash2(col, row, seed + 9) * 0.35);
          if (tone < 0.55) {
            t.er = 1.0 * k;
            t.eg = 0.76 * k;
            t.eb = 0.48 * k;
          } else if (tone < 0.85) {
            t.er = 0.62 * k;
            t.eg = 0.82 * k;
            t.eb = 1.0 * k;
          } else if (tone < 0.93) {
            t.er = 1.0 * k;
            t.eg = 0.3 * k;
            t.eb = 0.75 * k;
          } else {
            t.er = 0.3 * k;
            t.eg = 1.0 * k;
            t.eb = 0.95 * k;
          }
        }
        if (mull) {
          t.r = t.g = t.b = 0.2;
          t.roughness = 0.35;
          t.metallic = 0.9;
          t.height = 0.6;
        }
      } else {
        // Wall: concrete (0), dark glass spandrel + metal (1), dark tile panels with bands (2)
        const band = style === 2 && ly < 0.12 ? 0.08 : 0;
        const base = style === 0 ? 0.42 : style === 1 ? 0.16 : 0.22;
        const g = base + grime * 0.1 - streak * 0.06 - band;
        t.r = g;
        t.g = g * (style === 2 ? 0.95 : 1.0);
        t.b = g * (style === 0 ? 1.02 : 1.08);
        t.roughness = style === 1 ? 0.3 + grime * 0.2 : 0.75 + grime * 0.2;
        t.metallic = style === 1 ? 0.7 : 0.0;
        t.height = frame ? 0.85 : 0.55 + grime * 0.1 - band;
        t.ao = frame ? 0.8 : 1;
      }
    },
  });
}

export function buildNeonCityPreset(ctx: EnvironmentPresetContext): EnvironmentPresetInstance {
  const { scene } = ctx;
  const kit = new EnvTracker(scene, ctx.rootNode);
  const high = ctx.quality === 'high';
  const cell = newCellSample();

  // ---------------------------------------------------------------------------
  // 1. Procedural PBR maps
  // ---------------------------------------------------------------------------
  // Asphalt: aggregate + cracks + PUDDLE ROUGHNESS MASK (matte dry asphalt vs mirror puddles reflecting neon)
  const asphaltSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_neon_asphalt',
      size: pbrTextureSize(ctx.quality, 'hero'),
      bumpStrength: 2.8,
      sample(u, v, t): void {
        const agg = tileNoise(u, v, 192, 301) * 0.55 + tileNoise(u, v, 384, 303) * 0.45;
        tileCellular(u, v, 70, 305, cell);
        const stone = cell.id > 0.7 ? smoothstep(0.32, 0.12, cell.f1) : 0;
        tileCellular(u, v, 5, 307, cell);
        const crackMask = smoothstep(0.55, 0.7, tileFbm(u, v, 4, 3, 309));
        const crack = smoothstep(0.035, 0.0, cell.f2 - cell.f1) * crackMask;
        const wear = tileFbm(u, v, 3, 4, 311);
        const puddleField = tileFbm(u, v, 3, 4, 313) * 0.75 + tileFbm(u, v, 9, 2, 315) * 0.25;
        const puddle = smoothstep(0.55, 0.6, puddleField);
        const damp = smoothstep(0.46, 0.56, puddleField);
        const g = 0.1 + agg * 0.07 + stone * 0.08 + wear * 0.04 - crack * 0.06;
        const wetDark = 1 - damp * 0.3 - puddle * 0.25;
        t.r = g * wetDark;
        t.g = g * wetDark;
        t.b = g * 1.04 * wetDark;
        t.roughness = lerp(lerp(0.86 + agg * 0.1, 0.42, damp), 0.035, puddle);
        t.metallic = 0;
        t.height = lerp(0.45 + agg * 0.3 + stone * 0.2 - crack * 0.5, 0.42, puddle);
        t.ao = 1 - crack * 0.5;
      },
    })
  );
  asphaltSet.setTiling(1, 1); // world-planar UVs (6 m tiles)

  const paverSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_neon_pavers',
      size: pbrTextureSize(ctx.quality, 'prop'),
      bumpStrength: 3.0,
      sample(u, v, t): void {
        const gx = (u * 4) % 1;
        const gy = (v * 4) % 1;
        const joint = Math.min(gx, 1 - gx, gy, 1 - gy);
        const j = smoothstep(0.0, 0.03, joint);
        const slab = hash2(Math.floor(u * 4), Math.floor(v * 4), 321);
        const n = tileFbm(u, v, 16, 3, 323);
        const puddle = smoothstep(0.6, 0.66, tileFbm(u, v, 2, 3, 325));
        const g = (0.3 + slab * 0.08 + n * 0.08) * (0.55 + j * 0.45) * (1 - puddle * 0.25);
        t.r = g;
        t.g = g * 0.99;
        t.b = g * 1.02;
        t.roughness = lerp(0.8 + n * 0.1, 0.06, puddle) * (0.7 + j * 0.3);
        t.height = j * 0.7 + n * 0.2;
        t.ao = 0.6 + j * 0.4;
      },
    })
  );
  paverSet.setTiling(1, 1);

  const facadeSize = pbrTextureSize(ctx.quality, 'prop');
  const facadeSets = [0, 1, 2].map((s) => kit.pbr(createFacadeSet(scene, s as FacadeStyle, facadeSize)));
  const signTextures = [0, 1, 2].map((variant) => kit.texture(createNeonBillboardTexture(scene, variant)));
  const rainTex = kit.texture(createSoftParticleTexture(scene, 'env_neon_rain_tex', true));
  const steamTex = kit.texture(createSoftParticleTexture(scene, 'env_neon_steam_tex', false));

  // Worn paint (eroded alpha) for lane markings and crosswalk
  const paintTex = kit.texture(createCanvasTexture(scene, 'env_neon_paint_tex', 64, 256, { alpha: true }));
  fillTexturePixels(paintTex, 64, 256, (u, v, out) => {
    const erosion = tileFbm(u, v, 8, 4, 331);
    const chips = tileNoise(u, v, 64, 333);
    const edge = smoothstep(0.0, 0.08, Math.min(u, 1 - u)) * smoothstep(0.0, 0.03, Math.min(v, 1 - v));
    out[0] = 1;
    out[1] = 1;
    out[2] = 1;
    out[3] = clamp01(smoothstep(0.32, 0.55, erosion) * (chips > 0.18 ? 0.85 : 0.2) * edge);
  });

  // Cast-iron manhole cover (albedo + alpha)
  const manholeTex = kit.texture(createCanvasTexture(scene, 'env_neon_manhole_tex', 256, 256, { alpha: true, wrap: false }));
  fillTexturePixels(manholeTex, 256, 256, (u, v, out) => {
    const dx = u - 0.5;
    const dy = v - 0.5;
    const r = Math.sqrt(dx * dx + dy * dy) * 2;
    const rim = smoothstep(0.86, 0.9, r) * smoothstep(1.0, 0.95, r);
    const ring = Math.abs(Math.sin(r * 40)) > 0.75 && r < 0.78 ? 1 : 0;
    const grid = (Math.abs(Math.sin((dx + dy) * 60)) > 0.8 || Math.abs(Math.sin((dx - dy) * 60)) > 0.8) && r < 0.82 ? 1 : 0;
    const rust = tileFbm(u, v, 6, 3, 341);
    const g = 0.11 + rim * 0.06 + (ring || grid ? 0.05 : 0) + rust * 0.04;
    out[0] = g * (1 + rust * 0.25);
    out[1] = g;
    out[2] = g * 0.95;
    out[3] = r < 0.99 ? 1 : 0;
  });

  // ---------------------------------------------------------------------------
  // 2. Y = 0 avenue, curbs and sidewalks
  // ---------------------------------------------------------------------------
  const road = kit.mesh(MeshBuilder.CreateGround('env_neon_road', { width: ROAD_HALF * 2, height: ROAD_LEN, subdivisions: 1 }, scene), {
    static: true,
    receiveShadows: true,
  });
  applyPlanarWorldUVs(road, 6);
  const roadMat = kit.material(new PBRMaterial('env_neon_road_mat', scene));
  applyPbrSet(roadMat, asphaltSet, { bumpLevel: 0.7, environmentIntensity: 1.35 });
  roadMat.maxSimultaneousLights = 8;
  road.material = roadMat;

  const walkWidth = WALK_OUTER - ROAD_HALF;
  const walkMat = kit.material(new PBRMaterial('env_neon_sidewalk_mat', scene));
  applyPbrSet(walkMat, paverSet, { bumpLevel: 0.8, environmentIntensity: 1.0 });
  walkMat.maxSimultaneousLights = 8;
  const curbMat = kit.material(new PBRMaterial('env_neon_curb_mat', scene));
  applyPbrSet(curbMat, paverSet, { bumpLevel: 0.5, environmentIntensity: 0.9 });
  const walks: AbstractMesh[] = [];
  for (const side of [-1, 1]) {
    const walk = kit.mesh(MeshBuilder.CreateGround(`env_neon_sidewalk_${side}`, { width: walkWidth, height: ROAD_LEN, subdivisions: 1 }, scene), {
      static: true,
      receiveShadows: true,
    });
    walk.position.set(side * (ROAD_HALF + walkWidth * 0.5), 0.14, 0);
    applyPlanarWorldUVs(walk, 6);
    walk.material = walkMat;
    walks.push(walk);
    const curb = kit.mesh(MeshBuilder.CreateBox(`env_neon_curb_${side}`, { width: 0.22, height: 0.15, depth: ROAD_LEN }, scene), { static: true });
    curb.position.set(side * (ROAD_HALF + 0.11), 0.07, 0);
    applyBoxProjectedUVs(curb, 1.5, 1.5);
    curb.material = curbMat;
  }

  // Lane markings & crosswalk: worn-paint overlays at Y = 0.009 (center dashes skip the arena around the origin)
  const paint = kit.mesh(MeshBuilder.CreateGround('env_neon_paint', { width: 1, height: 1, subdivisions: 1 }, scene), { static: true });
  const paintMat = kit.material(new PBRMaterial('env_neon_paint_mat', scene));
  paintMat.albedoColor = new Color3(0.72, 0.72, 0.68);
  paintMat.opacityTexture = paintTex;
  paintMat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
  paintMat.metallic = 0;
  paintMat.roughness = 0.55;
  paint.material = paintMat;
  markFloorOverlay(paint, 0.009, paintMat);
  const paintSpecs: ThinInstanceSpec[] = [];
  const amber = new Color3(1.0, 0.78, 0.32);
  const whiteLine = new Color3(0.95, 0.95, 0.92);
  for (let z = -ROAD_LEN / 2 + 1.5; z < ROAD_LEN / 2 - 1; z += 4.2) {
    if (Math.abs(z) > 3.6) {
      paintSpecs.push({ matrix: Matrix.Scaling(0.13, 1, 2.2).multiply(Matrix.Translation(-0.1, 0, z)), color: amber });
      paintSpecs.push({ matrix: Matrix.Scaling(0.13, 1, 2.2).multiply(Matrix.Translation(0.1, 0, z)), color: amber });
    }
    for (const lx of [-3.15, 3.15]) {
      paintSpecs.push({ matrix: Matrix.Scaling(0.12, 1, 2.0).multiply(Matrix.Translation(lx, 0, z + 1.2)), color: whiteLine });
    }
  }
  for (const ex of [-ROAD_HALF + 0.35, ROAD_HALF - 0.35]) {
    for (let z = -ROAD_LEN / 2 + 3; z < ROAD_LEN / 2; z += 6) {
      paintSpecs.push({ matrix: Matrix.Scaling(0.14, 1, 5.9).multiply(Matrix.Translation(ex, 0, z)), color: whiteLine });
    }
  }
  for (let i = 0; i < 9; i++) {
    const x = -ROAD_HALF + 0.9 + i * 1.3;
    paintSpecs.push({ matrix: Matrix.Scaling(0.62, 1, 3.2).multiply(Matrix.Translation(x, 0, -14)), color: whiteLine });
  }
  setThinInstances(paint, paintSpecs, true);

  const manhole = kit.mesh(MeshBuilder.CreateGround('env_neon_manhole', { width: 0.82, height: 0.82, subdivisions: 1 }, scene), { static: true });
  const manholeMat = kit.material(new PBRMaterial('env_neon_manhole_mat', scene));
  manholeMat.albedoTexture = manholeTex;
  manholeMat.useAlphaFromAlbedoTexture = true;
  manholeMat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHATEST;
  manholeMat.alphaCutOff = 0.5;
  manholeMat.metallic = 0.65;
  manholeMat.roughness = 0.42;
  manhole.material = manholeMat;
  markFloorOverlay(manhole, 0.011, manholeMat);
  const manholePos: Array<[number, number]> = [
    [-2.2, -8.5],
    [1.6, 9.8],
    [-3.6, 19.5],
    [3.2, -21],
  ];
  setThinInstances(
    manhole,
    manholePos.map(([x, z]) => ({ matrix: Matrix.Translation(x, 0, z) })),
    false
  );

  // ---------------------------------------------------------------------------
  // 3. Layered skyline (box-projected world UVs, merged per facade style -> 3 draw calls)
  // ---------------------------------------------------------------------------
  const rng = seededRand(880142);
  const facadeParts: Mesh[][] = [[], [], []];
  const roofParts: Mesh[] = [];
  const signAnchors: Array<{ x: number; z: number; y: number; side: number }> = [];
  const frontAnchors: Array<{ x: number; z: number; len: number; side: number }> = [];

  const clampHeight = (x: number, z: number, h: number): number => {
    const horiz = Math.hypot(Math.abs(x) + 2, Math.abs(z) + 2);
    const maxH = Math.sqrt(Math.max(0, FAR_LIMIT * FAR_LIMIT - horiz * horiz));
    return Math.max(6, Math.min(h, maxH));
  };

  const addBlock = (style: FacadeStyle, x: number, z: number, w: number, d: number, h: number): void => {
    const box = MeshBuilder.CreateBox('env_neon_block', { width: w, height: h, depth: d }, scene);
    box.position.set(x, h * 0.5, z);
    const offU = Math.floor(rng() * WINDOWS_U) / WINDOWS_U;
    const offV = Math.floor(rng() * FLOORS_V) / FLOORS_V;
    applyBoxProjectedUVs(box, WINDOWS_U * WINDOW_PITCH, FLOORS_V * FLOOR_PITCH, offU, offV);
    facadeParts[style].push(box);
  };

  const addRoofProps = (x: number, z: number, w: number, d: number, h: number): void => {
    const n = 1 + Math.floor(rng() * 3);
    for (let i = 0; i < n; i++) {
      const bw = 0.8 + rng() * 1.6;
      const bh = 0.6 + rng() * 1.4;
      const b = MeshBuilder.CreateBox('env_neon_roofprop', { width: bw, height: bh, depth: 0.8 + rng() * 1.4 }, scene);
      b.position.set(x + (rng() - 0.5) * (w - bw), h + bh * 0.5, z + (rng() - 0.5) * (d - 1));
      applyBoxProjectedUVs(b, 2, 2);
      roofParts.push(b);
    }
    if (rng() < 0.4) {
      const mast = MeshBuilder.CreateCylinder('env_neon_mast', { height: 3 + rng() * 3, diameter: 0.12, tessellation: 6 }, scene);
      mast.position.set(x + (rng() - 0.5) * w * 0.6, h + 1.5, z + (rng() - 0.5) * d * 0.6);
      applyBoxProjectedUVs(mast, 2, 2);
      roofParts.push(mast);
    }
  };

  for (const side of [-1, 1]) {
    // Front row: shoulder-to-shoulder buildings flanking the avenue, with setbacks
    let z = -ROAD_LEN / 2 + 2;
    while (z < ROAD_LEN / 2 - 3) {
      const w = 5 + rng() * 4; // along Z
      const d = 6 + rng() * 4; // along X
      const x = side * (WALK_OUTER + d * 0.5);
      const zc = z + w * 0.5;
      const style = (Math.floor(rng() * 3) % 3) as FacadeStyle;
      const h = clampHeight(x, zc, 10 + rng() * 22);
      addBlock(style, x, zc, d, w, h);
      if (h > 14 && rng() < 0.6) {
        const sh = clampHeight(x, zc, h + 4 + rng() * 8);
        if (sh > h + 2) {
          addBlock(style === 1 ? 0 : 1, x + side * 1.2, zc, d * 0.62, w * 0.7, sh);
          addRoofProps(x + side * 1.2, zc, d * 0.62, w * 0.7, sh);
        } else {
          addRoofProps(x, zc, d, w, h);
        }
      } else {
        addRoofProps(x, zc, d, w, h);
      }
      if (rng() < 0.75) signAnchors.push({ x: side * WALK_OUTER, z: zc + (rng() - 0.5) * w * 0.4, y: 4 + rng() * 5, side });
      frontAnchors.push({ x: side * WALK_OUTER, z: zc, len: w * 0.8, side });
      z += w + 0.25 + rng() * 0.6;
    }
    // Back row: taller, deeper layer peeking above the front row
    for (let i = 0; i < 6; i++) {
      const zc = -24 + i * 9.5 + (rng() - 0.5) * 3;
      const x = side * (21 + rng() * 4);
      const h = clampHeight(x, zc, 18 + rng() * 16);
      addBlock((i % 3) as FacadeStyle, x, zc, 7 + rng() * 3, 6 + rng() * 3, h);
    }
  }
  // End-of-avenue towers (both directions) close the canyon
  for (const zEnd of [-29.5, 29.5]) {
    for (let i = 0; i < 4; i++) {
      const x = -9 + i * 6 + (rng() - 0.5) * 2;
      const h = clampHeight(x, zEnd, 12 + rng() * 10);
      addBlock(((i + 1) % 3) as FacadeStyle, x, zEnd, 5 + rng() * 1.5, 4, h);
    }
  }
  // Overhead glass skybridge framing the view down the avenue
  {
    const bridge = MeshBuilder.CreateBox('env_neon_skybridge', { width: WALK_OUTER * 2 + 1, height: 2.6, depth: 3.4 }, scene);
    bridge.position.set(0, 10.5, -15.5);
    applyBoxProjectedUVs(bridge, WINDOWS_U * WINDOW_PITCH, FLOORS_V * FLOOR_PITCH, 0, 0.05);
    facadeParts[1].push(bridge);
  }

  const facadeMats: PBRMaterial[] = [];
  facadeParts.forEach((parts, style) => {
    if (parts.length === 0) return;
    const merged = Mesh.MergeMeshes(parts, true, true);
    if (!merged) return;
    merged.name = `env_neon_facades_${style}`;
    kit.mesh(merged, { static: true });
    const mat = kit.material(new PBRMaterial(`env_neon_facade_mat_${style}`, scene));
    applyPbrSet(mat, facadeSets[style], { bumpLevel: 0.6, environmentIntensity: style === 1 ? 1.1 : 0.8 });
    mat.emissiveColor = new Color3(0.1, 0.1, 0.1);
    merged.material = mat;
    facadeMats.push(mat);
  });

  const roofMat = kit.material(new PBRMaterial('env_neon_roof_mat', scene));
  applyPbrSet(roofMat, paverSet, { bumpLevel: 0.4 });
  roofMat.albedoColor = new Color3(0.55, 0.55, 0.58);
  if (roofParts.length) {
    const roofs = kit.mesh(Mesh.MergeMeshes(roofParts, true, true) ?? roofParts[0], { static: true });
    roofs.name = 'env_neon_roof_props';
    roofs.material = roofMat;
  }

  // ---------------------------------------------------------------------------
  // 4. Vertical neon blade signs + neon tube trims (cyan / magenta / amber) -> shared GlowLayer
  // ---------------------------------------------------------------------------
  const signMats = signTextures.map((tex, i) => {
    const m = kit.material(new StandardMaterial(`env_neon_sign_mat_${i}`, scene));
    m.disableLighting = true;
    m.emissiveTexture = tex;
    m.diffuseColor = Color3.Black();
    m.backFaceCulling = false;
    return m;
  });
  const signMeshes: Mesh[] = [];
  const tubeSpecs: ThinInstanceSpec[][] = [[], [], []];
  signAnchors.forEach((a, i) => {
    const variant = i % 3;
    const w = 1.1 + rng() * 0.4;
    const h = 2.8 + rng() * 1.6;
    const sign = kit.mesh(MeshBuilder.CreatePlane(`env_neon_blade_sign_${i}`, { width: w, height: h, sideOrientation: Mesh.DOUBLESIDE }, scene), {
      static: true,
    });
    const cx = a.x - a.side * (w * 0.5 + 0.15);
    sign.position.set(cx, a.y, a.z);
    sign.material = signMats[variant];
    ctx.glow.include(sign);
    signMeshes.push(sign);
    // Tube frame around the blade
    const t = tubeSpecs[variant];
    t.push({ matrix: Matrix.Scaling(w + 0.1, 0.05, 0.05).multiply(Matrix.Translation(cx, a.y + h * 0.5 + 0.04, a.z)) });
    t.push({ matrix: Matrix.Scaling(w + 0.1, 0.05, 0.05).multiply(Matrix.Translation(cx, a.y - h * 0.5 - 0.04, a.z)) });
    t.push({ matrix: Matrix.Scaling(0.05, h + 0.1, 0.05).multiply(Matrix.Translation(cx - a.side * (w * 0.5 + 0.04), a.y, a.z)) });
    // Bracket arm back to the facade
    t.push({ matrix: Matrix.Scaling(0.3, 0.04, 0.04).multiply(Matrix.Translation(a.x - a.side * 0.15, a.y + h * 0.35, a.z)) });
  });
  // Shop-front neon strips along the ground floor
  frontAnchors.forEach((a, i) => {
    if (rng() < 0.3) return;
    tubeSpecs[(i + 1) % 3].push({
      matrix: Matrix.Scaling(0.05, 0.06, a.len).multiply(Matrix.Translation(a.x - a.side * 0.06, 3.1 + rng() * 0.4, a.z)),
    });
  });
  const neonColors = [NEON_MAGENTA, NEON_CYAN, NEON_AMBER];
  const tubeMats: StandardMaterial[] = [];
  const tubeMeshes: Mesh[] = [];
  tubeSpecs.forEach((specs, i) => {
    const tube = kit.mesh(MeshBuilder.CreateBox(`env_neon_tube_${i}`, { size: 1 }, scene), { static: true });
    const mat = kit.material(new StandardMaterial(`env_neon_tube_mat_${i}`, scene));
    mat.disableLighting = true;
    mat.diffuseColor = Color3.Black();
    mat.emissiveColor = neonColors[i];
    tube.material = mat;
    setThinInstances(tube, specs, false);
    ctx.glow.include(tube);
    tubeMats.push(mat);
    tubeMeshes.push(tube);
  });

  // ---------------------------------------------------------------------------
  // 5. Streetlamps (lathe pole + curved tube arm, merged master) and overhead cables with string lights
  // ---------------------------------------------------------------------------
  const poleMat = kit.material(new PBRMaterial('env_neon_pole_mat', scene));
  poleMat.albedoColor = new Color3(0.07, 0.075, 0.085);
  poleMat.metallic = 0.85;
  poleMat.roughness = 0.38;
  const lampMaster = (() => {
    const pole = MeshBuilder.CreateLathe(
      'env_neon_lamp_pole',
      {
        shape: [
          new Vector3(0.16, 0, 0),
          new Vector3(0.14, 0.35, 0),
          new Vector3(0.075, 0.5, 0),
          new Vector3(0.06, 5.6, 0),
          new Vector3(0.001, 5.62, 0),
        ],
        tessellation: high ? 12 : 8,
      },
      scene
    );
    const arm = MeshBuilder.CreateTube(
      'env_neon_lamp_arm',
      {
        path: Curve3.CreateQuadraticBezier(new Vector3(0, 5.4, 0), new Vector3(0, 6.3, 0), new Vector3(-1.9, 6.15, 0), 10).getPoints(),
        radius: 0.045,
        tessellation: 6,
      },
      scene
    );
    const head = MeshBuilder.CreateBox('env_neon_lamp_housing', { width: 0.7, height: 0.12, depth: 0.3 }, scene);
    head.position.set(-1.95, 6.12, 0);
    head.bakeCurrentTransformIntoVertices();
    return Mesh.MergeMeshes([pole, arm, head], true, true) ?? pole;
  })();
  lampMaster.name = 'env_neon_streetlamp_master';
  kit.mesh(lampMaster, { static: true });
  lampMaster.material = poleMat;
  const bulb = kit.mesh(MeshBuilder.CreateBox('env_neon_lamp_bulb', { width: 0.6, height: 0.03, depth: 0.22 }, scene), { static: true });
  const bulbMat = kit.material(new StandardMaterial('env_neon_lamp_bulb_mat', scene));
  bulbMat.disableLighting = true;
  bulbMat.diffuseColor = Color3.Black();
  bulb.material = bulbMat;
  ctx.glow.include(bulb);
  const lampSpecs: ThinInstanceSpec[] = [];
  const bulbSpecs: ThinInstanceSpec[] = [];
  for (const side of [-1, 1]) {
    for (const z of [-24, -12, 6, 18]) {
      const zz = z + (side > 0 ? 6 : 0);
      const x = side * 7.8;
      // Arm reaches toward the road center: yaw 0 for the +X side (arm points -X), PI for the -X side
      const yaw = side > 0 ? 0 : Math.PI;
      lampSpecs.push({ matrix: composeInstance(1, yaw, 0, 0, new Vector3(x, 0.14, zz)) });
      bulbSpecs.push({ matrix: composeInstance(1, yaw, 0, 0, new Vector3(x - side * 1.95, 6.05, zz)) });
    }
  }
  setThinInstances(lampMaster, lampSpecs, false);
  setThinInstances(bulb, bulbSpecs, false);

  const cableParts: Mesh[] = [];
  const stringLightSpecs: ThinInstanceSpec[] = [];
  [-22, -7.5, 4.5, 15.5, 25].forEach((cz, i) => {
    const y0 = 7 + (i % 3) * 0.9;
    const pts: Vector3[] = [];
    const n = 18;
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      const x = lerp(-WALK_OUTER, WALK_OUTER, t);
      const sag = 0.9 * 4 * t * (1 - t);
      pts.push(new Vector3(x, y0 - sag, cz + (t - 0.5) * 1.2));
      if (i % 2 === 0 && k > 0 && k < n) {
        stringLightSpecs.push({ matrix: Matrix.Translation(x, y0 - sag - 0.08, cz + (t - 0.5) * 1.2) });
      }
    }
    cableParts.push(MeshBuilder.CreateTube(`env_neon_cable_${i}`, { path: pts, radius: 0.018, tessellation: 5 }, scene));
  });
  const cables = kit.mesh(Mesh.MergeMeshes(cableParts, true, true) ?? cableParts[0], { static: true });
  cables.name = 'env_neon_cables';
  cables.material = poleMat;
  const stringBulb = kit.mesh(MeshBuilder.CreateSphere('env_neon_string_bulb', { diameter: 0.09, segments: 4 }, scene), { static: true });
  const stringMat = kit.material(new StandardMaterial('env_neon_string_mat', scene));
  stringMat.disableLighting = true;
  stringMat.diffuseColor = Color3.Black();
  stringBulb.material = stringMat;
  setThinInstances(stringBulb, stringLightSpecs, false);
  ctx.glow.include(stringBulb);

  // Colored neon spill on the wet street (High only; lights affect road/sidewalks exclusively)
  const spillLights: PointLight[] = [];
  if (high) {
    const spill: Array<[Color3, Vector3]> = [
      [NEON_MAGENTA, new Vector3(-6.0, 3.2, -4.5)],
      [NEON_CYAN, new Vector3(6.0, 3.6, 3.5)],
      [NEON_AMBER, new Vector3(-5.5, 3.0, 12.5)],
    ];
    spill.forEach(([col, pos], i) => {
      const l = kit.light(new PointLight(`env_neon_spill_${i}`, pos, scene));
      l.diffuse = col;
      l.specular = col;
      l.range = 13;
      l.intensity = 0;
      l.includedOnlyMeshes = [road, ...walks];
      spillLights.push(l);
    });
  }

  // ---------------------------------------------------------------------------
  // 6. Night rain + manhole steam
  // ---------------------------------------------------------------------------
  const rain = kit.particles(createEnvParticles('env_neon_rain', high ? 1400 : 520, scene, ctx.quality));
  rain.particleTexture = rainTex;
  rain.emitter = new Vector3(0, 8.5, 0);
  rain.minEmitBox = new Vector3(-9, 0, -9);
  rain.maxEmitBox = new Vector3(9, 1.5, 9);
  rain.color1 = new Color4(0.72, 0.86, 1.0, 0.26);
  rain.color2 = new Color4(0.86, 0.76, 1.0, 0.2);
  rain.colorDead = new Color4(0.7, 0.86, 1.0, 0);
  rain.minSize = 0.12;
  rain.maxSize = 0.22;
  rain.minScaleX = 0.08;
  rain.maxScaleX = 0.12;
  rain.minScaleY = 1.8;
  rain.maxScaleY = 2.8;
  rain.minLifeTime = 0.62;
  rain.maxLifeTime = 0.8;
  rain.direction1 = new Vector3(-0.4, -12, -0.2);
  rain.direction2 = new Vector3(-0.15, -13.5, 0.2);
  rain.minEmitPower = 1;
  rain.maxEmitPower = 1.1;
  rain.blendMode = ParticleSystem.BLENDMODE_ADD;
  rain.billboardMode = ParticleSystem.BILLBOARDMODE_Y;
  rain.emitRate = 0;
  rain.start();

  const steamSystems = manholePos.slice(0, 3).map(([x, z], i) => {
    const s = kit.particles(new ParticleSystem(`env_neon_steam_${i}`, high ? 60 : 30, scene));
    s.particleTexture = steamTex;
    s.emitter = new Vector3(x, 0.05, z);
    s.minEmitBox = new Vector3(-0.25, 0, -0.25);
    s.maxEmitBox = new Vector3(0.25, 0, 0.25);
    s.color1 = new Color4(0.78, 0.8, 0.86, 0.06);
    s.color2 = new Color4(0.7, 0.72, 0.8, 0.045);
    s.colorDead = new Color4(0.7, 0.72, 0.8, 0);
    s.minSize = 0.5;
    s.maxSize = 1.1;
    s.minLifeTime = 2.5;
    s.maxLifeTime = 4.2;
    s.direction1 = new Vector3(-0.12, 0.5, -0.12);
    s.direction2 = new Vector3(0.18, 0.85, 0.12);
    s.minEmitPower = 0.35;
    s.maxEmitPower = 0.6;
    s.addSizeGradient(0, 0.5);
    s.addSizeGradient(1, 2.4);
    s.minAngularSpeed = -0.4;
    s.maxAngularSpeed = 0.4;
    s.blendMode = ParticleSystem.BLENDMODE_STANDARD;
    s.emitRate = 0;
    s.start();
    return s;
  });

  kit.freezeStatics();

  const white = new Color3(1, 1, 1);

  return {
    id: 'neon_city',
    probeRenderMeshes: (): readonly AbstractMesh[] => [...signMeshes, ...tubeMeshes],
    update(_dt: number, elapsedSec: number, lighting: TimeOfDayLighting, quality: EnvironmentQualityMode, dim: number): void {
      const night = hourWindow(lighting.hour, 18, 6, 1.0);
      const xray = dim < 0.72 ? 0 : 1;
      const flicker = 0.94 + 0.06 * Math.sin(elapsedSec * 7.3) * Math.sin(elapsedSec * 19.1);

      // Signs: dimmed by overcast day, ignited 18:00-06:00
      const signGain = (0.22 + night * 1.05) * dim;
      signMats.forEach((m, i) => {
        const f = i === 0 ? flicker : 1;
        // StandardMaterial adds emissive textures -> brightness via texture level, glow via explicit tint
        signTextures[i].level = signGain * f;
        setGlowTint(m, new Color3(signGain * f, signGain * f, signGain * f));
      });
      tubeMats.forEach((m, i) => {
        const k = (0.18 + night * 1.25) * dim * (i === 1 ? flicker : 1);
        m.emissiveColor = scaledColor(neonColors[i], k);
      });
      const winGain = (0.05 + night * 0.8) * dim;
      for (const m of facadeMats) m.emissiveColor = new Color3(winGain, winGain, winGain);
      const bulbK = (0.1 + night * 1.2) * dim;
      bulbMat.emissiveColor = new Color3(1.1 * bulbK, 0.86 * bulbK, 0.6 * bulbK);
      const stringK = night * dim * (0.85 + 0.15 * Math.sin(elapsedSec * 3.1));
      stringMat.emissiveColor = new Color3(1.0 * stringK, 0.7 * stringK, 0.35 * stringK);
      spillLights.forEach((l, i) => {
        l.intensity = night * (i === 0 ? 1.6 * flicker : 1.4) * dim;
      });

      ctx.glow.setIntensity((0.25 + night * 0.75) * dim);

      // Rain + steam at night (suppressed in X-Ray); rain also wets the street a bit more
      const q = quality === 'high' ? 1 : 0.4;
      rain.emitRate = Math.round(650 * night * q * xray);
      for (const s of steamSystems) s.emitRate = Math.round((2 + 8 * night) * xray * (quality === 'high' ? 1 : 0.6));
      roadMat.roughness = lerp(1.0, 0.78, night);
      walkMat.roughness = lerp(1.0, 0.85, night);
      roadMat.environmentIntensity = (1.2 + night * 0.4) * dim;

      const c = scaledColor(white, dim);
      roadMat.albedoColor = c;
      walkMat.albedoColor = c;
      curbMat.albedoColor = c;
      for (const m of facadeMats) m.albedoColor = c;
      roofMat.albedoColor = new Color3(0.55, 0.55, 0.58).scale(dim);
      paintMat.albedoColor = new Color3(0.72, 0.72, 0.68).scale(dim);
    },
    setQuality(_quality: EnvironmentQualityMode): void {
      // Rain/steam density follows the quality passed to update(); textures/geometry refresh on the next preset build
    },
    dispose(): void {
      kit.disposeAll();
    },
  };
}
