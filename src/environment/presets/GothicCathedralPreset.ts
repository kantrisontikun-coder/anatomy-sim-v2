import {
  AbstractMesh,
  Color3,
  Color4,
  Constants,
  Matrix,
  Mesh,
  MeshBuilder,
  ParticleSystem,
  PBRMaterial,
  PointLight,
  Quaternion,
  StandardMaterial,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import { createSoftParticleTexture } from '../ProceduralTextures';
import { setGlowTint } from '../shared/envGlow';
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
  createProceduralPbr,
  fillTexturePixels,
  hash2,
  lerp,
  pbrTextureSize,
  smoothstep,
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
 * Moody Gothic Cathedral interior (`gothic_cathedral`).
 * - Y = 0 dark polished veined marble nave floor; clear central crossing r >= 6.0 m (pillars at |x| = 6.2 m).
 * - Fluted stone pillars, pointed Gothic arches & ribbed vaulting, and flanking oak wooden pews (ThinInstances).
 * - Tall procedural lancet stained-glass windows along both walls + grand apse Rose Window at -Z casting
 *   additive volumetric light shafts and offset floor projection decals (Y = 0.01) that sweep with the 0-24h
 *   sun/moon angle.
 * - Hanging wrought-iron chandeliers and pillar candle sconces auto-light at dusk/night with shared GlowLayer.
 */

const NAVE_HALF_W = 6.2; // inner colonnade X; closest pillars at (±6.2, ±3) -> r = 6.89 m (clear center > 6.5 m)
const AISLE_OUTER_X = 10.6; // outer stone walls (keeps total span compact inside camera maxZ = 35 m)
const APSE_Z = -17.4; // back apse wall behind the character
const ENTRY_Z = 17.6; // entrance wall behind default camera
const PILLAR_H = 6.2; // arch springing height
const VAULT_APEX_Y = 12.2;
const AISLE_CEIL_Y = 7.6;
const BAY_ZS: readonly number[] = [-15, -9, -3, 3, 9, 15];
const WINDOW_ZS: readonly number[] = [-12, -6, 0, 6, 12];

/** Builds a pointed Gothic ogival arch path from (-halfSpan, 0) up to (0, rise) and down to (+halfSpan, 0). */
function buildPointedArchPath(halfSpan: number, rise: number, stepsPerSide = 10): Vector3[] {
  const pts: Vector3[] = [];
  // Left half: x from -halfSpan -> 0, curving cleanly to a pointed apex
  for (let i = 0; i <= stepsPerSide; i++) {
    const t = i / stepsPerSide;
    const angle = t * (Math.PI * 0.42);
    const x = -halfSpan * (1 - Math.sin(angle) / Math.sin(Math.PI * 0.42));
    const y = rise * Math.pow(Math.sin(t * Math.PI * 0.5), 0.78);
    pts.push(new Vector3(x, y, 0));
  }
  // Right half: x from 0 -> +halfSpan
  for (let i = 1; i <= stepsPerSide; i++) {
    const t = i / stepsPerSide;
    const inv = 1 - t;
    const angle = inv * (Math.PI * 0.42);
    const x = halfSpan * (1 - Math.sin(angle) / Math.sin(Math.PI * 0.42));
    const y = rise * Math.pow(Math.sin(inv * Math.PI * 0.5), 0.78);
    pts.push(new Vector3(x, y, 0));
  }
  return pts;
}

/** Fluted Gothic clustered column master (base at Y = 0, capital at Y = PILLAR_H). */
function buildFlutedPillarMaster(scene: EnvironmentPresetContext['scene'], high: boolean): Mesh {
  const parts: Mesh[] = [];
  // Stepped octagonal plinth base
  const plinth = MeshBuilder.CreateCylinder(
    'env_gothic_plinth',
    { diameterTop: 1.05, diameterBottom: 1.24, height: 0.65, tessellation: 8 },
    scene
  );
  plinth.position.y = 0.325;
  parts.push(plinth);

  const torusBase = MeshBuilder.CreateCylinder(
    'env_gothic_base_ring',
    { diameterTop: 0.88, diameterBottom: 1.02, height: 0.24, tessellation: 12 },
    scene
  );
  torusBase.position.y = 0.76;
  parts.push(torusBase);

  // Core shaft
  const shaftH = PILLAR_H - 1.38;
  const core = MeshBuilder.CreateCylinder(
    'env_gothic_shaft_core',
    { diameter: 0.74, height: shaftH, tessellation: high ? 14 : 10 },
    scene
  );
  core.position.y = 0.88 + shaftH * 0.5;
  parts.push(core);

  // 8 clustered vertical colonnette ribs (Gothic fluted profile)
  const ribCount = high ? 8 : 6;
  for (let i = 0; i < ribCount; i++) {
    const a = (i / ribCount) * Math.PI * 2;
    const rib = MeshBuilder.CreateCylinder(
      `env_gothic_rib_${i}`,
      { diameter: 0.17, height: shaftH, tessellation: 6 },
      scene
    );
    rib.position.set(Math.cos(a) * 0.36, 0.88 + shaftH * 0.5, Math.sin(a) * 0.36);
    parts.push(rib);
  }

  // Moulded capital flaring toward arch springers
  const capLower = MeshBuilder.CreateCylinder(
    'env_gothic_cap_low',
    { diameterTop: 1.12, diameterBottom: 0.84, height: 0.34, tessellation: 8 },
    scene
  );
  capLower.position.y = PILLAR_H - 0.33;
  parts.push(capLower);

  const capAbacus = MeshBuilder.CreateBox(
    'env_gothic_cap_abacus',
    { width: 1.24, height: 0.18, depth: 1.24 },
    scene
  );
  capAbacus.position.y = PILLAR_H - 0.08;
  parts.push(capAbacus);

  for (const p of parts) p.bakeCurrentTransformIntoVertices();
  const merged = Mesh.MergeMeshes(parts, true, true) ?? parts[0];
  merged.name = 'env_gothic_pillar_master';
  return merged;
}

/** Wooden cathedral pew master (centered at X=0, Z=0, resting on Y=0, facing -Z). */
function buildWoodenPewMaster(scene: EnvironmentPresetContext['scene']): Mesh {
  const parts: Mesh[] = [];
  const w = 3.1;

  // Seat plank
  const seat = MeshBuilder.CreateBox('env_gothic_pew_seat', { width: w, height: 0.07, depth: 0.44 }, scene);
  seat.position.set(0, 0.46, 0.02);
  parts.push(seat);

  // Slanted backrest
  const back = MeshBuilder.CreateBox('env_gothic_pew_back', { width: w, height: 0.54, depth: 0.06 }, scene);
  back.position.set(0, 0.74, 0.24);
  back.rotation.x = 0.14;
  parts.push(back);

  // Top rail molding
  const rail = MeshBuilder.CreateBox('env_gothic_pew_rail', { width: w + 0.06, height: 0.07, depth: 0.1 }, scene);
  rail.position.set(0, 1.02, 0.27);
  parts.push(rail);

  // Kneeler board
  const kneeler = MeshBuilder.CreateBox('env_gothic_pew_kneeler', { width: w - 0.18, height: 0.05, depth: 0.16 }, scene);
  kneeler.position.set(0, 0.16, -0.26);
  parts.push(kneeler);

  // Carved Gothic end cheeks + pointed poppyhead finials
  for (const side of [-1, 1]) {
    const cheek = MeshBuilder.CreateBox(`env_gothic_pew_cheek_${side}`, { width: 0.09, height: 1.04, depth: 0.58 }, scene);
    cheek.position.set(side * (w * 0.5 + 0.02), 0.52, 0.04);
    parts.push(cheek);

    const finial = MeshBuilder.CreateCylinder(
      `env_gothic_pew_finial_${side}`,
      { diameterTop: 0.02, diameterBottom: 0.14, height: 0.22, tessellation: 4 },
      scene
    );
    finial.position.set(side * (w * 0.5 + 0.02), 1.14, 0.22);
    parts.push(finial);
  }

  // Center under-seat support leg
  const leg = MeshBuilder.CreateBox('env_gothic_pew_leg', { width: 0.08, height: 0.44, depth: 0.36 }, scene);
  leg.position.set(0, 0.22, 0.04);
  parts.push(leg);

  for (const p of parts) p.bakeCurrentTransformIntoVertices();
  const merged = Mesh.MergeMeshes(parts, true, true) ?? parts[0];
  merged.name = 'env_gothic_pew_master';
  return merged;
}

/** Draws a jewel-toned pointed Gothic lancet stained-glass window texture. */
function paintLancetWindow(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.fillStyle = '#07070c';
  ctx.fillRect(0, 0, w, h);

  const padX = w * 0.08;
  const archSpringY = h * 0.26;
  const innerW = w - padX * 2;
  const cx = w * 0.5;

  const traceLancet = (): void => {
    ctx.beginPath();
    ctx.moveTo(padX, h - padX * 0.5);
    ctx.lineTo(padX, archSpringY);
    ctx.quadraticCurveTo(padX + innerW * 0.08, h * 0.07, cx, h * 0.025);
    ctx.quadraticCurveTo(w - padX - innerW * 0.08, h * 0.07, w - padX, archSpringY);
    ctx.lineTo(w - padX, h - padX * 0.5);
    ctx.closePath();
  };

  ctx.save();
  traceLancet();
  ctx.clip();

  // Rich vertical stained-glass gradient base (sapphire -> amethyst -> ruby -> warm amber)
  const bg = ctx.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0.0, '#3b82f6');
  bg.addColorStop(0.24, '#7c3aed');
  bg.addColorStop(0.52, '#be123c');
  bg.addColorStop(0.76, '#d97706');
  bg.addColorStop(1.0, '#1d4ed8');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  // Diamond quarrel glass panes with per-cell jewel color variation
  const jewelColors = [
    '#ef4444', // ruby
    '#2563eb', // sapphire
    '#f59e0b', // amber gold
    '#9333ea', // amethyst
    '#10b981', // emerald
    '#ec4899', // rose
    '#38bdf8', // sky cobalt
    '#fbbf24', // pale gold
  ];
  const cols = 6;
  const rows = 14;
  const cellW = innerW / cols;
  const cellH = (h - archSpringY) / rows;
  for (let r = -3; r <= rows + 1; r++) {
    for (let c = 0; c <= cols; c++) {
      const ox = padX + (c + (r % 2 === 0 ? 0 : 0.5)) * cellW;
      const oy = archSpringY + r * cellH;
      const pick = Math.floor(hash2(c + 13, r + 31, 701) * jewelColors.length);
      ctx.fillStyle = jewelColors[pick];
      ctx.globalAlpha = 0.52 + hash2(c, r, 709) * 0.38;
      ctx.beginPath();
      ctx.moveTo(ox, oy - cellH * 0.52);
      ctx.lineTo(ox + cellW * 0.52, oy);
      ctx.lineTo(ox, oy + cellH * 0.52);
      ctx.lineTo(ox - cellW * 0.52, oy);
      ctx.closePath();
      ctx.fill();
      ctx.globalAlpha = 0.85;
      ctx.strokeStyle = '#090910';
      ctx.lineWidth = Math.max(1.5, w * 0.008);
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;

  // Central golden-ruby quatrefoil medallion in the lancet head
  const medY = h * 0.19;
  const medR = innerW * 0.27;
  const medGrad = ctx.createRadialGradient(cx, medY, medR * 0.1, cx, medY, medR);
  medGrad.addColorStop(0, '#fef08a');
  medGrad.addColorStop(0.5, '#f97316');
  medGrad.addColorStop(1, '#991b1b');
  ctx.fillStyle = medGrad;
  ctx.beginPath();
  ctx.arc(cx, medY, medR, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#0b0b12';
  ctx.lineWidth = w * 0.028;
  ctx.stroke();

  // Vertical stone mullions + horizontal transoms (lead cames)
  ctx.strokeStyle = '#0a0a11';
  ctx.lineWidth = w * 0.032;
  for (const frac of [0.34, 0.66]) {
    ctx.beginPath();
    ctx.moveTo(padX + innerW * frac, archSpringY);
    ctx.lineTo(padX + innerW * frac, h);
    ctx.stroke();
  }
  ctx.lineWidth = w * 0.022;
  for (const yf of [0.28, 0.46, 0.64, 0.82]) {
    ctx.beginPath();
    ctx.moveTo(padX, h * yf);
    ctx.lineTo(w - padX, h * yf);
    ctx.stroke();
  }

  // Luminous glass highlight center bloom
  const gloss = ctx.createRadialGradient(cx, h * 0.42, w * 0.05, cx, h * 0.42, h * 0.52);
  gloss.addColorStop(0, 'rgba(255, 250, 235, 0.28)');
  gloss.addColorStop(0.6, 'rgba(255, 255, 255, 0.04)');
  gloss.addColorStop(1, 'rgba(0, 0, 0, 0.35)');
  ctx.fillStyle = gloss;
  ctx.fillRect(0, 0, w, h);

  ctx.restore();

  // Heavy dark stone border around lancet arch
  traceLancet();
  ctx.strokeStyle = '#0a0a10';
  ctx.lineWidth = w * 0.055;
  ctx.stroke();
}

/** Draws a circular Gothic Rose Window texture with 12-petal radial wheel tracery. */
function paintRoseWindow(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.clearRect(0, 0, w, h);
  const cx = w * 0.5;
  const cy = h * 0.5;
  const R = w * 0.47;

  // Outer dark stone wheel backing
  ctx.fillStyle = '#090910';
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.fill();

  const petals = 12;
  const outerColors = ['#dc2626', '#2563eb', '#9333ea', '#d97706', '#0ea5e9', '#e11d48'];
  const midColors = ['#f59e0b', '#38bdf8', '#c084fc', '#fb7185', '#34d399', '#fbbf24'];

  // Outer ring of 12 trefoil lobes
  for (let i = 0; i < petals; i++) {
    const a0 = (i / petals) * Math.PI * 2;
    const a1 = ((i + 1) / petals) * Math.PI * 2;
    const am = (a0 + a1) * 0.5;
    ctx.fillStyle = outerColors[i % outerColors.length];
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, R * 0.92, a0 + 0.03, a1 - 0.03);
    ctx.closePath();
    ctx.fill();

    // Outer circular jewel oculus in each petal
    const ox = cx + Math.cos(am) * R * 0.76;
    const oy = cy + Math.sin(am) * R * 0.76;
    ctx.fillStyle = midColors[(i + 2) % midColors.length];
    ctx.beginPath();
    ctx.arc(ox, oy, R * 0.11, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#090910';
    ctx.lineWidth = w * 0.014;
    ctx.stroke();
  }

  // Middle rosette ring
  for (let i = 0; i < petals; i++) {
    const a = (i / petals) * Math.PI * 2;
    const px = cx + Math.cos(a) * R * 0.44;
    const py = cy + Math.sin(a) * R * 0.44;
    ctx.fillStyle = midColors[i % midColors.length];
    ctx.beginPath();
    ctx.arc(px, py, R * 0.13, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#090910';
    ctx.lineWidth = w * 0.016;
    ctx.stroke();
  }

  // Concentric dark stone tracery rings + 12 radial spokes
  ctx.strokeStyle = '#0b0b12';
  for (const [rf, lw] of [
    [0.95, 0.036],
    [0.62, 0.024],
    [0.30, 0.022],
  ] as const) {
    ctx.lineWidth = w * lw;
    ctx.beginPath();
    ctx.arc(cx, cy, R * rf, 0, Math.PI * 2);
    ctx.stroke();
  }

  ctx.lineWidth = w * 0.018;
  for (let i = 0; i < petals; i++) {
    const a = (i / petals) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * R * 0.18, cy + Math.sin(a) * R * 0.18);
    ctx.lineTo(cx + Math.cos(a) * R * 0.94, cy + Math.sin(a) * R * 0.94);
    ctx.stroke();
  }

  // Luminous golden-ruby center core
  const centerGrad = ctx.createRadialGradient(cx, cy, R * 0.02, cx, cy, R * 0.27);
  centerGrad.addColorStop(0, '#fef9c3');
  centerGrad.addColorStop(0.45, '#f59e0b');
  centerGrad.addColorStop(0.85, '#be123c');
  centerGrad.addColorStop(1, '#090910');
  ctx.fillStyle = centerGrad;
  ctx.beginPath();
  ctx.arc(cx, cy, R * 0.27, 0, Math.PI * 2);
  ctx.fill();
}

export function buildGothicCathedralPreset(ctx: EnvironmentPresetContext): EnvironmentPresetInstance {
  const { scene } = ctx;
  const kit = new EnvTracker(scene, ctx.rootNode);
  const high = ctx.quality === 'high';
  const rng = seededRand(8401);

  // ---------------------------------------------------------------------------
  // 1. Procedural PBR maps (dark veined marble, ashlar limestone, aged oak, wrought iron)
  // ---------------------------------------------------------------------------
  const heroSize = pbrTextureSize(ctx.quality, 'hero');
  const propSize = pbrTextureSize(ctx.quality, 'prop');

  // Dark polished veined marble nave floor
  const marbleSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_gothic_marble',
      size: heroSize,
      bumpStrength: 1.4,
      sample(u, v, t): void {
        // Large staggered marble tiles (2x2 per UV tile)
        const tiles = 2;
        const fx = u * tiles;
        const fy = v * tiles;
        const tx = Math.floor(fx);
        const ty = Math.floor(fy);
        const lx = fx - tx;
        const ly = fy - ty;
        const edgeDist = Math.min(Math.min(lx, 1 - lx), Math.min(ly, 1 - ly));
        const grout = 1 - smoothstep(0.008, 0.022, edgeDist);

        // Per-tile offset so mineral veins break naturally across slab joints
        const offU = hash2(tx, ty, 811) * 0.47;
        const offV = hash2(tx, ty, 823) * 0.47;
        const su = (u + offU) % 1;
        const sv = (v + offV) % 1;

        const warp = tileFbm(su, sv, 3, 4, 827);
        const warp2 = tileFbm(su, sv, 6, 3, 839);
        const veinField = Math.sin((su * 3 + sv * 2 + warp * 2.2) * Math.PI * 2);
        const primaryVein = Math.pow(clamp01(1 - Math.abs(veinField)), 9.5);
        const fineVein = Math.pow(clamp01(1 - Math.abs(Math.sin((su * 5 - sv * 4 + warp2 * 2.8) * Math.PI * 2))), 14);
        const vein = clamp01(primaryVein * 0.72 + fineVein * 0.45);

        const slabShade = 0.88 + hash2(tx, ty, 853) * 0.22;
        const cloud = tileFbm(su, sv, 4, 3, 857);
        // Deep charcoal-obsidian marble with pale silver-gold veining
        const baseR = (0.055 + cloud * 0.045) * slabShade;
        const baseG = (0.060 + cloud * 0.048) * slabShade;
        const baseB = (0.076 + cloud * 0.058) * slabShade;

        const goldHint = smoothstep(0.45, 0.85, warp2);
        const vR = lerp(0.46, 0.62, goldHint);
        const vG = lerp(0.47, 0.56, goldHint);
        const vB = lerp(0.52, 0.44, goldHint);

        t.r = lerp(lerp(baseR, vR, vein * 0.55), 0.025, grout);
        t.g = lerp(lerp(baseG, vG, vein * 0.55), 0.027, grout);
        t.b = lerp(lerp(baseB, vB, vein * 0.55), 0.032, grout);
        t.height = lerp(0.55 + cloud * 0.08 - vein * 0.04, 0.14, grout);
        t.roughness = lerp(0.14 + cloud * 0.1 + vein * 0.08, 0.82, grout);
        t.metallic = 0.02;
        t.ao = lerp(0.95, 0.45, grout);
      },
    })
  );
  marbleSet.setTiling(1, 1); // world-planar UVs

  // Weathered Gothic ashlar limestone
  const stoneSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_gothic_stone',
      size: propSize,
      bumpStrength: 3.1,
      sample(u, v, t): void {
        const rows = 8;
        const cols = 4;
        const fy = v * rows;
        const row = Math.floor(fy);
        const fx = (u * cols + (row % 2) * 0.5) % cols;
        const col = Math.floor(fx);
        const lx = fx - col;
        const ly = fy - row;
        const mortarX = 1 - smoothstep(0.015, 0.04, Math.min(lx, 1 - lx));
        const mortarY = 1 - smoothstep(0.03, 0.07, Math.min(ly, 1 - ly));
        const mortar = Math.max(mortarX, mortarY);

        const blockVar = 0.84 + hash2(col, row, 907) * 0.3;
        const grain = tileFbm(u, v, 12, 4, 911);
        const grime = tileFbm(u, v, 3, 3, 919);
        const base = (0.16 + grain * 0.09 - grime * 0.04) * blockVar;

        t.r = lerp(base * 0.96, 0.06, mortar);
        t.g = lerp(base * 0.95, 0.062, mortar);
        t.b = lerp(base * 1.03, 0.072, mortar);
        t.height = lerp(0.56 + grain * 0.28 + (blockVar - 1) * 0.25, 0.12, mortar);
        t.roughness = lerp(0.8 + grain * 0.14, 0.95, mortar);
        t.metallic = 0;
        t.ao = lerp(0.86 + grain * 0.14, 0.4, mortar);
      },
    })
  );

  // Dark aged ecclesiastical oak wood for pews
  const woodSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_gothic_wood',
      size: propSize,
      bumpStrength: 1.8,
      sample(u, v, t): void {
        const fiber = tileNoiseXY(u, v, 8, 64, 941) * 0.65 + tileNoiseXY(u, v, 16, 128, 947) * 0.35;
        const rings = 0.5 + 0.5 * Math.sin((u * 10 + tileFbm(u, v, 4, 3, 953) * 1.8) * Math.PI * 2);
        const shade = 0.72 + fiber * 0.28 + rings * 0.14;
        t.r = 0.13 * shade;
        t.g = 0.072 * shade;
        t.b = 0.042 * shade;
        t.height = 0.4 + fiber * 0.4 + rings * 0.15;
        t.roughness = 0.46 + (1 - fiber) * 0.2;
        t.metallic = 0;
        t.ao = 0.78 + fiber * 0.22;
      },
    })
  );

  // Hammered dark wrought iron for chandeliers & sconces
  const ironSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_gothic_iron',
      size: 256,
      bumpStrength: 1.4,
      sample(u, v, t): void {
        const ham = tileFbm(u, v, 16, 3, 971);
        const g = 0.08 + ham * 0.06;
        t.r = g * 1.04;
        t.g = g * 0.98;
        t.b = g * 0.96;
        t.height = 0.45 + ham * 0.35;
        t.roughness = 0.36 + ham * 0.22;
        t.metallic = 0.84;
        t.ao = 0.78 + ham * 0.22;
      },
    })
  );

  // Procedural stained-glass canvas textures
  const lancetTex = kit.texture(createCanvasTexture(scene, 'env_gothic_lancet_tex', 256, 512, { wrap: false }));
  paintLancetWindow(canvasContext(lancetTex), 256, 512);
  lancetTex.update(true);

  const roseTex = kit.texture(createCanvasTexture(scene, 'env_gothic_rose_tex', 512, 512, { alpha: true, wrap: false }));
  paintRoseWindow(canvasContext(roseTex), 512, 512);
  roseTex.update(true);

  // Soft volumetric light-shaft texture (colorful stained-glass spectral streaks + smooth vertical/edge fade)
  const shaftTex = kit.texture(createCanvasTexture(scene, 'env_gothic_shaft_tex', 128, 256, { alpha: true, wrap: false }));
  fillTexturePixels(shaftTex, 128, 256, (u, v, o) => {
    const edge = Math.sin(u * Math.PI);
    const edgeSoft = Math.pow(edge, 1.7);
    // v = 0 near top/window, v = 1 near floor: fade cleanly at both ends
    const vFade = smoothstep(0.0, 0.14, v) * Math.pow(1 - v, 1.35);
    const streak1 = 0.5 + 0.5 * Math.sin(u * Math.PI * 5.0);
    const streak2 = 0.5 + 0.5 * Math.cos(u * Math.PI * 3.0 + 0.7);
    const ray = (0.58 + 0.28 * streak1 + 0.14 * streak2) * edgeSoft * vFade;
    // Jewel spectrum across the beam width (sapphire -> violet -> ruby -> warm amber)
    const r = lerp(0.42, 1.0, smoothstep(0.28, 0.78, u));
    const g = lerp(0.55, 0.78, Math.sin(u * Math.PI)) * (0.65 + 0.35 * streak2);
    const b = lerp(1.0, 0.34, smoothstep(0.25, 0.82, u));
    o[0] = r * ray;
    o[1] = g * ray;
    o[2] = b * ray;
    o[3] = ray;
  });

  // Floor projection decal texture for lancet windows (soft feathered colorful stained-glass mosaic pool)
  const projTex = kit.texture(createCanvasTexture(scene, 'env_gothic_proj_tex', 256, 256, { alpha: true, wrap: false }));
  fillTexturePixels(projTex, 256, 256, (u, v, o) => {
    const dx = (u - 0.5) * 2;
    const dy = (v - 0.5) * 2;
    // Elongated pointed-arch footprint
    const archW = lerp(0.92, 0.18, smoothstep(0.25, 0.98, dy));
    const nx = dx / Math.max(0.15, archW);
    const maskX = smoothstep(1.0, 0.62, Math.abs(nx));
    const maskY = smoothstep(1.0, 0.7, Math.abs(dy));
    const mask = maskX * maskY;
    if (mask <= 0.001) {
      o[0] = o[1] = o[2] = o[3] = 0;
      return;
    }
    // Lead came shadow bars
    const barX = smoothstep(0.03, 0.08, Math.abs(Math.abs(nx) - 0.34));
    const barY = smoothstep(0.025, 0.07, Math.abs(((v * 4) % 1) - 0.5) * 2);
    const pane = (0.45 + 0.55 * barX * barY) * mask;
    // Multi-color stained-glass projection bands
    const tCol = clamp01(v * 0.85 + Math.sin(u * Math.PI * 3) * 0.12);
    const r = lerp(0.28, 1.0, smoothstep(0.18, 0.72, tCol));
    const g = lerp(0.44, 0.72, Math.sin(tCol * Math.PI)) * (0.7 + 0.3 * Math.cos(u * Math.PI * 2));
    const b = lerp(1.0, 0.22, smoothstep(0.32, 0.88, tCol));
    o[0] = r * pane;
    o[1] = g * pane;
    o[2] = b * pane;
    o[3] = pane;
  });

  // Floor projection decal texture for the circular Rose Window
  const roseProjTex = kit.texture(createCanvasTexture(scene, 'env_gothic_rose_proj_tex', 256, 256, { alpha: true, wrap: false }));
  fillTexturePixels(roseProjTex, 256, 256, (u, v, o) => {
    const dx = (u - 0.5) * 2;
    const dy = (v - 0.5) * 2;
    const rad = Math.sqrt(dx * dx + dy * dy);
    const ang = Math.atan2(dy, dx);
    const ring = smoothstep(1.0, 0.72, rad);
    if (ring <= 0.001) {
      o[0] = o[1] = o[2] = o[3] = 0;
      return;
    }
    const spoke = 0.55 + 0.45 * Math.pow(Math.abs(Math.sin(ang * 6)), 0.45);
    const concentric = 0.6 + 0.4 * Math.abs(Math.sin(rad * Math.PI * 2.5));
    const k = ring * spoke * concentric;
    const wave = 0.5 + 0.5 * Math.sin(ang * 3 + rad * 2.4);
    const r = lerp(0.95, 0.35, wave) * (rad < 0.32 ? 1.15 : 1);
    const g = lerp(0.42, 0.52, 1 - rad) + (rad < 0.28 ? 0.35 : 0);
    const b = lerp(0.32, 1.0, wave) * (rad < 0.25 ? 0.5 : 1);
    o[0] = clamp01(r) * k;
    o[1] = clamp01(g) * k;
    o[2] = clamp01(b) * k;
    o[3] = k;
  });

  const dustTex = kit.texture(createSoftParticleTexture(scene, 'env_gothic_dust_tex', false));

  // ---------------------------------------------------------------------------
  // 2. Materials
  // ---------------------------------------------------------------------------
  const floorMat = kit.material(new PBRMaterial('env_gothic_floor_mat', scene));
  applyPbrSet(floorMat, marbleSet, { bumpLevel: 0.45, environmentIntensity: 0.95 });

  const stoneMat = kit.material(new PBRMaterial('env_gothic_stone_mat', scene));
  applyPbrSet(stoneMat, stoneSet, { bumpLevel: 0.95, environmentIntensity: 0.35 });
  stoneSet.setTiling(2.5, 2.5);

  const wallMat = kit.material(new PBRMaterial('env_gothic_wall_mat', scene));
  applyPbrSet(wallMat, stoneSet, { bumpLevel: 0.9, environmentIntensity: 0.28 });

  const woodMat = kit.material(new PBRMaterial('env_gothic_wood_mat', scene));
  applyPbrSet(woodMat, woodSet, { bumpLevel: 0.75, environmentIntensity: 0.32 });

  const ironMat = kit.material(new PBRMaterial('env_gothic_iron_mat', scene));
  applyPbrSet(ironMat, ironSet, { bumpLevel: 0.7, environmentIntensity: 0.55 });

  const waxMat = kit.material(new PBRMaterial('env_gothic_wax_mat', scene));
  waxMat.albedoColor = new Color3(0.86, 0.80, 0.68);
  waxMat.roughness = 0.62;
  waxMat.metallic = 0;
  waxMat.environmentIntensity = 0.25;

  const lancetMat = kit.material(new StandardMaterial('env_gothic_lancet_mat', scene));
  lancetMat.disableLighting = true;
  lancetMat.diffuseColor = Color3.Black();
  lancetMat.emissiveTexture = lancetTex;
  lancetMat.backFaceCulling = false;

  const roseMat = kit.material(new StandardMaterial('env_gothic_rose_mat', scene));
  roseMat.disableLighting = true;
  roseMat.diffuseColor = Color3.Black();
  roseMat.emissiveTexture = roseTex;
  roseMat.opacityTexture = roseTex;
  roseMat.backFaceCulling = false;

  const flameMat = kit.material(new StandardMaterial('env_gothic_flame_mat', scene));
  flameMat.disableLighting = true;
  flameMat.diffuseColor = Color3.Black();
  flameMat.emissiveColor = new Color3(1.0, 0.68, 0.24);

  // ---------------------------------------------------------------------------
  // 3. Y = 0 Dark Polished Veined Marble Floor + Enclosure Walls & Ribbed Vaults
  // ---------------------------------------------------------------------------
  const floor = kit.mesh(
    MeshBuilder.CreateGround('env_gothic_floor', { width: AISLE_OUTER_X * 2 + 1.2, height: ENTRY_Z - APSE_Z + 1.2, subdivisions: 1 }, scene),
    { static: true, receiveShadows: true }
  );
  floor.position.set(0, 0, (ENTRY_Z + APSE_Z) * 0.5);
  applyPlanarWorldUVs(floor, 3.6);
  floor.material = floorMat;

  // Raised sanctuary dais in the far apse (z = -14.2 .. -17.4, well outside r = 6.5 m clear zone)
  const daisParts: Mesh[] = [];
  const step1 = MeshBuilder.CreateBox('env_gothic_dais_1', { width: 11.4, height: 0.22, depth: 3.4 }, scene);
  step1.position.set(0, 0.11, APSE_Z + 1.7);
  daisParts.push(step1);
  const step2 = MeshBuilder.CreateBox('env_gothic_dais_2', { width: 9.8, height: 0.22, depth: 2.6 }, scene);
  step2.position.set(0, 0.33, APSE_Z + 1.3);
  daisParts.push(step2);
  const altar = MeshBuilder.CreateBox('env_gothic_altar', { width: 3.2, height: 1.05, depth: 1.05 }, scene);
  altar.position.set(0, 0.965, APSE_Z + 1.35);
  daisParts.push(altar);
  for (const p of daisParts) p.bakeCurrentTransformIntoVertices();
  const dais = kit.mesh(Mesh.MergeMeshes(daisParts, true, true) ?? daisParts[0], { static: true, receiveShadows: true });
  dais.name = 'env_gothic_sanctuary';
  dais.material = stoneMat;

  // Outer enclosure shell (side walls, apse back wall, entry wall, vaulted nave roof + aisle ceilings)
  const shellParts: Mesh[] = [];
  const naveLen = ENTRY_Z - APSE_Z;
  const centerZ = (ENTRY_Z + APSE_Z) * 0.5;

  // East & West outer walls
  for (const side of [-1, 1]) {
    const wall = MeshBuilder.CreateBox(
      `env_gothic_side_wall_${side}`,
      { width: 0.7, height: AISLE_CEIL_Y + 2.4, depth: naveLen + 0.8 },
      scene
    );
    wall.position.set(side * (AISLE_OUTER_X + 0.35), (AISLE_CEIL_Y + 2.4) * 0.5, centerZ);
    shellParts.push(wall);

    // Upper clerestory wall between nave arches and outer roof
    const clere = MeshBuilder.CreateBox(
      `env_gothic_clere_${side}`,
      { width: 0.55, height: 5.2, depth: naveLen + 0.8 },
      scene
    );
    clere.position.set(side * (NAVE_HALF_W + 0.25), PILLAR_H + 3.4, centerZ);
    shellParts.push(clere);

    // Side aisle ceiling slab
    const aisleRoof = MeshBuilder.CreateBox(
      `env_gothic_aisle_ceil_${side}`,
      { width: AISLE_OUTER_X - NAVE_HALF_W + 0.8, height: 0.45, depth: naveLen + 0.8 },
      scene
    );
    aisleRoof.position.set(side * ((AISLE_OUTER_X + NAVE_HALF_W) * 0.5), AISLE_CEIL_Y + 0.2, centerZ);
    shellParts.push(aisleRoof);
  }

  // Back apse wall (-Z) & front entrance wall (+Z)
  for (const zWall of [APSE_Z - 0.35, ENTRY_Z + 0.35]) {
    const endWall = MeshBuilder.CreateBox(
      `env_gothic_end_wall_${zWall}`,
      { width: AISLE_OUTER_X * 2 + 1.4, height: VAULT_APEX_Y + 1.2, depth: 0.7 },
      scene
    );
    endWall.position.set(0, (VAULT_APEX_Y + 1.2) * 0.5, zWall);
    shellParts.push(endWall);
  }

  // Pointed nave vault roof shell (extruded along Z from the pointed arch profile)
  const vaultProfile = buildPointedArchPath(NAVE_HALF_W + 0.4, VAULT_APEX_Y - PILLAR_H + 0.35, 10);
  const vaultPaths: Vector3[][] = [];
  const vaultSteps = 12;
  for (let i = 0; i <= vaultSteps; i++) {
    const z = lerp(APSE_Z - 0.2, ENTRY_Z + 0.2, i / vaultSteps);
    vaultPaths.push(vaultProfile.map((p) => new Vector3(p.x, PILLAR_H + p.y, z)));
  }
  const vaultShell = MeshBuilder.CreateRibbon(
    'env_gothic_vault_shell',
    { pathArray: vaultPaths, sideOrientation: Mesh.DOUBLESIDE },
    scene
  );
  shellParts.push(vaultShell);

  for (const p of shellParts) p.bakeCurrentTransformIntoVertices();
  const enclosure = kit.mesh(Mesh.MergeMeshes(shellParts, true, true) ?? shellParts[0], { static: true });
  enclosure.name = 'env_gothic_enclosure';
  enclosure.material = wallMat;

  // ---------------------------------------------------------------------------
  // 4. Fluted Pillars, Pointed Gothic Arches, Vault Ribs & Flanking Wooden Pews (ThinInstances)
  // ---------------------------------------------------------------------------
  const pillarMaster = kit.mesh(buildFlutedPillarMaster(scene, high), { static: true, receiveShadows: true });
  pillarMaster.material = stoneMat;
  const pillarSpecs: ThinInstanceSpec[] = [];
  for (const z of BAY_ZS) {
    for (const side of [-1, 1]) {
      pillarSpecs.push({ matrix: Matrix.Translation(side * NAVE_HALF_W, 0, z) });
      // Wall responds / engaged pilasters on outer aisle walls
      pillarSpecs.push({
        matrix: composeInstance(new Vector3(0.72, 1.0, 0.72), 0, 0, 0, new Vector3(side * (AISLE_OUTER_X - 0.15), 0, z)),
      });
    }
  }
  setThinInstances(pillarMaster, pillarSpecs, false);

  // Transverse nave pointed arches (ThinInstances across bays)
  const transversePath = buildPointedArchPath(NAVE_HALF_W, VAULT_APEX_Y - PILLAR_H, high ? 12 : 8);
  const transverseArch = kit.mesh(
    MeshBuilder.CreateTube(
      'env_gothic_transverse_arch',
      { path: transversePath, radius: 0.34, tessellation: high ? 8 : 6 },
      scene
    ),
    { static: true }
  );
  transverseArch.material = stoneMat;
  setThinInstances(
    transverseArch,
    BAY_ZS.map((z) => ({ matrix: Matrix.Translation(0, PILLAR_H, z) })),
    false
  );

  // Longitudinal arcade pointed arches connecting adjacent pillars along Z (ThinInstances)
  const arcadePath = buildPointedArchPath(3.0, 2.35, 8);
  const arcadeArch = kit.mesh(
    MeshBuilder.CreateTube(
      'env_gothic_arcade_arch',
      { path: arcadePath, radius: 0.26, tessellation: 6 },
      scene
    ),
    { static: true }
  );
  arcadeArch.material = stoneMat;
  const arcadeSpecs: ThinInstanceSpec[] = [];
  for (let i = 0; i < BAY_ZS.length - 1; i++) {
    const midZ = (BAY_ZS[i] + BAY_ZS[i + 1]) * 0.5;
    for (const side of [-1, 1]) {
      arcadeSpecs.push({
        matrix: composeInstance(1, Math.PI * 0.5, 0, 0, new Vector3(side * NAVE_HALF_W, PILLAR_H - 0.1, midZ)),
      });
    }
  }
  setThinInstances(arcadeArch, arcadeSpecs, false);

  // Diagonal groin ribs crossing each nave bay vault (ThinInstances)
  const bayDiagHalf = Math.sqrt(NAVE_HALF_W * NAVE_HALF_W + 3.0 * 3.0);
  const diagPath = buildPointedArchPath(bayDiagHalf, VAULT_APEX_Y - PILLAR_H, 8);
  const diagRib = kit.mesh(
    MeshBuilder.CreateTube('env_gothic_diag_rib', { path: diagPath, radius: 0.18, tessellation: 6 }, scene),
    { static: true }
  );
  diagRib.material = stoneMat;
  const diagYaw = Math.atan2(3.0, NAVE_HALF_W);
  const diagSpecs: ThinInstanceSpec[] = [];
  for (let i = 0; i < BAY_ZS.length - 1; i++) {
    const midZ = (BAY_ZS[i] + BAY_ZS[i + 1]) * 0.5;
    diagSpecs.push({ matrix: composeInstance(1, diagYaw, 0, 0, new Vector3(0, PILLAR_H, midZ)) });
    diagSpecs.push({ matrix: composeInstance(1, -diagYaw, 0, 0, new Vector3(0, PILLAR_H, midZ)) });
  }
  setThinInstances(diagRib, diagSpecs, false);

  // Wooden Pews flanking the central walkway (ThinInstances, strictly outside r = 6.2 m clear center)
  const pewMaster = kit.mesh(buildWoodenPewMaster(scene), { static: true, receiveShadows: true });
  pewMaster.material = woodMat;
  const pewSpecs: ThinInstanceSpec[] = [];
  // Side aisle flanking pews along the full length (x = ±8.3 m, inner edge at |x| = 6.7 m -> clear center preserved)
  const aislePewZs = [-13.2, -10.8, -8.4, -5.0, -2.6, 2.6, 5.0, 8.4, 10.8, 13.2];
  for (const z of aislePewZs) {
    for (const side of [-1, 1]) {
      pewSpecs.push({ matrix: Matrix.Translation(side * 8.35, 0, z) });
    }
  }
  // Nave front & back flanking pews (|z| >= 8.2 m, flanking central walkway at x = ±3.85 m -> r >= 9.0 m)
  for (const z of [-12.0, -9.8, 8.2, 10.4, 12.6, 14.8]) {
    for (const side of [-1, 1]) {
      pewSpecs.push({ matrix: Matrix.Translation(side * 3.85, 0, z) });
    }
  }
  setThinInstances(pewMaster, pewSpecs, false);

  // ---------------------------------------------------------------------------
  // 5. Stained-Glass Windows (Side Lancets + Grand Apse Rose Window)
  // ---------------------------------------------------------------------------
  const probeMeshes: AbstractMesh[] = [];

  // Side lancet windows (left & right outer walls)
  const winW = 2.6;
  const winH = 5.4;
  const winCenterY = 4.4;

  // Stone pointed frame molding around lancet windows (ThinInstances)
  const frameMaster = kit.mesh(
    (() => {
      const pL = MeshBuilder.CreateBox('env_gothic_wf_l', { width: 0.26, height: winH + 0.3, depth: 0.36 }, scene);
      pL.position.set(-winW * 0.5 - 0.1, 0, 0);
      const pR = MeshBuilder.CreateBox('env_gothic_wf_r', { width: 0.26, height: winH + 0.3, depth: 0.36 }, scene);
      pR.position.set(winW * 0.5 + 0.1, 0, 0);
      const sill = MeshBuilder.CreateBox('env_gothic_wf_sill', { width: winW + 0.55, height: 0.28, depth: 0.52 }, scene);
      sill.position.set(0, -winH * 0.5 - 0.1, 0);
      const head = MeshBuilder.CreateBox('env_gothic_wf_head', { width: winW + 0.55, height: 0.28, depth: 0.42 }, scene);
      head.position.set(0, winH * 0.5 + 0.1, 0);
      for (const m of [pL, pR, sill, head]) m.bakeCurrentTransformIntoVertices();
      const merged = Mesh.MergeMeshes([pL, pR, sill, head], true, true) ?? pL;
      merged.name = 'env_gothic_winframe_master';
      return merged;
    })(),
    { static: true }
  );
  frameMaster.material = stoneMat;
  const frameSpecs: ThinInstanceSpec[] = [];

  for (const side of [-1, 1] as const) {
    for (let i = 0; i < WINDOW_ZS.length; i++) {
      const wz = WINDOW_ZS[i];
      const pane = kit.mesh(
        MeshBuilder.CreatePlane(`env_gothic_lancet_${side > 0 ? 'e' : 'w'}_${i}`, { width: winW, height: winH }, scene),
        { static: true }
      );
      pane.position.set(side * (AISLE_OUTER_X - 0.08), winCenterY, wz);
      pane.rotation.y = side > 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
      pane.material = lancetMat;
      ctx.glow.include(pane);
      if (i === 1 || i === 2 || i === 3) probeMeshes.push(pane);

      frameSpecs.push({
        matrix: composeInstance(
          1,
          side > 0 ? Math.PI * 0.5 : -Math.PI * 0.5,
          0,
          0,
          new Vector3(side * (AISLE_OUTER_X - 0.14), winCenterY, wz)
        ),
      });
    }
  }

  // 3 Apse lower lancet windows behind altar
  for (let i = 0; i < 3; i++) {
    const wx = (i - 1) * 3.1;
    const apseWin = kit.mesh(
      MeshBuilder.CreatePlane(`env_gothic_apse_lancet_${i}`, { width: 1.85, height: 3.6 }, scene),
      { static: true }
    );
    apseWin.position.set(wx, 3.3, APSE_Z + 0.08);
    apseWin.rotation.y = Math.PI;
    apseWin.material = lancetMat;
    ctx.glow.include(apseWin);
  }
  setThinInstances(frameMaster, frameSpecs, false);

  // Grand Apse Rose Window (-Z wall, directly visible behind the character)
  const roseRadius = 2.65;
  const roseCenterY = 8.15;
  const roseMesh = kit.mesh(
    MeshBuilder.CreateDisc('env_gothic_rose_window', { radius: roseRadius, tessellation: high ? 40 : 28 }, scene),
    { static: true }
  );
  roseMesh.position.set(0, roseCenterY, APSE_Z + 0.12);
  roseMesh.rotation.y = Math.PI;
  roseMesh.material = roseMat;
  ctx.glow.include(roseMesh);
  probeMeshes.push(roseMesh);

  // Carved stone torus frame around the Rose Window
  const roseFrame = kit.mesh(
    MeshBuilder.CreateTorus(
      'env_gothic_rose_frame',
      { diameter: roseRadius * 2 + 0.22, thickness: 0.36, tessellation: high ? 32 : 20 },
      scene
    ),
    { static: true }
  );
  roseFrame.position.set(0, roseCenterY, APSE_Z + 0.18);
  roseFrame.rotation.x = Math.PI * 0.5;
  roseFrame.material = stoneMat;

  // ---------------------------------------------------------------------------
  // 6. Fake Volumetric Stained-Glass Light Shafts + Sweeping Floor Projections (Y = 0.01)
  // ---------------------------------------------------------------------------
  const shaftMat = kit.material(new StandardMaterial('env_gothic_shaft_mat', scene));
  shaftMat.disableLighting = true;
  shaftMat.diffuseColor = Color3.Black();
  shaftMat.emissiveTexture = shaftTex;
  shaftMat.opacityTexture = shaftTex;
  shaftMat.alphaMode = Constants.ALPHA_ADD;
  shaftMat.backFaceCulling = false;
  shaftMat.disableDepthWrite = true;

  const projMat = kit.material(new StandardMaterial('env_gothic_proj_mat', scene));
  projMat.disableLighting = true;
  projMat.diffuseColor = Color3.Black();
  projMat.emissiveTexture = projTex;
  projMat.opacityTexture = projTex;
  projMat.alphaMode = Constants.ALPHA_ADD;
  projMat.backFaceCulling = true;

  const roseProjMat = kit.material(new StandardMaterial('env_gothic_rose_proj_mat', scene));
  roseProjMat.disableLighting = true;
  roseProjMat.diffuseColor = Color3.Black();
  roseProjMat.emissiveTexture = roseProjTex;
  roseProjMat.opacityTexture = roseProjTex;
  roseProjMat.alphaMode = Constants.ALPHA_ADD;
  roseProjMat.backFaceCulling = true;

  /** Builds a crossed-plane volumetric beam whose origin sits at the top (window) and extends downward to -Y (length 1). */
  const createShaftMesh = (name: string, topW: number, bottomW: number): Mesh => {
    const mkQuad = (rotY: number): Mesh => {
      const m = MeshBuilder.CreatePlane(`${name}_${rotY}`, { width: 1, height: 1 }, scene);
      // Taper top vs bottom and place pivot at top edge (y = 0 -> y = -1)
      const pos = m.getVerticesData('position');
      if (pos) {
        for (let i = 0; i < pos.length; i += 3) {
          const isBottom = pos[i + 1] < 0;
          pos[i] *= isBottom ? bottomW : topW;
          pos[i + 1] = isBottom ? -1 : 0;
        }
        m.setVerticesData('position', pos);
      }
      m.rotation.y = rotY;
      m.bakeCurrentTransformIntoVertices();
      return m;
    };
    const a = mkQuad(0);
    const b = mkQuad(Math.PI * 0.5);
    const merged = Mesh.MergeMeshes([a, b], true, true) ?? a;
    merged.name = name;
    return merged;
  };

  interface WindowShaftRig {
    readonly side: -1 | 1; // -1 = West wall, +1 = East wall
    readonly origin: Vector3;
    readonly pivot: TransformNode;
    readonly shaft: Mesh;
    readonly floorDecal: Mesh;
  }

  const windowShaftRigs: WindowShaftRig[] = [];
  const activeShaftZs = high ? WINDOW_ZS : [-12, 0, 12];
  for (const side of [-1, 1] as const) {
    for (let i = 0; i < activeShaftZs.length; i++) {
      const wz = activeShaftZs[i];
      const origin = new Vector3(side * (AISLE_OUTER_X - 0.15), winCenterY + 1.1, wz);
      const pivot = new TransformNode(`env_gothic_shaft_piv_${side}_${i}`, scene);
      pivot.parent = ctx.rootNode;
      pivot.position.copyFrom(origin);
      pivot.rotationQuaternion = Quaternion.Identity();
      kit.onDispose(() => {
        if (!pivot.isDisposed()) pivot.dispose();
      });

      const shaft = kit.mesh(createShaftMesh(`env_gothic_shaft_${side}_${i}`, 2.1, 3.8));
      shaft.parent = pivot;
      shaft.material = shaftMat;
      shaft.renderingGroupId = 0;

      const floorDecal = kit.mesh(
        MeshBuilder.CreateGround(`env_gothic_proj_${side}_${i}`, { width: 3.1, height: 4.8, subdivisions: 1 }, scene)
      );
      floorDecal.material = projMat;
      markFloorOverlay(floorDecal, 0.01, projMat);

      windowShaftRigs.push({ side, origin, pivot, shaft, floorDecal });
    }
  }

  // Rose Window shaft + circular floor projection sweeping along the central nave
  const roseOrigin = new Vector3(0, roseCenterY, APSE_Z + 0.2);
  const rosePivot = new TransformNode('env_gothic_rose_shaft_piv', scene);
  rosePivot.parent = ctx.rootNode;
  rosePivot.position.copyFrom(roseOrigin);
  rosePivot.rotationQuaternion = Quaternion.Identity();
  kit.onDispose(() => {
    if (!rosePivot.isDisposed()) rosePivot.dispose();
  });
  const roseShaft = kit.mesh(createShaftMesh('env_gothic_rose_shaft', 3.4, 5.6));
  roseShaft.parent = rosePivot;
  roseShaft.material = shaftMat;

  const roseDecal = kit.mesh(
    MeshBuilder.CreateGround('env_gothic_rose_proj', { width: 6.2, height: 6.2, subdivisions: 1 }, scene)
  );
  roseDecal.material = roseProjMat;
  markFloorOverlay(roseDecal, 0.011, roseProjMat);

  // ---------------------------------------------------------------------------
  // 7. Hanging Wrought-Iron Chandeliers & Pillar Candle Sconces (GlowLayer on flames)
  // ---------------------------------------------------------------------------
  const buildChandelierIronMaster = (): Mesh => {
    const parts: Mesh[] = [];
    const ring = MeshBuilder.CreateTorus(
      'env_gothic_chand_ring',
      { diameter: 2.3, thickness: 0.08, tessellation: 20 },
      scene
    );
    parts.push(ring);

    // 4 radial iron spokes + center hub + suspension chain rod up to vault
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2;
      const spoke = MeshBuilder.CreateCylinder('env_gothic_chand_spoke', { diameter: 0.04, height: 2.26, tessellation: 5 }, scene);
      spoke.rotation.z = Math.PI * 0.5;
      spoke.rotation.y = a;
      parts.push(spoke);

      // Diagonal hanger rods
      const hanger = MeshBuilder.CreateCylinder('env_gothic_chand_hang', { diameter: 0.025, height: 2.35, tessellation: 5 }, scene);
      hanger.position.set(Math.cos(a) * 0.58, 1.0, Math.sin(a) * 0.58);
      hanger.rotation.z = Math.cos(a) * 0.48;
      hanger.rotation.x = -Math.sin(a) * 0.48;
      parts.push(hanger);
    }

    const chain = MeshBuilder.CreateCylinder('env_gothic_chand_chain', { diameter: 0.045, height: 5.4, tessellation: 6 }, scene);
    chain.position.y = 4.65;
    parts.push(chain);

    // 8 drip pans around the ring
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      const pan = MeshBuilder.CreateCylinder('env_gothic_chand_pan', { diameter: 0.16, height: 0.04, tessellation: 8 }, scene);
      pan.position.set(Math.cos(a) * 1.15, 0.06, Math.sin(a) * 1.15);
      parts.push(pan);
    }

    for (const p of parts) p.bakeCurrentTransformIntoVertices();
    const merged = Mesh.MergeMeshes(parts, true, true) ?? parts[0];
    merged.name = 'env_gothic_chandelier_iron';
    return merged;
  };

  const chandelierPositions: readonly Vector3[] = [
    new Vector3(-3.3, 5.5, -8.5),
    new Vector3(3.3, 5.5, -8.5),
    new Vector3(-3.3, 5.5, 8.5),
    new Vector3(3.3, 5.5, 8.5),
  ];

  const chandelierIron = kit.mesh(buildChandelierIronMaster(), { static: true });
  chandelierIron.material = ironMat;
  setThinInstances(
    chandelierIron,
    chandelierPositions.map((p) => ({ matrix: Matrix.Translation(p.x, p.y, p.z) })),
    false
  );

  // Pillar wrought-iron sconce brackets (ThinInstances)
  const sconceBracket = kit.mesh(
    (() => {
      const arm = MeshBuilder.CreateBox('env_gothic_sc_arm', { width: 0.42, height: 0.05, depth: 0.06 }, scene);
      arm.position.set(0.21, 0, 0);
      const back = MeshBuilder.CreateBox('env_gothic_sc_back', { width: 0.06, height: 0.34, depth: 0.14 }, scene);
      const bar = MeshBuilder.CreateBox('env_gothic_sc_bar', { width: 0.06, height: 0.05, depth: 0.36 }, scene);
      bar.position.set(0.38, 0.04, 0);
      for (const m of [arm, back, bar]) m.bakeCurrentTransformIntoVertices();
      const merged = Mesh.MergeMeshes([arm, back, bar], true, true) ?? arm;
      merged.name = 'env_gothic_sconce_iron';
      return merged;
    })(),
    { static: true }
  );
  sconceBracket.material = ironMat;

  const candleBody = kit.mesh(
    MeshBuilder.CreateCylinder('env_gothic_candle_wax', { diameter: 0.065, height: 0.28, tessellation: 6 }, scene),
    { static: true }
  );
  candleBody.material = waxMat;

  const flameMaster = kit.mesh(
    MeshBuilder.CreateSphere('env_gothic_candle_flame', { diameterX: 0.075, diameterY: 0.17, diameterZ: 0.075, segments: 5 }, scene),
    { static: true }
  );
  flameMaster.material = flameMat;
  ctx.glow.include(flameMaster);

  const sconceSpecs: ThinInstanceSpec[] = [];
  const waxSpecs: ThinInstanceSpec[] = [];
  const flameSpecs: ThinInstanceSpec[] = [];

  // Chandelier candles (8 per chandelier)
  for (const cp of chandelierPositions) {
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      const cx = cp.x + Math.cos(a) * 1.15;
      const cz = cp.z + Math.sin(a) * 1.15;
      const hScale = 0.85 + rng() * 0.35;
      waxSpecs.push({ matrix: composeInstance(new Vector3(1, hScale, 1), 0, 0, 0, new Vector3(cx, cp.y + 0.08 + 0.14 * hScale, cz)) });
      flameSpecs.push({ matrix: Matrix.Translation(cx, cp.y + 0.08 + 0.28 * hScale + 0.08, cz) });
    }
  }

  // Pillar sconce candles (inner face of every nave pillar)
  for (const z of BAY_ZS) {
    for (const side of [-1, 1]) {
      const px = side * (NAVE_HALF_W - 0.44);
      const yaw = side > 0 ? Math.PI : 0;
      const inward = -side;
      sconceSpecs.push({ matrix: composeInstance(1, yaw, 0, 0, new Vector3(px, 2.35, z)) });
      for (const dz of [-0.14, 0, 0.14]) {
        const cx = px + inward * 0.38;
        const cz = z + dz;
        const hScale = dz === 0 ? 1.05 : 0.82;
        waxSpecs.push({ matrix: composeInstance(new Vector3(0.85, hScale, 0.85), 0, 0, 0, new Vector3(cx, 2.4 + 0.14 * hScale, cz)) });
        flameSpecs.push({ matrix: Matrix.Translation(cx, 2.4 + 0.28 * hScale + 0.075, cz) });
      }
    }
  }

  // Altar candelabra candles in far apse
  for (const ax of [-1.25, -0.95, 0.95, 1.25]) {
    waxSpecs.push({ matrix: composeInstance(new Vector3(0.9, 1.35, 0.9), 0, 0, 0, new Vector3(ax, 1.68, APSE_Z + 1.35)) });
    flameSpecs.push({ matrix: Matrix.Translation(ax, 1.96, APSE_Z + 1.35) });
  }

  setThinInstances(sconceBracket, sconceSpecs, false);
  setThinInstances(candleBody, waxSpecs, false);
  setThinInstances(flameMaster, flameSpecs, false);

  // Warm local candlelight pools scoped ONLY to cathedral architecture (keeps central character key neutral!)
  const archMeshes: AbstractMesh[] = [floor, dais, enclosure, pillarMaster, transverseArch, arcadeArch, pewMaster];
  const candleLights: PointLight[] = [];
  const lightPositions = high
    ? [
        new Vector3(-3.3, 4.9, -8.5),
        new Vector3(3.3, 4.9, -8.5),
        new Vector3(0, 4.9, 8.5),
      ]
    : [new Vector3(0, 5.2, -7.5)];
  lightPositions.forEach((pos, idx) => {
    const l = kit.light(new PointLight(`env_gothic_candle_light_${idx}`, pos, scene));
    l.diffuse = new Color3(1.0, 0.66, 0.28);
    l.specular = new Color3(1.0, 0.72, 0.36);
    l.range = 17;
    l.intensity = 0;
    l.includedOnlyMeshes = archMeshes;
    candleLights.push(l);
  });

  // ---------------------------------------------------------------------------
  // 8. Gentle Floating Incense / Dust Motes in Light Shafts (GPU->CPU fallback)
  // ---------------------------------------------------------------------------
  const dust = kit.particles(createEnvParticles('env_gothic_dust', high ? 130 : 60, scene, ctx.quality));
  dust.particleTexture = dustTex;
  dust.emitter = new Vector3(0, 3.2, 0);
  dust.minEmitBox = new Vector3(-7.5, -2.4, -10);
  dust.maxEmitBox = new Vector3(7.5, 4.2, 10);
  dust.color1 = new Color4(0.95, 0.88, 0.78, 0.22);
  dust.color2 = new Color4(0.72, 0.78, 1.0, 0.16);
  dust.colorDead = new Color4(0.8, 0.8, 0.9, 0);
  dust.minSize = 0.018;
  dust.maxSize = 0.045;
  dust.minLifeTime = 4.5;
  dust.maxLifeTime = 9.0;
  dust.direction1 = new Vector3(-0.08, -0.04, -0.08);
  dust.direction2 = new Vector3(0.08, 0.09, 0.08);
  dust.minEmitPower = 0.05;
  dust.maxEmitPower = 0.15;
  dust.blendMode = ParticleSystem.BLENDMODE_ADD;
  dust.emitRate = 0;
  dust.start();

  kit.freezeStatics();

  // Reusable math temporaries (zero per-frame GC churn)
  const downAxis = new Vector3(0, -1, 0);
  const rayDir = new Vector3();
  const white = new Color3(1, 1, 1);

  return {
    id: 'gothic_cathedral',
    probeRenderMeshes: (): readonly AbstractMesh[] => probeMeshes,
    update(
      _dt: number,
      elapsedSec: number,
      lighting: TimeOfDayLighting,
      quality: EnvironmentQualityMode,
      dim: number
    ): void {
      const q = quality === 'high' ? 1 : 0.55;
      const xray = dim < 0.72 ? 0 : 1;

      // Candle & chandelier dusk/night auto-light (17:30-06:30) with gentle sanctuary flicker
      const duskNight = hourWindow(lighting.hour, 17.5, 6.5, 1.6);
      const flicker =
        0.92 +
        0.05 * Math.sin(elapsedSec * 6.7) +
        0.03 * Math.sin(elapsedSec * 14.3 + 1.1);
      const candleStrength = (0.12 + duskNight * 1.15) * flicker * dim;

      flameMat.emissiveColor = new Color3(1.15 * candleStrength, 0.72 * candleStrength, 0.24 * candleStrength);
      for (let i = 0; i < candleLights.length; i++) {
        const phase = 0.94 + 0.06 * Math.sin(elapsedSec * (5.8 + i * 1.7) + i * 2.1);
        candleLights[i].intensity = (0.14 + duskNight * 1.65) * phase * dim;
      }

      // Stained-glass brightness responds to 0-24h sun/moon elevation
      const sunActive = lighting.dayFactor >= 0.25;
      const celestial = sunActive ? lighting.sunDirection : lighting.moonDirection;
      const elev = Math.max(0.24, Math.abs(celestial.y));
      const glassGain = lerp(0.46, 1.38, lighting.dayFactor) * (0.85 + 0.15 * Math.min(1, elev * 1.4)) * dim;
      lancetTex.level = glassGain;
      roseTex.level = glassGain * 1.08;

      // Tint glass glow warmer at golden hour, cool sapphire under moonlight
      const glassTint = sunActive
        ? Color3.Lerp(new Color3(0.95, 0.92, 1.0), new Color3(1.12, 0.78, 0.56), lighting.goldenFactor)
        : new Color3(0.54, 0.68, 1.05);
      setGlowTint(lancetMat, scaledColor(glassTint, glassGain * 0.78));
      setGlowTint(roseMat, scaledColor(glassTint, glassGain * 0.92));

      // Shared GlowLayer intensity (flames + stained glass)
      ctx.glow.setIntensity((0.42 + duskNight * 0.44 + lighting.goldenFactor * 0.18) * dim);

      // Volumetric light shafts + sweeping offset floor projection decals following sun/moon angle
      // Inward horizontal direction from the sunlit/moonlit side of the cathedral
      const azX = celestial.x;
      const azZ = celestial.z;
      const baseShaftGain = (sunActive ? lerp(0.14, 0.34, lighting.dayFactor) : 0.14) * dim;
      const baseProjGain = (sunActive ? lerp(0.18, 0.48, lighting.dayFactor) : 0.18) * dim;

      // Tint shafts & floor projections softly toward golden amber at dawn/dusk or silver-blue at night
      const beamColor = sunActive
        ? Color3.Lerp(new Color3(1.0, 0.96, 0.95), new Color3(1.15, 0.78, 0.55), lighting.goldenFactor)
        : new Color3(0.48, 0.66, 1.0);
      shaftMat.emissiveColor = Color3.Black();
      shaftTex.level = 1.0;
      projTex.level = 1.0;
      roseProjTex.level = 1.0;

      // Determine how strongly East (+X) vs West (-X) windows catch the celestial light
      const eastWeight = clamp01(0.32 + azX * 0.95);
      const westWeight = clamp01(0.32 - azX * 0.95);

      for (const rig of windowShaftRigs) {
        const sideW = rig.side > 0 ? eastWeight : westWeight;
        const inwardX = -rig.side * (0.48 + 0.55 * (1 - elev));
        const sweepZ = clamp01(Math.abs(azZ)) * Math.sign(azZ) * -0.35;
        rayDir.set(inwardX, -Math.max(0.42, elev * 1.05), sweepZ).normalize();

        // Hit point on the marble floor (Y = 0.01)
        const distToFloor = (rig.origin.y - 0.01) / Math.max(0.2, -rayDir.y);
        const clampedDist = Math.min(18.5, Math.max(4.5, distToFloor));
        const hitX = rig.origin.x + rayDir.x * clampedDist;
        const hitZ = rig.origin.z + rayDir.z * clampedDist;

        Quaternion.FromUnitVectorsToRef(downAxis, rayDir, rig.pivot.rotationQuaternion!);
        rig.shaft.scaling.set(1, clampedDist, 1);

        const sVis = baseShaftGain * sideW * (0.85 + 0.15 * beamColor.r);
        rig.shaft.visibility = sVis;
        rig.shaft.setEnabled(sVis > 0.008);

        // Floor projection decal slides smoothly across the marble floor
        const clampedHitX = Math.max(-AISLE_OUTER_X + 1.4, Math.min(AISLE_OUTER_X - 1.4, hitX));
        const clampedHitZ = Math.max(APSE_Z + 2.0, Math.min(ENTRY_Z - 2.0, hitZ));
        rig.floorDecal.position.set(clampedHitX, 0.01, clampedHitZ);
        rig.floorDecal.rotation.y = Math.atan2(rayDir.x, rayDir.z);
        const stretch = 1 + (1 - elev) * 0.75;
        rig.floorDecal.scaling.set(1.05, 1, stretch);

        const pVis = baseProjGain * sideW;
        rig.floorDecal.visibility = pVis;
        rig.floorDecal.setEnabled(pVis > 0.008);
      }

      // Rose Window shaft + sweeping floor projection along the central nave
      const roseInwardZ = 0.58 + 0.42 * (1 - elev);
      const roseSweepX = -azX * 0.52;
      rayDir.set(roseSweepX, -Math.max(0.44, elev * 0.95), roseInwardZ).normalize();
      const roseDist = Math.min(20, (roseOrigin.y - 0.011) / Math.max(0.22, -rayDir.y));
      Quaternion.FromUnitVectorsToRef(downAxis, rayDir, rosePivot.rotationQuaternion!);
      roseShaft.scaling.set(1, roseDist, 1);
      const roseVis = baseShaftGain * 1.15;
      roseShaft.visibility = roseVis;
      roseShaft.setEnabled(roseVis > 0.008);

      const roseHitX = Math.max(-NAVE_HALF_W + 1.5, Math.min(NAVE_HALF_W - 1.5, roseOrigin.x + rayDir.x * roseDist));
      const roseHitZ = Math.max(APSE_Z + 3.5, Math.min(6.0, roseOrigin.z + rayDir.z * roseDist));
      roseDecal.position.set(roseHitX, 0.011, roseHitZ);
      roseDecal.rotation.y = Math.atan2(rayDir.x, rayDir.z);
      roseDecal.scaling.set(1.0, 1, 1 + (1 - elev) * 0.55);
      roseDecal.visibility = baseProjGain * 1.1;
      roseDecal.setEnabled(baseProjGain > 0.008);

      // Subtle floating dust motes catching light beams
      dust.emitRate = Math.round(14 * (0.4 + lighting.dayFactor * 0.6) * q * xray);

      // X-Ray backdrop dimming response
      const c = scaledColor(white, dim);
      floorMat.albedoColor = c;
      stoneMat.albedoColor = c;
      wallMat.albedoColor = c;
      woodMat.albedoColor = c;
      ironMat.albedoColor = c;
      floorMat.environmentIntensity = lerp(0.75, 1.05, lighting.dayFactor) * dim;
    },
    setQuality(_quality: EnvironmentQualityMode): void {
      // Dust density adapts via update(); geometry/texture resolution updates on next preset switch
    },
    dispose(): void {
      kit.disposeAll();
    },
  };
}
