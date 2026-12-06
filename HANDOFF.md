# Handoff State
- **Last Updated:** 2026-12-06
- **Base Commit:** `1ab0b2b` (`origin/main` — post PR #27 docs sync)
- **Branch:** `agent/feat-fps-tactical-arsenal`
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`); headless Chromium smoke test (desktop / iPhone 13 portrait / landscape) with zero page errors.
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Current State
`main` contains PR #23–#27 (SlicePlan + cloth-vs-skin wounds, `src/shaders/` viscoelastic plugin, modular `src/fps/`,
`src/environment/` 4-scene lighting). This branch upgrades `src/fps/` into a full tactical / medical FPS mode:

1. **Data-driven arsenal (`fpsWeaponTable.ts`):** `FPS_ARSENAL` is built from `FIREARM_MENU` + `MELEE` in
   `src/config/weaponsConfig.ts` (10 weapons: G19, M1911, Desert Eagle, M4A1, M24, R870, Flip Knife, KA-BAR, Machete, Katana).
   Per-category fallbacks (`pistol | rifle | sniper | shotgun | knife | longblade`) + small per-id overrides supply
   `fpsGripOffset`, `fpsRotation`, `fpsScale`, `adsOffset`, `adsFov`, `hasSniperScope`, `hasLaserSight`,
   `fireMode ('semi'|'auto'|'bolt'|'pump')`, `rpm`, `cycleTimeS`, recoil, `meleeCapabilities`, `stabReach`, `slashReach`.
   New registry `.glb` weapons appear automatically (hotkeys 1–9, 0; drawer; wheel / Q).
2. **Viewmodels (`FpsViewmodels.ts`):** lazy per-weapon GLB containers (cached, fallback box on failure), swap waits
   for load, ADS sight alignment auto-measured from model bounds, bolt / pump cycle animations, slash vs stab stance poses.
3. **Aiming (`FpsAimController.ts`):** tactical ADS (~45–48°) and M24 scope (17°) with zoom-scaled look sensitivity
   (`fov / baseFov`), scoped breathing sway + Hold Breath (4 s, exhausted recovery), crouch eye height 1.6 ⇄ 1.0 m,
   recoil climb with smooth recovery.
4. **Adapter (`FpsWeaponAdapter.ts`):** still routes ONLY through `fireAlongRay`, `placeAimAtScreenPoint` + `executeStab`,
   `anchorQuickArcFromRay` + `executeSlash`. Semi / full-auto (hold) / bolt (1.1 s, scope dip) / pump cadence; a
   CPU-cost backoff (next shot ≥ 1.5× last `fireAlongRay` cost) protects mobile frame rate during full-auto.
5. **Hitmarker (`fpsHitClassifier.ts`):** ShotReport / StabTraumaReport / SlashTraumaReport → white (soft) /
   amber (bone) / crimson (vital organ, vessel, lung) + Thai organ micro-label from `ORGAN_MEDICAL_DATA`.
6. **Laser (`FpsLaserSight.ts`):** emissive beam muzzle → exact centre-ray hit + glowing dot (non-pickable, no shadows);
   off when scoped or holding melee.
7. **HUD / input:** dynamic reticle (`+` with recoil bloom, `◎` stab, oriented cut-line slash, crimson in reach),
   Mil-Dot scope overlay + rangefinder + breath meter, weapon pill/drawer, 🧰 tools rail (crouch, laser, slow-mo,
   X-Ray, reset, character switcher). Touch: ฟัน / แทง buttons for dual-mode blades, 🎯 เล็ง toggle, 🫁 hold-breath
   (scoped only). Desktop: LMB fire/slash, RMB aim/stab, Shift sprint / hold breath, C L T X, 1–0, wheel.

## Minimal Hooks Outside `src/fps/`
- `BallisticsSceneManager.setPlaybackTimeScale(scale)` (6 lines): same path Kill-Cam uses (ballistics + stab replay).
- FPS reset clicks the Inspect HUD's own `#btn-reset-shots` (falls back to `resetAllShots()`), so report panels stay in sync.
- Character switch uses `sm.setCharacter()` (its `onCharacterChanged` callback syncs the Inspect HUD).

## Key Integration Invariants
- **`Y = 0` Ground Lock:** environment floors and `FpsMovement` share `Y = 0`; crouch only changes eye height.
- **Raycast Safety:** env meshes `isPickable = false`; FPS viewmodel / laser meshes are non-pickable (`metadata.isFpsViewmodel`).
- **Keyboard isolation:** FPS keys are captured on `window` (capture phase) and stopped, so hidden Inspect shortcuts
  (`C` calibration, `Space` aim-mode) never fire in FPS. `R` still reaches the Inspect HUD (reset shortcut).
- **Exit restores** Inspect weapon + ammo always; melee presets only if unused in FPS; slow-mo → 1.0x; aim/crouch reset.
- **Top-right corner** is reserved for the `ฉาก / เวลา` environment button: tools stack as a column in any portrait viewport.

## Protected & Do-Not-Break Rules
- Preserve mobile layout/touch controls (Inspect + FPS), Kill-Cam, Stab/Slash modes, `public/models/*.glb`, `vite.config.ts`,
  `tsconfig.json`, `.github/workflows/deploy.yml`, `index.html`, `src/shaders/`, `src/environment/`.

## Known Risks / Next Steps
- Tactical slow-mo dilates ballistics/stab playback, `scene.animationTimeScale` and FPS viewmodel/fire cadence only;
  live slash replay, blood and organ physics run on their own clocks (not dilated).
- Per-weapon grip / ADS values are category estimates; tune `FPS_WEAPON_OVERRIDES` after real-device QA
  (especially rifle portrait size, M24 bolt pose, katana slash guard).
- Headless tests need the Draco decoder: the CDN is blocked in cloud sessions; route `cdn.babylonjs.com` to
  `node_modules/@babylonjs/core/assets/Draco/` in Playwright.
- **Next Planned Milestone:** Havok Ragdoll physics prototype in an isolated sandbox module.
