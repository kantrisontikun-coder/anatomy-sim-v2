# Handoff State
- **Last Updated:** 2026-12-06
- **Base Commit:** `cd39a08` (`origin/main` — post PR #24, #26, #25 merges)
- **Branch:** `docs/sync-worklog-handoff`
- **Build Status:** Passing on `main` (`npx tsc --noEmit` + `npm run build` verified on PR #25 merge commit `63b570c`)
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Current State (Post Parallel Feature Merges)
Three isolated feature modules were merged cleanly into `main` on top of PR #23 (`SlicePlan` + cloth-vs-skin wounds):
1. **GPU Viscoelastic Skin Shader (`src/shaders/`, PR #24 — `150c6e1`):**
   - `src/shaders/ViscoelasticCutPlugin.ts`: isolated GPU vertex-shader skin indentation plugin wired in `BallisticsSceneManager.ts` via `SliceFrameState`.
2. **Modular FPS Combat Mode (`src/fps/`, PR #26 — `78d9ddc`):**
   - `CameraModeController.ts`, `FpsInputManager.ts`, `FpsMovement.ts`, `FpsViewmodels.ts`, `FpsWeaponAdapter.ts`, `FpsHud.ts`, `fps.css`, `fpsConfig.ts`, `index.ts`.
   - Exclusive INSPECT/FPS camera state machine, portrait/landscape touch + desktop WASD/PointerLock, depth-cleared viewmodels, `BallisticsSceneManager.fireAlongRay`, `SlashController.anchorQuickArcFromRay`, wired via `initFpsMode()` in `src/main.ts`.
3. **Cinematic 4-Environment & 0–24h Lighting (`src/environment/`, PR #25 — `cd39a08`):**
   - `EnvironmentManager.ts`, `SkyAndIblSystem.ts`, `ProceduralTextures.ts`, `EnvironmentHud.ts`, `types.ts`, `index.ts`, plus `presets/` (`StudioPreset`, `BeachPreset`, `BambooPreset`, `NeonCityPreset`).
   - Procedural Canvas2D PBR surfaces, 0–24h GLSL sky dome, throttled `REFRESHRATE_RENDER_ONCE` IBL probe + analytic `SphericalPolynomial` irradiance, PCF `ShadowGenerator` (`2048`/`1024`), ACES `DefaultRenderingPipeline` + selective bloom, 65% X-Ray backdrop dimming, and self-mounted Thai `EnvironmentHud` drawer.

## Key Integration Invariants
- **`Y = 0` Ground Lock:** All 4 environment floors (`src/environment/presets/*`) and `FpsMovement` walk plane share `Y = 0`.
- **Camera / Post-Processing Sync:** `EnvironmentManager`'s `DefaultRenderingPipeline` listens to `scene.onNewCameraAddedObservable` and `onActiveCameraChanged`, so `fpsCamera` receives ACES tone mapping + bloom automatically.
- **Raycast Safety:** Every mesh under `envRootNode` enforces `isPickable = false` so firearm (`fireAlongRay`), stab, and slash raycasts never hit scenery.
- **Quality & X-Ray Sync:** `EnvironmentHud` quality toggle syncs bidirectionally with `setGraphicsQuality('high' | 'smooth')`; `setXRayMode` drives 65% backdrop dimming and suppresses bloom so internal organs stay crisp.

## Protected & Do-Not-Break Rules
- Preserve mobile layout/touch controls (Inspect + FPS), Kill-Cam, Stab/Slash modes, `public/models/*.glb`, `vite.config.ts`, `tsconfig.json`, `.github/workflows/deploy.yml`, `index.html`.
- Keep new subsystems cleanly modularized (`src/shaders/`, `src/fps/`, `src/environment/`).

## Known Risks / Next Milestone
- Recent parallel PRs (#23–#26) were verified via `tsc` + `vite build`; live mobile/desktop browser QA pass recommended across Inspect + FPS + all 4 environments + X-Ray + slash/stab/firearm.
- **Next Planned Milestone:** Havok Ragdoll physics prototype in an isolated sandbox module (keeping existing standing/sever/replay pipelines untouched until validated).
