# Handoff State
- **Last Updated:** 2026-12-15
- **Base Commit:** `dc80c03` (`origin/main` — post PR #33 cathedral/shrine environments)
- **Branch:** `claude/brave-mccarthy-nris15` (session-assigned branch name; Draft PR into `main`)
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`); headless Chromium (desktop 1366×800, iPhone 13,
  320×568, 844×390 landscape) with zero page errors.
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Current State
`main` has PR #23–#33 (SlicePlan, viscoelastic plugin, `src/fps/`, `src/environment/` with 8 presets, prefix classifier +
Cantarella). This branch is a **bug-hunt pass** — six small, verified fixes, no features or refactors:

1. `BallisticsSceneManager` canvas pointers: pointer is released even if the simulator mode changed mid-gesture
   (stale entry used to block tap-to-fire; permanently on touch).
2. `CameraModeController.selectCharacter`: failed GLB load no longer leaks an unhandled rejection; failure toast shows.
3. `setCameraPreset`: animated presets lerp along the shortest `alpha` arc (no multi-revolution spins after orbiting).
4. `fireAtScreenPoint` / `fireAlongRay`: return `null` while `characterSwitchInFlight` (no phantom shot on new character).
5. `SlashController.resetSession`: re-attaches the orbit camera only when slash mode is enabled (Reset / character swap
   in firearm aim mode used to re-enable one-finger orbit).
6. `setCharacter`: stab/slash sessions are reset again after the new model replaces the old one (stale aim on the
   outgoing model no longer arms the Stab button).

## Verification Notes (headless Chromium, SwiftShader)
- Each fix reproduced first, then re-verified (DOM state, scene counters and screenshots); see PR body for numbers.
- Leak probes: 2× character round trips, 3× shoot/reset, 2× stab+slash/reset, 2× all 8 environments — scene
  meshes/materials/textures/observers return to baseline (melee adds a one-time +5 mats/+4 tex shared cache).
- All 7 firearms × ammo × 0.05–50 m: no NaN/undefined/Infinity in HUD/report text.

## Key Integration Invariants
- **`Y = 0` Ground Lock:** environment floors and `FpsMovement` share `Y = 0`; character loader grounds feet at `Y = 0`.
- **Legacy isolation:** prefix rules are case-sensitive and gated; Qingxiao's `SKIN_Up_Skin` / `CLOTH_*` never enter prefix mode.
- **Raycast Safety:** env meshes, FPS viewmodels/laser and `cosmetic` character meshes are non-pickable.
- **Character swap window:** while `characterSwitchInFlight` the render loop is paused and firearm shots are ignored.
- **Orbit camera ownership:** firearm `aim` = detached; `orbit`/stab/slash = attached; FPS re-detaches every frame.

## Protected & Do-Not-Break Rules
- Preserve mobile layout/touch controls (Inspect + FPS), Kill-Cam, Stab/Slash modes, `public/models/*.glb`, `vite.config.ts`,
  `tsconfig.json`, `.github/workflows/deploy.yml`, `index.html`, `src/shaders/`, `src/environment/`.

## Known Risks / Next Steps (Needs Human Review)
- **Medium — melee executed during a character load:** stab/slash taps are not blocked while a GLB loads. Aim/preview is
  now cleared after the swap, but a stab *executed* in that window may still leave a vitals/trauma record. Suggested:
  expose `isCharacterSwitchInFlight()` and gate stab/slash pointer + execute paths (or disable melee buttons) during load.
- **Low — Inspect HUD `switchCharacter`:** `setCharacter` silently returns if another switch is in flight; the HUD then
  shows a success toast. Unreachable today (Inspect HUD hidden in FPS) but fragile; consider returning a boolean.
- **Low — page-lifetime listeners:** `BallisticsSceneManager` (window resize, canvas pointers), `hud.ts` (86 adds, 0 removes),
  `EnvironmentHud` never remove listeners. Fine while they live for the whole page; fix before any re-mount/HMR use.
- **Cosmetic:** Studio floor distance labels (`1 m`…) read upside down from the FPS spawn point.
- Cantarella height includes headpiece (~1.58 m crown); shared materials across roles (fix in re-export).
- Real-device QA still needed: slow-mo slice + viscoelastic on `SUIT_TIGHT_*`; frame-time-capped melee animations
  look very slow under SwiftShader (~1 fps) — expected, but confirm on low-end phones.
- Headless tests need the Draco decoder: route `cdn.babylonjs.com` to `node_modules/@babylonjs/core/assets/Draco/`.
- **Next Planned Milestone:** Havok Ragdoll physics prototype in an isolated sandbox module.
