export type OrganId =
  | 'brain'
  | 'heart'
  | 'lungs'
  | 'aorta'
  | 'esophagus'
  | 'stomach'
  | 'liver'
  | 'gallbladder'
  | 'spleen'
  | 'pancreas'
  | 'duodenum'
  | 'smallIntestine'
  | 'largeIntestine'
  | 'kidneys'
  | 'spine'
  | 'ribcage';

export type AnatomicalZoneId =
  | 'head_face'
  | 'neck'
  | 'shoulder_left'
  | 'shoulder_right'
  | 'upper_arm_left'
  | 'upper_arm_right'
  | 'forearm_left'
  | 'forearm_right'
  | 'thorax_wall'
  | 'abdomen_wall'
  | 'pelvis_hip'
  | 'thigh_left'
  | 'thigh_right'
  | 'lower_leg_left'
  | 'lower_leg_right';

export type WeaponId =
  | 'glock19_fmj'
  | 'glock19_jhp'
  | 'colt_m1911'
  | 'desert_eagle_50ae'
  | 'm4a1_556'
  | 'm24_762'
  | 'remington_870';

export type WeaponCategory = 'pistol' | 'rifle' | 'shotgun';

export type TriageLevel = 'green' | 'yellow' | 'red' | 'black';

export type InteractionMode = 'orbit' | 'aim';

export type SimulatorMode = 'firearm' | 'stab' | 'slash';

export type CharacterId = 'chisa' | 'qingxiao' | 'zhezhi' | 'cantarella';

export type SurfaceType = 'skin' | 'cloth' | 'hair' | 'accessory';

/**
 * Hit-detection class of every character mesh:
 * - `clothing`: garments, hair, accessories (never bleeds, rays pass through)
 * - `flesh`: skin/body/face (wounds & blood)
 * - `organ`: real 3D bones & internal organs
 * - `mixed`: single mesh baking skin + garment into one texture atlas; resolved per hit by texel colour
 * - `cosmetic`: rendered-only helpers (outline hulls, hair, eyes, face details, accessories): never pickable,
 *   never a wound / decal / blood-flow / shell target (standard-prefix GLBs only, see `PrefixRole`)
 */
export type MeshClass = 'clothing' | 'flesh' | 'organ' | 'mixed' | 'cosmetic';

/**
 * Standard Blender export prefixes (`SKIN_*`, `SUIT_TIGHT_*`, `CLOTH_LOOSE_*`, `OUTLINE_*`, `HAIR_*`, `EYE_*`,
 * `FACE_DETAIL_*`, `ACC_*`, `ORG_*`, `BONE_*`) resolved by `scene/meshClassifier.ts#classifyByStandardPrefix`.
 */
export type PrefixRole =
  | 'skin'
  | 'suit_tight'
  | 'cloth_loose'
  | 'outline'
  | 'hair'
  | 'eye'
  | 'face_detail'
  | 'accessory'
  | 'organ'
  | 'bone';

/**
 * Prefix-driven character archetypes. `tight_bodysuit`: `SUIT_TIGHT_*` hugs the anatomy and behaves like skin
 * (crisp entry/exit wounds, slicing + viscoelastic deformation, never loose-cloth soak); `CLOTH_LOOSE_*` is
 * passed through by wound raycasts so wounds land on the `SKIN_*` / `SUIT_TIGHT_*` beneath.
 */
export type CharacterArchetype = 'tight_bodysuit';

export type CameraPreset = 'front' | 'right' | 'back' | 'iso';

export type BackgroundPreset = 'dark' | 'neutral' | 'light';

export interface Vec3Config {
  x: number;
  y: number;
  z: number;
}

export interface CalibrationConfig {
  version: number;
  notes?: string;
  spineReferenceBone: string | null;
  organRoot: {
    position: Vec3Config;
    rotation: Vec3Config; // radians
    scale: Vec3Config;
  };
  brainScale?: Vec3Config;
  landmarksNormalizedY: {
    xiphoid: number;
    costalMargin: number;
    transpyloric: number;
    umbilicus: number;
  };
  perOrganOffsets: Partial<Record<OrganId, Vec3Config>>;
  perOrganScales?: Partial<Record<OrganId, Vec3Config>>;
  hiddenMeshesByDefault: string[];
}

export interface CharacterToggleableLayer {
  id: string;
  labelTh: string;
  defaultVisible: boolean;
}

export interface CharacterProfileConfig {
  id: CharacterId;
  nameTh: string;
  nameEn: string;
  modelFile: string;
  modelPath?: string;
  modelScale?: number;
  modelYOffset?: number;
  storageKey: string;
  normalize: {
    targetHeight: number;
    rotateYRad: number;
    /** True for Z-up static rigged GLBs whose sub-meshes need CPU applySkeleton() bake; false for upright shared-buffer GLBs */
    bakeStaticSkeleton: boolean;
    /** When true, static skinned meshes with identity skin matrices are reparented directly to gltfRoot before detaching skeleton */
    reparentSkinnedToGltfRoot?: boolean;
    /** Material/layer substrings excluded from height & ground calculation (e.g. long back hair) */
    boundsExcludePatterns: string[];
  };
  /** Meshes/materials permanently hidden & non-pickable (Outlines, Colliders, Inverted Hulls) */
  ignoreMeshes: string[];
  /** Ignore helper annotation meshes whose material name is exactly 'Text' */
  ignoreTextMaterial?: boolean;
  /** Featured toggleable layers surfaced at top of Menu with clean Thai labels */
  toggleableLayers: CharacterToggleableLayer[];
  /** Surface type classification for Phase 3 Blood System (skin drips vs cloth wicking) */
  surfaceTypes: {
    skinMeshes: string[];
    clothMeshes: string[];
  };
  /** True when the character GLB already contains real 3D internal organ meshes */
  hasEmbeddedOrgans?: boolean;
  /** Mesh/node name prefix identifying internal organ meshes (e.g. 'Organ_') */
  internalOrganPrefix?: string;
  /** Ancestor node name containing internal organ meshes (e.g. 'Empty') */
  internalOrganRootName?: string;
  /** Explicit mesh class per mesh/node name (for GLBs with meaningless names, e.g. `char_zhezhi_07`) */
  meshClassOverrides?: Record<string, MeshClass>;
  /**
   * Mesh / node names that are hair on GLBs whose names do not say so (e.g. Zhezhi `char_zhezhi_01` / `_05`): filed under the
   * `hair` category / surface so shells, exit solves and head severs treat them like every other character's hair.
   */
  hairMeshNames?: readonly string[];
  /**
   * Prefix archetype. When set (or when the GLB uses the v2 standard prefixes `SKIN_BODY_` / `SKIN_FACE_` /
   * `SUIT_TIGHT_` / `CLOTH_LOOSE_` / `OUTLINE_` / `EYE_` / `FACE_DETAIL_`), the loader classifies every outer mesh
   * by prefix before any legacy per-character mesh-name table, and keys layers by mesh name.
   */
  archetype?: CharacterArchetype;
  calibration: CalibrationConfig;
}

export type AmmoTypeId =
  | 'pistol_fmj'
  | 'pistol_jhp'
  | 'pistol_frangible'
  | 'rifle_fmj'
  | 'rifle_sp'
  | 'rifle_ap'
  | 'shotgun_buck00'
  | 'shotgun_birdshot'
  | 'shotgun_slug';

export interface AmmoTypeSpec {
  id: AmmoTypeId;
  category: WeaponCategory;
  nameTh: string;
  shortTag: string;
  badgeTh: string;
  summaryTh: string;
  accentHex: string;
  velocityMult: number;
  penetrationMult: number;
  permCavityMult: number;
  tempCavityMult: number;
  boneResistanceMult: number;
  deflectionMult: number;
  expandsOnImpact: boolean;
  highVelocityYaw: boolean;
  yawDepthCm: number;
  fragmentsOnImpact: boolean;
  pelletCountOverride?: number;
  spreadMult?: number;
  isSlug?: boolean;
  exitScaleBoost: number;
  bleedingMult: number;
}

export interface WeaponSpec {
  id: WeaponId;
  name: string;
  shortName: string;
  caliber: string;
  ammoTypeTh: string;
  ammoId?: AmmoTypeId;
  ammoShortTag?: string;
  category: WeaponCategory;
  /** Muzzle velocity in m/s */
  muzzleVelocityMs: number;
  /** Single projectile mass in grams (per pellet for shotgun) */
  projectileMassGrams: number;
  /** Total muzzle energy in Joules (sum of all pellets for shotgun) */
  muzzleEnergyJ: number;
  /** Velocity retention decay factor per meter (exponential drag approx) */
  velocityDecayPerMeter: number;
  /** Penetration depth in standard 10% ballistic gelatin (cm) at point-blank */
  basePenetrationCm: number;
  /** Permanent wound cavity diameter (mm) */
  permanentCavityMm: number;
  /** Temporary cavity shockwave radius (cm) for high-velocity cavitation */
  temporaryCavityRadiusCm: number;
  /** Number of projectiles per shot (1, 8, or 24) */
  pelletCount: number;
  /** Angular spread half-angle in degrees (mainly for shotgun) */
  spreadDeg: number;
  /** Whether projectile expands on impact (JHP / Soft Point) increasing drag/cavity */
  expandsOnImpact: boolean;
  /** Whether projectile tends to yaw/tumble at high velocity */
  highVelocityYaw: boolean;
  /** Depth (cm) at which rifle projectile begins yawing/tumbling */
  yawDepthCm?: number;
  /** Whether bullet breaks into metallic micro-fragments (Lead Snowstorm / Frangible) */
  fragmentsOnImpact?: boolean;
  /** Multiplier on cortical bone penetration resistance (low for AP) */
  boneResistanceMult?: number;
  /** Multiplier on bone deflection angle (near 0 for AP) */
  deflectionMult?: number;
  /** True for 12-gauge solid rifled Slug */
  isSlug?: boolean;
  /** Extra multiplier on exit wound diameter ratio */
  exitScaleBoost?: number;
  /** Bleeding severity multiplier for ATLS Vitals Simulator */
  bleedingMult?: number;
  /** Summary description in Thai */
  summaryTh: string;
  /** Accent color for tracers/UI */
  accentHex: string;
}

export interface DistanceBallistics {
  distanceMeters: number;
  impactVelocityMs: number;
  /** Total impact energy of the shot (sum over all pellets for shotguns) */
  impactEnergyJ: number;
  /** Impact energy carried by ONE projectile (equals `impactEnergyJ` for single-projectile rounds) */
  impactEnergyPerProjectileJ: number;
  effectivePenetrationCm: number;
  effectiveTempCavityCm: number;
  /** Physical pellet-cone half-angle (deg). Constant with range: pattern size grows through `patternRadiusM`. */
  effectiveSpreadDeg: number;
  /** Physical pellet pattern radius (m) on a target at `distanceMeters` (0 for single projectiles) */
  patternRadiusM: number;
}

export interface SensationSymptomsSpec {
  /** 0–30 seconds immediate sensation */
  immediateTh: string;
  /** Subsequent minutes acute symptoms */
  subsequentTh: string;
  /** Physiological mechanism explaining why it feels that way */
  physiologicalWhyTh: string;
}

export interface ShotSensationEntry {
  targetLabelTh: string;
  sensation: SensationSymptomsSpec;
}

export interface OrganMedicalSpec {
  id: OrganId;
  nameTh: string;
  nameEn: string;
  regionTh: string;
  /** Penetration resistance multiplier relative to soft muscle (1.0 = muscle, >2.5 = dense bone) */
  tissueResistance: number;
  directTriage: TriageLevel;
  shockwaveTriage: TriageLevel;
  directPathophysiologyTh: string[];
  shockwavePathophysiologyTh: string[];
  sensation: SensationSymptomsSpec;
  survivalWindowDirectTh: string;
  survivalWindowShockwaveTh: string;
  firstAidAtlsTh: string[];
  accentColor: string;
}

export interface ZoneMedicalSpec {
  id: AnatomicalZoneId;
  nameTh: string;
  nameEn: string;
  majorVesselsTh: string;
  boneRiskTh: string;
  triage: TriageLevel;
  pathophysiologyTh: string[];
  sensation: SensationSymptomsSpec;
  survivalWindowTh: string;
  firstAidAtlsTh: string[];
}

export type SlowMoSpeed = 'normal' | 'slow' | 'ultra';

export type OrganHitType = 'direct' | 'shockwave' | 'fragment';

export interface OrganPathStep {
  organId: OrganId;
  nameTh: string;
  depthCm: number;
  /** Normalized depth along tissue track (0..1) for progressive highlight during scrubbing */
  normalizedDepth: number;
  hitType: OrganHitType;
}

export interface OrganHitRecord {
  organId: OrganId;
  hitType: OrganHitType;
  entryPoint: Vec3Config;
  distanceFromRayCm: number;
  /** Distance from skin entry point along bullet track (cm) */
  depthFromEntryCm: number;
  /** Normalized progress along internal track (0..1) */
  normalizedTrackT: number;
}

export interface BoneFragmentResult {
  origin: Vec3Config;
  end: Vec3Config;
  lengthCm: number;
  hitOrganId: OrganId | null;
}

export interface ProjectileResult {
  pelletIndex: number;
  hitCharacter: boolean;
  entryPoint: Vec3Config | null;
  entryNormal: Vec3Config | null;
  exitPoint: Vec3Config | null;
  exitNormal: Vec3Config | null;
  endPoint: Vec3Config | null;
  /** Point where projectile struck bone (ribcage/spine) and deflected */
  deflectionPoint: Vec3Config | null;
  /** Deflection angle in degrees (5–20 deg) upon striking bone */
  deflectionAngleDeg: number;
  /** Secondary bone fragments ejected from high-energy bone impact */
  boneFragments: BoneFragmentResult[];
  isThroughAndThrough: boolean;
  isRetained: boolean;
  penetrationUsedCm: number;
  maxPenetrationCm: number;
  /** Physical depth traversed inside body in cm */
  trackLengthCm: number;
  /** Exit wound diameter ratio relative to entry wound (e.g., 1.6x, 2.8x) */
  exitToEntryRatio: number;
  /** Estimated remaining velocity (m/s) upon exiting body (0 if retained) */
  residualVelocityMs: number;
  /** Whether projectile struck dense bone (ribcage/spine) */
  hitBone: boolean;
  organHits: OrganHitRecord[];
  fallbackZone: AnatomicalZoneId | null;
  hitMeshNames: string[];
}

export interface ForensicDistanceAssessment {
  rangeTier: 'contact' | 'close' | 'intermediate' | 'distant';
  rangeClassTh: string;
  entryWoundCharacteristicsTh: string;
  hasSootOrBurns: boolean;
  isContactRange: boolean;
}

export interface ShotReport {
  shotNumber: number;
  timestampIso: string;
  weapon: WeaponSpec;
  ballistics: DistanceBallistics;
  forensic: ForensicDistanceAssessment;
  projectiles: ProjectileResult[];
  pelletsHitCount: number;
  throughAndThroughCount: number;
  retainedCount: number;
  directOrgans: OrganId[];
  fragmentOrgans: OrganId[];
  shockwaveOrgans: OrganId[];
  zonesHit: AnatomicalZoneId[];
  /** Bone deflection & fragmentation summary */
  boneDeflectionDeg: number;
  boneFragmentCount: number;
  /** Flowchart summary fields */
  entryLocationTh: string;
  entryWoundBriefTh: string;
  exitLocationTh: string | null;
  stoppedLocationTh: string | null;
  exitToEntryRatio: number;
  residualVelocityMs: number;
  maxDepthCm: number;
  organPathSteps: OrganPathStep[];
  sensationEntries: ShotSensationEntry[];
  pathophysiologyTh: string[];
  triageLevel: TriageLevel;
  triageLabelTh: string;
  survivalWindowTh: string;
  firstAidAtlsTh: string[];
  hitMeshNames: string[];
  primaryHitWorldPos: Vec3Config | null;
}

export type VitalsTimeframeMin = 0 | 5 | 15 | 30;

export interface VitalsSnapshot {
  timeframeMin: VitalsTimeframeMin;
  totalShotsAccumulated: number;
  atlsClass: 0 | 1 | 2 | 3 | 4;
  atlsLabelTh: string;
  statusColor: 'green' | 'yellow' | 'orange' | 'red' | 'black';
  hrBpm: number;
  bpSys: number;
  bpDia: number;
  spo2Pct: number;
  rrPerMin: number;
  bleedRateMlPerMin: number;
  bloodLossMl: number;
  bloodLossPct: number;
  consciousnessTh: string;
  clinicalSummaryTh: string;
}

export interface ReplayScrubberState {
  hasShot: boolean;
  progress: number;
  playing: boolean;
  speed: SlowMoSpeed;
  phaseLabelTh: string;
}

export interface TimeLapseState {
  minutes: number;
  playing: boolean;
  vitals: VitalsSnapshot;
}

export type GraphicsQualityMode = 'high' | 'smooth';

export interface MeshLayerItem {
  id: string;
  meshName: string;
  materialName: string;
  labelTh: string;
  category: 'body' | 'hair' | 'clothing' | 'face';
  visible: boolean;
}

export interface OrganBoundEntry {
  organId: OrganId;
  min: [number, number, number];
  max: [number, number, number];
  center: [number, number, number];
  size: [number, number, number];
}

export interface DebugTelemetry {
  lastMeshName: string;
  lastOrganId: string;
  lastWorldPoint: string;
  lastHitSummary: string;
  totalShots: number;
  fps: number;
  errors: string[];
}

export interface BallisticsDebugApi {
  setCameraPreset: (preset: CameraPreset) => void;
  setBackgroundPreset: (preset: BackgroundPreset) => void;
  setXRayMode: (enabled: boolean, opacity?: number) => void;
  setSkeletonVisible: (visible: boolean) => void;
  setLandmarksVisible: (visible: boolean) => void;
  setInteractionMode: (mode: InteractionMode) => void;
  setWeapon: (weaponId: WeaponId) => void;
  setAmmo: (ammoId: AmmoTypeId) => void;
  setCharacter: (charId: CharacterId) => Promise<void>;
  setDistance: (meters: number) => void;
  fireAtScreenPoint: (clientX: number, clientY: number) => ShotReport | null;
  setSlowMoSpeed: (speed: SlowMoSpeed) => void;
  setPlaybackProgress: (u01: number) => void;
  setTimeLapseMinutes: (minutes: number) => void;
  setGraphicsQuality: (mode: GraphicsQualityMode) => void;
  setPinsVisible: (visible: boolean) => void;
  resetShots: () => void;
  getOrganBoundsReport: () => {
    characterBounds: { min: number[]; max: number[]; size: number[] } | null;
    organRootTransform: CalibrationConfig['organRoot'];
    organs: OrganBoundEntry[];
  };
}

declare global {
  interface Window {
    __BALLISTICS_DEBUG__?: BallisticsDebugApi;
  }
}
