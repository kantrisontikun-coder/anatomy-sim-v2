import {
  AbstractMesh,
  Color3,
  Color4,
  Mesh,
  MeshBuilder,
  ParticleSystem,
  PBRMaterial,
  PointLight,
  StandardMaterial,
  Vector3,
} from '@babylonjs/core';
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
import {
  applyPbrSet,
  canvasContext,
  clamp01,
  createCanvasTexture,
  createCardTexture,
  createProceduralPbr,
  hash2,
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
 * Warm Vermilion Sakura Shrine Courtyard (`sakura_shrine`).
 * - Y = 0 procedural granite flagstone courtyard (recessed mortar bump + per-stone roughness variation);
 *   unobstructed central arena r >= 6.0 m.
 * - Iconic curved-beam vermilion Myojin Torii gates (ThinInstances), carved stone Toro lanterns (ThinInstances),
 *   wooden Shinto shrine silhouette (Haiden) with sweeping curved tile roof in back (-Z, inside camera maxZ = 35 m),
 *   and gnarled cherry blossom trees with layered pink blossom clusters (ThinInstances).
 * - Auto-lights warm amber Toro lantern cores & shrine shoji screens during 18:00-06:00 (shared GlowLayer) +
 *   gentle drifting sakura petal particles (GPUParticleSystem with CPU fallback).
 */

const COURTYARD_SIZE = 54; // spans ±27 m (compact within orbit camera maxZ = 35 m)
const SHRINE_Z = -19.2; // back wooden Haiden shrine centered behind primary Torii

const BLOSSOM_TINTS: readonly Color3[] = [
  new Color3(1.0, 0.88, 0.93), // blush sakura
  new Color3(1.0, 0.80, 0.88), // classic sakura pink
  new Color3(1.0, 0.95, 0.97), // pale ivory-blush
  new Color3(0.96, 0.72, 0.84), // deep cherry rose
  new Color3(1.0, 0.86, 0.90), // warm petal pink
];

function pickBlossomTint(rng: () => number): Color3 {
  const b = BLOSSOM_TINTS[Math.floor(rng() * BLOSSOM_TINTS.length) % BLOSSOM_TINTS.length];
  const j = 0.93 + rng() * 0.14;
  return new Color3(Math.min(1.08, b.r * j), Math.min(1.04, b.g * j), Math.min(1.06, b.b * j));
}

/** Builds a curved segmented beam along X (symmetric upward sweep at both eaves for Myojin Torii). */
function buildCurvedBeam(
  scene: EnvironmentPresetContext['scene'],
  name: string,
  halfLen: number,
  baseY: number,
  upCurve: number,
  radius: number,
  segments = 16
): Mesh {
  const path: Vector3[] = [];
  for (let i = 0; i <= segments; i++) {
    const t = (i / segments) * 2 - 1; // -1 .. +1
    const x = t * halfLen;
    const y = baseY + upCurve * Math.pow(Math.abs(t), 2.35);
    path.push(new Vector3(x, y, 0));
  }
  return MeshBuilder.CreateTube(name, { path, radius, tessellation: 6, cap: Mesh.CAP_ALL }, scene);
}

/** Builds the two-part Myojin Torii master meshes (vermilion woodwork + dark stone bases & black kasagi cap). */
function buildToriiMasters(scene: EnvironmentPresetContext['scene']): { vermilion: Mesh; darkTrim: Mesh } {
  const vermParts: Mesh[] = [];
  const darkParts: Mesh[] = [];

  const halfW = 2.95; // clear inner width ~5.3 m
  const pillarH = 5.45;
  const cant = 0.045; // classic subtle inward lean of Torii pillars

  // Two inward-canting cylindrical pillars + stone base sleeves (nemaki / kamebara)
  for (const side of [-1, 1]) {
    const pillar = MeshBuilder.CreateCylinder(
      `env_sakura_torii_p_${side}`,
      { diameterTop: 0.44, diameterBottom: 0.54, height: pillarH, tessellation: 12 },
      scene
    );
    pillar.position.set(side * (halfW - 0.1), pillarH * 0.5 + 0.35, 0);
    pillar.rotation.z = side * cant;
    vermParts.push(pillar);

    // Black collar ring (daiwa) at pillar top
    const daiwa = MeshBuilder.CreateCylinder(
      `env_sakura_torii_daiwa_${side}`,
      { diameter: 0.56, height: 0.16, tessellation: 12 },
      scene
    );
    daiwa.position.set(side * (halfW - 0.22), pillarH + 0.15, 0);
    darkParts.push(daiwa);

    // Dark stone pedestal base (kamebara) grounded at Y = 0
    const base = MeshBuilder.CreateCylinder(
      `env_sakura_torii_base_${side}`,
      { diameterTop: 0.66, diameterBottom: 0.88, height: 0.62, tessellation: 10 },
      scene
    );
    base.position.set(side * halfW, 0.31, 0);
    darkParts.push(base);
  }

  // Lower tie beam (nuki) extending past both pillars + black end wedges (kusabi)
  const nuki = MeshBuilder.CreateBox(
    'env_sakura_torii_nuki',
    { width: halfW * 2 + 1.85, height: 0.34, depth: 0.24 },
    scene
  );
  nuki.position.set(0, 4.45, 0);
  vermParts.push(nuki);

  for (const side of [-1, 1]) {
    const wedge = MeshBuilder.CreateBox(
      `env_sakura_torii_kusabi_${side}`,
      { width: 0.42, height: 0.42, depth: 0.3 },
      scene
    );
    wedge.position.set(side * (halfW - 0.18), 4.45, 0);
    darkParts.push(wedge);
  }

  // Central strut (gakuzuka) + ornamental nameplate plaque (hengaku)
  const strut = MeshBuilder.CreateBox('env_sakura_torii_strut', { width: 0.32, height: 1.12, depth: 0.24 }, scene);
  strut.position.set(0, 5.05, 0);
  vermParts.push(strut);

  const plaque = MeshBuilder.CreateBox('env_sakura_torii_plaque', { width: 0.64, height: 0.86, depth: 0.12 }, scene);
  plaque.position.set(0, 5.02, 0.14);
  darkParts.push(plaque);

  // Curved vermilion under-lintel (shimaki)
  const shimaki = buildCurvedBeam(scene, 'env_sakura_torii_shimaki', halfW + 1.45, 5.66, 0.56, 0.22, 16);
  shimaki.scaling.set(1, 0.88, 1.35);
  vermParts.push(shimaki);

  // Iconic sweeping black upper cap beam (kasagi) curving gracefully upward at both tips
  const kasagi = buildCurvedBeam(scene, 'env_sakura_torii_kasagi', halfW + 1.65, 5.94, 0.66, 0.21, 16);
  kasagi.scaling.set(1, 0.82, 1.65);
  darkParts.push(kasagi);

  for (const p of vermParts) p.bakeCurrentTransformIntoVertices();
  for (const p of darkParts) p.bakeCurrentTransformIntoVertices();

  const vermilion = Mesh.MergeMeshes(vermParts, true, true) ?? vermParts[0];
  vermilion.name = 'env_sakura_torii_vermilion';
  const darkTrim = Mesh.MergeMeshes(darkParts, true, true) ?? darkParts[0];
  darkTrim.name = 'env_sakura_torii_dark';
  return { vermilion, darkTrim };
}

/** Builds a carved granite Japanese Toro stone lantern master (base at Y = 0, height ~2.3 m) + glowing fire-box core. */
function buildToroLanternMasters(scene: EnvironmentPresetContext['scene']): { stone: Mesh; core: Mesh } {
  const parts: Mesh[] = [];

  // Lathe pedestal: hexagonal base (kiso) + waisted shaft (sao) + lotus platform (chudai)
  const pedShape: Vector3[] = [
    new Vector3(0.42, 0.0, 0),
    new Vector3(0.40, 0.16, 0),
    new Vector3(0.32, 0.28, 0),
    new Vector3(0.20, 0.36, 0),
    new Vector3(0.16, 0.50, 0),
    new Vector3(0.15, 1.10, 0),
    new Vector3(0.19, 1.22, 0),
    new Vector3(0.36, 1.32, 0),
    new Vector3(0.38, 1.42, 0),
    new Vector3(0.28, 1.44, 0),
  ];
  const pedestal = MeshBuilder.CreateLathe('env_sakura_toro_ped', { shape: pedShape, tessellation: 6 }, scene);
  parts.push(pedestal);

  // 4 corner mullions framing the open fire-box (hibukuro)
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + Math.PI * 0.25;
    const post = MeshBuilder.CreateBox(`env_sakura_toro_post_${i}`, { width: 0.075, height: 0.42, depth: 0.075 }, scene);
    post.position.set(Math.cos(a) * 0.22, 1.65, Math.sin(a) * 0.22);
    parts.push(post);
  }

  // Sweeping hexagonal pagoda umbrella cap (kasa) + lotus bud finial (hoju)
  const capShape: Vector3[] = [
    new Vector3(0.26, 1.84, 0),
    new Vector3(0.56, 1.88, 0),
    new Vector3(0.58, 1.94, 0),
    new Vector3(0.42, 2.02, 0),
    new Vector3(0.22, 2.14, 0),
    new Vector3(0.10, 2.22, 0),
    new Vector3(0.13, 2.28, 0),
    new Vector3(0.08, 2.38, 0),
    new Vector3(0.001, 2.46, 0),
  ];
  const cap = MeshBuilder.CreateLathe('env_sakura_toro_cap', { shape: capShape, tessellation: 6 }, scene);
  parts.push(cap);

  for (const p of parts) p.bakeCurrentTransformIntoVertices();
  const stone = Mesh.MergeMeshes(parts, true, true) ?? parts[0];
  stone.name = 'env_sakura_toro_stone';

  // Inner glowing amber paper/flame core (positioned at y = 1.65 inside the hibukuro lattice)
  const core = MeshBuilder.CreateCylinder(
    'env_sakura_toro_core',
    { diameter: 0.26, height: 0.34, tessellation: 6 },
    scene
  );
  core.position.y = 1.65;
  core.bakeCurrentTransformIntoVertices();
  return { stone, core };
}

interface BranchTip {
  readonly pos: Vector3;
  readonly radius: number;
}

/** Builds a gnarled cherry blossom tree trunk + spreading branches and returns tip anchor points for blossom clusters. */
function buildGnarledSakuraTreeMaster(
  scene: EnvironmentPresetContext['scene'],
  name: string,
  seed: number,
  high: boolean
): { trunk: Mesh; tips: BranchTip[] } {
  const rng = seededRand(seed);
  const parts: Mesh[] = [];
  const tips: BranchTip[] = [];
  const tess = high ? 8 : 6;

  // Main gnarled twisted trunk rising from Y = -0.15 to ~3.4 m
  const leanX = (rng() - 0.5) * 0.85;
  const leanZ = (rng() - 0.5) * 0.85;
  const trunkPts: Vector3[] = [
    new Vector3(0, -0.15, 0),
    new Vector3(leanX * 0.25, 0.8, leanZ * 0.25),
    new Vector3(leanX * 0.72 + (rng() - 0.5) * 0.3, 1.85, leanZ * 0.65 + (rng() - 0.5) * 0.3),
    new Vector3(leanX, 3.05, leanZ),
  ];
  const trunkRadii = [0.46, 0.34, 0.27, 0.22];
  parts.push(
    MeshBuilder.CreateTube(
      `${name}_trunk`,
      { path: trunkPts, radiusFunction: (i) => trunkRadii[i] ?? 0.2, tessellation: tess, cap: Mesh.CAP_END },
      scene
    )
  );

  // Flared surface roots at base
  for (let r = 0; r < 4; r++) {
    const ra = (r / 4) * Math.PI * 2 + rng() * 0.5;
    const rootPts = [
      new Vector3(Math.cos(ra) * 0.15, 0.42, Math.sin(ra) * 0.15),
      new Vector3(Math.cos(ra) * 0.55, 0.12, Math.sin(ra) * 0.55),
      new Vector3(Math.cos(ra) * 0.92, -0.08, Math.sin(ra) * 0.92),
    ];
    parts.push(
      MeshBuilder.CreateTube(
        `${name}_root_${r}`,
        { path: rootPts, radiusFunction: (i) => 0.17 * (1 - i * 0.35), tessellation: 5 },
        scene
      )
    );
  }

  // 5 spreading primary gnarled limbs + secondary twigs
  const crownBase = trunkPts[trunkPts.length - 1];
  const boughCount = 5;
  for (let b = 0; b < boughCount; b++) {
    const ba = (b / boughCount) * Math.PI * 2 + (rng() - 0.5) * 0.42;
    const reach = 2.6 + rng() * 1.45;
    const rise = 1.65 + rng() * 1.4;
    const twist = (rng() - 0.5) * 0.55;
    const p1 = crownBase.add(new Vector3(Math.cos(ba) * reach * 0.38, rise * 0.52, Math.sin(ba) * reach * 0.38));
    const p2 = crownBase.add(
      new Vector3(Math.cos(ba + twist * 0.4) * reach * 0.74, rise * 0.88, Math.sin(ba + twist * 0.4) * reach * 0.74)
    );
    const p3 = crownBase.add(
      new Vector3(Math.cos(ba + twist) * reach, rise * (0.92 + rng() * 0.25), Math.sin(ba + twist) * reach)
    );
    const bPts = [crownBase.add(new Vector3(0, -0.25, 0)), p1, p2, p3];
    const bRad = [0.18, 0.13, 0.085, 0.045];
    parts.push(
      MeshBuilder.CreateTube(
        `${name}_bough_${b}`,
        { path: bPts, radiusFunction: (i) => bRad[i] ?? 0.05, tessellation: 5, cap: Mesh.CAP_END },
        scene
      )
    );

    tips.push({ pos: p2.add(new Vector3(0, 0.35, 0)), radius: 1.9 + rng() * 0.55 });
    tips.push({ pos: p3.add(new Vector3(0, 0.15, 0)), radius: 1.7 + rng() * 0.65 });

    // Secondary fork off each primary bough
    const subA = ba + (b % 2 === 0 ? 0.58 : -0.58);
    const subReach = 1.35 + rng() * 0.8;
    const sp1 = p1.add(new Vector3(Math.cos(subA) * subReach * 0.55, 0.55 + rng() * 0.45, Math.sin(subA) * subReach * 0.55));
    const sp2 = p1.add(new Vector3(Math.cos(subA) * subReach, 0.85 + rng() * 0.65, Math.sin(subA) * subReach));
    parts.push(
      MeshBuilder.CreateTube(
        `${name}_sub_${b}`,
        { path: [p1, sp1, sp2], radiusFunction: (i) => 0.085 * (1 - i * 0.3), tessellation: 4, cap: Mesh.CAP_END },
        scene
      )
    );
    tips.push({ pos: sp2.add(new Vector3(0, 0.2, 0)), radius: 1.55 + rng() * 0.55 });
  }

  // Upper crown apex cluster
  tips.push({ pos: crownBase.add(new Vector3(0, 2.3, 0)), radius: 2.35 });

  for (const p of parts) p.bakeCurrentTransformIntoVertices();
  const trunk = Mesh.MergeMeshes(parts, true, true) ?? parts[0];
  trunk.name = name;
  return { trunk, tips };
}

/** Crossed volumetric card cluster master for layered cherry blossom clouds. */
function buildBlossomClusterMaster(scene: EnvironmentPresetContext['scene']): Mesh {
  const a = MeshBuilder.CreatePlane('env_sakura_blos_a', { width: 1.25, height: 1.05 }, scene);
  const b = MeshBuilder.CreatePlane('env_sakura_blos_b', { width: 1.25, height: 1.05 }, scene);
  const c = MeshBuilder.CreatePlane('env_sakura_blos_c', { width: 1.35, height: 1.35 }, scene);
  const d = MeshBuilder.CreatePlane('env_sakura_blos_d', { width: 1.1, height: 0.95 }, scene);
  b.rotation.y = Math.PI * 0.5;
  c.rotation.x = Math.PI * 0.5 - 0.18;
  c.position.y = 0.15;
  d.rotation.y = Math.PI * 0.25;
  d.rotation.x = 0.32;
  d.position.y = -0.1;
  for (const m of [a, b, c, d]) m.bakeCurrentTransformIntoVertices();
  const merged = Mesh.MergeMeshes([a, b, c, d], true, true) ?? a;
  merged.name = 'env_sakura_blossom_cluster';
  return merged;
}

/** Paints a lush 5-petal pink cherry blossom cluster card texture onto an alpha 2D canvas. */
function paintBlossomClusterCard(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const rng = seededRand(6107);
  const cx = w * 0.5;
  const cy = h * 0.5;

  // Delicate dark cherry twigs behind the blossoms
  ctx.strokeStyle = 'rgba(62, 36, 42, 0.72)';
  ctx.lineCap = 'round';
  for (let t = 0; t < 7; t++) {
    const a = (t / 7) * Math.PI * 2 + rng() * 0.5;
    ctx.lineWidth = 3 + rng() * 3;
    ctx.beginPath();
    ctx.moveTo(cx + (rng() - 0.5) * w * 0.12, cy + (rng() - 0.5) * h * 0.12);
    ctx.quadraticCurveTo(
      cx + Math.cos(a + 0.2) * w * 0.22,
      cy + Math.sin(a + 0.2) * h * 0.22,
      cx + Math.cos(a) * w * 0.38,
      cy + Math.sin(a) * h * 0.38
    );
    ctx.stroke();
  }

  const drawFlower = (fx: number, fy: number, rad: number, rot: number, paletteIdx: number): void => {
    const fills = ['#ffdbe8', '#f9a8c6', '#fff2f7', '#f48fb4', '#ffc7dc'];
    const fill = fills[paletteIdx % fills.length];
    ctx.save();
    ctx.translate(fx, fy);
    ctx.rotate(rot);
    for (let p = 0; p < 5; p++) {
      ctx.save();
      ctx.rotate((p / 5) * Math.PI * 2);
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.bezierCurveTo(-rad * 0.45, -rad * 0.38, -rad * 0.42, -rad * 0.96, -rad * 0.08, -rad);
      ctx.lineTo(0, -rad * 0.82); // sakura petal tip notch
      ctx.lineTo(rad * 0.08, -rad);
      ctx.bezierCurveTo(rad * 0.42, -rad * 0.96, rad * 0.45, -rad * 0.38, 0, 0);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.restore();
    }
    // Warm rose-pink center + tiny golden stamen dots
    ctx.fillStyle = '#d95b84';
    ctx.beginPath();
    ctx.arc(0, 0, rad * 0.19, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#fde68a';
    for (let s = 0; s < 5; s++) {
      const sa = (s / 5) * Math.PI * 2;
      ctx.beginPath();
      ctx.arc(Math.cos(sa) * rad * 0.22, Math.sin(sa) * rad * 0.22, Math.max(1.2, rad * 0.055), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  };

  // Back shadowed blossom layer -> front bright blossom layer
  for (let i = 0; i < 68; i++) {
    const a = rng() * Math.PI * 2;
    const dist = Math.pow(rng(), 0.65) * w * 0.39;
    const fx = cx + Math.cos(a) * dist;
    const fy = cy + Math.sin(a) * dist * 0.92;
    const rad = w * (0.042 + rng() * 0.046);
    drawFlower(fx, fy, rad, rng() * Math.PI * 2, i < 24 ? 3 : Math.floor(rng() * 5));
  }
}

/** Paints a single notched translucent sakura petal texture for drifting particles. */
function paintSinglePetalTexture(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.clearRect(0, 0, w, h);
  const cx = w * 0.5;
  const cy = h * 0.52;
  const r = w * 0.38;
  const grad = ctx.createRadialGradient(cx, cy + r * 0.2, r * 0.08, cx, cy, r * 1.15);
  grad.addColorStop(0, 'rgba(255, 198, 220, 0.95)');
  grad.addColorStop(0.65, 'rgba(255, 226, 238, 0.92)');
  grad.addColorStop(1, 'rgba(255, 245, 250, 0.0)');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.moveTo(cx, cy + r * 0.85);
  ctx.bezierCurveTo(cx - r * 0.85, cy + r * 0.3, cx - r * 0.72, cy - r * 0.75, cx - r * 0.14, cy - r * 0.92);
  ctx.lineTo(cx, cy - r * 0.66);
  ctx.lineTo(cx + r * 0.14, cy - r * 0.92);
  ctx.bezierCurveTo(cx + r * 0.72, cy - r * 0.75, cx + r * 0.85, cy + r * 0.3, cx, cy + r * 0.85);
  ctx.closePath();
  ctx.fill();
}

/** Builds the distant wooden Shinto Shrine (Haiden) silhouette with curved gabled roof at -Z. */
function buildWoodenShrineParts(
  scene: EnvironmentPresetContext['scene'],
  zCenter: number
): { stonePlinth: Mesh; woodBody: Mesh; vermilionTrim: Mesh; tileRoof: Mesh; goldTrim: Mesh; shojiScreens: Mesh } {
  const stoneParts: Mesh[] = [];
  const woodParts: Mesh[] = [];
  const vermParts: Mesh[] = [];
  const roofParts: Mesh[] = [];
  const goldParts: Mesh[] = [];
  const shojiParts: Mesh[] = [];

  // Raised granite terrace foundation + wide ceremonial front steps
  const plinth = MeshBuilder.CreateBox('env_sakura_shr_plinth', { width: 13.8, height: 1.05, depth: 6.4 }, scene);
  plinth.position.set(0, 0.525, zCenter);
  stoneParts.push(plinth);

  for (let s = 0; s < 4; s++) {
    const step = MeshBuilder.CreateBox(
      `env_sakura_shr_step_${s}`,
      { width: 4.8, height: 0.24, depth: 0.52 },
      scene
    );
    step.position.set(0, 0.12 + s * 0.24, zCenter + 3.2 + (3 - s) * 0.44);
    stoneParts.push(step);
  }

  // Main wooden hall body + timber veranda deck
  const veranda = MeshBuilder.CreateBox('env_sakura_shr_deck', { width: 13.2, height: 0.18, depth: 5.8 }, scene);
  veranda.position.set(0, 1.14, zCenter);
  woodParts.push(veranda);

  const hall = MeshBuilder.CreateBox('env_sakura_shr_hall', { width: 10.6, height: 3.85, depth: 4.4 }, scene);
  hall.position.set(0, 3.15, zCenter - 0.35);
  woodParts.push(hall);

  // Front veranda colonnade pillars & vermilion railing + frieze beam
  const colXs = [-5.8, -3.4, -1.6, 1.6, 3.4, 5.8];
  for (let i = 0; i < colXs.length; i++) {
    const col = MeshBuilder.CreateCylinder(
      `env_sakura_shr_col_${i}`,
      { diameter: 0.32, height: 3.9, tessellation: 8 },
      scene
    );
    col.position.set(colXs[i], 3.16, zCenter + 2.45);
    vermParts.push(col);
  }

  // Vermilion upper tie beam & porch railings flanking stairs
  const frieze = MeshBuilder.CreateBox('env_sakura_shr_frieze', { width: 12.6, height: 0.28, depth: 0.34 }, scene);
  frieze.position.set(0, 4.92, zCenter + 2.45);
  vermParts.push(frieze);

  for (const side of [-1, 1]) {
    const rail = MeshBuilder.CreateBox(`env_sakura_shr_rail_${side}`, { width: 4.2, height: 0.12, depth: 0.14 }, scene);
    rail.position.set(side * 4.35, 2.02, zCenter + 2.75);
    vermParts.push(rail);
  }

  // Warm backlit shoji sanctuary doors on the front facade of the hall
  for (const sx of [-2.4, 0, 2.4]) {
    const shoji = MeshBuilder.CreatePlane(`env_sakura_shr_shoji_${sx}`, { width: 1.75, height: 2.55 }, scene);
    shoji.position.set(sx, 2.55, zCenter + 1.88);
    shoji.rotation.y = Math.PI;
    shojiParts.push(shoji);
  }

  // Sweeping curved gabled dark kawara-tile roof (irimoya-inspired curved eaves via CreateRibbon)
  const roofHalfW = 8.4;
  const roofHalfD = 4.4;
  const eaveY = 5.15;
  const ridgeY = 8.65;
  const uSteps = 12;
  const vSteps = 10;

  for (const slopeSide of [-1, 1]) {
    const paths: Vector3[][] = [];
    for (let iu = 0; iu <= uSteps; iu++) {
      const tu = (iu / uSteps) * 2 - 1; // -1 .. +1 along X
      const x = tu * roofHalfW;
      const eaveFlip = 0.55 * Math.pow(Math.abs(tu), 2.5); // graceful upturned Japanese roof corners
      const row: Vector3[] = [];
      for (let iv = 0; iv <= vSteps; iv++) {
        const tv = iv / vSteps; // 0 = ridge, 1 = outer eave
        const z = zCenter + slopeSide * tv * roofHalfD;
        // Concave sweeping roof curve
        const y = lerp(ridgeY, eaveY, Math.pow(tv, 0.78)) + eaveFlip * Math.pow(tv, 1.3);
        row.push(new Vector3(x, y, z));
      }
      paths.push(row);
    }
    const slope = MeshBuilder.CreateRibbon(
      `env_sakura_shr_roof_${slopeSide}`,
      { pathArray: paths, sideOrientation: Mesh.DOUBLESIDE },
      scene
    );
    roofParts.push(slope);
  }

  // Gable triangular end infill panels under the roof
  for (const side of [-1, 1]) {
    const gable = MeshBuilder.CreateCylinder(
      `env_sakura_shr_gable_${side}`,
      { diameterTop: 0.2, diameterBottom: 7.4, height: 3.1, tessellation: 4 },
      scene
    );
    gable.position.set(side * 5.3, 6.65, zCenter - 0.1);
    gable.rotation.y = Math.PI * 0.25;
    gable.scaling.set(0.18, 1, 1.1);
    woodParts.push(gable);
  }

  // Ornate ridge beam + gold ridge caps (katsuogi accents)
  const ridge = MeshBuilder.CreateBox('env_sakura_shr_ridge', { width: roofHalfW * 1.92, height: 0.42, depth: 0.56 }, scene);
  ridge.position.set(0, ridgeY + 0.15, zCenter);
  roofParts.push(ridge);

  for (const gx of [-roofHalfW * 0.94, 0, roofHalfW * 0.94]) {
    const ornament = MeshBuilder.CreateBox(`env_sakura_shr_gold_${gx}`, { width: 0.55, height: 0.52, depth: 0.62 }, scene);
    ornament.position.set(gx, ridgeY + 0.38, zCenter);
    goldParts.push(ornament);
  }

  const mergeAll = (arr: Mesh[], name: string): Mesh => {
    for (const m of arr) m.bakeCurrentTransformIntoVertices();
    const res = Mesh.MergeMeshes(arr, true, true) ?? arr[0];
    res.name = name;
    return res;
  };

  return {
    stonePlinth: mergeAll(stoneParts, 'env_sakura_shrine_stone'),
    woodBody: mergeAll(woodParts, 'env_sakura_shrine_wood'),
    vermilionTrim: mergeAll(vermParts, 'env_sakura_shrine_vermilion'),
    tileRoof: mergeAll(roofParts, 'env_sakura_shrine_roof'),
    goldTrim: mergeAll(goldParts, 'env_sakura_shrine_gold'),
    shojiScreens: mergeAll(shojiParts, 'env_sakura_shrine_shoji'),
  };
}

export function buildSakuraShrinePreset(ctx: EnvironmentPresetContext): EnvironmentPresetInstance {
  const { scene } = ctx;
  const kit = new EnvTracker(scene, ctx.rootNode);
  const high = ctx.quality === 'high';
  const rng = seededRand(7209);
  const cell = newCellSample();

  // ---------------------------------------------------------------------------
  // 1. Procedural PBR textures (flagstone courtyard, vermilion lacquer, granite, bark, cedar, tiles)
  // ---------------------------------------------------------------------------
  const heroSize = pbrTextureSize(ctx.quality, 'hero');
  const propSize = pbrTextureSize(ctx.quality, 'prop');

  // Procedural flagstone courtyard: staggered granite paving blocks, recessed mossy mortar bump + roughness variation
  const flagstoneSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_sakura_flagstone',
      size: heroSize,
      bumpStrength: 3.2,
      sample(u, v, t): void {
        const rows = 6;
        const cols = 4;
        const fy = v * rows;
        const row = Math.floor(fy);
        const rowOff = (row % 2) * 0.5 + (hash2(row, 19, 711) - 0.5) * 0.18;
        const fx = (u * cols + rowOff + cols) % cols;
        const col = Math.floor(fx);
        const lx = fx - col;
        const ly = fy - row;

        // Slightly organic hand-chiseled joint wobble
        const wobble = (tileFbm(u, v, 14, 2, 719) - 0.5) * 0.022;
        const edgeX = Math.min(lx, 1 - lx) + wobble;
        const edgeY = Math.min(ly, 1 - ly) + wobble;
        const jointX = 1 - smoothstep(0.018, 0.048, edgeX);
        const jointY = 1 - smoothstep(0.022, 0.056, edgeY);
        const mortar = Math.max(jointX, jointY);

        // Per-stone mineral tone & wear roughness variation
        const stoneId = hash2(col, row, 727);
        const stoneWarm = hash2(col, row, 733);
        const speck = tileNoise(u, v, 128, 739) * 0.55 + tileNoise(u, v, 256, 743) * 0.45;
        const grain = tileFbm(u, v, 10, 3, 751);
        const wear = tileFbm(u, v, 3, 3, 757);
        const mossPatch = smoothstep(0.56, 0.78, tileFbm(u, v, 5, 3, 761)) * mortar;

        // Warm pale Kyoto granite slabs
        const base = 0.34 + stoneId * 0.14 + (grain - 0.5) * 0.08 + (speck - 0.5) * 0.07;
        const sr = base * (1.03 + (stoneWarm - 0.5) * 0.08);
        const sg = base * (1.0 + (stoneWarm - 0.5) * 0.04);
        const sb = base * (0.95 - (stoneWarm - 0.5) * 0.06);

        // Dark earthy mortar with subtle moss traces
        const mr = lerp(0.11, 0.09, mossPatch);
        const mg = lerp(0.10, 0.18, mossPatch);
        const mb = lerp(0.09, 0.07, mossPatch);

        t.r = lerp(sr, mr, mortar);
        t.g = lerp(sg, mg, mortar);
        t.b = lerp(sb, mb, mortar);

        const slabHeight = 0.62 + (stoneId - 0.5) * 0.12 + grain * 0.18 + speck * 0.08;
        t.height = lerp(slabHeight, 0.14 + speck * 0.06, mortar);
        // Stone roughness varies slab-to-slab (foot-worn smooth slabs vs coarse slabs) vs matte mortar
        const stoneRough = clamp01(0.46 + (1 - stoneId) * 0.24 + wear * 0.12 + (speck - 0.5) * 0.08);
        t.roughness = lerp(stoneRough, 0.94, mortar);
        t.metallic = 0;
        t.ao = lerp(0.86 + grain * 0.14, 0.38, mortar);
      },
    })
  );
  flagstoneSet.setTiling(1, 1); // world-planar UVs

  // Vermilion lacquered wood for Torii gates & shrine beams
  const vermilionSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_sakura_vermilion',
      size: propSize,
      bumpStrength: 1.3,
      sample(u, v, t): void {
        const grain = tileNoiseXY(u, v, 6, 48, 773) * 0.6 + tileNoiseXY(u, v, 12, 96, 787) * 0.4;
        const wear = tileFbm(u, v, 5, 3, 797);
        const shade = 0.86 + grain * 0.16 - (1 - wear) * 0.08;
        t.r = clamp01(0.76 * shade);
        t.g = clamp01(0.15 * shade);
        t.b = clamp01(0.09 * shade);
        t.height = 0.48 + grain * 0.32 + wear * 0.1;
        t.roughness = 0.34 + (1 - grain) * 0.15;
        t.metallic = 0.02;
        t.ao = 0.84 + grain * 0.16;
      },
    })
  );

  // Carved weathered granite for Toro lanterns, shrine base & garden wall
  const graniteSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_sakura_granite',
      size: propSize,
      bumpStrength: 2.8,
      sample(u, v, t): void {
        tileCellular(u, v, 36, 809, cell);
        const crystal = smoothstep(0.42, 0.12, cell.f1) * (cell.id > 0.65 ? 0.1 : -0.06);
        const fbm = tileFbm(u, v, 8, 4, 811);
        const lichen = smoothstep(0.68, 0.84, tileFbm(u, v, 5, 3, 821));
        const g = 0.42 + fbm * 0.14 + crystal;
        t.r = lerp(g * 1.02, 0.24, lichen * 0.45);
        t.g = lerp(g * 1.0, 0.31, lichen * 0.45);
        t.b = lerp(g * 0.96, 0.19, lichen * 0.45);
        t.height = 0.48 + fbm * 0.36 + crystal * 0.8;
        t.roughness = 0.82 + fbm * 0.12;
        t.metallic = 0;
        t.ao = 0.78 + fbm * 0.22;
      },
    })
  );

  // Gnarled cherry tree bark (horizontal lenticel bands characteristic of Prunus serrulata)
  const barkSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_sakura_bark',
      size: propSize,
      bumpStrength: 3.4,
      sample(u, v, t): void {
        const horiz = tileNoiseXY(u, v, 4, 64, 829);
        const ridge = tileFbm(u, v, 10, 4, 839);
        const lenticel = smoothstep(0.76, 0.88, tileNoiseXY(u, v, 12, 96, 853));
        const shade = 0.72 + ridge * 0.36;
        t.r = lerp(0.16 * shade, 0.36, lenticel * 0.55);
        t.g = lerp(0.11 * shade, 0.27, lenticel * 0.55);
        t.b = lerp(0.115 * shade, 0.25, lenticel * 0.55);
        t.height = 0.35 + ridge * 0.42 + horiz * 0.15 + lenticel * 0.12;
        t.roughness = 0.84 + (1 - lenticel) * 0.12;
        t.metallic = 0;
        t.ao = 0.68 + ridge * 0.32;
      },
    })
  );

  // Aged dark cedar timber + dark ceramic kawara roof tiles for the back shrine
  const cedarSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_sakura_cedar',
      size: 256,
      bumpStrength: 1.8,
      sample(u, v, t): void {
        const g = tileNoiseXY(u, v, 6, 48, 863);
        const s = 0.78 + g * 0.28;
        t.r = 0.20 * s;
        t.g = 0.13 * s;
        t.b = 0.085 * s;
        t.height = 0.45 + g * 0.4;
        t.roughness = 0.66 + (1 - g) * 0.18;
        t.metallic = 0;
      },
    })
  );

  const roofTileSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_sakura_roof',
      size: 256,
      bumpStrength: 2.6,
      sample(u, v, t): void {
        const rib = 0.5 + 0.5 * Math.cos(u * Math.PI * 2 * 14);
        const course = (v * 10) % 1;
        const step = smoothstep(0.0, 0.12, course);
        const wear = tileFbm(u, v, 6, 3, 877);
        const g = (0.10 + rib * 0.05 + wear * 0.04) * (0.76 + step * 0.24);
        t.r = g * 0.96;
        t.g = g * 1.0;
        t.b = g * 1.12;
        t.height = 0.25 + rib * 0.45 + step * 0.25;
        t.roughness = 0.42 + (1 - rib) * 0.2;
        t.metallic = 0.08;
        t.ao = 0.65 + step * 0.35;
      },
    })
  );
  roofTileSet.setTiling(4, 3);

  // Blossom cluster alpha card & drifting sakura petal texture
  const blossomTex = kit.texture(
    createCardTexture(scene, 'env_sakura_blossom_tex', 512, 512, (c, w, h) => paintBlossomClusterCard(c, w, h))
  );
  const petalTex = kit.texture(
    createCanvasTexture(scene, 'env_sakura_petal_tex', 64, 64, { alpha: true, wrap: false })
  );
  paintSinglePetalTexture(canvasContext(petalTex), 64, 64);
  petalTex.update(true);

  // Fallen sakura petals floor scatter overlay (ring around outer courtyard)
  const fallenPetalTex = kit.texture(
    createCardTexture(
      scene,
      'env_sakura_fallen_tex',
      512,
      512,
      (c, w, h) => {
        const r = seededRand(6503);
        const cx = w * 0.5;
        const cy = h * 0.5;
        for (let i = 0; i < 420; i++) {
          const a = r() * Math.PI * 2;
          // Concentrate petals outside inner center r > 0.24 of texture radius
          const rad = (0.22 + Math.pow(r(), 0.72) * 0.27) * w;
          const x = cx + Math.cos(a) * rad;
          const y = cy + Math.sin(a) * rad;
          c.save();
          c.translate(x, y);
          c.rotate(r() * Math.PI * 2);
          c.fillStyle = r() > 0.35 ? 'rgba(255, 198, 220, 0.78)' : 'rgba(255, 232, 240, 0.72)';
          c.beginPath();
          c.ellipse(0, 0, 2.2 + r() * 2.4, 1.3 + r() * 1.4, 0, 0, Math.PI * 2);
          c.fill();
          c.restore();
        }
      },
      false
    )
  );

  // ---------------------------------------------------------------------------
  // 2. Materials
  // ---------------------------------------------------------------------------
  const floorMat = kit.material(new PBRMaterial('env_sakura_floor_mat', scene));
  applyPbrSet(floorMat, flagstoneSet, { bumpLevel: 0.92, environmentIntensity: 0.58 });

  const vermilionMat = kit.material(new PBRMaterial('env_sakura_vermilion_mat', scene));
  applyPbrSet(vermilionMat, vermilionSet, { bumpLevel: 0.65, environmentIntensity: 0.52 });

  const darkTrimMat = kit.material(new PBRMaterial('env_sakura_dark_trim_mat', scene));
  darkTrimMat.albedoColor = new Color3(0.09, 0.09, 0.10);
  darkTrimMat.roughness = 0.52;
  darkTrimMat.metallic = 0.06;
  darkTrimMat.environmentIntensity = 0.45;

  const graniteMat = kit.material(new PBRMaterial('env_sakura_granite_mat', scene));
  applyPbrSet(graniteMat, graniteSet, { bumpLevel: 0.9, environmentIntensity: 0.42 });

  const barkMat = kit.material(new PBRMaterial('env_sakura_bark_mat', scene));
  applyPbrSet(barkMat, barkSet, { bumpLevel: 1.0, environmentIntensity: 0.35 });

  const cedarMat = kit.material(new PBRMaterial('env_sakura_cedar_mat', scene));
  applyPbrSet(cedarMat, cedarSet, { bumpLevel: 0.75, environmentIntensity: 0.38 });

  const roofMat = kit.material(new PBRMaterial('env_sakura_roof_mat', scene));
  applyPbrSet(roofMat, roofTileSet, { bumpLevel: 0.85, environmentIntensity: 0.55 });

  const goldMat = kit.material(new PBRMaterial('env_sakura_gold_mat', scene));
  goldMat.albedoColor = new Color3(0.86, 0.68, 0.24);
  goldMat.metallic = 0.88;
  goldMat.roughness = 0.28;
  goldMat.environmentIntensity = 0.85;

  const blossomMat = kit.material(new PBRMaterial('env_sakura_blossom_mat', scene));
  blossomMat.albedoTexture = blossomTex;
  blossomMat.useAlphaFromAlbedoTexture = true;
  blossomMat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHATEST;
  blossomMat.alphaCutOff = 0.34;
  blossomMat.roughness = 0.74;
  blossomMat.metallic = 0;
  blossomMat.backFaceCulling = false;
  blossomMat.environmentIntensity = 0.5;
  // Soft subtle backlit petal translucency feel
  blossomMat.emissiveColor = new Color3(0.08, 0.04, 0.055);

  const lanternCoreMat = kit.material(new StandardMaterial('env_sakura_lantern_core_mat', scene));
  lanternCoreMat.disableLighting = true;
  lanternCoreMat.diffuseColor = Color3.Black();
  lanternCoreMat.emissiveColor = Color3.Black();

  const shojiMat = kit.material(new StandardMaterial('env_sakura_shoji_mat', scene));
  shojiMat.disableLighting = true;
  shojiMat.diffuseColor = Color3.Black();
  shojiMat.emissiveColor = new Color3(0.28, 0.24, 0.18);

  // ---------------------------------------------------------------------------
  // 3. Y = 0 Procedural Flagstone Courtyard + Fallen Petals Overlay + Outer Garden Wall
  // ---------------------------------------------------------------------------
  const floor = kit.mesh(
    MeshBuilder.CreateGround('env_sakura_courtyard', { width: COURTYARD_SIZE, height: COURTYARD_SIZE, subdivisions: 1 }, scene),
    { static: true, receiveShadows: true }
  );
  applyPlanarWorldUVs(floor, 4.4);
  floor.material = floorMat;

  // Fallen pink sakura petals resting gently on the flagstone perimeter (Y = 0.01, alphaIndex = 0)
  const fallenOverlay = kit.mesh(
    MeshBuilder.CreateGround('env_sakura_fallen_petals', { width: 26, height: 26, subdivisions: 1 }, scene),
    { static: true }
  );
  const fallenMat = kit.material(new PBRMaterial('env_sakura_fallen_mat', scene));
  fallenMat.albedoTexture = fallenPetalTex;
  fallenMat.useAlphaFromAlbedoTexture = true;
  fallenMat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
  fallenMat.roughness = 0.78;
  fallenMat.metallic = 0;
  fallenMat.backFaceCulling = true;
  fallenOverlay.material = fallenMat;
  markFloorOverlay(fallenOverlay, 0.01, fallenMat);

  // Low traditional stone courtyard perimeter walls (tamagaki enclosure at r ~23 m)
  const wallParts: Mesh[] = [];
  const wallR = 23.5;
  const segments = 16;
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    const seg = MeshBuilder.CreateBox(`env_sakura_wall_${i}`, { width: 9.2, height: 1.45, depth: 0.55 }, scene);
    seg.position.set(Math.sin(a) * wallR, 0.725, Math.cos(a) * wallR);
    seg.rotation.y = a;
    wallParts.push(seg);
  }
  for (const p of wallParts) p.bakeCurrentTransformIntoVertices();
  const gardenWall = kit.mesh(Mesh.MergeMeshes(wallParts, true, true) ?? wallParts[0], { static: true, receiveShadows: true });
  gardenWall.name = 'env_sakura_perimeter_wall';
  gardenWall.material = graniteMat;

  // ---------------------------------------------------------------------------
  // 4. Iconic Curved-Beam Vermilion Torii Gates (ThinInstances)
  // ---------------------------------------------------------------------------
  const torii = buildToriiMasters(scene);
  const toriiVerm = kit.mesh(torii.vermilion, { static: true, receiveShadows: true });
  const toriiDark = kit.mesh(torii.darkTrim, { static: true, receiveShadows: true });
  toriiVerm.material = vermilionMat;
  toriiDark.material = darkTrimMat;

  const toriiPlacements: Array<{ pos: Vector3; yaw: number; scale: number }> = [
    // Primary grand Torii framing the back shrine approach (pillars at x = ±3.0, z = -8.4 -> r = 8.9 m)
    { pos: new Vector3(0, 0, -8.4), yaw: 0, scale: 1.05 },
    // Inner sanctuary Torii along the approach toward the shrine
    { pos: new Vector3(0, 0, -13.2), yaw: 0, scale: 0.94 },
    // Entrance Torii behind default camera (+Z)
    { pos: new Vector3(0, 0, 11.8), yaw: Math.PI, scale: 1.0 },
    // Flanking East & West courtyard side Torii gates
    { pos: new Vector3(-11.8, 0, -1.5), yaw: Math.PI * 0.5, scale: 0.88 },
    { pos: new Vector3(11.8, 0, -1.5), yaw: -Math.PI * 0.5, scale: 0.88 },
  ];
  const toriiSpecs: ThinInstanceSpec[] = toriiPlacements.map((p) => ({
    matrix: composeInstance(p.scale, p.yaw, 0, 0, p.pos),
  }));
  setThinInstances(toriiVerm, toriiSpecs, false);
  setThinInstances(toriiDark, toriiSpecs, false);

  // ---------------------------------------------------------------------------
  // 5. Carved Stone Toro Lanterns (ThinInstances) + Glowing Amber Cores (18:00-06:00)
  // ---------------------------------------------------------------------------
  const toro = buildToroLanternMasters(scene);
  const toroStone = kit.mesh(toro.stone, { static: true, receiveShadows: true });
  const toroCore = kit.mesh(toro.core, { static: true });
  toroStone.material = graniteMat;
  toroCore.material = lanternCoreMat;
  ctx.glow.include(toroCore);

  // Symmetric courtyard & approach Toro positions (minimum radius from origin = 6.2 m)
  const toroCoords: ReadonlyArray<[number, number]> = [
    [-4.9, -6.2],
    [4.9, -6.2],
    [-6.2, -1.4],
    [6.2, -1.4],
    [-6.0, 4.4],
    [6.0, 4.4],
    [-4.8, 9.2],
    [4.8, 9.2],
    [-4.3, -10.8],
    [4.3, -10.8],
    [-4.6, -15.2],
    [4.6, -15.2],
  ];
  const toroSpecs: ThinInstanceSpec[] = toroCoords.map(([x, z]) => ({
    matrix: composeInstance(1, Math.atan2(-x, -z), 0, 0, new Vector3(x, 0, z)),
  }));
  setThinInstances(toroStone, toroSpecs, false);
  setThinInstances(toroCore, toroSpecs, false);

  // ---------------------------------------------------------------------------
  // 6. Wooden Shinto Shrine Silhouette (Haiden) in Back (-Z)
  // ---------------------------------------------------------------------------
  const shrine = buildWoodenShrineParts(scene, SHRINE_Z);
  const shrineStone = kit.mesh(shrine.stonePlinth, { static: true, receiveShadows: true });
  const shrineWood = kit.mesh(shrine.woodBody, { static: true, receiveShadows: true });
  const shrineVerm = kit.mesh(shrine.vermilionTrim, { static: true, receiveShadows: true });
  const shrineRoof = kit.mesh(shrine.tileRoof, { static: true });
  const shrineGold = kit.mesh(shrine.goldTrim, { static: true });
  const shrineShoji = kit.mesh(shrine.shojiScreens, { static: true });

  shrineStone.material = graniteMat;
  shrineWood.material = cedarMat;
  shrineVerm.material = vermilionMat;
  shrineRoof.material = roofMat;
  shrineGold.material = goldMat;
  shrineShoji.material = shojiMat;
  ctx.glow.include(shrineShoji);

  // ---------------------------------------------------------------------------
  // 7. Gnarled Cherry Blossom Trees with Layered Pink Blossom Clusters (ThinInstances)
  // ---------------------------------------------------------------------------
  const treeA = buildGnarledSakuraTreeMaster(scene, 'env_sakura_tree_a', 4111, high);
  const treeB = buildGnarledSakuraTreeMaster(scene, 'env_sakura_tree_b', 4229, high);
  const trunkMeshA = kit.mesh(treeA.trunk, { static: true, receiveShadows: true });
  const trunkMeshB = kit.mesh(treeB.trunk, { static: true, receiveShadows: true });
  trunkMeshA.material = barkMat;
  trunkMeshB.material = barkMat;

  const blossomMaster = kit.mesh(buildBlossomClusterMaster(scene), { static: true });
  blossomMaster.material = blossomMat;

  interface TreePlacement {
    readonly x: number;
    readonly z: number;
    readonly scale: number;
    readonly yaw: number;
    readonly variant: 0 | 1;
  }

  // Framing sakura grove around courtyard perimeter (all trunks at r >= 7.8 m; clear central arena + Torii axis open)
  const allTrees: readonly TreePlacement[] = [
    { x: -7.9, z: -5.4, scale: 1.15, yaw: 0.5, variant: 0 },
    { x: 8.1, z: -5.0, scale: 1.18, yaw: 2.6, variant: 1 },
    { x: -8.6, z: 3.2, scale: 1.08, yaw: 1.4, variant: 1 },
    { x: 8.8, z: 3.6, scale: 1.12, yaw: 4.1, variant: 0 },
    { x: -9.8, z: -12.6, scale: 1.24, yaw: 0.9, variant: 1 },
    { x: 9.8, z: -12.4, scale: 1.22, yaw: 3.5, variant: 0 },
    { x: -12.6, z: -18.0, scale: 1.35, yaw: 2.1, variant: 0 },
    { x: 12.6, z: -18.0, scale: 1.32, yaw: 5.0, variant: 1 },
    { x: -8.2, z: 10.2, scale: 1.05, yaw: 3.2, variant: 0 },
    { x: 8.4, z: 10.6, scale: 1.10, yaw: 0.4, variant: 1 },
    { x: -15.4, z: -6.8, scale: 1.28, yaw: 1.8, variant: 1 },
    { x: 15.6, z: -6.4, scale: 1.26, yaw: 4.6, variant: 0 },
  ];

  const populateTrees = (qMode: EnvironmentQualityMode): void => {
    const isHigh = qMode === 'high';
    const r = seededRand(7771);
    const activeTrees = isHigh ? allTrees : allTrees.slice(0, 8);
    const specsA: ThinInstanceSpec[] = [];
    const specsB: ThinInstanceSpec[] = [];
    const blossomSpecs: ThinInstanceSpec[] = [];

    for (const tr of activeTrees) {
      const m = composeInstance(tr.scale, tr.yaw, 0, 0, new Vector3(tr.x, 0, tr.z));
      if (tr.variant === 0) specsA.push({ matrix: m });
      else specsB.push({ matrix: m });

      const tips = tr.variant === 0 ? treeA.tips : treeB.tips;
      const cosY = Math.cos(tr.yaw);
      const sinY = Math.sin(tr.yaw);
      const puffsPerTip = isHigh ? 3 : 2;

      for (const tip of tips) {
        // Transform local tip position by tree yaw + scale + translation
        const lx = tip.pos.x * tr.scale;
        const ly = tip.pos.y * tr.scale;
        const lz = tip.pos.z * tr.scale;
        const wx = tr.x + lx * cosY + lz * sinY;
        const wz = tr.z - lx * sinY + lz * cosY;

        for (let p = 0; p < puffsPerTip; p++) {
          const jx = (r() - 0.5) * 1.15 * tr.scale;
          const jy = (r() - 0.35) * 0.75 * tr.scale;
          const jz = (r() - 0.5) * 1.15 * tr.scale;
          const s = tip.radius * tr.scale * (0.72 + r() * 0.42);
          blossomSpecs.push({
            matrix: composeInstance(
              new Vector3(s, s * (0.78 + r() * 0.25), s),
              r() * Math.PI * 2,
              (r() - 0.5) * 0.24,
              (r() - 0.5) * 0.24,
              new Vector3(wx + jx, ly + jy, wz + jz)
            ),
            color: pickBlossomTint(r),
          });
        }
      }
    }

    setThinInstances(trunkMeshA, specsA, false);
    setThinInstances(trunkMeshB, specsB, false);
    setThinInstances(blossomMaster, blossomSpecs, true);
  };
  populateTrees(ctx.quality);

  // Scoped warm amber lantern spill lights (affect courtyard/torii/shrine only, preserving neutral character key light)
  const spillMeshes: AbstractMesh[] = [floor, toriiVerm, toroStone, shrineStone, shrineWood, shrineVerm, trunkMeshA, trunkMeshB];
  const lanternLights: PointLight[] = [];
  const lanternLightPositions = high
    ? [
        new Vector3(-5.0, 2.0, -6.2),
        new Vector3(5.0, 2.0, -6.2),
        new Vector3(0, 2.6, -15.0),
      ]
    : [new Vector3(0, 2.4, -7.2)];
  lanternLightPositions.forEach((pos, idx) => {
    const l = kit.light(new PointLight(`env_sakura_lantern_light_${idx}`, pos, scene));
    l.diffuse = new Color3(1.0, 0.62, 0.22);
    l.specular = new Color3(1.0, 0.70, 0.32);
    l.range = 15;
    l.intensity = 0;
    l.includedOnlyMeshes = spillMeshes;
    lanternLights.push(l);
  });

  // ---------------------------------------------------------------------------
  // 8. Gentle Drifting Sakura Petal Particles (GPUParticleSystem with CPU fallback)
  // ---------------------------------------------------------------------------
  const petals = kit.particles(createEnvParticles('env_sakura_petals', high ? 300 : 130, scene, ctx.quality));
  petals.particleTexture = petalTex;
  petals.emitter = new Vector3(-2.5, 6.8, -1.0);
  petals.minEmitBox = new Vector3(-11, -1.0, -11);
  petals.maxEmitBox = new Vector3(11, 2.6, 11);
  petals.color1 = new Color4(1.0, 0.84, 0.90, 0.92);
  petals.color2 = new Color4(1.0, 0.94, 0.97, 0.85);
  petals.colorDead = new Color4(1.0, 0.84, 0.90, 0.0);
  petals.minSize = 0.055;
  petals.maxSize = 0.115;
  petals.minLifeTime = 6.0;
  petals.maxLifeTime = 11.5;
  petals.direction1 = new Vector3(0.32, -0.55, 0.18);
  petals.direction2 = new Vector3(0.82, -0.25, 0.58);
  petals.minEmitPower = 0.45;
  petals.maxEmitPower = 0.95;
  petals.gravity = new Vector3(0.05, -0.08, 0.03);
  petals.minAngularSpeed = -1.6;
  petals.maxAngularSpeed = 1.6;
  petals.blendMode = ParticleSystem.BLENDMODE_STANDARD;
  petals.emitRate = high ? 28 : 14;
  petals.start();

  kit.freezeStatics();

  // Keep subtle warm reflections on polished surfaces
  const probeMeshes: AbstractMesh[] = [shrineShoji];
  const white = new Color3(1, 1, 1);
  void rng;

  return {
    id: 'sakura_shrine',
    probeRenderMeshes: (): readonly AbstractMesh[] => probeMeshes,
    update(
      _dt: number,
      elapsedSec: number,
      lighting: TimeOfDayLighting,
      quality: EnvironmentQualityMode,
      dim: number
    ): void {
      const q = quality === 'high' ? 1 : 0.5;
      const xray = dim < 0.72 ? 0 : 1;

      // Auto-light warm amber Toro lantern cores strictly during 18:00-06:00
      const lanternNight = hourWindow(lighting.hour, 18.0, 6.0, 1.0);
      const pulse = 0.94 + 0.06 * Math.sin(elapsedSec * 4.2) * Math.cos(elapsedSec * 2.7 + 0.6);
      const coreGain = lanternNight * 1.45 * pulse * dim;
      lanternCoreMat.emissiveColor = new Color3(1.0 * coreGain, 0.58 * coreGain, 0.16 * coreGain);

      // Shrine shoji doors: soft daylight paper tone by day -> warm amber sanctuary glow at night
      const shojiWarm = (0.14 + lanternNight * 0.86) * dim;
      shojiMat.emissiveColor = new Color3(
        lerp(0.24, 1.0, lanternNight) * shojiWarm,
        lerp(0.22, 0.62, lanternNight) * shojiWarm,
        lerp(0.18, 0.22, lanternNight) * shojiWarm
      );

      for (let i = 0; i < lanternLights.length; i++) {
        const lp = 0.95 + 0.05 * Math.sin(elapsedSec * (3.6 + i * 1.3) + i * 1.9);
        lanternLights[i].intensity = lanternNight * 1.55 * lp * dim;
      }

      // Shared GlowLayer activates smoothly when lanterns ignite at dusk/night
      ctx.glow.setIntensity(lanternNight * 0.78 * dim);

      // Gentle drifting sakura petals (slower/cooler tinted by moonlight at night, suppressed during X-Ray)
      petals.emitRate = Math.round(28 * q * xray);
      const petalBright = lerp(0.55, 1.0, lighting.dayFactor) * dim;
      petals.color1 = new Color4(
        1.0 * petalBright,
        lerp(0.76, 0.85, lighting.dayFactor) * petalBright,
        lerp(0.92, 0.91, lighting.dayFactor) * petalBright,
        0.92 * dim
      );
      petals.color2 = new Color4(
        1.0 * petalBright,
        lerp(0.84, 0.95, lighting.dayFactor) * petalBright,
        lerp(0.98, 0.97, lighting.dayFactor) * petalBright,
        0.85 * dim
      );

      // Subtle petal translucency response to time-of-day (warm pink at golden hour, cool pale sakura at night)
      const blossomGlow = lerp(0.03, 0.11, lighting.dayFactor + lighting.goldenFactor * 0.4) * dim;
      blossomMat.emissiveColor = new Color3(
        blossomGlow * (1.0 + lighting.goldenFactor * 0.25),
        blossomGlow * 0.56,
        blossomGlow * lerp(0.85, 0.68, lighting.dayFactor)
      );

      // X-Ray backdrop dimming response
      const c = scaledColor(white, dim);
      floorMat.albedoColor = c;
      vermilionMat.albedoColor = c;
      graniteMat.albedoColor = c;
      barkMat.albedoColor = c;
      cedarMat.albedoColor = c;
      roofMat.albedoColor = c;
      blossomMat.albedoColor = c;
      fallenMat.albedoColor = c;
      floorMat.environmentIntensity = lerp(0.4, 0.66, lighting.dayFactor) * dim;
    },
    setQuality(quality: EnvironmentQualityMode): void {
      populateTrees(quality);
    },
    dispose(): void {
      kit.disposeAll();
    },
  };
}
