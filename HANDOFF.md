# Handoff State
- **Last Updated:** 2026-12-05
- **Base Commit:** `2e58336`
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`; Vite warns about >3 MB chunk)
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Current Focus & Recent Milestone
- Qingxiao character (with omentum GLB) integrated; duplicate-material GLB bug guarded; katana-disappears-on-rotate bug fixed.
- New `organManager.ts` and expanded HUD/CSS; old `character.glb` and `lynae.glb` removed.
- Phase 2: real 3D pistol/katana GLBs replaced legacy procedural weapons.

## Recently Modified Files
- `src/scene/organManager.ts`, `characterLoader.ts`, `BallisticsSceneManager.ts`, `embeddedOrganMapper.ts`, `weaponModelController.ts`
- `src/config/characters.ts`, `src/config/modelsConfig.ts`
- `src/ui/hud.ts`, `src/styles/main.css`
- `public/models/Qingxiao_anatomyV1มี_omentum.glb` (added)

## Protected & Do-Not-Break Rules
- Preserve mobile viewport layout and touch controls.
- Do not modify or delete critical static assets or core deploy configs unless requested.
- Protected: `public/models/*.glb`, `vite.config.ts` (`base: './'`), `tsconfig.json`, `.github/workflows/deploy.yml`, `index.html`.

## Known Issues / Risks
- None recorded yet.

## Immediate Next Step
- Ready for next assigned task on a new `agent/<type>-<slug>` branch.
