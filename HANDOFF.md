# Handoff State
- **Last Updated:** 2026-12-16
- **Base Commit:** `9cf34ac` (`origin/main` — post PR #34 bug-hunt pass)
- **Branch:** `claude/brave-mccarthy-nris15` (session-assigned; restarted from `main` after #34 merged; new Draft PR)
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`); headless Chromium (desktop 1366×800, iPhone 13,
  320×568, 844×390 landscape) with zero page errors.
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Current State
`main` has PR #23–#34. PR #34 (merged) fixed 6 runtime/UI bugs (tap-to-fire pointer leak, FPS load-failure toast,
shortest-arc camera presets, shots ignored during a character swap, aim-mode orbit re-attach, stale melee aim).
This branch is the follow-up pass — the 4 review items from #34 plus 2 more bugs from a wider scan:

1. **Melee during character load:** `StabController` / `SlashController` take an `isInputBlocked` callback
   (= `characterSwitchInFlight`) gating aim, draw, quick-arc and execute; `onCharacterLoadingChanged` drives
   `hud.syncCharacterLoadingUi()` which disables stab/slash execute, draw and top-bar action buttons.
2. **Character switch race:** `setCharacter()` now resolves `boolean` (`false` = ignored, another swap in flight);
   the Inspect HUD shows a "still loading" toast and resets its selector instead of a false success toast.
3. **Teardown:** single idempotent `teardown()` in `main.ts` (FPS → env HUD → HUD → debug API → scene → audio unlock).
   `hud.ts` + `BallisticsSceneManager` + `EnvironmentHud` bind listeners to an `AbortController`; `FpsHud` removes
   explicitly. Fragments re-rendered via `innerHTML` (ammo grid, layer list, trauma monitor) intentionally bind
   without the signal so it never pins discarded nodes.
4. **Studio floor labels** (`StudioPreset.ts`): rotated 180° so `1 m`… read upright from outside the ring.
5. **FPS pointer lock** (`FpsInputManager.ts`): errors after a successful lock are transient (1.2 s drag-look
   cooldown, then re-lock) instead of disabling pointer lock for the whole session.
6. **FPS sway** (`FpsAimController.ts`): `swayAmp` starts at 0 (was 1 rad → ~35° camera lurch on first FPS entry).

## Verification Notes (headless Chromium, SwiftShader)
- Each bug reproduced first, then re-verified (DOM state, scene counters, CDP listener counts, screenshots).
- CDP `getEventListeners` after teardown: 0 app listeners on window/document/canvas/`#hud-root`.
- Randomized UI fuzzer (5 seeds, ~410 actions, desktop + iPhone 13): 0 page/console errors, consistent end state.
- Leak probes (character swaps, shoot/stab/slash + reset, 8 environments) return to baseline (see PR #34).

## Key Integration Invariants
- **`Y = 0` Ground Lock:** environment floors and `FpsMovement` share `Y = 0`; character loader grounds feet at `Y = 0`.
- **Legacy isolation:** prefix rules are case-sensitive and gated; Qingxiao's `SKIN_Up_Skin` / `CLOTH_*` never enter prefix mode.
- **Raycast Safety:** env meshes, FPS viewmodels/laser and `cosmetic` character meshes are non-pickable.
- **Character swap window:** while `characterSwitchInFlight` the render loop is paused and firearm shots are ignored.
- **Orbit camera ownership:** firearm `aim` = detached; `orbit`/stab/slash = attached; FPS re-detaches every frame.
- **Character swap window:** stab/slash input and HUD melee buttons are also blocked; `setCharacter()` returns `false`
  when ignored because another swap is loading.
- **Listener ownership:** anything added to a long-lived target must be removed in its owner's `dispose()`
  (AbortController signal or explicit removal); never bind the signal to nodes that get re-rendered.

## Protected & Do-Not-Break Rules
- Preserve mobile layout/touch controls (Inspect + FPS), Kill-Cam, Stab/Slash modes, `public/models/*.glb`, `vite.config.ts`,
  `tsconfig.json`, `.github/workflows/deploy.yml`, `index.html`, `src/shaders/`, `src/environment/`.

## Known Risks / Next Steps
- Kill-Cam touch tracking keeps a pointer if it is released off-canvas (minor: next tap pauses Auto-Follow once).
- Cantarella height includes headpiece (~1.58 m crown); shared materials across roles (fix in re-export).
- Real-device QA still needed: Esc + quick click pointer re-lock in desktop Chrome/Safari; slow-mo slice + viscoelastic
  on `SUIT_TIGHT_*`; frame-time-capped melee animations look very slow under SwiftShader (~1 fps) — expected.
- Headless tests need the Draco decoder: route `cdn.babylonjs.com` to `node_modules/@babylonjs/core/assets/Draco/`.
- **Next Planned Milestone:** Havok Ragdoll physics prototype in an isolated sandbox module.
