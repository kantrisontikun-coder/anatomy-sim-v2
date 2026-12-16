import {
  AbstractMesh,
  Color3,
  DynamicTexture,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  StandardMaterial,
  Vector3,
} from '@babylonjs/core';
import type { BackgroundPreset } from '../../types';
import { setGlowTint } from '../shared/envGlow';
import { applyPlanarWorldUVs, EnvTracker, hourWindow, markFloorOverlay, scaledColor } from '../shared/envSceneKit';
import {
  applyPbrSet,
  canvasContext,
  createCanvasTexture,
  createProceduralPbr,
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
 * High-tech Anatomical Inspection Bay (preset id `studio`, shown as the Lab in the scene switcher).
 * Neutral clinical palette (matte white, brushed silver, dark glass) so organ / wound colors stay accurate.
 * Y = 0 semi-gloss epoxy floor + radial measurement rings (Y = 0.008), curved cleanroom cove walls, overhead softbox
 * rings/strips (specular highlights through the IBL probe), animated ECG/vitals monitors on the back wall.
 * 0-24h: daylight via skylight + back window by day -> Darkroom Inspection Mode at night (see SkyAndIblSystem).
 */

const ROOM_R = 11.6; // wall radius (FPS arena corners reach ~10.6 m)
const WALL_H = 5.4;
const CEIL_Y = 6.4;
const SKYLIGHT_R = 4.2;
const BACK = -Math.PI / 2; // azimuth of the -Z back wall (behind the character from the default camera)

interface ThemeTones {
  readonly floor: number;
  readonly wall: number;
  readonly line: Color3;
  readonly lineEmissive: number;
}

function themeTones(theme: BackgroundPreset): ThemeTones {
  if (theme === 'light') return { floor: 0.95, wall: 0.96, line: new Color3(0.16, 0.18, 0.2), lineEmissive: 0.0 };
  if (theme === 'neutral') return { floor: 0.55, wall: 0.62, line: new Color3(0.66, 0.68, 0.7), lineEmissive: 0.05 };
  return { floor: 0.24, wall: 0.3, line: new Color3(0.56, 0.58, 0.61), lineEmissive: 0.08 };
}

/** Curved ribbon panel hugging the wall between two azimuths (u = around, v = up). */
function curvedPanel(
  scene: EnvironmentPresetContext['scene'],
  name: string,
  radius: number,
  center: number,
  halfArc: number,
  y0: number,
  y1: number,
  segments = 16
): Mesh {
  const bottom: Vector3[] = [];
  const top: Vector3[] = [];
  for (let i = 0; i <= segments; i++) {
    // Left-to-right as seen from the room center
    const a = center + halfArc - (i / segments) * halfArc * 2;
    bottom.push(new Vector3(Math.cos(a) * radius, y0, Math.sin(a) * radius));
    top.push(new Vector3(Math.cos(a) * radius, y1, Math.sin(a) * radius));
  }
  return MeshBuilder.CreateRibbon(name, { pathArray: [bottom, top], sideOrientation: Mesh.DOUBLESIDE }, scene);
}

/** Flat floor ring band (dashed when `dashes` > 0) for emissive accent strips. */
function floorRing(scene: EnvironmentPresetContext['scene'], name: string, r0: number, r1: number, dashes: number): Mesh {
  const parts: Mesh[] = [];
  const count = Math.max(1, dashes);
  const span = (Math.PI * 2) / count;
  const fill = dashes > 0 ? 0.62 : 1.0;
  for (let d = 0; d < count; d++) {
    const inner: Vector3[] = [];
    const outer: Vector3[] = [];
    const steps = 10;
    for (let i = 0; i <= steps; i++) {
      const a = d * span + (i / steps) * span * fill;
      inner.push(new Vector3(Math.cos(a) * r0, 0, Math.sin(a) * r0));
      outer.push(new Vector3(Math.cos(a) * r1, 0, Math.sin(a) * r1));
    }
    parts.push(MeshBuilder.CreateRibbon(`${name}_${d}`, { pathArray: [outer, inner], sideOrientation: Mesh.DOUBLESIDE }, scene));
  }
  const merged = Mesh.MergeMeshes(parts, true, true) ?? parts[0];
  merged.name = name;
  return merged;
}

/** Radial measurement scale (0.25 m minor / 1 m major rings, 10 deg ticks, axis cross-hairs, labels). */
function drawScaleRings(tex: DynamicTexture, size: number, radiusM: number): void {
  const c = canvasContext(tex);
  c.clearRect(0, 0, size, size);
  const cx = size / 2;
  const pxPerM = size / 2 / radiusM;
  c.strokeStyle = 'rgba(255,255,255,1)';
  c.fillStyle = 'rgba(255,255,255,1)';
  for (let r = 0.25; r <= radiusM - 0.05; r += 0.25) {
    const major = Math.abs(r - Math.round(r)) < 1e-3;
    const half = Math.abs(r * 2 - Math.round(r * 2)) < 1e-3;
    c.globalAlpha = major ? 0.6 : half ? 0.34 : 0.18;
    c.lineWidth = Math.max(1, size * (major ? 0.0028 : 0.0014));
    c.beginPath();
    c.arc(cx, cx, r * pxPerM, 0, Math.PI * 2);
    c.stroke();
  }
  // 10 deg ticks on the outer ring, longer every 30 deg
  const outer = (radiusM - 0.12) * pxPerM;
  for (let deg = 0; deg < 360; deg += 10) {
    const a = (deg * Math.PI) / 180;
    const len = (deg % 30 === 0 ? 0.22 : 0.1) * pxPerM;
    c.globalAlpha = deg % 30 === 0 ? 0.6 : 0.32;
    c.lineWidth = Math.max(1, size * 0.002);
    c.beginPath();
    c.moveTo(cx + Math.cos(a) * outer, cx + Math.sin(a) * outer);
    c.lineTo(cx + Math.cos(a) * (outer - len), cx + Math.sin(a) * (outer - len));
    c.stroke();
  }
  // Dashed axis cross-hairs (keep the center clear) + 0.1 m ticks along +X
  c.globalAlpha = 0.28;
  c.lineWidth = Math.max(1, size * 0.0012);
  c.setLineDash([size * 0.012, size * 0.01]);
  for (const [dx, dy] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ]) {
    c.beginPath();
    c.moveTo(cx + dx * 0.35 * pxPerM, cx + dy * 0.35 * pxPerM);
    c.lineTo(cx + dx * outer, cx + dy * outer);
    c.stroke();
  }
  c.setLineDash([]);
  for (let m = 0.5; m < radiusM - 0.1; m += 0.1) {
    const x = cx + m * pxPerM;
    const len = (Math.abs(m * 2 - Math.round(m * 2)) < 1e-3 ? 0.09 : 0.04) * pxPerM;
    c.globalAlpha = 0.55;
    c.beginPath();
    c.moveTo(x, cx - len);
    c.lineTo(x, cx + len);
    c.stroke();
  }
  // Labels
  c.globalAlpha = 0.75;
  c.font = `${Math.round(size * 0.022)}px sans-serif`;
  c.textAlign = 'center';
  // Rotate 180° so the text's top faces the ring centre: it then reads upright for a viewer standing
  // outside the ring looking in (Inspect camera and FPS spawn), instead of upside down. textBaseline
  // 'top' keeps the glyphs in the same band just outside each ring.
  c.textBaseline = 'top';
  for (let r = 1; r < radiusM; r += 1) {
    c.save();
    c.translate(cx, cx - r * pxPerM - size * 0.008);
    c.rotate(Math.PI);
    c.fillText(`${r} m`, 0, 0);
    c.restore();
  }
  c.textBaseline = 'alphabetic';
  c.globalAlpha = 1;
  tex.update(true);
}

export function buildStudioPreset(ctx: EnvironmentPresetContext): EnvironmentPresetInstance {
  const { scene } = ctx;
  const kit = new EnvTracker(scene, ctx.rootNode);
  const high = ctx.quality === 'high';
  let currentTheme: BackgroundPreset = ctx.studioTheme;
  const cell = newCellSample();

  // ---------------------------------------------------------------------------
  // 1. Procedural PBR maps
  // ---------------------------------------------------------------------------
  const epoxySet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_lab_epoxy',
      size: pbrTextureSize(ctx.quality, 'hero'),
      bumpStrength: 0.9,
      sample(u, v, t): void {
        const mottle = tileFbm(u, v, 3, 4, 501);
        const trowel = tileFbm(u, v, 8, 3, 503);
        tileCellular(u, v, 160, 505, cell);
        const flake = cell.id > 0.9 ? smoothstep(0.26, 0.1, cell.f1) : 0;
        const flakeTone = cell.id > 0.96 ? 0.035 : -0.045;
        const g = 0.8 + (mottle - 0.5) * 0.05 + flake * flakeTone;
        t.r = g;
        t.g = g;
        t.b = g * 1.005;
        t.height = trowel * 0.35 + flake * 0.01;
        t.roughness = 0.28 + trowel * 0.06 + flake * 0.03;
        t.metallic = 0;
      },
    })
  );
  epoxySet.setTiling(1, 1); // world-planar UVs (3 m)

  const wallSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_lab_wall',
      size: pbrTextureSize(ctx.quality, 'prop'),
      bumpStrength: 2.0,
      sample(u, v, t): void {
        // Lathe UVs: u along the wall profile, v around. Seams at the tile borders
        const seamU = smoothstep(0.0, 0.012, Math.min(u, 1 - u));
        const seamV = smoothstep(0.0, 0.012, Math.min(v, 1 - v));
        const seam = seamU * seamV;
        const n = tileFbm(u, v, 6, 3, 511);
        const g = 0.86 + (n - 0.5) * 0.03;
        t.r = g * (0.82 + seam * 0.18);
        t.g = g * (0.82 + seam * 0.18);
        t.b = g * (0.83 + seam * 0.18);
        t.height = 0.5 + seam * 0.3 + n * 0.05;
        t.roughness = 0.7 + n * 0.08;
        t.ao = 0.75 + seam * 0.25;
      },
    })
  );

  const brushedSet = kit.pbr(
    createProceduralPbr(scene, {
      name: 'env_lab_brushed',
      size: pbrTextureSize(ctx.quality, 'prop'),
      bumpStrength: 0.6,
      sample(u, v, t): void {
        const streak = tileNoiseXY(u, v, 2, 256, 521) * 0.6 + tileNoiseXY(u, v, 4, 512, 523) * 0.4;
        const g = 0.74 + streak * 0.08;
        t.r = g;
        t.g = g;
        t.b = g * 1.02;
        t.height = streak * 0.4;
        t.roughness = 0.26 + streak * 0.1;
        t.metallic = 1;
      },
    })
  );

  // ---------------------------------------------------------------------------
  // 2. Y = 0 semi-gloss epoxy floor + radial measurement rings overlay (Y = 0.008)
  // ---------------------------------------------------------------------------
  const floor = kit.mesh(MeshBuilder.CreateDisc('env_lab_floor', { radius: ROOM_R + 0.2, tessellation: 72 }, scene), {
    static: true,
    receiveShadows: true,
  });
  floor.rotation.x = Math.PI / 2;
  floor.bakeCurrentTransformIntoVertices();
  applyPlanarWorldUVs(floor, 3);
  const floorMat = kit.material(new PBRMaterial('env_lab_floor_mat', scene));
  applyPbrSet(floorMat, epoxySet, { bumpLevel: 0.35, environmentIntensity: 0.75 });
  floor.material = floorMat;

  const ringSize = high ? 1024 : 512;
  const ringRadius = 3.2;
  const ringTex = kit.texture(createCanvasTexture(scene, 'env_lab_scale_rings_tex', ringSize, ringSize, { alpha: true, wrap: false }));
  drawScaleRings(ringTex, ringSize, ringRadius);
  const rings = kit.mesh(MeshBuilder.CreateGround('env_lab_scale_rings', { width: ringRadius * 2, height: ringRadius * 2, subdivisions: 1 }, scene), {
    static: true,
  });
  const ringMat = kit.material(new StandardMaterial('env_lab_scale_rings_mat', scene));
  ringMat.diffuseTexture = null;
  ringMat.opacityTexture = ringTex;
  ringMat.specularColor = new Color3(0.05, 0.05, 0.05);
  rings.material = ringMat;
  markFloorOverlay(rings, 0.008, ringMat);

  // Cool-blue floor accent strips (dashed rings) - darkroom guidance lights
  const accent = kit.mesh(floorRing(scene, 'env_lab_floor_accent', 6.12, 6.24, 24), { static: true });
  const accentOuter = kit.mesh(floorRing(scene, 'env_lab_floor_accent_outer', 9.6, 9.68, 0), { static: true });
  const accentMat = kit.material(new StandardMaterial('env_lab_floor_accent_mat', scene));
  accentMat.disableLighting = true;
  accentMat.diffuseColor = Color3.Black();
  accent.material = accentMat;
  accentOuter.material = accentMat;
  markFloorOverlay(accent, 0.009, accentMat);
  markFloorOverlay(accentOuter, 0.009, accentMat);
  ctx.glow.include(accent);
  ctx.glow.include(accentOuter);

  // ---------------------------------------------------------------------------
  // 3. Curved cleanroom shell (lathe: floor cove -> wall -> ceiling cove -> ceiling -> skylight well)
  // ---------------------------------------------------------------------------
  const shape: Vector3[] = [];
  const cove = 0.6;
  for (let i = 0; i <= 6; i++) {
    const a = -Math.PI / 2 + (i / 6) * (Math.PI / 2);
    shape.push(new Vector3(ROOM_R - cove + Math.cos(a) * cove, cove + Math.sin(a) * cove, 0));
  }
  shape.push(new Vector3(ROOM_R, WALL_H, 0));
  const ccove = CEIL_Y - WALL_H;
  for (let i = 1; i <= 6; i++) {
    const a = (i / 6) * (Math.PI / 2);
    shape.push(new Vector3(ROOM_R - ccove + Math.cos(a) * ccove, WALL_H + Math.sin(a) * ccove, 0));
  }
  shape.push(new Vector3(SKYLIGHT_R, CEIL_Y, 0));
  shape.push(new Vector3(SKYLIGHT_R, CEIL_Y + 0.9, 0));
  const shell = kit.mesh(
    MeshBuilder.CreateLathe('env_lab_shell', { shape, tessellation: high ? 72 : 44, sideOrientation: Mesh.DOUBLESIDE }, scene),
    { static: true }
  );
  const wallMat = kit.material(new PBRMaterial('env_lab_wall_mat', scene));
  applyPbrSet(wallMat, wallSet, { bumpLevel: 0.5, environmentIntensity: 0.45 });
  wallSet.setTiling(7, 48);
  shell.material = wallMat;

  // Brushed-silver trims: cove kick ring, waist rail, ceiling key-ring housing
  const metalMat = kit.material(new PBRMaterial('env_lab_brushed_mat', scene));
  applyPbrSet(metalMat, brushedSet, { bumpLevel: 0.25, environmentIntensity: 1.0 });
  metalMat.anisotropy.isEnabled = true;
  metalMat.anisotropy.intensity = 0.7;
  brushedSet.setTiling(1, 8);
  const trims: Mesh[] = [
    MeshBuilder.CreateTorus('env_lab_trim_kick', { diameter: (ROOM_R - 0.62) * 2, thickness: 0.06, tessellation: high ? 96 : 56 }, scene),
    MeshBuilder.CreateTorus('env_lab_trim_rail', { diameter: (ROOM_R - 0.07) * 2, thickness: 0.07, tessellation: high ? 96 : 56 }, scene),
    MeshBuilder.CreateTorus('env_lab_key_housing', { diameter: 4.4, thickness: 0.26, tessellation: 64 }, scene),
    MeshBuilder.CreateTorus('env_lab_outer_housing', { diameter: 9.6, thickness: 0.2, tessellation: 72 }, scene),
  ];
  trims[0].position.y = 0.04;
  trims[1].position.y = 1.05;
  trims[2].position.y = 5.72;
  trims[3].position.y = 6.3;
  for (const t of trims) {
    t.bakeCurrentTransformIntoVertices();
  }
  const trimMesh = kit.mesh(Mesh.MergeMeshes(trims, true, true) ?? trims[0], { static: true });
  trimMesh.name = 'env_lab_brushed_trims';
  trimMesh.material = metalMat;

  // ---------------------------------------------------------------------------
  // 4. Overhead studio softboxes: key ring, outer ring, radial ceiling strips (IBL probe + glow)
  // ---------------------------------------------------------------------------
  const keyRing = kit.mesh(MeshBuilder.CreateTorus('env_lab_softbox_key_ring', { diameter: 4.4, thickness: 0.16, tessellation: 64 }, scene), {
    static: true,
  });
  keyRing.position.y = 5.6;
  const keyRingMat = kit.material(new StandardMaterial('env_lab_softbox_key_mat', scene));
  keyRingMat.disableLighting = true;
  keyRingMat.diffuseColor = Color3.Black();
  keyRing.material = keyRingMat;

  const outerRing = kit.mesh(MeshBuilder.CreateTorus('env_lab_softbox_outer_ring', { diameter: 9.6, thickness: 0.12, tessellation: 72 }, scene), {
    static: true,
  });
  outerRing.position.y = 6.2;
  const strips: Mesh[] = [];
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2 + Math.PI / 12;
    const s = MeshBuilder.CreateBox(`env_lab_ceiling_strip_${i}`, { width: 3.4, height: 0.04, depth: 0.14 }, scene);
    s.position.set(Math.cos(a) * 7.4, CEIL_Y - 0.03, Math.sin(a) * 7.4);
    s.rotation.y = -a;
    s.bakeCurrentTransformIntoVertices();
    strips.push(s);
  }
  const stripMesh = kit.mesh(Mesh.MergeMeshes(strips, true, true) ?? strips[0], { static: true });
  stripMesh.name = 'env_lab_ceiling_strips';
  const fillMat = kit.material(new StandardMaterial('env_lab_softbox_fill_mat', scene));
  fillMat.disableLighting = true;
  fillMat.diffuseColor = Color3.Black();
  outerRing.material = fillMat;
  stripMesh.material = fillMat;
  for (const m of [keyRing, outerRing, stripMesh]) ctx.glow.include(m);

  // Skylight panel + brushed mullions
  const skylight = kit.mesh(MeshBuilder.CreateDisc('env_lab_skylight', { radius: SKYLIGHT_R + 0.05, tessellation: 48, sideOrientation: Mesh.DOUBLESIDE }, scene), {
    static: true,
  });
  skylight.rotation.x = Math.PI / 2;
  skylight.position.y = CEIL_Y + 0.88;
  const skyMat = kit.material(new StandardMaterial('env_lab_skylight_mat', scene));
  skyMat.disableLighting = true;
  skyMat.diffuseColor = Color3.Black();
  skylight.material = skyMat;
  const mullions: Mesh[] = [];
  for (let i = -2; i <= 2; i++) {
    for (const rotY of [0, Math.PI / 2]) {
      const len = 2 * Math.sqrt(Math.max(0, SKYLIGHT_R * SKYLIGHT_R - (i * 1.4) ** 2));
      const b = MeshBuilder.CreateBox('env_lab_mullion', { width: len, height: 0.1, depth: 0.06 }, scene);
      if (rotY === 0) b.position.set(0, CEIL_Y + 0.8, i * 1.4);
      else b.position.set(i * 1.4, CEIL_Y + 0.8, 0);
      b.rotation.y = rotY;
      b.bakeCurrentTransformIntoVertices();
      mullions.push(b);
    }
  }
  const mullionMesh = kit.mesh(Mesh.MergeMeshes(mullions, true, true) ?? mullions[0], { static: true });
  mullionMesh.material = metalMat;

  // ---------------------------------------------------------------------------
  // 5. Back window (curved, daylight backdrop) and animated vitals monitors
  // ---------------------------------------------------------------------------
  const winTex = kit.texture(createCanvasTexture(scene, 'env_lab_window_tex', 512, 256, { wrap: false }));
  {
    const c = canvasContext(winTex);
    const g = c.createLinearGradient(0, 0, 0, 256);
    g.addColorStop(0, '#9ec4ea');
    g.addColorStop(0.55, '#dfe9f2');
    g.addColorStop(0.68, '#c9d3dc');
    g.addColorStop(1, '#9aa4ad');
    c.fillStyle = g;
    c.fillRect(0, 0, 512, 256);
    // Soft distant campus/skyline silhouette in haze
    for (let x = 0; x < 512; x += 6) {
      const h = 18 + tileNoise(x / 512, 0.3, 12, 531) * 46 + (tileNoise(x / 512, 0.7, 4, 533) > 0.6 ? 30 : 0);
      c.fillStyle = 'rgba(120, 136, 150, 0.55)';
      c.fillRect(x, 170 - h, 6, h);
    }
    // Mullions
    c.fillStyle = '#20262c';
    for (let i = 0; i <= 6; i++) c.fillRect(Math.round((i / 6) * 511) - 3, 0, 6, 256);
    c.fillRect(0, 0, 512, 6);
    c.fillRect(0, 250, 512, 6);
    c.fillRect(0, 120, 512, 4);
    winTex.update(true);
  }
  const windowMesh = kit.mesh(curvedPanel(scene, 'env_lab_back_window', ROOM_R - 0.04, BACK, 0.34, 1.2, 4.9, 20), { static: true });
  const windowMat = kit.material(new StandardMaterial('env_lab_window_mat', scene));
  windowMat.disableLighting = true;
  windowMat.diffuseColor = Color3.Black();
  windowMat.emissiveTexture = winTex;
  windowMesh.material = windowMat;

  const glassMat = kit.material(new PBRMaterial('env_lab_dark_glass_mat', scene));
  glassMat.albedoColor = new Color3(0.015, 0.017, 0.02);
  glassMat.metallic = 0.15;
  glassMat.roughness = 0.06;
  glassMat.environmentIntensity = 1.2;

  const monW = high ? 512 : 384;
  const monH = monW / 2;
  const monitorTex = kit.texture(createCanvasTexture(scene, 'env_lab_vitals_tex', monW, monH, { wrap: false, mipmaps: false }));
  const monitorMat = kit.material(new StandardMaterial('env_lab_vitals_mat', scene));
  monitorMat.disableLighting = true;
  monitorMat.diffuseColor = Color3.Black();
  monitorMat.emissiveTexture = monitorTex;
  const monitorSpecs: Array<[number, number]> = [
    [BACK + 0.62, 0.15],
    [BACK - 0.62, 0.15],
    [BACK + 1.15, 0.12],
  ];
  const bezels: Mesh[] = [];
  const monitorMeshes: Mesh[] = [];
  monitorSpecs.forEach(([az, half], i) => {
    const screen = kit.mesh(curvedPanel(scene, `env_lab_monitor_${i}`, ROOM_R - 0.12, az, half, 1.75, 3.35, 12), { static: true });
    screen.material = monitorMat;
    ctx.glow.include(screen);
    monitorMeshes.push(screen);
    bezels.push(curvedPanel(scene, `env_lab_monitor_bezel_${i}`, ROOM_R - 0.08, az, half + 0.012, 1.65, 3.45, 12));
  });
  bezels.push(curvedPanel(scene, 'env_lab_window_frame', ROOM_R - 0.02, BACK, 0.352, 1.08, 5.02, 20));
  const bezelMesh = kit.mesh(Mesh.MergeMeshes(bezels, true, true) ?? bezels[0], { static: true });
  bezelMesh.name = 'env_lab_dark_glass_bezels';
  bezelMesh.material = glassMat;

  // Vitals renderer (sweep-style ECG / pleth / resp + numerics), throttled to 15 fps (High) / 10 fps
  const mctx = canvasContext(monitorTex);
  const ecg = (phase: number): number => {
    const p = phase - Math.floor(phase);
    const gauss = (c: number, w: number, a: number): number => a * Math.exp(-((p - c) * (p - c)) / (2 * w * w));
    return gauss(0.18, 0.025, 0.12) - gauss(0.3, 0.009, 0.14) + gauss(0.32, 0.011, 1.0) - gauss(0.345, 0.01, 0.28) + gauss(0.56, 0.045, 0.26);
  };
  const pleth = (phase: number): number => {
    const p = phase - Math.floor(phase);
    return Math.exp(-((p - 0.25) ** 2) / 0.012) * 0.9 + Math.exp(-((p - 0.5) ** 2) / 0.008) * 0.25;
  };
  const drawVitals = (t: number): void => {
    const W = monW;
    const H = monH;
    mctx.fillStyle = '#03090b';
    mctx.fillRect(0, 0, W, H);
    mctx.strokeStyle = 'rgba(40, 90, 96, 0.35)';
    mctx.lineWidth = 1;
    for (let x = 0; x < W * 0.72; x += W / 32) {
      mctx.beginPath();
      mctx.moveTo(x, 0);
      mctx.lineTo(x, H);
      mctx.stroke();
    }
    for (let y = 0; y < H; y += H / 12) {
      mctx.beginPath();
      mctx.moveTo(0, y);
      mctx.lineTo(W * 0.72, y);
      mctx.stroke();
    }
    const traceW = W * 0.7;
    const speed = traceW / 4; // 4 s of history across the trace area
    const cursor = (t * speed) % traceW;
    const hr = 72 + Math.sin(t * 0.15) * 3;
    const rows: Array<[string, number, (time: number) => number, number]> = [
      ['#3dff8c', H * 0.2, (time) => ecg((time * hr) / 60), H * 0.16],
      ['#38e2ff', H * 0.52, (time) => pleth((time * hr) / 60), H * 0.13],
      ['#ffd166', H * 0.82, (time) => Math.sin(time * 1.65) * 0.5, H * 0.08],
    ];
    for (const [color, baseY, fn, amp] of rows) {
      mctx.strokeStyle = color;
      mctx.lineWidth = Math.max(1.5, W / 256);
      mctx.beginPath();
      let started = false;
      for (let x = 0; x < traceW; x += 2) {
        const gap = (x - cursor + traceW) % traceW;
        if (gap < traceW * 0.04) {
          started = false;
          continue;
        }
        const age = (cursor - x + traceW) % traceW;
        const y = baseY - fn(t - age / speed) * amp;
        if (!started) {
          mctx.moveTo(x, y);
          started = true;
        } else {
          mctx.lineTo(x, y);
        }
      }
      mctx.stroke();
    }
    const fs = Math.round(H * 0.15);
    const small = Math.round(H * 0.06);
    const nx = W * 0.75;
    mctx.textAlign = 'left';
    mctx.fillStyle = '#3dff8c';
    mctx.font = `${small}px sans-serif`;
    mctx.fillText('HR', nx, H * 0.1);
    mctx.font = `bold ${fs}px sans-serif`;
    mctx.fillText(`${Math.round(hr)}`, nx, H * 0.27);
    mctx.fillStyle = '#38e2ff';
    mctx.font = `${small}px sans-serif`;
    mctx.fillText('SpO2 %', nx, H * 0.4);
    mctx.font = `bold ${fs}px sans-serif`;
    mctx.fillText(`${98 + (Math.sin(t * 0.07) > 0.6 ? 1 : 0)}`, nx, H * 0.57);
    mctx.fillStyle = '#e8eef2';
    mctx.font = `${small}px sans-serif`;
    mctx.fillText('NIBP mmHg', nx, H * 0.7);
    mctx.font = `bold ${Math.round(fs * 0.62)}px sans-serif`;
    mctx.fillText('118/76', nx, H * 0.82);
    mctx.fillStyle = '#ffd166';
    mctx.font = `${small}px sans-serif`;
    mctx.fillText('RR 16', nx, H * 0.95);
    monitorTex.update(true);
  };
  drawVitals(0);
  let vitalsAccum = 0;

  kit.freezeStatics();

  const applyTheme = (dim: number): ThemeTones => {
    const tones = themeTones(currentTheme);
    floorMat.albedoColor = new Color3(tones.floor, tones.floor, tones.floor).scale(dim);
    wallMat.albedoColor = new Color3(tones.wall, tones.wall, tones.wall).scale(dim);
    ringMat.diffuseColor = tones.line.scale(dim);
    ringMat.emissiveColor = tones.line.scale(tones.lineEmissive * dim);
    return tones;
  };
  applyTheme(1);

  const keyWhite = new Color3(1.0, 0.99, 0.97);
  const coolWhite = new Color3(0.9, 0.95, 1.0);
  const accentBlue = new Color3(0.22, 0.56, 1.0);

  return {
    id: 'studio',
    probeRenderMeshes: (): readonly AbstractMesh[] => [keyRing, outerRing, stripMesh, skylight, windowMesh, ...monitorMeshes],
    update(dt: number, elapsedSec: number, lighting: TimeOfDayLighting, quality: EnvironmentQualityMode, dim: number): void {
      applyTheme(dim);
      const darkroom = smoothstep(0.15, 0.85, lighting.nightFactor);
      const sun = lighting.dayFactor;

      // Daylight through skylight & back window (warm at golden hour, deep navy at night)
      const dayCol = Color3.Lerp(new Color3(0.86, 0.92, 1.0), new Color3(1.0, 0.78, 0.55), lighting.goldenFactor * 0.7);
      const skyCol = Color3.Lerp(new Color3(0.012, 0.018, 0.04), dayCol, sun);
      skyMat.emissiveColor = skyCol.scale((0.25 + 0.95 * sun) * dim);
      // StandardMaterial adds emissive textures -> brightness via texture level (warm/cool cast via emissiveColor lift)
      winTex.level = lerp(0.05, 0.82, sun) * dim;
      windowMat.emissiveColor = Color3.Lerp(new Color3(0.0, 0.004, 0.012), new Color3(0.06, 0.03, 0.0), lighting.goldenFactor).scale(dim);

      // Softboxes: crisp overhead key ring stays on; fill ring + ceiling strips dim for Darkroom Inspection Mode
      keyRingMat.emissiveColor = scaledColor(keyWhite, lerp(1.15, 1.45, darkroom) * dim);
      fillMat.emissiveColor = scaledColor(coolWhite, lerp(1.0, 0.16, darkroom) * dim);
      const accentK = lerp(0.32, 0.95, darkroom) * (0.94 + 0.06 * Math.sin(elapsedSec * 1.2));
      accentMat.emissiveColor = scaledColor(accentBlue, accentK * dim);

      const monK = lerp(0.8, 1.0, darkroom) * dim;
      monitorTex.level = monK;
      setGlowTint(monitorMat, new Color3(monK * 0.6, monK * 0.6, monK * 0.6));
      vitalsAccum += dt;
      const interval = quality === 'high' ? 1 / 15 : 1 / 10;
      if (vitalsAccum >= interval) {
        vitalsAccum = 0;
        drawVitals(elapsedSec);
      }

      floorMat.environmentIntensity = lerp(0.75, 0.55, darkroom);
      // Glow: subtle by day, stronger accents in darkroom; night window frames are lit by hourWindow for consistency
      const nightAccent = hourWindow(lighting.hour, 19, 6, 1.5);
      ctx.glow.setIntensity(lerp(0.35, 0.8, Math.max(darkroom, nightAccent)) * dim);
    },
    setQuality(_quality: EnvironmentQualityMode): void {
      // Texture sizes follow the tier on the next preset build; monitor refresh rate follows update()'s quality
    },
    setStudioTheme(theme: BackgroundPreset): void {
      currentTheme = theme;
    },
    dispose(): void {
      kit.disposeAll();
    },
  };
}
