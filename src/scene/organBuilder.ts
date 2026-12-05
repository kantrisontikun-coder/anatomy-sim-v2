import {
  AbstractMesh,
  Color3,
  Curve3,
  Mesh,
  MeshBuilder,
  Path3D,
  PBRMaterial,
  Scene,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import type { OrganId } from '../types';
import { createOrganMaterialSet, type OrganMaterialSet } from './materials';

export type OrganDamageLevel = 'none' | 'direct' | 'fragment' | 'shockwave';

export interface BuiltOrgansRig {
  organRoot: TransformNode;
  organGroups: Record<OrganId, TransformNode>;
  organMeshes: Record<OrganId, Mesh[]>;
  allOrganMeshes: Mesh[];
  materials?: OrganMaterialSet;
  isEmbeddedAnatomy?: boolean;
  allVisualMeshes?: AbstractMesh[];
  dispose?: () => void;
  setSkeletonVisible: (visible: boolean) => void;
  isSkeletonVisible: () => boolean;
  setXRayVisible: (visible: boolean) => void;
  setSeverRevealOverride?: (enabled: boolean) => void;
  setOrganDamageState: (organId: OrganId, level: OrganDamageLevel) => void;
  clearAllDamageHighlights: () => void;
  updateDamagePulse: (timeSec: number) => void;
}

/**
 * Helper to create an anatomical tubular organ along a Catmull-Rom spline with
 * custom cross-section radius modulation.
 */
function buildSculptedTube(
  name: string,
  controlPoints: Vector3[],
  subdivisionsPerSegment: number,
  radialSegments: number,
  radiusFn: (t: number, angle: number) => { rx: number; rz: number },
  scene: Scene,
  capEnds = true
): { mesh: Mesh; curvePoints: Vector3[] } {
  const curve = Curve3.CreateCatmullRomSpline(controlPoints, subdivisionsPerSegment, false);
  const pts = curve.getPoints();
  const path3d = new Path3D(pts);
  const normals = path3d.getNormals();
  const binormals = path3d.getBinormals();

  const rings: Vector3[][] = [];
  const total = pts.length;

  for (let i = 0; i < total; i++) {
    const t = i / (total - 1);
    const center = pts[i];
    const n = normals[i];
    const b = binormals[i];
    const ring: Vector3[] = [];

    let endScale = 1;
    if (capEnds) {
      if (i === 0 || i === total - 1) endScale = 0.08;
      else if (i === 1 || i === total - 2) endScale = 0.65;
    }

    for (let j = 0; j <= radialSegments; j++) {
      const angle = (j / radialSegments) * Math.PI * 2;
      const { rx, rz } = radiusFn(t, angle);
      const ca = Math.cos(angle) * rx * endScale;
      const sa = Math.sin(angle) * rz * endScale;
      ring.push(
        new Vector3(
          center.x + n.x * ca + b.x * sa,
          center.y + n.y * ca + b.y * sa,
          center.z + n.z * ca + b.z * sa
        )
      );
    }
    rings.push(ring);
  }

  const mesh = MeshBuilder.CreateRibbon(
    name,
    {
      pathArray: rings,
      closeArray: false,
      closePath: false,
      sideOrientation: Mesh.DOUBLESIDE,
    },
    scene
  );
  mesh.createNormals(false);
  return { mesh, curvePoints: pts };
}

/**
 * Full closed Stomach shell (organ_stomach_full) shown intact by default.
 */
function buildStomachMesh(
  parent: TransformNode,
  materials: OrganMaterialSet,
  scene: Scene
): Mesh {
  const stomachCtrl = [
    new Vector3(-0.015, 0.156, -0.010), // Cardia
    new Vector3(-0.044, 0.168, -0.008), // Fundus dome
    new Vector3(-0.056, 0.132, 0.006),  // Upper body
    new Vector3(-0.046, 0.096, 0.014),  // Lower body / greater curvature
    new Vector3(-0.022, 0.084, 0.014),  // Pyloric antrum
    new Vector3(0.004, 0.095, 0.005),   // Pylorus
  ];

  const curve = Curve3.CreateCatmullRomSpline(stomachCtrl, 10, false);
  const pts = curve.getPoints();
  const path3d = new Path3D(pts);
  const tangents = path3d.getTangents();

  const rings: Vector3[][] = [];
  const radialSteps = 26;
  const total = pts.length;

  for (let i = 0; i < total; i++) {
    const t = i / (total - 1);
    const c = pts[i];
    const tan = tangents[i];

    const refAnt = new Vector3(0, 0, 1);
    let vSide = Vector3.Cross(tan, refAnt);
    if (vSide.lengthSquared() < 1e-5) vSide = new Vector3(1, 0, 0);
    vSide.normalize();
    const vAnt = Vector3.Cross(vSide, tan).normalize();

    const bodyBulge = Math.sin(Math.pow(t, 0.72) * Math.PI);
    const baseR = 0.0082 + 0.0205 * Math.pow(bodyBulge, 0.85);
    const apFlatten = 0.76;

    const ring: Vector3[] = [];
    for (let j = 0; j <= radialSteps; j++) {
      const angle = (j / radialSteps) * Math.PI * 2;
      const greaterBulge = 1 + 0.24 * Math.max(0, Math.cos(angle)) * bodyBulge;
      const rSide = baseR * greaterBulge;
      const rAnt = baseR * apFlatten;

      const ca = Math.cos(angle) * rSide;
      const sa = Math.sin(angle) * rAnt;

      ring.push(
        new Vector3(
          c.x + vSide.x * ca + vAnt.x * sa,
          c.y + vSide.y * ca + vAnt.y * sa,
          c.z + vSide.z * ca + vAnt.z * sa
        )
      );
    }
    rings.push(ring);
  }

  const fullMesh = MeshBuilder.CreateRibbon(
    'organ_stomach_full',
    {
      pathArray: rings,
      closeArray: false,
      closePath: false,
      sideOrientation: Mesh.DOUBLESIDE,
    },
    scene
  );
  fullMesh.createNormals(false);
  fullMesh.material = materials.stomach;
  fullMesh.parent = parent;
  return fullMesh;
}

/**
 * Anatomically sculpted Liver wedge (large Right Lobe under +X costal margin + Left Lobe).
 */
function buildLiverMesh(parent: TransformNode, scene: Scene): Mesh {
  const slices = 26;
  const ringSteps = 28;
  const pathArray: Vector3[][] = [];

  for (let i = 0; i <= slices; i++) {
    const u = i / slices;
    const x = 0.092 - u * 0.144;

    const rightRound = Math.pow(Math.max(0, 0.15 - u) / 0.15, 2);
    const domeTopY = 0.214 - 0.024 * Math.pow(u, 1.18) - 0.028 * rightRound;
    const baseBotY = 0.088 + 0.084 * Math.pow(u, 0.94);
    const centerY = (domeTopY + baseBotY) * 0.5;
    const halfY = Math.max(0.0045, (domeTopY - baseBotY) * 0.5);

    const endTaper = Math.sin(Math.pow(u, 0.72) * Math.PI);
    const halfZ = Math.max(0.0045, 0.039 * Math.pow(endTaper, 0.58) * (1 - 0.34 * u));
    const centerZ = 0.009 - 0.017 * Math.pow(1 - u, 2.1) + 0.016 * Math.pow(u, 1.35);
    const falciformNotch = 1 - 0.15 * Math.exp(-Math.pow((u - 0.60) / 0.048, 2));

    const ring: Vector3[] = [];
    for (let j = 0; j <= ringSteps; j++) {
      const a = (j / ringSteps) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);

      let yOff = sa * halfY * falciformNotch;
      let zOff = ca * halfZ * falciformNotch;
      if (sa < 0) yOff *= 0.84;
      if (ca > 0 && sa < -0.15) zOff *= 0.8;

      ring.push(new Vector3(x, centerY + yOff, centerZ + zOff));
    }
    pathArray.push(ring);
  }

  const liverMesh = MeshBuilder.CreateRibbon(
    'organ_liver_main',
    {
      pathArray,
      closeArray: false,
      closePath: false,
      sideOrientation: Mesh.DOUBLESIDE,
    },
    scene
  );
  liverMesh.createNormals(false);
  liverMesh.parent = parent;
  return liverMesh;
}

/**
 * Brain: Left & Right cerebral hemispheres + cerebellum + brainstem nestled inside cranial vault.
 */
function buildBrainAssembly(
  parent: TransformNode,
  materials: OrganMaterialSet,
  scene: Scene
): Mesh[] {
  const meshes: Mesh[] = [];

  const leftHemi = MeshBuilder.CreateSphere(
    'organ_brain_left',
    { diameterX: 0.072, diameterY: 0.088, diameterZ: 0.106, segments: 20 },
    scene
  );
  leftHemi.position = new Vector3(-0.030, 0.486, -0.022);
  leftHemi.rotation.z = 0.06;
  leftHemi.material = materials.brain;
  leftHemi.parent = parent;
  meshes.push(leftHemi);

  const rightHemi = MeshBuilder.CreateSphere(
    'organ_brain_right',
    { diameterX: 0.072, diameterY: 0.088, diameterZ: 0.106, segments: 20 },
    scene
  );
  rightHemi.position = new Vector3(0.030, 0.486, -0.022);
  rightHemi.rotation.z = -0.06;
  rightHemi.material = materials.brain;
  rightHemi.parent = parent;
  meshes.push(rightHemi);

  const cerebellum = MeshBuilder.CreateSphere(
    'organ_brain_cerebellum',
    { diameterX: 0.074, diameterY: 0.036, diameterZ: 0.044, segments: 14 },
    scene
  );
  cerebellum.position = new Vector3(0, 0.436, -0.056);
  cerebellum.material = materials.brain;
  cerebellum.parent = parent;
  meshes.push(cerebellum);

  const { mesh: brainStem } = buildSculptedTube(
    'organ_brain_stem',
    [
      new Vector3(0, 0.450, -0.030),
      new Vector3(0, 0.415, -0.036),
      new Vector3(0, 0.376, -0.046),
    ],
    5,
    12,
    (t) => {
      const r = 0.0145 * (1 - 0.32 * t);
      return { rx: r, rz: r * 0.92 };
    },
    scene,
    true
  );
  brainStem.material = materials.brain;
  brainStem.parent = parent;
  meshes.push(brainStem);

  return meshes;
}

/**
 * Heart: anatomically tilted conical myocardium with apex pointing inferior-left-anterior.
 */
function buildHeartAssembly(
  parent: TransformNode,
  materials: OrganMaterialSet,
  scene: Scene
): Mesh[] {
  const heartCtrl = [
    new Vector3(0.008, 0.270, 0.005),   // Base / Right atrium superior
    new Vector3(-0.008, 0.250, 0.015),  // Mid ventricles
    new Vector3(-0.026, 0.226, 0.024),  // Lower left ventricle
    new Vector3(-0.042, 0.204, 0.028),  // Cardiac apex (left 5th intercostal space)
  ];

  const { mesh: heartMesh } = buildSculptedTube(
    'organ_heart_main',
    heartCtrl,
    8,
    22,
    (t, angle) => {
      // Broad muscular ventricles around t=0.35..0.6, tapering toward apex
      const profile = Math.sin(Math.pow(t, 0.72) * Math.PI);
      const bulge = 0.008 + 0.028 * Math.pow(profile, 0.78);
      const groove = 1 - 0.05 * Math.abs(Math.sin(angle * 2));
      return { rx: bulge * 1.08 * groove, rz: bulge * 0.86 * groove };
    },
    scene,
    true
  );
  heartMesh.material = materials.heart;
  heartMesh.parent = parent;

  return [heartMesh];
}

/**
 * Lungs: Sculpted Right & Left lungs draping over diaphragm/liver/stomach with medial cardiac notch.
 */
function buildLungsAssembly(
  parent: TransformNode,
  materials: OrganMaterialSet,
  scene: Scene
): Mesh[] {
  const buildSingleLung = (side: 'right' | 'left'): Mesh => {
    const sign = side === 'right' ? 1 : -1; // +X anatomical right, -X anatomical left
    const slices = 22;
    const ringSteps = 24;
    const pathArray: Vector3[][] = [];

    for (let i = 0; i <= slices; i++) {
      const u = i / slices; // 0 = diaphragmatic base, 1 = pulmonary apex near clavicle
      const y = (side === 'right' ? 0.194 : 0.188) + u * 0.126;

      // Broad at base, smoothly tapering to apex
      const taper = Math.sin(Math.pow(u, 0.65) * Math.PI);
      const topNarrow = 1 - 0.45 * Math.pow(u, 1.5);
      const halfX = Math.max(0.003, 0.036 * Math.pow(taper, 0.52) * topNarrow);
      const halfZ = Math.max(0.003, 0.042 * Math.pow(taper, 0.55) * (1 - 0.3 * u));

      // Slight shift outward at base to hug ribcage, curving medially toward apex
      const cx = sign * (0.062 - 0.022 * Math.pow(u, 1.25));
      const cz = -0.008 - 0.010 * u;

      const ring: Vector3[] = [];
      for (let j = 0; j <= ringSteps; j++) {
        const a = (j / ringSteps) * Math.PI * 2;
        const ca = Math.cos(a); // +1 lateral/medial
        const sa = Math.sin(a); // +1 anterior, -1 posterior

        let xOff = ca * halfX;
        const zOff = sa * halfZ;

        // Flatten medial mediastinal surface and carve cardiac notch on Left lung
        const isMedial = sign * xOff < 0;
        if (isMedial) {
          xOff *= 0.62;
          if (side === 'left' && u < 0.62 && sa > -0.2) {
            // Cardiac notch makes room for heart on anatomical left (-X)
            xOff *= 0.48;
          }
        }

        // Gentle diaphragmatic concavity at inferior base
        let yAdj = y;
        if (u < 0.18) {
          const baseCup = (1 - u / 0.18) * 0.012 * (1 - Math.abs(ca));
          yAdj += baseCup;
        }

        ring.push(new Vector3(cx + xOff, yAdj, cz + zOff));
      }
      pathArray.push(ring);
    }

    const mesh = MeshBuilder.CreateRibbon(
      side === 'right' ? 'organ_lung_right' : 'organ_lung_left',
      {
        pathArray,
        closeArray: false,
        closePath: false,
        sideOrientation: Mesh.DOUBLESIDE,
      },
      scene
    );
    mesh.createNormals(false);
    mesh.material = materials.lungs;
    mesh.parent = parent;
    return mesh;
  };

  return [buildSingleLung('right'), buildSingleLung('left')];
}

/**
 * Aorta: Ascending aorta, aortic arch, descending thoracic & abdominal aorta, and iliac bifurcation.
 */
function buildAortaAssembly(
  parent: TransformNode,
  materials: OrganMaterialSet,
  scene: Scene
): Mesh[] {
  const aortaCtrl = [
    new Vector3(-0.004, 0.255, 0.010),  // Aortic root
    new Vector3(0.005, 0.282, 0.004),   // Ascending aorta
    new Vector3(-0.004, 0.296, -0.014), // Aortic arch crest
    new Vector3(-0.012, 0.272, -0.036), // Upper descending thoracic aorta
    new Vector3(-0.010, 0.180, -0.038), // Diaphragmatic aortic hiatus
    new Vector3(-0.007, 0.075, -0.032), // Suprarenal abdominal aorta
    new Vector3(-0.004, -0.036, -0.028), // Aortic bifurcation (L4)
  ];

  const { mesh: mainAorta } = buildSculptedTube(
    'organ_aorta_main',
    aortaCtrl,
    7,
    14,
    (t) => {
      const r = 0.0086 * (1 - 0.18 * t);
      return { rx: r, rz: r };
    },
    scene,
    true
  );
  mainAorta.material = materials.aorta;
  mainAorta.parent = parent;

  const { mesh: iliacRight } = buildSculptedTube(
    'organ_aorta_iliac_right',
    [
      new Vector3(-0.004, -0.036, -0.028),
      new Vector3(0.018, -0.068, -0.024),
      new Vector3(0.042, -0.105, -0.020),
    ],
    5,
    10,
    () => ({ rx: 0.0052, rz: 0.0052 }),
    scene,
    true
  );
  iliacRight.material = materials.aorta;
  iliacRight.parent = parent;

  const { mesh: iliacLeft } = buildSculptedTube(
    'organ_aorta_iliac_left',
    [
      new Vector3(-0.004, -0.036, -0.028),
      new Vector3(-0.024, -0.068, -0.024),
      new Vector3(-0.046, -0.105, -0.020),
    ],
    5,
    10,
    () => ({ rx: 0.0052, rz: 0.0052 }),
    scene,
    true
  );
  iliacLeft.material = materials.aorta;
  iliacLeft.parent = parent;

  return [mainAorta, iliacRight, iliacLeft];
}

/**
 * Spleen: tucked in left upper quadrant (-X) posterolateral to stomach fundus.
 */
function buildSpleenMesh(
  parent: TransformNode,
  materials: OrganMaterialSet,
  scene: Scene
): Mesh {
  const spleenCtrl = [
    new Vector3(-0.068, 0.172, -0.030),
    new Vector3(-0.078, 0.148, -0.022),
    new Vector3(-0.072, 0.120, -0.014),
  ];
  const { mesh } = buildSculptedTube(
    'organ_spleen_main',
    spleenCtrl,
    6,
    16,
    (t) => {
      const profile = Math.sin(t * Math.PI);
      return { rx: 0.014 * profile + 0.003, rz: 0.021 * profile + 0.004 };
    },
    scene,
    true
  );
  mesh.material = materials.spleen;
  mesh.parent = parent;
  return mesh;
}

/**
 * Kidneys: Retroperitoneal left & right bean-shaped kidneys flanking lumbar spine.
 */
function buildKidneysAssembly(
  parent: TransformNode,
  materials: OrganMaterialSet,
  scene: Scene
): Mesh[] {
  const buildKidney = (side: 'right' | 'left'): Mesh => {
    const sign = side === 'right' ? 1 : -1;
    const baseY = side === 'right' ? 0.064 : 0.078; // Right kidney slightly lower under liver
    const ctrl = [
      new Vector3(sign * 0.038, baseY + 0.034, -0.036),
      new Vector3(sign * 0.048, baseY, -0.038),
      new Vector3(sign * 0.040, baseY - 0.034, -0.034),
    ];
    const { mesh } = buildSculptedTube(
      side === 'right' ? 'organ_kidney_right' : 'organ_kidney_left',
      ctrl,
      6,
      16,
      (t) => {
        const profile = Math.sin(Math.pow(t, 0.88) * Math.PI);
        return { rx: 0.016 * profile + 0.004, rz: 0.0125 * profile + 0.003 };
      },
      scene,
      true
    );
    mesh.material = materials.kidneys;
    mesh.parent = parent;
    return mesh;
  };

  return [buildKidney('right'), buildKidney('left')];
}

/**
 * Spine: Cervical -> Thoracic -> Lumbar -> Sacrum vertebral column with sculpted vertebral bodies.
 */
function buildSpineAssembly(
  parent: TransformNode,
  materials: OrganMaterialSet,
  scene: Scene
): Mesh[] {
  const spineCtrl = [
    new Vector3(0, 0.374, -0.048),  // C1 / skull base
    new Vector3(0, 0.320, -0.046),  // C7
    new Vector3(0, 0.255, -0.058),  // Mid-thoracic kyphosis (T6)
    new Vector3(0, 0.155, -0.054),  // T12
    new Vector3(0, 0.055, -0.044),  // Lumbar lordosis (L3)
    new Vector3(0, -0.042, -0.048), // L5 / Promontory
    new Vector3(0, -0.118, -0.056), // Sacrum / Coccyx
  ];

  const { mesh: columnMesh } = buildSculptedTube(
    'organ_spine_column',
    spineCtrl,
    8,
    14,
    (t, angle) => {
      // Segmented vertebral body rings + posterior spinous ridge
      const segWave = 1 + 0.16 * Math.sin(t * Math.PI * 42);
      const lumbarBoost = 1 + 0.32 * Math.exp(-Math.pow((t - 0.72) / 0.22, 2));
      const sacrumTaper = t > 0.88 ? Math.max(0.35, 1 - (t - 0.88) * 5) : 1;
      const spinousBump = Math.sin(angle) < -0.5 ? 1.24 : 1.0;
      const rx = 0.0125 * lumbarBoost * sacrumTaper * segWave;
      const rz = 0.0115 * lumbarBoost * sacrumTaper * segWave * spinousBump;
      return { rx, rz };
    },
    scene,
    true
  );
  columnMesh.material = materials.spine;
  columnMesh.parent = parent;

  return [columnMesh];
}

/**
 * Translucent Ribcage: Sternum + 10 pairs of curved rib arcs + Clavicles.
 * Merged into compact meshes for crisp rendering & fast raycasting.
 */
function buildRibcageAssembly(
  parent: TransformNode,
  materials: OrganMaterialSet,
  scene: Scene
): Mesh[] {
  const parts: Mesh[] = [];

  // Sternum (manubrium + body + xiphoid) contoured cleanly behind upper chest skin
  const { mesh: sternum } = buildSculptedTube(
    'organ_ribcage_sternum',
    [
      new Vector3(0, 0.288, -0.004),
      new Vector3(0, 0.256, 0.022),
      new Vector3(0, 0.212, 0.044),
      new Vector3(0, 0.172, 0.042),
    ],
    6,
    12,
    (t) => {
      const topWide = 1 + 0.35 * Math.exp(-Math.pow(t / 0.22, 2));
      const xiphoidTaper = t > 0.82 ? Math.max(0.35, 1 - (t - 0.82) * 3.5) : 1;
      return { rx: 0.0115 * topWide * xiphoidTaper, rz: 0.0036 };
    },
    scene,
    true
  );
  parts.push(sternum);

  // Clavicles (Left & Right) tucked beneath upper shoulder contour
  for (const sign of [1, -1]) {
    const { mesh: clav } = buildSculptedTube(
      `organ_clavicle_${sign > 0 ? 'r' : 'l'}`,
      [
        new Vector3(sign * 0.011, 0.290, -0.006),
        new Vector3(sign * 0.052, 0.295, -0.018),
        new Vector3(sign * 0.095, 0.292, -0.044),
      ],
      5,
      8,
      () => ({ rx: 0.0036, rz: 0.0032 }),
      scene,
      true
    );
    parts.push(clav);
  }

  // 10 pairs of curved thoracic ribs (Ribs 1–7 true, 8–10 costal margin arch)
  for (let rIdx = 0; rIdx < 10; rIdx++) {
    const u = rIdx / 9; // 0 = rib 1 (top), 1 = rib 10 (lower costal margin)
    const yBack = 0.288 - u * 0.144;
    const yFront = 0.280 - u * 0.156;
    const widthProfile = Math.sin(Math.pow(0.18 + u * 0.72, 0.85) * Math.PI);
    const maxX = 0.068 + 0.032 * widthProfile;
    // Upper ribs taper back into the narrower neck/upper-chest slope (z ≈ -0.004 at rib 1 -> +0.045 mid-chest)
    const frontZ = -0.004 + 0.052 * Math.sin(Math.pow(u, 0.72) * Math.PI * 0.82);
    const backZ = -0.052;
    const frontGapX = rIdx < 6 ? 0.011 : 0.017 + (rIdx - 5) * 0.012;

    for (const sign of [1, -1]) {
      const ribCtrl = [
        new Vector3(sign * 0.011, yBack, backZ),
        new Vector3(sign * maxX * 0.76, yBack - 0.004, backZ - 0.003),
        new Vector3(sign * maxX, (yBack + yFront) * 0.5, (backZ + frontZ) * 0.35),
        new Vector3(sign * maxX * 0.70, yFront - 0.003, frontZ * 0.82),
        new Vector3(sign * frontGapX, yFront + (rIdx >= 6 ? 0.011 : 0), frontZ),
      ];
      const { mesh: rib } = buildSculptedTube(
        `organ_rib_${rIdx + 1}_${sign > 0 ? 'r' : 'l'}`,
        ribCtrl,
        5,
        8,
        () => ({ rx: 0.0030, rz: 0.0022 }),
        scene,
        true
      );
      parts.push(rib);
    }
  }

  // Merge ribcage parts into a single clean translucent mesh for crisp alpha blending & fast raycasting
  const merged = Mesh.MergeMeshes(parts, true, true, undefined, false, false);
  if (merged) {
    merged.name = 'organ_ribcage_mesh';
    merged.material = materials.ribcage;
    merged.parent = parent;
    return [merged];
  }

  for (const p of parts) {
    p.material = materials.ribcage;
    p.parent = parent;
  }
  return parts;
}

/**
 * Build all 16 full-body anatomical organs aligned in canonical Babylon LH space:
 *   Origin (0, 0, 0) = Umbilicus center
 *   +Y = Superior, +Z = Anterior, +X = Anatomical Right, -X = Anatomical Left
 */
export function buildFullBodyOrgansRig(scene: Scene): BuiltOrgansRig {
  const organRoot = new TransformNode('anatomical_organ_root', scene);
  const materials = createOrganMaterialSet(scene);

  const organIds: OrganId[] = [
    'brain',
    'heart',
    'lungs',
    'aorta',
    'esophagus',
    'stomach',
    'liver',
    'gallbladder',
    'spleen',
    'pancreas',
    'duodenum',
    'smallIntestine',
    'largeIntestine',
    'kidneys',
    'spine',
    'ribcage',
  ];

  const organGroups = {} as Record<OrganId, TransformNode>;
  const organMeshes = {} as Record<OrganId, Mesh[]>;
  const allOrganMeshes: Mesh[] = [];

  for (const id of organIds) {
    const grp = new TransformNode(`organ_group_${id}`, scene);
    grp.parent = organRoot;
    organGroups[id] = grp;
    organMeshes[id] = [];
  }

  const registerMesh = (id: OrganId, mesh: Mesh) => {
    const isSkeleton = id === 'spine' || id === 'ribcage';
    mesh.metadata = {
      organId: id,
      isOrgan: true,
      isSkeleton,
    };
    mesh.isPickable = true;
    mesh.renderingGroupId = 0;
    organMeshes[id].push(mesh);
    allOrganMeshes.push(mesh);
  };

  // --- NEW FULL-BODY ORGANS & SKELETON ---
  for (const m of buildBrainAssembly(organGroups.brain, materials, scene)) {
    registerMesh('brain', m);
  }
  for (const m of buildHeartAssembly(organGroups.heart, materials, scene)) {
    registerMesh('heart', m);
  }
  for (const m of buildLungsAssembly(organGroups.lungs, materials, scene)) {
    registerMesh('lungs', m);
  }
  for (const m of buildAortaAssembly(organGroups.aorta, materials, scene)) {
    registerMesh('aorta', m);
  }
  registerMesh('spleen', buildSpleenMesh(organGroups.spleen, materials, scene));
  for (const m of buildKidneysAssembly(organGroups.kidneys, materials, scene)) {
    registerMesh('kidneys', m);
  }
  for (const m of buildSpineAssembly(organGroups.spine, materials, scene)) {
    registerMesh('spine', m);
  }
  for (const m of buildRibcageAssembly(organGroups.ribcage, materials, scene)) {
    registerMesh('ribcage', m);
  }

  // --- ORIGINAL 8 GI ORGANS (INTACT) ---
  // 1. Esophagus
  const { mesh: esoMesh } = buildSculptedTube(
    'organ_esophagus_tube',
    [
      new Vector3(0.0, 0.308, -0.028),
      new Vector3(-0.003, 0.258, -0.022),
      new Vector3(-0.005, 0.205, -0.016),
      new Vector3(-0.011, 0.172, -0.012),
      new Vector3(-0.015, 0.156, -0.010),
    ],
    8,
    14,
    (t) => {
      const lesPinch = 1 - 0.18 * Math.exp(-Math.pow((t - 0.92) / 0.06, 2));
      return { rx: 0.0072 * lesPinch, rz: 0.0064 * lesPinch };
    },
    scene,
    false
  );
  esoMesh.material = materials.esophagus;
  esoMesh.parent = organGroups.esophagus;
  registerMesh('esophagus', esoMesh);

  // 2. Stomach (full solid mesh by default)
  registerMesh('stomach', buildStomachMesh(organGroups.stomach, materials, scene));

  // 3. Liver
  const liverMesh = buildLiverMesh(organGroups.liver, scene);
  liverMesh.material = materials.liver;
  registerMesh('liver', liverMesh);

  // 4. Gallbladder & Common Bile Duct
  const { mesh: gbSac } = buildSculptedTube(
    'organ_gallbladder_sac',
    [
      new Vector3(0.042, 0.104, 0.016),
      new Vector3(0.036, 0.112, 0.008),
      new Vector3(0.028, 0.116, -0.002),
    ],
    7,
    14,
    (t) => {
      const r = 0.003 + 0.0095 * Math.sin(Math.pow(1 - t, 0.72) * Math.PI);
      return { rx: r, rz: r * 0.9 };
    },
    scene,
    true
  );
  gbSac.material = materials.gallbladder;
  gbSac.parent = organGroups.gallbladder;
  registerMesh('gallbladder', gbSac);

  const { mesh: gbDuct } = buildSculptedTube(
    'organ_common_bile_duct',
    [
      new Vector3(0.028, 0.116, -0.002),
      new Vector3(0.021, 0.108, -0.009),
      new Vector3(0.018, 0.090, -0.013),
      new Vector3(0.022, 0.072, -0.014),
      new Vector3(0.024, 0.066, -0.013),
    ],
    5,
    10,
    () => ({ rx: 0.0024, rz: 0.0024 }),
    scene,
    false
  );
  gbDuct.material = materials.bileDuct;
  gbDuct.parent = organGroups.gallbladder;
  registerMesh('gallbladder', gbDuct);

  // 5. Pancreas
  const { mesh: pancMesh } = buildSculptedTube(
    'organ_pancreas_main',
    [
      new Vector3(0.013, 0.058, -0.014),
      new Vector3(0.008, 0.070, -0.014),
      new Vector3(-0.008, 0.076, -0.015),
      new Vector3(-0.032, 0.085, -0.018),
      new Vector3(-0.055, 0.098, -0.021),
    ],
    7,
    14,
    (t, angle) => {
      const headBoost = 1 + 0.48 * Math.exp(-Math.pow((t - 0.14) / 0.18, 2));
      const taper = 1 - 0.52 * Math.pow(t, 1.3);
      const lobule = 1 + 0.09 * Math.sin(t * 28 + Math.cos(angle * 3) * 1.4);
      return { rx: 0.011 * headBoost * taper * lobule, rz: 0.0072 * headBoost * taper * lobule };
    },
    scene,
    true
  );
  pancMesh.material = materials.pancreas;
  pancMesh.parent = organGroups.pancreas;
  registerMesh('pancreas', pancMesh);

  // 6. Duodenum
  const { mesh: duoMesh } = buildSculptedTube(
    'organ_duodenum_cloop',
    [
      new Vector3(0.004, 0.095, 0.005),
      new Vector3(0.022, 0.093, -0.005),
      new Vector3(0.027, 0.068, -0.013),
      new Vector3(0.021, 0.048, -0.013),
      new Vector3(0.000, 0.044, -0.011),
      new Vector3(-0.022, 0.052, -0.008),
    ],
    6,
    14,
    (t) => {
      const r = 0.0088 * (1 + 0.06 * Math.sin(t * 20));
      return { rx: r, rz: r * 0.92 };
    },
    scene,
    false
  );
  duoMesh.material = materials.duodenum;
  duoMesh.parent = organGroups.duodenum;
  registerMesh('duodenum', duoMesh);

  // 7. Small Intestine (multi-layered organic coils)
  const siDenseCoilsCtrl: Vector3[] = [
    new Vector3(-0.022, 0.050, -0.008),
    new Vector3(-0.040, 0.041, -0.006),
    new Vector3(-0.026, 0.029, -0.012),
    new Vector3(-0.004, 0.038, -0.010),
    new Vector3(0.018, 0.035, -0.013),
    new Vector3(0.040, 0.034, -0.007),
    new Vector3(0.034, 0.018, -0.014),
    new Vector3(0.010, 0.022, -0.011),
    new Vector3(-0.014, 0.016, -0.014),
    new Vector3(-0.039, 0.019, -0.008),
    new Vector3(-0.040, 0.001, -0.013),
    new Vector3(-0.018, 0.004, -0.010),
    new Vector3(0.008, -0.002, -0.014),
    new Vector3(0.038, 0.002, -0.009),
    new Vector3(0.040, -0.017, -0.013),
    new Vector3(0.016, -0.014, -0.010),
    new Vector3(-0.010, -0.022, -0.014),
    new Vector3(-0.037, -0.018, -0.009),
    new Vector3(-0.036, -0.038, -0.012),
    new Vector3(-0.012, -0.036, -0.009),
    new Vector3(0.014, -0.044, -0.013),
    new Vector3(0.035, -0.038, -0.007),
    new Vector3(0.028, -0.052, 0.000),
    new Vector3(0.002, -0.054, 0.006),
    new Vector3(-0.026, -0.052, 0.004),
    new Vector3(-0.038, -0.042, 0.011),
    new Vector3(-0.018, -0.030, 0.017),
    new Vector3(-0.039, -0.016, 0.012),
    new Vector3(-0.020, -0.006, 0.018),
    new Vector3(-0.038, 0.010, 0.012),
    new Vector3(-0.026, 0.028, 0.016),
    new Vector3(-0.036, 0.040, 0.010),
    new Vector3(-0.014, 0.039, 0.016),
    new Vector3(0.002, 0.025, 0.019),
    new Vector3(0.022, 0.036, 0.014),
    new Vector3(0.039, 0.026, 0.009),
    new Vector3(0.020, 0.014, 0.018),
    new Vector3(-0.004, 0.012, 0.018),
    new Vector3(-0.022, 0.002, 0.015),
    new Vector3(0.002, -0.004, 0.019),
    new Vector3(0.026, 0.004, 0.016),
    new Vector3(0.040, -0.008, 0.008),
    new Vector3(0.022, -0.016, 0.018),
    new Vector3(-0.004, -0.018, 0.019),
    new Vector3(-0.024, -0.028, 0.014),
    new Vector3(-0.002, -0.034, 0.018),
    new Vector3(0.024, -0.028, 0.015),
    new Vector3(0.039, -0.040, 0.008),
    new Vector3(0.018, -0.046, 0.015),
    new Vector3(-0.008, -0.048, 0.014),
    new Vector3(0.014, -0.056, 0.008),
    new Vector3(0.038, -0.055, 0.002),
    new Vector3(0.054, -0.058, -0.006),
  ];

  const { mesh: siMesh } = buildSculptedTube(
    'organ_small_intestine_coils',
    siDenseCoilsCtrl,
    4,
    10,
    (t) => {
      const taper = 1 - 0.14 * t;
      const ripple = 1 + 0.08 * Math.sin(t * 165);
      const r = 0.0076 * taper * ripple;
      return { rx: r, rz: r * 0.9 };
    },
    scene,
    false
  );
  siMesh.material = materials.smallIntestine;
  siMesh.parent = organGroups.smallIntestine;
  registerMesh('smallIntestine', siMesh);

  // 8. Large Intestine + Appendix
  const { mesh: colonMesh } = buildSculptedTube(
    'organ_large_intestine_colon',
    [
      new Vector3(0.058, -0.068, -0.006),
      new Vector3(0.062, -0.040, -0.008),
      new Vector3(0.063, 0.008, -0.008),
      new Vector3(0.061, 0.056, -0.004),
      new Vector3(0.054, 0.078, 0.005),
      new Vector3(0.026, 0.064, 0.022),
      new Vector3(0.000, 0.056, 0.025),
      new Vector3(-0.028, 0.064, 0.020),
      new Vector3(-0.056, 0.082, 0.002),
      new Vector3(-0.062, 0.046, -0.008),
      new Vector3(-0.062, -0.004, -0.010),
      new Vector3(-0.058, -0.050, -0.010),
      new Vector3(-0.046, -0.072, -0.006),
      new Vector3(-0.022, -0.082, -0.004),
      new Vector3(-0.004, -0.088, -0.018),
      new Vector3(0.000, -0.114, -0.024),
      new Vector3(0.000, -0.142, -0.026),
    ],
    6,
    16,
    (t, angle) => {
      const haustraFade = t > 0.86 ? Math.max(0, 1 - (t - 0.86) / 0.12) : 1;
      const haustraWave = 1 + 0.19 * Math.sin(t * Math.PI * 46) * haustraFade;
      const taeniaIndent = 1 - 0.08 * Math.pow(Math.abs(Math.sin(angle * 1.5)), 4) * haustraFade;
      const cecumBoost = 1 + 0.28 * Math.exp(-Math.pow(t / 0.06, 2));
      const rectalAmpulla = 1 + 0.16 * Math.exp(-Math.pow((t - 0.93) / 0.04, 2));
      const baseR = 0.0122 * (1 - 0.12 * t) * cecumBoost * rectalAmpulla * haustraWave * taeniaIndent;
      return { rx: baseR, rz: baseR * 0.88 };
    },
    scene,
    true
  );
  colonMesh.material = materials.largeIntestine;
  colonMesh.parent = organGroups.largeIntestine;
  registerMesh('largeIntestine', colonMesh);

  const { mesh: appendixMesh } = buildSculptedTube(
    'organ_appendix',
    [
      new Vector3(0.056, -0.072, -0.006),
      new Vector3(0.049, -0.084, -0.008),
      new Vector3(0.039, -0.088, -0.005),
    ],
    4,
    10,
    () => ({ rx: 0.0034, rz: 0.0034 }),
    scene,
    true
  );
  appendixMesh.material = materials.largeIntestine;
  appendixMesh.parent = organGroups.largeIntestine;
  registerMesh('largeIntestine', appendixMesh);

  // --- Skeleton & X-Ray visibility ---
  let skeletonVisible = true;
  let xrayVisible = false;

  const syncOrganLayerMasks = () => {
    for (const m of allOrganMeshes) {
      if (m.isDisposed()) continue;
      if (m.metadata?.userHidden === true) {
        m.layerMask = 0;
        m.isVisible = false;
        m.isPickable = false;
        continue;
      }
      const isSkel = m.metadata?.isSkeleton === true;
      // Hide from camera rendering while keeping isVisible=true so ballistic/stab/slash raycasting still hits organs
      const showToCamera = xrayVisible && (!isSkel || skeletonVisible);
      m.layerMask = showToCamera ? 0x0fffffff : 0;
    }
  };

  const setSkeletonVisible = (visible: boolean) => {
    skeletonVisible = visible;
    syncOrganLayerMasks();
  };

  const setXRayVisible = (visible: boolean) => {
    xrayVisible = visible;
    syncOrganLayerMasks();
  };

  // Start hidden from camera until X-Ray is enabled so slim anime torsos never show organ clipping
  syncOrganLayerMasks();

  const organMatMap: Record<OrganId, PBRMaterial[]> = {
    brain: [materials.brain],
    heart: [materials.heart],
    lungs: [materials.lungs],
    aorta: [materials.aorta],
    esophagus: [materials.esophagus],
    stomach: [materials.stomach],
    liver: [materials.liver],
    gallbladder: [materials.gallbladder, materials.bileDuct],
    spleen: [materials.spleen],
    pancreas: [materials.pancreas],
    duodenum: [materials.duodenum],
    smallIntestine: [materials.smallIntestine],
    largeIntestine: [materials.largeIntestine],
    kidneys: [materials.kidneys],
    spine: [materials.spine],
    ribcage: [materials.ribcage],
  };

  const damageStates = new Map<OrganId, OrganDamageLevel>();
  const DAMAGE_RANK: Record<OrganDamageLevel, number> = {
    none: 0,
    shockwave: 1,
    fragment: 2,
    direct: 3,
  };

  const setOrganDamageState = (organId: OrganId, level: OrganDamageLevel) => {
    const prev = damageStates.get(organId) ?? 'none';
    // Never downgrade a higher-severity hit when accumulating multiple shots/fragments
    if (level !== 'none' && DAMAGE_RANK[prev] > DAMAGE_RANK[level]) return;
    if (level === 'none') {
      damageStates.delete(organId);
      for (const mat of organMatMap[organId]) {
        mat.emissiveColor.copyFrom(Color3.Black());
      }
    } else {
      damageStates.set(organId, level);
    }
  };

  const clearAllDamageHighlights = () => {
    damageStates.clear();
    for (const id of organIds) {
      for (const mat of organMatMap[id]) {
        mat.emissiveColor.copyFrom(Color3.Black());
      }
    }
  };

  const updateDamagePulse = (timeSec: number) => {
    if (damageStates.size === 0) return;
    const pulse = 0.55 + 0.45 * Math.sin(timeSec * 6.5);
    const softPulse = 0.5 + 0.5 * Math.sin(timeSec * 4.2 + 1.1);

    for (const [id, level] of damageStates.entries()) {
      const mats = organMatMap[id];
      if (!mats) continue;
      for (const mat of mats) {
        if (level === 'direct') {
          // Vivid crimson-red alert pulse for direct ballistic perforation
          mat.emissiveColor.set(0.95 * pulse, 0.08 * pulse, 0.08 * pulse);
        } else if (level === 'fragment') {
          // Sharp coral-magenta pulse for secondary bone fragment laceration
          mat.emissiveColor.set(0.96 * pulse, 0.24 * pulse, 0.52 * pulse);
        } else if (level === 'shockwave') {
          // Bright amber-orange pulse for temporary cavity shockwave contusion
          mat.emissiveColor.set(0.92 * softPulse, 0.48 * softPulse, 0.04 * softPulse);
        }
      }
    }
  };

  return {
    organRoot,
    organGroups,
    organMeshes,
    allOrganMeshes,
    materials,
    setSkeletonVisible,
    isSkeletonVisible: () => skeletonVisible,
    setXRayVisible,
    setOrganDamageState,
    clearAllDamageHighlights,
    updateDamagePulse,
  };
}
