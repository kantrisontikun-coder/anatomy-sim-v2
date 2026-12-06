# Handoff State
- **Last Updated:** 2026-12-06
- **Base Commit:** `d3adcc5` (origin/main)
- **Branch:** `fix/pre-fps-stabilization`
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`; Vite warns about >3 MB babylon chunk)
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Latest Work: Pre-FPS Stabilization (decals, slice cap/bleed, deterministic sever rewind)
### Files Added / Changed
- `src/scene/decalWorldSize.ts` (new): `isValidBodyHitMesh` (enabled/visible `isCharacterBody`, never hair,
  accessories, user-hidden, blood/decal/cut-cap visuals), shared `LOOSE_ACCESSORY_NAME_RE`, and world-space decal
  footprint measurement + `normalizeDecalScaleFactor` (one re-projection when footprint is off by >18% / <62%).
- `src/firearmExitWoundVisuals.ts`: `skinPredicate` -> `isValidBodyHitMesh`; `resolveSkinMesh` picks the body surface
  ON the wound point (<= 1.5 cm) instead of the first layer hit; `projectDecal` normalizes footprint in world space.
- `src/scene/ballisticsEngine.ts`: bullet entry `bodyPredicate` -> `isValidBodyHitMesh`; garment-shell entry excludes
  loose accessories; `projectClothSoak` world-space footprint normalization.
- `src/dismembermentEngine.ts`: real wet cut caps (`buildCutCapMesh`, shared PBR: vertex-color deep crimson
  gradient, roughness 0.2 + clear coat, zero emissive/ambient). Torso/neck caps have a translucent core so clipped
  organs stay readable through a dark blood film; limb caps are opaque. Per-sever `SeverReplayRecord`, recorded
  rigid-body pose track, `applySeverReplayProgress(severId, t, cutThreshold)` / `endSeverReplay(severId)`.
  Superseded standing split meshes are now `setEnabled(false)` (retired), disposed only in `reset()`.
- `src/scene/bloodSystem.ts`: `recordSeveredPartBleed` (role `severed_upper`, emitter = falling cut cap, decays to 0
  over 9 s, counted in the 6-system pool) + `setWoundParticlesReplayMuted`.
- `src/scene/slashController.ts` / `meleeReplayTypes.ts`: snapshot `severId`; `SEVER_CUT_PROGRESS = 0.45` ->
  replay `SEVER_REPLAY_CUT_T = 0.475`; replay drives sever state & mutes stump/upper bleed before the threshold.

## Sever Rewind Invariants
- Pure f(t): `t < 0.475` -> intact body (new standing splits/caps/severed piece disabled, originals + retired splits
  + hidden organs + organ clip planes restored); `t >= 0.475` -> severed, piece pose = Lerp/Slerp of recorded track
  at `(t - thr)/(1 - thr) * recordedDuration`. Hard switch, no crossfade.
- First scrub of a still-falling piece fast-forwards physics (1/60 s steps, max 10 s) to complete the track.
- Physics `update()` skips parts whose record is in replay; `endSeverReplay` restores final pose (t = 1).
- Original GLB meshes still hidden via `isVisible` (existing mechanism), never disposed.

## Protected & Do-Not-Break Rules
- Preserve mobile layout/touch controls, Kill-Cam, Stab/Slash modes, PR2/PR3 wound & ballistics visuals,
  `public/models/*.glb`, `vite.config.ts`, `tsconfig.json`, `.github/workflows/deploy.yml`, `index.html`.
- FPS controls, Ragdoll, shock/anatomy calculation logic untouched by this PR.

## Known Risks / Immediate Next Step
- Not browser-verified (`tsc` + `vite build` only).
- Organ/vitals side effects of a sever (suspension, vitals, living anatomy) are NOT rewound; only visuals are.
- Manual check:
  1. Katana torso sever: scrub replay 0 -> 1 -> 0; body intact before ~47.5%, upper half snaps to seam and follows
     the recorded fall after; at 100% matches the live final pose. Repeat after an arm sever (arm stump cap stays).
  2. Cut caps: deep crimson wet look on stump + falling piece; organs visible through torso cap core.
  3. Upper half bleeds while falling and fades out ~9 s; muted when scrubbed before the cut.
  4. Gun: same weapon on bare skin vs clothing gives same decal size; no markers on hair/ribbons.
