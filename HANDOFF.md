# Handoff State
- **Last Updated:** 2026-12-06
- **Base Commit:** `4d4cd65` (origin/main)
- **Branch:** `agent/feat-pr3-ballistics-overhaul`
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`; Vite warns about >3 MB babylon chunk)
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Latest Work: PR3 — Realistic High-Speed Ballistics Overhaul
### Files Added / Changed
- `src/scene/projectileVisuals.ts` (new): Self-contained projectile PBR materials, procedural rifling/heat/tracer/Mach/plume textures, caliber-accurate lathe profiles, tightened hot halo (`max(1.18*len, 3.1*r)`), occluded X-Ray-OFF proxies (`BULLET_XRAY_OFF_GROUP = 2`), C1 fusiform temp-cavity spindle, and unit-normalized velocity-stretched teardrop spray builder. Zero `GlowLayer`/`HighlightLayer`; zero edits to organs.
- `src/scene/bulletDeformation.ts`: Non-linear deceleration `penetrationEase(k, tau)` (fast air flight `pow(tau, 0.94)`, viscous tissue drag, sharper JHP arrest, crisp bone impact velocity drop), synced 1:1 with `sampleBulletKinematics` for Kill-Cam; analytical piecewise rifling spin; wispy double-strand helical vapor wake; caliber-accurate JHP mushroom petals/nose blunting; X-Ray-gated fragments; `disposeTransientFlight()`.
- `src/scene/ballisticsEngine.ts`: Wired `ProjectileVisualAssets`, removed all `glowLayer.addIncludedOnlyMesh` calls, fixed premature back-clipping cavity/ring bug + deflected spindle alignment (`applyPelletTempCavity` synced during both playback and paused X-Ray toggling), gated interior halo off inside opaque X-Ray-OFF tissue, added Group 2 `Constants.GREATER` occluded heat-silhouette (`setRenderingAutoClearDepthStencil(2, false, false, false)`) with smooth crossfade, per-pellet exit path fade for mixed shotgun spreads & lodged ember cooling, adaptive overview/Kill-Cam scale (`1.05x -> 1.25–1.48x`), velocity-scaled Fresnel Mach cone (none for `.45`), visible stretched exit teardrops, and complete `dispose()` + finalized through-and-through VFX cleanup.
- `src/scene/BallisticsSceneManager.ts`: Lifecycle hooks only (`commitLatestShotToFinal()` in `setWeapon()`, `ballistics?.dispose()` in `dispose()`).

## Cavity-Clipping & X-Ray-OFF Architecture Invariants
- Internal channels (`endEnv = 0` at both poles, chord-capped), span-aligned fusiform temp cavity (`halfLen <= 0.44 * span`, `r <= 0.72 * halfLen`), bone shards, snowstorm flecks, and rifle fragments are ALL strictly gated by `showInterior = xrayEnabled && xrayInteriorFactor > 0.01` and re-synced on paused X-Ray toggles.
- All exit effects (exit marker, eversion mound, tracer tail, teardrop spray, exit mist wisps, Fresnel plume, exit cloth soak/flows) are strictly gated to `u >= BULLET_EXIT_T` (`0.85`).
- Group `2` (`BULLET_XRAY_OFF_GROUP`) preserves Group 0 depth buffer and renders `depthFunction = Constants.GREATER` heat silhouettes strictly for `[BULLET_IMPACT_T, BULLET_EXIT_T]` (or `[0.35, 1.0]` cooling ember for lodged rounds), crossfading to `0` as X-Ray opens (`xrayGhostFactor`), while Group-0 halo stays hidden inside opaque tissue.

## Unified Wound & Blood Pipeline (PR2 Preserved Untouched)
- Gun/Stab skin & garment rivulets (`clothBloodFlow.ts`), `FirearmWoundVisuals` decals/fouling/subcutaneous bulge, `bloodSystem.ts`, `stab*`, `slash*`, `killCamController.ts`, `killCamTargets.ts`, HUD, CSS, `public/models/*`, and build configs are untouched.

## Character Coverage (Code-Level Reasoning, Not Browser-Verified)
- **Chisa** (bare torso/slim waist + bikini): No cavity/ring clipping through back when X-Ray is OFF or mid-flight; X-Ray-OFF heat silhouette tracks inside slim waist.
- **Zhezhi** (layered opaque dress) & **Qingxiao** (`UNKNOWN_Up` garment shell): Both write Group 0 depth when X-Ray is OFF so Group 2 `Constants.GREATER` bullet + path core stay readable through full garments.

## Protected & Do-Not-Break Rules
- Preserve mobile layout/touch controls, Kill-Cam, Stab/Slash modes, PR2 wound decals/rivulets, `public/models/*.glb`, `vite.config.ts`, `tsconfig.json`, `.github/workflows/deploy.yml`, `index.html`.
- Keep Zero-Organ-Glow invariant (never add scene-wide `GlowLayer` or alter organ materials).

## Known Risks / Immediate Next Step
- Not browser-verified (per request: `tsc` + `vite build` only).
- Manual device/browser check:
  1. **Chisa slim torso (X-Ray OFF, DE .50AE / M4A1)**: Scrub 35%–85%; verify zero dark-red blocky chunk or ring poking out back skin and zero exit spray before 85%, while amber heat-silhouette bullet + path track cleanly inside torso.
  2. **Rifling spin & PBR silhouette (Kill-Cam Bullet-Chase)**: Compare 9mm FMJ, 9mm JHP, M4A1 5.56 / M24 7.62, .45 ACP (no Mach cone), and 12G slug; verify rifling grooves/cannelure spin visibly in slow-mo, slow on bone/tissue hit, and halo does not blind Bullet-Chase.
  3. **Lodged round ("ฝังใน", 9mm JHP) + X-Ray slider**: Confirm lodged heat-silhouette cools from amber-orange to dim ember-red by 100%, crossfades cleanly without double-brightening as X-Ray turns ON, and multi-shot / mode-switch / reset leave no leaked meshes.
