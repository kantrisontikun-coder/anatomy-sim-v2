# Handoff State
- **Last Updated:** 2026-12-23
- **Base Commit:** `4c1090d` (`origin/main` — PR #40 blood/fluid VFX merged)
- **Branch:** `claude/laughing-allen-6uh5l7` (session-assigned; cleanup rounds 0–1)
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`). Lint: not configured.
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Current State
`main` has PR #23–#40. PR #34: 6 runtime/UI bug fixes. PR #35: scientific realism audit (per-projectile energy, shotgun
drag/pattern, FPS measured range, per-pellet vitals, CNS GCS from t = 0, one blood volume `TOTAL_BLOOD_VOLUME_ML`).
PR #36: melee blocked during character load, `setCharacter()` → `boolean`, idempotent `teardown()` + AbortController
listeners, upright Studio floor labels, transient FPS pointer-lock errors, FPS sway starts at 0.

### This branch — behavior-preserving cleanup, rounds 0–1 (plan: `docs/superpowers/plans/2026-12-23-safe-code-cleanup.md`)
- **`scripts/behavior-snapshot.cjs` (new):** headless before/after check (virtual clock, seeded random; canvas, DOM, layout,
  report hashes). 9 scenarios; Playwright is not a project dependency. Audio and CSS transitions are not covered.
- **Removed (−3,300 lines, no behavior change):** `scene/studioEnvironment.ts`, unused texture generators, uncalled
  getters/setters, unused CSS, and the V1 melee visceral props (disabled since `5ecbfb8`; restore from git if needed).
- **Left in place:** `visceralPhysicsEngine.ts` still has playback branches and materials for verlet chains, arterial arcs
  and torso bisection that nothing creates any more (`tsc` cannot see this; removing them is a separate step).

### PR #37 (merged) — slash cut depth via surface-crossing solve (PR #35 open item "slash far-wall clamp")
1. **`src/scene/surfaceCrossings.ts` (new, shared):** `collectSurfaceCrossings` returns EVERY triangle crossing of a
   world line (`mesh.intersects` + triangle predicate; `multiPickWithRay` keeps one hit per mesh). `walkContiguousExit`
   + `dedupeExitCrossings` = the ballistics inside-out exit walk; `isExitShellMesh` / `isOuterShellMesh` moved here.
2. **`ballisticsEngine.ts` `solveBodyExit`:** uses the shared walk; seeded before/after sweep (705 shots) identical.
3. **`slashEngine.ts` `solveSlashBodySpanCm`:** all shell crossings on the cut line from just outside the arc point;
   body meshes first (garment texels of mixed meshes = body), clothing shells only when the body does not close;
   outer-layer inner faces / garment faces at the entry and stray second leaves ignored; overlay stacks (≤ 3 cm,
   re-entry ≤ 0.7 cm) and far-wall double skins (≤ 1 cm) bridged; real air gaps never bridged. No closing shell →
   legacy far-wall clamp.

## Verification Notes
- **PR #35:** node sweep of every gun × ammo × 0.05–50 m (E = ½mv² exact, monotonic, no NaN); vitals scenarios;
  shotgun pattern radius camera-independent; stab sweep without depth inversions.
- **PR #36:** each bug reproduced then re-verified; CDP listener audit after teardown = 0 app listeners; 5-seed UI fuzz
  (desktop + iPhone 13) with 0 errors.
- **PR #37 (headless Chromium, SwiftShader, Draco routed locally):** 6 cm katana arcs (900 N + 1500 N), front/left/
  right, 4 characters, vs an independent parity ground truth. Over-cuts > 1 cm: 145 → 15 of 330 arcs (134 → 4 outside
  open-mesh head rows; rest ≤ 1.7 cm through Zhezhi back panels, touching fingers, 1 artefact); garment-texel arcs
  442 → 29 of 692; Chisa side legs 22.7 → 6.6 cm (leg 7.2); Zhezhi hips keep full depth (14.7–20 cm).
  simulateSlash per 22-step arc: Chisa ~500 ms (unchanged), others +5–13 ms.

## Key Integration Invariants
- **`Y = 0` Ground Lock:** environment floors and `FpsMovement` share `Y = 0`; character loader grounds feet at `Y = 0`.
- **Raycast Safety:** env meshes, FPS viewmodels/laser and `cosmetic` character meshes are non-pickable.
- **Shell predicates:** `isExitShellMesh` (body + garment shells, no hair/accessories/organs) is shared by the ballistics
  exit and slash span solves — change it in `surfaceCrossings.ts` only.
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

## Known Risks / Next Steps (Needs Human Review)
- **Medium — slash arc lands on the inside of the back wall:** `slashController` picks arc points with
  `pickFirstFlesh`, which passes through clothing-only fronts (Qingxiao dress top) and garment texels (Zhezhi dress /
  stockings) and lands on the back wall's inner face → ~0.1 cm cut (before #37: up to 23 cm into the air behind the
  back). Fix: mirror `StabController.pickGarmentShellEntry` for slash arc sampling.
- **Low — open meshes:** lines with no closing shell (single-sided heads, some necks) keep the legacy far-wall clamp.
- **Low — ballistics could use the all-crossings collector** (same one-hit-per-mesh limit on forward/reverse picks);
  needs its own before/after shot review.
- **Tuning (documented in PR #35, unchanged):** rifle/pistol drag ~2× real; gel penetration scale (.45 FMJ < 9 mm FMJ);
  spreadDeg 1.4°/2.17° vs ~0.8°/1.0°; birdshot pellet 1.15 g; frangible +12 % energy; linear hemorrhage; zone bleed
  rates assume vessel injury; 5.0 L blood volume vs ~57 kg character; stab skin entry ignores incidence angle;
  upper-abdomen midline skeleton mesh ~0.4 cm under skin stops every blade ≤ 260 N.
- Kill-Cam touch tracking keeps a pointer if it is released off-canvas (minor: next tap pauses Auto-Follow once).
- Cantarella height includes headpiece (~1.58 m crown); shared materials across roles (fix in re-export).
- Real-device QA still needed: Esc + quick click pointer re-lock in desktop Chrome/Safari; slow-mo slice + viscoelastic
  on `SUIT_TIGHT_*`; frame-time-capped melee animations look very slow under SwiftShader (~1 fps) — expected.
- Headless tests need the Draco decoder: route `cdn.babylonjs.com` to `node_modules/@babylonjs/core/assets/Draco/`.
- **Next:** cleanup round 2 (shared helpers) and round 3 (core logic/UI, one file at a time) after this PR is merged.
- **Low — lighting depends on load order:** the character is lit in one of two ways depending on which GLB finishes loading
  first (seen on `4c1090d` too).
- **Next Planned Milestone:** Havok Ragdoll physics prototype in an isolated sandbox module.
