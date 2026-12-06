# Handoff State
- **Last Updated:** 2026-12-06
- **Base Commit:** `28ad48a` (`origin/main` — post PR #29 Qingxiao lit-PBR fix)
- **Branch:** `claude/lucid-franklin-f321rl` (session-assigned branch name)
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`); headless Chromium checks (desktop + iPhone 13) with zero page errors.
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Current State
`main` has PR #23–#29 (SlicePlan + cloth-vs-skin wounds, viscoelastic plugin, `src/fps/` tactical FPS,
`src/environment/` lighting, Qingxiao lit-PBR fix). This branch adds a reusable **prefix auto-classifier + archetype
system** and onboards **Cantarella**:

1. **Prefix classifier (`src/scene/meshClassifier.ts`):** `classifyByStandardPrefix(mesh)` → `PrefixRole`
   (`skin | suit_tight | cloth_loose | outline | hair | eye | face_detail | accessory | organ | bone`), upper-case only.
   `usesStandardPrefixScheme()` = `profile.archetype` set OR any v2-only prefix (`SKIN_BODY_`, `SKIN_FACE_`, `SUIT_TIGHT_`,
   `CLOTH_LOOSE_`, `OUTLINE_`, `EYE_`, `FACE_DETAIL_`). `prefixLayerClass()` maps role → class / category / surface / Thai label.
2. **Loader (`src/scene/characterLoader.ts`):** in prefix mode, outer meshes skip the legacy `classifyMeshLayer` tables,
   layers are keyed by mesh name, `metadata.prefixRole` is stored, and height/grounding use `SKIN_*` + `SUIT_TIGHT_*` only.
   - `SKIN_*` / `SUIT_TIGHT_*` → `flesh` + `skin` surface → `bodyHitMeshes`, skin materials, `ViscoelasticCutPlugin`, slicing.
   - `CLOTH_LOOSE_*` → `clothing` (non-pickable; wound rays land on skin/suit beneath).
   - New `MeshClass` `cosmetic` (outline, hair, eye, face detail, accessory): rendered + shadow casting, never pickable,
     and every shell/decal/blood-flow predicate already rejects it (they whitelist `clothing | mixed | flesh`).
   - `ORG_*` / `BONE_*` → existing organ path (X-Ray, `embeddedOrganMapper`, `clipPlane` cross-sections).
3. **Cantarella:** `MODELS_CONFIG` + `CHARACTER_PROFILES.cantarella` (`archetype: 'tight_bodysuit'`, `targetHeight: 1.68`,
   `rotateYRad: 0`, embedded organs, toggles `CLOTH_LOOSE_04`, `CLOTH_LOOSE_05`, `HAIR_02`). Appears in Inspect HUD + FPS switcher.
4. **Docs:** new `ASSETS_SPEC.md` (prefix standard, export checklist, onboarding steps, character inventory).

## Verification Notes (headless Chromium, SwiftShader)
- Legacy characters (Chisa, Qingxiao, Zhezhi): every outer mesh's metadata + `isPickable` + `isVisible` identical to `main`.
- Cantarella: root scale 0.429, `SKIN_BODY_03` min Y = 0.000, faces +Z like the others, X-Ray organs/bones inside the body.
- Cantarella mesh classes: flesh 6, clothing 2, cosmetic 16, organ 198 primitives; 5 viscoelastic materials attached.
- Pistol shot through `CLOTH_LOOSE_04` → `fw_entry` / `fw_exit` decals parented to `SKIN_BODY_03`; direct shot → decals on
  `SUIT_TIGHT_02`; shot on hair only → no hit, zero decals on `HAIR_*` / `OUTLINE_*` / `EYE_*`.
- iPhone 13: menu character grid is 2×2 with 4 entries, no horizontal overflow.

## Key Integration Invariants
- **`Y = 0` Ground Lock:** environment floors and `FpsMovement` share `Y = 0`; character loader grounds feet at `Y = 0`.
- **Legacy isolation:** prefix rules are case-sensitive and gated; Qingxiao's `SKIN_Up_Skin` / `CLOTH_*` never enter prefix mode.
- **Raycast Safety:** env meshes, FPS viewmodels/laser and `cosmetic` character meshes are non-pickable.

## Protected & Do-Not-Break Rules
- Preserve mobile layout/touch controls (Inspect + FPS), Kill-Cam, Stab/Slash modes, `public/models/*.glb`, `vite.config.ts`,
  `tsconfig.json`, `.github/workflows/deploy.yml`, `index.html`, `src/shaders/`, `src/environment/`.

## Known Risks / Next Steps
- Cantarella's 1.68 m includes the headpiece baked into `SKIN_BODY_01`; anatomical crown ≈ 1.58 m. Tune
  `normalize.targetHeight` (e.g. ~1.78 for a 1.68 m crown) if anatomical scale matters more than overall height.
- Cantarella shares materials across roles (`SUIT_TIGHT_02` ↔ `CLOTH_LOOSE_04`, `SKIN_BODY_01` ↔ `SUIT_TIGHT_01`,
  `SKIN_BODY_03` ↔ `CLOTH_LOOSE_05`, `SKIN_FACE_01` ↔ eyes): pallor tint / viscoelastic shader / X-Ray alpha reach the
  partner mesh. Fix in a re-export (one material per role) rather than cloning textures at runtime.
- Loose-cloth stains on `CLOTH_LOOSE_*` follow the existing opaque-garment soak rules (none observed in the probe shots).
- Real-device QA still needed: slow-mo slice + viscoelastic on `SUIT_TIGHT_*`, FPS walk-up scale vs other characters.
- Headless tests need the Draco decoder: route `cdn.babylonjs.com` to `node_modules/@babylonjs/core/assets/Draco/`.
- **Next Planned Milestone:** Havok Ragdoll physics prototype in an isolated sandbox module.
