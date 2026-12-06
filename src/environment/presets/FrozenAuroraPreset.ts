import {
  AbstractMesh,
  Color3,
  Color4,
  Constants,
  Effect,
  Mesh,
  MeshBuilder,
  ParticleSystem,
  PBRMaterial,
  ShaderMaterial,
  Vector3,
  VertexBuffer,
  VertexData,
} from '@babylonjs/core';
import { createSoftParticleTexture } from '../ProceduralTextures';
import {
  applyPlanarWorldUVs,
  composeInstance,
  createEnvParticles,
  EnvTracker,
  hourWindow,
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
  lerp,
  newCellSample,
  pbrTextureSize,
  smoothstep,
  tileCellular,
  tileFbm,
  tileNoise,
  tileNoiseXY,
} from '../shared/proceduralPbr';
import type {
  EnvironmentPresetContext,
  EnvironmentPresetInstance,
  EnvironmentQualityMode,
  TimeOfDayLighting,
} from '../types';

/**
 * Frozen Lake & Aurora Tundra ("frozen_aurora").
 *
 * Spatial layout:
 * - Expansive flat frozen lake at Y = 0 (clear unobstructed center r = 0..14m, well beyond the r = 6.5m rule).
 * - PBR clearCoat + procedural cracked glacial ice & windblown snow mask (glossy ice cracks vs matte snow).
 * - Gentle far-shore snowbank ring (r = 14.5..28m), sparse snow-dusted pine silhouettes & frost boulders (r = 14.4..20.5m),
 *   and a full 360-degree ring of distant snow-capped alpine mountain silhouettes (r = 21.5..26.5m, safely inside maxZ = 35).
 * - 0-24h highlights: crisp sunlit ice glare by day, pink/violet alpenglow at dawn/dusk, undulating translucent emerald-cyan
 *   Aurora Borealis shader ribbons fading in during 20:00-04:00, plus light falling snow particles.
 */

const ICE_TILE = 6.8;

// ---------------------------------------------------------------------------
// Aurora Borealis Undulating Curtain Shader (precision highp float, WebGL1/2 mobile-safe)
// ---------------------------------------------------------------------------

const AURORA_SHADER_NAME = 'envFrozenAuroraRibbon';

function ensureAuroraShaderRegistered(): void {
  if (Effect.ShadersStore[`${AURORA_SHADER_NAME}VertexShader`]) return;

  Effect.ShadersStore[`${AURORA_SHADER_NAME}VertexShader`] = `
    precision highp float;
    attribute vec3 position;
    attribute vec2 uv;

    uniform mat4 world;
    uniform mat4 worldViewProjection;
    uniform float uTime;
    uniform float uPhase;

    varying vec2 vUv;
    varying vec3 vLocalDir;

    void main(void) {
      vUv = uv;
      // Gentle magnetic billowing wave along the ribbon length (u) amplified slightly toward the curtain top (v)
      float sway1 = sin(uv.x * 11.5 + uTime * 0.42 + uPhase) * 0.95;
      float sway2 = cos(uv.x * 21.0 - uTime * 0.28 + uPhase * 1.7) * 0.42;
      float lift = sin(uv.x * 7.2 + uTime * 0.31 + uPhase * 0.8) * 0.55;
      float amp = 0.45 + uv.y * 0.85;

      vec3 p = position;
      vec2 horizDir = normalize(vec2(p.x, p.z) + vec2(0.0001));
      p.x += horizDir.x * (sway1 + sway2) * amp;
      p.z += horizDir.y * (sway1 + sway2) * amp;
      p.y += lift * (0.3 + uv.y * 0.7);

      vLocalDir = normalize(p);
      gl_Position = worldViewProjection * vec4(p, 1.0);
    }
  `;

  Effect.ShadersStore[`${AURORA_SHADER_NAME}FragmentShader`] = `
    precision highp float;

    varying vec2 vUv;
    varying vec3 vLocalDir;

    uniform float uTime;
    uniform float uStrength;
    uniform float uPhase;

    void main(void) {
      if (uStrength <= 0.002) discard;

      float u = vUv.x;
      float v = vUv.y;

      // Multi-harmonic undulating horizontal curtain waves & vertical auroral ray striations
      float drift1 = u * 18.0 + uTime * 0.24 + uPhase;
      float drift2 = u * 41.0 - uTime * 0.36 + uPhase * 2.1;
      float drift3 = u * 73.0 + uTime * 0.52 + uPhase * 3.7;

      float fold = 0.5 + 0.5 * sin(u * 9.5 + sin(u * 4.2 - uTime * 0.19 + uPhase) * 2.4 + uTime * 0.16);
      float raysA = pow(0.5 + 0.5 * sin(drift1 + sin(drift2 * 0.35) * 1.4), 2.4);
      float raysB = pow(0.5 + 0.5 * sin(drift2 + cos(u * 13.0 + uTime * 0.22)), 3.2);
      float fineRay = 0.5 + 0.5 * sin(drift3 + v * 3.0);

      // Vertical curtain profile: razor-crisp luminous lower ionization edge fading dreamily upward
      float lowerEdge = smoothstep(0.0, 0.17, v);
      float upperFade = pow(1.0 - smoothstep(0.24, 1.0, v), 1.65);
      float vertProfile = lowerEdge * upperFade;

      // Soft horizontal ribbon tip tapering + horizon elevation guard so aurora stays cleanly above mountain crests
      float horizEdge = smoothstep(0.0, 0.14, u) * smoothstep(1.0, 0.86, u);
      float horizonGuard = smoothstep(0.11, 0.26, normalize(vLocalDir).y);

      float shimmer = (0.42 + 0.58 * fold) * (0.45 + 0.72 * raysA + 0.45 * raysB) * (0.82 + 0.18 * fineRay);
      float alpha = vertProfile * horizEdge * horizonGuard * shimmer * uStrength;
      if (alpha <= 0.003) discard;

      // Authentic emerald -> arctic cyan-teal -> delicate polar violet vertical emission gradient
      vec3 emerald = vec3(0.07, 0.96, 0.52);
      vec3 cyanTeal = vec3(0.06, 0.78, 0.94);
      vec3 violetTop = vec3(0.38, 0.18, 0.74);

      vec3 col = mix(emerald, cyanTeal, smoothstep(0.14, 0.56, v));
      col = mix(col, violetTop, smoothstep(0.54, 0.92, v) * 0.68);
      // Bright oxygen-green core highlight along the lower curtain fold
      float coreRim = smoothstep(0.08, 0.20, v) * (1.0 - smoothstep(0.20, 0.42, v)) * raysA;
      col += vec3(0.16, 0.55, 0.34) * coreRim;

      gl_FragColor = vec4(col * alpha * 1.25, clamp(alpha * 0.92, 0.0, 0.92));
    }
  `;
}

// ---------------------------------------------------------------------------
// Shared Windblown Snow Mask (synchronized between PBR maps and clearCoat mask)
// ---------------------------------------------------------------------------

function sampleSnowAndCrack(
  u: number,
  v: number,
  cell: ReturnType<typeof newCellSample>
): { snow: number; majorCrack: number; fineCrack: number; depth: number; driftGrain: number } {
  // Warped Voronoi stress cracks in the lake ice
  const warpU = u + (tileFbm(u, v, 3, 3, 17) - 0.5) * 0.09;
  const warpV = v + (tileFbm(u, v, 3, 3, 23) - 0.5) * 0.09;

  tileCellular(warpU, warpV, 4, 31, cell);
  const d1 = cell.f2 - cell.f1;
  const majorCrack = smoothstep(0.036, 0.0, d1);

  tileCellular(warpU, warpV, 11, 47, cell);
  const d2 = cell.f2 - cell.f1;
  const fineCrack = smoothstep(0.032, 0.0, d2) * smoothstep(0.28, 0.68, tileFbm(u, v, 5, 2, 53));

  // Sweeping windblown sastrugi snow drifts (anisotropic stretched across wind vector)
  const drift = tileNoiseXY(u, v, 2, 7, 61) * 0.55 + tileFbm(u, v, 4, 4, 67) * 0.45;
  const windStreak = tileNoiseXY(u, v, 3, 16, 73);
  const snowField = drift * 0.72 + windStreak * 0.28;
  // Crisp but natural wind-scoured border separating glossy exposed ice from matte snow patches
  const snow = smoothstep(0.52, 0.66, snowField);

  const depth = tileFbm(u, v, 3, 3, 83);
  const driftGrain = tileNoise(u, v, 128, 89) * 0.6 + tileNoise(u, v, 256, 97) * 0.4;
  return { snow, majorCrack, fineCrack, depth, driftGrain };
}

// ---------------------------------------------------------------------------
// Procedural Geometry Builders (Mountains, Snow-Dusted Pines, Shore Ring, Aurora Curtains)
// ---------------------------------------------------------------------------

/** Craggy snow-capped alpine peak ridge mesh (unit base radius ~1, height = 1, UV.y = normalized elevation). */
function buildAlpinePeakMaster(
  scene: EnvironmentPresetContext['scene'],
  name: string,
  seed: number,
  high: boolean
): Mesh {
  const radialSegs = high ? 28 : 18;
  const rings = high ? 12 : 8;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let ir = 0; ir <= rings; ir++) {
    const tv = ir / rings; // 0 = base, 1 = summit
    const baseR = Math.pow(1.0 - tv, 0.88);
    for (let ia = 0; ia <= radialSegs; ia++) {
      const tu = ia / radialSegs;
      const theta = tu * Math.PI * 2;

      // Sharp glacial arête ridges & cirque gullies
      const ridge1 = Math.abs(Math.sin(theta * 2.0 + seed)) * 0.34;
      const ridge2 = Math.abs(Math.cos(theta * 3.0 - seed * 1.4)) * 0.22;
      const crag = Math.sin(theta * 5.0 + tv * 6.5 + seed * 2.1) * 0.09;
      const ridgeProfile = 0.72 + ridge1 + ridge2 + crag;

      const r = baseR * ridgeProfile;
      // Slightly off-center twin-shoulder summit crest for authentic mountain silhouette
      const shoulder = Math.sin(theta * 2.0 + seed * 0.7) * 0.14 * tv * (1.0 - tv);
      const y = Math.pow(tv, 1.08) + shoulder;

      positions.push(Math.cos(theta) * r, y, Math.sin(theta) * r * 0.72);
      // Perturb v slightly with ridge height so the snowline dips realistically into gullies
      const snowUvV = clamp01(tv + (ridge1 - 0.16) * 0.22 + crag * 0.5);
      uvs.push(tu * 3.0, snowUvV);
    }
  }

  const stride = radialSegs + 1;
  for (let ir = 0; ir < rings; ir++) {
    for (let ia = 0; ia < radialSegs; ia++) {
      const a = ir * stride + ia;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices.push(a, b, d, a, d, c);
    }
  }

  const normals: number[] = [];
  VertexData.ComputeNormals(positions, indices, normals);
  const vd = new VertexData();
  vd.positions = positions;
  vd.normals = normals;
  vd.uvs = uvs;
  vd.indices = indices;

  const mesh = new Mesh(name, scene);
  vd.applyToMesh(mesh);
  return mesh;
}

/** Multi-tiered snow-dusted boreal pine silhouette (base at Y = 0, height = 1.0 normalized). */
function buildSnowPineMaster(scene: EnvironmentPresetContext['scene'], high: boolean): Mesh {
  const parts: Mesh[] = [];
  const segs = high ? 10 : 7;

  // Slender dark trunk (UV.y kept low in dark bark zone)
  const trunk = MeshBuilder.CreateCylinder(
    'env_aurora_pine_trunk',
    { diameterTop: 0.035, diameterBottom: 0.075, height: 0.26, tessellation: 6 },
    scene
  );
  trunk.position.y = 0.13;
  trunk.bakeCurrentTransformIntoVertices();
  const trunkUvs = trunk.getVerticesData(VertexBuffer.UVKind);
  if (trunkUvs) {
    for (let i = 1; i < trunkUvs.length; i += 2) trunkUvs[i] = 0.04;
    trunk.setVerticesData(VertexBuffer.UVKind, trunkUvs);
  }
  parts.push(trunk);

  // 4 stacked irregular evergreen bough tiers; UV.y maps 0.15 (dark pine underside) -> 0.95 (snow-dusted bough crown)
  const tiers: Array<[number, number, number]> = [
    // [baseY, height, baseRadius]
    [0.18, 0.34, 0.34],
    [0.37, 0.31, 0.28],
    [0.55, 0.27, 0.21],
    [0.72, 0.28, 0.13],
  ];

  tiers.forEach(([baseY, h, rad], ti) => {
    const cone = MeshBuilder.CreateCylinder(
      `env_aurora_pine_tier_${ti}`,
      { diameterTop: 0.015, diameterBottom: rad * 2, height: h, tessellation: segs, subdivisions: 2 },
      scene
    );
    const pos = cone.getVerticesData(VertexBuffer.PositionKind);
    const uvs = cone.getVerticesData(VertexBuffer.UVKind);
    if (pos && uvs) {
      for (let i = 0, j = 0; i < pos.length; i += 3, j += 2) {
        const x = pos[i];
        const y = pos[i + 1];
        const z = pos[i + 2];
        const ty = clamp01((y + h * 0.5) / h); // 0 = bottom fringe, 1 = top apex
        const ang = Math.atan2(z, x);
        // Jagged bough notches around bottom edge for organic spruce silhouette
        const boughJag = 1.0 + Math.sin(ang * 5.0 + ti * 1.9) * 0.16 * (1.0 - ty) + Math.cos(ang * 3.0 - ti) * 0.08;
        const droop = -(1.0 - ty) * 0.04 * (0.5 + 0.5 * Math.sin(ang * 5.0 + ti * 1.9));
        pos[i] = x * boughJag;
        pos[i + 1] = y + h * 0.5 + baseY + droop;
        pos[i + 2] = z * boughJag;
        // Map V so upper outer boughs pick up crisp snow dusting while lower fringe stays dark evergreen
        uvs[j + 1] = clamp01(0.16 + ty * 0.8 + (ti / 4) * 0.08);
      }
      cone.updateVerticesData(VertexBuffer.PositionKind, pos);
      cone.setVerticesData(VertexBuffer.UVKind, uvs);
      cone.createNormals(false);
    }
    parts.push(cone);
  });

  const merged = Mesh.MergeMeshes(parts, true, true) ?? parts[0];
  merged.name = 'env_aurora_pine_master';
  return merged;
}

/** Gentle snowdrift shoreline collar outside r = 14m so the flat Y=0 frozen lake transitions cleanly to the tundra shore. */
function buildShorelineSnowRing(scene: EnvironmentPresetContext['scene'], high: boolean): Mesh {
  const radialSegs = high ? 64 : 40;
  const rings = 5;
  const radii = [13.8, 15.2, 18.0, 22.2, 28.0];
  const baseHeights = [-0.06, 0.04, 0.36, 0.78, 1.15];
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let ir = 0; ir < rings; ir++) {
    const rBase = radii[ir];
    const hBase = baseHeights[ir];
    for (let ia = 0; ia <= radialSegs; ia++) {
      const tu = ia / radialSegs;
      const a = tu * Math.PI * 2;
      // Natural undulating lake cove shoreline
      const cove = Math.sin(a * 3.0 + 0.6) * 1.2 + Math.cos(a * 5.0 - 1.1) * 0.65;
      const r = Math.max(12.6, rBase + cove * (ir === 0 ? 0.5 : 1.0));
      const undul = ir === 0 ? 0 : (Math.sin(a * 4.0 + ir) * 0.16 + Math.cos(a * 7.0 - ir * 1.5) * 0.1) * (ir / 4);
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      positions.push(x, hBase + undul, z);
      uvs.push(x / 6.5, z / 6.5);
    }
  }

  const stride = radialSegs + 1;
  for (let ir = 0; ir < rings - 1; ir++) {
    for (let ia = 0; ia < radialSegs; ia++) {
      const a = ir * stride + ia;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices.push(a, c, d, a, d, b);
    }
  }

  const normals: number[] = [];
  VertexData.ComputeNormals(positions, indices, normals);
  const vd = new VertexData();
  vd.positions = positions;
  vd.normals = normals;
  vd.uvs = uvs;
  vd.indices = indices;

  const mesh = new Mesh('env_aurora_shore_snow', scene);
  vd.applyToMesh(mesh);
  return mesh;
}

/** Sweeping curved Aurora Borealis sky ribbon mesh (UV.x = along curtain, UV.y = vertical 0 bottom -> 1 top). */
function buildAuroraRibbon(
  scene: EnvironmentPresetContext['scene'],
  name: string,
  opts: {
    radius: number;
    startAngle: number;
    arcSpan: number;
    baseY: number;
    height: number;
    waveAmp: number;
    waveFreq: number;
    tiltOut: number;
    uSegs: number;
    vSegs: number;
  }
): Mesh {
  const paths: Vector3[][] = [];
  for (let iv = 0; iv <= opts.vSegs; iv++) {
    const tv = iv / opts.vSegs;
    const row: Vector3[] = [];
    for (let iu = 0; iu <= opts.uSegs; iu++) {
      const tu = iu / opts.uSegs;
      const ang = opts.startAngle + tu * opts.arcSpan;
      const rWave = Math.sin(tu * Math.PI * opts.waveFreq) * opts.waveAmp + Math.cos(tu * Math.PI * (opts.waveFreq * 0.5 + 1)) * (opts.waveAmp * 0.45);
      const r = opts.radius + rWave - tv * opts.tiltOut;
      const yArc = Math.sin(tu * Math.PI) * 2.2;
      const y = opts.baseY + yArc + tv * opts.height;
      row.push(new Vector3(Math.cos(ang) * r, y, Math.sin(ang) * r));
    }
    paths.push(row);
  }
  const ribbon = MeshBuilder.CreateRibbon(
    name,
    { pathArray: paths, sideOrientation: Mesh.DOUBLESIDE, closeArray: false, closePath: false },
    scene
  );
  // Explicit clean UV mapping: u along ribbon arc, v from curtain bottom (0) to curtain top (1)
  const uvs = new Float32Array((opts.uSegs + 1) * (opts.vSegs + 1) * 2);
  let k = 0;
  for (let iv = 0; iv <= opts.vSegs; iv++) {
    const tv = iv / opts.vSegs;
    for (let iu = 0; iu <= opts.uSegs; iu++) {
      uvs[k++] = iu / opts.uSegs;
      uvs[k++] = tv;
    }
  }
  ribbon.setVerticesData(VertexBuffer.UVKind, uvs, false);
  return ribbon;
}

/** Frost-crusted shoreline boulder master. */
function buildIceBoulderMaster(scene: EnvironmentPresetContext['scene'], seed: number): Mesh {
  const mesh = MeshBuilder.CreateIcoSphere(`env_aurora_boulder_${seed}`, { radius: 0.75, subdivisions: 2, flat: false }, scene);
  const pos = mesh.getVerticesData(VertexBuffer.PositionKind);
  if (pos) {
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i];
      const y = pos[i + 1];
      const z = pos[i + 2];
      const n = Math.sin(x * 3.1 + seed) * Math.cos(y * 3.7 - seed) * Math.sin(z * 2.9 + seed) * 0.24;
      const d = 1.0 + n;
      pos[i] = x * d * 1.18;
      pos[i + 1] = (y < -0.1 ? -0.1 + (y + 0.1) * 0.2 : y) * d * 0.68;
      pos[i + 2] = z * d;
    }
    mesh.updateVerticesData(VertexBuffer.PositionKind, pos);
    mesh.createNormals(false);
  }
  return mesh;
}

// ---------------------------------------------------------------------------
// Preset Builder
// ---------------------------------------------------------------------------

export function buildFrozenAuroraPreset(ctx: EnvironmentPresetContext): EnvironmentPresetInstance {
  const { scene } = ctx;
  const kit = new EnvTracker(scene, ctx.rootNode);
  const high = ctx.quality === 'high';
  const rng = seededRand(9207);
  const cell = newCellSample();

  ensureAuroraShaderRegistered();

  // ---------------------------------------------------------------------------
  // 1. Procedural PBR Maps (cracked ice + windblown snow, clearCoat mask, alpine snow peaks, snow-dusted pines)
  // ---------------------------------------------------------------------------
  const heroSize = pbrTextureSize(ctx.quality, 'hero');
  const propSize = pbrTextureSize(ctx.quality, 'prop');

  // Frozen lake: glossy deep blue-teal cracked glacial ice vs matte windblown snow drifts
  const iceLakeSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_aurora_frozen_lake',
      size: heroSize,
      bumpStrength: 2.6,
      sample(u, v, t): void {
        const { snow, majorCrack, fineCrack, depth, driftGrain } = sampleSnowAndCrack(u, v, cell);
        const crack = clamp01(Math.max(majorCrack, fineCrack * 0.75));
        const bubbles = tileNoise(u, v, 192, 103) > 0.94 ? 0.14 : 0;

        // Deep glacial ice albedo: translucent dark blue-slate depths with frosty cyan-white fracture edges
        let iceR = 0.21 + depth * 0.14 + crack * 0.56 + bubbles * 0.5;
        let iceG = 0.34 + depth * 0.18 + crack * 0.52 + bubbles * 0.6;
        let iceB = 0.48 + depth * 0.20 + crack * 0.46 + bubbles * 0.7;

        // Subtle dark center fissure along the deepest primary cracks
        const fissureCenter = smoothstep(0.68, 0.96, majorCrack) * 0.25;
        iceR -= fissureCenter;
        iceG -= fissureCenter * 0.75;
        iceB -= fissureCenter * 0.45;

        // Windblown matte snow albedo (clean bright cool snow with soft ripple shading)
        const snowShade = 0.87 + driftGrain * 0.08;
        const snowR = snowShade * 0.94;
        const snowG = snowShade * 0.97;
        const snowB = snowShade * 1.02;

        t.r = clamp01(lerp(iceR, snowR, snow));
        t.g = clamp01(lerp(iceG, snowG, snow));
        t.b = clamp01(lerp(iceB, snowB, snow));

        // Exposed ice sits slightly lower with sharp crack lips; windblown snow pillows softly above
        const iceHeight = 0.42 - majorCrack * 0.24 - fineCrack * 0.1 + depth * 0.06;
        const snowHeight = 0.74 + driftGrain * 0.12;
        t.height = lerp(iceHeight, snowHeight, snow);

        // Stark roughness contrast: glossy exposed ice (0.07..0.18) vs matte windblown snow (0.86..0.96)
        const iceRough = 0.07 + crack * 0.14 + bubbles * 0.1;
        const snowRough = 0.86 + driftGrain * 0.08;
        t.roughness = clamp01(lerp(iceRough, snowRough, snow));
        t.metallic = 0;
        t.ao = clamp01(lerp(0.95 - majorCrack * 0.32, 0.92 + driftGrain * 0.08, snow));
      },
    })
  );
  iceLakeSet.setTiling(1, 1);

  // Matching clearCoat mask texture (R = clearCoat intensity, G = clearCoat roughness)
  // Full mirror clearCoat on glossy cracked ice; suppressed matte coat on windblown snow patches
  const ccSize = propSize;
  const clearCoatMaskTex = kit.texture(createCanvasTexture(scene, 'env_aurora_ice_clearcoat_mask', ccSize, ccSize));
  clearCoatMaskTex.gammaSpace = false;
  fillTexturePixels(clearCoatMaskTex, ccSize, ccSize, (u, v, out) => {
    const { snow, majorCrack } = sampleSnowAndCrack(u, v, cell);
    const coatIntensity = clamp01((1.0 - snow * 0.95) * (0.9 + majorCrack * 0.1));
    const coatRoughness = clamp01(lerp(0.045 + majorCrack * 0.08, 0.88, snow));
    out[0] = coatIntensity;
    out[1] = coatRoughness;
    out[2] = 0;
    out[3] = 1;
  });

  // Soft snowdrift texture for far-shore snowbanks
  const shoreSnowSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_aurora_shore_snow_pbr',
      size: propSize,
      bumpStrength: 1.8,
      sample(u, v, t): void {
        const drift = tileNoiseXY(u, v, 3, 10, 121) * 0.6 + tileFbm(u, v, 5, 3, 127) * 0.4;
        const grain = tileNoise(u, v, 128, 131);
        const s = 0.84 + drift * 0.11 + (grain - 0.5) * 0.04;
        t.r = clamp01(s * 0.93);
        t.g = clamp01(s * 0.97);
        t.b = clamp01(s * 1.03);
        t.height = drift * 0.72 + grain * 0.22;
        t.roughness = 0.86 + grain * 0.09;
        t.ao = 0.84 + drift * 0.16;
      },
    })
  );
  shoreSnowSet.setTiling(1, 1);

  // Snow-capped alpine mountain PBR (dark charcoal-slate cliff rock below -> bright snow-capped upper ridges above)
  const mountainSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_aurora_mountain_pbr',
      size: propSize,
      bumpStrength: 3.2,
      sample(u, v, t): void {
        const crag = tileFbm(u, v, 8, 4, 149);
        const striation = tileNoiseXY(u, v, 14, 4, 157);
        const snowLine = smoothstep(0.36, 0.62, v + (crag - 0.5) * 0.28 + (striation - 0.5) * 0.12);
        // Dark slate-blue alpine granite
        const rockR = 0.11 + crag * 0.11;
        const rockG = 0.14 + crag * 0.12;
        const rockB = 0.19 + crag * 0.14;
        // Crisp snow cap
        const snowR = 0.86 + crag * 0.08;
        const snowG = 0.90 + crag * 0.07;
        const snowB = 0.96 + crag * 0.04;
        t.r = clamp01(lerp(rockR, snowR, snowLine));
        t.g = clamp01(lerp(rockG, snowG, snowLine));
        t.b = clamp01(lerp(rockB, snowB, snowLine));
        t.height = crag * 0.65 + striation * 0.25 + snowLine * 0.1;
        t.roughness = lerp(0.84, 0.78, snowLine);
        t.ao = 0.65 + crag * 0.35;
      },
    })
  );
  mountainSet.setTiling(1, 1);

  // Snow-dusted boreal pine PBR (UV.y: 0.04 = dark bark, 0.16..0.65 = deep spruce needles, 0.65..1.0 = snow dusting)
  const pineSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_aurora_pine_pbr',
      size: propSize,
      bumpStrength: 2.2,
      sample(u, v, t): void {
        const needle = tileFbm(u, v, 14, 3, 173);
        const fine = tileNoise(u, v, 96, 179);
        if (v < 0.12) {
          // Dark boreal trunk bark
          const b = 0.12 + needle * 0.08;
          t.r = b * 1.1;
          t.g = b * 0.88;
          t.b = b * 0.72;
          t.roughness = 0.92;
          t.height = needle * 0.5;
          t.ao = 0.7;
          return;
        }
        const snowDust = smoothstep(0.58, 0.82, v + (needle - 0.5) * 0.26);
        const pineR = 0.05 + needle * 0.06;
        const pineG = 0.13 + needle * 0.11;
        const pineB = 0.11 + needle * 0.09;
        t.r = clamp01(lerp(pineR, 0.86 + fine * 0.08, snowDust));
        t.g = clamp01(lerp(pineG, 0.91 + fine * 0.07, snowDust));
        t.b = clamp01(lerp(pineB, 0.97 + fine * 0.03, snowDust));
        t.height = needle * 0.55 + fine * 0.25 + snowDust * 0.2;
        t.roughness = lerp(0.88, 0.82, snowDust);
        t.ao = lerp(0.62, 0.95, snowDust);
      },
    })
  );
  pineSet.setTiling(1, 1);

  const snowFlakeTex = kit.texture(createSoftParticleTexture(scene, 'env_aurora_snowflake'));

  // ---------------------------------------------------------------------------
  // 2. Expansive Frozen Lake (Y = 0) with PBR clearCoat + Far-Shore Snowbank Ring
  // ---------------------------------------------------------------------------
  const lakeMat = kit.material(new PBRMaterial('env_aurora_lake_mat', scene));
  applyPbrSet(lakeMat, iceLakeSet, { bumpLevel: 0.9, environmentIntensity: 1.2 });
  lakeMat.clearCoat.isEnabled = true;
  lakeMat.clearCoat.intensity = 1.0;
  lakeMat.clearCoat.roughness = 1.0;
  lakeMat.clearCoat.indexOfRefraction = 1.31; // real water-ice IOR
  lakeMat.clearCoat.texture = clearCoatMaskTex;
  lakeMat.clearCoat.useRoughnessFromMainTexture = true;

  const frozenLake = kit.mesh(
    MeshBuilder.CreateGround('env_aurora_frozen_lake', { width: 64, height: 64, subdivisions: 2 }, scene),
    { static: true, receiveShadows: true }
  );
  frozenLake.position.y = 0;
  applyPlanarWorldUVs(frozenLake, ICE_TILE);
  frozenLake.material = lakeMat;

  const shoreMat = kit.material(new PBRMaterial('env_aurora_shore_mat', scene));
  applyPbrSet(shoreMat, shoreSnowSet, { bumpLevel: 0.65, environmentIntensity: 0.65 });
  const shoreSnow = kit.mesh(buildShorelineSnowRing(scene, high), { static: true });
  shoreSnow.material = shoreMat;

  // ---------------------------------------------------------------------------
  // 3. Ring of Distant Snow-Capped Mountain Silhouettes (ThinInstances, r = 21.5..26.5m)
  // ---------------------------------------------------------------------------
  const mountainMat = kit.material(new PBRMaterial('env_aurora_mountain_mat', scene));
  applyPbrSet(mountainMat, mountainSet, { bumpLevel: 0.85, environmentIntensity: 0.55 });

  const peakMasterA = kit.mesh(buildAlpinePeakMaster(scene, 'env_aurora_peak_master_a', 1.7, high), { static: true });
  const peakMasterB = kit.mesh(buildAlpinePeakMaster(scene, 'env_aurora_peak_master_b', 4.9, high), { static: true });
  peakMasterA.material = mountainMat;
  peakMasterB.material = mountainMat;

  const peaksA: ThinInstanceSpec[] = [];
  const peaksB: ThinInstanceSpec[] = [];
  const mountainCount = 24;
  for (let i = 0; i < mountainCount; i++) {
    const a = (i / mountainCount) * Math.PI * 2 + (rng() - 0.5) * 0.12;
    const r = 22.0 + rng() * 4.5;
    // Slightly grander peaks along the back horizon (-Z, angle ~ 3*PI/2) for cinematic framing behind the subject
    const backBias = 0.5 + 0.5 * Math.max(0, -Math.sin(a));
    const h = (3.8 + rng() * 4.2) * (0.85 + backBias * 0.42);
    const w = 5.4 + rng() * 4.6;
    const d = 4.2 + rng() * 3.0;
    const spec: ThinInstanceSpec = {
      matrix: composeInstance(
        new Vector3(w, h, d),
        -a + Math.PI * 0.5 + (rng() - 0.5) * 0.5,
        0,
        0,
        new Vector3(Math.cos(a) * r, -0.35, Math.sin(a) * r)
      ),
      color: new Color3(0.9 + rng() * 0.14, 0.92 + rng() * 0.1, 0.96 + rng() * 0.08),
    };
    if (i % 2 === 0) peaksA.push(spec);
    else peaksB.push(spec);
  }
  setThinInstances(peakMasterA, peaksA, true);
  setThinInstances(peakMasterB, peaksB, true);

  // ---------------------------------------------------------------------------
  // 4. Sparse Snow-Dusted Pine Silhouettes & Frost Boulders Along Far Shore (r = 14.4..20.5m)
  // ---------------------------------------------------------------------------
  const pineMat = kit.material(new PBRMaterial('env_aurora_pine_mat', scene));
  applyPbrSet(pineMat, pineSet, { bumpLevel: 0.7, environmentIntensity: 0.5 });

  const pineMaster = kit.mesh(buildSnowPineMaster(scene, high), { static: true });
  pineMaster.material = pineMat;

  const pineSpecs: ThinInstanceSpec[] = [];
  const groveCenters = [0.25, 1.05, 2.05, 2.85, 3.65, 4.45, 5.25, 5.9];
  const treesPerGrove = high ? 6 : 3;
  for (const ga of groveCenters) {
    const count = Math.max(2, treesPerGrove - 1 + Math.floor(rng() * 3));
    for (let i = 0; i < count; i++) {
      const a = ga + (rng() - 0.5) * 0.34;
      const r = 14.8 + rng() * 5.6;
      const h = 2.6 + rng() * 2.9;
      const w = h * (0.82 + rng() * 0.28);
      const yBase = 0.05 + smoothstep(14.5, 21.0, r) * 0.52;
      const tint = 0.85 + rng() * 0.2;
      pineSpecs.push({
        matrix: composeInstance(
          new Vector3(w, h, w),
          rng() * Math.PI * 2,
          (rng() - 0.5) * 0.05,
          (rng() - 0.5) * 0.05,
          new Vector3(Math.cos(a) * r, yBase, Math.sin(a) * r)
        ),
        color: new Color3(tint * 0.94, tint, tint * 1.03),
      });
    }
  }
  setThinInstances(pineMaster, pineSpecs, true);

  // Sparse frost-crusted shore boulders (r = 14.4..19.0m, strictly outside clear center)
  const boulderMaster = kit.mesh(buildIceBoulderMaster(scene, 41), { static: true });
  boulderMaster.material = mountainMat;
  const boulderSpecs: ThinInstanceSpec[] = [];
  const boulderCount = high ? 20 : 10;
  for (let i = 0; i < boulderCount; i++) {
    const a = rng() * Math.PI * 2;
    const r = 14.4 + rng() * 4.6;
    const s = 0.45 + rng() * 0.85;
    const yBase = smoothstep(14.5, 19.5, r) * 0.35;
    boulderSpecs.push({
      matrix: composeInstance(
        new Vector3(s * (0.9 + rng() * 0.5), s * (0.7 + rng() * 0.4), s * (0.9 + rng() * 0.4)),
        rng() * Math.PI * 2,
        0,
        0,
        new Vector3(Math.cos(a) * r, yBase, Math.sin(a) * r)
      ),
    });
  }
  setThinInstances(boulderMaster, boulderSpecs, false);

  // ---------------------------------------------------------------------------
  // 5. Undulating Translucent Emerald-Cyan Aurora Borealis Ribbons (20:00-04:00)
  // ---------------------------------------------------------------------------
  const auroraSpecs = [
    {
      name: 'env_aurora_ribbon_main',
      radius: 23.8,
      startAngle: Math.PI * 0.92,
      arcSpan: Math.PI * 1.18,
      baseY: 6.4,
      height: 11.8,
      waveAmp: 2.3,
      waveFreq: 2.2,
      tiltOut: 2.8,
      phase: 0.0,
      gain: 1.0,
    },
    {
      name: 'env_aurora_ribbon_secondary',
      radius: 22.0,
      startAngle: Math.PI * 1.12,
      arcSpan: Math.PI * 0.92,
      baseY: 8.6,
      height: 10.6,
      waveAmp: 1.9,
      waveFreq: 2.8,
      tiltOut: 3.4,
      phase: 2.3,
      gain: 0.78,
    },
    {
      name: 'env_aurora_ribbon_high',
      radius: 24.4,
      startAngle: Math.PI * 0.45,
      arcSpan: Math.PI * 0.88,
      baseY: 9.2,
      height: 9.8,
      waveAmp: 1.6,
      waveFreq: 1.8,
      tiltOut: 2.4,
      phase: 4.5,
      gain: 0.62,
    },
  ];

  const auroraMeshes: Mesh[] = [];
  const auroraMats: Array<{ mat: ShaderMaterial; gain: number }> = [];

  for (const spec of auroraSpecs) {
    const ribbon = kit.mesh(
      buildAuroraRibbon(scene, spec.name, {
        ...spec,
        uSegs: high ? 48 : 30,
        vSegs: high ? 8 : 5,
      })
    );
    ribbon.infiniteDistance = true;
    ribbon.applyFog = false;

    const mat = kit.material(
      new ShaderMaterial(
        `${spec.name}_mat`,
        scene,
        { vertex: AURORA_SHADER_NAME, fragment: AURORA_SHADER_NAME },
        {
          attributes: ['position', 'uv'],
          uniforms: ['world', 'worldViewProjection', 'uTime', 'uStrength', 'uPhase'],
          needAlphaBlending: true,
        }
      )
    );
    mat.backFaceCulling = false;
    mat.disableDepthWrite = true;
    mat.alphaMode = Constants.ALPHA_ADD;
    mat.setFloat('uPhase', spec.phase);
    mat.setFloat('uStrength', 0);
    ribbon.material = mat;
    ribbon.setEnabled(false);

    auroraMeshes.push(ribbon);
    auroraMats.push({ mat, gain: spec.gain });
  }

  // Keep shared GlowLayer disabled (aurora blooms smoothly via ALPHA_ADD + ACES selective bloom)
  ctx.glow.setIntensity(0);

  // ---------------------------------------------------------------------------
  // 6. Light Falling Snow Particles (gentle arctic drift, mobile-safe)
  // ---------------------------------------------------------------------------
  const snowParticles = kit.particles(createEnvParticles('env_aurora_snow', high ? 320 : 140, scene, ctx.quality));
  snowParticles.particleTexture = snowFlakeTex;
  snowParticles.emitter = new Vector3(0, 7.2, 0);
  snowParticles.minEmitBox = new Vector3(-11, 0, -11);
  snowParticles.maxEmitBox = new Vector3(11, 2.0, 11);
  snowParticles.color1 = new Color4(0.92, 0.96, 1.0, 0.56);
  snowParticles.color2 = new Color4(0.78, 0.92, 1.0, 0.38);
  snowParticles.colorDead = new Color4(0.85, 0.94, 1.0, 0.0);
  snowParticles.minSize = 0.022;
  snowParticles.maxSize = 0.056;
  snowParticles.minLifeTime = 5.5;
  snowParticles.maxLifeTime = 9.0;
  snowParticles.direction1 = new Vector3(-0.45, -0.72, -0.35);
  snowParticles.direction2 = new Vector3(0.35, -1.18, 0.28);
  snowParticles.minEmitPower = 0.7;
  snowParticles.maxEmitPower = 1.15;
  snowParticles.gravity = new Vector3(0.05, -0.06, 0.02);
  snowParticles.blendMode = ParticleSystem.BLENDMODE_ADD;
  snowParticles.emitRate = 0;
  snowParticles.start();

  kit.freezeStatics();

  const white = new Color3(1, 1, 1);
  const alpenglowTint = new Color3(1.06, 0.84, 0.96); // rose-violet mountain alpenglow at dawn/dusk
  const auroraTint = new Color3(0.76, 1.04, 0.98); // subtle emerald-teal bounce on ice & snow under aurora

  return {
    id: 'frozen_aurora',
    probeRenderMeshes: (): readonly AbstractMesh[] => auroraMeshes,
    update(
      _dt: number,
      elapsedSec: number,
      lighting: TimeOfDayLighting,
      quality: EnvironmentQualityMode,
      dim: number
    ): void {
      const q = quality === 'high' ? 1 : 0.45;
      const xray = dim < 0.72 ? 0 : 1;

      // 1. Aurora Borealis ribbons: smoothly fade in during 20:00-04:00
      const auroraWin = hourWindow(lighting.hour, 20.0, 4.0, 1.35);
      const auroraVis = auroraWin * dim;
      const breathe = 0.86 + 0.14 * Math.sin(elapsedSec * 0.55);
      const active = auroraVis > 0.004;

      for (let i = 0; i < auroraMeshes.length; i++) {
        const m = auroraMeshes[i];
        m.setEnabled(active);
        if (active) {
          const entry = auroraMats[i];
          entry.mat.setFloat('uTime', elapsedSec);
          entry.mat.setFloat('uStrength', auroraVis * entry.gain * breathe);
        }
      }

      // 2. Time-of-day surface calibration: crisp sunlit ice glare by day, pink/violet alpenglow at dawn/dusk,
      //    soft emerald-teal aurora bounce on snow & ice at night
      let envTint = white.clone();
      envTint = Color3.Lerp(envTint, alpenglowTint, lighting.goldenFactor * 0.55);
      envTint = Color3.Lerp(envTint, auroraTint, auroraWin * 0.48);

      const lakeTint = Color3.Lerp(white, auroraTint, auroraWin * 0.35).scale(dim);
      lakeMat.albedoColor = lakeTint;
      // Crisp sunlit glare by day, shimmering reflections of alpenglow & aurora on clearCoat ice
      lakeMat.environmentIntensity =
        (lerp(1.28, 0.92, lighting.nightFactor) + lighting.goldenFactor * 0.25 + auroraWin * 0.32) * dim;
      lakeMat.clearCoat.intensity = clamp01(0.95 + lighting.dayFactor * 0.05);

      const snowSurfaceTint = envTint.scale(dim);
      shoreMat.albedoColor = snowSurfaceTint;
      mountainMat.albedoColor = Color3.Lerp(white, alpenglowTint, lighting.goldenFactor * 0.78)
        .multiply(Color3.Lerp(white, auroraTint, auroraWin * 0.38))
        .scale(dim);
      pineMat.albedoColor = scaledColor(white, dim);

      // 3. Light falling snow particles (continuous subtle arctic snowfall, tinted gently by time-of-day)
      snowParticles.emitRate = Math.round(34 * q * xray);
      const snowCol = Color3.Lerp(
        Color3.Lerp(new Color3(0.95, 0.98, 1.0), new Color3(0.72, 0.95, 0.94), auroraWin * 0.65),
        new Color3(1.0, 0.82, 0.92),
        lighting.goldenFactor * 0.55
      );
      snowParticles.color1 = new Color4(snowCol.r, snowCol.g, snowCol.b, 0.55 * dim);
      snowParticles.color2 = new Color4(snowCol.r * 0.88, snowCol.g * 0.94, snowCol.b, 0.36 * dim);
    },
    setQuality(_quality: EnvironmentQualityMode): void {
      // Snow particle density adjusts immediately in update(); geometry/textures refresh on preset rebuild
    },
    dispose(): void {
      kit.disposeAll();
    },
  };
}
