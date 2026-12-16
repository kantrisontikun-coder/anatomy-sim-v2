# Handoff State
- **Last Updated:** 2026-12-16
- **Base Commit:** `9cf34ac` (`origin/main` — post PR #34 bug-hunt pass)
- **Branch:** `claude/pensive-gauss-2i1r7z` (session-assigned branch name; Draft PR into `main`)
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`); headless Chromium (SwiftShader) shot/stab/slash
  sweeps with zero page errors.
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Current State
This branch is a **scientific realism audit** of ballistics, melee and vitals. Seven atomic fixes, no UI/asset changes:

1. Per-projectile energy (`DistanceBallistics.impactEnergyPerProjectileJ`) drives bone-shard spawning and visceral
   cranial/abdominal exit thresholds (each shotgun pellet used to count the whole charge's energy).
2. Shotgun payload drag from sectional density: birdshot k = 0.0085·(3.5/1.15)^⅓ = 0.0123 /m; Foster slug k = 0.0062 /m.
3. Shotgun pattern: constant half-angle `weapon.spreadDeg` from a 9.3 mm shot column (`patternRadiusM`), solved at the
   surface the aim ray hits → camera-zoom independent (was: angle growing with distance, applied from the camera).
4. FPS shots use the measured muzzle → entry distance (`fireAlongRay(..., { measureDistance: true })`).
5. Vitals count every pellet's organ/zone wound (diminishing repeat rule) and keep limb pellets of mixed shotgun hits.
6. Catastrophic CNS hit (`cnsFailureSeverity ≥ 0.85`) reads GCS ≤ 8 / red from t = 0 (was "alert" until 5 min).
7. Cumulative trauma report uses the monitor's blood volume (`TOTAL_BLOOD_VOLUME_ML` = 5,000 mL; was 4,104 mL).

## Verification Notes
- Node sweep: every gun × ammo (18 pairs) × 0.05/1/5/10/25/50 m — E = ½mv² exact, velocity/energy/momentum/penetration
  monotonic in range, no NaN. Vitals scenarios (zone, organ, brain, heart, aorta, multi-pellet, stab, slash) before/after.
- Browser: pattern radius on the body matches `patternRadiusM` at camera radius 1.6 m and 3.5 m (10 m buck 23.6 vs
  24.0 cm, R_phys 25.4 cm). Stab sweep (9 blades × 120/260/600 N × 4 sites): no depth inversions.

## Key Integration Invariants
- **`Y = 0` Ground Lock:** environment floors and `FpsMovement` share `Y = 0`; character loader grounds feet at `Y = 0`.
- **Raycast Safety:** env meshes, FPS viewmodels/laser and `cosmetic` character meshes are non-pickable.
- **Inspect distance is virtual:** the HUD slider sets ballistics range; the orbit camera is only the viewpoint.
  FPS range is physical (measured). Shotgun patterns are always expressed at the aim surface.
- **One blood volume:** `TOTAL_BLOOD_VOLUME_ML` (vitalsSimulator) feeds monitor, organ physics/vitality and the report.
- **Character swap window:** while `characterSwitchInFlight` the render loop is paused and firearm shots are ignored.

## Protected & Do-Not-Break Rules
- Preserve mobile layout/touch controls (Inspect + FPS), Kill-Cam, Stab/Slash modes, `public/models/*.glb`, `vite.config.ts`,
  `tsconfig.json`, `.github/workflows/deploy.yml`, `index.html`, `src/shaders/`, `src/environment/`.

## Known Risks / Needs Human Decision (details + reference numbers in the PR body)
- **Slash far-wall clamp (not fixed):** `simulateSlash` clamps depth to the FARTHEST body surface within 55 cm
  (`multiPickWithRay` returns one hit per mesh). It can overshoot from a limb into a body part behind it, but a
  nearest-surface rule regressed on closed-shell garments (Zhezhi thigh 18.3 → 5.5 cm). Needs the ballistics-style
  dual-direction crossing solver (`solveBodyExit`).
- **Tuning (documented, unchanged):** rifle/pistol drag constants ~2× real; gel penetration scale (.45 FMJ < 9 mm FMJ);
  spreadDeg 1.4°/2.17° vs ~0.8°/1.0° cylinder-bore; birdshot pellet 1.15 g (BB-size); frangible +12 % energy;
  linear (pressure-independent) hemorrhage; zone bleed rates assume vessel injury (8 buck pellets in thigh ≈ 666 mL/min);
  5.0 L blood volume vs ~57 kg character; stab skin entry ignores incidence angle; upper-abdomen midline skeleton
  mesh ~0.4 cm under skin stops every blade ≤ 260 N.
- **Medium — melee executed during a character load** (from PR #34) still open.
- **Low — page-lifetime listeners** (`BallisticsSceneManager`, `hud.ts`, `EnvironmentHud`) never removed.
- Headless tests need the Draco decoder: route `cdn.babylonjs.com` to `node_modules/@babylonjs/core/assets/Draco/`.
- **Next Planned Milestone:** Havok Ragdoll physics prototype in an isolated sandbox module.
