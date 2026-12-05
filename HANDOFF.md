# Handoff State
- **Last Updated:** 2026-12-05
- **Base Commit:** `b229309` (origin/main)
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`; Vite warns about >3 MB chunk)
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Current Focus & Recent Milestone
- Unified character mesh classes for every GLB (`src/scene/meshClassifier.ts`):
  - `organ`: auto-detected by `ORG_` / `BONE_` / `Organ_` names (or profile prefix/root) and Z-Anatomy tissue materials.
  - `clothing`: `CLOTH_` / `HAIR_` / `ACC_` names, hair/cloth/accessory materials. Not pickable, never bleeds.
  - `flesh`: `SKIN_` names, skin/face materials. Only flesh (and `mixed`) sets `metadata.isCharacterBody`.
  - `mixed`: meshes baking skin + garment in one atlas (Zhezhi `char_zhezhi_02/07/10/11/12`); hit counts as flesh only if
    the albedo texel at the hit UV is skin-toned (`isFleshHit`, 256² CPU texel cache built once at load).
- Ballistics/slash/stab picks use `multiPickFlesh` / `pickFirstFlesh` → shots through clothing continue to flesh/organs.
- Procedural organs are only built when a GLB has no 3D organ meshes (all 3 current characters use embedded organs).
- X-Ray fades only outer meshes (flesh + clothing); organ/bone materials untouched (opacity from organ layer panel).
- Orifice (mouth/nose) bleeding: same code for every character. Face mesh = face material OR flesh mesh in top 22% of body;
  mouth/nose from 3D incisors / alar cartilage when they fit face proportions; nose sweep clamped to 24–38% of face height.

## Stab Decal Layers (latest)
- `src/scene/stabDecalLayers.ts` owns stab bruise (skin only) + soaked cloth stains (clothing crossed by stab line).
- All stab decal visuals = f(t) via `CommittedStabWound.applyDecalTimeline` (live + replay) × X-Ray shell alpha.
- zOffset: bruise -2 < wound slit -4 < blood stain/trail -6 (opaque blood mats + splatter now -6).
- Never scale CreateDecal meshes; growth = texture UV transform + material alpha.

## Recently Modified Files
- `src/scene/stabDecalLayers.ts` (new), `stabController.ts`, `bladeBuilder.ts`, `woundMaterials.ts`, `bloodSystem.ts`, `bloodMaterialFactory.ts`
- `src/scene/bloodSystem.ts` (stab replay floor pool = f(t), droplets cleared on rewind/scrub)
- `src/scene/meshClassifier.ts` (new), `src/scene/characterLoader.ts`, `src/orificeBleedingEngine.ts`
- `src/scene/BallisticsSceneManager.ts`, `ballisticsEngine.ts`, `slashController.ts`, `slashEngine.ts`, `stabController.ts`, `stabEngine.ts`
- `src/config/characters.ts` (Qingxiao: removed wrong `internalOrganRootName: 'Empty'`; Zhezhi `meshClassOverrides`), `src/types/index.ts`

## Protected & Do-Not-Break Rules
- Preserve mobile viewport layout and touch controls.
- Do not modify or delete critical static assets or core deploy configs unless requested.
- Protected: `public/models/*.glb`, `vite.config.ts` (`base: './'`), `tsconfig.json`, `.github/workflows/deploy.yml`, `index.html`.
- Do not touch `src/config/weaponsConfig.ts` / weapon files for character work.

## Known Issues / Risks
- `Zhezhi_anatomyV1.glb` has no `BONE_Skull` → head shots never register `brain` (orifice still bleeds via airway hits).
- Zhezhi 3D teeth sit at the anime eye line, so its mouth anchor uses face proportions instead of teeth (guarded automatically).
- `mixed` texel test is heuristic: very pale/pink garments may count as skin; white stockings count as cloth.
  Best fix: re-export Zhezhi with skin and garments as separate meshes, then change overrides to `flesh`/`clothing`.
- Qingxiao chest under `UNKNOWN_Up` has no skin mesh → shots there register organ hits only (no skin entry wound).
- Draco decoder loads from `cdn.babylonjs.com` (headless tests must route it to `node_modules/@babylonjs/core/assets/Draco`).
- New weapon GLBs do not fully match the export standard (see previous notes in WORKLOG).

## Immediate Next Step
- Device check: stab through clothing (stain on garment, slit+bruise on skin), X-Ray slider fades decals, scrub t.
- User check on device: X-Ray on each character, shots through clothing, mouth/nose blood after lung/head shots.
- New characters: name meshes `ORG_*`/`BONE_*`/`SKIN_*`/`CLOTH_*`/`HAIR_*`/`ACC_*` and no profile override is needed.
