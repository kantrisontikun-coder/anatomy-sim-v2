import {
  AbstractMesh,
  Material,
  PBRMaterial,
  TransformNode,
} from '@babylonjs/core';
import { ORGAN_MEDICAL_DATA } from '../data/medicalData';
import type { OrganId } from '../types';

export type OrganCategoryId =
  | 'occluding'
  | 'cardiovascular'
  | 'respiratory'
  | 'digestive'
  | 'urinary'
  | 'skeletal'
  | 'other';

export interface OrganCategoryMeta {
  readonly id: OrganCategoryId;
  readonly labelTh: string;
  readonly keywords: readonly string[];
}

export const ORGAN_CATEGORIES: readonly OrganCategoryMeta[] = [
  {
    id: 'occluding',
    labelTh: 'ชั้นบังสายตา',
    keywords: [
      'omentum',
      'omental',
      'peritoneum',
      'mesentery',
      'mesocolon',
      'meso-appendix',
      'rib',
      'sternum',
      'thoracic',
      'abdominal_wall',
      'costal',
      'pleura',
      'xiphoid',
    ],
  },
  {
    id: 'cardiovascular',
    labelTh: 'หัวใจและหลอดเลือด',
    keywords: ['heart', 'aorta', 'vena', 'artery', 'vein', 'pericard'],
  },
  {
    id: 'respiratory',
    labelTh: 'ทางเดินหายใจ',
    keywords: ['lung', 'trachea', 'bronch', 'laryn', 'pharyn', 'epiglottis'],
  },
  {
    id: 'digestive',
    labelTh: 'ทางเดินอาหาร',
    keywords: [
      'stomach',
      'liver',
      'intestine',
      'intestin',
      'colon',
      'bowel',
      'pancreas',
      'pancreatic',
      'spleen',
      'gallbladder',
      'duodenum',
      'jejunum',
      'ileum',
      'esophagus',
      'appendix',
      'bile',
      'cecum',
      'rectum',
    ],
  },
  {
    id: 'urinary',
    labelTh: 'ระบบขับถ่าย',
    keywords: ['kidney', 'bladder', 'ureter', 'renal'],
  },
  {
    id: 'skeletal',
    labelTh: 'โครงกระดูก',
    keywords: [
      'bone',
      'skull',
      'spine',
      'vertebra',
      'pelvis',
      'femur',
      'tibia',
      'ulna',
      'radius',
      'humerus',
      'trochanter',
      'fossa',
      'sacrum',
      'coccyx',
      'clavicle',
      'scapula',
      'mandible',
      'maxilla',
      'atlas',
      'axis',
      'vomer',
      'cartilage',
      'suture',
      'teeth',
      'tooth',
      'molar',
      'incisor',
      'canine',
      'premolar',
    ],
  },
  {
    id: 'other',
    labelTh: 'อื่นๆ',
    keywords: [],
  },
];

interface OriginalMaterialSnapshot {
  alpha: number;
  transparencyMode: number | null;
  alphaMode: number;
  disableDepthWrite: boolean;
  needDepthPrePass: boolean;
  separateCullingPass: boolean;
}

interface TrackedOrganMesh {
  readonly mesh: AbstractMesh;
  readonly initialPickable: boolean;
  readonly initialAlphaIndex: number;
  readonly originalMaterial: Material | null;
  readonly originalMatSnapshot: OriginalMaterialSnapshot | null;
  clonedMaterial: Material | null;
}

export interface OrganItemView {
  readonly id: string;
  readonly label: string;
  readonly rawName: string;
  readonly categoryId: OrganCategoryId;
  readonly visible: boolean;
  readonly opacity: number;
  readonly meshCount: number;
}

export interface OrganCategoryGroupView {
  readonly id: OrganCategoryId;
  readonly labelTh: string;
  readonly items: OrganItemView[];
  readonly allHidden: boolean;
  readonly someHidden: boolean;
}

interface InternalOrganItem {
  readonly id: string;
  readonly label: string;
  readonly rawName: string;
  readonly categoryId: OrganCategoryId;
  readonly searchKey: string;
  readonly meshes: TrackedOrganMesh[];
  userHidden: boolean;
  opacity: number;
}

function snapshotMaterial(mat: Material): OriginalMaterialSnapshot {
  return {
    alpha: mat.alpha,
    transparencyMode: mat instanceof PBRMaterial ? mat.transparencyMode : null,
    alphaMode: mat.alphaMode,
    disableDepthWrite: mat.disableDepthWrite,
    needDepthPrePass: mat.needDepthPrePass,
    separateCullingPass: mat.separateCullingPass,
  };
}

function restoreMaterialSnapshot(mat: Material, snap: OriginalMaterialSnapshot): void {
  mat.alpha = snap.alpha;
  mat.alphaMode = snap.alphaMode;
  mat.disableDepthWrite = snap.disableDepthWrite;
  mat.needDepthPrePass = snap.needDepthPrePass;
  mat.separateCullingPass = snap.separateCullingPass;
  if (mat instanceof PBRMaterial) {
    mat.transparencyMode = snap.transparencyMode;
  }
}

function classifyOrganCategory(haystackLower: string): OrganCategoryId {
  for (const cat of ORGAN_CATEGORIES) {
    if (cat.id === 'other') continue;
    for (const kw of cat.keywords) {
      if (haystackLower.includes(kw)) {
        return cat.id;
      }
    }
  }
  return 'other';
}

function resolveItemBaseName(mesh: AbstractMesh): string {
  const selfName = mesh.name || '';
  if (/_primitive\d+$/i.test(selfName)) {
    const parentName = mesh.parent?.name;
    if (
      parentName &&
      parentName !== '__root__' &&
      !parentName.startsWith('embedded_') &&
      !parentName.startsWith('character_root_')
    ) {
      return parentName;
    }
    return selfName.replace(/_primitive\d+$/i, '');
  }
  return selfName || mesh.parent?.name || `mesh_${mesh.uniqueId}`;
}

function resolveDisplayLabel(baseName: string, mesh: AbstractMesh): string {
  const organId = mesh.metadata?.organId as OrganId | undefined;
  const organTh = organId && ORGAN_MEDICAL_DATA[organId]
    ? ORGAN_MEDICAL_DATA[organId].nameTh.split(' (')[0]
    : null;

  if (/^(Organ_Object_|organ_)/i.test(baseName)) {
    if (organTh) {
      return `${organTh} (${baseName})`;
    }
    const rawMat = (mesh.material?.name || '').split('__')[0].replace(/\.\d+$/, '').trim();
    if (rawMat && rawMat.toLowerCase() !== 'default') {
      return `${rawMat} (${baseName})`;
    }
  }
  return baseName;
}

/**
 * Dynamic Organ Visibility & Opacity Manager.
 * Auto-scans internal character meshes using case-insensitive keyword categories
 * without hardcoded mesh names, enforces `userHidden` against X-Ray sliders,
 * lazily clones materials on first opacity edit, and disables picking on hidden meshes.
 */
export class OrganManager {
  private readonly itemsById = new Map<string, InternalOrganItem>();
  private readonly itemsByCategory = new Map<OrganCategoryId, InternalOrganItem[]>();
  private readonly allTrackedMeshes: TrackedOrganMesh[] = [];
  private readonly ownedClonedMaterials: Material[] = [];
  private onSyncVisibility: (() => void) | null = null;
  private cloneSeq = 0;

  constructor() {
    for (const cat of ORGAN_CATEGORIES) {
      this.itemsByCategory.set(cat.id, []);
    }
  }

  scanCharacter(
    rootNode: TransformNode,
    outerMeshes: readonly AbstractMesh[],
    ignoredMeshes: readonly AbstractMesh[],
    fallbackInternalMeshes: readonly AbstractMesh[] = [],
    onSyncVisibility?: () => void
  ): void {
    this.dispose();
    this.onSyncVisibility = onSyncVisibility ?? null;

    const excludeSet = new Set<AbstractMesh>([...outerMeshes, ...ignoredMeshes]);
    const candidates = new Set<AbstractMesh>();

    for (const m of rootNode.getChildMeshes(false)) {
      if (m.isDisposed() || m.getTotalVertices() <= 0 || m.name === '__root__') continue;
      if (excludeSet.has(m)) continue;
      candidates.add(m);
    }
    for (const m of fallbackInternalMeshes) {
      if (m.isDisposed() || m.getTotalVertices() <= 0 || m.name === '__root__') continue;
      if (excludeSet.has(m)) continue;
      candidates.add(m);
    }

    const grouped = new Map<string, { label: string; rawName: string; categoryId: OrganCategoryId; searchKey: string; meshes: AbstractMesh[] }>();

    for (const mesh of candidates) {
      const baseName = resolveItemBaseName(mesh);
      const matName = mesh.material?.name || '';
      const parentName = mesh.parent?.name || '';
      const organId = (mesh.metadata?.organId as string | undefined) ?? '';
      const haystack = `${baseName} ${mesh.name} ${parentName} ${matName} ${organId}`.toLowerCase();
      const categoryId = classifyOrganCategory(haystack);
      const itemId = `${categoryId}::${baseName}`;

      let grp = grouped.get(itemId);
      if (!grp) {
        const label = resolveDisplayLabel(baseName, mesh);
        grp = {
          label,
          rawName: baseName,
          categoryId,
          searchKey: `${label} ${baseName} ${matName} ${organId}`.toLowerCase(),
          meshes: [],
        };
        grouped.set(itemId, grp);
      }
      grp.meshes.push(mesh);
    }

    for (const [id, grp] of grouped.entries()) {
      const tracked: TrackedOrganMesh[] = [];
      for (const mesh of grp.meshes) {
        const mat = mesh.material;
        const entry: TrackedOrganMesh = {
          mesh,
          initialPickable: mesh.isPickable,
          initialAlphaIndex: mesh.alphaIndex,
          originalMaterial: mat,
          originalMatSnapshot: mat ? snapshotMaterial(mat) : null,
          clonedMaterial: null,
        };
        if (mesh.metadata && typeof mesh.metadata === 'object') {
          (mesh.metadata as Record<string, unknown>).userHidden = false;
        } else {
          mesh.metadata = { userHidden: false };
        }
        tracked.push(entry);
        this.allTrackedMeshes.push(entry);
      }

      const item: InternalOrganItem = {
        id,
        label: grp.label,
        rawName: grp.rawName,
        categoryId: grp.categoryId,
        searchKey: grp.searchKey,
        meshes: tracked,
        userHidden: false,
        opacity: 1,
      };
      this.itemsById.set(id, item);
      this.itemsByCategory.get(grp.categoryId)?.push(item);
    }

    for (const cat of ORGAN_CATEGORIES) {
      this.itemsByCategory.get(cat.id)?.sort((a, b) => a.label.localeCompare(b.label));
    }
  }

  getTotalMeshCount(): number {
    return this.itemsById.size;
  }

  getCategoryGroups(searchQuery = ''): OrganCategoryGroupView[] {
    const q = searchQuery.trim().toLowerCase();
    const groups: OrganCategoryGroupView[] = [];

    for (const cat of ORGAN_CATEGORIES) {
      const allItems = this.itemsByCategory.get(cat.id) ?? [];
      if (allItems.length === 0) continue;

      const filtered = q
        ? allItems.filter((item) => item.searchKey.includes(q) || cat.labelTh.toLowerCase().includes(q))
        : allItems;

      if (q && filtered.length === 0) continue;

      const allHidden = allItems.every((i) => i.userHidden);
      const someHidden = allItems.some((i) => i.userHidden);

      groups.push({
        id: cat.id,
        labelTh: cat.labelTh,
        items: filtered.map((i) => ({
          id: i.id,
          label: i.label,
          rawName: i.rawName,
          categoryId: i.categoryId,
          visible: !i.userHidden,
          opacity: i.opacity,
          meshCount: i.meshes.length,
        })),
        allHidden,
        someHidden,
      });
    }

    return groups;
  }

  getItem(itemId: string): OrganItemView | null {
    const item = this.itemsById.get(itemId);
    if (!item) return null;
    return {
      id: item.id,
      label: item.label,
      rawName: item.rawName,
      categoryId: item.categoryId,
      visible: !item.userHidden,
      opacity: item.opacity,
      meshCount: item.meshes.length,
    };
  }

  isOccludingHidden(): boolean {
    const occluding = this.itemsByCategory.get('occluding') ?? [];
    return occluding.length > 0 && occluding.every((i) => i.userHidden);
  }

  getCategoryOpacity(categoryId: OrganCategoryId): number {
    const items = this.itemsByCategory.get(categoryId) ?? [];
    if (items.length === 0) return 1;
    const sum = items.reduce((acc, item) => acc + item.opacity, 0);
    return sum / items.length;
  }

  setItemVisible(itemId: string, visible: boolean): void {
    const item = this.itemsById.get(itemId);
    if (!item) return;
    this.applyItemVisibility(item, visible);
    this.onSyncVisibility?.();
  }

  setCategoryVisible(categoryId: OrganCategoryId, visible: boolean): void {
    const items = this.itemsByCategory.get(categoryId);
    if (!items || items.length === 0) return;
    for (const item of items) {
      this.applyItemVisibility(item, visible);
    }
    this.onSyncVisibility?.();
  }

  /** Hides all occluding meshes if any are visible, otherwise shows all; returns true when now hidden */
  toggleOccludingLayer(): boolean {
    const occluding = this.itemsByCategory.get('occluding') ?? [];
    if (occluding.length === 0) return false;
    const anyVisible = occluding.some((i) => !i.userHidden);
    const nextVisible = !anyVisible;
    for (const item of occluding) {
      this.applyItemVisibility(item, nextVisible);
    }
    this.onSyncVisibility?.();
    return !nextVisible;
  }

  showAll(): void {
    for (const item of this.itemsById.values()) {
      this.applyItemVisibility(item, true);
      this.applyItemOpacity(item, 1);
    }
    this.onSyncVisibility?.();
  }

  setItemOpacity(itemId: string, opacity01: number): void {
    const item = this.itemsById.get(itemId);
    if (!item) return;
    this.applyItemOpacity(item, opacity01);
  }

  setCategoryOpacity(categoryId: OrganCategoryId, opacity01: number): void {
    const items = this.itemsByCategory.get(categoryId);
    if (!items) return;
    for (const item of items) {
      this.applyItemOpacity(item, opacity01);
    }
  }

  /** Re-enforces user-disabled meshes after X-Ray / Skeleton visibility updates */
  reapplyUserHiddenState(): void {
    for (const item of this.itemsById.values()) {
      if (!item.userHidden) continue;
      for (const entry of item.meshes) {
        const m = entry.mesh;
        if (m.isDisposed()) continue;
        if (m.metadata && typeof m.metadata === 'object') {
          (m.metadata as Record<string, unknown>).userHidden = true;
        }
        m.isVisible = false;
        m.isPickable = false;
        m.layerMask = 0;
      }
    }
  }

  private applyItemVisibility(item: InternalOrganItem, visible: boolean): void {
    item.userHidden = !visible;
    for (const entry of item.meshes) {
      const m = entry.mesh;
      if (m.isDisposed()) continue;
      if (m.metadata && typeof m.metadata === 'object') {
        (m.metadata as Record<string, unknown>).userHidden = !visible;
      } else {
        m.metadata = { userHidden: !visible };
      }

      if (visible) {
        m.isVisible = true;
        m.isPickable = entry.initialPickable;
      } else {
        m.isVisible = false;
        m.isPickable = false;
        m.layerMask = 0;
      }
    }
  }

  private applyItemOpacity(item: InternalOrganItem, opacity01: number): void {
    const clamped = Math.max(0, Math.min(1, opacity01));
    item.opacity = clamped;

    for (const entry of item.meshes) {
      const m = entry.mesh;
      if (m.isDisposed()) continue;

      if (clamped >= 0.995) {
        m.visibility = 1;
        m.alphaIndex = entry.initialAlphaIndex;
        if (entry.clonedMaterial && entry.originalMatSnapshot) {
          restoreMaterialSnapshot(entry.clonedMaterial, entry.originalMatSnapshot);
        }
        continue;
      }

      // Lazy clone on first opacity edit so shared GLB materials stay isolated
      if (!entry.clonedMaterial && entry.originalMaterial) {
        this.cloneSeq++;
        const cloned = entry.originalMaterial.clone(
          `${entry.originalMaterial.name || 'organ_mat'}__om_${this.cloneSeq}`
        );
        if (cloned) {
          entry.clonedMaterial = cloned;
          this.ownedClonedMaterials.push(cloned);
          m.material = cloned;
        }
      }

      const activeMat = entry.clonedMaterial ?? m.material;
      if (clamped <= 0.005) {
        m.visibility = 0;
        if (activeMat) {
          activeMat.alpha = 0;
        }
        continue;
      }

      m.visibility = 1;
      m.alphaIndex = 15;
      if (activeMat) {
        if (activeMat instanceof PBRMaterial) {
          activeMat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
        }
        activeMat.alphaMode = Material.MATERIAL_ALPHABLEND;
        activeMat.alpha = clamped;
        activeMat.disableDepthWrite = true;
        activeMat.needDepthPrePass = false;
        activeMat.separateCullingPass = true;
      }
    }
  }

  dispose(): void {
    for (const entry of this.allTrackedMeshes) {
      if (!entry.mesh.isDisposed() && entry.clonedMaterial) {
        entry.mesh.material = entry.originalMaterial;
      }
    }
    for (const mat of this.ownedClonedMaterials) {
      mat.dispose(false, false);
    }
    this.ownedClonedMaterials.length = 0;
    this.allTrackedMeshes.length = 0;
    this.itemsById.clear();
    for (const arr of this.itemsByCategory.values()) {
      arr.length = 0;
    }
    this.onSyncVisibility = null;
  }
}
