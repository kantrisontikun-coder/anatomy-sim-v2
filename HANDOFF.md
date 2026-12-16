# Handoff State
- **Last Updated:** 2026-12-16
- **Base Commit:** `9cf34ac` (`origin/main` — post PR #34 bug-hunt pass)
- **Branch:** `claude/modest-clarke-ykq722` (session-assigned branch name; PR into `main`)
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`). Lint: not configured.
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Current State
`main` has PR #23–#34. This branch replaces the slash cut-depth far-wall clamp with a proper surface-crossing solve
(the "Slash far-wall clamp" item A left open by PR #35):

1. **`src/scene/surfaceCrossings.ts` (new, shared):** `collectSurfaceCrossings` returns EVERY triangle crossing of a
   world line (Babylon `mesh.intersects` + triangle predicate; `multiPickWithRay` keeps only one hit per mesh, so a
   limb and the torso behind it — one mesh — used to report a single surface). `walkContiguousExit` +
   `dedupeExitCrossings` are the ballistics inside-out exit walk factored out; `isExitShellMesh` / `isOuterShellMesh`
   moved here unchanged.
2. **`ballisticsEngine.ts` `solveBodyExit`:** uses the shared walk; same forward/reverse picks and dedupe.
   Seeded before/after sweep (705 shots, 4 characters, front + side) is identical.
3. **`slashEngine.ts` `solveSlashBodySpanCm`:** per arc step, all shell crossings on the cut line from just outside
   the arc point; body meshes walked first (garment texels of mixed meshes = body), clothing shells only when the
   body does not close; outer-layer inner faces / garment faces at the entry ignored; stray second leaves dropped;
   overlay layer stacks (≤ 3 cm, re-entry ≤ 0.7 cm) and far-wall double skins (≤ 1 cm) bridged; a real air gap between
   body parts is never bridged. No closed shell along the line → legacy far-wall clamp (unchanged fallback).

## Verification Notes (headless Chromium, SwiftShader, Draco routed locally)
- Grid of 6 cm vertical katana arcs (900 N, plus 1500 N on Chisa/Zhezhi), front/left/right, all 4 characters, checked
  against an independent ground truth (inside/outside parity of 6 axis rays over all shell crossings).
- Over-cuts (depth > segment thickness + 1 cm), 330 arcs: 145 → 15; outside open-mesh head rows (y ≥ 140 cm:
  single-sided head shells, brain traversed, depths same as before) 134 → 4 (two ≤ 1.7 cm through dress panels glued
  to Zhezhi's back, one hand with touching fingers, one parity artefact). Chisa side legs 22.7 → 6.6 cm (leg 7.2).
- Garment-covered surfaces (arc placed on garment texels, 692 arcs): over-cuts 442 → 29; Zhezhi hips keep full depth
  (14.7–20 cm through a 0.8–1.7 cm dress-panel stack); no arc that was already correct lost depth.
- simulateSlash cost per 22-step arc: Chisa ~500 ms (unchanged, SwiftShader), others +5–13 ms.

## Key Integration Invariants
- **`Y = 0` Ground Lock:** environment floors and `FpsMovement` share `Y = 0`; character loader grounds feet at `Y = 0`.
- **Legacy isolation:** prefix rules are case-sensitive and gated; Qingxiao's `SKIN_Up_Skin` / `CLOTH_*` never enter prefix mode.
- **Raycast Safety:** env meshes, FPS viewmodels/laser and `cosmetic` character meshes are non-pickable.
- **Shell predicates:** `isExitShellMesh` (body + garment shells, no hair/accessories/organs) is shared by the ballistics
  exit and slash span solves — change it in `surfaceCrossings.ts` only.
- **Character swap window:** while `characterSwitchInFlight` the render loop is paused and firearm shots are ignored.
- **Orbit camera ownership:** firearm `aim` = detached; `orbit`/stab/slash = attached; FPS re-detaches every frame.

## Protected & Do-Not-Break Rules
- Preserve mobile layout/touch controls (Inspect + FPS), Kill-Cam, Stab/Slash modes, `public/models/*.glb`, `vite.config.ts`,
  `tsconfig.json`, `.github/workflows/deploy.yml`, `index.html`, `src/shaders/`, `src/environment/`.

## Known Risks / Next Steps (Needs Human Review)
- **Medium — slash arc lands on the inside of the back wall:** `slashController` picks arc points with
  `pickFirstFlesh`, which passes through clothing-only fronts (Qingxiao dress top) and garment texels (Zhezhi dress /
  stockings) and lands on the back wall's inner face. The new solve then (correctly) finds nothing ahead → ~0.1 cm cut
  (before: up to 23 cm cut into the air behind the back). Fix: mirror `StabController.pickGarmentShellEntry` for
  slash arc sampling.
- **Low — open meshes:** lines with no closing shell (single-sided heads, some necks) keep the legacy far-wall clamp.
- **Low — ballistics could use the all-crossings collector** (same one-hit-per-mesh limit on forward/reverse picks);
  needs its own before/after shot review, deliberately not changed here.
- **Medium — melee executed during a character load** (from PR #34): gate stab/slash while `characterSwitchInFlight`.
- **Low — Inspect HUD `switchCharacter`** success toast when `setCharacter` silently returns; **Low — page-lifetime
  listeners** never removed (fine without re-mount/HMR).
- Cantarella height includes headpiece (~1.58 m crown); shared materials across roles (fix in re-export).
- Real-device QA still needed: slow-mo slice + viscoelastic on `SUIT_TIGHT_*`; melee timing on low-end phones.
- Headless tests need the Draco decoder: route `cdn.babylonjs.com` to `node_modules/@babylonjs/core/assets/Draco/`.
- **Next Planned Milestone:** Havok Ragdoll physics prototype in an isolated sandbox module.
