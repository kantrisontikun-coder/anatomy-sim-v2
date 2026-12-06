export type ModelId = 'chisa' | 'qingxiao' | 'zhezhi' | 'cantarella';

export interface ModelMetadata {
  readonly id: ModelId;
  readonly name: string;
  readonly path: string;
  readonly scale: number;
  readonly yOffset: number;
}

export const MODELS_CONFIG: readonly ModelMetadata[] = [
  {
    id: 'chisa',
    name: 'Chisa (กายวิภาค 3 มิติ)',
    path: './models/Chisa_Anatomy_v01.glb',
    scale: 1,
    yOffset: 0,
  },
  {
    id: 'qingxiao',
    name: 'Qingxiao (อวัยวะครบ V2)',
    path: './models/Qingxiao_anatomy_v02.glb',
    scale: 1,
    yOffset: 0,
  },
  {
    id: 'zhezhi',
    name: 'Zhezhi (กายวิภาค V1)',
    path: './models/Zhezhi_anatomyV1.glb',
    scale: 1,
    yOffset: 0,
  },
  {
    id: 'cantarella',
    name: 'Cantarella (ชุดรัดรูป V1)',
    path: './models/cantarella_anatomyV1.glb',
    scale: 1,
    yOffset: 0,
  },
];

export const DEFAULT_MODEL_ID: ModelId = MODELS_CONFIG[0].id;

export function getModelMetadata(id: string): ModelMetadata {
  return MODELS_CONFIG.find((m) => m.id === id) ?? MODELS_CONFIG[0];
}

export function resolveModelAssetUrl(modelPath: string): {
  rootUrl: string;
  fileName: string;
} {
  const baseUrl = import.meta.env.BASE_URL.endsWith('/')
    ? import.meta.env.BASE_URL
    : `${import.meta.env.BASE_URL}/`;
  const cleanRel = modelPath.replace(/^\.?\//, '');
  const lastSlash = cleanRel.lastIndexOf('/');
  if (lastSlash === -1) {
    return { rootUrl: baseUrl, fileName: cleanRel };
  }
  const dirPart = cleanRel.slice(0, lastSlash + 1);
  const fileName = cleanRel.slice(lastSlash + 1);
  return {
    rootUrl: `${baseUrl}${dirPart}`,
    fileName,
  };
}
