import {
  type AbstractMesh,
  Color3,
  DynamicTexture,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  Ray,
  type Scene,
  Texture,
  TransformNode,
  Vector3,
  VertexData,
} from '@babylonjs/core';
import { computeDecalAngleForSlit } from './bladeBuilder';
import { createSeededRng } from './stabHemodynamics';
import { applyBloodPreset, BLOOD_HEX, BLOOD_PRESETS, bloodRgb } from './bloodPalette';

const SOAK_MARGIN_RGB = bloodRgb(BLOOD_HEX.soakMargin);
const SOAK_CORE_RGB = bloodRgb(BLOOD_PRESETS.clothSoak.hex);
const SOAK_CLOT_RGB = bloodRgb(BLOOD_HEX.clot);

/**
 * Shared clothed-body blood visuals (Gun + Stab):
 * - Fabric-wick soak texture: per-texel capillary "arrival" threshold (multi-frequency noise silhouette, ragged
 *   torn core, gravity-biased spread). Expansion = repaint at a quantised soak fraction, NEVER mesh scaling.
 * - Surface blood flow (THE single rivulet builder for Gun + Stab, skin + garment, entry + exit): slender
 *   meandering streams emerging from the wound's LOWER rim, traced once at build time down the ACTUAL outer
 *   surface (skin / dress -> skirt -> legs) by step-wise raycasts, ribbons revealed by sub-mesh index count =
 *   pure f(progress). Every step is clamped to the surface (tight gap + chord-midpoint check); a miss, an air gap or
 *   a steep downward overhang (under-bust, buttock, hem, chin) terminates the ribbon cleanly there and detaches
 *   into velocity-stretched falling drops that land on the legs or floor. Never a mid-air ribbon.
 */

/** Wound-rivulet presets shared by every caller (entry = 1-2 thin streams, exit / deep = fuller + branched). */
export type RivuletKind = 'entry' | 'exit';

export interface RivuletPreset {
  readonly streamCount: number;
  /** Stream width at the rim (m) */
  readonly baseWidth: number;
  readonly maxLength: number;
}

export function rivuletPreset(kind: RivuletKind, severity: number, lowDetail = false): RivuletPreset {
  const sev = Math.max(0, Math.min(1, severity));
  if (kind === 'entry') {
    // Narrower than the hole: ~1.5-3 mm, one stream (two for heavier bleeds)
    return {
      streamCount: lowDetail ? 1 : sev > 0.45 ? 2 : 1,
      baseWidth: 0.0018 + 0.0011 * sev,
      maxLength: 0.1 + 0.42 * sev,
    };
  }
  return {
    streamCount: lowDetail ? 2 : 2 + Math.round(sev),
    baseWidth: 0.0032 + 0.0026 * sev,
    maxLength: 0.14 + 0.56 * sev,
  };
}

// ---------------------------------------------------------------------------
// Noise helpers
// ---------------------------------------------------------------------------

function valueNoise2(rng: () => number, n: number): (x: number, y: number) => number {
  const grid = new Float32Array(n * n);
  for (let i = 0; i < grid.length; i++) grid[i] = rng();
  return (x: number, y: number) => {
    const fx = ((x % n) + n) % n;
    const fy = ((y % n) + n) % n;
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const x1 = (x0 + 1) % n;
    const y1 = (y0 + 1) % n;
    const tx = fx - x0;
    const ty = fy - y0;
    const sx = tx * tx * (3 - 2 * tx);
    const sy = ty * ty * (3 - 2 * ty);
    const a = grid[y0 * n + x0] + (grid[y0 * n + x1] - grid[y0 * n + x0]) * sx;
    const b = grid[y1 * n + x0] + (grid[y1 * n + x1] - grid[y1 * n + x0]) * sx;
    return a + (b - a) * sy;
  };
}

const smooth01 = (x: number): number => {
  const c = x <= 0 ? 0 : x >= 1 ? 1 : x;
  return c * c * (3 - 2 * c);
};

const _scratchDown = new Vector3();

/** CreateDecal roll that puts the decal +U axis on world-down projected onto the fabric tangent plane. */
export function computeGravityDecalAngle(normal: Vector3, fallbackAngle: number): number {
  const n = normal;
  const dn = -n.y;
  _scratchDown.set(-n.x * dn, -1 - n.y * dn, -n.z * dn);
  if (_scratchDown.lengthSquared() < 0.02) return fallbackAngle;
  _scratchDown.normalize();
  return computeDecalAngleForSlit(n, _scratchDown);
}

// ---------------------------------------------------------------------------
// Fabric-wick soak texture
// ---------------------------------------------------------------------------

export interface FabricWickMap {
  readonly size: number;
  /** Soak fraction (0..1) at which blood reaches each texel */
  readonly arrival: Float32Array;
  /** 0..1 torn-fabric core weight (opaque near-black crimson hole) */
  readonly tear: Float32Array;
  /** Weave / fibre modulation of the stain alpha */
  readonly weave: Float32Array;
  readonly image: ImageData;
}

export interface FabricWickOptions {
  readonly seed: number;
  /** Bleed severity 0..1: final soak radius + lower splatter */
  readonly severity: number;
  /** Ragged torn entry/exit core (gun); 0 = none (stab keeps its own slit decal) */
  readonly tearRadius?: number;
  /** Exit tear: larger, everted fibre flaps */
  readonly isExit?: boolean;
  /** Small lower splatter dots appearing late (stab withdrawal release) */
  readonly splatter?: boolean;
}

/**
 * Builds the capillary-wicking arrival map. Canvas +X (texture +U) is world DOWN (gravity-aligned decal), so the
 * soak spreads further downward. Silhouette = domain-warped multi-octave noise on the polar front, never an oval.
 */
export function buildFabricWickMap(image: ImageData, size: number, opts: FabricWickOptions): FabricWickMap {
  const n = size;
  const sev = Math.max(0, Math.min(1, opts.severity));
  const rng = createSeededRng((Math.floor(opts.seed * 1000) ^ 0x51a7) >>> 0);
  const nA = valueNoise2(rng, 32);
  const nB = valueNoise2(rng, 32);
  const nC = valueNoise2(rng, 32);
  const fbm = (x: number, y: number): number =>
    nA(x * 3, y * 3) * 0.5 + nA(x * 7 + 11, y * 7) * 0.25 + nB(x * 15, y * 15 + 5) * 0.15 + nB(x * 31 + 3, y * 31) * 0.1;
  const arrival = new Float32Array(n * n);
  const tear = new Float32Array(n * n);
  const weave = new Float32Array(n * n);
  const R = 0.32 + 0.22 * sev;
  const tearR = Math.max(0, opts.tearRadius ?? 0);
  const ph = rng() * 6.28;

  const splats: { x: number; y: number; r: number; t0: number }[] = [];
  if (opts.splatter) {
    const count = 2 + Math.round(sev * 7);
    for (let k = 0; k < count; k++) {
      splats.push({
        x: R * 0.95 + rng() * (0.9 - R * 0.95),
        y: (rng() - 0.5) * 1.2,
        r: 0.01 + 0.03 * rng() * (0.6 + 0.4 * sev),
        t0: 0.7 + 0.24 * rng(),
      });
    }
  }

  for (let j = 0; j < n; j++) {
    const v = ((j + 0.5) / n) * 2 - 1;
    for (let i = 0; i < n; i++) {
      const u = ((i + 0.5) / n) * 2 - 1; // +u = world down
      const p = j * n + i;
      // Domain warp: wandering capillary front
      const wu = u + 0.22 * (fbm(u * 1.3 + 4.2, v * 1.3) - 0.5);
      const wv = v + 0.22 * (fbm(u * 1.3, v * 1.3 + 9.1) - 0.5);
      // Gravity-biased anisotropy (blood wicks further down the weave)
      const ux = wu > 0 ? wu * 0.74 : wu * 1.22;
      const r = Math.sqrt(ux * ux + wv * wv);
      const cs = r > 1e-5 ? ux / r : 1;
      const sn = r > 1e-5 ? wv / r : 0;
      // Irregular silhouette: noise sampled around the polar front at several frequencies
      const lobe =
        1 +
        0.62 * (nC(cs * 1.8 + 7, sn * 1.8 + 7) - 0.5) +
        0.34 * (nC(cs * 4.5 + 2, sn * 4.5 + 13) - 0.5) +
        0.18 * (nB(cs * 11 + ph, sn * 11) - 0.5);
      // Fibre-scale capillary fingers (anisotropic: warp threads along U, weft along V)
      const fingers = (nA(u * 46, v * 9 + ph) - 0.5) * 0.18 + (nB(u * 10, v * 44) - 0.5) * 0.12;
      let a = r / (R * Math.max(0.45, lobe)) + fingers * Math.min(1, r * 2.2) + (fbm(u * 2.5, v * 2.5) - 0.5) * 0.16;
      if (a < 0) a = 0;

      for (const sp of splats) {
        const dx = u - sp.x;
        const dy = v - sp.y;
        const d = Math.sqrt(dx * dx + dy * dy) / sp.r;
        if (d > 1.25) continue;
        const sa = sp.t0 + d * d * 0.05;
        if (sa < a) a = sa;
      }
      // Fade before the decal border: no hard square edge
      const border = Math.max(Math.abs(u), Math.abs(v));
      if (border > 0.86) a = Math.max(a, 1.15 + (border - 0.86) * 10);
      arrival[p] = a;

      if (tearR > 0) {
        // Ragged torn core: star-like broken fibres, frayed by high-frequency noise
        const rr = Math.sqrt(u * u + v * v);
        const tc = rr > 1e-5 ? u / rr : 1;
        const ts = rr > 1e-5 ? v / rr : 0;
        const fray = 1 + 0.55 * (nC(tc * 3.2 + 21, ts * 3.2) - 0.5) + 0.45 * (nA(tc * 9 + 5, ts * 9 + 3) - 0.5);
        const lim = tearR * (opts.isExit ? 1.35 : 1) * Math.max(0.4, fray);
        const k = 1 - smooth01((rr - lim * 0.7) / Math.max(0.004, lim * 0.6));
        tear[p] = k;
      }
      const fib = nA(u * 60, v * 60);
      weave[p] = 0.8 + 0.2 * (0.5 + 0.5 * Math.sin(i * 1.9) * Math.sin(j * 1.9)) * (0.6 + 0.4 * fib);
    }
  }
  return { size: n, arrival, tear, weave, image };
}

/** Paint for soak fraction `soak`: saturated dark wet centre, diluted feathered margin that lets fabric show. */
export function paintFabricWick(map: FabricWickMap, soak: number): void {
  const data = map.image.data;
  const feather = 0.07;
  const total = map.size * map.size;
  for (let p = 0; p < total; p++) {
    const o = p * 4;
    if (soak <= 0) {
      data[o + 3] = 0;
      continue;
    }
    const wet = soak - map.arrival[p];
    const tr = map.tear[p] * Math.min(1, soak * 12);
    if (wet <= -feather && tr <= 0.001) {
      data[o + 3] = 0;
      continue;
    }
    const edge = wet >= feather ? 1 : wet <= -feather ? 0 : (wet + feather) / (2 * feather);
    const depth = wet <= 0 ? 0 : wet >= 0.38 ? 1 : wet / 0.38;
    const d = Math.pow(depth, 0.75);
    // Diluted capillary margin (brown-crimson, low alpha) -> saturated wet core (deep crimson)
    let rC = SOAK_MARGIN_RGB[0] + (SOAK_CORE_RGB[0] - SOAK_MARGIN_RGB[0]) * d;
    let gC = SOAK_MARGIN_RGB[1] + (SOAK_CORE_RGB[1] - SOAK_MARGIN_RGB[1]) * d;
    let bC = SOAK_MARGIN_RGB[2] + (SOAK_CORE_RGB[2] - SOAK_MARGIN_RGB[2]) * d;
    // Faint tide line right at the wicking front
    const tide = edge > 0 && edge < 1 ? 1 - Math.abs(edge - 0.55) * 2.2 : 0;
    const tideK = Math.max(0, tide) * 0.18;
    rC *= 1 - tideK;
    gC *= 1 - tideK;
    bC *= 1 - tideK;
    // Translucent soak (peak ~0.72): the garment's own print / folds stay subtly visible through the stain
    let al = smooth01(edge) * (0.22 + 0.5 * d) * map.weave[p];
    if (tr > 0.001) {
      // Torn hole + clotted fibre rim: near-black crimson, opaque
      rC += (SOAK_CLOT_RGB[0] - rC) * tr;
      gC += (SOAK_CLOT_RGB[1] - gC) * tr;
      bC += (SOAK_CLOT_RGB[2] - bC) * tr;
      al = al + (0.98 - al) * tr;
    }
    data[o] = rC;
    data[o + 1] = gC;
    data[o + 2] = bC;
    data[o + 3] = Math.max(0, Math.min(255, al * 255));
  }
}

/** Wet blood on fabric: glossy PBR, alpha-blended, never writes depth (drawn over faded X-Ray shells). */
export function createWetBloodPbr(
  scene: Scene,
  name: string,
  zOffset: number,
  albedo?: DynamicTexture | null
): PBRMaterial {
  const mat = new PBRMaterial(name, scene);
  if (albedo) {
    mat.albedoTexture = albedo;
    mat.useAlphaFromAlbedoTexture = true;
    mat.albedoColor = Color3.White();
  } else {
    applyBloodPreset(mat, 'freshFlow');
  }
  mat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
  mat.emissiveColor = Color3.Black();
  mat.metallic = 0;
  mat.roughness = albedo ? BLOOD_PRESETS.clothSoak.roughness : BLOOD_PRESETS.freshFlow.roughness;
  mat.backFaceCulling = false;
  mat.disableDepthWrite = true;
  mat.zOffset = zOffset;
  return mat;
}

/** One soaked-fabric stain: own wick map + canvas + wet PBR material (repainted only when the front moves). */
export class FabricWickStain {
  static readonly STEPS = 160;
  readonly texture: DynamicTexture;
  readonly material: PBRMaterial;
  private readonly map: FabricWickMap;
  private lastStep = -1;
  private shellAlpha = 1;
  private soak = 0;

  constructor(scene: Scene, name: string, size: number, zOffset: number, opts: FabricWickOptions) {
    this.texture = new DynamicTexture(`${name}_tex`, { width: size, height: size }, scene, false);
    this.texture.hasAlpha = true;
    this.texture.wrapU = Texture.CLAMP_ADDRESSMODE;
    this.texture.wrapV = Texture.CLAMP_ADDRESSMODE;
    const ctx = this.texture.getContext();
    ctx.clearRect(0, 0, size, size);
    const image = ctx.getImageData(0, 0, size, size) as ImageData;
    this.map = buildFabricWickMap(image, size, opts);
    this.texture.update();
    this.material = createWetBloodPbr(scene, `${name}_mat`, zOffset, this.texture);
    this.material.alpha = 0;
  }

  /** Deterministic f(soak): repaint at quantised steps; returns whether anything is visible. */
  setSoak(soak: number): boolean {
    this.soak = Math.max(0, Math.min(1, soak));
    const step = Math.round(this.soak * FabricWickStain.STEPS);
    if (step !== this.lastStep) {
      this.lastStep = step;
      paintFabricWick(this.map, step / FabricWickStain.STEPS);
      this.texture.getContext().putImageData(this.map.image, 0, 0);
      this.texture.update();
    }
    this.applyAlpha();
    return step > 0 && this.shellAlpha > 0.002;
  }

  setShellAlpha(a: number): void {
    this.shellAlpha = Math.max(0, Math.min(1, a));
    this.applyAlpha();
  }

  private applyAlpha(): void {
    this.material.alpha = this.lastStep > 0 ? this.shellAlpha : 0;
  }

  dispose(): void {
    this.material.dispose(false, false);
    this.texture.dispose();
  }
}

// ---------------------------------------------------------------------------
// Surface-hugging gravity blood flow
// ---------------------------------------------------------------------------

interface FlowMeshMeta {
  readonly isCharacterMesh?: boolean;
  readonly meshClass?: string;
  readonly category?: string;
  readonly surfaceType?: string;
  readonly userHidden?: boolean;
  readonly isBloodVisual?: boolean;
  readonly isWoundDecal?: boolean;
  readonly isStabVisual?: boolean;
  readonly isSlashVisual?: boolean;
  readonly isOrgan?: boolean;
  readonly isSkeleton?: boolean;
  readonly organId?: string;
}

const FLOW_SKIP_RE = /hair|eye|lash|brow|strap|ribbon|pendant|tassel|chain|necklace|earring|jewel|vfx|_fx|fx_|particle|decal|blood/i;

/** Outer body / garment surfaces blood can run over (dress, skirt, skin, legs, shoes). */
export function isBloodFlowSurface(m: AbstractMesh): boolean {
  if (!m.isEnabled() || !m.isVisible || m.getTotalVertices() <= 0) return false;
  const meta = (m.metadata ?? {}) as FlowMeshMeta;
  if (!meta.isCharacterMesh || meta.userHidden) return false;
  if (meta.isBloodVisual || meta.isWoundDecal || meta.isStabVisual || meta.isSlashVisual) return false;
  if (meta.isOrgan || meta.isSkeleton || meta.organId) return false;
  if (meta.category === 'hair' || meta.surfaceType === 'hair' || FLOW_SKIP_RE.test(m.name)) return false;
  return meta.meshClass === 'clothing' || meta.meshClass === 'mixed' || meta.meshClass === 'flesh';
}

export interface SurfaceBloodFlowOptions {
  readonly scene: Scene;
  readonly name: string;
  /** Wound centre on the outer surface (world) */
  readonly origin: Vector3;
  /** Outward surface normal at the wound */
  readonly normal: Vector3;
  /** Distance from the wound centre to the lower soak rim where streams emerge */
  readonly rimRadius: number;
  readonly seed: number;
  readonly severity: number;
  /** 3..5 */
  readonly streamCount: number;
  /** Max run length (m) of the longest stream at progress 1 */
  readonly maxLength: number;
  /** Stream width at the wound (m) */
  readonly baseWidth: number;
  /** Progress window [start, end] over which the streams run (heads reach full length at `end`) */
  readonly start: number;
  readonly end: number;
  readonly alphaIndex: number;
  readonly zOffset: number;
  readonly floorY?: number;
  readonly lowDetail?: boolean;
  readonly surfacePredicate?: (m: AbstractMesh) => boolean;
}

interface TracedPath {
  pts: Vector3[];
  nrm: Vector3[];
  cum: number[];
  /** Ended at an overhang / hem (true) vs pooled or ran out of budget */
  detached: boolean;
}

interface StreamVisual {
  mesh: Mesh;
  head: Mesh;
  cum: number[];
  pts: Vector3[];
  widths: number[];
  /** Budget length the ease curve is normalised to (>= traced length) */
  budget: number;
  t0: number;
  t1: number;
  lastSegs: number;
}

interface FallingDrop {
  mesh: Mesh;
  splat: Mesh;
  from: Vector3;
  to: Vector3;
  radius: number;
  t0: number;
  t1: number;
}

const STEP = 0.015;
const LIFT = 0.0016;
/** Max distance (m) a traced step / chord midpoint may sit off the real surface before the ribbon terminates */
const SURFACE_GAP_TOL = 0.0045;
/** Surface normal facing this far downward (n.y) = overhang (under-bust, buttock, hem, chin): stop + drip */
const OVERHANG_NY = -0.42;
const DOWN = new Vector3(0, -1, 0);
const IDX_PER_SEG = 12;

/** Time (in [t0, t1]) at which an ease-out head (1 - (1 - x)^2) reaches arc length s of budget L. */
function headTime(s: number, L: number, t0: number, t1: number): number {
  const f = Math.max(0, Math.min(1, s / Math.max(1e-5, L)));
  const x = 1 - Math.sqrt(1 - f);
  return t0 + (t1 - t0) * x;
}

export class SurfaceBloodFlow {
  private readonly scene: Scene;
  private readonly root: TransformNode;
  private readonly material: PBRMaterial;
  private readonly streams: StreamVisual[] = [];
  private readonly drops: FallingDrop[] = [];
  private readonly pred: (m: AbstractMesh) => boolean;
  private readonly floorY: number;
  private readonly alphaIndex: number;
  private shellAlpha = 1;
  private progress = -1;
  private disposed = false;

  constructor(opts: SurfaceBloodFlowOptions) {
    this.scene = opts.scene;
    this.pred = opts.surfacePredicate ?? isBloodFlowSurface;
    this.floorY = opts.floorY ?? 0.003;
    this.alphaIndex = opts.alphaIndex;
    this.root = new TransformNode(`${opts.name}_root`, opts.scene);
    this.material = createWetBloodPbr(opts.scene, `${opts.name}_mat`, opts.zOffset);
    this.material.alpha = 0.94;
    this.build(opts);
    this.apply(0);
  }

  // ---- tracing --------------------------------------------------------------

  private probe(origin: Vector3, dir: Vector3, len: number): { p: Vector3; n: Vector3 } | null {
    const hit = this.scene.pickWithRay(new Ray(origin, dir, len), this.pred, false);
    if (!hit?.hit || !hit.pickedPoint) return null;
    let n = hit.getNormal(true, true);
    if (!n || n.lengthSquared() < 1e-8 || !Number.isFinite(n.x)) n = dir.scale(-1);
    n.normalize();
    if (Vector3.Dot(n, dir) > 0) n.scaleInPlace(-1); // face back toward the probe (outward)
    return { p: hit.pickedPoint.clone(), n };
  }

  /** Snap a point to the outer surface along -normal (from slightly outside). */
  private snap(p: Vector3, n: Vector3): { p: Vector3; n: Vector3 } | null {
    const h = this.probe(p.add(n.scale(0.03)), n.scale(-1), 0.07);
    if (!h) return null;
    return { p: h.p.add(h.n.scale(LIFT)), n: h.n };
  }

  /** Chord midpoint must lie on the surface (within SURFACE_GAP_TOL): rejects steps that bridge air. */
  private chordOnSurface(a: Vector3, b: Vector3, na: Vector3, nb: Vector3): boolean {
    const mid = a.add(b).scaleInPlace(0.5);
    const n = na.add(nb);
    if (n.lengthSquared() < 1e-6) return false;
    n.normalize();
    const h = this.probe(mid.add(n.scale(0.012)), n.scale(-1), 0.024);
    return !!h && Vector3.Distance(h.p, mid) < SURFACE_GAP_TOL + LIFT;
  }

  private trace(start: Vector3, n0: Vector3, budget: number, rng: () => number, lateralBias: number): TracedPath {
    const pts = [start.clone()];
    const nrm = [n0.clone()];
    const cum = [0];
    let p = start.clone();
    let n = n0.clone();
    let s = 0;
    let detached = false;
    const ph = rng() * 100;
    const freq = 9 + rng() * 9;
    const noise = valueNoise2(rng, 16);
    const maxSteps = Math.ceil(budget / STEP) + 8;
    for (let k = 0; k < maxSteps && s < budget; k++) {
      const dn = Vector3.Dot(DOWN, n);
      const g = DOWN.subtract(n.scale(dn));
      const gl = g.length();
      if (gl < 0.14 || n.y < OVERHANG_NY) {
        // Surface faces up: blood pools and stops; faces down: overhang -> drips off
        detached = n.y < 0;
        break;
      }
      g.scaleInPlace(1 / gl);
      const side = Vector3.Cross(n, g).normalize();
      const meander =
        0.5 * (noise(s * freq + ph, 0.5) - 0.5) * 2 + 0.2 * Math.sin(s * 34 + ph) + lateralBias * Math.exp(-s / 0.025);
      const dir = g.add(side.scale(meander * 0.42)).normalize();
      const guess = p.add(dir.scale(STEP));
      // 1) inward probe toward the body from slightly outside the surface at the guessed position
      let hit = this.probe(guess.add(n.scale(0.025)), n.scale(-1), 0.06);
      // Strict surface clamp: the hit must lie on the surface right under the guess (tight gap), never on a
      // deeper surface across an air gap (abdomen under the bust, leg under the hem)
      let ok =
        !!hit &&
        Math.abs(Vector3.Dot(hit.p.subtract(guess), n)) < SURFACE_GAP_TOL + 0.0025 &&
        Vector3.Distance(hit.p, p) < STEP * 1.6 &&
        hit.p.y <= p.y + STEP * 0.25 &&
        Vector3.Dot(hit.n, n) > 0.45;
      if (!ok) {
        // 2) straight down (-Y) from just outside the current point: follows folds / seams that tuck under
        hit = this.probe(p.add(n.scale(0.003)), DOWN, STEP * 0.9);
        ok = !!hit && hit.p.y < p.y - 1e-4 && Vector3.Dot(hit.n, n) > 0.2;
      }
      if (ok && hit && !this.chordOnSurface(p, hit.p, n, hit.n)) ok = false;
      if (!ok || !hit) {
        detached = true;
        break;
      }
      const q = hit.p.add(hit.n.scale(LIFT));
      s += Vector3.Distance(q, p);
      p = q;
      n = hit.n;
      pts.push(q);
      nrm.push(n.clone());
      cum.push(s);
    }
    return { pts, nrm, cum, detached };
  }

  // ---- geometry -------------------------------------------------------------

  private makeWidths(path: TracedPath, w0: number, budget: number, rng: () => number): number[] {
    const ph = rng() * 50;
    const noise = valueNoise2(rng, 16);
    const beads: number[] = [];
    const total = path.cum[path.cum.length - 1];
    const nb = Math.floor(total / 0.06);
    for (let i = 0; i < nb; i++) beads.push((i + 0.3 + rng() * 0.5) * 0.06);
    return path.cum.map((s) => {
      const taper = 1 - 0.55 * Math.min(1, s / Math.max(0.02, budget));
      const wob = 0.74 + 0.5 * noise(s * 22 + ph, 1.5);
      let bead = 1;
      for (const b of beads) bead += 0.55 * Math.exp(-(((s - b) / 0.006) ** 2));
      const tip = smooth01((total - s) / 0.02) * 0.6 + 0.4;
      const startRound = 0.55 + 0.45 * smooth01(s / 0.01);
      const rootThick = 1 + 0.22 * Math.exp(-s / 0.05);
      return w0 * taper * wob * bead * tip * startRound * rootThick;
    });
  }

  private buildRibbon(name: string, path: TracedPath, widths: number[]): Mesh {
    const { pts, nrm } = path;
    const positions: number[] = [];
    const normals: number[] = [];
    const indices: number[] = [];
    const colors: number[] = [];
    const total = path.cum[path.cum.length - 1];
    const tan = new Vector3();
    for (let i = 0; i < pts.length; i++) {
      // Deep ruby core right under the wound, thinning to a soft translucent tail; the thin film at the ribbon
      // edges reads as translucent BRIGHT crimson (lighter + lower alpha), never a dark outline.
      const s = path.cum[i];
      const body = 0.72 + 0.28 * smooth01(s / 0.14);
      const tail = 0.55 + 0.45 * smooth01((total - s) / 0.06);
      const aC = Math.min(1, tail * (1.0 - 0.16 * smooth01(s / 0.14)));
      const aE = aC * 0.38;
      const eR = Math.min(1.6, body * 1.45);
      const eG = body * 1.05;
      colors.push(eR, eG, eG, aE, body, body, body, aC, eR, eG, eG, aE);
      const a = pts[Math.max(0, i - 1)];
      const b = pts[Math.min(pts.length - 1, i + 1)];
      b.subtractToRef(a, tan);
      if (tan.lengthSquared() < 1e-10) tan.copyFrom(DOWN);
      tan.normalize();
      const n = nrm[i];
      const side = Vector3.Cross(n, tan);
      if (side.lengthSquared() < 1e-10) side.set(1, 0, 0);
      side.normalize();
      const w = widths[i] * 0.5;
      const p = pts[i];
      const L = p.subtract(side.scale(w));
      const C = p.add(n.scale(widths[i] * 0.22));
      const R = p.add(side.scale(w));
      positions.push(L.x, L.y, L.z, C.x, C.y, C.z, R.x, R.y, R.z);
      const nl = n.subtract(side.scale(0.65)).normalize();
      const nr = n.add(side.scale(0.65)).normalize();
      normals.push(nl.x, nl.y, nl.z, n.x, n.y, n.z, nr.x, nr.y, nr.z);
    }
    for (let i = 0; i < pts.length - 1; i++) {
      const a = i * 3;
      const b = a + 3;
      indices.push(a, b, a + 1, a + 1, b, b + 1, a + 1, b + 1, a + 2, a + 2, b + 1, b + 2);
    }
    const mesh = new Mesh(name, this.scene);
    const vd = new VertexData();
    vd.positions = positions;
    vd.normals = normals;
    vd.colors = colors;
    vd.indices = indices;
    vd.applyToMesh(mesh, false);
    mesh.hasVertexAlpha = true;
    this.decorate(mesh);
    return mesh;
  }

  private decorate(m: Mesh): void {
    m.material = this.material;
    m.parent = this.root;
    m.isPickable = false;
    m.isVisible = false;
    m.alphaIndex = this.alphaIndex;
    m.metadata = { isBloodVisual: true, isWoundDecal: true, isClothBloodFlow: true };
  }

  /** Small irregular flat splat polygon flush with a surface (world-space vertices). */
  private buildSplat(name: string, at: Vector3, n: Vector3, radius: number, rng: () => number): Mesh {
    const ref = Math.abs(n.y) > 0.9 ? new Vector3(1, 0, 0) : Vector3.Up();
    const a = Vector3.Cross(ref, n).normalize();
    const b = Vector3.Cross(n, a).normalize();
    const c = at.add(n.scale(LIFT * 1.2));
    const positions = [c.x, c.y, c.z];
    const normals = [n.x, n.y, n.z];
    const indices: number[] = [];
    const seg = 14;
    const stretch = 1 + rng() * 0.6;
    for (let i = 0; i < seg; i++) {
      const th = (i / seg) * Math.PI * 2;
      const r = radius * (0.7 + 0.55 * rng()) * (i % 3 === 0 ? 1.25 : 1);
      const p = c.add(a.scale(Math.cos(th) * r * stretch)).add(b.scale(Math.sin(th) * r));
      positions.push(p.x, p.y, p.z);
      normals.push(n.x, n.y, n.z);
      indices.push(0, 1 + i, 1 + ((i + 1) % seg));
    }
    const mesh = new Mesh(name, this.scene);
    const vd = new VertexData();
    vd.positions = positions;
    vd.normals = normals;
    vd.indices = indices;
    vd.applyToMesh(mesh, false);
    this.decorate(mesh);
    return mesh;
  }

  private addStream(name: string, path: TracedPath, widths: number[], budget: number, t0: number, t1: number): StreamVisual | null {
    if (path.pts.length < 2) return null;
    const mesh = this.buildRibbon(name, path, widths);
    const head = MeshBuilder.CreateSphere(`${name}_head`, { diameter: 1, segments: 6 }, this.scene);
    this.decorate(head);
    const sv: StreamVisual = { mesh, head, cum: path.cum, pts: path.pts, widths, budget, t0, t1, lastSegs: -1 };
    this.streams.push(sv);
    return sv;
  }

  /** Overhang / hem: falling drops land on the legs (continue as a leg stream) or the floor. */
  private addDetach(
    name: string,
    path: TracedPath,
    tHem: number,
    tEnd: number,
    remaining: number,
    width: number,
    depth: number,
    rng: () => number
  ): void {
    const hem = path.pts[path.pts.length - 1];
    const hn = path.nrm[path.nrm.length - 1];
    const from = hem.add(hn.scale(0.004)).add(DOWN.scale(0.004));
    const hit = this.probe(from, DOWN, Math.max(0.05, from.y - this.floorY + 0.05));
    const onBody = !!hit && hit.p.y > this.floorY + 0.015;
    const to = onBody ? hit!.p.clone() : new Vector3(from.x, this.floorY, from.z);
    const landN = onBody ? hit!.n.clone() : Vector3.Up();
    const fallH = Math.max(0.01, from.y - to.y);
    const span = Math.max(0.02, tEnd - tHem);
    const fallDur = Math.min(span * 0.35, 0.02 + 0.03 * Math.sqrt(fallH));
    const dropCount = depth === 0 ? 4 : 2;
    const gap = span * 0.16;
    let firstLand = Infinity;
    for (let i = 0; i < dropCount; i++) {
      const d0 = tHem + i * gap * (0.7 + 0.6 * rng());
      if (d0 >= 1) break;
      const radius = width * (0.42 + 0.25 * rng());
      const jitter = new Vector3((rng() - 0.5) * 0.012, 0, (rng() - 0.5) * 0.012);
      const land = onBody ? to.clone() : to.add(jitter);
      const mesh = MeshBuilder.CreateSphere(`${name}_drop_${i}`, { diameter: 1, segments: 5 }, this.scene);
      this.decorate(mesh);
      const splat = this.buildSplat(`${name}_splat_${i}`, land, landN, radius * (onBody ? 1.4 : 2.3), rng);
      this.drops.push({ mesh, splat, from: from.clone(), to: land, radius, t0: d0, t1: d0 + fallDur });
      firstLand = Math.min(firstLand, d0 + fallDur);
    }
    // Leg continuation: the first drop to land feeds a new stream down the thigh / shin
    if (onBody && depth === 0 && remaining > 0.04 && firstLand < 0.98) {
      const snap = this.snap(to, landN) ?? { p: to.add(landN.scale(LIFT)), n: landN };
      const legPath = this.trace(snap.p, snap.n, remaining, rng, 0);
      const legW = width * 0.75;
      const widths = this.makeWidths(legPath, legW, remaining, rng);
      const legEnd = Math.min(1, firstLand + (tEnd - tHem) * 0.9);
      this.addStream(`${name}_leg`, legPath, widths, remaining, firstLand, Math.max(firstLand + 0.02, legEnd));
      if (legPath.detached && legPath.pts.length > 1) {
        const tl = headTime(legPath.cum[legPath.cum.length - 1], remaining, firstLand, legEnd);
        this.addDetach(`${name}_leg`, legPath, tl, 1, 0, legW * 0.7, depth + 1, rng);
      }
    }
  }

  private build(opts: SurfaceBloodFlowOptions): void {
    const rng = createSeededRng((Math.floor(opts.seed * 7919) ^ 0x9e37) >>> 0);
    const sev = Math.max(0, Math.min(1, opts.severity));
    const n0 = opts.normal.clone().normalize();
    const g0 = DOWN.subtract(n0.scale(Vector3.Dot(DOWN, n0)));
    if (g0.lengthSquared() < 0.02) return; // horizontal fabric (lying / shoulder top): blood pools in the soak
    g0.normalize();
    const side0 = Vector3.Cross(n0, g0).normalize();
    const count = Math.max(1, Math.min(5, Math.round(opts.streamCount)));
    const span = Math.max(0.02, opts.end - opts.start);
    for (let k = 0; k < count; k++) {
      // Lower rim of the soak, fanned across ~110 degrees
      const fan = count === 1 ? 0 : (k / (count - 1) - 0.5) * 1.9 + (rng() - 0.5) * 0.25;
      const rim = opts.rimRadius * (0.75 + 0.35 * rng());
      const guess = opts.origin.add(g0.scale(Math.cos(fan) * rim)).add(side0.scale(Math.sin(fan) * rim));
      const snap = this.snap(guess, n0);
      if (!snap) continue;
      // Longest stream in the middle; the rest vary (heavy wounds run far down the dress onto the legs)
      const rank = 1 - Math.abs(fan) / 1.2;
      const budget = opts.maxLength * (0.45 + 0.35 * Math.max(0, rank) + 0.2 * rng());
      const path = this.trace(snap.p, snap.n, budget, rng, Math.sin(fan) * 0.6);
      const w0 = opts.baseWidth * (0.75 + 0.5 * rng()) * (Math.abs(fan) < 0.5 ? 1.15 : 0.9);
      const widths = this.makeWidths(path, w0, budget, rng);
      const t0 = opts.start + span * (0.04 * k + 0.12 * rng());
      const t1 = opts.end;
      const sv = this.addStream(`${opts.name}_s${k}`, path, widths, budget, t0, t1);
      if (!sv) continue;
      const traced = path.cum[path.cum.length - 1];

      // Small side forks (heavier bleeds)
      const forks = opts.lowDetail ? 0 : sev > 0.65 ? 2 : sev > 0.35 ? 1 : 0;
      for (let f = 0; f < forks && path.pts.length > 6; f++) {
        const at = Math.floor(path.pts.length * (0.25 + 0.45 * rng()));
        const fb = 0.025 + 0.06 * rng() * (0.5 + sev);
        const fp = this.trace(path.pts[at], path.nrm[at], fb, rng, (rng() < 0.5 ? -1 : 1) * 1.4);
        const fw = this.makeWidths(fp, widths[at] * 0.45, fb, rng);
        const ft0 = headTime(path.cum[at], budget, t0, t1);
        this.addStream(`${opts.name}_s${k}_f${f}`, fp, fw, fb, ft0, Math.min(1, ft0 + span * 0.3));
      }

      if (path.detached && traced < budget) {
        const tHem = headTime(traced, budget, t0, t1);
        if (tHem < 0.995) {
          this.addDetach(`${opts.name}_s${k}`, path, tHem, Math.max(tHem + 0.05, 1), (budget - traced) * 0.85, w0, 0, rng);
        }
      }
    }
  }

  // ---- timeline -------------------------------------------------------------

  /** Pure function of progress (0..1): ribbon heads, falling drops, landing splats. */
  apply(progress: number): void {
    if (this.disposed) return;
    const t = Math.max(0, Math.min(1, progress));
    this.progress = t;
    const visible = this.shellAlpha > 0.002;
    for (const sv of this.streams) {
      const x = (t - sv.t0) / Math.max(1e-4, sv.t1 - sv.t0);
      if (x <= 0 || !visible) {
        sv.mesh.isVisible = false;
        sv.head.isVisible = false;
        continue;
      }
      const e = 1 - (1 - Math.min(1, x)) ** 2;
      const total = sv.cum[sv.cum.length - 1];
      const s = Math.min(total, sv.budget * e);
      // Visible full segments: binary-free linear scan (paths are short)
      let segs = 0;
      while (segs < sv.cum.length - 1 && sv.cum[segs + 1] <= s) segs++;
      if (segs !== sv.lastSegs) {
        sv.lastSegs = segs;
        const sm = sv.mesh.subMeshes?.[0];
        if (sm) sm.indexCount = Math.max(0, segs * IDX_PER_SEG);
      }
      sv.mesh.isVisible = segs > 0;
      // Head bead at the interpolated front (gravity beading at the leading edge)
      const i0 = Math.min(segs, sv.pts.length - 1);
      const i1 = Math.min(i0 + 1, sv.pts.length - 1);
      const segLen = sv.cum[i1] - sv.cum[i0];
      const f = segLen > 1e-6 ? Math.max(0, Math.min(1, (s - sv.cum[i0]) / segLen)) : 0;
      const a = sv.pts[i0];
      const b = sv.pts[i1];
      sv.head.position.set(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f, a.z + (b.z - a.z) * f);
      const r = sv.widths[i0] * (s < total - 1e-4 ? 1.15 : 0.9);
      sv.head.scaling.set(r, r * 1.25, r);
      sv.head.isVisible = true;
    }
    for (const d of this.drops) {
      const landed = t >= d.t1;
      d.splat.isVisible = visible && landed;
      if (!visible || t < d.t0 || landed) {
        d.mesh.isVisible = false;
        continue;
      }
      const tau = (t - d.t0) / Math.max(1e-4, d.t1 - d.t0);
      const fall = tau * tau; // gravity: accelerating
      d.mesh.position.set(
        d.from.x + (d.to.x - d.from.x) * fall,
        d.from.y + (d.to.y - d.from.y) * fall,
        d.from.z + (d.to.z - d.from.z) * fall
      );
      // Velocity-stretched (volume roughly preserved)
      const st = 1 + 2.6 * tau;
      const r = d.radius / Math.sqrt(st);
      d.mesh.scaling.set(r, d.radius * st * 0.8, r);
      d.mesh.isVisible = true;
    }
  }

  /** X-Ray outer-shell opacity sync. */
  setShellAlpha(a: number): void {
    this.shellAlpha = Math.max(0, Math.min(1, a));
    this.material.alpha = 0.94 * this.shellAlpha;
    if (this.progress >= 0) this.apply(this.progress);
  }

  /** Re-parent keeping world transforms (follows the subject rig). */
  setParent(node: TransformNode | null): void {
    if (this.disposed) return;
    this.root.setParent(node);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.root.dispose(false, false);
    this.material.dispose(false, false);
    this.streams.length = 0;
    this.drops.length = 0;
  }
}
