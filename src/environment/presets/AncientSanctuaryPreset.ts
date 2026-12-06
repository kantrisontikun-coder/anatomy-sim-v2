import {
  Color3,
  Color4,
  Constants,
  Effect,
  Matrix,
  Mesh,
  MeshBuilder,
  ParticleSystem,
  PBRMaterial,
  PointLight,
  ShaderMaterial,
  StandardMaterial,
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
  markFloorOverlay,
  scaledColor,
  seededRand,
  setThinInstances,
  type ThinInstanceSpec,
} from '../shared/envSceneKit';
import { setGlowTint } from '../shared/envGlow';
import {
  applyPbrSet,
  clamp01,
  createCardTexture,
  createProceduralPbr,
  lerp,
  newCellSample,
  pbrTextureSize,
  smoothstep,
  tileCellular,
  tileFbm,
  tileNoise,
} from '../shared/proceduralPbr';
import type {
  EnvironmentPresetContext,
  EnvironmentPresetInstance,
  EnvironmentQualityMode,
  TimeOfDayLighting,
} from '../types';

/**
 * Monumental Ruined Marble Plaza ("ancient_sanctuary").
 *
 * Spatial layout:
 * - Clear center arena r = 0..6.5m completely unobstructed at Y = 0 (weathered cracked marble plaza).
 * - 8 perimeter bronze braziers (ThinInstances) at r = 6.8m with flickering flames (GlowLayer) & rising night embers.
 * - Ring of 16 fluted marble columns at r = 8.8m (mix of full-height columns joined by classical arches + fractured
 *   columns at varied heights, plus fallen column drums and carved marble rubble outside the arena).
 * - Analytical sweeping column & arch shadow projection overlay across the plaza driven by 0-24h sun/moon direction.
 */

const PLAZA_RADIUS = 11.4;
const COL_RING_R = 8.8;
const COL_COUNT = 16;
const COL_FULL_H = 6.2;
const COL_SHAFT_R = 0.41;
const PLINTH_H = 0.46;
const BRAZIER_RING_R = 6.8;
const BRAZIER_COUNT = 8;

interface ColumnSpec {
  readonly index: number;
  readonly angle: number;
  readonly x: number;
  readonly z: number;
  readonly intact: boolean;
  readonly height: number; // total height above Y = 0 (plinth + shaft)
}

interface ArchSpec {
  readonly a: ColumnSpec;
  readonly b: ColumnSpec;
  readonly midX: number;
  readonly midZ: number;
  readonly yaw: number;
  readonly span: number;
}

// Heights for each of the 16 perimeter column slots (offset by +0.5 step so +Z gateway sits between slots 3 & 4,
// and a monumental 3-arch intact colonnade frames the subject behind -Z across slots 10-11-12-13).
const COLUMN_HEIGHTS: readonly number[] = [
  COL_FULL_H, // 0: intact (east arch 0-1)
  COL_FULL_H, // 1: intact
  4.35, // 2: tall fractured
  1.85, // 3: low broken (front-right gateway)
  2.25, // 4: low broken (front-left gateway)
  3.75, // 5: medium fractured
  COL_FULL_H, // 6: intact (west arch 6-7)
  COL_FULL_H, // 7: intact
  3.15, // 8: medium fractured
  4.85, // 9: tall fractured
  COL_FULL_H, // 10: intact (back colonnade 10-11-12-13)
  COL_FULL_H, // 11: intact
  COL_FULL_H, // 12: intact
  COL_FULL_H, // 13: intact
  COL_FULL_H, // 14: intact (southeast arch 14-15)
  COL_FULL_H, // 15: intact
];

const ARCH_PAIRS: ReadonlyArray<readonly [number, number]> = [
  [0, 1],
  [6, 7],
  [10, 11],
  [11, 12],
  [12, 13],
  [14, 15],
];

function buildLayout(): { columns: ColumnSpec[]; arches: ArchSpec[]; braziers: Array<{ x: number; z: number; angle: number }> } {
  const columns: ColumnSpec[] = [];
  for (let i = 0; i < COL_COUNT; i++) {
    const angle = ((i + 0.5) / COL_COUNT) * Math.PI * 2;
    const height = COLUMN_HEIGHTS[i];
    columns.push({
      index: i,
      angle,
      x: Math.cos(angle) * COL_RING_R,
      z: Math.sin(angle) * COL_RING_R,
      intact: height >= COL_FULL_H - 0.05,
      height,
    });
  }

  const arches: ArchSpec[] = ARCH_PAIRS.map(([ia, ib]) => {
    const a = columns[ia];
    const b = columns[ib];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    return {
      a,
      b,
      midX: (a.x + b.x) * 0.5,
      midZ: (a.z + b.z) * 0.5,
      yaw: Math.atan2(-dz, dx),
      span: Math.hypot(dx, dz),
    };
  });

  // 8 perimeter braziers aligned at alternating mid-bay angles (keeps +Z front camera corridor open)
  const braziers: Array<{ x: number; z: number; angle: number }> = [];
  for (let i = 0; i < BRAZIER_COUNT; i++) {
    const angle = ((i + 0.5) / BRAZIER_COUNT) * Math.PI * 2;
    braziers.push({
      x: Math.cos(angle) * BRAZIER_RING_R,
      z: Math.sin(angle) * BRAZIER_RING_R,
      angle,
    });
  }

  return { columns, arches, braziers };
}

const SANCTUARY_LAYOUT = buildLayout();

// ---------------------------------------------------------------------------
// Analytical Sweeping Column & Arch Shadow Shader (Y = 0.01 floor overlay)
// ---------------------------------------------------------------------------

const SHADOW_SHADER_NAME = 'envSanctuaryColumnShadows';

function ensureShadowShaderRegistered(): void {
  if (Effect.ShadersStore[`${SHADOW_SHADER_NAME}VertexShader`]) return;

  const colCalls = SANCTUARY_LAYOUT.columns
    .map(
      (c) =>
        `  sh = max(sh, colShadow(p, vec2(${c.x.toFixed(3)}, ${c.z.toFixed(3)}), ${(COL_SHAFT_R * 1.12).toFixed(3)}, ${c.height.toFixed(2)}, sDir, tanElev));`
    )
    .join('\n');

  const archCalls = SANCTUARY_LAYOUT.arches
    .map(
      (a) =>
        `  sh = max(sh, archShadow(p, vec2(${a.a.x.toFixed(3)}, ${a.a.z.toFixed(3)}), vec2(${a.b.x.toFixed(3)}, ${a.b.z.toFixed(3)}), ${(COL_FULL_H - 0.1).toFixed(2)}, ${(COL_FULL_H + 1.42).toFixed(2)}, sDir, tanElev));`
    )
    .join('\n');

  const contactCalls = SANCTUARY_LAYOUT.columns
    .map((c) => `  ao = max(ao, smoothstep(1.12, 0.42, length(p - vec2(${c.x.toFixed(3)}, ${c.z.toFixed(3)}))) * 0.42);`)
    .join('\n');

  const brazierAoCalls = SANCTUARY_LAYOUT.braziers
    .map((b) => `  ao = max(ao, smoothstep(0.68, 0.22, length(p - vec2(${b.x.toFixed(3)}, ${b.z.toFixed(3)}))) * 0.36);`)
    .join('\n');

  Effect.ShadersStore[`${SHADOW_SHADER_NAME}VertexShader`] = `
    precision highp float;
    attribute vec3 position;
    uniform mat4 world;
    uniform mat4 worldViewProjection;
    varying vec3 vWorldPos;
    void main(void) {
      vec4 wp = world * vec4(position, 1.0);
      vWorldPos = wp.xyz;
      gl_Position = worldViewProjection * vec4(position, 1.0);
    }
  `;

  Effect.ShadersStore[`${SHADOW_SHADER_NAME}FragmentShader`] = `
    precision highp float;
    varying vec3 vWorldPos;

    uniform vec3 uSkyDir;
    uniform vec3 uShadowColor;
    uniform float uShadowAlpha;
    uniform float uAoAlpha;

    // Analytical ray-cylinder shadow on Y=0 with distance-proportional soft penumbra
    float colShadow(vec2 p, vec2 c, float radius, float height, vec2 sDir, float tanElev) {
      vec2 d = c - p;
      float u = dot(d, sDir);
      if (u <= -radius) return 0.0;
      float uClamped = max(0.0, u);
      float perp = length(d - sDir * uClamped);
      float soft = 0.06 + uClamped * 0.032;
      float radMask = 1.0 - smoothstep(radius - soft * 0.35, radius + soft, perp);
      if (radMask <= 0.001) return 0.0;
      float hRay = uClamped * tanElev;
      float hSoft = 0.24 + uClamped * 0.06;
      float hMask = 1.0 - smoothstep(height - hSoft * 0.4, height + hSoft, hRay);
      // Slight fade on extremely stretched far shadows
      float distFade = 1.0 - smoothstep(14.0, 22.0, uClamped);
      return radMask * hMask * distFade;
    }

    // Analytical shadow of horizontal arch/entablature spanning column A -> column B
    float archShadow(vec2 p, vec2 a, vec2 b, float yLow, float yHigh, vec2 sDir, float tanElev) {
      vec2 mid = (a + b) * 0.5;
      vec2 ab = b - a;
      float halfLen = length(ab) * 0.5;
      vec2 tangent = ab / max(halfLen * 2.0, 0.001);
      vec2 normal = vec2(-tangent.y, tangent.x);

      // Intersect ray p + u * sDir with the vertical plane passing through a..b
      float denom = dot(sDir, normal);
      if (abs(denom) < 0.04) return 0.0;
      float u = dot(mid - p, normal) / denom;
      if (u <= 0.1) return 0.0;

      vec2 hit = p + sDir * u;
      float along = dot(hit - mid, tangent);
      float soft = 0.08 + u * 0.035;
      float spanMask = 1.0 - smoothstep(halfLen - 0.1, halfLen + soft, abs(along));
      if (spanMask <= 0.001) return 0.0;

      // Carve subtle arch opening underside so arched shadow silhouettes sweep across the plaza
      float normAlong = clamp(along / max(halfLen, 0.001), -1.0, 1.0);
      float archCurve = sqrt(max(0.0, 1.0 - normAlong * normAlong)) * 0.72;
      float localLow = yLow + archCurve;
      float hRay = u * tanElev;
      float hSoft = 0.18 + u * 0.045;
      float botMask = smoothstep(localLow - hSoft, localLow + hSoft * 0.5, hRay);
      float topMask = 1.0 - smoothstep(yHigh - hSoft * 0.5, yHigh + hSoft, hRay);
      float distFade = 1.0 - smoothstep(14.0, 22.0, u);
      return spanMask * botMask * topMask * distFade;
    }

    void main(void) {
      vec2 p = vWorldPos.xz;
      float r = length(p);
      float edgeFade = 1.0 - smoothstep(10.55, 11.35, r);
      if (edgeFade <= 0.001) discard;

      vec2 horiz = uSkyDir.xz;
      float hLen = length(horiz);
      vec2 sDir = hLen > 0.001 ? horiz / hLen : vec2(0.0, 1.0);
      float tanElev = clamp(uSkyDir.y, 0.16, 0.98) / max(hLen, 0.08);

      float sh = 0.0;
${colCalls}
${archCalls}

      float ao = 0.0;
${contactCalls}
${brazierAoCalls}

      float combined = max(sh * uShadowAlpha, ao * uAoAlpha) * edgeFade;
      if (combined <= 0.003) discard;
      gl_FragColor = vec4(uShadowColor, clamp(combined, 0.0, 0.78));
    }
  `;
}

// ---------------------------------------------------------------------------
// Procedural Architectural Geometry Builders
// ---------------------------------------------------------------------------

/** Classical fluted marble column shaft (base at Y = 0, top at Y = height). */
function buildFlutedShaft(
  scene: EnvironmentPresetContext['scene'],
  name: string,
  radius: number,
  height: number,
  flutes: number,
  broken: boolean,
  high: boolean
): Mesh {
  const radialSegs = flutes * (high ? 3 : 2);
  const heightSegs = broken ? 14 : 10;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let iy = 0; iy <= heightSegs; iy++) {
    const ty = iy / heightSegs;
    const entasis = 1.0 - 0.11 * ty + Math.sin(ty * Math.PI) * 0.022;
    const fluteFade = smoothstep(0.0, 0.05, ty) * (broken ? 1.0 : smoothstep(1.0, 0.94, ty));
    for (let ix = 0; ix <= radialSegs; ix++) {
      const tx = ix / radialSegs;
      const theta = tx * Math.PI * 2;
      const fluteWave = Math.abs(Math.sin(theta * flutes * 0.5));
      const groove = Math.pow(fluteWave, 1.55) * 0.068 * fluteFade;
      const r = radius * entasis * (1.0 - groove);
      let y = ty * height;
      if (broken && ty > 0.78) {
        const shear = (ty - 0.78) / 0.22;
        const slope = Math.cos(theta - 0.6) * 0.28 + Math.sin(theta * 3.0 + 1.1) * 0.11 + Math.cos(theta * 5.0) * 0.055;
        y += slope * shear * Math.min(1.0, height * 0.35);
      }
      positions.push(Math.cos(theta) * r, y, Math.sin(theta) * r);
      uvs.push(tx * 2.0, (y / Math.max(0.5, height)) * (height / 2.2));
    }
  }

  const stride = radialSegs + 1;
  for (let iy = 0; iy < heightSegs; iy++) {
    for (let ix = 0; ix < radialSegs; ix++) {
      const a = iy * stride + ix;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices.push(a, b, d, a, d, c);
    }
  }

  // Broken top fracture cap (chipped jagged inner surface)
  const topCenterIdx = positions.length / 3;
  const capY = height + (broken ? -0.05 : 0.0);
  positions.push(0, capY, 0);
  uvs.push(0.5, 0.5);
  const topRingStart = heightSegs * stride;
  for (let ix = 0; ix < radialSegs; ix++) {
    indices.push(topCenterIdx, topRingStart + ix, topRingStart + ix + 1);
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

/** Stepped classical pedestal plinth + Attic base torus moldings (base at Y = 0, top at PLINTH_H). */
function buildColumnPlinthMaster(scene: EnvironmentPresetContext['scene'], high: boolean): Mesh {
  const baseBlock = MeshBuilder.CreateBox('env_sanc_plinth_block', { width: 1.24, height: 0.24, depth: 1.24 }, scene);
  baseBlock.position.y = 0.12;
  baseBlock.bakeCurrentTransformIntoVertices();

  const torus = MeshBuilder.CreateLathe(
    'env_sanc_plinth_molding',
    {
      shape: [
        new Vector3(0.54, 0.24, 0),
        new Vector3(0.57, 0.29, 0),
        new Vector3(0.47, 0.35, 0),
        new Vector3(0.51, 0.41, 0),
        new Vector3(0.44, PLINTH_H, 0),
        new Vector3(0.001, PLINTH_H, 0),
      ],
      tessellation: high ? 20 : 12,
    },
    scene
  );
  const merged = Mesh.MergeMeshes([baseBlock, torus], true, true) ?? baseBlock;
  merged.name = 'env_sanctuary_plinth_master';
  return merged;
}

/** Intact column = fluted shaft + Doric/Tuscan echinus & square abacus capital (base at PLINTH_H, top at COL_FULL_H). */
function buildIntactColumnMaster(scene: EnvironmentPresetContext['scene'], high: boolean): Mesh {
  const shaftH = COL_FULL_H - PLINTH_H - 0.38;
  const shaft = buildFlutedShaft(scene, 'env_sanc_shaft_intact_p', COL_SHAFT_R, shaftH, 16, false, high);
  shaft.position.y = PLINTH_H;
  shaft.bakeCurrentTransformIntoVertices();

  const capBaseY = PLINTH_H + shaftH;
  const echinus = MeshBuilder.CreateLathe(
    'env_sanc_cap_echinus',
    {
      shape: [
        new Vector3(COL_SHAFT_R * 0.87, 0, 0),
        new Vector3(COL_SHAFT_R * 0.95, 0.07, 0),
        new Vector3(COL_SHAFT_R * 1.26, 0.21, 0),
        new Vector3(COL_SHAFT_R * 1.32, 0.24, 0),
        new Vector3(0.001, 0.24, 0),
      ],
      tessellation: high ? 20 : 12,
    },
    scene
  );
  echinus.position.y = capBaseY;
  echinus.bakeCurrentTransformIntoVertices();

  const abacus = MeshBuilder.CreateBox('env_sanc_cap_abacus', { width: 1.18, height: 0.16, depth: 1.18 }, scene);
  abacus.position.y = capBaseY + 0.31;
  abacus.bakeCurrentTransformIntoVertices();

  const merged = Mesh.MergeMeshes([shaft, echinus, abacus], true, true) ?? shaft;
  merged.name = 'env_sanctuary_col_intact_master';
  return merged;
}

/** Semicircular classical arch + carved voussoirs + crowning entablature cornice spanning adjacent columns. */
function buildArchBayMaster(scene: EnvironmentPresetContext['scene'], span: number, high: boolean): Mesh {
  const parts: Mesh[] = [];
  const innerSpan = Math.max(1.2, span - 0.88);
  const archR = innerSpan * 0.5;
  const segs = high ? 11 : 7;
  const archDepth = 0.78;
  const ringThick = 0.34;
  const midR = archR + ringThick * 0.5;

  // Curved voussoir arch ring
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI;
    const a1 = ((i + 1) / segs) * Math.PI;
    const am = (a0 + a1) * 0.5;
    const segLen = (a1 - a0) * midR * 1.06;
    const isKeystone = i === Math.floor(segs / 2);
    const b = MeshBuilder.CreateBox(
      `env_sanc_voussoir_${i}`,
      {
        width: segLen,
        height: ringThick * (isKeystone ? 1.26 : 1.0),
        depth: archDepth * (isKeystone ? 1.1 : 1.0),
      },
      scene
    );
    b.position.set(Math.cos(am) * midR, Math.sin(am) * midR * 0.62 + 0.06, 0);
    b.rotation.z = am - Math.PI * 0.5;
    b.bakeCurrentTransformIntoVertices();
    parts.push(b);
  }

  // Left & right springer piers above column capitals
  for (const side of [-1, 1]) {
    const pier = MeshBuilder.CreateBox(
      `env_sanc_arch_pier_${side}`,
      { width: 0.86, height: 1.08, depth: 0.82 },
      scene
    );
    pier.position.set(side * (span * 0.5 - 0.14), 0.54, 0);
    pier.bakeCurrentTransformIntoVertices();
    parts.push(pier);
  }

  // Horizontal frieze & stepped crowning cornice
  const frieze = MeshBuilder.CreateBox(
    'env_sanc_arch_frieze',
    { width: span + 0.38, height: 0.36, depth: 0.84 },
    scene
  );
  frieze.position.set(0, 1.14, 0);
  frieze.bakeCurrentTransformIntoVertices();
  parts.push(frieze);

  const cornice = MeshBuilder.CreateBox(
    'env_sanc_arch_cornice',
    { width: span + 0.62, height: 0.2, depth: 1.08 },
    scene
  );
  cornice.position.set(0, 1.4, 0);
  cornice.bakeCurrentTransformIntoVertices();
  parts.push(cornice);

  const merged = Mesh.MergeMeshes(parts, true, true) ?? parts[0];
  merged.name = 'env_sanctuary_arch_master';
  return merged;
}

/** Classical bronze brazier pedestal + flared ribbed fire bowl (base at Y = 0, rim at Y = 1.22m). */
function buildBrazierMaster(scene: EnvironmentPresetContext['scene'], high: boolean): Mesh {
  const body = MeshBuilder.CreateLathe(
    'env_sanc_brazier_lathe',
    {
      shape: [
        new Vector3(0.4, 0.0, 0),
        new Vector3(0.36, 0.08, 0),
        new Vector3(0.24, 0.14, 0),
        new Vector3(0.14, 0.28, 0),
        new Vector3(0.11, 0.68, 0),
        new Vector3(0.17, 0.82, 0),
        new Vector3(0.13, 0.9, 0),
        new Vector3(0.32, 0.98, 0),
        new Vector3(0.49, 1.14, 0),
        new Vector3(0.54, 1.22, 0),
        new Vector3(0.47, 1.24, 0),
        new Vector3(0.42, 1.14, 0),
        new Vector3(0.24, 1.02, 0),
        new Vector3(0.001, 1.0, 0),
      ],
      tessellation: high ? 18 : 12,
    },
    scene
  );

  // Three decorative scrolled tripod ribs around the pedestal
  const parts: Mesh[] = [body];
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2;
    const leg = MeshBuilder.CreateBox(`env_sanc_brazier_rib_${i}`, { width: 0.07, height: 0.86, depth: 0.11 }, scene);
    leg.position.set(Math.cos(a) * 0.22, 0.44, Math.sin(a) * 0.22);
    leg.rotation.y = -a;
    leg.rotation.z = 0.16;
    leg.bakeCurrentTransformIntoVertices();
    parts.push(leg);
  }
  const merged = Mesh.MergeMeshes(parts, true, true) ?? body;
  merged.name = 'env_sanctuary_brazier_master';
  return merged;
}

/** Crossed 3-plane flickering flame cluster master (base at Y = 0, height = 0.95m). */
function buildFlameCardMaster(scene: EnvironmentPresetContext['scene']): Mesh {
  const parts: Mesh[] = [];
  for (let i = 0; i < 3; i++) {
    const p = MeshBuilder.CreatePlane(`env_sanc_flame_p_${i}`, { width: 0.72, height: 0.96 }, scene);
    p.position.y = 0.44;
    p.rotation.y = (i / 3) * Math.PI;
    p.bakeCurrentTransformIntoVertices();
    parts.push(p);
  }
  const merged = Mesh.MergeMeshes(parts, true, true) ?? parts[0];
  merged.name = 'env_sanctuary_flame_master';
  return merged;
}

/** Chipped marble rubble fragment master for fallen debris outside the clear arena. */
function buildRubbleMaster(scene: EnvironmentPresetContext['scene'], seed: number): Mesh {
  const mesh = MeshBuilder.CreateIcoSphere(`env_sanc_rubble_${seed}`, { radius: 0.55, subdivisions: 2, flat: true }, scene);
  const pos = mesh.getVerticesData(VertexBuffer.PositionKind);
  if (pos) {
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i];
      const y = pos[i + 1];
      const z = pos[i + 2];
      const n = Math.sin(x * 4.3 + seed) * Math.cos(z * 5.1 - seed) * 0.22;
      pos[i] = x * (1.1 + n);
      pos[i + 1] = (y < -0.1 ? -0.1 + (y + 0.1) * 0.25 : y) * 0.62;
      pos[i + 2] = z * (0.95 - n * 0.8);
    }
    mesh.updateVerticesData(VertexBuffer.PositionKind, pos);
    mesh.createNormals(false);
  }
  return mesh;
}

// ---------------------------------------------------------------------------
// Preset Builder
// ---------------------------------------------------------------------------

export function buildAncientSanctuaryPreset(ctx: EnvironmentPresetContext): EnvironmentPresetInstance {
  const { scene } = ctx;
  const kit = new EnvTracker(scene, ctx.rootNode);
  const high = ctx.quality === 'high';
  const rng = seededRand(8401);
  const cell = newCellSample();

  ensureShadowShaderRegistered();

  // ---------------------------------------------------------------------------
  // 1. Procedural PBR Maps (cracked weathered marble, fluted stone, aged bronze)
  // ---------------------------------------------------------------------------
  const heroSize = pbrTextureSize(ctx.quality, 'hero');
  const propSize = pbrTextureSize(ctx.quality, 'prop');

  // Plaza marble: contrasting polished veined marble patches (roughness 0.16..0.28) vs dusty matte crevices (0.86..0.96)
  const marblePlazaSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_sanctuary_plaza_marble',
      size: heroSize,
      bumpStrength: 3.1,
      sample(u, v, t): void {
        // Large ashlar flagstone slabs (4x4 per tile) with chipped joints
        const sx = u * 4.0;
        const sy = v * 4.0;
        const row = Math.floor(sy);
        const sxOff = sx + (row % 2) * 0.5;
        const fx = sxOff - Math.floor(sxOff);
        const fy = sy - row;
        const slabJitter = (tileFbm(u, v, 16, 2, 11) - 0.5) * 0.025;
        const edgeDist = Math.min(Math.min(fx, 1 - fx), Math.min(fy, 1 - fy)) + slabJitter;
        const joint = 1.0 - smoothstep(0.012, 0.044, edgeDist);
        const slabId = tileNoise(Math.floor(sxOff) / 4.0, row / 4.0, 4, 19);

        // Organic tectonic Voronoi cracks across slabs
        const warpU = u + (tileFbm(u, v, 4, 3, 29) - 0.5) * 0.07;
        const warpV = v + (tileFbm(u, v, 4, 3, 37) - 0.5) * 0.07;
        tileCellular(warpU, warpV, 5, 41, cell);
        const majorCrack = smoothstep(0.032, 0.0, cell.f2 - cell.f1) * smoothstep(0.28, 0.62, tileFbm(u, v, 3, 2, 47));
        tileCellular(warpU, warpV, 13, 53, cell);
        const fineCrack = smoothstep(0.026, 0.0, cell.f2 - cell.f1) * smoothstep(0.45, 0.72, tileFbm(u, v, 6, 2, 59));
        const crevice = clamp01(Math.max(joint, Math.max(majorCrack * 0.95, fineCrack * 0.65)));

        // Marble veining & subtle warm mineral bands
        const veinWarp = tileFbm(u, v, 4, 4, 71) * 3.8 + tileFbm(u, v, 12, 2, 79) * 0.9;
        const veinRaw = Math.abs(Math.sin((u * 3.0 + v * 2.0 + veinWarp) * Math.PI));
        const vein = Math.pow(1.0 - veinRaw, 4.5);

        // Dusty matte patches vs worn polished marble islands
        const dustField = tileFbm(u, v, 5, 4, 83);
        const dustPatch = smoothstep(0.48, 0.76, dustField + crevice * 0.45);
        const microGrain = tileNoise(u, v, 96, 89) * 0.5 + tileNoise(u, v, 192, 97) * 0.5;

        // Warm Pentelic ivory marble base
        const slabTone = 0.88 + slabId * 0.1;
        let r = (0.86 - vein * 0.24) * slabTone;
        let g = (0.83 - vein * 0.23) * slabTone;
        let b = (0.77 - vein * 0.20) * slabTone;

        // Dusty warm limestone/ochre silt settling in crevices & matte patches
        const dustR = 0.54 + microGrain * 0.08;
        const dustG = 0.50 + microGrain * 0.07;
        const dustB = 0.43 + microGrain * 0.06;
        r = lerp(r, dustR, dustPatch * 0.68);
        g = lerp(g, dustG, dustPatch * 0.68);
        b = lerp(b, dustB, dustPatch * 0.68);

        // Deep crack shadow darkening
        const crackDark = 1.0 - crevice * 0.48;
        t.r = r * crackDark;
        t.g = g * crackDark;
        t.b = b * crackDark;

        t.height = 0.78 - crevice * 0.58 - dustPatch * 0.08 + microGrain * 0.04;
        // High-contrast roughness: glossy polished marble patches (0.18..0.28) vs dusty matte crevices (0.86..0.96)
        t.roughness = clamp01(lerp(0.18 + vein * 0.1, 0.92 + microGrain * 0.05, Math.max(dustPatch * 0.88, crevice)));
        t.ao = clamp01(1.0 - crevice * 0.62 - dustPatch * 0.12);
      },
    })
  );
  marblePlazaSet.setTiling(1, 1);

  // Column / architectural carved limestone-marble (weathered flutes, subtle rain streaks, chipped grain)
  const columnMarbleSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_sanctuary_col_marble',
      size: propSize,
      bumpStrength: 2.5,
      sample(u, v, t): void {
        const macro = tileFbm(u, v, 4, 4, 107);
        const streak = tileFbm(u * 2.5, v * 0.6, 6, 3, 113);
        const fine = tileNoise(u, v, 128, 127);
        tileCellular(u, v, 9, 131, cell);
        const crack = smoothstep(0.025, 0.0, cell.f2 - cell.f1) * smoothstep(0.45, 0.7, macro);
        const vein = Math.pow(1.0 - Math.abs(Math.sin((u * 2.0 + v * 3.0 + macro * 3.2) * Math.PI)), 5.0);
        const stain = smoothstep(0.55, 0.85, streak) * 0.24;

        const base = 0.84 + (macro - 0.5) * 0.14 - stain - vein * 0.16;
        t.r = clamp01((base * 0.98 - crack * 0.22) * (0.96 + fine * 0.06));
        t.g = clamp01((base * 0.94 - crack * 0.22) * (0.96 + fine * 0.06));
        t.b = clamp01((base * 0.86 - crack * 0.20) * (0.96 + fine * 0.06));
        t.height = 0.72 + macro * 0.16 + fine * 0.08 - crack * 0.45;
        t.roughness = clamp01(0.58 + stain * 0.8 + crack * 0.3 + fine * 0.1);
        t.ao = clamp01(0.88 - crack * 0.5 - stain * 0.35);
      },
    })
  );
  columnMarbleSet.setTiling(2, 2);

  // Hammered aged bronze with verdigris patina in crevices
  const bronzeSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_sanctuary_bronze',
      size: propSize,
      bumpStrength: 2.0,
      sample(u, v, t): void {
        const hammer = tileFbm(u, v, 14, 3, 149);
        const patinaField = tileFbm(u, v, 6, 4, 157);
        const patina = smoothstep(0.56, 0.78, patinaField);
        const fine = tileNoise(u, v, 96, 163);
        const bR = 0.36 + hammer * 0.16;
        const bG = 0.26 + hammer * 0.12;
        const bB = 0.15 + hammer * 0.06;
        // Matte turquoise-green verdigris oxidation
        t.r = lerp(bR, 0.2, patina * 0.78);
        t.g = lerp(bG, 0.42, patina * 0.78);
        t.b = lerp(bB, 0.34, patina * 0.78);
        t.height = 0.55 + hammer * 0.3 + fine * 0.1;
        t.metallic = lerp(0.86, 0.14, patina);
        t.roughness = lerp(0.32 + fine * 0.1, 0.86, patina);
        t.ao = 0.76 + hammer * 0.24;
      },
    })
  );
  bronzeSet.setTiling(2, 2);

  // Outer ancient quarry / weathered stone ground surrounding the raised circular plaza
  const outerGroundSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_sanctuary_outer_stone',
      size: propSize,
      bumpStrength: 3.0,
      sample(u, v, t): void {
        const n = tileFbm(u, v, 6, 4, 173);
        const grit = tileNoise(u, v, 128, 179);
        const g = 0.38 + n * 0.18 + (grit - 0.5) * 0.08;
        t.r = g * 1.02;
        t.g = g * 0.96;
        t.b = g * 0.86;
        t.height = n * 0.7 + grit * 0.25;
        t.roughness = 0.88 + grit * 0.08;
        t.ao = 0.72 + n * 0.28;
      },
    })
  );
  outerGroundSet.setTiling(14, 14);

  // Soft stylized layered brazier flame card texture
  const flameTex = kit.texture(
    createCardTexture(scene, 'env_sanctuary_flame_tex', 128, 192, (c, w, h) => {
      const grad = c.createRadialGradient(w * 0.5, h * 0.76, 4, w * 0.5, h * 0.56, w * 0.46);
      grad.addColorStop(0.0, 'rgba(255, 250, 215, 0.98)');
      grad.addColorStop(0.28, 'rgba(255, 192, 72, 0.92)');
      grad.addColorStop(0.62, 'rgba(235, 92, 22, 0.52)');
      grad.addColorStop(1.0, 'rgba(180, 32, 0, 0.0)');
      c.fillStyle = grad;
      c.beginPath();
      c.moveTo(w * 0.5, h * 0.05);
      c.bezierCurveTo(w * 0.78, h * 0.34, w * 0.88, h * 0.72, w * 0.5, h * 0.96);
      c.bezierCurveTo(w * 0.12, h * 0.72, w * 0.22, h * 0.34, w * 0.5, h * 0.05);
      c.closePath();
      c.fill();

      // Secondary dancing flame tongues
      for (const [ox, topY, rx] of [
        [0.37, 0.22, 0.18],
        [0.64, 0.26, 0.17],
      ]) {
        const g2 = c.createRadialGradient(w * ox, h * 0.72, 2, w * ox, h * 0.52, w * rx);
        g2.addColorStop(0, 'rgba(255, 225, 130, 0.75)');
        g2.addColorStop(0.6, 'rgba(245, 110, 24, 0.35)');
        g2.addColorStop(1, 'rgba(200, 40, 0, 0)');
        c.fillStyle = g2;
        c.beginPath();
        c.moveTo(w * ox, h * topY);
        c.quadraticCurveTo(w * (ox + rx), h * 0.62, w * ox, h * 0.92);
        c.quadraticCurveTo(w * (ox - rx), h * 0.62, w * ox, h * topY);
        c.fill();
      }
    })
  );

  // Subtle inlaid circular plaza compass/border medallion overlay
  const inlayTex = kit.texture(
    createCardTexture(scene, 'env_sanctuary_inlay_tex', 512, 512, (c, w, h) => {
      const cx = w * 0.5;
      const cy = h * 0.5;
      c.strokeStyle = 'rgba(195, 168, 122, 0.36)';
      c.lineWidth = 3;
      for (const frac of [0.24, 0.265, 0.52, 0.545, 0.76, 0.82]) {
        c.beginPath();
        c.arc(cx, cy, w * 0.5 * frac, 0, Math.PI * 2);
        c.stroke();
      }
      // Subtle radial stone inlay spokes
      c.strokeStyle = 'rgba(165, 145, 110, 0.24)';
      c.lineWidth = 2;
      for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2;
        c.beginPath();
        c.moveTo(cx + Math.cos(a) * w * 0.132, cy + Math.sin(a) * h * 0.132);
        c.lineTo(cx + Math.cos(a) * w * 0.41, cy + Math.sin(a) * h * 0.41);
        c.stroke();
      }
    })
  );

  const particleTex = kit.texture(createSoftParticleTexture(scene, 'env_sanctuary_particle'));

  // ---------------------------------------------------------------------------
  // 2. Circular Weathered Marble Plaza (Y = 0) + Stepped Outer Dais + Surrounding Terrain
  // ---------------------------------------------------------------------------
  const plazaMat = kit.material(new PBRMaterial('env_sanctuary_plaza_mat', scene));
  applyPbrSet(plazaMat, marblePlazaSet, { bumpLevel: 0.95, environmentIntensity: 0.92 });
  plazaMat.clearCoat.isEnabled = false;

  const plaza = kit.mesh(
    MeshBuilder.CreateCylinder(
      'env_sanctuary_plaza',
      { diameter: PLAZA_RADIUS * 2, height: 0.24, tessellation: high ? 64 : 40 },
      scene
    ),
    { static: true, receiveShadows: true }
  );
  plaza.position.y = -0.12; // Top surface sits at exact Y = 0.000
  applyPlanarWorldUVs(plaza, 5.2);
  plaza.material = plazaMat;

  // Stepped perimeter stone apron outside the plaza
  const stepMat = kit.material(new PBRMaterial('env_sanctuary_step_mat', scene));
  applyPbrSet(stepMat, columnMarbleSet, { bumpLevel: 0.85, environmentIntensity: 0.72 });

  const outerStep = kit.mesh(
    MeshBuilder.CreateCylinder(
      'env_sanctuary_outer_step',
      { diameter: (PLAZA_RADIUS + 1.15) * 2, height: 0.22, tessellation: high ? 56 : 36 },
      scene
    ),
    { static: true, receiveShadows: true }
  );
  outerStep.position.y = -0.25;
  outerStep.material = stepMat;

  const outerGroundMat = kit.material(new PBRMaterial('env_sanctuary_outer_ground_mat', scene));
  applyPbrSet(outerGroundMat, outerGroundSet, { bumpLevel: 0.75, environmentIntensity: 0.55 });
  const outerGround = kit.mesh(
    MeshBuilder.CreateGround('env_sanctuary_outer_ground', { width: 64, height: 64, subdivisions: 2 }, scene),
    { static: true }
  );
  outerGround.position.y = -0.34;
  outerGround.material = outerGroundMat;

  // Subtle carved marble medallion ring overlay on the plaza floor (Y = 0.009)
  const inlayMesh = kit.mesh(
    MeshBuilder.CreateGround('env_sanctuary_plaza_inlay', { width: 21.6, height: 21.6, subdivisions: 1 }, scene),
    { static: true }
  );
  const inlayMat = kit.material(new StandardMaterial('env_sanctuary_inlay_mat', scene));
  inlayMat.disableLighting = true;
  inlayMat.diffuseColor = Color3.Black();
  inlayMat.emissiveTexture = inlayTex;
  inlayMat.opacityTexture = inlayTex;
  inlayMat.alpha = 0.45;
  inlayMesh.material = inlayMat;
  markFloorOverlay(inlayMesh, 0.009, inlayMat);

  // Analytical sweeping column & arch shadow overlay on the plaza (Y = 0.011)
  const shadowOverlay = kit.mesh(
    MeshBuilder.CreateGround('env_sanctuary_shadow_overlay', { width: PLAZA_RADIUS * 2, height: PLAZA_RADIUS * 2, subdivisions: 1 }, scene),
    { static: true }
  );
  const shadowMat = kit.material(
    new ShaderMaterial(
      'env_sanctuary_shadow_mat',
      scene,
      { vertex: SHADOW_SHADER_NAME, fragment: SHADOW_SHADER_NAME },
      {
        attributes: ['position'],
        uniforms: ['world', 'worldViewProjection', 'uSkyDir', 'uShadowColor', 'uShadowAlpha', 'uAoAlpha'],
        needAlphaBlending: true,
      }
    )
  );
  shadowMat.backFaceCulling = true;
  shadowMat.disableDepthWrite = true;
  shadowMat.alphaMode = Constants.ALPHA_COMBINE;
  shadowOverlay.material = shadowMat;
  markFloorOverlay(shadowOverlay, 0.011, shadowMat);

  // ---------------------------------------------------------------------------
  // 3. Fluted Marble Columns, Intact Classical Arches & Fallen Ruin Debris (ThinInstances)
  // ---------------------------------------------------------------------------
  const colMat = kit.material(new PBRMaterial('env_sanctuary_col_mat', scene));
  applyPbrSet(colMat, columnMarbleSet, { bumpLevel: 0.9, environmentIntensity: 0.78 });

  const plinthMaster = kit.mesh(buildColumnPlinthMaster(scene, high), { static: true });
  plinthMaster.material = colMat;

  const intactColMaster = kit.mesh(buildIntactColumnMaster(scene, high), { static: true });
  intactColMaster.material = colMat;

  // Broken shaft master normalized to shaft height = 1.0 (scaled per broken column height)
  const brokenColMaster = kit.mesh(
    buildFlutedShaft(scene, 'env_sanctuary_col_broken_master', COL_SHAFT_R, 1.0, 16, true, high),
    { static: true }
  );
  brokenColMaster.material = colMat;

  const baySpan = SANCTUARY_LAYOUT.arches[0]?.span ?? 3.43;
  const archMaster = kit.mesh(buildArchBayMaster(scene, baySpan, high), { static: true });
  archMaster.material = colMat;

  const plinthSpecs: ThinInstanceSpec[] = [];
  const intactSpecs: ThinInstanceSpec[] = [];
  const brokenSpecs: ThinInstanceSpec[] = [];

  for (const c of SANCTUARY_LAYOUT.columns) {
    const yaw = -c.angle + Math.PI * 0.5;
    plinthSpecs.push({ matrix: composeInstance(1, yaw, 0, 0, new Vector3(c.x, 0, c.z)) });
    if (c.intact) {
      intactSpecs.push({ matrix: composeInstance(1, yaw, 0, 0, new Vector3(c.x, 0, c.z)) });
    } else {
      const shaftH = Math.max(0.8, c.height - PLINTH_H);
      brokenSpecs.push({
        matrix: composeInstance(
          new Vector3(1, shaftH, 1),
          yaw + c.index * 0.9,
          0,
          0,
          new Vector3(c.x, PLINTH_H, c.z)
        ),
      });
    }
  }
  setThinInstances(plinthMaster, plinthSpecs, false);
  setThinInstances(intactColMaster, intactSpecs, false);
  setThinInstances(brokenColMaster, brokenSpecs, false);

  const archSpecs: ThinInstanceSpec[] = SANCTUARY_LAYOUT.arches.map((a) => ({
    matrix: composeInstance(1, a.yaw, 0, 0, new Vector3(a.midX, COL_FULL_H, a.midZ)),
  }));
  setThinInstances(archMaster, archSpecs, false);

  // Fallen fluted column drums & broken marble rubble resting outside the clear arena (r = 7.6..17.5m)
  const fallenDrumMaster = kit.mesh(
    buildFlutedShaft(scene, 'env_sanctuary_fallen_drum_master', COL_SHAFT_R * 0.96, 1.55, 16, true, false),
    { static: true }
  );
  fallenDrumMaster.material = colMat;
  const drumSpecs: ThinInstanceSpec[] = [
    { matrix: composeInstance(new Vector3(1, 0.95, 1), 0.7, Math.PI * 0.5, 0.08, new Vector3(7.9, 0.36, 4.9)) },
    { matrix: composeInstance(new Vector3(1, 1.15, 1), 2.1, Math.PI * 0.5, -0.06, new Vector3(-7.6, 0.36, 5.6)) },
    { matrix: composeInstance(new Vector3(1, 0.85, 1), -0.8, Math.PI * 0.5, 0.05, new Vector3(-9.4, 0.36, -3.2)) },
    { matrix: composeInstance(new Vector3(1, 1.1, 1), 1.4, Math.PI * 0.5, -0.04, new Vector3(10.2, 0.34, -4.6)) },
    { matrix: composeInstance(new Vector3(0.92, 0.78, 0.92), 2.8, Math.PI * 0.5, 0.05, new Vector3(-3.6, 0.24, 12.1)) },
    { matrix: composeInstance(new Vector3(0.95, 1.0, 0.95), -1.7, Math.PI * 0.5, -0.05, new Vector3(5.8, 0.24, 11.4)) },
  ];
  setThinInstances(fallenDrumMaster, drumSpecs, false);

  const rubbleMaster = kit.mesh(buildRubbleMaster(scene, 71), { static: true });
  rubbleMaster.material = colMat;
  const rubbleSpecs: ThinInstanceSpec[] = [];
  const rubbleCount = high ? 34 : 18;
  for (let i = 0; i < rubbleCount; i++) {
    const a = rng() * Math.PI * 2;
    const r = 7.7 + rng() * 9.5;
    const y = r < PLAZA_RADIUS - 0.3 ? 0.02 : -0.26;
    const s = 0.28 + rng() * 0.65;
    rubbleSpecs.push({
      matrix: composeInstance(
        new Vector3(s * (0.9 + rng() * 0.5), s * (0.6 + rng() * 0.5), s * (0.9 + rng() * 0.5)),
        rng() * Math.PI * 2,
        (rng() - 0.5) * 0.3,
        (rng() - 0.5) * 0.3,
        new Vector3(Math.cos(a) * r, y, Math.sin(a) * r)
      ),
    });
  }
  setThinInstances(rubbleMaster, rubbleSpecs, false);

  // Outer distant broken sanctuary monoliths / ruined wall silhouettes (r = 17.5..24.5m, inside maxZ = 35)
  const monolithMaster = kit.mesh(
    MeshBuilder.CreateBox('env_sanctuary_outer_monolith', { width: 1.4, height: 1.0, depth: 0.9 }, scene),
    { static: true }
  );
  monolithMaster.bakeTransformIntoVertices(Matrix.Translation(0, 0.5, 0));
  monolithMaster.material = stepMat;
  const monolithSpecs: ThinInstanceSpec[] = [];
  for (let i = 0; i < 14; i++) {
    const a = (i / 14) * Math.PI * 2 + (rng() - 0.5) * 0.16;
    const r = 18.0 + rng() * 6.5;
    const h = 2.4 + rng() * 5.2;
    const w = 0.7 + rng() * 1.4;
    monolithSpecs.push({
      matrix: composeInstance(
        new Vector3(w, h, 0.7 + rng() * 0.6),
        -a + Math.PI * 0.5,
        (rng() - 0.5) * 0.06,
        (rng() - 0.5) * 0.06,
        new Vector3(Math.cos(a) * r, -0.34, Math.sin(a) * r)
      ),
    });
  }
  setThinInstances(monolithMaster, monolithSpecs, false);

  // ---------------------------------------------------------------------------
  // 4. Perimeter Bronze Braziers + Flickering Flames (GlowLayer) + Warm Night Spill
  // ---------------------------------------------------------------------------
  const bronzeMat = kit.material(new PBRMaterial('env_sanctuary_bronze_mat', scene));
  applyPbrSet(bronzeMat, bronzeSet, { bumpLevel: 0.8, environmentIntensity: 1.05 });

  const brazierMaster = kit.mesh(buildBrazierMaster(scene, high), { static: true });
  brazierMaster.material = bronzeMat;

  const emberMaster = kit.mesh(
    MeshBuilder.CreateCylinder('env_sanctuary_ember_bed', { diameter: 0.84, height: 0.08, tessellation: 14 }, scene),
    { static: true }
  );
  const emberMat = kit.material(new StandardMaterial('env_sanctuary_ember_mat', scene));
  emberMat.disableLighting = true;
  emberMat.diffuseColor = Color3.Black();
  emberMat.emissiveColor = new Color3(0.18, 0.06, 0.02);
  emberMaster.material = emberMat;
  ctx.glow.include(emberMaster);

  const flameMaster = kit.mesh(buildFlameCardMaster(scene), { static: true });
  const flameMat = kit.material(new StandardMaterial('env_sanctuary_flame_mat', scene));
  flameMat.disableLighting = true;
  flameMat.diffuseColor = Color3.Black();
  flameMat.emissiveTexture = flameTex;
  flameMat.opacityTexture = flameTex;
  flameMat.alphaMode = Constants.ALPHA_ADD;
  flameMat.backFaceCulling = false;
  flameMat.disableDepthWrite = true;
  flameMaster.material = flameMat;
  ctx.glow.include(flameMaster);

  const brazierSpecs: ThinInstanceSpec[] = [];
  const emberSpecs: ThinInstanceSpec[] = [];
  const flameSpecs: ThinInstanceSpec[] = [];
  SANCTUARY_LAYOUT.braziers.forEach((b, i) => {
    brazierSpecs.push({ matrix: composeInstance(1, -b.angle, 0, 0, new Vector3(b.x, 0, b.z)) });
    emberSpecs.push({ matrix: composeInstance(1, i * 0.7, 0, 0, new Vector3(b.x, 1.14, b.z)) });
    flameSpecs.push({ matrix: composeInstance(1, i * 1.1, 0, 0, new Vector3(b.x, 1.15, b.z)) });
  });
  setThinInstances(brazierMaster, brazierSpecs, false);
  setThinInstances(emberMaster, emberSpecs, false);
  setThinInstances(flameMaster, flameSpecs, false);

  // Warm local brazier light spill on the marble plaza & columns (High only; NEVER affects the central character)
  const brazierSpillLights: PointLight[] = [];
  if (high) {
    const spillTargets = [plaza, outerStep, plinthMaster, intactColMaster, brokenColMaster, archMaster, brazierMaster];
    const spillIndices = [1, 5]; // Opposite flanking braziers for balanced architectural firelight
    spillIndices.forEach((bi, idx) => {
      const b = SANCTUARY_LAYOUT.braziers[bi];
      const l = kit.light(new PointLight(`env_sanctuary_brazier_spill_${idx}`, new Vector3(b.x, 1.85, b.z), scene));
      l.diffuse = new Color3(1.0, 0.56, 0.22);
      l.specular = new Color3(1.0, 0.65, 0.3);
      l.range = 12.5;
      l.intensity = 0;
      l.includedOnlyMeshes = spillTargets;
      brazierSpillLights.push(l);
    });
  }

  // ---------------------------------------------------------------------------
  // 5. Particles: Night Rising Brazier Embers + Subtle Daytime Marble Dust Motes
  // ---------------------------------------------------------------------------
  const embers = kit.particles(createEnvParticles('env_sanctuary_embers', high ? 160 : 80, scene, ctx.quality));
  embers.particleTexture = particleTex;
  embers.emitter = new Vector3(0, 1.25, 0);
  // Ring emission across the perimeter brazier band (r ~ 6.4..7.2m)
  embers.createCylinderEmitter(BRAZIER_RING_R, 0.35, 0.08, 0);
  embers.color1 = new Color4(1.0, 0.72, 0.24, 0.95);
  embers.color2 = new Color4(1.0, 0.38, 0.1, 0.85);
  embers.colorDead = new Color4(0.85, 0.2, 0.04, 0.0);
  embers.minSize = 0.025;
  embers.maxSize = 0.068;
  embers.minLifeTime = 2.4;
  embers.maxLifeTime = 5.2;
  embers.direction1 = new Vector3(-0.35, 0.85, -0.35);
  embers.direction2 = new Vector3(0.35, 1.75, 0.35);
  embers.minEmitPower = 0.35;
  embers.maxEmitPower = 0.85;
  embers.gravity = new Vector3(0.06, 0.15, -0.04);
  embers.blendMode = ParticleSystem.BLENDMODE_ADD;
  embers.emitRate = 0;
  embers.start();

  const dust = kit.particles(createEnvParticles('env_sanctuary_dust', high ? 90 : 45, scene, ctx.quality));
  dust.particleTexture = particleTex;
  dust.emitter = new Vector3(0, 2.6, 0);
  dust.minEmitBox = new Vector3(-7.5, -1.8, -7.5);
  dust.maxEmitBox = new Vector3(7.5, 2.8, 7.5);
  dust.color1 = new Color4(1.0, 0.95, 0.82, 0.22);
  dust.color2 = new Color4(0.95, 0.88, 0.74, 0.14);
  dust.colorDead = new Color4(0.95, 0.9, 0.8, 0.0);
  dust.minSize = 0.015;
  dust.maxSize = 0.036;
  dust.minLifeTime = 4.5;
  dust.maxLifeTime = 8.0;
  dust.direction1 = new Vector3(-0.14, -0.05, -0.14);
  dust.direction2 = new Vector3(0.18, 0.1, 0.16);
  dust.minEmitPower = 0.06;
  dust.maxEmitPower = 0.18;
  dust.blendMode = ParticleSystem.BLENDMODE_ADD;
  dust.emitRate = 0;
  dust.start();

  kit.freezeStatics();

  const white = new Color3(1, 1, 1);
  const dayShadowCol = new Color3(0.07, 0.08, 0.13);
  const goldenShadowCol = new Color3(0.11, 0.07, 0.14);
  const nightShadowCol = new Color3(0.02, 0.035, 0.08);
  const skyDirVec = new Vector3();

  return {
    id: 'ancient_sanctuary',
    update(
      _dt: number,
      elapsedSec: number,
      lighting: TimeOfDayLighting,
      quality: EnvironmentQualityMode,
      dim: number
    ): void {
      const q = quality === 'high' ? 1 : 0.5;
      const xray = dim < 0.72 ? 0 : 1;

      // 1. Sweeping analytical column & arch shadows across 0-24h
      // keyLightDirection points from sky -> ground; negate to point toward active celestial source (sun or moon)
      skyDirVec.copyFrom(lighting.keyLightDirection).scaleInPlace(-1).normalize();
      shadowMat.setVector3('uSkyDir', skyDirVec);

      // Smooth fade at sun/moon handoff so shadows never pop harshly
      const celestialVis = Math.max(smoothstep(0.02, 0.18, lighting.sunDirection.y), lighting.nightFactor * 0.9);
      let shCol = Color3.Lerp(dayShadowCol, nightShadowCol, lighting.nightFactor);
      shCol = Color3.Lerp(shCol, goldenShadowCol, lighting.goldenFactor * 0.65);
      shadowMat.setColor3('uShadowColor', shCol);
      const shadowStrength = lerp(0.56, 0.44, lighting.nightFactor) * (1.0 + lighting.goldenFactor * 0.18);
      shadowMat.setFloat('uShadowAlpha', clamp01(shadowStrength * celestialVis) * dim);
      shadowMat.setFloat('uAoAlpha', 0.68 * dim);

      // 2. Perimeter bronze braziers ignite at dusk/night against silver moonlight (17:30-06:30)
      const fireOn = hourWindow(lighting.hour, 17.5, 6.5, 1.2);
      const flickerA =
        0.88 + 0.08 * Math.sin(elapsedSec * 11.3) + 0.06 * Math.sin(elapsedSec * 19.7 + 1.2) * Math.cos(elapsedSec * 6.4);
      const flickerB =
        0.90 + 0.07 * Math.sin(elapsedSec * 9.8 + 2.4) + 0.05 * Math.cos(elapsedSec * 17.1);

      const emberK = (0.08 + fireOn * 1.45 * flickerA) * dim;
      emberMat.emissiveColor = new Color3(1.0 * emberK, 0.36 * emberK, 0.08 * emberK);

      const flameGain = fireOn * flickerA * dim;
      flameMaster.setEnabled(flameGain > 0.01);
      flameMaster.visibility = clamp01(flameGain * 1.15);
      flameTex.level = 0.85 + fireOn * 0.9 * flickerA;
      setGlowTint(flameMat, new Color3(1.15 * flameGain, 0.56 * flameGain, 0.16 * flameGain));

      // Subtle animated flame height flutter via texture vOffset
      flameTex.vOffset = Math.sin(elapsedSec * 8.4) * 0.025;

      brazierSpillLights.forEach((l, i) => {
        l.intensity = fireOn * 2.15 * (i === 0 ? flickerA : flickerB) * dim;
      });

      ctx.glow.setIntensity(fireOn * 0.88 * dim);

      // 3. Particles: rising embers at night, subtle dust motes by day
      embers.emitRate = Math.round(28 * fireOn * q * xray);
      const sunUp = smoothstep(0.06, 0.4, lighting.sunDirection.y) * lighting.dayFactor;
      dust.emitRate = Math.round(12 * sunUp * q * xray);

      // 4. X-Ray dimming & surface reflections
      const c = scaledColor(white, dim);
      plazaMat.albedoColor = c;
      colMat.albedoColor = c;
      stepMat.albedoColor = c;
      outerGroundMat.albedoColor = c;
      bronzeMat.albedoColor = c;
      inlayMat.alpha = 0.42 * dim;

      plazaMat.environmentIntensity = lerp(0.95, 0.62, lighting.nightFactor) * dim;
      bronzeMat.environmentIntensity = lerp(1.05, 0.85, lighting.nightFactor) * dim;
    },
    setQuality(_quality: EnvironmentQualityMode): void {
      // Particle rates adapt live in update(); hero textures & mesh tessellation update on preset rebuild
    },
    dispose(): void {
      kit.disposeAll();
    },
  };
}
