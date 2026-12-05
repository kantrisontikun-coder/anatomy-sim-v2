import {
  Color3,
  DynamicTexture,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  Scene,
  StandardMaterial,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import type { OrganId, ShotReport, VitalsSnapshot } from '../types';
import type { BuiltOrgansRig } from './organBuilder';

const HEMOPERITONEUM_ORGANS = new Set<OrganId>(['liver', 'spleen', 'aorta', 'kidneys', 'pancreas']);
const GI_PERFORATION_ORGANS = new Set<OrganId>([
  'stomach',
  'gallbladder',
  'duodenum',
  'smallIntestine',
  'largeIntestine',
]);
const FRACTURE_MARK_ORGANS = new Set<OrganId>([
  'ribcage',
  'spine',
  'liver',
  'spleen',
  'kidneys',
  'heart',
]);

function createFractureMarkTexture(scene: Scene): DynamicTexture {
  const tex = new DynamicTexture('tex_organ_fracture_mark', { width: 128, height: 128 }, scene, true);
  tex.hasAlpha = true;
  const ctx = tex.getContext() as unknown as CanvasRenderingContext2D;
  ctx.clearRect(0, 0, 128, 128);

  // Dark laceration / cortical fracture star burst
  const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 54);
  g.addColorStop(0, 'rgba(30, 3, 6, 0.96)');
  g.addColorStop(0.45, 'rgba(92, 8, 14, 0.78)');
  g.addColorStop(1, 'rgba(92, 8, 14, 0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(64, 64, 54, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = 'rgba(18, 2, 4, 0.92)';
  ctx.lineWidth = 3.2;
  const rays = [
    [64, 64, 18, 34],
    [64, 64, 108, 42],
    [64, 64, 96, 106],
    [64, 64, 24, 98],
    [64, 64, 62, 12],
  ];
  for (const [x1, y1, x2, y2] of rays) {
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo((x1 + x2) * 0.5 + 4, (y1 + y2) * 0.5 - 3);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  tex.update();
  return tex;
}

/**
 * Phase 4: Living 3D Anatomy & Internal Pathology Controller
 * - Live breathing (lungs + ribcage) synced to RR
 * - Live heartbeat (heart systolic contraction) synced to HR
 * - Hemopneumothorax (unilateral/bilateral lung collapse toward hilum + rising pleural blood)
 * - Hemoperitoneum (rising abdominal/pelvic blood cavity fluid)
 * - Cardiac Tamponade (bloody pericardial sac swelling + dampened systolic amplitude)
 * - GI Perforation (translucent yellow-green bile/gastric leak)
 * - Localized fracture/laceration marks on ribcage/spine/solid organs
 * - Clean 100% reset restoring original scales, positions, and disposing pathology meshes without destroying shared materials
 */
export class LivingAnatomyController {
  private readonly scene: Scene;
  private readonly organsRig: BuiltOrgansRig;
  private readonly organFXRoot: TransformNode;
  private readonly bodyFXRoot: TransformNode;

  // Shared materials (NEVER disposed on reset)
  private readonly matInternalBlood: PBRMaterial;
  private readonly matPericardialBlood: PBRMaterial;
  private readonly matGiBileLeak: PBRMaterial;
  private readonly matFractureMark: StandardMaterial;

  // Persistent pathology cavity meshes inside organRoot (toggled & scaled smoothly)
  private readonly pleuralFluidRight: Mesh;
  private readonly pleuralFluidLeft: Mesh;
  private readonly hemoperitoneumMesh: Mesh;
  private readonly tamponadeSacMesh: Mesh;

  // Dynamic localized marks (GI leaks + bone/organ laceration decals, disposed on reset)
  private readonly dynamicMeshes: Mesh[] = [];

  // Lung mesh refs
  private readonly rightLungMesh: Mesh | null;
  private readonly leftLungMesh: Mesh | null;
  private readonly rightLungBasePos: Vector3;
  private readonly leftLungBasePos: Vector3;
  private readonly rightLungBaseScale: Vector3;
  private readonly leftLungBaseScale: Vector3;
  private readonly heartBasePos: Vector3;
  private readonly ribcageBasePos: Vector3;
  private readonly heartBaseScale: Vector3;
  private readonly ribcageBaseScale: Vector3;
  private readonly ribcagePivotLocal: Vector3;

  // Accumulated injury flags
  private rightLungInjured = false;
  private leftLungInjured = false;
  private hemoperitoneumSeverity = 0; // 0..1
  private cardiacTamponadeSeverity = 0; // 0..1

  // Animation accumulators
  private breathPhase = 0;
  private heartPhase = 0;
  private timeLapseMinutes = 0;
  private latestShotNumber = 0;
  private upperThoraxSevered = false;
  private xrayVisible = false;

  constructor(scene: Scene, organsRig: BuiltOrgansRig, subjectRig: TransformNode) {
    this.scene = scene;
    this.organsRig = organsRig;

    // Cavity fluid meshes live inside organRoot (or subjectRig anatomical cavity frame for embedded GLB anatomy)
    this.organFXRoot = new TransformNode('living_anatomy_organ_fx', scene);
    if (organsRig.isEmbeddedAnatomy) {
      this.organFXRoot.parent = subjectRig;
      this.organFXRoot.position.set(0, 1.028, 0.002);
    } else {
      this.organFXRoot.parent = organsRig.organRoot;
    }

    // Exact world-hit localized decals/GI leaks live under subjectRig (follow recoil!)
    this.bodyFXRoot = new TransformNode('living_anatomy_body_fx', scene);
    this.bodyFXRoot.parent = subjectRig;

    // Locate individual lungs & capture base positions
    this.rightLungMesh =
      organsRig.organMeshes.lungs.find(
        (m) => m.name === 'organ_lung_right' || m.metadata?.organSide === 'right'
      ) ?? null;
    this.leftLungMesh =
      organsRig.organMeshes.lungs.find(
        (m) => m.name === 'organ_lung_left' || m.metadata?.organSide === 'left'
      ) ?? null;
    this.rightLungBasePos = this.rightLungMesh?.position.clone() ?? Vector3.Zero();
    this.leftLungBasePos = this.leftLungMesh?.position.clone() ?? Vector3.Zero();
    this.rightLungBaseScale = this.rightLungMesh?.scaling.clone() ?? Vector3.One();
    this.leftLungBaseScale = this.leftLungMesh?.scaling.clone() ?? Vector3.One();
    this.heartBasePos = organsRig.organGroups.heart.position.clone();
    this.ribcageBasePos = organsRig.organGroups.ribcage.position.clone();
    this.heartBaseScale = organsRig.organGroups.heart.scaling.clone();
    this.ribcageBaseScale = organsRig.organGroups.ribcage.scaling.clone();

    if (organsRig.isEmbeddedAnatomy) {
      const thoracicRibs = organsRig.organMeshes.ribcage.filter(
        (m) => !m.metadata?.isCompositeCranialThoracic
      );
      const refRibs = thoracicRibs.length > 0 ? thoracicRibs : organsRig.organMeshes.ribcage;
      if (refRibs.length > 0) {
        const sum = Vector3.Zero();
        let count = 0;
        for (const m of refRibs) {
          m.refreshBoundingInfo(false, false);
          const c = m.getBoundingInfo().boundingBox.center;
          if (Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.z)) {
            sum.addInPlace(c);
            count++;
          }
        }
        this.ribcagePivotLocal = count > 0 ? sum.scale(1 / count) : new Vector3(0, 1.21, -0.01);
      } else {
        this.ribcagePivotLocal = new Vector3(0, 1.21, -0.01);
      }
    } else {
      this.ribcagePivotLocal = Vector3.Zero();
    }

    // Shared materials
    this.matInternalBlood = new PBRMaterial('mat_internal_cavity_blood', scene);
    this.matInternalBlood.albedoColor = new Color3(0.46, 0.025, 0.045);
    this.matInternalBlood.emissiveColor = new Color3(0.08, 0.004, 0.008);
    this.matInternalBlood.metallic = 0.04;
    this.matInternalBlood.roughness = 0.16;
    this.matInternalBlood.alpha = 0.72;
    this.matInternalBlood.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
    this.matInternalBlood.needDepthPrePass = false;

    this.matPericardialBlood = new PBRMaterial('mat_pericardial_tamponade', scene);
    this.matPericardialBlood.albedoColor = new Color3(0.62, 0.04, 0.08);
    this.matPericardialBlood.emissiveColor = new Color3(0.14, 0.01, 0.02);
    this.matPericardialBlood.metallic = 0.02;
    this.matPericardialBlood.roughness = 0.18;
    this.matPericardialBlood.alpha = 0.56;
    this.matPericardialBlood.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;

    this.matGiBileLeak = new PBRMaterial('mat_gi_bile_leak', scene);
    this.matGiBileLeak.albedoColor = new Color3(0.66, 0.62, 0.11);
    this.matGiBileLeak.emissiveColor = new Color3(0.14, 0.13, 0.02);
    this.matGiBileLeak.metallic = 0.0;
    this.matGiBileLeak.roughness = 0.24;
    this.matGiBileLeak.alpha = 0.66;
    this.matGiBileLeak.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;

    const fracTex = createFractureMarkTexture(scene);
    this.matFractureMark = new StandardMaterial('mat_organ_fracture_mark', scene);
    this.matFractureMark.diffuseTexture = fracTex;
    this.matFractureMark.diffuseTexture.hasAlpha = true;
    this.matFractureMark.useAlphaFromDiffuseTexture = true;
    this.matFractureMark.emissiveColor = new Color3(0.12, 0.01, 0.015);
    this.matFractureMark.specularColor = Color3.Black();
    this.matFractureMark.backFaceCulling = false;

    // 1. Pleural Blood Fluid meshes (Right +X & Left -X lower hemithorax inside organRoot)
    this.pleuralFluidRight = MeshBuilder.CreateCylinder(
      'fx_pleural_blood_right',
      { height: 0.068, diameterTop: 0.072, diameterBottom: 0.078, tessellation: 18 },
      scene
    );
    this.pleuralFluidRight.material = this.matInternalBlood;
    this.pleuralFluidRight.parent = this.organFXRoot;
    this.pleuralFluidRight.position.set(0.056, 0.205, -0.008);
    this.pleuralFluidRight.isPickable = false;
    this.pleuralFluidRight.setEnabled(false);

    this.pleuralFluidLeft = MeshBuilder.CreateCylinder(
      'fx_pleural_blood_left',
      { height: 0.068, diameterTop: 0.072, diameterBottom: 0.078, tessellation: 18 },
      scene
    );
    this.pleuralFluidLeft.material = this.matInternalBlood;
    this.pleuralFluidLeft.parent = this.organFXRoot;
    this.pleuralFluidLeft.position.set(-0.056, 0.200, -0.008);
    this.pleuralFluidLeft.isPickable = false;
    this.pleuralFluidLeft.setEnabled(false);

    // 2. Hemoperitoneum (abdominal / pelvic internal blood pool inside organRoot)
    this.hemoperitoneumMesh = MeshBuilder.CreateCylinder(
      'fx_hemoperitoneum_pool',
      { height: 0.11, diameterTop: 0.165, diameterBottom: 0.135, tessellation: 24 },
      scene
    );
    this.hemoperitoneumMesh.material = this.matInternalBlood;
    this.hemoperitoneumMesh.parent = this.organFXRoot;
    this.hemoperitoneumMesh.position.set(0, -0.035, 0.004);
    this.hemoperitoneumMesh.scaling.set(1.0, 0.05, 0.68);
    this.hemoperitoneumMesh.isPickable = false;
    this.hemoperitoneumMesh.setEnabled(false);

    // 3. Cardiac Tamponade (distended bloody pericardial sac wrapping heart)
    this.tamponadeSacMesh = MeshBuilder.CreateSphere(
      'fx_cardiac_tamponade_sac',
      { diameterX: 0.088, diameterY: 0.095, diameterZ: 0.076, segments: 18 },
      scene
    );
    this.tamponadeSacMesh.material = this.matPericardialBlood;
    if (organsRig.isEmbeddedAnatomy) {
      this.tamponadeSacMesh.parent = this.organFXRoot;
      this.tamponadeSacMesh.position.set(-0.016, 0.21, 0.008);
    } else {
      this.tamponadeSacMesh.parent = organsRig.organGroups.heart;
      this.tamponadeSacMesh.position.set(-0.016, 0.238, 0.018);
    }
    this.tamponadeSacMesh.isPickable = false;
    this.tamponadeSacMesh.setEnabled(false);

    this.setXRayVisible(false);
  }

  setXRayVisible(visible: boolean): void {
    this.xrayVisible = visible;
    const mask = visible ? 0x0fffffff : 0;
    this.pleuralFluidRight.layerMask = mask;
    this.pleuralFluidLeft.layerMask = mask;
    this.hemoperitoneumMesh.layerMask = mask;
    this.tamponadeSacMesh.layerMask = mask;
    for (let i = 0; i < this.dynamicMeshes.length; i++) {
      const m = this.dynamicMeshes[i];
      if (!m.isDisposed()) {
        m.layerMask = mask;
      }
    }
  }

  setTimeLapseMinutes(minutes: number): void {
    this.timeLapseMinutes = Math.max(0, Math.min(30, minutes));
  }

  syncLatestShotProgress(u01: number): void {
    const showLatest = u01 >= 0.35;
    for (const m of this.dynamicMeshes) {
      const sn = (m.metadata?.shotNumber as number) ?? 0;
      m.setEnabled(sn < this.latestShotNumber ? true : showLatest);
    }
  }

  recordShotPathology(report: ShotReport): void {
    for (const m of this.dynamicMeshes) {
      m.setEnabled(true);
    }
    this.latestShotNumber = report.shotNumber;

    // Analyze every hit organ across projectiles to trigger exact anatomical pathology
    for (const proj of report.projectiles) {
      if (!proj.hitCharacter) continue;

      for (const oh of proj.organHits) {
        const isDirectOrFrag = oh.hitType === 'direct' || oh.hitType === 'fragment';
        const pt = new Vector3(oh.entryPoint.x, oh.entryPoint.y, oh.entryPoint.z);

        // 1. Hemopneumothorax: determine anatomical right (+X) vs left (-X)
        if (oh.organId === 'lungs' && isDirectOrFrag) {
          if (pt.x >= 0) this.rightLungInjured = true;
          else this.leftLungInjured = true;
        }

        // 2. Hemoperitoneum (intra-abdominal hemorrhage)
        if (HEMOPERITONEUM_ORGANS.has(oh.organId)) {
          const boost = isDirectOrFrag ? 0.65 : 0.28;
          this.hemoperitoneumSeverity = Math.min(1, this.hemoperitoneumSeverity + boost);
        }

        // 3. Cardiac Tamponade
        if (oh.organId === 'heart' && isDirectOrFrag) {
          this.cardiacTamponadeSeverity = Math.min(1, this.cardiacTamponadeSeverity + 0.85);
        }

        // 4. GI Perforation: yellow-green bile / gastric leak cloud strictly inside abdominal cavity
        if (GI_PERFORATION_ORGANS.has(oh.organId) && isDirectOrFrag && this.dynamicMeshes.length < 28) {
          const leak = MeshBuilder.CreateSphere(
            `fx_gi_leak_${Date.now()}_${this.dynamicMeshes.length}`,
            { diameterX: 0.024, diameterY: 0.019, diameterZ: 0.021, segments: 10 },
            this.scene
          );
          leak.material = this.matGiBileLeak;
          leak.parent = this.bodyFXRoot;
          // Nudge slightly inward along Z so bile leak stays strictly behind anterior abdominal wall
          leak.position.set(pt.x * 0.85, pt.y, pt.z * 0.65);
          leak.isPickable = false;
          leak.layerMask = this.xrayVisible ? 0x0fffffff : 0;
          leak.setEnabled(false);
          leak.metadata = { isGiLeak: true, basePos: leak.position.clone(), shotNumber: report.shotNumber };
          this.dynamicMeshes.push(leak);
        }

        // 5. Localized Fracture / Laceration mark on bone or solid organ hit point
        if (FRACTURE_MARK_ORGANS.has(oh.organId) && isDirectOrFrag && this.dynamicMeshes.length < 32) {
          const mark = MeshBuilder.CreateSphere(
            `fx_organ_laceration_${Date.now()}_${this.dynamicMeshes.length}`,
            { diameter: 0.018, segments: 8 },
            this.scene
          );
          mark.material = this.matFractureMark;
          mark.parent = this.bodyFXRoot;
          mark.position.copyFrom(pt);
          mark.isPickable = false;
          mark.layerMask = this.xrayVisible ? 0x0fffffff : 0;
          mark.setEnabled(false);
          mark.metadata = { shotNumber: report.shotNumber };
          this.dynamicMeshes.push(mark);
        }
      }
    }
  }

  /** Allows Stab and Slash modes to trigger pleural fluid, cardiac tamponade sac, and hemoperitoneum FX */
  recordExternalOrganTrauma(opts: {
    readonly rightLungInjured?: boolean;
    readonly leftLungInjured?: boolean;
    readonly heartTamponadeBoost?: number;
    readonly hemoperitoneumBoost?: number;
  }): void {
    if (opts.rightLungInjured) this.rightLungInjured = true;
    if (opts.leftLungInjured) this.leftLungInjured = true;
    if (opts.heartTamponadeBoost && opts.heartTamponadeBoost > 0) {
      this.cardiacTamponadeSeverity = Math.min(1, this.cardiacTamponadeSeverity + opts.heartTamponadeBoost);
    }
    if (opts.hemoperitoneumBoost && opts.hemoperitoneumBoost > 0) {
      this.hemoperitoneumSeverity = Math.min(1, this.hemoperitoneumSeverity + opts.hemoperitoneumBoost);
    }
  }

  update(
    dt: number,
    vitals: VitalsSnapshot,
    externalOrganKinematics = false
  ): { recommendedSkinPallor: number } {
    const t01 = Math.pow(Math.min(1, this.timeLapseMinutes / 30), 0.58);
    // Even at t=0 (immediate), give mild initial visibility when injured so users see immediate reaction
    const immediateFloor = 0.24;
    const progress = immediateFloor + (1 - immediateFloor) * t01;

    // 1. Live Breathing synced to RR (breaths/min -> cycles/sec); halted once upper thorax is severed
    const rr = this.upperThoraxSevered ? 0 : vitals.rrPerMin;
    if (rr > 0) {
      this.breathPhase += dt * (rr / 60) * Math.PI * 2;
    }
    // Natural inhalation curve: smooth expansion, gentle exhale pause
    const breathWave = rr > 0 ? 0.5 + 0.5 * Math.sin(this.breathPhase) : 0;
    const lungBreathScale = 1 + breathWave * 0.028;

    // Apply subtle chest ribcage expansion around thoracic center (skipped when external organ vitality/kinematics owns ribcage)
    if (!externalOrganKinematics && !this.upperThoraxSevered) {
      const ribGroup = this.organsRig.organGroups.ribcage;
      if (this.organsRig.isEmbeddedAnatomy) {
        const sXZ = 1 + breathWave * 0.006;
        const sY = 1 + breathWave * 0.002;
        const sx = this.ribcageBaseScale.x * sXZ;
        const sy = this.ribcageBaseScale.y * sY;
        const sz = this.ribcageBaseScale.z * sXZ;
        ribGroup.scaling.set(sx, sy, sz);
        ribGroup.position.set(
          this.ribcageBasePos.x + this.ribcagePivotLocal.x * (this.ribcageBaseScale.x - sx),
          this.ribcageBasePos.y + this.ribcagePivotLocal.y * (this.ribcageBaseScale.y - sy),
          this.ribcageBasePos.z + this.ribcagePivotLocal.z * (this.ribcageBaseScale.z - sz)
        );
      } else {
        const ribBreathScale = 1 + breathWave * 0.018;
        ribGroup.scaling.set(
          this.ribcageBaseScale.x * ribBreathScale,
          this.ribcageBaseScale.y * (1 + breathWave * 0.01),
          this.ribcageBaseScale.z * ribBreathScale
        );
        ribGroup.position.set(
          this.ribcageBasePos.x,
          this.ribcageBasePos.y + breathWave * 0.002,
          this.ribcageBasePos.z
        );
      }
    }

    // Apply per-lung pleural fluid FX (and lung transform only when OrganPhysicsController is inactive)
    const updateLung = (
      mesh: Mesh | null,
      basePos: Vector3,
      injured: boolean,
      hilumX: number,
      pleuralMesh: Mesh
    ) => {
      if (this.upperThoraxSevered || !injured) {
        if (!externalOrganKinematics && mesh && !this.upperThoraxSevered) {
          const s = lungBreathScale;
          mesh.scaling.set(s, s, s);
          mesh.position.set(
            basePos.x + hilumX * (1 - s),
            basePos.y + 0.25 * (1 - s),
            basePos.z
          );
        }
        pleuralMesh.setEnabled(false);
      } else {
        if (!externalOrganKinematics && mesh) {
          // Injured lung collapses progressively down to ~42% volume toward hilum + reduced breathing excursion
          const collapseAmt = 0.56 * progress;
          const s = Math.max(0.42, (1 - collapseAmt) * (1 + breathWave * 0.015));
          mesh.scaling.set(s, s * 0.96, s);
          // Pull mesh toward hilum (hilumX * 0.55, y=0.265) as it deflates!
          mesh.position.set(
            basePos.x + hilumX * (1 - s) * 0.82,
            basePos.y + 0.268 * (1 - s),
            basePos.z - 0.008 * (1 - s)
          );
        }

        // Rising dark crimson pleural blood pool in lower hemithorax!
        pleuralMesh.setEnabled(true);
        const hScale = 0.22 + 0.95 * progress;
        pleuralMesh.scaling.set(1.0, hScale, 0.92);
        pleuralMesh.position.y = 0.184 + hScale * 0.032;
      }
    };

    updateLung(
      this.rightLungMesh,
      this.rightLungBasePos,
      this.rightLungInjured,
      0.055,
      this.pleuralFluidRight
    );
    updateLung(
      this.leftLungMesh,
      this.leftLungBasePos,
      this.leftLungInjured,
      -0.055,
      this.pleuralFluidLeft
    );

    // 2. Live Heartbeat synced to HR (skipped when OrganPhysicsController owns cardiac kinematics) + Cardiac Tamponade sac FX
    if (!externalOrganKinematics && !this.upperThoraxSevered) {
      const hr = vitals.hrBpm;
      if (hr > 0) {
        this.heartPhase += dt * (hr / 60) * Math.PI * 2;
      }
      // Sharp systolic lub-dub pulse shape
      const rawBeat = hr > 0 ? Math.pow(Math.max(0, Math.sin(this.heartPhase)), 6) : 0;
      const tamponadeDamping = 1 - this.cardiacTamponadeSeverity * 0.72 * progress;
      const heartAmp = 0.048 * tamponadeDamping;
      const hs = 1 + rawBeat * heartAmp;
      const heartGroup = this.organsRig.organGroups.heart;
      heartGroup.scaling.set(
        this.heartBaseScale.x * hs,
        this.heartBaseScale.y * hs,
        this.heartBaseScale.z * hs
      );
      // Keep heart anchored around its centroid (-0.016, 0.238, 0.018) in scaled space
      heartGroup.position.set(
        this.heartBasePos.x + -0.016 * this.heartBaseScale.x * (1 - hs),
        this.heartBasePos.y + 0.238 * this.heartBaseScale.y * (1 - hs),
        this.heartBasePos.z + 0.018 * this.heartBaseScale.z * (1 - hs)
      );
    }

    if (!this.upperThoraxSevered && this.cardiacTamponadeSeverity > 0.05) {
      this.tamponadeSacMesh.setEnabled(true);
      const sacScale = 0.88 + 0.34 * this.cardiacTamponadeSeverity * progress;
      this.tamponadeSacMesh.scaling.set(sacScale, sacScale, sacScale);
    } else {
      this.tamponadeSacMesh.setEnabled(false);
    }

    // 3. Hemoperitoneum (rising internal abdominal/pelvic blood level)
    if (this.hemoperitoneumSeverity > 0.05) {
      this.hemoperitoneumMesh.setEnabled(true);
      const lossBoost = Math.min(1, vitals.bloodLossMl / 1800);
      const fillFrac = Math.min(1, (0.2 + 0.8 * progress) * (0.45 + 0.55 * this.hemoperitoneumSeverity) + lossBoost * 0.25);
      const hScale = Math.max(0.14, fillFrac * 1.15);
      this.hemoperitoneumMesh.scaling.set(0.82 + fillFrac * 0.22, hScale, 0.65 + fillFrac * 0.14);
      this.hemoperitoneumMesh.position.y = -0.072 + hScale * 0.052;
    } else {
      this.hemoperitoneumMesh.setEnabled(false);
    }

    // 4. GI Perforation leak gentle spreading over Time-Lapse (strictly inside abdomen)
    for (const m of this.dynamicMeshes) {
      if (m.metadata?.isGiLeak) {
        const s = 0.72 + 0.52 * progress;
        m.scaling.set(s, s * 0.85, s * 0.85);
      }
    }

    // 5. Natural Skin Pallor at ATLS Class III–IV (bloodLossPct >= 30%)
    const recommendedSkinPallor =
      vitals.bloodLossPct < 28
        ? 0
        : Math.min(0.85, ((vitals.bloodLossPct - 28) / 22) * 0.85);

    return { recommendedSkinPallor };
  }

  /** Hides upper thoracic pathology meshes & dynamic decals above the waist cut plane on torso bisection */
  setUpperThoraxSevered(severed: boolean, cutPlanePoint?: Vector3, cutPlaneNormal?: Vector3): void {
    this.upperThoraxSevered = severed;
    if (!severed) return;
    this.pleuralFluidRight.setEnabled(false);
    this.pleuralFluidLeft.setEnabled(false);
    this.tamponadeSacMesh.setEnabled(false);

    if (cutPlanePoint && cutPlaneNormal) {
      for (const m of this.dynamicMeshes) {
        if (m.isDisposed()) continue;
        m.computeWorldMatrix(true);
        const worldPos = m.getAbsolutePosition();
        const signedD = Vector3.Dot(worldPos.subtract(cutPlanePoint), cutPlaneNormal);
        if (signedD > -0.005) {
          m.setEnabled(false);
        }
      }
    }
  }

  /** Re-capture base organ offsets & scales after calibration changes */
  syncBasePositionsFromCalibration(): void {
    this.heartBasePos.copyFrom(this.organsRig.organGroups.heart.position);
    this.ribcageBasePos.copyFrom(this.organsRig.organGroups.ribcage.position);
    this.heartBaseScale.copyFrom(this.organsRig.organGroups.heart.scaling);
    this.ribcageBaseScale.copyFrom(this.organsRig.organGroups.ribcage.scaling);
  }

  reset(): void {
    this.upperThoraxSevered = false;
    this.rightLungInjured = false;
    this.leftLungInjured = false;
    this.hemoperitoneumSeverity = 0;
    this.cardiacTamponadeSeverity = 0;
    this.timeLapseMinutes = 0;
    this.latestShotNumber = 0;

    // Restore lungs, heart, ribcage to crisp baseline transforms
    if (this.rightLungMesh) {
      this.rightLungMesh.scaling.copyFrom(this.rightLungBaseScale);
      this.rightLungMesh.position.copyFrom(this.rightLungBasePos);
    }
    if (this.leftLungMesh) {
      this.leftLungMesh.scaling.copyFrom(this.leftLungBaseScale);
      this.leftLungMesh.position.copyFrom(this.leftLungBasePos);
    }
    this.organsRig.organGroups.heart.scaling.copyFrom(this.heartBaseScale);
    this.organsRig.organGroups.heart.position.copyFrom(this.heartBasePos);
    this.organsRig.organGroups.ribcage.scaling.copyFrom(this.ribcageBaseScale);
    this.organsRig.organGroups.ribcage.position.copyFrom(this.ribcageBasePos);

    this.pleuralFluidRight.setEnabled(false);
    this.pleuralFluidLeft.setEnabled(false);
    this.hemoperitoneumMesh.setEnabled(false);
    this.tamponadeSacMesh.setEnabled(false);

    // Dispose dynamic localized GI leaks & fracture decals without destroying shared materials
    for (const m of this.dynamicMeshes) {
      m.dispose(false, false);
    }
    this.dynamicMeshes.length = 0;
  }

  dispose(): void {
    this.reset();
    for (const m of [
      this.pleuralFluidRight,
      this.pleuralFluidLeft,
      this.hemoperitoneumMesh,
      this.tamponadeSacMesh,
    ]) {
      if (!m.isDisposed()) {
        m.dispose(false, false);
      }
    }
    this.matInternalBlood.dispose(true, true);
    this.matPericardialBlood.dispose(true, true);
    this.matGiBileLeak.dispose(true, true);
    this.matFractureMark.dispose(true, true);
    if (!this.organFXRoot.isDisposed()) {
      this.organFXRoot.dispose(false, false);
    }
    if (!this.bodyFXRoot.isDisposed()) {
      this.bodyFXRoot.dispose(false, false);
    }
  }
}
