import {
  Color3,
  Color4,
  Constants,
  Matrix,
  Mesh,
  MeshBuilder,
  ParticleSystem,
  PBRMaterial,
  StandardMaterial,
  Vector3,
} from '@babylonjs/core';
import { createSoftParticleTexture } from '../ProceduralTextures';
import {
  composeInstance,
  createEnvParticles,
  EnvTracker,
  hourWindow,
  ringRadius,
  scaledColor,
  seededRand,
  setThinInstances,
  markFloorOverlay,
  type ThinInstanceSpec,
} from '../shared/envSceneKit';
import {
  applyPbrSet,
  clamp01,
  createCardTexture,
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
  tileNoiseXY,
} from '../shared/proceduralPbr';
import type {
  EnvironmentPresetContext,
  EnvironmentPresetInstance,
  EnvironmentQualityMode,
  TimeOfDayLighting,
} from '../types';

/**
 * Pure-green dense bamboo forest.
 * Rings: clear arena 0-5.5m | sparse framing stalks 6-9m | dense segmented culms 9-30m dissolving into green EXP2 fog.
 * Palette is strictly green (deep moss, jade, emerald, celadon) - no brown/yellow anywhere.
 */

const CULM_HEIGHT = 20; // master lathe height (instances scale to 15-26m)
const CULM_BASE_R = 0.06; // master base radius (instances scale to ~0.04-0.085m)
const CULM_SEGMENTS = 12;

const GREEN_TINTS: readonly Color3[] = [
  new Color3(0.74, 1.0, 0.78), // emerald
  new Color3(0.6, 0.92, 0.7), // jade
  new Color3(0.86, 1.0, 0.88), // celadon
  new Color3(0.5, 0.8, 0.56), // deep moss
  new Color3(0.68, 0.98, 0.66), // fresh green
];

function pickTint(rng: () => number, jitter = 0.06): Color3 {
  const base = GREEN_TINTS[Math.floor(rng() * GREEN_TINTS.length) % GREEN_TINTS.length];
  const j = 1 - jitter + rng() * jitter * 2;
  // Keep green dominant: never let red/blue exceed green
  const g = Math.min(1.1, base.g * j);
  return new Color3(Math.min(base.r * j, g * 0.95), g, Math.min(base.b * j, g * 0.95));
}

/** Segmented culm via CreateLathe: node ridges + waxy internodes, gentle taper. Base at Y = 0. */
function buildCulmMaster(scene: EnvironmentPresetContext['scene'], tessellation: number): Mesh {
  const shape: Vector3[] = [new Vector3(CULM_BASE_R * 1.05, -0.08, 0)];
  const segH = CULM_HEIGHT / CULM_SEGMENTS;
  const profile: Array<[number, number]> = [
    [0.0, 1.05],
    [0.012, 1.11],
    [0.03, 1.0],
    [0.35, 0.975],
    [0.75, 0.985],
    [0.97, 1.01],
  ];
  for (let s = 0; s < CULM_SEGMENTS; s++) {
    const taper = 1 - 0.36 * (s / CULM_SEGMENTS);
    for (const [t, k] of profile) {
      const y = (s + t) * segH;
      shape.push(new Vector3(CULM_BASE_R * taper * k, y, 0));
    }
  }
  shape.push(new Vector3(CULM_BASE_R * 0.6, CULM_HEIGHT, 0));
  shape.push(new Vector3(0.0001, CULM_HEIGHT + 0.02, 0));
  const culm = MeshBuilder.CreateLathe('env_bamboo_culm_master', { shape, tessellation }, scene);
  return culm;
}

/** Crossed + horizontal leaf-spray cards (canopy clusters seen from below and from the side). */
function buildCanopyCardMaster(scene: EnvironmentPresetContext['scene']): Mesh {
  const a = MeshBuilder.CreatePlane('env_bamboo_canopy_a', { width: 1, height: 1 }, scene);
  const b = MeshBuilder.CreatePlane('env_bamboo_canopy_b', { width: 1, height: 1 }, scene);
  const c = MeshBuilder.CreatePlane('env_bamboo_canopy_c', { width: 1.2, height: 1.2 }, scene);
  b.rotation.y = Math.PI / 2;
  c.rotation.x = Math.PI / 2 - 0.25;
  for (const m of [a, b, c]) m.bakeCurrentTransformIntoVertices();
  return Mesh.MergeMeshes([a, b, c], true, true) ?? a;
}

/** Radial fronds pivoting at the base (fern / grass tuft). */
function buildTuftMaster(
  scene: EnvironmentPresetContext['scene'],
  name: string,
  fronds: number,
  w: number,
  h: number,
  outwardTilt: number
): Mesh {
  const parts: Mesh[] = [];
  for (let i = 0; i < fronds; i++) {
    const p = MeshBuilder.CreatePlane(`${name}_${i}`, { width: w, height: h }, scene);
    p.bakeTransformIntoVertices(Matrix.Translation(0, h * 0.5, 0));
    const yaw = (i / fronds) * Math.PI * 2 + (i % 2) * 0.35;
    p.bakeTransformIntoVertices(
      Matrix.RotationX(outwardTilt * (0.75 + (i % 3) * 0.15)).multiply(Matrix.RotationY(yaw))
    );
    parts.push(p);
  }
  const merged = Mesh.MergeMeshes(parts, true, true) ?? parts[0];
  merged.name = name;
  return merged;
}

function drawLanceLeaf(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  angle: number,
  len: number,
  width: number,
  fill: string
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.quadraticCurveTo(len * 0.35, -width, len, 0);
  ctx.quadraticCurveTo(len * 0.35, width, 0, 0);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.strokeStyle = 'rgba(190, 235, 190, 0.35)';
  ctx.lineWidth = Math.max(1, width * 0.12);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(len * 0.92, 0);
  ctx.stroke();
  ctx.restore();
}

const LEAF_FILLS = ['#1f6b3a', '#2f8a4c', '#3f9a5c', '#5fb07a', '#18502c', '#7cc296', '#2a7a44'];

export function buildBambooPreset(ctx: EnvironmentPresetContext): EnvironmentPresetInstance {
  const { scene } = ctx;
  const kit = new EnvTracker(scene, ctx.rootNode);
  const rng0 = seededRand(5501);

  // ---------------------------------------------------------------------------
  // 1. Procedural PBR maps
  // ---------------------------------------------------------------------------
  const heroSize = pbrTextureSize(ctx.quality, 'hero');
  const cell = newCellSample();

  // Moss bed + scattered fallen green bamboo leaves (glossy leaves vs matte moss)
  const groundSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_bamboo_ground',
      size: heroSize,
      bumpStrength: 3.2,
      sample(u, v, t): void {
        const macro = tileFbm(u, v, 3, 3, 11);
        const moss = tileFbm(u, v, 24, 4, 23);
        const fine = tileFbm(u, v, 96, 2, 37);
        const k = 0.35 + macro * 0.5 + moss * 0.25;
        t.r = 0.045 + k * 0.09 + fine * 0.03;
        t.g = 0.13 + k * 0.2 + fine * 0.05;
        t.b = 0.06 + k * 0.08 + fine * 0.02;
        t.height = moss * 0.55 + fine * 0.35 + macro * 0.1;
        t.roughness = 0.9 + fine * 0.08;
        t.ao = 0.62 + moss * 0.38;

        // Two layers of fallen leaves; each pixel checks the 3x3 neighbouring cells so leaves are never clipped
        for (let layer = 0; layer < 2; layer++) {
          const period = layer === 0 ? 14 : 19;
          const seed = layer === 0 ? 101 : 211;
          const x = u * period;
          const y = v * period;
          const cx = Math.floor(x);
          const cy = Math.floor(y);
          for (let oy = -1; oy <= 1; oy++) {
            for (let ox = -1; ox <= 1; ox++) {
              const gx = (((cx + ox) % period) + period) % period;
              const gy = (((cy + oy) % period) + period) % period;
              const id = hash2(gx, gy, seed);
              if (id > 0.62) continue;
              const px = cx + ox + hash2(gx, gy, seed + 3);
              const py = cy + oy + hash2(gx, gy, seed + 7);
              const ang = hash2(gx, gy, seed + 11) * Math.PI * 2;
              const ca = Math.cos(ang);
              const sa = Math.sin(ang);
              const dx = x - px;
              const dy = y - py;
              const lx = dx * ca + dy * sa;
              const ly = -dx * sa + dy * ca;
              const half = 0.48 + hash2(gx, gy, seed + 13) * 0.22;
              const xn = lx / half;
              if (xn <= -1 || xn >= 1) continue;
              const halfW = 0.085 * (1 - xn * xn) * (1 - 0.25 * xn);
              const ay = Math.abs(ly);
              if (ay >= halfW) continue;
              const edge = 1 - ay / halfW;
              const tone = hash2(gx, gy, seed + 17);
              // emerald / jade / celadon / deep green leaves (pale celadon = older leaves, never yellow)
              const lr = tone < 0.3 ? 0.1 : tone < 0.6 ? 0.2 : tone < 0.85 ? 0.42 : 0.06;
              const lg = tone < 0.3 ? 0.4 : tone < 0.6 ? 0.5 : tone < 0.85 ? 0.62 : 0.27;
              const lb = tone < 0.3 ? 0.19 : tone < 0.6 ? 0.3 : tone < 0.85 ? 0.46 : 0.12;
              const rib = ay < 0.008 ? 0.12 : 0;
              const shade = 0.78 + edge * 0.22;
              t.r = (lr + rib * 0.6) * shade;
              t.g = (lg + rib) * shade;
              t.b = (lb + rib * 0.5) * shade;
              t.height = 0.72 + edge * 0.18 + layer * 0.05;
              t.roughness = 0.34 + (1 - edge) * 0.12;
              t.ao = 1;
            }
          }
        }
      },
    })
  );
  groundSet.setTiling(19, 19);

  // Culm: u = along one internode (tiled per segment), v = around. Waxy fibres + pale celadon node bloom
  const culmSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_bamboo_culm',
      size: pbrTextureSize(ctx.quality, 'prop'),
      bumpStrength: 1.6,
      sample(u, v, t): void {
        const fibre = tileNoiseXY(u, v, 3, 96, 41) * 0.6 + tileNoiseXY(u, v, 6, 192, 43) * 0.4;
        const mottle = tileFbm(u, v, 4, 3, 47);
        const distNode = Math.min(u, 1 - u);
        const bloom = smoothstep(0.16, 0.02, 1 - u) * 0.8; // white wax ring just below the next node
        const nodeDark = smoothstep(0.03, 0.0, distNode);
        const g = 0.34 + mottle * 0.16 + fibre * 0.06;
        t.r = 0.09 + mottle * 0.05 + bloom * 0.35;
        t.g = g + bloom * 0.28;
        t.b = 0.14 + mottle * 0.06 + bloom * 0.3;
        t.r *= 1 - nodeDark * 0.35;
        t.g *= 1 - nodeDark * 0.3;
        t.b *= 1 - nodeDark * 0.35;
        t.height = fibre * 0.4 + nodeDark * 0.3;
        t.roughness = 0.35 + fibre * 0.06 + bloom * 0.1 + mottle * 0.02;
        t.ao = 1 - nodeDark * 0.35;
      },
    })
  );
  culmSet.setTiling(CULM_SEGMENTS, 1);

  // Alpha cards (canvas drawn): canopy leaf sprays, fern fronds, grass blades
  const canopyTex = kit.texture(
    createCardTexture(scene, 'env_bamboo_canopy_tex', 512, 512, (c, w, h) => {
      const rng = seededRand(77);
      for (let twig = 0; twig < 7; twig++) {
        const tx = w * (0.2 + rng() * 0.6);
        const ty = h * (0.2 + rng() * 0.6);
        const leaves = 7 + Math.floor(rng() * 6);
        for (let i = 0; i < leaves; i++) {
          const ang = rng() * Math.PI * 2;
          const len = w * (0.13 + rng() * 0.12);
          drawLanceLeaf(c, tx, ty, ang, len, len * 0.13, LEAF_FILLS[Math.floor(rng() * LEAF_FILLS.length)]);
        }
      }
    })
  );
  const fernTex = kit.texture(
    createCardTexture(scene, 'env_bamboo_fern_tex', 256, 512, (c, w, h) => {
      // Rachis from bottom-center upward with alternating pinnae shrinking toward the tip
      const steps = 22;
      for (let i = 0; i < steps; i++) {
        const t = i / steps;
        const y = h * (0.98 - t * 0.92);
        const x = w * 0.5 + Math.sin(t * 2.2) * w * 0.06;
        const len = w * 0.42 * (1 - t * 0.85) * (t < 0.08 ? t / 0.08 : 1);
        const fill = LEAF_FILLS[i % LEAF_FILLS.length];
        drawLanceLeaf(c, x, y, -Math.PI * 0.12 - 0.15, len, len * 0.18, fill);
        drawLanceLeaf(c, x, y, Math.PI + Math.PI * 0.12 + 0.15, len, len * 0.18, fill);
      }
      c.strokeStyle = '#2b6e3c';
      c.lineWidth = 3;
      c.beginPath();
      c.moveTo(w * 0.5, h);
      c.quadraticCurveTo(w * 0.56, h * 0.5, w * 0.5 + Math.sin(2.2) * w * 0.06, h * 0.06);
      c.stroke();
    })
  );
  const grassTex = kit.texture(
    createCardTexture(scene, 'env_bamboo_grass_tex', 256, 256, (c, w, h) => {
      const rng = seededRand(91);
      for (let i = 0; i < 26; i++) {
        const x0 = w * (0.15 + rng() * 0.7);
        const lean = (rng() - 0.5) * w * 0.5;
        const top = h * (0.05 + rng() * 0.45);
        c.beginPath();
        c.moveTo(x0 - 3, h);
        c.quadraticCurveTo(x0 + lean * 0.3, h * 0.55, x0 + lean, top);
        c.quadraticCurveTo(x0 + lean * 0.3 + 2, h * 0.55, x0 + 3, h);
        c.closePath();
        c.fillStyle = LEAF_FILLS[Math.floor(rng() * LEAF_FILLS.length)];
        c.fill();
      }
    })
  );

  // Komorebi dapple (tileable soft light pools) + light-shaft gradient
  const dappleTex = kit.texture(createCanvasTexture(scene, 'env_bamboo_dapple_tex', 256, 256, { alpha: true }));
  fillTexturePixels(dappleTex, 256, 256, (u, v, out) => {
    tileCellular(u, v, 11, 301, cell);
    const big = smoothstep(0.34, 0.08, cell.f1) * (cell.id > 0.45 ? 1 : 0.3);
    tileCellular(u, v, 23, 307, cell);
    const small = smoothstep(0.26, 0.06, cell.f1) * (cell.id > 0.55 ? 0.6 : 0);
    const a = clamp01(big + small);
    out[0] = 0.82;
    out[1] = 1.0;
    out[2] = 0.8;
    out[3] = a;
  });
  const shaftTex = kit.texture(createCanvasTexture(scene, 'env_bamboo_shaft_tex', 64, 256, { alpha: true, wrap: false }));
  fillTexturePixels(shaftTex, 64, 256, (u, v, out) => {
    const across = Math.sin(u * Math.PI);
    const along = smoothstep(0.0, 0.25, v) * smoothstep(1.0, 0.55, v);
    out[0] = 0.88;
    out[1] = 1.0;
    out[2] = 0.86;
    out[3] = across * across * along;
  });
  const particleTex = kit.texture(createSoftParticleTexture(scene, 'env_bamboo_particle_tex', false));

  // ---------------------------------------------------------------------------
  // 2. Y = 0 ground (moss + fallen leaves), receives the character shadow
  // ---------------------------------------------------------------------------
  const ground = kit.mesh(MeshBuilder.CreateGround('env_bamboo_ground', { width: 76, height: 76, subdivisions: 1 }, scene), {
    static: true,
    receiveShadows: true,
  });
  ground.position.y = 0;
  const groundMat = kit.material(new PBRMaterial('env_bamboo_ground_mat', scene));
  applyPbrSet(groundMat, groundSet, { bumpLevel: 0.9, environmentIntensity: 0.55 });
  ground.material = groundMat;

  // ---------------------------------------------------------------------------
  // 3. Segmented bamboo culms (thin instances: per-instance green tint, radius, height, 1-4 deg lean)
  // ---------------------------------------------------------------------------
  const culm = kit.mesh(buildCulmMaster(scene, ctx.quality === 'high' ? 12 : 8), { static: true });
  const culmMat = kit.material(new PBRMaterial('env_bamboo_culm_mat', scene));
  applyPbrSet(culmMat, culmSet, { bumpLevel: 0.6, environmentIntensity: 0.7 });
  culm.material = culmMat;

  const canopy = kit.mesh(buildCanopyCardMaster(scene), { static: true });
  canopy.name = 'env_bamboo_canopy_master';
  const canopyMat = kit.material(new PBRMaterial('env_bamboo_canopy_mat', scene));
  canopyMat.albedoTexture = canopyTex;
  canopyMat.useAlphaFromAlbedoTexture = true;
  canopyMat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHATEST;
  canopyMat.alphaCutOff = 0.4;
  canopyMat.backFaceCulling = false;
  canopyMat.twoSidedLighting = true;
  canopyMat.metallic = 0;
  canopyMat.roughness = 0.42;
  canopyMat.environmentIntensity = 0.6;
  canopy.material = canopyMat;

  const fern = kit.mesh(buildTuftMaster(scene, 'env_bamboo_fern_master', 6, 0.42, 0.95, 0.95), { static: true });
  const fernMat = kit.material(new PBRMaterial('env_bamboo_fern_mat', scene));
  fernMat.albedoTexture = fernTex;
  fernMat.useAlphaFromAlbedoTexture = true;
  fernMat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHATEST;
  fernMat.alphaCutOff = 0.42;
  fernMat.backFaceCulling = false;
  fernMat.twoSidedLighting = true;
  fernMat.metallic = 0;
  fernMat.roughness = 0.5;
  fern.material = fernMat;

  const grass = kit.mesh(buildTuftMaster(scene, 'env_bamboo_grass_master', 3, 0.55, 0.42, 0.35), { static: true });
  const grassMat = kit.material(new PBRMaterial('env_bamboo_grass_mat', scene));
  grassMat.albedoTexture = grassTex;
  grassMat.useAlphaFromAlbedoTexture = true;
  grassMat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHATEST;
  grassMat.alphaCutOff = 0.45;
  grassMat.backFaceCulling = false;
  grassMat.twoSidedLighting = true;
  grassMat.metallic = 0;
  grassMat.roughness = 0.6;
  grass.material = grassMat;

  const populate = (quality: EnvironmentQualityMode): void => {
    const rng = seededRand(202612);
    const high = quality === 'high';
    const culms: ThinInstanceSpec[] = [];
    const leaves: ThinInstanceSpec[] = [];
    const ferns: ThinInstanceSpec[] = [];
    const tufts: ThinInstanceSpec[] = [];

    const addCulm = (x: number, z: number): void => {
      const r = Math.hypot(x, z);
      if (r < 6.0) {
        const k = 6.0 / Math.max(0.01, r);
        x *= k;
        z *= k;
      }
      const height = 15 + rng() * 11; // 15-26m
      const radius = 0.7 + rng() * 0.72;
      const leanMag = ((1 + rng() * 3) * Math.PI) / 180; // 1-4 deg
      const leanDir = rng() * Math.PI * 2;
      culms.push({
        matrix: composeInstance(
          new Vector3(radius, height / CULM_HEIGHT, radius),
          rng() * Math.PI * 2,
          Math.cos(leanDir) * leanMag,
          Math.sin(leanDir) * leanMag,
          new Vector3(x, 0, z)
        ),
        color: pickTint(rng),
      });
      // Upper canopy 10-20m: leaf sprays clustered along the culm's upper third
      const sprays = high ? 3 : 2;
      for (let s = 0; s < sprays; s++) {
        const y = Math.min(20, Math.max(10, height * (0.55 + rng() * 0.4)));
        // Follow the lean so sprays stay attached to the culm
        const off = y * Math.tan(leanMag);
        const a = rng() * Math.PI * 2;
        const d = 0.4 + rng() * 1.1;
        leaves.push({
          matrix: composeInstance(
            2.0 + rng() * 2.4,
            rng() * Math.PI * 2,
            (rng() - 0.5) * 0.5,
            (rng() - 0.5) * 0.5,
            new Vector3(x + Math.sin(leanDir) * -off + Math.cos(a) * d, y, z + Math.cos(leanDir) * off + Math.sin(a) * d)
          ),
          color: pickTint(rng, 0.1),
        });
      }
      // Ferns hug clump bases
      if (rng() < 0.55) {
        ferns.push({
          matrix: composeInstance(0.8 + rng() * 0.7, rng() * Math.PI * 2, 0, 0, new Vector3(x + (rng() - 0.5) * 0.8, 0, z + (rng() - 0.5) * 0.8)),
          color: pickTint(rng, 0.1),
        });
      }
    };

    // Ring 1 (6-9m): a few solitary framing culms
    const framing = high ? 14 : 9;
    for (let i = 0; i < framing; i++) {
      const a = (i / framing) * Math.PI * 2 + (rng() - 0.5) * 0.35;
      const r = 6.2 + rng() * 2.8;
      addCulm(Math.cos(a) * r, Math.sin(a) * r);
    }
    // Ring 2 (9-30m): dense clumps
    const clumps = high ? 38 : 26;
    const perClump = high ? 7 : 5;
    for (let c = 0; c < clumps; c++) {
      const a = rng() * Math.PI * 2;
      const r = ringRadius(rng, 9.5, 29);
      const cx = Math.cos(a) * r;
      const cz = Math.sin(a) * r;
      const n = perClump - 1 + Math.floor(rng() * 3);
      for (let i = 0; i < n; i++) {
        const sa = rng() * Math.PI * 2;
        const sr = 0.15 + Math.pow(rng(), 0.7) * 1.4;
        addCulm(cx + Math.cos(sa) * sr, cz + Math.sin(sa) * sr);
      }
    }

    // Perimeter blend: ferns + grass tufts from 5.2m outward (density rises with radius), arena stays clean
    const fernCount = high ? 320 : 170;
    for (let i = 0; i < fernCount; i++) {
      const a = rng() * Math.PI * 2;
      const r = 5.4 + Math.pow(rng(), 0.75) * 14;
      ferns.push({
        matrix: composeInstance(0.55 + rng() * 0.75, rng() * Math.PI * 2, 0, 0, new Vector3(Math.cos(a) * r, 0, Math.sin(a) * r)),
        color: pickTint(rng, 0.12),
      });
    }
    const tuftCount = high ? 360 : 180;
    for (let i = 0; i < tuftCount; i++) {
      const a = rng() * Math.PI * 2;
      const r = 5.0 + Math.pow(rng(), 0.9) * 9;
      tufts.push({
        matrix: composeInstance(0.6 + rng() * 0.8, rng() * Math.PI * 2, 0, 0, new Vector3(Math.cos(a) * r, 0, Math.sin(a) * r)),
        color: pickTint(rng, 0.12),
      });
    }

    setThinInstances(culm, culms, true);
    setThinInstances(canopy, leaves, true);
    setThinInstances(fern, ferns, true);
    setThinInstances(grass, tufts, true);
  };
  populate(ctx.quality);

  // ---------------------------------------------------------------------------
  // 4. Komorebi: dappled light pools on the floor + soft light shafts through canopy gaps
  // ---------------------------------------------------------------------------
  const dapple = kit.mesh(MeshBuilder.CreateGround('env_bamboo_komorebi', { width: 30, height: 30, subdivisions: 1 }, scene));
  const dappleMat = kit.material(new StandardMaterial('env_bamboo_komorebi_mat', scene));
  dappleTex.uScale = 3.2;
  dappleTex.vScale = 3.2;
  dappleMat.disableLighting = true;
  dappleMat.diffuseColor = Color3.Black();
  dappleMat.emissiveTexture = dappleTex;
  dappleMat.opacityTexture = dappleTex;
  dappleMat.alphaMode = Constants.ALPHA_ADD;
  dappleMat.backFaceCulling = true;
  dapple.material = dappleMat;
  markFloorOverlay(dapple, 0.01, dappleMat);

  const shaft = kit.mesh(
    (() => {
      const a = MeshBuilder.CreatePlane('env_bamboo_shaft_a', { width: 1, height: 1 }, scene);
      const b = MeshBuilder.CreatePlane('env_bamboo_shaft_b', { width: 1, height: 1 }, scene);
      b.rotation.y = Math.PI / 2;
      b.bakeCurrentTransformIntoVertices();
      const m = Mesh.MergeMeshes([a, b], true, true) ?? a;
      m.name = 'env_bamboo_light_shafts';
      return m;
    })(),
    { static: true }
  );
  const shaftMat = kit.material(new StandardMaterial('env_bamboo_shaft_mat', scene));
  shaftMat.disableLighting = true;
  shaftMat.diffuseColor = Color3.Black();
  shaftMat.emissiveTexture = shaftTex;
  shaftMat.opacityTexture = shaftTex;
  shaftMat.alphaMode = Constants.ALPHA_ADD;
  shaftMat.backFaceCulling = false;
  shaftMat.disableDepthWrite = true;
  shaft.material = shaftMat;
  const shaftSpecs: ThinInstanceSpec[] = [];
  for (let i = 0; i < 7; i++) {
    const a = rng0() * Math.PI * 2;
    const r = 3.5 + rng0() * 9;
    const len = 16 + rng0() * 6;
    shaftSpecs.push({
      matrix: composeInstance(
        new Vector3(1.2 + rng0() * 1.6, len, 1.2 + rng0() * 1.6),
        rng0() * Math.PI,
        0.22,
        -0.12,
        new Vector3(Math.cos(a) * r, len * 0.5 - 0.6, Math.sin(a) * r)
      ),
    });
  }
  setThinInstances(shaft, shaftSpecs, false);

  // ---------------------------------------------------------------------------
  // 5. Particles: daytime pale-green pollen motes, night pale-green fireflies
  // ---------------------------------------------------------------------------
  const pollen = kit.particles(createEnvParticles('env_bamboo_pollen', 140, scene, ctx.quality));
  pollen.particleTexture = particleTex;
  pollen.emitter = new Vector3(0, 2.2, 0);
  pollen.minEmitBox = new Vector3(-8, -1.6, -8);
  pollen.maxEmitBox = new Vector3(8, 3.2, 8);
  pollen.color1 = new Color4(0.86, 1.0, 0.84, 0.32);
  pollen.color2 = new Color4(0.74, 0.96, 0.78, 0.22);
  pollen.colorDead = new Color4(0.8, 1.0, 0.8, 0);
  pollen.minSize = 0.016;
  pollen.maxSize = 0.04;
  pollen.minLifeTime = 4;
  pollen.maxLifeTime = 8;
  pollen.direction1 = new Vector3(-0.16, -0.06, -0.14);
  pollen.direction2 = new Vector3(0.2, 0.14, 0.18);
  pollen.minEmitPower = 0.08;
  pollen.maxEmitPower = 0.22;
  pollen.blendMode = ParticleSystem.BLENDMODE_ADD;
  pollen.emitRate = 0;
  pollen.start();

  const fireflies = kit.particles(createEnvParticles('env_bamboo_fireflies', 120, scene, ctx.quality));
  fireflies.particleTexture = particleTex;
  fireflies.emitter = new Vector3(0, 1.4, 0);
  fireflies.minEmitBox = new Vector3(-12, -1.0, -12);
  fireflies.maxEmitBox = new Vector3(12, 2.6, 12);
  fireflies.color1 = new Color4(0.72, 1.0, 0.74, 0.9);
  fireflies.color2 = new Color4(0.6, 0.95, 0.7, 0.75);
  fireflies.colorDead = new Color4(0.5, 0.9, 0.6, 0);
  fireflies.minSize = 0.03;
  fireflies.maxSize = 0.06;
  fireflies.minLifeTime = 3.5;
  fireflies.maxLifeTime = 7;
  fireflies.direction1 = new Vector3(-0.3, -0.15, -0.3);
  fireflies.direction2 = new Vector3(0.3, 0.25, 0.3);
  fireflies.minEmitPower = 0.1;
  fireflies.maxEmitPower = 0.32;
  fireflies.blendMode = ParticleSystem.BLENDMODE_ADD;
  fireflies.emitRate = 0;
  fireflies.start();

  ctx.glow.setIntensity(0); // the forest has no emissive props: keep the shared GlowLayer disabled

  kit.freezeStatics();

  const white = new Color3(1, 1, 1);

  return {
    id: 'bamboo',
    update(
      _dt: number,
      elapsedSec: number,
      lighting: TimeOfDayLighting,
      quality: EnvironmentQualityMode,
      dim: number
    ): void {
      const q = quality === 'high' ? 1 : 0.55;
      const xray = dim < 0.7 ? 0.2 : 1;
      const sunUp = smoothstep(0.05, 0.45, lighting.sunDirection.y) * lighting.dayFactor;

      // Dappled light follows the sun; gentle sway of the canopy
      // Additive overlays: the (pale-green) texture is the light color, mesh.visibility is the strength
      const dappleGain = 0.2 * sunUp * dim;
      dapple.visibility = dappleGain;
      dappleTex.uOffset = Math.sin(elapsedSec * 0.21) * 0.012;
      dappleTex.vOffset = Math.cos(elapsedSec * 0.17) * 0.01;
      const shaftGain = 0.16 * sunUp * (1 - lighting.goldenFactor * 0.4) * dim;
      shaft.visibility = shaftGain;
      shaft.setEnabled(shaftGain > 0.004);
      dapple.setEnabled(dappleGain > 0.004);

      pollen.emitRate = Math.round(18 * sunUp * q * xray);
      const nightPop = hourWindow(lighting.hour, 19.5, 5, 1.5) * lighting.nightFactor;
      const pulse = 0.8 + 0.2 * Math.sin(elapsedSec * 2.3);
      fireflies.emitRate = Math.round(16 * nightPop * q * xray);
      fireflies.color1 = new Color4(0.72 * pulse, 1.0 * pulse, 0.74 * pulse, 0.9 * dim);

      const c = scaledColor(white, dim);
      groundMat.albedoColor = c;
      culmMat.albedoColor = c;
      canopyMat.albedoColor = c;
      fernMat.albedoColor = c;
      grassMat.albedoColor = c;
      groundMat.environmentIntensity = lerp(0.55, 0.3, lighting.nightFactor);
    },
    setQuality(quality: EnvironmentQualityMode): void {
      populate(quality);
    },
    dispose(): void {
      kit.disposeAll();
    },
  };
}
