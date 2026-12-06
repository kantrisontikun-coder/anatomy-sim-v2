# Assets Spec — Character GLBs

> How character `.glb` files must be named and exported so they load with zero per-mesh debugging.
> Loader: `src/scene/characterLoader.ts`; classifier: `src/scene/meshClassifier.ts`; registry:
> `src/config/modelsConfig.ts` + `src/config/characters.ts`.

## 1. Standard Blender Prefix Scheme (v2)
Name every mesh **object** with one of these upper-case prefixes (case-sensitive). `_primitiveN` suffixes added by
the glTF exporter for multi-material meshes are fine; the parent node name is also checked.

| Prefix | Role | Mesh class | Wounds / raycasts | Notes |
| --- | --- | --- | --- | --- |
| `SKIN_*` (`SKIN_BODY_*`, `SKIN_FACE_*`) | `skin` | `flesh` | Pickable, crisp entry/exit wounds, slicing, `ViscoelasticCutPlugin`, skin pallor | Primary wound surface; shadow caster |
| `SUIT_TIGHT_*` | `suit_tight` | `flesh` | Same as skin: crisp wounds, slicing, viscoelastic; **never** loose-cloth soak | Archetype `tight_bodysuit` |
| `CLOTH_LOOSE_*` | `cloth_loose` | `clothing` | Not pickable: wound rays pass through and land on the `SKIN_*` / `SUIT_TIGHT_*` beneath; only the restrained opaque-garment stain pass sees it | Skirts, trains, bows |
| `OUTLINE_*` | `outline` | `cosmetic` | `isPickable = false`; excluded from decals, slicing decals, hit tests, blood flow | Inverted-hull shells stay rendered |
| `HAIR_*`, `EYE_*`, `FACE_DETAIL_*`, `ACC_*` | `hair` / `eye` / `face_detail` / `accessory` | `cosmetic` | `isPickable = false`; never decaled | Rendered + shadow casting |
| `ORG_*`, `BONE_*` | `organ` / `bone` | `organ` | Internal anatomy: X-Ray, anatomical hit zones, `clipPlane` cross-sections | Mapped by `embeddedOrganMapper.ts` (Z-Anatomy names) |

**Prefix mode** turns on when the profile sets `archetype` (e.g. `'tight_bodysuit'`) **or** the GLB contains any v2-only
prefix (`SKIN_BODY_`, `SKIN_FACE_`, `SUIT_TIGHT_`, `CLOTH_LOOSE_`, `OUTLINE_`, `EYE_`, `FACE_DETAIL_`). In prefix mode:
- Outer meshes are classified by prefix **before** legacy per-character tables (`surfaceTypes`, `classifyMeshLayer`).
- Layers are keyed by **mesh name** (prefix GLBs often share one material across skin, suit and cloth).
- Height + grounding are measured on `SKIN_*` + `SUIT_TIGHT_*` only (hair, loose cloth, outlines never drive scale).
- `meshClassOverrides[meshName]` still wins over the prefix when set.

Legacy GLBs (Chisa `Object_*`, Qingxiao `SKIN_Up_Skin` / `CLOTH_*`, Zhezhi `char_zhezhi_*`) never enter prefix mode;
their classification is unchanged (verified mesh-by-mesh against `main`).

## 2. Export Checklist
- One root; internal `ORG_*` / `BONE_*` may live in the same scene — the whole root is scaled uniformly, so they stay aligned.
- Character faces glTF **+Z** (Babylon front camera); feet at the lowest skin vertex (loader grounds them at `Y = 0`).
- Any export scale is fine: set `normalize.targetHeight` in the profile; the loader rescales the root.
- No skins/animations needed for static anatomy; Draco compression supported.
- Put the file in `public/models/` and reference it as `./models/<file>.glb` (resolved via `import.meta.env.BASE_URL`).

## 3. Onboarding a New Character
1. Add an entry to `MODELS_CONFIG` (`src/config/modelsConfig.ts`) and the `ModelId` / `CharacterId` unions.
2. Add a profile in `CHARACTER_PROFILES` with `archetype`, `normalize.targetHeight`, `hasEmbeddedOrgans`, empty
   `surfaceTypes` and optional `toggleableLayers` keyed by mesh name. Inspect HUD + FPS switcher pick it up automatically.

## 4. Registered Characters
| Id | File | Scheme | Target height | Notes |
| --- | --- | --- | --- | --- |
| `chisa` | `Chisa_Anatomy_v01.glb` | legacy `Object_*` + `Organ_*` | 1.623 m | Per-mesh tables |
| `qingxiao` | `Qingxiao_anatomy_v02.glb` | legacy `SKIN_`/`CLOTH_`/`HAIR_`/`ACC_` + `ORG_`/`BONE_` | 1.623 m | Material-keyed layers |
| `zhezhi` | `Zhezhi_anatomyV1.glb` | legacy `char_zhezhi_*` | 1.623 m | `meshClassOverrides` |
| `cantarella` | `cantarella_anatomyV1.glb` | **v2 prefix**, archetype `tight_bodysuit` | 1.68 m | See below |

### Cantarella (`cantarella_anatomyV1.glb`, ~19 MB, Draco)
- Exported ~3.91 m tall (Sketchfab/FBX root, scale 0.0019); uniform root scale ≈ 0.429 → 1.68 m, feet at `Y = 0`.
  The 1.68 m includes the headpiece baked into `SKIN_BODY_01`; face/crown top sits ≈ 1.58 m, hair top ≈ 1.64 m.
- Skin: `SKIN_BODY_01` (upper torso/arms + headpiece), `SKIN_BODY_02` (chest), `SKIN_BODY_03` (lower torso/legs/heels), `SKIN_FACE_01`.
- Tight bodysuit: `SUIT_TIGHT_01` (sleeves/bodice), `SUIT_TIGHT_02` (waist/pelvis).
- Loose cloth: `CLOTH_LOOSE_04` (outer skirt/train), `CLOTH_LOOSE_05` (hip bow) — toggleable layers.
- Cosmetic: `HAIR_01`, `HAIR_02` (toggleable), `EYE_01..07`, `FACE_DETAIL_01..04`, `OUTLINE_01..03`.
- Anatomy: 35 `ORG_*` + 43 `BONE_*` (same Z-Anatomy set as Qingxiao).
- Shared materials: `SUIT_TIGHT_02` ↔ `CLOTH_LOOSE_04`, `SKIN_BODY_01` ↔ `SUIT_TIGHT_01`, `SKIN_BODY_03` ↔ `CLOTH_LOOSE_05`,
  `SKIN_FACE_01` ↔ some `EYE_*` / `FACE_DETAIL_04`. Per-material effects (pallor tint, viscoelastic shader, X-Ray alpha)
  therefore also reach the partner mesh; give each role its own material in a future re-export to isolate them.
