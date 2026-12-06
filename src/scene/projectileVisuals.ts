import {
  Color3,
  Constants,
  DynamicTexture,
  FresnelParameters,
  Material,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  Scene,
  StandardMaterial,
  Texture,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import type { WeaponSpec } from '../types';

/**
 * Dedicated non-depth-clearing rendering group for X-Ray-OFF occluded bullet & track heat silhouettes.
 * Never touches group 0 (character / wound decals / organs) or group 1 (stab / slash preview guides).
 */
export const BULLET_XRAY_OFF_GROUP = 2;

export interface BuiltBulletModel {
  root: TransformNode;
  core: Mesh;
  jhpPetals: Mesh[];
  haloMesh: Mesh | null;
  seeThroughMesh: Mesh | null;
  caliberRadius: number;
  bulletLength: number;
  overviewScaleCap: number;
}

export interface MachConeSpec {
  mesh: Mesh;
  peakAlpha: number;
  isTransonic: boolean;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth01 = (v: number): number => {
  const x = clamp01(v);
  return x * x * (3 - 2 * x);
};

/**
 * Uniformly resamples an XY lathe profile by arc length so `CreateLathe(..., { invertUV: true })`
 * maps `v ∈ [0, 1]` consistently from base (`shape[0]`) to nose (`shape[last]`) across every caliber.
 */
function resampleLatheProfile(pts: readonly Vector3[], steps = 22): Vector3[] {
  if (pts.length < 2) return pts.map((p) => p.clone());
  const cum: number[] = [0];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    total += Vector3.Distance(pts[i - 1], pts[i]);
    cum.push(total);
  }
  if (total < 1e-6) return pts.map((p) => p.clone());

  const out: Vector3[] = [];
  let seg = 0;
  for (let k = 0; k <= steps; k++) {
    const target = (k / steps) * total;
    while (seg < pts.length - 2 && cum[seg + 1] < target) seg++;
    const d0 = cum[seg];
    const d1 = cum[seg + 1];
    const f = d1 - d0 > 1e-7 ? clamp01((target - d0) / (d1 - d0)) : 0;
    out.push(Vector3.Lerp(pts[seg], pts[seg + 1], f));
  }
  return out;
}

/** Caliber-accurate real-world projectile dimensions (metres) + max overview scale cap */
function resolveCaliberDimensions(weapon: WeaponSpec): {
  radius: number;
  length: number;
  overviewScaleCap: number;
} {
  if (weapon.category === 'shotgun') {
    if (weapon.isSlug) return { radius: 0.0092, length: 0.0195, overviewScaleCap: 1.25 };
    if (weapon.ammoId === 'shotgun_birdshot') return { radius: 0.0024, length: 0.0048, overviewScaleCap: 1.48 };
    return { radius: 0.0042, length: 0.0084, overviewScaleCap: 1.42 };
  }
  if (weapon.category === 'rifle') {
    if (weapon.id === 'm24_762') return { radius: 0.0039, length: 0.031, overviewScaleCap: 1.4 };
    return { radius: 0.0029, length: 0.023, overviewScaleCap: 1.48 };
  }
  if (weapon.id === 'desert_eagle_50ae') return { radius: 0.00635, length: 0.0205, overviewScaleCap: 1.32 };
  if (weapon.id === 'colt_m1911') return { radius: 0.0057, length: 0.017, overviewScaleCap: 1.35 };
  return { radius: 0.0045, length: 0.0155, overviewScaleCap: 1.4 };
}

/**
 * Self-contained projectile PBR materials, procedural rifling/heat/tracer/Mach textures, and geometry factories.
 * Guarantees ZERO scene-wide GlowLayer/HighlightLayer and ZERO edits to internal organs.
 */
export class ProjectileVisualAssets {
  public readonly matCopperPBR: PBRMaterial;
  public readonly matLeadPBR: PBRMaterial;
  public readonly matApBlackTip: PBRMaterial;
  public readonly matSpLeadTip: PBRMaterial;
  public readonly matHotHalo: StandardMaterial;
  public readonly matTracer: StandardMaterial;
  public readonly matMachCone: StandardMaterial;
  public readonly matHelicalWake: StandardMaterial;
  public readonly matExitStreak: StandardMaterial;
  public readonly matExitMistWisp: StandardMaterial;
  public readonly matExitPlume: StandardMaterial;

  private readonly textures: Texture[] = [];
  private readonly materials: Material[] = [];
  private disposed = false;

  constructor(private readonly scene: Scene) {
    const texCopperAlbedo = new DynamicTexture('tex_bullet_copper_albedo', 256, scene, true);
    const texCopperBump = new DynamicTexture('tex_bullet_copper_bump', 256, scene, true);
    const texCopperEmissive = new DynamicTexture('tex_bullet_copper_emissive', 256, scene, true);
    this.paintCopperTextures(texCopperAlbedo, texCopperBump, texCopperEmissive);
    for (const tex of [texCopperAlbedo, texCopperBump, texCopperEmissive]) {
      tex.wrapU = Texture.WRAP_ADDRESSMODE;
      tex.wrapV = Texture.CLAMP_ADDRESSMODE;
      this.textures.push(tex);
    }

    const texLeadAlbedo = new DynamicTexture('tex_bullet_lead_albedo', 128, scene, true);
    const texLeadBump = new DynamicTexture('tex_bullet_lead_bump', 128, scene, true);
    this.paintLeadTextures(texLeadAlbedo, texLeadBump);
    for (const tex of [texLeadAlbedo, texLeadBump]) {
      tex.wrapU = Texture.WRAP_ADDRESSMODE;
      tex.wrapV = Texture.CLAMP_ADDRESSMODE;
      this.textures.push(tex);
    }

    const texHalo = new DynamicTexture('tex_bullet_hot_halo', 128, scene, true);
    texHalo.hasAlpha = true;
    this.paintHaloTexture(texHalo);
    this.textures.push(texHalo);

    const texTracer = new DynamicTexture('tex_bullet_tracer', { width: 64, height: 128 }, scene, true);
    texTracer.hasAlpha = true;
    texTracer.wrapU = Texture.WRAP_ADDRESSMODE;
    texTracer.wrapV = Texture.CLAMP_ADDRESSMODE;
    this.paintTracerTexture(texTracer);
    this.textures.push(texTracer);

    const texMachAlpha = new DynamicTexture('tex_bullet_mach_alpha', { width: 64, height: 128 }, scene, true);
    texMachAlpha.getAlphaFromRGB = true;
    texMachAlpha.wrapU = Texture.WRAP_ADDRESSMODE;
    texMachAlpha.wrapV = Texture.CLAMP_ADDRESSMODE;
    this.paintMachAlphaTexture(texMachAlpha);
    this.textures.push(texMachAlpha);

    const texWake = new DynamicTexture('tex_bullet_helical_wake', { width: 64, height: 128 }, scene, true);
    texWake.hasAlpha = true;
    texWake.wrapU = Texture.CLAMP_ADDRESSMODE;
    texWake.wrapV = Texture.CLAMP_ADDRESSMODE;
    this.paintWakeTexture(texWake);
    this.textures.push(texWake);

    const texPlumeAlpha = new DynamicTexture('tex_bullet_exit_plume', { width: 64, height: 128 }, scene, true);
    texPlumeAlpha.getAlphaFromRGB = true;
    texPlumeAlpha.wrapU = Texture.WRAP_ADDRESSMODE;
    texPlumeAlpha.wrapV = Texture.CLAMP_ADDRESSMODE;
    this.paintPlumeAlphaTexture(texPlumeAlpha);
    this.textures.push(texPlumeAlpha);

    // 1. Copper-jacket PBR material with rifling grooves, cannelure & hot-base incandescent rim
    this.matCopperPBR = new PBRMaterial('mat_pbr_bullet_copper', scene);
    this.matCopperPBR.albedoTexture = texCopperAlbedo;
    this.matCopperPBR.bumpTexture = texCopperBump;
    this.matCopperPBR.bumpTexture.level = 0.85;
    this.matCopperPBR.emissiveTexture = texCopperEmissive;
    this.matCopperPBR.emissiveColor = new Color3(1.0, 0.5, 0.14);
    this.matCopperPBR.emissiveIntensity = 0.85;
    this.matCopperPBR.metallic = 0.92;
    this.matCopperPBR.roughness = 0.24;
    this.materials.push(this.matCopperPBR);

    // 2. Darkened rifled lead / Foster slug PBR material
    this.matLeadPBR = new PBRMaterial('mat_pbr_bullet_lead', scene);
    this.matLeadPBR.albedoTexture = texLeadAlbedo;
    this.matLeadPBR.bumpTexture = texLeadBump;
    this.matLeadPBR.bumpTexture.level = 0.9;
    this.matLeadPBR.emissiveTexture = texCopperEmissive;
    this.matLeadPBR.emissiveColor = new Color3(0.95, 0.44, 0.12);
    this.matLeadPBR.emissiveIntensity = 0.42;
    this.matLeadPBR.metallic = 0.78;
    this.matLeadPBR.roughness = 0.36;
    this.materials.push(this.matLeadPBR);

    // 3. AP hardened black tip & SP soft-lead tip caps
    this.matApBlackTip = new PBRMaterial('mat_pbr_bullet_ap_tip', scene);
    this.matApBlackTip.albedoColor = new Color3(0.1, 0.11, 0.13);
    this.matApBlackTip.metallic = 0.55;
    this.matApBlackTip.roughness = 0.38;
    this.materials.push(this.matApBlackTip);

    this.matSpLeadTip = new PBRMaterial('mat_pbr_bullet_sp_tip', scene);
    this.matSpLeadTip.albedoColor = new Color3(0.55, 0.58, 0.64);
    this.matSpLeadTip.metallic = 0.72;
    this.matSpLeadTip.roughness = 0.42;
    this.materials.push(this.matSpLeadTip);

    // 4. Tight self-contained additive hot-metal halo (camera-attenuated in Bullet-Chase POV)
    this.matHotHalo = new StandardMaterial('mat_bullet_hot_halo', scene);
    this.matHotHalo.diffuseTexture = texHalo;
    this.matHotHalo.useAlphaFromDiffuseTexture = true;
    this.matHotHalo.emissiveColor = Color3.White();
    this.matHotHalo.diffuseColor = Color3.Black();
    this.matHotHalo.disableLighting = true;
    this.matHotHalo.disableDepthWrite = true;
    this.matHotHalo.backFaceCulling = false;
    this.matHotHalo.alphaMode = Constants.ALPHA_ADD;
    this.materials.push(this.matHotHalo);

    // 5. Sleek tapering luminous tracer streak
    this.matTracer = new StandardMaterial('mat_bullet_luminous_tracer', scene);
    this.matTracer.diffuseTexture = texTracer;
    this.matTracer.useAlphaFromDiffuseTexture = true;
    this.matTracer.emissiveColor = Color3.White();
    this.matTracer.diffuseColor = Color3.Black();
    this.matTracer.disableLighting = true;
    this.matTracer.disableDepthWrite = true;
    this.matTracer.backFaceCulling = false;
    this.matTracer.alphaMode = Constants.ALPHA_ADD;
    this.materials.push(this.matTracer);

    // 6. Translucent Fresnel Mach air-shock cone (axial mask in opacityTexture + Fresnel on emissive)
    this.matMachCone = new StandardMaterial('mat_bullet_mach_fresnel', scene);
    this.matMachCone.emissiveColor = new Color3(0.84, 0.94, 1.0);
    this.matMachCone.diffuseColor = Color3.Black();
    this.matMachCone.opacityTexture = texMachAlpha;
    this.matMachCone.alpha = 1.0;
    this.matMachCone.disableLighting = true;
    this.matMachCone.disableDepthWrite = true;
    this.matMachCone.backFaceCulling = false;
    this.matMachCone.alphaMode = Constants.ALPHA_ADD;
    this.matMachCone.emissiveFresnelParameters = new FresnelParameters({
      isEnabled: true,
      leftColor: Color3.White(),
      rightColor: new Color3(0.05, 0.05, 0.05),
      power: 2.5,
      bias: 0.02,
    });
    this.materials.push(this.matMachCone);

    // 7. Faint wispy helical vapor wake behind spinning tail
    this.matHelicalWake = new StandardMaterial('mat_bullet_helical_wake', scene);
    this.matHelicalWake.diffuseTexture = texWake;
    this.matHelicalWake.useAlphaFromDiffuseTexture = true;
    this.matHelicalWake.emissiveColor = new Color3(0.86, 0.93, 1.0);
    this.matHelicalWake.diffuseColor = Color3.Black();
    this.matHelicalWake.disableLighting = true;
    this.matHelicalWake.disableDepthWrite = true;
    this.matHelicalWake.backFaceCulling = false;
    this.matHelicalWake.alphaMode = Constants.ALPHA_ADD;
    this.materials.push(this.matHelicalWake);

    // 8. Velocity-stretched exit blood teardrops + mist wisps + open-ended translucent exit plume
    this.matExitStreak = new StandardMaterial('mat_gun_exit_streak', scene);
    this.matExitStreak.diffuseColor = new Color3(0.58, 0.03, 0.06);
    this.matExitStreak.emissiveColor = new Color3(0.28, 0.015, 0.03);
    this.matExitStreak.specularColor = new Color3(0.9, 0.55, 0.55);
    this.matExitStreak.specularPower = 96;
    this.matExitStreak.alpha = 0.84;
    this.matExitStreak.disableDepthWrite = true;
    this.materials.push(this.matExitStreak);

    this.matExitMistWisp = new StandardMaterial('mat_gun_exit_mist_wisp', scene);
    this.matExitMistWisp.opacityTexture = texPlumeAlpha;
    this.matExitMistWisp.emissiveColor = new Color3(0.58, 0.04, 0.07);
    this.matExitMistWisp.diffuseColor = Color3.Black();
    this.matExitMistWisp.alpha = 0.44;
    this.matExitMistWisp.disableLighting = true;
    this.matExitMistWisp.disableDepthWrite = true;
    this.matExitMistWisp.backFaceCulling = false;
    this.matExitMistWisp.alphaMode = Constants.ALPHA_COMBINE;
    this.materials.push(this.matExitMistWisp);

    this.matExitPlume = new StandardMaterial('mat_gun_exit_plume', scene);
    this.matExitPlume.emissiveColor = new Color3(0.54, 0.04, 0.06);
    this.matExitPlume.diffuseColor = Color3.Black();
    this.matExitPlume.opacityTexture = texPlumeAlpha;
    this.matExitPlume.alpha = 0.16;
    this.matExitPlume.disableLighting = true;
    this.matExitPlume.disableDepthWrite = true;
    this.matExitPlume.backFaceCulling = false;
    this.matExitPlume.alphaMode = Constants.ALPHA_COMBINE;
    this.materials.push(this.matExitPlume);
  }

  /**
   * Builds per-shot occluded X-Ray-OFF heat-silhouette materials (`depthFunction = Constants.GREATER`).
   * Caller owns and disposes these two materials when the shot is disposed.
   */
  createSeeThroughMaterialPair(shotNumber: number): {
    bulletMat: StandardMaterial;
    pathMat: StandardMaterial;
  } {
    const bulletMat = new StandardMaterial(`mat_bullet_xrayoff_proxy_${shotNumber}`, this.scene);
    bulletMat.emissiveColor = new Color3(1.0, 0.54, 0.14);
    bulletMat.diffuseColor = Color3.Black();
    bulletMat.disableLighting = true;
    bulletMat.disableDepthWrite = true;
    bulletMat.backFaceCulling = true;
    bulletMat.alphaMode = Constants.ALPHA_COMBINE;
    bulletMat.depthFunction = Constants.GREATER;
    bulletMat.alpha = 0.52;

    const pathMat = new StandardMaterial(`mat_bullet_xrayoff_path_${shotNumber}`, this.scene);
    pathMat.emissiveColor = new Color3(1.0, 0.42, 0.11);
    pathMat.diffuseColor = Color3.Black();
    pathMat.disableLighting = true;
    pathMat.disableDepthWrite = true;
    pathMat.backFaceCulling = true;
    pathMat.alphaMode = Constants.ALPHA_COMBINE;
    pathMat.depthFunction = Constants.GREATER;
    pathMat.alpha = 0.26;

    return { bulletMat, pathMat };
  }

  /** Builds a caliber-accurate PBR projectile, optional halo, and X-Ray-OFF occluded heat proxy */
  buildBulletModel(
    weapon: WeaponSpec,
    namePrefix: string,
    parent: TransformNode,
    seeThroughMat: StandardMaterial | null,
    isDetailed: boolean
  ): BuiltBulletModel {
    const dims = resolveCaliberDimensions(weapon);
    const r = dims.radius;
    const len = dims.length;
    const half = len * 0.5;
    const root = new TransformNode(`${namePrefix}_root`, this.scene);
    root.parent = parent;
    const jhpPetals: Mesh[] = [];

    let core: Mesh;
    let proxyShape: Vector3[] | null = null;

    if (weapon.category === 'shotgun' && !weapon.isSlug) {
      const segs = weapon.ammoId === 'shotgun_birdshot' && !isDetailed ? 6 : 12;
      core = MeshBuilder.CreateSphere(
        `${namePrefix}_pellet`,
        { diameter: r * 2, segments: segs },
        this.scene
      );
      core.material = this.matLeadPBR;
      core.parent = root;
      core.isPickable = false;
    } else if (weapon.category === 'shotgun' && weapon.isSlug) {
      const profile = resampleLatheProfile([
        new Vector3(0.0001, -half, 0),
        new Vector3(r * 0.72, -half, 0),
        new Vector3(r * 0.72, -half * 0.65, 0),
        new Vector3(r * 0.96, -half * 0.62, 0),
        new Vector3(r, -half * 0.45, 0),
        new Vector3(r, half * 0.35, 0),
        new Vector3(r * 0.88, half * 0.68, 0),
        new Vector3(r * 0.62, half * 0.9, 0),
        new Vector3(r * 0.28, half * 0.98, 0),
        new Vector3(0.0001, half, 0),
      ]);
      core = MeshBuilder.CreateLathe(
        `${namePrefix}_slug`,
        { shape: profile, tessellation: isDetailed ? 24 : 14, invertUV: true, sideOrientation: Mesh.FRONTSIDE },
        this.scene
      );
      core.material = this.matLeadPBR;
      core.parent = root;
      core.isPickable = false;
      proxyShape = profile;
    } else if (weapon.category === 'rifle') {
      // Sleek boat-tail spitzer profile (base -> boat-tail -> rifled cylindrical shank -> secant ogive -> meplat)
      const btTopY = -half + len * 0.16;
      const ogiveStartY = -half + len * 0.5;
      const pts: Vector3[] = [
        new Vector3(0.00008, -half, 0),
        new Vector3(r * 0.76, -half, 0),
        new Vector3(r, btTopY, 0),
        new Vector3(r, ogiveStartY, 0),
      ];
      const ogiveSteps = 8;
      for (let i = 1; i <= ogiveSteps; i++) {
        const s = i / ogiveSteps;
        const y = ogiveStartY + (half - ogiveStartY) * s;
        const rx = r * (0.09 + 0.91 * Math.pow(1 - s, 0.76));
        pts.push(new Vector3(rx, y, 0));
      }
      pts.push(new Vector3(0.00008, half, 0));
      const profile = resampleLatheProfile(pts, 24);
      core = MeshBuilder.CreateLathe(
        `${namePrefix}_spitzer`,
        { shape: profile, tessellation: isDetailed ? 24 : 14, invertUV: true, sideOrientation: Mesh.FRONTSIDE },
        this.scene
      );
      core.material = this.matCopperPBR;
      core.parent = root;
      core.isPickable = false;
      proxyShape = profile;

      if (weapon.ammoId === 'rifle_ap' || weapon.ammoId === 'rifle_sp') {
        const capStart = half * 0.48;
        const capHeight = half - capStart;
        const capBotDiam = r * 0.54 * 2;
        const tipCap = MeshBuilder.CreateCylinder(
          `${namePrefix}_tip_cap`,
          {
            height: capHeight,
            diameterTop: r * 0.16,
            diameterBottom: capBotDiam,
            tessellation: isDetailed ? 18 : 10,
          },
          this.scene
        );
        tipCap.position.y = capStart + capHeight * 0.5 + 0.0001;
        tipCap.material = weapon.ammoId === 'rifle_ap' ? this.matApBlackTip : this.matSpLeadTip;
        tipCap.parent = root;
        tipCap.isPickable = false;
      }
    } else if (weapon.expandsOnImpact) {
      // Caliber-accurate Jacketed Hollow Point with recessed cavity cup & 6 articulated petals
      const ogiveStartY = -half + len * 0.52;
      const pts: Vector3[] = [
        new Vector3(0.00008, -half, 0),
        new Vector3(r * 0.94, -half, 0),
        new Vector3(r, -half + len * 0.06, 0),
        new Vector3(r, ogiveStartY, 0),
        new Vector3(r * 0.86, half * 0.45, 0),
        new Vector3(r * 0.62, half * 0.94, 0),
        new Vector3(r * 0.5, half, 0),
        new Vector3(r * 0.36, half * 0.95, 0),
        new Vector3(r * 0.24, half * 0.48, 0),
        new Vector3(0.00008, half * 0.4, 0),
      ];
      const profile = resampleLatheProfile(pts, 24);
      core = MeshBuilder.CreateLathe(
        `${namePrefix}_jhp`,
        { shape: profile, tessellation: isDetailed ? 24 : 14, invertUV: true, sideOrientation: Mesh.FRONTSIDE },
        this.scene
      );
      core.material = this.matCopperPBR;
      core.parent = root;
      core.isPickable = false;
      proxyShape = resampleLatheProfile(
        [
          new Vector3(0.00008, -half, 0),
          new Vector3(r * 0.96, -half, 0),
          new Vector3(r, ogiveStartY, 0),
          new Vector3(r * 0.58, half, 0),
          new Vector3(0.00008, half, 0),
        ],
        14
      );

      const petalRad = r * 0.62;
      const petalY = half * 0.52;
      for (let i = 0; i < 6; i++) {
        const ang = (i / 6) * Math.PI * 2;
        const petal = MeshBuilder.CreateBox(
          `${namePrefix}_petal_${i}`,
          { width: r * 0.56, height: len * 0.38, depth: r * 0.22 },
          this.scene
        );
        petal.position.set(Math.cos(ang) * petalRad, petalY, Math.sin(ang) * petalRad);
        petal.rotation.y = -ang + Math.PI / 2;
        petal.material = this.matCopperPBR;
        petal.parent = root;
        petal.isPickable = false;
        jhpPetals.push(petal);
      }
    } else {
      // Pistol FMJ: chamfered base, cylindrical rifled shank, smooth rounded (or magnum truncated) ogive
      const isTruncatedMagnum = weapon.id === 'desert_eagle_50ae';
      const ogiveStartY = -half + len * 0.5;
      const pts: Vector3[] = [
        new Vector3(0.00008, -half, 0),
        new Vector3(r * 0.92, -half, 0),
        new Vector3(r, -half + len * 0.06, 0),
        new Vector3(r, ogiveStartY, 0),
      ];
      const ogiveSteps = 8;
      for (let i = 1; i <= ogiveSteps; i++) {
        const s = i / ogiveSteps;
        const y = ogiveStartY + (half - ogiveStartY) * s;
        const rx = isTruncatedMagnum
          ? r * (0.46 + 0.54 * Math.pow(1 - s, 0.75))
          : r * Math.sqrt(Math.max(0.01, 1 - s * s));
        pts.push(new Vector3(rx, y, 0));
      }
      pts.push(new Vector3(0.00008, half, 0));
      const profile = resampleLatheProfile(pts, 22);
      core = MeshBuilder.CreateLathe(
        `${namePrefix}_fmj`,
        { shape: profile, tessellation: isDetailed ? 22 : 14, invertUV: true, sideOrientation: Mesh.FRONTSIDE },
        this.scene
      );
      core.material = this.matCopperPBR;
      core.parent = root;
      core.isPickable = false;
      proxyShape = profile;
    }

    // Tight additive hot-metal rim halo (projectile-owned only; never blinds Bullet-Chase POV)
    let haloMesh: Mesh | null = null;
    if (isDetailed && weapon.ammoId !== 'shotgun_birdshot') {
      const haloSize = Math.max(len * 1.48, r * 3.8);
      haloMesh = MeshBuilder.CreatePlane(`${namePrefix}_hot_halo`, { size: haloSize }, this.scene);
      haloMesh.billboardMode = Mesh.BILLBOARDMODE_ALL;
      haloMesh.material = this.matHotHalo;
      haloMesh.parent = root;
      haloMesh.position.set(0, -len * 0.16, 0);
      haloMesh.isPickable = false;
      haloMesh.metadata = { isBulletVfx: true };
    }

    // Occluded X-Ray-OFF heat-silhouette proxy (parented to core -> inherits spin, tumble & expansion)
    let seeThroughMesh: Mesh | null = null;
    if (isDetailed && seeThroughMat) {
      if (proxyShape) {
        seeThroughMesh = MeshBuilder.CreateLathe(
          `${namePrefix}_xrayoff_proxy`,
          { shape: proxyShape, tessellation: 12, sideOrientation: Mesh.FRONTSIDE },
          this.scene
        );
      } else {
        seeThroughMesh = MeshBuilder.CreateSphere(
          `${namePrefix}_xrayoff_proxy`,
          { diameter: r * 2, segments: 8 },
          this.scene
        );
      }
      seeThroughMesh.material = seeThroughMat;
      seeThroughMesh.renderingGroupId = BULLET_XRAY_OFF_GROUP;
      seeThroughMesh.parent = core;
      seeThroughMesh.scaling.setAll(1.04);
      seeThroughMesh.isPickable = false;
      seeThroughMesh.isVisible = false;
      seeThroughMesh.metadata = { isBulletVfx: true };
    }

    return {
      root,
      core,
      jhpPetals,
      haloMesh,
      seeThroughMesh,
      caliberRadius: r,
      bulletLength: len,
      overviewScaleCap: dims.overviewScaleCap,
    };
  }

  /**
   * Builds a velocity-accurate translucent Fresnel air-shock cone:
   * - Subsonic (< 0.96 Mach, e.g. .45 ACP 255 m/s): null
   * - Transonic (~0.96..1.18 Mach, e.g. 9mm / 12G): subtle wide-angle shimmer
   * - Supersonic (>= 1.18 Mach, rifles / .50 AE): crisp narrow translucent Mach cone
   */
  buildMachCone(
    name: string,
    velocityMs: number,
    caliberRadius: number,
    lowDetail: boolean
  ): MachConeSpec | null {
    const mach = velocityMs / 343;
    if (mach < 0.96) return null;

    const isTransonic = mach < 1.18;
    const halfAngleRad = isTransonic
      ? clamp(1.15 - (mach - 0.96) * 1.1, 0.9, 1.15)
      : clamp(Math.asin(1 / mach), 0.28, 0.9);
    const len = isTransonic
      ? 0.055 + (mach - 0.96) * 0.09
      : Math.min(0.145, 0.085 + (mach - 1.18) * 0.042);
    const peakAlpha = isTransonic
      ? 0.055 + (mach - 0.96) * 0.14
      : Math.min(0.24, 0.12 + (mach - 1.18) * 0.075);

    const rearRadius = Math.max(caliberRadius * 1.6, Math.tan(halfAngleRad) * len);
    const tipRadius = Math.max(0.0008, caliberRadius * 0.45);
    const shape: Vector3[] = [];
    const segs = 9;
    for (let i = 0; i <= segs; i++) {
      const f = i / segs; // 0 = rear rim (-len), 1 = apex (0)
      const y = -len * (1 - f);
      const x = tipRadius + (rearRadius - tipRadius) * (1 - f);
      shape.push(new Vector3(x, y, 0));
    }

    const mesh = MeshBuilder.CreateLathe(
      name,
      {
        shape,
        tessellation: lowDetail ? 14 : 24,
        invertUV: true,
        sideOrientation: Mesh.DOUBLESIDE,
      },
      this.scene
    );
    mesh.material = this.matMachCone;
    mesh.isPickable = false;
    mesh.isVisible = false;
    mesh.metadata = { isBulletVfx: true };
    return { mesh, peakAlpha, isTransonic };
  }

  /**
   * Builds a C1-smooth fusiform temporary cavity spindle (`r(s) = sin(s*PI)^1.6`) that pinches
   * smoothly to zero at both entry and exit poles so it can never protrude past skin boundaries.
   */
  buildTempCavitySpindle(name: string, parent: TransformNode, material: Material, lowDetail: boolean): Mesh {
    const stations = 18;
    const shape: Vector3[] = [];
    for (let i = 0; i <= stations; i++) {
      const s = i / stations;
      const y = -1 + 2 * s;
      const r = Math.pow(Math.max(0, Math.sin(s * Math.PI)), 1.6);
      shape.push(new Vector3(r, y, 0));
    }
    const mesh = MeshBuilder.CreateLathe(
      name,
      { shape, tessellation: lowDetail ? 14 : 20, sideOrientation: Mesh.DOUBLESIDE },
      this.scene
    );
    mesh.material = material;
    mesh.parent = parent;
    mesh.isPickable = false;
    mesh.isVisible = false;
    return mesh;
  }

  /** Builds a unit-scaled aerodynamic velocity-stretched teardrop droplet (`+Y` nose, `-Y` tapered tail) */
  buildExitTeardropMesh(name: string, parent: TransformNode): Mesh {
    const shape: Vector3[] = [
      new Vector3(0.0001, -0.65, 0),
      new Vector3(0.025, -0.45, 0),
      new Vector3(0.058, -0.18, 0),
      new Vector3(0.088, 0.06, 0),
      new Vector3(0.09, 0.2, 0),
      new Vector3(0.065, 0.3, 0),
      new Vector3(0.028, 0.345, 0),
      new Vector3(0.0001, 0.35, 0),
    ];
    const mesh = MeshBuilder.CreateLathe(
      name,
      { shape, tessellation: 7, sideOrientation: Mesh.FRONTSIDE },
      this.scene
    );
    mesh.material = this.matExitStreak;
    mesh.parent = parent;
    mesh.isPickable = false;
    mesh.isVisible = false;
    return mesh;
  }

  /** Builds an open-ended translucent exit mist plume flaring gently from `y = 0` to `y = 1` */
  buildExitPlumeMesh(name: string, parent: TransformNode, lowDetail: boolean): Mesh {
    const shape: Vector3[] = [];
    const steps = 8;
    for (let i = 0; i <= steps; i++) {
      const s = i / steps;
      const r = 0.05 + 0.45 * Math.pow(s, 0.78);
      shape.push(new Vector3(r, s, 0));
    }
    const mesh = MeshBuilder.CreateLathe(
      name,
      { shape, tessellation: lowDetail ? 12 : 18, invertUV: true, sideOrientation: Mesh.DOUBLESIDE },
      this.scene
    );
    mesh.material = this.matExitPlume;
    mesh.parent = parent;
    mesh.isPickable = false;
    mesh.isVisible = false;
    return mesh;
  }

  private paintCopperTextures(
    albedoTex: DynamicTexture,
    bumpTex: DynamicTexture,
    emissiveTex: DynamicTexture
  ): void {
    const size = 256;
    const aCtx = albedoTex.getContext();
    const bCtx = bumpTex.getContext();
    const eCtx = emissiveTex.getContext();
    const aImg = aCtx.getImageData(0, 0, size, size);
    const bImg = bCtx.getImageData(0, 0, size, size);
    const eImg = eCtx.getImageData(0, 0, size, size);
    const height = new Float32Array(size * size);

    for (let y = 0; y < size; y++) {
      // DynamicTexture default invertY=true => canvas top (y=0) maps to v=1 (nose), bottom maps to v=0 (base)
      const v = 1 - y / (size - 1);
      for (let x = 0; x < size; x++) {
        const u = x / size;
        const idx = y * size + x;
        const p = idx * 4;

        let h = 0;
        let grooveShade = 0;
        let cannelureShade = 0;

        if (v >= 0.13 && v <= 0.59) {
          const bandFade = smooth01((v - 0.13) / 0.04) * smooth01((0.59 - v) / 0.05);
          const helixPhase = (u * 6 + v * 2.15) * Math.PI * 2;
          const ridge = Math.cos(helixPhase);
          const grooveMask = smooth01((-ridge - 0.12) / 0.35);
          grooveShade = grooveMask * bandFade;
          h -= 0.72 * grooveShade;
        }

        if (v >= 0.33 && v <= 0.4) {
          const cFade = smooth01((v - 0.33) / 0.015) * smooth01((0.4 - v) / 0.015);
          const crimp = 0.5 + 0.5 * Math.cos(u * 36 * Math.PI * 2);
          cannelureShade = cFade * (0.45 + 0.55 * crimp);
          h -= 0.52 * cannelureShade;
        }

        const brush = 0.5 + 0.5 * Math.sin(u * 18 * Math.PI * 2 + v * 1.4);
        h += (brush - 0.5) * 0.06;
        height[idx] = h;

        let rCol: number;
        let gCol: number;
        let bCol: number;

        if (v < 0.14) {
          const baseGrad = smooth01(v / 0.12);
          const rimFactor = smooth01((v - 0.09) / 0.04);
          rCol = 44 + 26 * baseGrad + 62 * rimFactor;
          gCol = 48 + 28 * baseGrad + 34 * rimFactor;
          bCol = 56 + 32 * baseGrad + 18 * rimFactor;
        } else {
          const landBoost = 1 - grooveShade;
          rCol = 204 + 34 * landBoost * brush - 128 * grooveShade - 68 * cannelureShade;
          gCol = 124 + 48 * landBoost * brush - 82 * grooveShade - 48 * cannelureShade;
          bCol = 64 + 36 * landBoost * brush - 44 * grooveShade - 28 * cannelureShade;
        }

        aImg.data[p] = clamp(Math.round(rCol), 0, 255);
        aImg.data[p + 1] = clamp(Math.round(gCol), 0, 255);
        aImg.data[p + 2] = clamp(Math.round(bCol), 0, 255);
        aImg.data[p + 3] = 255;

        const baseGlow = 1 - smooth01((v - 0.05) / 0.3);
        const landRim = (1 - grooveShade) * smooth01(1 - v * 1.35) * 0.14;
        const glow = clamp01(baseGlow * 0.92 + landRim);
        eImg.data[p] = clamp(Math.round(255 * glow), 0, 255);
        eImg.data[p + 1] = clamp(Math.round((132 * baseGlow + 90 * landRim) * glow), 0, 255);
        eImg.data[p + 2] = clamp(Math.round(30 * baseGlow * baseGlow), 0, 255);
        eImg.data[p + 3] = 255;
      }
    }

    const strength = 5.5;
    for (let y = 0; y < size; y++) {
      const ym = Math.max(0, y - 1);
      const yp = Math.min(size - 1, y + 1);
      for (let x = 0; x < size; x++) {
        const xm = (x - 1 + size) % size;
        const xp = (x + 1) % size;
        const dhdu = (height[y * size + xp] - height[y * size + xm]) * strength;
        const dhdv = (height[ym * size + x] - height[yp * size + x]) * strength;
        let nx = -dhdu;
        let ny = -dhdv;
        let nz = 1.0;
        const inv = 1 / Math.hypot(nx, ny, nz);
        nx *= inv;
        ny *= inv;
        nz *= inv;
        const p = (y * size + x) * 4;
        bImg.data[p] = Math.round((nx * 0.5 + 0.5) * 255);
        bImg.data[p + 1] = Math.round((ny * 0.5 + 0.5) * 255);
        bImg.data[p + 2] = Math.round((nz * 0.5 + 0.5) * 255);
        bImg.data[p + 3] = 255;
      }
    }

    aCtx.putImageData(aImg, 0, 0);
    bCtx.putImageData(bImg, 0, 0);
    eCtx.putImageData(eImg, 0, 0);
    albedoTex.update(true);
    bumpTex.update(true);
    emissiveTex.update(true);
  }

  private paintLeadTextures(albedoTex: DynamicTexture, bumpTex: DynamicTexture): void {
    const size = 128;
    const aCtx = albedoTex.getContext();
    const bCtx = bumpTex.getContext();
    const aImg = aCtx.getImageData(0, 0, size, size);
    const bImg = bCtx.getImageData(0, 0, size, size);
    const height = new Float32Array(size * size);

    for (let y = 0; y < size; y++) {
      const v = 1 - y / (size - 1);
      for (let x = 0; x < size; x++) {
        const u = x / size;
        const idx = y * size + x;
        const p = idx * 4;
        const band = smooth01((v - 0.14) / 0.08) * smooth01((0.76 - v) / 0.08);
        const rib = smooth01((-Math.cos((u * 12 + v * 2.4) * Math.PI * 2) - 0.1) / 0.35) * band;
        height[idx] = -0.75 * rib;

        const baseShade = 94 + 34 * (1 - rib) - 44 * rib;
        aImg.data[p] = clamp(Math.round(baseShade * 0.96), 0, 255);
        aImg.data[p + 1] = clamp(Math.round(baseShade), 0, 255);
        aImg.data[p + 2] = clamp(Math.round(baseShade * 1.08), 0, 255);
        aImg.data[p + 3] = 255;
      }
    }

    const strength = 4.5;
    for (let y = 0; y < size; y++) {
      const ym = Math.max(0, y - 1);
      const yp = Math.min(size - 1, y + 1);
      for (let x = 0; x < size; x++) {
        const xm = (x - 1 + size) % size;
        const xp = (x + 1) % size;
        const dhdu = (height[y * size + xp] - height[y * size + xm]) * strength;
        const dhdv = (height[ym * size + x] - height[yp * size + x]) * strength;
        let nx = -dhdu;
        let ny = -dhdv;
        let nz = 1;
        const inv = 1 / Math.hypot(nx, ny, nz);
        nx *= inv;
        ny *= inv;
        nz *= inv;
        const p = (y * size + x) * 4;
        bImg.data[p] = Math.round((nx * 0.5 + 0.5) * 255);
        bImg.data[p + 1] = Math.round((ny * 0.5 + 0.5) * 255);
        bImg.data[p + 2] = Math.round((nz * 0.5 + 0.5) * 255);
        bImg.data[p + 3] = 255;
      }
    }

    aCtx.putImageData(aImg, 0, 0);
    bCtx.putImageData(bImg, 0, 0);
    albedoTex.update(true);
    bumpTex.update(true);
  }

  private paintHaloTexture(tex: DynamicTexture): void {
    const size = 128;
    const ctx = tex.getContext();
    ctx.clearRect(0, 0, size, size);
    const half = size * 0.5;
    const grad = ctx.createRadialGradient(half, half, 0, half, half, half);
    grad.addColorStop(0.0, 'rgba(255, 224, 155, 0.52)');
    grad.addColorStop(0.28, 'rgba(255, 148, 52, 0.30)');
    grad.addColorStop(0.62, 'rgba(255, 86, 18, 0.09)');
    grad.addColorStop(1.0, 'rgba(255, 48, 8, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
    tex.update(true);
  }

  private paintTracerTexture(tex: DynamicTexture): void {
    const { width, height } = tex.getSize();
    const ctx = tex.getContext();
    ctx.clearRect(0, 0, width, height);
    const grad = ctx.createLinearGradient(0, 0, 0, height);
    grad.addColorStop(0.0, 'rgba(255, 240, 195, 0.0)');
    grad.addColorStop(0.06, 'rgba(255, 232, 168, 0.92)');
    grad.addColorStop(0.28, 'rgba(255, 142, 46, 0.62)');
    grad.addColorStop(0.68, 'rgba(255, 92, 20, 0.22)');
    grad.addColorStop(1.0, 'rgba(255, 58, 12, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
    tex.update(true);
  }

  private paintMachAlphaTexture(tex: DynamicTexture): void {
    const { width, height } = tex.getSize();
    const ctx = tex.getContext();
    const img = ctx.getImageData(0, 0, width, height);
    for (let y = 0; y < height; y++) {
      const v = 1 - y / (height - 1);
      const rearFade = Math.pow(smooth01(v / 0.88), 2.1);
      const tipFade = smooth01((1 - v) / 0.05);
      const shear = 0.85 + 0.15 * Math.sin(v * Math.PI * 10);
      const val = clamp(Math.round(255 * rearFade * tipFade * shear), 0, 255);
      for (let x = 0; x < width; x++) {
        const p = (y * width + x) * 4;
        img.data[p] = val;
        img.data[p + 1] = val;
        img.data[p + 2] = val;
        img.data[p + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    tex.update(true);
  }

  private paintWakeTexture(tex: DynamicTexture): void {
    const { width, height } = tex.getSize();
    const ctx = tex.getContext();
    const img = ctx.getImageData(0, 0, width, height);
    for (let y = 0; y < height; y++) {
      const v = 1 - y / (height - 1);
      const axialFade = smooth01(v / 0.25) * smooth01((1 - v) / 0.14) * Math.pow(v, 0.65);
      for (let x = 0; x < width; x++) {
        const u = x / (width - 1);
        const across = Math.pow(Math.max(0, Math.sin(u * Math.PI)), 1.45);
        const a = clamp(Math.round(255 * axialFade * across), 0, 255);
        const p = (y * width + x) * 4;
        img.data[p] = 255;
        img.data[p + 1] = 255;
        img.data[p + 2] = 255;
        img.data[p + 3] = a;
      }
    }
    ctx.putImageData(img, 0, 0);
    tex.update(true);
  }

  private paintPlumeAlphaTexture(tex: DynamicTexture): void {
    const { width, height } = tex.getSize();
    const ctx = tex.getContext();
    const img = ctx.getImageData(0, 0, width, height);
    for (let y = 0; y < height; y++) {
      const v = 1 - y / (height - 1);
      const throatFade = smooth01(v / 0.16);
      const farFade = Math.pow(smooth01((1 - v) / 0.68), 1.6);
      const val = clamp(Math.round(255 * throatFade * farFade), 0, 255);
      for (let x = 0; x < width; x++) {
        const p = (y * width + x) * 4;
        img.data[p] = val;
        img.data[p + 1] = val;
        img.data[p + 2] = val;
        img.data[p + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    tex.update(true);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const mat of this.materials) {
      if (mat && typeof mat.dispose === 'function') {
        mat.dispose(false, false);
      }
    }
    this.materials.length = 0;
    for (const tex of this.textures) {
      tex.dispose();
    }
    this.textures.length = 0;
  }
}
