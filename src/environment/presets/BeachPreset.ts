import {
  Color3,
  Constants,
  DynamicTexture,
  Matrix,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  PointLight,
  StandardMaterial,
  Texture,
  TransformNode,
  Vector3,
  VertexBuffer,
} from '@babylonjs/core';
import { createOceanNormalTexture } from '../ProceduralTextures';
import {
  applyPlanarWorldUVs,
  composeInstance,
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
  createCardTexture,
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
 * 3-depth coastline.
 * Foreground: Y = 0 dry rippled sand -> dark wet reflective sand -> sine-wave foam strip (bioluminescent 21:00-04:00).
 * Midground: curved tapered coconut palms, weathered rock clusters (thin instances), side pier with lanterns (18:00-06:00).
 * Background: silhouette islands + blinking lighthouse with a sweeping beam.
 * The ocean lies toward -Z (behind the character from the default camera); the arena around the origin stays flat.
 */

const SAND_TILE = 4; // meters per sand texture tile (shared by every sand piece through world-space UVs)
const WET_EDGE_Z = -3.0; // dry -> wet boundary
const WATER_EDGE_Z = -6.8; // wet sand -> ocean boundary (foam rides here)

interface PalmSpec {
  readonly x: number;
  readonly z: number;
  readonly height: number;
  readonly seed: number;
}

/** Vertex-displaced weathered boulder master (flattened base, strata, pitting). */
function buildRockMaster(scene: EnvironmentPresetContext['scene'], name: string, seed: number, subdivisions: number): Mesh {
  const mesh = MeshBuilder.CreateIcoSphere(name, { radius: 1, subdivisions, flat: false }, scene);
  const pos = mesh.getVerticesData(VertexBuffer.PositionKind);
  if (pos) {
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i];
      const y = pos[i + 1];
      const z = pos[i + 2];
      const n1 = Math.sin(x * 2.7 + seed) * Math.cos(y * 3.9 + seed * 1.3) * Math.sin(z * 3.1 - seed);
      const n2 = Math.sin((x - z) * 7.3 + seed * 2.1) * 0.07;
      const strata = Math.sin(y * 11 + seed) * 0.05;
      const facet = Math.abs(Math.sin(x * 5.1 + z * 4.3 + seed)) * 0.08;
      const d = 1 + n1 * 0.26 + n2 + strata - facet;
      const yy = y < -0.15 ? -0.15 + (y + 0.15) * 0.25 : y; // flat sitting base
      pos[i] = x * d;
      pos[i + 1] = yy * d * 0.82;
      pos[i + 2] = z * d;
    }
    mesh.updateVerticesData(VertexBuffer.PositionKind, pos);
    mesh.createNormals(false);
  }
  return mesh;
}

/** Curved, tapered palm trunk (CreateTube along a bent path) with growth-ring bulges. */
function buildPalmTrunk(scene: EnvironmentPresetContext['scene'], spec: PalmSpec, tess: number): { mesh: Mesh; top: Vector3; tipDir: Vector3 } {
  // Lean away from the arena toward the sea / outward for framing
  const out = new Vector3(spec.x, 0, spec.z + 6).normalize();
  const leanDir = new Vector3(out.x * 0.6, 0, -0.8 + out.z * 0.2).normalize();
  const bend = 1.4 + (spec.seed % 3) * 0.5;
  const path: Vector3[] = [];
  const steps = 22;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const y = t * spec.height;
    // Quadratic curve: upright base, increasingly bent top
    const off = bend * t * t;
    path.push(new Vector3(spec.x + leanDir.x * off, y, spec.z + leanDir.z * off));
  }
  const mesh = MeshBuilder.CreateTube(
    `env_beach_palm_trunk_${spec.seed}`,
    {
      path,
      tessellation: tess,
      cap: Mesh.NO_CAP,
      radiusFunction: (i: number) => {
        const t = i / steps;
        const base = 0.2 * (1 - t * 0.42) + (t < 0.08 ? (0.08 - t) * 1.6 : 0);
        return base * (1 + 0.04 * Math.sin(i * 2.6));
      },
    },
    scene
  );
  const top = path[path.length - 1];
  const tipDir = path[path.length - 1].subtract(path[path.length - 2]).normalize();
  return { mesh, top, tipDir };
}

/** Arching frond ribbon (u along the rachis, v across), slight V fold, drooping tip. */
function buildFrondMaster(scene: EnvironmentPresetContext['scene']): Mesh {
  const L = 3.4;
  const left: Vector3[] = [];
  const center: Vector3[] = [];
  const right: Vector3[] = [];
  const n = 16;
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const x = t * L;
    const y = Math.sin(t * Math.PI * 0.55) * 0.9 - t * t * 1.9;
    const w = 0.55 * Math.sin(Math.min(1, t * 1.15) * Math.PI * 0.92) + 0.04;
    const fold = w * 0.35;
    left.push(new Vector3(x, y - fold, -w));
    center.push(new Vector3(x, y, 0));
    right.push(new Vector3(x, y - fold, w));
  }
  return MeshBuilder.CreateRibbon('env_beach_frond_master', { pathArray: [left, center, right], sideOrientation: Mesh.DOUBLESIDE }, scene);
}

export function buildBeachPreset(ctx: EnvironmentPresetContext): EnvironmentPresetInstance {
  const { scene } = ctx;
  const kit = new EnvTracker(scene, ctx.rootNode);
  const high = ctx.quality === 'high';
  const cell = newCellSample();

  // ---------------------------------------------------------------------------
  // 1. Procedural PBR maps
  // ---------------------------------------------------------------------------
  const sandSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_beach_sand',
      size: pbrTextureSize(ctx.quality, 'hero'),
      bumpStrength: 2.4,
      sample(u, v, t): void {
        // Wind ripples run parallel to the shore (crests vary along v / world Z), warped by fbm
        const warp = tileFbm(u, v, 4, 3, 5) * 2.2 + tileFbm(u, v, 12, 2, 9) * 0.5;
        const phase = v * 38 + warp;
        const f = phase - Math.floor(phase);
        const ripple = f < 0.7 ? f / 0.7 : (1 - f) / 0.3; // asymmetric wind ripple profile
        const macro = tileFbm(u, v, 3, 3, 13);
        const grain = tileNoise(u, v, 256, 17) * 0.6 + tileNoise(u, v, 512, 19) * 0.4;
        tileCellular(u, v, 90, 23, cell);
        const shell = cell.id > 0.965 ? smoothstep(0.22, 0.08, cell.f1) : 0;
        const dark = cell.id < 0.05 ? smoothstep(0.2, 0.05, cell.f1) : 0;
        const base = 0.84 + macro * 0.14 + (grain - 0.5) * 0.12;
        t.r = 0.8 * base - dark * 0.25 + shell * 0.15;
        t.g = 0.7 * base - dark * 0.22 + shell * 0.18;
        t.b = 0.54 * base - dark * 0.16 + shell * 0.2;
        t.height = ripple * 0.65 + grain * 0.25 + shell * 0.2;
        t.roughness = 0.88 + grain * 0.08 - shell * 0.3;
        t.ao = 0.78 + ripple * 0.22;
      },
    })
  );
  sandSet.setTiling(1, 1); // UVs are already world/tile (applyPlanarWorldUVs)

  const rockSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_beach_rock',
      size: pbrTextureSize(ctx.quality, 'prop'),
      bumpStrength: 3.4,
      sample(u, v, t): void {
        const n = tileFbm(u, v, 6, 5, 61);
        const strata = Math.sin((v * 9 + tileFbm(u, v, 3, 3, 63) * 1.6) * Math.PI * 2) * 0.5 + 0.5;
        tileCellular(u, v, 22, 67, cell);
        const crack = smoothstep(0.04, 0.0, cell.f2 - cell.f1) * smoothstep(0.35, 0.6, tileFbm(u, v, 5, 2, 69));
        const lichen = smoothstep(0.62, 0.72, tileFbm(u, v, 9, 3, 71));
        const g = 0.32 + n * 0.22 + strata * 0.06;
        t.r = g * 0.98 - crack * 0.08 + lichen * 0.12;
        t.g = g * 0.94 - crack * 0.08 + lichen * 0.14;
        t.b = g * 0.88 - crack * 0.07 + lichen * 0.04;
        t.height = n * 0.7 + strata * 0.2 - crack * 0.3;
        t.roughness = 0.82 + n * 0.12 - lichen * 0.1;
        t.ao = 1 - crack * 0.6;
      },
    })
  );
  rockSet.setTiling(3, 3);

  const woodSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_beach_wood',
      size: pbrTextureSize(ctx.quality, 'prop'),
      bumpStrength: 2.6,
      sample(u, v, t): void {
        const grain = tileNoiseXY(u, v, 4, 64, 81) * 0.6 + tileNoiseXY(u, v, 8, 128, 83) * 0.4;
        const ring = Math.sin((v * 22 + tileFbm(u, v, 3, 2, 85) * 4) * Math.PI * 2) * 0.5 + 0.5;
        const weather = tileFbm(u, v, 5, 3, 87);
        const g = 0.36 + grain * 0.14 + ring * 0.06 - weather * 0.08;
        t.r = g * 1.0;
        t.g = g * 0.9;
        t.b = g * 0.78;
        t.height = grain * 0.6 + ring * 0.25;
        t.roughness = 0.78 + weather * 0.15;
        t.ao = 0.85 + grain * 0.15;
      },
    })
  );
  woodSet.setTiling(1, 2);

  const barkSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_beach_palm_bark',
      size: pbrTextureSize(ctx.quality, 'prop'),
      bumpStrength: 3.0,
      sample(u, v, t): void {
        // Tube UVs: u around, v along. Leaf-scar rings + fibrous vertical streaks
        const ringPhase = v * 6 + tileNoise(u, v, 8, 91) * 0.25;
        const rf = ringPhase - Math.floor(ringPhase);
        const ring = smoothstep(0.0, 0.12, rf) * smoothstep(1.0, 0.7, rf);
        const fibre = tileNoiseXY(u, v, 48, 6, 93);
        const tone = tileFbm(u, v, 4, 3, 95);
        const g = 0.3 + tone * 0.14 + ring * 0.1;
        t.r = g * 1.02;
        t.g = g * 0.92;
        t.b = g * 0.8;
        t.height = ring * 0.6 + fibre * 0.3;
        t.roughness = 0.86 + fibre * 0.1;
        t.ao = 0.7 + ring * 0.3;
      },
    })
  );
  barkSet.setTiling(1, 14);

  const frondTex = kit.texture(
    createCardTexture(scene, 'env_beach_frond_tex', 512, 128, (c, w, h) => {
      // Rachis along x (u), leaflets angled toward the tip on both sides (v across)
      c.strokeStyle = '#4f6a2a';
      c.lineWidth = 4;
      c.beginPath();
      c.moveTo(0, h / 2);
      c.lineTo(w, h / 2);
      c.stroke();
      const rng = seededRand(19);
      for (let i = 0; i < 70; i++) {
        const x = (i / 70) * w * 0.98;
        const len = h * 0.5 * Math.sin(Math.min(1, (x / w) * 1.1) * Math.PI * 0.95);
        for (const side of [-1, 1]) {
          const g = 90 + Math.floor(rng() * 60);
          c.strokeStyle = `rgb(${40 + Math.floor(rng() * 30)}, ${g}, ${30 + Math.floor(rng() * 20)})`;
          c.lineWidth = 3 + rng() * 2;
          c.beginPath();
          c.moveTo(x, h / 2);
          c.quadraticCurveTo(x + len * 0.3, h / 2 + side * len * 0.6, x + len * 0.55, h / 2 + side * len * 0.98);
          c.stroke();
        }
      }
    })
  );

  // Foam lace: u along the shore (tiling), texture v = 0 at the water side, 1 at the sand side
  const makeFoamTexture = (name: string, seed: number): DynamicTexture => {
    const foamTex = kit.texture(createCanvasTexture(scene, name, 512, 128, { alpha: true }));
    foamTex.wrapV = Texture.CLAMP_ADDRESSMODE;
    fillTexturePixels(foamTex, 512, 128, (u, vCanvas, out) => {
      const s = 1 - vCanvas; // canvas top row = texture v 1
      tileCellular(u, s * 0.25, 24, seed, cell);
      const lace = smoothstep(0.12, 0.02, cell.f2 - cell.f1);
      const n = tileFbm(u, 0.5, 16, 3, seed + 6);
      const front = 0.62 + (n - 0.5) * 0.18; // ragged leading edge
      const band = smoothstep(front + 0.05, front - 0.04, s) * smoothstep(front - 0.42, front - 0.12, s);
      const wash = smoothstep(front, 0.0, s) * 0.35;
      const a = clamp01(band * (0.65 + lace * 0.35) + wash * lace);
      out[0] = 1;
      out[1] = 1;
      out[2] = 1;
      out[3] = a * smoothstep(1.0, 0.92, s) * smoothstep(0.0, 0.08, s);
    });
    return foamTex;
  };

  // Damp transition (soft alpha ramp from dry to wet sand)
  const dampRampTex = kit.texture(createCanvasTexture(scene, 'env_beach_damp_ramp', 8, 64, { alpha: true, wrap: false }));
  fillTexturePixels(dampRampTex, 8, 64, (_u, vCanvas, out) => {
    const s = 1 - vCanvas; // 0 = wet side, 1 = dry side
    out[0] = 1;
    out[1] = 1;
    out[2] = 1;
    out[3] = smoothstep(1.0, 0.0, s) * (0.65 + 0.35 * tileNoise(_u, s, 8, 141));
  });

  const beamTex = kit.texture(createCanvasTexture(scene, 'env_beach_beam_tex', 128, 32, { alpha: true, wrap: false }));
  fillTexturePixels(beamTex, 128, 32, (u, v, out) => {
    const across = Math.sin(v * Math.PI);
    out[0] = 1.0;
    out[1] = 0.95;
    out[2] = 0.8;
    out[3] = across * across * Math.pow(1 - u, 1.6);
  });

  const oceanN1 = kit.texture(createOceanNormalTexture(scene, high ? 512 : 256));
  oceanN1.uScale = 10;
  oceanN1.vScale = 5;
  const oceanN2 = kit.texture(createOceanNormalTexture(scene, 256));
  oceanN2.uScale = 17;
  oceanN2.vScale = 9;

  // ---------------------------------------------------------------------------
  // 2. Y = 0 sand: dry rippled sand -> damp ramp -> dark wet reflective sand
  // ---------------------------------------------------------------------------
  const dryDepth = 30 - WET_EDGE_Z;
  const dry = kit.mesh(MeshBuilder.CreateGround('env_beach_sand_dry', { width: 84, height: dryDepth, subdivisions: 1 }, scene), {
    static: true,
    receiveShadows: true,
  });
  dry.position.set(0, 0, WET_EDGE_Z + dryDepth * 0.5);
  applyPlanarWorldUVs(dry, SAND_TILE);
  const dryMat = kit.material(new PBRMaterial('env_beach_sand_dry_mat', scene));
  applyPbrSet(dryMat, sandSet, { bumpLevel: 0.75, environmentIntensity: 0.7 });
  dry.material = dryMat;

  const wetDepth = WET_EDGE_Z - WATER_EDGE_Z;
  const wet = kit.mesh(MeshBuilder.CreateGround('env_beach_sand_wet', { width: 84, height: wetDepth, subdivisions: 1 }, scene), {
    static: true,
    receiveShadows: true,
  });
  wet.position.set(0, 0, WATER_EDGE_Z + wetDepth * 0.5);
  applyPlanarWorldUVs(wet, SAND_TILE);
  const wetMat = kit.material(new PBRMaterial('env_beach_sand_wet_mat', scene));
  applyPbrSet(wetMat, sandSet, { bumpLevel: 0.3, environmentIntensity: 1.2, scalarRoughness: 0.11 });
  wetMat.albedoColor = new Color3(0.5, 0.47, 0.44);
  wet.material = wetMat;

  const damp = kit.mesh(MeshBuilder.CreateGround('env_beach_sand_damp', { width: 84, height: 1.8, subdivisions: 1 }, scene), {
    static: true,
  });
  damp.position.set(0, 0, WET_EDGE_Z + 0.55);
  // Keep the strip-local 0..1 UVs in UV2 for the alpha ramp; UV1 becomes world-planar to match the sand tiling
  const dampLocalUv = damp.getVerticesData(VertexBuffer.UVKind);
  if (dampLocalUv) damp.setVerticesData(VertexBuffer.UV2Kind, dampLocalUv, false);
  dampRampTex.coordinatesIndex = 1;
  applyPlanarWorldUVs(damp, SAND_TILE);
  const dampMat = kit.material(new PBRMaterial('env_beach_sand_damp_mat', scene));
  applyPbrSet(dampMat, sandSet, { bumpLevel: 0.45, environmentIntensity: 1.0, scalarRoughness: 0.32 });
  dampMat.albedoColor = new Color3(0.62, 0.58, 0.54);
  dampMat.opacityTexture = dampRampTex;
  dampMat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
  damp.material = dampMat;
  markFloorOverlay(damp, 0.008, dampMat);

  // ---------------------------------------------------------------------------
  // 3. Ocean (scrolling dual normal maps, Fresnel clear-coat)
  // ---------------------------------------------------------------------------
  const ocean = kit.mesh(MeshBuilder.CreateGround('env_beach_ocean', { width: 96, height: 38, subdivisions: 1 }, scene), { static: true });
  ocean.position.set(0, -0.03, WATER_EDGE_Z - 19 + 0.6);
  const oceanMat = kit.material(new PBRMaterial('env_beach_ocean_mat', scene));
  oceanMat.albedoColor = new Color3(0.03, 0.14, 0.2);
  oceanMat.bumpTexture = oceanN1;
  oceanMat.bumpTexture.level = 0.8;
  oceanMat.metallic = 0.05;
  oceanMat.roughness = 0.1;
  oceanMat.clearCoat.isEnabled = true;
  oceanMat.clearCoat.intensity = 0.95;
  oceanMat.clearCoat.roughness = 0.05;
  oceanMat.clearCoat.indexOfRefraction = 1.333;
  oceanMat.clearCoat.bumpTexture = oceanN2;
  oceanMat.clearCoat.bumpTexture.level = 0.45;
  ocean.material = oceanMat;

  // ---------------------------------------------------------------------------
  // 4. Animated sine-wave shoreline foam (vertex-displaced strips + UV scroll) at Y = 0.010 / 0.012
  // ---------------------------------------------------------------------------
  const foamSegs = high ? 96 : 56;
  const makeFoam = (
    name: string,
    depth: number,
    y: number,
    alpha: number
  ): { mesh: Mesh; mat: StandardMaterial; base: Float32Array; work: Float32Array } => {
    const mesh = kit.mesh(
      MeshBuilder.CreateGround(name, { width: 84, height: depth, subdivisionsX: foamSegs, subdivisionsY: 1, updatable: true }, scene)
    );
    const tex = makeFoamTexture(`${name}_tex`, name.length * 31 + 131);
    tex.uScale = 9;
    const mat = kit.material(new StandardMaterial(`${name}_mat`, scene));
    mat.diffuseTexture = tex;
    mat.diffuseTexture.hasAlpha = true;
    mat.useAlphaFromDiffuseTexture = true;
    // Uniform emissive (masked by the lace alpha): soft white by day, bioluminescent cyan-blue at night
    mat.specularColor = new Color3(0.3, 0.32, 0.34);
    mat.specularPower = 48;
    mat.backFaceCulling = false;
    mat.alpha = alpha;
    mesh.material = mat;
    markFloorOverlay(mesh, y, mat);
    const base = Float32Array.from(mesh.getVerticesData(VertexBuffer.PositionKind) ?? []);
    ctx.glow.include(mesh);
    return { mesh, mat, base, work: new Float32Array(base.length) };
  };
  const foamA = makeFoam('env_beach_foam_front', 2.6, 0.01, 0.92);
  const foamB = makeFoam('env_beach_foam_lace', 2.2, 0.012, 0.62);
  foamA.mesh.position.z = WATER_EDGE_Z + 0.35;
  foamB.mesh.position.z = WATER_EDGE_Z - 0.9;
  const foamTexA = foamA.mat.diffuseTexture as Texture;
  const foamTexB = foamB.mat.diffuseTexture as Texture;
  foamTexB.uScale = 6.5;

  const animateFoam = (
    f: { mesh: Mesh; base: Float32Array; work: Float32Array },
    t: number,
    amp: number,
    k: number,
    speed: number,
    surge: number
  ): void => {
    const src = f.base;
    const dst = f.work;
    for (let i = 0; i < src.length; i += 3) {
      const x = src[i];
      dst[i] = x;
      dst[i + 1] = src[i + 1];
      dst[i + 2] = src[i + 2] + amp * Math.sin(x * k + t * speed) + amp * 0.45 * Math.sin(x * k * 2.3 - t * speed * 0.7) + surge;
    }
    f.mesh.updateVerticesData(VertexBuffer.PositionKind, dst, false, false);
  };

  // ---------------------------------------------------------------------------
  // 5. Coconut palms (curved tapered tubes + arching frond ribbons as thin instances)
  // ---------------------------------------------------------------------------
  const palmSpecs: PalmSpec[] = [
    { x: -9.6, z: 2.6, height: 8.4, seed: 1 },
    { x: -12.8, z: -1.2, height: 9.6, seed: 2 },
    { x: -11.2, z: 8.2, height: 7.6, seed: 3 },
    { x: -16.5, z: 4.5, height: 10.2, seed: 4 },
    { x: 8.9, z: 6.6, height: 8.8, seed: 5 },
    { x: 15.6, z: 3.2, height: 9.9, seed: 6 },
    { x: 13.4, z: 11.5, height: 7.9, seed: 7 },
  ];
  const trunkParts: Mesh[] = [];
  const crowns: Array<{ top: Vector3; tipDir: Vector3; seed: number }> = [];
  for (const p of palmSpecs) {
    const t = buildPalmTrunk(scene, p, high ? 10 : 7);
    trunkParts.push(t.mesh);
    crowns.push({ top: t.top, tipDir: t.tipDir, seed: p.seed });
  }
  const trunks = kit.mesh(Mesh.MergeMeshes(trunkParts, true, true) ?? trunkParts[0], { static: true });
  trunks.name = 'env_beach_palm_trunks';
  const barkMat = kit.material(new PBRMaterial('env_beach_palm_bark_mat', scene));
  applyPbrSet(barkMat, barkSet, { bumpLevel: 0.9, environmentIntensity: 0.6 });
  trunks.material = barkMat;

  const frond = kit.mesh(buildFrondMaster(scene), { static: true });
  const frondMat = kit.material(new PBRMaterial('env_beach_frond_mat', scene));
  frondMat.albedoTexture = frondTex;
  frondMat.useAlphaFromAlbedoTexture = true;
  frondMat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHATEST;
  frondMat.alphaCutOff = 0.4;
  frondMat.backFaceCulling = false;
  frondMat.twoSidedLighting = true;
  frondMat.metallic = 0;
  frondMat.roughness = 0.55;
  frond.material = frondMat;

  const nut = kit.mesh(MeshBuilder.CreateSphere('env_beach_coconut_master', { diameter: 0.26, segments: 8 }, scene), { static: true });
  const nutMat = kit.material(new PBRMaterial('env_beach_coconut_mat', scene));
  applyPbrSet(nutMat, barkSet, { bumpLevel: 0.5 });
  nutMat.albedoColor = new Color3(0.62, 0.6, 0.32);
  nut.material = nutMat;

  const frondSpecs: ThinInstanceSpec[] = [];
  const nutSpecs: ThinInstanceSpec[] = [];
  for (const c of crowns) {
    const rng = seededRand(700 + c.seed * 13);
    const count = high ? 12 : 9;
    for (let i = 0; i < count; i++) {
      const yaw = (i / count) * Math.PI * 2 + rng() * 0.4;
      const pitch = -0.05 + rng() * 0.5 - (i % 3 === 0 ? 0.35 : 0); // some fronds droop lower
      const s = 0.8 + rng() * 0.45;
      frondSpecs.push({
        matrix: Matrix.Scaling(s, s, s)
          .multiply(Matrix.RotationZ(pitch))
          .multiply(Matrix.RotationY(yaw))
          .multiply(Matrix.Translation(c.top.x, c.top.y - 0.05, c.top.z)),
        color: new Color3(0.82 + rng() * 0.2, 0.9 + rng() * 0.12, 0.78 + rng() * 0.15),
      });
    }
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + rng();
      nutSpecs.push({
        matrix: Matrix.Translation(c.top.x + Math.cos(a) * 0.2, c.top.y - 0.35 - rng() * 0.15, c.top.z + Math.sin(a) * 0.2),
      });
    }
  }
  setThinInstances(frond, frondSpecs, true);
  setThinInstances(nut, nutSpecs, false);

  // ---------------------------------------------------------------------------
  // 6. Weathered coastal rock clusters (two sculpted masters, thin instances with tint/scale/tilt)
  // ---------------------------------------------------------------------------
  const rockMat = kit.material(new PBRMaterial('env_beach_rock_mat', scene));
  applyPbrSet(rockMat, rockSet, { bumpLevel: 1.0, environmentIntensity: 0.65 });
  const rockA = kit.mesh(buildRockMaster(scene, 'env_beach_rock_a', 1.7, high ? 4 : 3), { static: true });
  const rockB = kit.mesh(buildRockMaster(scene, 'env_beach_rock_b', 5.3, high ? 4 : 3), { static: true });
  rockA.material = rockMat;
  rockB.material = rockMat;
  const rockRng = seededRand(4411);
  const rocksA: ThinInstanceSpec[] = [];
  const rocksB: ThinInstanceSpec[] = [];
  const clusters: Array<[number, number, number, number]> = [
    // x, z, spread, base size
    [-15.5, -8.5, 3.2, 2.2],
    [-21, -13, 3.5, 3.0],
    [-9.5, -9.5, 1.6, 0.9],
    [17.5, -9.5, 3.0, 2.4],
    [22, -15, 3.2, 3.2],
    [-14.5, 13, 2.4, 1.3],
    [18.5, 15, 2.6, 1.5],
    [-4, -15.5, 1.4, 1.1],
  ];
  for (const [cx, cz, spread, size] of clusters) {
    const n = high ? 6 : 4;
    for (let i = 0; i < n; i++) {
      const s = size * (i === 0 ? 1 : 0.3 + rockRng() * 0.55);
      const sx = s * (0.8 + rockRng() * 0.5);
      const sz = s * (0.7 + rockRng() * 0.5);
      const sy = s * (0.55 + rockRng() * 0.5);
      const x = cx + (rockRng() - 0.5) * spread * 2;
      const z = cz + (rockRng() - 0.5) * spread * 1.4;
      const g = 0.75 + rockRng() * 0.35;
      const spec: ThinInstanceSpec = {
        matrix: composeInstance(new Vector3(sx, sy, sz), rockRng() * Math.PI * 2, (rockRng() - 0.5) * 0.3, (rockRng() - 0.5) * 0.3, new Vector3(x, sy * 0.12 - 0.05, z)),
        color: new Color3(g, g * (0.95 + rockRng() * 0.05), g * (0.9 + rockRng() * 0.06)),
      };
      if (i % 2 === 0) rocksA.push(spec);
      else rocksB.push(spec);
    }
  }
  setThinInstances(rockA, rocksA, true);
  setThinInstances(rockB, rocksB, true);

  // ---------------------------------------------------------------------------
  // 7. Side wooden pier (+X) with lanterns auto-lit 18:00-06:00
  // ---------------------------------------------------------------------------
  const pierX = 11.6;
  const pierW = 2.4;
  const deckY = 0.82;
  const pierStart = 2.0;
  const pierEnd = -19;
  const woodMat = kit.material(new PBRMaterial('env_beach_pier_wood_mat', scene));
  applyPbrSet(woodMat, woodSet, { bumpLevel: 0.8, environmentIntensity: 0.55 });
  woodMat.maxSimultaneousLights = 6; // + pier lantern point light (included only on pier meshes)

  const plank = kit.mesh(MeshBuilder.CreateBox('env_beach_pier_plank', { width: pierW, height: 0.06, depth: 0.21 }, scene), { static: true });
  plank.material = woodMat;
  const planks: ThinInstanceSpec[] = [];
  const pRng = seededRand(9031);
  for (let z = pierStart; z > pierEnd; z -= 0.245) {
    const g = 0.78 + pRng() * 0.3;
    planks.push({
      matrix: composeInstance(1, (pRng() - 0.5) * 0.015, 0, (pRng() - 0.5) * 0.01, new Vector3(pierX, deckY + (pRng() - 0.5) * 0.008, z)),
      color: new Color3(g, g * 0.97, g * 0.93),
    });
  }
  setThinInstances(plank, planks, true);

  const beam = kit.mesh(MeshBuilder.CreateBox('env_beach_pier_beam', { width: 0.16, height: 0.24, depth: 1 }, scene), { static: true });
  beam.material = woodMat;
  const beamLen = pierStart - pierEnd;
  const beamZ = (pierStart + pierEnd) * 0.5;
  const beams: ThinInstanceSpec[] = [
    { matrix: Matrix.Scaling(1, 1, beamLen).multiply(Matrix.Translation(pierX - pierW * 0.42, deckY - 0.15, beamZ)) },
    { matrix: Matrix.Scaling(1, 1, beamLen).multiply(Matrix.Translation(pierX + pierW * 0.42, deckY - 0.15, beamZ)) },
    // Handrail along the sea-facing (outer) edge
    { matrix: Matrix.Scaling(0.5, 0.35, beamLen).multiply(Matrix.Translation(pierX + pierW * 0.5, deckY + 0.95, beamZ)) },
  ];
  setThinInstances(beam, beams, false);

  const piling = kit.mesh(MeshBuilder.CreateCylinder('env_beach_pier_piling', { height: 1, diameterTop: 0.2, diameterBottom: 0.24, tessellation: high ? 10 : 7 }, scene), {
    static: true,
  });
  piling.material = woodMat;
  const pilings: ThinInstanceSpec[] = [];
  const postZs: number[] = [];
  for (let z = pierStart - 0.3; z > pierEnd; z -= 2.9) {
    for (const side of [-1, 1]) {
      const h = deckY + 2.2;
      pilings.push({ matrix: Matrix.Scaling(1, h, 1).multiply(Matrix.Translation(pierX + side * pierW * 0.5, deckY - h * 0.5 + 0.02, z)) });
    }
    // Railing post on the outer edge
    pilings.push({ matrix: Matrix.Scaling(0.55, 1.05, 0.55).multiply(Matrix.Translation(pierX + pierW * 0.5, deckY + 0.5, z)) });
    postZs.push(z);
  }
  setThinInstances(piling, pilings, false);

  // Lanterns on every second railing post
  const lanternFrame = kit.mesh(MeshBuilder.CreateBox('env_beach_lantern_frame', { width: 0.24, height: 0.05, depth: 0.24 }, scene), { static: true });
  const frameMat = kit.material(new PBRMaterial('env_beach_lantern_frame_mat', scene));
  frameMat.albedoColor = new Color3(0.08, 0.07, 0.06);
  frameMat.metallic = 0.8;
  frameMat.roughness = 0.45;
  lanternFrame.material = frameMat;
  const lanternGlass = kit.mesh(MeshBuilder.CreateBox('env_beach_lantern_glass', { width: 0.18, height: 0.26, depth: 0.18 }, scene), { static: true });
  const glassMat = kit.material(new StandardMaterial('env_beach_lantern_glass_mat', scene));
  glassMat.disableLighting = true;
  glassMat.emissiveColor = new Color3(0.2, 0.15, 0.1);
  lanternGlass.material = glassMat;
  ctx.glow.include(lanternGlass);
  const frames: ThinInstanceSpec[] = [];
  const glasses: ThinInstanceSpec[] = [];
  postZs.forEach((z, i) => {
    if (i % 2 !== 0) return;
    const ly = deckY + 1.22;
    glasses.push({ matrix: Matrix.Translation(pierX + pierW * 0.5, ly, z) });
    frames.push({ matrix: Matrix.Translation(pierX + pierW * 0.5, ly + 0.155, z) });
    frames.push({ matrix: Matrix.Translation(pierX + pierW * 0.5, ly - 0.155, z) });
  });
  setThinInstances(lanternGlass, glasses, false);
  setThinInstances(lanternFrame, frames, false);

  const lanternLight = kit.light(new PointLight('env_beach_lantern_light', new Vector3(pierX, deckY + 1.4, -6), scene));
  lanternLight.diffuse = new Color3(1.0, 0.68, 0.36);
  lanternLight.specular = new Color3(1.0, 0.75, 0.45);
  lanternLight.range = 16;
  lanternLight.intensity = 0;
  lanternLight.includedOnlyMeshes = [plank, beam, piling];

  // ---------------------------------------------------------------------------
  // 8. Background: silhouette islands + lighthouse (blinking lamp, sweeping beam)
  // ---------------------------------------------------------------------------
  const islandMat = kit.material(new PBRMaterial('env_beach_island_mat', scene));
  applyPbrSet(islandMat, rockSet, { bumpLevel: 0.15, environmentIntensity: 0.35 });
  islandMat.albedoColor = new Color3(0.22, 0.3, 0.22);
  const islandMaster = kit.mesh(buildRockMaster(scene, 'env_beach_island', 9.1, high ? 5 : 4), { static: true });
  islandMaster.material = islandMat;
  // Tree-canopy clumps break the island silhouettes
  const clump = kit.mesh(MeshBuilder.CreateIcoSphere('env_beach_island_trees', { radius: 1, subdivisions: 1 }, scene), { static: true });
  const clumpMat = kit.material(new PBRMaterial('env_beach_island_trees_mat', scene));
  applyPbrSet(clumpMat, rockSet, { bumpLevel: 0.4, environmentIntensity: 0.3 });
  clumpMat.albedoColor = new Color3(0.12, 0.22, 0.12);
  clump.material = clumpMat;
  const islands: Array<[number, number, number, number, number]> = [
    // x, z, rx, ry, rz
    [-15, -26.5, 6.5, 2.6, 2.8],
    [3.5, -29.5, 8.5, 1.8, 2.4],
    [17.5, -25.5, 5.2, 2.2, 2.6],
  ];
  setThinInstances(
    islandMaster,
    islands.map(([x, z, rx, ry, rz], i) => ({
      matrix: composeInstance(new Vector3(rx, ry, rz), i * 1.7, 0, 0, new Vector3(x, -0.35, z)),
    })),
    false
  );
  const clumpRng = seededRand(6127);
  const clumps: ThinInstanceSpec[] = [];
  islands.forEach(([x, z, rx, ry, rz]) => {
    for (let i = 0; i < 9; i++) {
      const a = clumpRng() * Math.PI * 2;
      const d = Math.sqrt(clumpRng()) * 0.62;
      const px = x + Math.cos(a) * d * rx;
      const pz = z + Math.sin(a) * d * rz * 0.6;
      const top = ry * 0.82 * Math.sqrt(Math.max(0, 1 - d * d)) - 0.45;
      const s = 0.7 + clumpRng() * 0.9;
      clumps.push({ matrix: composeInstance(new Vector3(s * 1.3, s, s * 1.3), clumpRng() * 6, 0, 0, new Vector3(px, top + s * 0.4, pz)) });
    }
  });
  setThinInstances(clump, clumps, false);

  const lhBase = new Vector3(17.3, 0.9, -25.4);
  const lighthouse = kit.mesh(
    MeshBuilder.CreateLathe(
      'env_beach_lighthouse',
      {
        shape: [
          new Vector3(0.75, 0, 0),
          new Vector3(0.62, 2.4, 0),
          new Vector3(0.5, 4.6, 0),
          new Vector3(0.62, 4.65, 0),
          new Vector3(0.62, 4.75, 0),
          new Vector3(0.001, 4.76, 0),
        ],
        tessellation: 16,
      },
      scene
    ),
    { static: true }
  );
  lighthouse.position.copyFrom(lhBase);
  const towerTex = kit.texture(createCanvasTexture(scene, 'env_beach_lighthouse_tex', 128, 16, { wrap: true }));
  fillTexturePixels(towerTex, 128, 16, (u, v, out) => {
    // Lathe u runs along the profile -> horizontal bands by u
    const band = Math.floor(u * 6) % 2 === 0;
    const grime = 0.9 + tileNoise(u, v, 8, 151) * 0.1;
    out[0] = (band ? 0.92 : 0.7) * grime;
    out[1] = (band ? 0.92 : 0.16) * grime;
    out[2] = (band ? 0.9 : 0.14) * grime;
  });
  const towerMat = kit.material(new PBRMaterial('env_beach_lighthouse_mat', scene));
  towerMat.albedoTexture = towerTex;
  towerMat.metallic = 0;
  towerMat.roughness = 0.7;
  lighthouse.material = towerMat;

  const lamp = kit.mesh(MeshBuilder.CreateCylinder('env_beach_lighthouse_lamp', { height: 0.55, diameter: 0.85, tessellation: 12 }, scene), { static: true });
  lamp.position.set(lhBase.x, lhBase.y + 5.05, lhBase.z);
  const lampMat = kit.material(new StandardMaterial('env_beach_lighthouse_lamp_mat', scene));
  lampMat.disableLighting = true;
  lampMat.emissiveColor = new Color3(0.2, 0.18, 0.14);
  lamp.material = lampMat;
  ctx.glow.include(lamp);

  const beamPivot = new TransformNode('env_beach_lighthouse_beam_pivot', scene);
  beamPivot.parent = ctx.rootNode;
  beamPivot.position.copyFrom(lamp.position);
  kit.onDispose(() => beamPivot.dispose());
  const beamMesh = kit.mesh(MeshBuilder.CreatePlane('env_beach_lighthouse_beam', { width: 16, height: 1.6 }, scene));
  beamMesh.parent = beamPivot;
  beamMesh.position.x = 8;
  const beamB = kit.mesh(MeshBuilder.CreatePlane('env_beach_lighthouse_beam_b', { width: 16, height: 1.6 }, scene));
  beamB.parent = beamPivot;
  beamB.position.x = 8;
  beamB.rotation.x = Math.PI / 2;
  const beamMat = kit.material(new StandardMaterial('env_beach_beam_mat', scene));
  beamMat.disableLighting = true;
  beamMat.diffuseColor = Color3.Black();
  beamMat.emissiveTexture = beamTex;
  beamMat.opacityTexture = beamTex;
  beamMat.alphaMode = Constants.ALPHA_ADD;
  beamMat.backFaceCulling = false;
  beamMat.disableDepthWrite = true;
  beamMesh.material = beamMat;
  beamB.material = beamMat;

  kit.freezeStatics();

  const white = new Color3(1, 1, 1);
  const dayWater = new Color3(0.025, 0.17, 0.24);
  const goldenWater = new Color3(0.06, 0.11, 0.16);
  const nightWater = new Color3(0.012, 0.032, 0.065);
  const bioCyan = new Color3(0.1, 0.78, 1.0);

  return {
    id: 'beach',
    update(dt: number, elapsedSec: number, lighting: TimeOfDayLighting, _quality: EnvironmentQualityMode, dim: number): void {
      const hour = lighting.hour;

      // Ocean: scrolling normals + time-of-day tint
      oceanN1.uOffset = (oceanN1.uOffset + dt * 0.02) % 1;
      oceanN1.vOffset = (oceanN1.vOffset - dt * 0.034) % 1;
      oceanN2.uOffset = (oceanN2.uOffset - dt * 0.028) % 1;
      oceanN2.vOffset = (oceanN2.vOffset - dt * 0.022) % 1;
      let water = Color3.Lerp(dayWater, nightWater, lighting.nightFactor);
      water = Color3.Lerp(water, goldenWater, lighting.goldenFactor * 0.65);
      oceanMat.albedoColor = water.scale(dim);
      oceanMat.environmentIntensity = (1.1 + lighting.goldenFactor * 0.35 + lighting.nightFactor * 0.2) * dim;

      // Foam: sine-wave edge + breathing surge + UV scroll
      const surgeA = Math.sin(elapsedSec * 0.8) * 0.45;
      const surgeB = Math.sin(elapsedSec * 0.8 + 2.1) * 0.35;
      animateFoam(foamA, elapsedSec, 0.28, 0.21, 0.9, surgeA);
      animateFoam(foamB, elapsedSec, 0.22, 0.17, 0.7, surgeB);
      foamTexA.uOffset = (foamTexA.uOffset + dt * 0.012) % 1;
      foamTexB.uOffset = (foamTexB.uOffset - dt * 0.009) % 1;

      // Bioluminescence 21:00-04:00: soft cyan-blue emissive foam (fed into the shared GlowLayer)
      const bio = hourWindow(hour, 21, 4, 1.0);
      const breathe = 0.75 + 0.25 * Math.sin(elapsedSec * 1.6);
      const foamDiffuse = Color3.Lerp(
        Color3.Lerp(new Color3(0.95, 0.98, 1.0), new Color3(0.3, 0.38, 0.5), lighting.nightFactor),
        new Color3(1.0, 0.82, 0.66),
        lighting.goldenFactor * 0.5
      );
      const dayEmissive = scaledColor(foamDiffuse, 0.3 * lighting.dayFactor);
      const bioEmissive = scaledColor(bioCyan, 0.95 * bio * breathe);
      foamA.mat.diffuseColor = Color3.Lerp(foamDiffuse, new Color3(0.08, 0.35, 0.5), bio).scale(dim);
      foamA.mat.emissiveColor = dayEmissive.add(bioEmissive).scale(dim);
      foamB.mat.diffuseColor = foamA.mat.diffuseColor;
      foamB.mat.emissiveColor = dayEmissive.add(bioEmissive.scale(0.75)).scale(dim);
      foamA.mat.alpha = (0.7 + (surgeA + 0.45) * 0.3) * dim;
      foamB.mat.alpha = (0.45 + (surgeB + 0.35) * 0.3) * dim;

      // Pier lanterns 18:00-06:00 with gentle flame flicker
      const lit = hourWindow(hour, 18, 6, 0.75);
      const flicker = 0.92 + 0.08 * Math.sin(elapsedSec * 9.1) * Math.sin(elapsedSec * 4.7);
      glassMat.emissiveColor = new Color3(0.22 + 1.25 * lit * flicker, 0.17 + 0.78 * lit * flicker, 0.1 + 0.36 * lit * flicker).scale(dim);
      lanternLight.intensity = 1.6 * lit * flicker * dim;

      // Lighthouse: double flash every 6 s + rotating beam at dusk/night
      const lhOn = hourWindow(hour, 17.75, 6.25, 1.0);
      const phase = (elapsedSec % 6) / 6;
      const flash = Math.exp(-Math.pow((phase - 0.1) / 0.025, 2)) + Math.exp(-Math.pow((phase - 0.22) / 0.025, 2));
      const lampK = (0.15 + lhOn * (0.5 + flash * 2.2)) * dim;
      lampMat.emissiveColor = new Color3(1.0 * lampK, 0.94 * lampK, 0.78 * lampK);
      beamPivot.rotation.y = elapsedSec * 0.9;
      const beamK = lhOn * 0.4 * dim;
      beamMesh.visibility = beamK;
      beamB.visibility = beamK;
      beamMesh.setEnabled(beamK > 0.01);
      beamB.setEnabled(beamK > 0.01);

      ctx.glow.setIntensity(Math.max(lit * 0.75, bio * 0.8, lhOn * 0.5) * dim);

      const c = scaledColor(white, dim);
      dryMat.albedoColor = c;
      wetMat.albedoColor = new Color3(0.5, 0.47, 0.44).scale(dim);
      dampMat.albedoColor = new Color3(0.62, 0.58, 0.54).scale(dim);
      barkMat.albedoColor = c;
      frondMat.albedoColor = c;
      rockMat.albedoColor = c;
      woodMat.albedoColor = c;
      towerMat.albedoColor = c;
      islandMat.albedoColor = new Color3(0.22, 0.3, 0.22).scale(dim);
      clumpMat.albedoColor = new Color3(0.12, 0.22, 0.12).scale(dim);
      wetMat.environmentIntensity = lerp(1.2, 1.45, lighting.goldenFactor) * dim;
    },
    setQuality(_quality: EnvironmentQualityMode): void {
      // Geometry density is fixed at build time; a preset rebuild picks up the new tier's texture sizes
    },
    dispose(): void {
      kit.disposeAll();
    },
  };
}
