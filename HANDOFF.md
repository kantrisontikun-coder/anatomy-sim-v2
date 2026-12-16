# Handoff State
- **Last Updated:** 2026-12-16
- **Base Commit:** `efadfea` (`origin/main` — post PR #35 realism audit; PR #34 bug-hunt pass merged before it)
- **Branch:** `claude/brave-mccarthy-nris15` (session-assigned; restarted from `main` after #34 merged; Draft PR #36)
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`); headless Chromium (desktop 1366×800, iPhone 13,
  320×568, 844×390 landscape) with zero page errors.
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Current State
`main` has PR #23–#35. PR #34 (merged) fixed 6 runtime/UI bugs (tap-to-fire pointer leak, FPS load-failure toast,
shortest-arc camera presets, shots ignored during a character swap, aim-mode orbit re-attach, stale melee aim).

### PR #35 (merged) — scientific realism audit of ballistics, melee and vitals (7 fixes, no UI/asset changes)
1. Per-projectile energy (`DistanceBallistics.impactEnergyPerProjectileJ`) drives bone-shard spawning and visceral
   cranial/abdominal exit thresholds (each shotgun pellet used to count the whole charge's energy).
2. Shotgun payload drag from sectional density: birdshot k = 0.0085·(3.5/1.15)^⅓ = 0.0123 /m; Foster slug k = 0.0062 /m.
3. Shotgun pattern: constant half-angle `weapon.spreadDeg` from a 9.3 mm shot column (`patternRadiusM`), solved at the
   surface the aim ray hits → camera-zoom independent (was: angle growing with distance, applied from the camera).
4. FPS shots use the measured muzzle → entry distance (`fireAlongRay(..., { measureDistance: true })`).
5. Vitals count every pellet's organ/zone wound (diminishing repeat rule) and keep limb pellets of mixed shotgun hits.
6. Catastrophic CNS hit (`cnsFailureSeverity ≥ 0.85`) reads GCS ≤ 8 / red from t = 0 (was "alert" until 5 min).
7. Cumulative trauma report uses the monitor's blood volume (`TOTAL_BLOOD_VOLUME_ML` = 5,000 mL; was 4,104 mL).

### This branch (PR #36) — follow-up to #34: its 4 review items plus 2 more bugs from a wider scan
1. **Melee during character load:** `StabController` / `SlashController` take an `isInputBlocked` callback
   (= `characterSwitchInFlight`) gating aim, draw, quick-arc and execute; `onCharacterLoadingChanged` drives
   `hud.syncCharacterLoadingUi()` which disables stab/slash execute, draw and top-bar action buttons.
2. **Character switch race:** `setCharacter()` now resolves `boolean` (`false` = ignored, another swap in flight);
   the Inspect HUD shows a "still loading" toast and resets its selector instead of a false success toast.
3. **Teardown:** single idempotent `teardown()` in `main.ts` (FPS → env HUD → HUD → debug API → scene → audio unlock).
   `hud.ts` + `BallisticsSceneManager` + `EnvironmentHud` bind listeners to an `AbortController`; `FpsHud` removes
   explicitly. Fragments re-rendered via `innerHTML` (ammo grid, layer list, trauma monitor) bind without the signal.
4. **Studio floor labels** (`StudioPreset.ts`): rotated 180° so `1 m`… read upright from outside the ring.
5. **FPS pointer lock** (`FpsInputManager.ts`): errors after a successful lock are transient (1.2 s drag-look
   cooldown, then re-lock) instead of disabling pointer lock for the whole session.
6. **FPS sway** (`FpsAimController.ts`): `swayAmp` starts at 0 (was 1 rad → ~35° camera lurch on first FPS entry).

## Verification Notes
- **PR #35:** node sweep of every gun × ammo (18 pairs) × 0.05/1/5/10/25/50 m — E = ½mv² exact, velocity/energy/
  momentum/penetration monotonic in range, no NaN; vitals scenarios (zone, organ, brain, heart, aorta, multi-pellet,
  stab, slash) before/after. Browser: pattern radius on the body matches `patternRadiusM` at camera radius 1.6 m and
  3.5 m (10 m buck 23.6 vs 24.0 cm, R_phys 25.4 cm); stab sweep (9 blades × 120/260/600 N × 4 sites): no depth inversions.
- **PR #36 (headless Chromium, SwiftShader):** each bug reproduced first, then re-verified (DOM state, scene counters,
  CDP listener counts, screenshots); CDP `getEventListeners` after teardown: 0 app listeners on window/document/canvas/
  `#hud-root`; randomized UI fuzzer (5 seeds, ~410 actions, desktop + iPhone 13): 0 errors, consistent end state.
- Leak probes (character swaps, shoot/stab/slash + reset, 8 environments) return to baseline (see PR #34).

## Key Integration Invariants
- **`Y = 0` Ground Lock:** environment floors and `FpsMovement` share `Y = 0`; character loader grounds feet at `Y = 0`.
- **Raycast Safety:** env meshes, FPS viewmodels/laser and `cosmetic` character meshes are non-pickable.
- **Inspect distance is virtual:** the HUD slider sets ballistics range; the orbit camera is only the viewpoint.
  FPS range is physical (measured). Shotgun patterns are always expressed at the aim surface.
- **One blood volume:** `TOTAL_BLOOD_VOLUME_ML` (vitalsSimulator) feeds monitor, organ physics/vitality and the report.
- **Character swap window:** while `characterSwitchInFlight` the render loop is paused, firearm shots are ignored, and
  stab/slash input + HUD melee buttons are blocked; `setCharacter()` returns `false` when ignored for an in-flight swap.
- **Orbit camera ownership:** firearm `aim` = detached; `orbit`/stab/slash = attached; FPS re-detaches every frame.
- **Listener ownership:** anything added to a long-lived target must be removed in its owner's `dispose()`
  (AbortController signal or explicit removal); never bind the signal to nodes that get re-rendered.

## Protected & Do-Not-Break Rules
- Preserve mobile layout/touch controls (Inspect + FPS), Kill-Cam, Stab/Slash modes, `public/models/*.glb`, `vite.config.ts`,
  `tsconfig.json`, `.github/workflows/deploy.yml`, `index.html`, `src/shaders/`, `src/environment/`.

## Known Risks / Next Steps (PR #35 details + reference numbers in its PR body)
- **Slash far-wall clamp (not fixed):** `simulateSlash` clamps depth to the FARTHEST body surface within 55 cm
  (`multiPickWithRay` returns one hit per mesh). It can overshoot from a limb into a body part behind it, but a
  nearest-surface rule regressed on closed-shell garments (Zhezhi thigh 18.3 → 5.5 cm). Needs the ballistics-style
  dual-direction crossing solver (`solveBodyExit`).
- **Tuning (documented, unchanged):** rifle/pistol drag constants ~2× real; gel penetration scale (.45 FMJ < 9 mm FMJ);
  spreadDeg 1.4°/2.17° vs ~0.8°/1.0° cylinder-bore; birdshot pellet 1.15 g (BB-size); frangible +12 % energy;
  linear (pressure-independent) hemorrhage; zone bleed rates assume vessel injury (8 buck pellets in thigh ≈ 666 mL/min);
  5.0 L blood volume vs ~57 kg character; stab skin entry ignores incidence angle; upper-abdomen midline skeleton
  mesh ~0.4 cm under skin stops every blade ≤ 260 N.
- **Resolved in PR #36:** "melee executed during a character load" and "page-lifetime listeners never removed"
  (both carried over from PR #34's review list).
- Kill-Cam touch tracking keeps a pointer if it is released off-canvas (minor: next tap pauses Auto-Follow once).
- Cantarella height includes headpiece (~1.58 m crown); shared materials across roles (fix in re-export).
- Real-device QA still needed: Esc + quick click pointer re-lock in desktop Chrome/Safari; slow-mo slice + viscoelastic
  on `SUIT_TIGHT_*`; frame-time-capped melee animations look very slow under SwiftShader (~1 fps) — expected.
- Headless tests need the Draco decoder: route `cdn.babylonjs.com` to `node_modules/@babylonjs/core/assets/Draco/`.
- **Next Planned Milestone:** Havok Ragdoll physics prototype in an isolated sandbox module.
