# Handoff State
- **Last Updated:** 2026-12-06
- **Base Commit:** `cfc875e` (origin/main)
- **Branch:** `fix/wound-layer-and-biomech-slice`
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`; Vite warns about >3 MB babylon chunk)
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Latest Work: Cloth-vs-Skin Wounds, Deterministic Biomechanical `SlicePlan`, 3D Cross-Section
### Files Added / Changed
- `src/scene/meshClassifier.ts` & `src/scene/characterLoader.ts`: RGBA mixed-mesh texels + `prepareClothingAlphaTexels`
  (256² alpha map) + `sampleMeshHitAlpha` / `isOpaqueGarmentHit` so transparent/sheer clothing pixels pass through.
- `src/scene/ballisticsEngine.ts` & `src/firearmExitWoundVisuals.ts`: Pass-through multi-pick (`skinEntryHits` +
  `resolveSkinSurface`) always projects crisp skin wounds onto the underlying body mesh (`Object_557`/`Object_559`),
  skips sheer cloth pixels (`alpha < 0.5`), and tightens opaque clothing overlays over bare skin to localized `3.4–5.2 cm` stains.
- `src/scene/slicePlan.ts` (new): Immutable `SlicePlan` (expanded-AABB outside wind-up, entry/exit depths, `t_aorta` &
  `t_spine`, 96-sample tissue resistance LUT with ~52% cortical bone slowdown, `v_slide = g - dot(g,n)*n`, 64-sample
  Phase 4 lubricated-slide + gravity-tip pose LUT) + pure zero-alloc `evaluateSliceAt` + read-only `SliceFrameState` PR 2 hook.
- `src/scene/slashController.ts`, `src/scene/meleeReplayTypes.ts`, `src/scene/BallisticsSceneManager.ts`:
  Pure `applySliceAt(t, slicePlan)` drives BOTH live playback and slow-mo/pause/backward scrubbing across all 4 phases:
  `0.00–0.22` outside wind-up (zero clipping), `0.22–0.38` draw-cut + progressive crimson slit + cast-off spray (body intact),
  `0.38–0.74` layered cleave (`t_spine` slowdown + micro-vibration, strict `t_aorta` jet, upper torso locked intact until
  `t_exit = 0.74`), `0.74–1.00` inertial lag (`0.74–0.78`) + blood-lubricated cut-plane slide + deterministic gravity tip/rest.
- `src/dismembermentEngine.ts` & `src/scene/bloodSystem.ts`: Replaced flat cut disc with 3D recessed bump-mapped wet
  dark-crimson muscular/fat cavity wall (recessed 4–26 mm behind cut plane so `clipPlane`-sliced organs sit cleanly exposed)
  + merged glossy blood-coated major vessel stumps (aorta/IVC, carotids, limb arteries) on BOTH halves + `recordSliceAortaJet`
  & `syncSliceBleedAt` gating `t_aorta` jet and dual-side post-exit emitters. `bindDeterministicSlicePlan` locks Phase 4 pose.

## PR 2 Ready Hook
- `SlashController.getSliceFrameState(): Readonly<SliceFrameState>` and `SlashControllerCallbacks.onSliceFrameState`
  emit zero-allocation `isActive`, `t`, `s`, `phase`, `bladeEdgeWorld`, `bladeTravelDir`, `bladeTangentDir`,
  `cutPlanePoint`, `cutPlaneNormal`, `hasClearedExit`, `isCrossingSpine`, `hasCrossedAorta`, `microVibrationOffset`.

## Protected & Do-Not-Break Rules
- Preserve mobile layout/touch controls, Kill-Cam, Stab/Slash modes, `public/models/*.glb`, `vite.config.ts`,
  `tsconfig.json`, `.github/workflows/deploy.yml`, `index.html`.
- FPS controls, Havok Ragdoll, and GPU vertex-shader skin indentation are untouched (deferred to PR 2).

## Known Risks / Immediate Next Step
- Not browser-verified (`tsc` + `vite build` only).
- Next PR (PR 2): subscribe GPU vertex-shader skin indentation plugin to `SliceFrameState`.
