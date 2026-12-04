import {
  Color3,
  Mesh,
  MeshBuilder,
  PBRMaterial,
  Scene,
  StandardMaterial,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import {
  buildHDWeaponMesh,
  disposeHDWeaponMesh,
  HD_WEAPON_DIMENSIONS_M,
  type HDWeaponArchetype,
  setWeaponBloodStain,
} from '../hdWeaponMeshes';

export type SlashWeaponId = 'box_cutter' | 'chef_knife' | 'machete' | 'meat_cleaver' | 'katana' | 'hatchet';
export type SlashWoundClass = 'incised' | 'mixed' | 'chop';

export interface SlashWeaponPreset {
  readonly id: SlashWeaponId;
  readonly name: string;
  readonly shortName: string;
  readonly nameTh: string;
  readonly shortNameTh: string;
  readonly summaryTh: string;
  readonly woundClass: SlashWoundClass;
  readonly bladeLengthCm: number;
  readonly bladeWidthCm: number;
  readonly spineThicknessCm: number;
  readonly sharpness: number;
  readonly massKg: number;
  readonly tipWeightFactor: number;
  readonly maxBaseCutDepthCm: number;
  readonly maxContactLengthCm: number;
  readonly marginAbrasion: number;
  readonly curveAmount: number;
  readonly isAxeHead: boolean;
  readonly hasGuard: boolean;
  readonly handleLengthCm: number;
}

export const SLASH_WEAPONS: Record<SlashWeaponId, SlashWeaponPreset> = {
  box_cutter: {
    id: 'box_cutter', name: 'Utility Box Cutter', shortName: 'Box Cutter',
    nameTh: 'มีดคัตเตอร์ (Box Cutter)', shortNameTh: 'คัตเตอร์',
    summaryTh: 'ใบมีดบางคมจัด สร้างแผลเฉือนผิวหนังขอบเรียบความลึกตื้น (≤2.2 ซม.)',
    woundClass: 'incised',
    bladeLengthCm: 5.5, bladeWidthCm: 1.6, spineThicknessCm: 0.06, sharpness: 1.0, massKg: 0.08,
    tipWeightFactor: 0.8, maxBaseCutDepthCm: 1.5, maxContactLengthCm: 22, marginAbrasion: 0.05,
    curveAmount: 0, isAxeHead: false, hasGuard: false, handleLengthCm: 8.5,
  },
  chef_knife: {
    id: 'chef_knife', name: "8\" Chef's Knife", shortName: 'Chef Knife',
    nameTh: 'มีดทำครัว 8 นิ้ว (Chef Knife)', shortNameTh: 'มีดทำครัว',
    summaryTh: 'ใบมีดคมยาว สร้างแผลฟันเฉือนขอบเรียบความลึกปานกลางถึงลึก',
    woundClass: 'incised',
    bladeLengthCm: 20.0, bladeWidthCm: 4.5, spineThicknessCm: 0.25, sharpness: 0.94, massKg: 0.25,
    tipWeightFactor: 1.0, maxBaseCutDepthCm: 4.5, maxContactLengthCm: 25, marginAbrasion: 0.12,
    curveAmount: 0.08, isAxeHead: false, hasGuard: false, handleLengthCm: 12.0,
  },
  machete: {
    id: 'machete', name: 'Heavy Bush Machete', shortName: 'Machete',
    nameTh: 'มีดพร้า / มาเชเต้ (Machete)', shortNameTh: 'มีดพร้า',
    summaryTh: 'ใบมีดยาวน้ำหนักปลายสูง สร้างแผลผสมฟัน-สับลึกและสามารถบากกระดูกได้',
    woundClass: 'mixed',
    bladeLengthCm: 44.0, bladeWidthCm: 5.6, spineThicknessCm: 0.32, sharpness: 0.82, massKg: 0.75,
    tipWeightFactor: 1.45, maxBaseCutDepthCm: 8.5, maxContactLengthCm: 28, marginAbrasion: 0.35,
    curveAmount: 0.14, isAxeHead: false, hasGuard: true, handleLengthCm: 14.0,
  },
  meat_cleaver: {
    id: 'meat_cleaver', name: 'Heavy Meat Cleaver', shortName: 'Cleaver',
    nameTh: 'มีดปังตอ (Meat Cleaver)', shortNameTh: 'ปังตอ',
    summaryTh: 'ใบมีดสั้นหนักมาก สร้างแผลสับขอบช้ำถลอกพร้อมแรงกระแทกทำให้กระดูกแตกร้าว',
    woundClass: 'chop',
    bladeLengthCm: 19.0, bladeWidthCm: 9.0, spineThicknessCm: 0.55, sharpness: 0.78, massKg: 0.95,
    tipWeightFactor: 1.55, maxBaseCutDepthCm: 7.0, maxContactLengthCm: 14, marginAbrasion: 0.65,
    curveAmount: 0.02, isAxeHead: false, hasGuard: false, handleLengthCm: 13.5,
  },
  katana: {
    id: 'katana', name: 'Curved Katana', shortName: 'Katana',
    nameTh: 'ดาบคาตานะ (Katana)', shortNameTh: 'คาตานะ',
    summaryTh: 'ดาบโค้งคมจัดและน้ำหนักสูง ฟันลากได้ยาวและลึกมากถึงอวัยวะภายในและกระดูก',
    woundClass: 'mixed',
    bladeLengthCm: 65.0, bladeWidthCm: 3.2, spineThicknessCm: 0.72, sharpness: 0.98, massKg: 1.1,
    tipWeightFactor: 1.35, maxBaseCutDepthCm: 12.0, maxContactLengthCm: 35, marginAbrasion: 0.18,
    curveAmount: 0.24, isAxeHead: false, hasGuard: true, handleLengthCm: 29.0,
  },
  hatchet: {
    id: 'hatchet', name: 'Camp Hatchet / Axe', shortName: 'Hatchet',
    nameTh: 'ขวานมือ (Camp Hatchet)', shortNameTh: 'ขวานมือ',
    summaryTh: 'หัวขวานรูปลิ่มน้ำหนักมาก สร้างแผลสับรุนแรง ขอบแผลช้ำถลอก และกระดูกแตกร้าวแบบลิ่ม',
    woundClass: 'chop',
    bladeLengthCm: 36.0, bladeWidthCm: 10.2, spineThicknessCm: 2.0, sharpness: 0.66, massKg: 1.35,
    tipWeightFactor: 1.8, maxBaseCutDepthCm: 9.0, maxContactLengthCm: 11, marginAbrasion: 0.92,
    curveAmount: 0.1, isAxeHead: true, hasGuard: false, handleLengthCm: 34.0,
  },
};

export const SLASH_WEAPON_LIST: readonly SlashWeaponPreset[] = [
  SLASH_WEAPONS.katana,
];

export function getSlashWeaponPreset(id: SlashWeaponId): SlashWeaponPreset {
  return SLASH_WEAPONS[id];
}

export interface BuiltSlashWeapon {
  readonly root: TransformNode;
  readonly bladeMesh: Mesh;
  readonly meshes: Mesh[];
  readonly applyBloodStain: (intensity01: number, contactRatio01?: number) => void;
  readonly dispose: () => void;
}

function markSlashVisual(mesh: Mesh): void {
  mesh.isPickable = false;
  const prevMeta =
    typeof mesh.metadata === 'object' && mesh.metadata !== null
      ? (mesh.metadata as Record<string, unknown>)
      : {};
  mesh.metadata = { ...prevMeta, isSlashVisual: true };
}

/**
 * High-detail 3D builder for all 6 slash/chop archetypes via `hdWeaponMeshes.ts`.
 * LOCKED LOCAL AXES (Babylon LH):
 * - Origin (0,0,0) = hilt/guard base (butt for hatchet reach), +Z = bladeLength to tip,
 *   -Y = sharp cutting edge aligned near y = 0, ±X = blade flat thickness.
 * Ghost previews use crisp semi-transparent real PBR materials (alpha 0.80–0.85) + a thin crimson-red cutting-edge highlight.
 */
export function buildSlashWeapon(
  preset: SlashWeaponPreset,
  scene: Scene,
  unitScale = 0.01,
  options?: { ghost?: boolean; namePrefix?: string }
): BuiltSlashWeapon {
  const ghost = options?.ghost ?? false;
  const prefix = options?.namePrefix ?? `slash_wpn_${preset.id}`;
  const root = new TransformNode(`${prefix}_root`, scene);

  const archetype = preset.id as HDWeaponArchetype;
  const bladeLenWorld = preset.bladeLengthCm * unitScale;

  // Hatchet: Slash mode measures bladeLengthCm = 36 cm (full reach from butt to axe bit),
  // whereas HD hatchet splits [-25.5 cm haft, 0, +10.5 cm axe head]. Shift forward by haft length.
  let targetHdBladeCm = preset.bladeLengthCm;
  let hdZOffset = 0;
  if (preset.isAxeHead) {
    const dim = HD_WEAPON_DIMENSIONS_M.hatchet;
    const scaleRatio = preset.bladeLengthCm / (dim.totalLengthM * 100);
    targetHdBladeCm = dim.bladeLengthM * 100 * scaleRatio;
    hdZOffset = dim.handleLengthM * 100 * scaleRatio * unitScale;
  }

  const hdRoot = buildHDWeaponMesh(archetype, scene, targetHdBladeCm, unitScale);
  hdRoot.position.z = hdZOffset;
  hdRoot.parent = root;

  const meshes: Mesh[] = [];
  const accentMeshes: Mesh[] = [];
  let edgeHighlightMat: StandardMaterial | null = null;
  let bladeMesh: Mesh | null = null;
  const seenPbrMats = new Set<PBRMaterial>();

  // Measure lowest -Y point along the cutting blade so the razor edge aligns directly to y = 0
  hdRoot.computeWorldMatrix(true);
  let bladeMinY = Infinity;
  const zThreshold = hdZOffset + 0.002 * (unitScale / 0.01);

  const childMeshes = hdRoot.getChildMeshes(false);
  for (const child of childMeshes) {
    if (!(child instanceof Mesh)) continue;
    markSlashVisual(child);

    const isBloodOverlay = child.name.endsWith('_blood_coat');
    if (isBloodOverlay) continue;

    meshes.push(child);

    if (
      !bladeMesh &&
      (child.name.includes('_blade_') ||
        child.name.includes('_razor_') ||
        child.name.includes('_cleaver_') ||
        child.name.includes('_axe_head_') ||
        child.name.includes('_axe_bit_'))
    ) {
      bladeMesh = child;
    }

    child.computeWorldMatrix(true);
    const bb = child.getBoundingInfo().boundingBox;
    if (bb.maximumWorld.z > zThreshold) {
      bladeMinY = Math.min(bladeMinY, bb.minimumWorld.y);
    }

    if (ghost && child.material instanceof PBRMaterial) {
      if (!seenPbrMats.has(child.material)) {
        seenPbrMats.add(child.material);
        const isMetallic = (child.material.metallic ?? 0) >= 0.35;
        child.material.alpha = isMetallic ? 0.80 : 0.85;
        child.material.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
        child.material.needDepthPrePass = true;
        child.material.environmentIntensity = Math.max(child.material.environmentIntensity, 1.35);
      }
    }
  }

  if (Number.isFinite(bladeMinY)) {
    hdRoot.position.y = -bladeMinY;
  }

  // Fallback bladeMesh reference (guaranteed non-null)
  const resolvedBladeMesh =
    bladeMesh ??
    meshes[0] ??
    MeshBuilder.CreateBox(`${prefix}_fallback`, { size: 0.001 }, scene);

  // Crisp crimson-red highlight strictly along the -Y cutting edge & tip for ghost aim previews
  if (ghost) {
    edgeHighlightMat = new StandardMaterial(`${prefix}_edge_highlight_mat`, scene);
    edgeHighlightMat.emissiveColor = new Color3(0.96, 0.10, 0.16);
    edgeHighlightMat.diffuseColor = new Color3(1.0, 0.16, 0.20);
    edgeHighlightMat.disableLighting = true;
    edgeHighlightMat.alpha = 0.96;

    const edgeStartZ = preset.isAxeHead ? hdZOffset : 0;
    const edgeSpanZ = Math.max(0.01, bladeLenWorld - edgeStartZ);
    const slices = preset.id === 'katana' ? 18 : 10;
    const edgeHighlightPts: Vector3[] = [];

    for (let i = 0; i <= slices; i++) {
      const u = i / slices;
      const z = edgeStartZ + u * edgeSpanZ;
      const curveY = preset.isAxeHead
        ? 0.005 * (1 - Math.sin(u * Math.PI))
        : preset.curveAmount * bladeLenWorld * 0.16 * u * u;
      edgeHighlightPts.push(new Vector3(0, curveY - 0.001, z));
    }

    const edgeTube = MeshBuilder.CreateTube(
      `${prefix}_edge_highlight`,
      { path: edgeHighlightPts, radius: 0.0012, tessellation: 6 },
      scene
    );
    edgeTube.material = edgeHighlightMat;
    edgeTube.parent = root;
    markSlashVisual(edgeTube);
    accentMeshes.push(edgeTube);
    meshes.push(edgeTube);

    const tipPt = edgeHighlightPts[edgeHighlightPts.length - 1];
    const tipDot = MeshBuilder.CreateSphere(
      `${prefix}_tip_highlight`,
      { diameter: 0.0045, segments: 8 },
      scene
    );
    tipDot.position.copyFrom(tipPt);
    tipDot.material = edgeHighlightMat;
    tipDot.parent = root;
    markSlashVisual(tipDot);
    accentMeshes.push(tipDot);
    meshes.push(tipDot);
  }

  let disposed = false;

  const applyBloodStain = (intensity01: number, contactRatio01 = 0.85): void => {
    if (ghost || disposed || hdRoot.isDisposed()) return;
    const clampedIntensity = Math.max(0, Math.min(1, Number.isFinite(intensity01) ? intensity01 : 0));
    const clampedContact = Math.max(0.15, Math.min(1, Number.isFinite(contactRatio01) ? contactRatio01 : 0.85));
    setWeaponBloodStain(hdRoot, clampedContact, clampedIntensity);
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const m of accentMeshes) {
      if (!m.isDisposed()) {
        m.material = null;
        m.dispose(false, false);
      }
    }
    accentMeshes.length = 0;
    if (edgeHighlightMat) {
      edgeHighlightMat.dispose(false, false);
      edgeHighlightMat = null;
    }
    if (!hdRoot.isDisposed()) {
      disposeHDWeaponMesh(hdRoot);
    }
    meshes.length = 0;
    if (!root.isDisposed()) {
      root.dispose(false, false);
    }
  };

  return { root, bladeMesh: resolvedBladeMesh, meshes, applyBloodStain, dispose };
}
