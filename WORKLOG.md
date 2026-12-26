# Agent Worklog
> Newest entries at the top. Each entry mirrors its corresponding Pull Request.

## 2026-12-23 | chore: behavior-preserving cleanup, rounds 0-1 (snapshot script + dead code)
- Plan: `docs/superpowers/plans/2026-12-23-safe-code-cleanup.md` (round 2 helpers, round 3 core logic/UI still to do).
- New `scripts/behavior-snapshot.cjs`: runs a build in headless Chromium with a virtual clock and seeded random, hashes
  canvas, DOM, layout and reports over 9 scenarios (guns, rifle exits, stab, slash, replay scrub, character swap, FPS, UI).
- Removed `scene/studioEnvironment.ts`, ten unused generators in `environment/ProceduralTextures.ts`, uncalled methods and
  write-only fields across the engines, unused CSS, and the disabled V1 melee visceral props (`visceralPhysicsEngine.ts`
  3,892 -> 1,982 lines). `src/**/*.ts` 81,502 -> 78,204 lines, app bundle 1,496 -> 1,462 kB.
- Verified `tsc` + `vite build`; task 1 bundle byte-identical; all scenarios match base `4c1090d`. No asset/config changes.

## 2026-12-16 | fix: slash cut depth stops at the far skin of the segment actually cut (surface-crossing solve)
- New `src/scene/surfaceCrossings.ts` (shared by ballistics + slash): `collectSurfaceCrossings` harvests EVERY
  triangle crossing of a line via Babylon's `mesh.intersects` triangle predicate (`multiPickWithRay` keeps one hit per
  mesh); `walkContiguousExit` / `dedupeExitCrossings` = the ballistics inside-out exit walk, factored out;
  `isExitShellMesh` / `isOuterShellMesh` moved here unchanged.
- `ballisticsEngine.ts`: `solveBodyExit` calls the shared walk (seeded before/after sweep: 705 shots identical).
- `slashEngine.ts`: the far-wall clamp (farthest body surface within 55 cm) is replaced by `solveSlashBodySpanCm`:
  all shell crossings on the cut line, body meshes first (garment texels of mixed meshes = body), clothing shells only
  when the body does not close; outer-layer inner faces / garment faces at the entry and stray second leaves ignored;
  overlay layer stacks (≤ 3 cm, re-entry ≤ 0.7 cm) and far-wall double skins bridged; real air gaps never bridged.
  Lines with no closing shell keep the legacy clamp.
- Verified `tsc` + `vite build`; headless Chromium katana grid (4 characters × front/left/right, 900 N + 1500 N)
  vs an independent parity ground truth: over-cuts 145 → 15 (134 → 4 outside open-mesh heads); garment-texel arcs
  442 → 29; Chisa side legs 22.7 → 6.6 cm; Zhezhi garment-covered hips keep full depth (14.7–20 cm).

## 2026-12-16 | fix: follow-up to #34 — melee load gating, switch race, teardown, floor labels, FPS lock/sway
- Melee input + HUD buttons blocked while a character loads (`stabController.ts`, `slashController.ts`, `hud.ts`,
  `BallisticsSceneManager.ts`, `main.ts`); `setCharacter()` returns `boolean` → no false success toast in the HUD.
- Teardown removes every app listener: AbortController in `hud.ts` / `BallisticsSceneManager.ts` / `EnvironmentHud.ts`,
  explicit removal in `FpsHud.ts`, `meleeAudioEngine.dispose()`, idempotent `teardown()` in `main.ts`.
- `StudioPreset.ts`: floor distance labels read upright from the Inspect/FPS side (before/after screenshots).
- `FpsInputManager.ts`: transient pointer-lock errors no longer disable lock for the session;
  `FpsAimController.ts`: sway amplitude starts at 0 (no camera lurch on first FPS entry).
- Verified `tsc` + `vite build`; each bug reproduced then re-checked in headless Chromium; CDP listener audit;
  5-seed randomized UI fuzz (desktop + iPhone 13) with zero errors; no overflow at 320 px / landscape.

## 2026-12-16 | fix: scientific realism audit — ballistics, melee & vitals (7 fixes)
- `data/weapons.ts`, `types/index.ts`: `impactEnergyPerProjectileJ` + `patternRadiusM`; shotgun cone uses the declared
  constant half-angle `spreadDeg` from a 9.3 mm shot column (was an angle growing with range).
- `ballisticsEngine.ts`: pellet rays solved at the aim surface (camera-zoom independent); bone shards use per-pellet
  energy; `fireRay({ measureDistance })`. `visceralPhysicsEngine.ts`: per-pellet exit energy.
- `data/ammoTypes.ts`: birdshot drag ∝ m^(-1/3) (0.0123 /m), Foster slug 0.0062 /m (were the 00-buck 0.0085 /m).
- `fps/FpsWeaponAdapter.ts`, `BallisticsSceneManager.ts`: FPS shots use the measured muzzle → entry range.
- `medical/vitalsSimulator.ts`: per-pellet organ/zone wounds (limb pellets no longer dropped), catastrophic CNS hit
  unconscious from t = 0; `cumulativeTraumaAnalyzer.ts` takes `totalBloodVolumeMl` (5,000 mL, matches the monitor).
- Verified `tsc` + `vite build`; node sweeps (18 gun/ammo pairs × 0.05–50 m, vitals scenarios) and headless Chromium
  (pattern radius vs camera zoom, stab 9 blades × 3 forces × 4 sites, slash grid on 4 characters). Slash far-wall clamp
  and tuning items documented for review, not changed.

## 2026-12-15 | fix: autonomous bug-hunt — 6 verified runtime/UI fixes
- `BallisticsSceneManager.ts`: canvas pointer released on mode change mid-gesture (tap-to-fire no longer blocked);
  camera presets lerp along the shortest `alpha` arc; shots ignored while a character switch is loading; stab/slash
  sessions reset after the new model is swapped in (no stale aim on the outgoing mesh).
- `fps/CameraModeController.ts`: failed character load caught → failure toast instead of unhandled rejection.
- `slashController.ts`: `resetSession` re-attaches the orbit camera only in slash mode (Reset / swap kept aim mode intact).
- Verified `tsc` + `vite build`; each bug reproduced then re-checked in headless Chromium (desktop, iPhone 13, 320 px,
  landscape) with zero page errors; leak probes across swaps/resets/environments return to baseline.

## 2026-12-06 | feat: prefix auto-classifier + `tight_bodysuit` archetype; onboard Cantarella
- `src/scene/meshClassifier.ts`: `classifyByStandardPrefix` (`SKIN_` / `SUIT_TIGHT_` / `CLOTH_LOOSE_` / `OUTLINE_` / `HAIR_` /
  `EYE_` / `FACE_DETAIL_` / `ACC_` / `ORG_` / `BONE_`, case-sensitive), `usesStandardPrefixScheme`, `prefixLayerClass`.
- `src/scene/characterLoader.ts`: prefix mode runs before legacy tables — mesh-name layer ids, `SUIT_TIGHT_*` = flesh/skin
  (crisp wounds, slicing, viscoelastic), `CLOTH_LOOSE_*` = pass-through clothing, new `cosmetic` class (non-pickable, never
  decaled) for outline/hair/eye/face-detail/accessory; height + grounding from `SKIN_*` + `SUIT_TIGHT_*` only.
- `src/types/index.ts`: `MeshClass` += `cosmetic`, `PrefixRole`, `CharacterArchetype`, `profile.archetype`, `CharacterId` += `cantarella`.
- Registry: Cantarella (`cantarella_anatomyV1.glb`, archetype `tight_bodysuit`, 1.68 m, `Y = 0`) in `modelsConfig.ts` +
  `characters.ts` → Inspect HUD + FPS switcher. New `ASSETS_SPEC.md` documents the prefix standard.
- Verified `tsc` + `vite build`; headless Chromium: legacy characters' mesh metadata identical to `main`; Cantarella
  root scale 0.429, feet Y = 0.000, faces +Z, X-Ray organs aligned, shots through `CLOTH_LOOSE_04` wound `SKIN_BODY_03`,
  `SUIT_TIGHT_02` wounded directly, zero decals on hair/outline/eyes; iPhone 13 menu 2×2 grid, no overflow.

## 2026-12-06 | feat: tactical medical FPS — data-driven arsenal, 2-tier ADS/scope, slash vs stab, laser, hitmarker
- `src/fps/fpsWeaponTable.ts`: FPS arsenal derived from `weaponsConfig.ts` (`FIREARM_MENU` + `MELEE`, 10 weapons) with
  category fallbacks + per-id overrides (grip/rotation/scale, ADS offset/FOV, scope, laser, fire mode, RPM, cycle, reaches).
- `FpsAimController.ts` (ADS ~45–48° / M24 Mil-Dot 17°, zoom-scaled sensitivity, breathing sway + 4 s Hold Breath, crouch
  1.6⇄1.0 m, recoil climb), `FpsLaserSight.ts` (beam + glowing hit dot), `fpsHitClassifier.ts` (white/amber/crimson + Thai label).
- Rewrote `FpsViewmodels.ts` (lazy per-weapon GLB rigs, auto sight alignment, bolt/pump cycle, stance poses),
  `FpsWeaponAdapter.ts` (semi/auto/bolt/pump cadence, explicit slash/stab, CPU-cost backoff), `FpsInputManager.ts`
  (LMB/RMB, hold buttons, C/L/T/X, 1–0, capture-phase keys), `FpsHud.ts` + `fps.css` (dynamic reticle, scope overlay,
  weapon drawer, tools rail, character switcher, ฟัน/แทง/เล็ง/กลั้น buttons), `CameraModeController.ts` orchestration.
- Minimal hook: `BallisticsSceneManager.setPlaybackTimeScale` (Kill-Cam path) for 0.25x tactical slow-mo.
- Verified `tsc` + `vite build` + headless Chromium smoke test (desktop / portrait / landscape, zero page errors).

## 2026-12-06 | feat: cinematic 4-environment, 0-24h lighting, IBL, shadows & filmic pipeline (PR #25)
- Isolated `src/environment/` (`EnvironmentManager.ts`, `SkyAndIblSystem.ts`, `ProceduralTextures.ts`, `EnvironmentHud.ts`,
  `types.ts`, `index.ts`, `presets/StudioPreset.ts`, `BeachPreset.ts`, `BambooPreset.ts`, `NeonCityPreset.ts`): 4 procedural
  Canvas2D PBR environments with walkable ground locked at `Y = 0` and `isPickable = false` enforced under `envRootNode`.
- Continuous 0–24h Time-of-Day lighting & procedural GLSL sky dome (sun/Mie, moon/stars, urban neon smog), throttled
  `REFRESHRATE_RENDER_ONCE` `ReflectionProbe` IBL with analytic `SphericalPolynomial` irradiance, PCF soft `ShadowGenerator`
  (`2048`/`1024`), camera-aware ACES `DefaultRenderingPipeline` (selective bloom + 4x MSAA, auto-attaching future cameras),
  smooth 65% X-Ray backdrop dimming, and self-mounted glassmorphic Thai `EnvironmentHud` drawer synced with `setGraphicsQuality`.
- Minimal hooks in `src/scene/BallisticsSceneManager.ts` and `src/main.ts` (`cd39a08` / `0150c41`, merge `63b570c`). Verified `tsc` + `vite build`.

## 2026-12-06 | feat: modular FPS combat mode — portrait, landscape, desktop (PR #26)
- Isolated `src/fps/` (`CameraModeController.ts`, `FpsInputManager.ts`, `FpsMovement.ts`, `FpsViewmodels.ts`,
  `FpsWeaponAdapter.ts`, `FpsHud.ts`, `fps.css`, `fpsConfig.ts`, `index.ts`): exclusive INSPECT/FPS camera state machine,
  pointerId-isolated mobile touch stick/look/attack + desktop WASD/PointerLock (with drag fallback), `Y = 0` walk plane with
  arena clamp & dummy standoff cylinder, depth-cleared pistol/kabar/katana viewmodels, and weapon adapter routing to existing pipelines.
- Minimal hooks: `BallisticsSceneManager.fireAlongRay(ray, muzzleOrigin)`, `SlashController.anchorQuickArcFromRay`, and single
  `initFpsMode()` call in `src/main.ts` (`78d9ddc` / `76bf72a`). Verified `tsc` + `vite build`.

## 2026-12-06 | feat: isolated GPU viscoelastic skin deformation shader plugin (PR #24)
- New `src/shaders/ViscoelasticCutPlugin.ts`: isolated Babylon GPU vertex-shader skin indentation/viscoelastic deformation
  plugin subscribing to `SliceFrameState` without modifying core anatomy or decal pipelines.
- Minimal 11-line hook in `src/scene/BallisticsSceneManager.ts` (`150c6e1` / `975e166`). Verified `tsc` + `vite build`.

## 2026-12-06 | fix: cloth-vs-skin bullet wounds, deterministic biomechanical SlicePlan, 3D anatomical cross-section
- Cloth-vs-skin wounds (`meshClassifier.ts`, `characterLoader.ts`, `ballisticsEngine.ts`, `firearmExitWoundVisuals.ts`):
  added 256² alpha-texel caching for clothing/mixed meshes (`prepareClothingAlphaTexels`, `isOpaqueGarmentHit`), pass-through
  skin resolution (`skinEntryHits` + `resolveSkinSurface`) so lower-abdomen shots always project crisp skin wounds onto
  underlying body meshes (`Object_557`/`Object_559`), skipped sheer/transparent pixels (`alpha < 0.5`), and tightened opaque
  waist-cloth overlays over bare skin to `3.4–5.2 cm` localized stains.
- Biomechanical `SlicePlan` (`slicePlan.ts`, `slashController.ts`, `meleeReplayTypes.ts`, `BallisticsSceneManager.ts`):
  precomputed immutable `SlicePlan` (expanded-AABB outside wind-up, 96-sample tissue resistance LUT with ~52% cortical bone
  slowdown + micro-vibration at `t_spine`, strict `t_aorta` jet, `v_slide = g - dot(g,n)*n`, 64-sample Phase 4 pose LUT)
  evaluated via pure `applySliceAt(t, slicePlan)` for both live playback and forward/backward scrubbing (`0.00–0.22` outside
  wind-up, `0.22–0.38` draw-cut + progressive crimson slit + cast-off, `0.38–0.74` cleave with intact torso until `t_exit = 0.74`,
  `0.74–1.00` inertial lag + lubricated slide + deterministic floor rest). Exported read-only `SliceFrameState` hook for PR 2.
- 3D bloody cross-section (`dismembermentEngine.ts`, `bloodSystem.ts`): replaced flat cut disc with procedural bump-mapped
  recessed dark-crimson muscular/fat cavity wall exposing `clipPlane`-sliced 3D organs cleanly at the cut plane, added glossy
  major vessel stumps (aorta/IVC, carotids, limb arteries) on BOTH halves (+1 draw call/half), and added `recordSliceAortaJet`
  + `syncSliceBleedAt` gating directional `t_aorta` jets and dual-side post-exit bleeders.
- Verified: `npx tsc --noEmit` and `npm run build` pass with zero errors. Not browser-verified.

## 2026-12-06 | fix: pre-FPS stabilization — bullet decals, slice cap & bleed, deterministic sever rewind
- Decals: new `src/scene/decalWorldSize.ts`; bullet entry/skin raycasts use `isValidBodyHitMesh` (no hair/accessory/
  hidden/decal meshes), skin mesh resolved at the wound point, skin + cloth-soak decals normalized to world footprint.
- Slice: real wet cut caps on stump + severed piece (deep crimson PBR, low roughness + clear coat, zero emissive/
  ambient; translucent core on torso/neck so organs stay visible); detached piece gets its own decaying bleed emitter.
- Rewind: sever state + falling piece pose are a pure function of replay `t` around `cutThreshold = 0.475`
  (recorded physics track, Lerp/Slerp); intact meshes kept via `setEnabled`/visibility, never disposed on cut.
- Verified: `npx tsc --noEmit` and `npm run build` pass. Not browser-verified.

## 2026-12-06 | feat: high-speed ballistics overhaul — PBR projectiles, X-Ray-off see-through, velocity physics & cavity fix
- New `src/scene/projectileVisuals.ts` (`BULLET_XRAY_OFF_GROUP = 2`, `ProjectileVisualAssets`): procedural copper/lead rifled PBR materials (albedo + tangent-space normal bump + hot-base amber-orange emissive, zero `GlowLayer`/`HighlightLayer` and zero organ edits), caliber-accurate lathe silhouettes (pistol FMJ, JHP w/ cavity cup + 6 petals, boat-tail spitzer rifles w/ AP/SP tip caps, 12G Foster slug & pellets), tight camera-attenuated hot halo, tapering additive tracer, velocity-scaled Fresnel Mach cone (none for subsonic `.45 ACP`, wide transonic shimmer for 9mm, narrow supersonic cone for rifles), C1 fusiform temp-cavity spindle, and velocity-stretched teardrop exit spray / open-ended exit mist plume.
- `src/scene/bulletDeformation.ts`: non-linear deceleration `penetrationEase(k, tau)` (fast air flight, viscous tissue drag, sharper JHP arrest, crisp bone impact velocity step-drop) synchronized 1:1 with `sampleBulletKinematics` for Kill-Cam; analytical piecewise rifling spin; double-strand helical vapor wake behind spinning tail; X-Ray-gated fragments; `disposeTransientFlight()`.
- `src/scene/ballisticsEngine.ts` + `src/scene/BallisticsSceneManager.ts` (`setWeapon`, `dispose` lifecycle hooks only): fixed mid-flight back-clipping cavity/ring bug (zero-pinched channel/spindle + strict `showInterior` X-Ray gating + strict `u >= BULLET_EXIT_T` exit gating), added Group 2 `Constants.GREATER` occluded heat-silhouette + path core for X-Ray-OFF visibility across Chisa/Zhezhi/Qingxiao (`UNKNOWN_Up`) with cooling ember state for lodged rounds and smooth X-Ray crossfade, camera-distance adaptive bullet scaling, and full disposal.
- `src/scene/projectileVisuals.ts`, `src/scene/ballisticsEngine.ts` polish: normalized exit teardrop profile to unit radius (eliminating sub-pixel double-scaling), tightened halo & gated interior halo off inside opaque tissue when X-Ray is OFF, extracted span-aligned `applyPelletTempCavity` synced during paused X-Ray toggles and deflected tracks, added per-pellet exit path fade for mixed shotgun spreads, and disposed finalized through-and-through halo/smear/ghost meshes.
- Verified: `npx tsc --noEmit` and `npm run build` pass with 0 errors. No headless browser/screenshots per request.

## 2026-12-06 | fix: false bone hit on abdominal stabs (machete / all blades, all characters)
- stabEngine.ts: bone arrest now needs a core-width ray (|offset| <= 0.75 cm) true mesh-triangle hit; bone depth is
  anchored to core rays (merged skeleton mesh no longer places a bone at a lateral stray hit's depth); bone beyond
  blade length is ignored; deep stabs stop at true soft-tissue depth before the spine; name-fallback regex word-bounded.
- Verified: `npx tsc --noEmit`, `npm run build`. No browser/screenshots by request.

## 2026-12-06 | fix: unified forensic wound & blood pipeline (Gun + Stab, front & back, all characters)
- Consolidated: Firearm + Stab skin rivulets now use the ONE shared `SurfaceBloodFlow` (clothBloodFlow.ts); the legacy
  bloodSystem flat cloth disc (circular garment blob), flat hematoma plane and wide ribbons are gone for Gun/Stab
  (Slash keeps its own path). Gun legacy flat entry disc + `createEntryWoundTexture` removed.
- 3-layer hierarchy (no renderingGroupId changes): halo/soak -> rivulets -> wound opening via alphaIndex + zOffset,
  no depth write. Gun skin 240/245/250; stab 200-205/215/230-232; gun cloth soak 232 (torn core) / flows 234.
- Palette: ruby-crimson wet blood (not black ink), translucent soak (peak alpha ~0.72), bright-crimson thin edges.
- Rivulets: entry 1-2 streams ~1.8-2.9 mm, exit 2-3 fuller; start below the lower rim; strict surface clamp (gap
  tolerance + chord-midpoint ray), overhang cutoff (n.y < -0.42) -> drops; skin reveal = pure f(u) / f(t).
- Gun: conformal entry decal (dark core + crimson lips + abrasion collar) + energy-scaled halo, exit halo; X-Ray
  slider alpha. Channel tube inset/necked/radius-capped inside [entry, exit], X-Ray only; cavity radius chord-capped;
  exit mist/cone/spray/tail fade out by u ~0.93-0.95; exit tent = low skin mound.
- Stab: crisp fusiform slit (blade-width length, thickness gape, blunt spine), garment fabric tear on top of soak,
  rear garment-shell exits now get tear + soak + streams (`hasExit`).
- Face: Shock IV = 1-2 lip-corner trickles only; no off-surface fallback dashes; centre stream hidden when both
  corners bleed; chest drip stains = conformal decal only (no flat disc fallback).
- Typecheck + build pass; not browser-verified (per request).

## 2026-12-05 | fix: organic fabric-wick soak + surface-hugging gravity blood streams on clothed models (Gun + Stab)
- New `src/scene/clothBloodFlow.ts`: `FabricWickStain` (noise-silhouette capillary threshold map, ragged torn core,
  wet PBR, canvas repaint over t) and `SurfaceBloodFlow` (3-5 meandering streams raycast step-wise down the real
  dress/skirt/leg surface, tapering beads + forks, hem detach -> stretched drops -> leg stream / floor splats).
- `ballisticsEngine.ts`: removed flat core+halo oval decals and stiff cylinder drips; one wick stain per garment site +
  flows from the outermost layer; X-Ray alpha + dispose wired.
- `stabDecalLayers.ts`: shared wick map (in-canvas streams removed, roughness 0.12) + 3D flows from the outer garment.
- Typecheck + build pass; not browser-verified (per request).

## 2026-12-05 | fix: mouth-blood drops reach chest/dress with impact stains + gravity trickles (Gun + Stab)
- `orificeBleedingEngine.ts` only: chin drip-tip + mouth burst drops collide in BOTH modes (seeded, real gravity, inward
  nudge retry); catch set includes clothing torsos (`UNKNOWN_Up`), excludes hair/ribbons/pendants/eyes/mouth interior.
- Impact = irregular glossy `CreateDecal` splat (alphaIndex 238, no depth write, disc fallback); repeated drops feed
  the same stain; heavy/fed stains grow a surface-hugging downward trickle (pre-walked once, indexCount reveal).
- X-Ray alpha sync, rewind/reset/bindCharacter disposal. Typecheck + build pass (no browser run).

## 2026-12-05 | fix: dual-direction exit solver - no more mid-air lodging / cavity in open air (all guns & pellets)
- `ballisticsEngine.ts`: `solveBodyExit` replaces the reverse-only "farthest exit <= 42 cm" rule (which spanned air
  gaps to T-pose arms / skirts, so energy ran out in air -> false `ฝังใน`, no `exitPoint`, Kill-Cam `ออก` disabled).
  Forward + reverse `multiPickWithRay` on `isExitShellMesh` (body + garment shells; no hair/accessories/VFX/organs/
  bones), projected on `d`, dedup 0.4 cm, normal-sense depth walk -> first exit of the pierced volume (min 0.6 cm,
  hugging cloth <= 2.5 cm crossed with it). Re-solved after bone deflection. Safety net = pierced (sub)mesh AABB,
  capped before the next entering surface / 42 cm.
- Invariants: drag/lodging only in `[0, bodyExitDist]`; reaching it => through-and-through with `exitPoint`.
- Wound channel uses true lengths (no 1.2-1.5 cm inflation); temp cavity axially clipped to `[entry, end]`.

## 2026-12-05 | feat: stab blade wet blood coat (f(t)) + cloth capillary wicking & withdrawal surge
- New `bladeBloodCoatPlugin.ts`: world-space PBR material plugin on the melee GLB (knife/katana, no UVs). Coat length =
  max penetration up to t (clamped short of the guard), streaked organic front, wet dielectric (rough 0.06-0.12).
- `stabController.ts`/`weaponModelController.ts`: `StabKatanaPose.bloodCoatDepthWorld/Intensity` (replay analytic,
  live running max); slash/idle poses clear the coat.
- `stabDecalLayers.ts`: cloth stain = gravity-aligned canvas wicking map (radial lobes + down streams + lower splatter),
  redrawn from `computeStabClothSoakFrac(t)`; accelerated soak after withdrawal; severity from hit organs/vessels.
- `stabHemodynamics.ts`: stronger Phase 3 release, downward gush, splatter fan, more post-release drops.

## 2026-12-05 | fix: gun garment-shell entry/exit, dress cloth soak + drips, exit blood mist & bullet-tip smear
- `ballisticsEngine.ts`: `pickGarmentShellEntry` mirrors the stab rule (anatomy hit before flesh -> enter through the
  innermost outer shell <= 6 cm in front of it); `findBodyExit` falls back to the farthest outer shell (dress back).
- Cloth soak on garments crossed near entry/exit (core + halo `CreateDecal` localMode, alphaIndex 230/232,
  `disableDepthWrite`, zOffset -6; flush disc patch if the decal has 0 vertices) + 1-3 tangent-down drips.
- Exit breach (u >= 0.85): wet crimson smear shell on the bullet nose + seeded mist droplets/cone along the exit vector,
  scaled by organ bleed severity; all pure f(u). Explicit dispose in `disposeSingleShotVisual`.
- X-Ray: `setXRayMode(enabled, opacity)` (one-line wiring in `BallisticsSceneManager`) fades soak/drips like stab cloth.

## 2026-12-05 | feat: Kill-Cam wound follow-cam for Gun & Stab (deterministic f(t), mobile inspector pill)
- New `killCamTargets.ts` (read-only `KillCamWoundTarget[]` adapter) + `killCamController.ts` (camera choreography,
  touch-to-inspect pause, exact camera save/restore, `mountKillCamUi`). Gun exposes all accumulated hitting shots.
- Live playback slow-mo (~0.35x dt) only while Kill-Cam is ON and the timeline plays; f(t) unchanged.
- 🎥 toggle in `#replay-scrubber-bar` (default OFF) + floating pill (`ตามวิถี` / `เข้า` / `ออก` / `ข้าง`, `< i/N >`).
- No changes to wound decals, blood, organ hit detection, X-Ray, weapon models or slash mode.

## 2026-12-05 | fix: stab entry through garment-only body shell (Qingxiao chest), clothed-model verification
- `stabController.ts` `pickGarmentShellEntry`: when organs/bones are hit before any flesh along the aim ray, enter
  through the innermost character shell mesh (<= 6 cm outside the anatomy) instead of the back-wall skin.
- Verified with X-Ray OFF on Qingxiao + Zhezhi via in-page checks (entry mesh, organs, decal/stain meshes visible with
  vertices > 0, mouth stains alpha 0.95). Chisa unchanged (flesh hit precedes anatomy).

## 2026-12-05 | feat: 3-phase stab hemodynamics, velocity-stretched wet droplets, mouth-drop chest stains
- New `src/scene/stabHemodynamics.ts`: stab blood as a pure f(t) schedule (seeded per wound). Phase 1 entry seep only
  (no spray), Phase 2 tamponade trickle + rare slow drops, Phase 3 withdrawal release along the wound normal scaled
  by organ/vessel severity (pulsatile bursts for heart/major artery). Rewind clears; scrub jumps skip events.
- Droplets: instanced low-poly spheres, glossy dark-red wet PBR (clearcoat), stretched along velocity. Stab round-dot
  ParticleSystems and instant entry/exit/withdraw sprays removed from `bloodSystem.ts`; ribbons/cloth gated by
  `timelinePhaseFrac` in live thrust (`syncStabLiveProgress`) and replay (`syncStabReplayProgress`).
- `orificeBleedingEngine.ts`: stab mouth bleeding only for lungs/trachea/heart/stomach/esophagus; seeded downward
  spill; droplets pre-raycast once against outer flesh/clothing -> small glossy stain instances on the hit surface
  (X-Ray shell alpha synced, cleared on rewind/reset, disposed with the engine).
- Files: stabHemodynamics.ts (new), bloodSystem.ts, stabController.ts, orificeBleedingEngine.ts, BallisticsSceneManager.ts

## 2026-12-05 | feat: multi-layer stab decals (skin bruise/slit vs. cloth soak), t-driven, X-Ray synced
- New `src/scene/stabDecalLayers.ts`: skin target = `isOuterBodySkinMesh` + `meshClass` flesh/mixed (no hair/eyes);
  cloth target = `meshClass` clothing (+ garment texels of `mixed` via `isFleshHit`). Bruise projects only on skin;
  each clothing mesh the stab line crosses (entry & exit) gets a dark-red soaked PBR stain decal.
- Geometry built once at max size (shallow `size.z`, `cullBackFaces`); bruise growth / cloth wicking via texture UV
  transform + material alpha as pure f(t). Live thrust and replay scrub share `CommittedStabWound.applyDecalTimeline`.
- Layering: zOffset bruise -2 < slit -4 < stain/trail -6, `disableDepthWrite`, fixed `alphaIndex` order.
- Slit: removed baked purple halo + guard-size inflation, added thin moist rim, roughness 0.07–0.14. Floor pool edge thinner.
- X-Ray: all outer stab decals × shell opacity (skin `o`, cloth `o*0.65`, as characterLoader). Layers + per-wound
  DynamicTextures disposed with the wound (reset / FIFO). bloodSystem no longer builds a stab hematoma.
- Files: stabDecalLayers.ts (new), stabController.ts, bladeBuilder.ts, woundMaterials.ts, bloodSystem.ts, bloodMaterialFactory.ts

## 2026-12-05 | fix: deterministic stab replay blood pool / droplets (function of t)
- `src/scene/bloodSystem.ts`: floor pool during stab replay is now a pure function of t (0 for t < 0.45, smoothstep to max after);
  `update()` no longer lerps it while a replay drives it. Rewind/scrub jumps clear airborne droplets (`clearAirborneDroplets`).
- Replay hook resets in `restoreWoundReplayVisuals` / session reset. Bruise & trails were already t-driven (no `+=`).

## 2026-12-05 | fix: unified mesh classes (clothing/flesh/organ), X-Ray shell-only, dynamic orifice anchors
- Root cause: Qingxiao V2/Zhezhi organs (`ORG_*`/`BONE_*`) were not detected (profile looked for an `Empty` root) →
  organs treated as outer skin (faded by X-Ray, pickable as flesh) and procedural organs were built on top.
- New `src/scene/meshClassifier.ts`: auto-detect organs (prefix/material), classify outer meshes as clothing/flesh;
  Zhezhi `char_zhezhi_XX` overrides; skin+garment atlas meshes = `mixed`, resolved per hit by texel skin-tone test.
- Only flesh/mixed meshes are `isCharacterBody`; all ballistics/slash/stab picks go through `multiPickFlesh`/`pickFirstFlesh`
  so clothing never bleeds and rays continue to flesh/organs behind.
- Orifice bleeding: head-region flesh detection (no face material needed), anchors from 3D incisors/alar cartilage with
  face-proportion guards; nose-sweep clamp. Same code path for every character.
- Files: meshClassifier.ts (new), characterLoader.ts, orificeBleedingEngine.ts, BallisticsSceneManager.ts, ballisticsEngine.ts,
  slashController.ts, slashEngine.ts, stabController.ts, stabEngine.ts, config/characters.ts, types/index.ts
- Verification: tsc + build pass; headless load of 3 characters: organs 71/198/165 embedded, 0 procedural, organ alpha 1.0 in X-Ray,
  shots through clothing hit skin behind, lung/head shots spawn mouth/nose blood on all 3.

## 2026-12-05 | fix: X-Ray organ white glow + Qingxiao V2 + Zhezhi
- Qingxiao -> `Qingxiao_anatomy_v02.glb`; added `Zhezhi` (`Zhezhi_anatomyV1.glb`, reuses Qingxiao profile).
- Root cause: GlowLayer with empty includedOnly list glows every emissive mesh (organs). Disabled layer; organ materials reset emissive to 0 on load.
- Files: characters.ts, modelsConfig.ts, types/index.ts, BallisticsSceneManager.ts, embeddedOrganMapper.ts

## 2026-12-05 | feat: central weapons config + new 3D weapon GLBs
- **Goal:** Single weapon config; load all new weapon GLBs; dispose on switch; wire MuzzlePoint/BladeBase/BladeTip.
- **Changed Files:**
  - `src/config/weaponsConfig.ts` (new), `src/scene/weaponModelController.ts`, `src/scene/BallisticsSceneManager.ts`
  - `src/data/weapons.ts`, `src/data/ammoTypes.ts`, `src/scene/bladePresets.ts`, `src/scene/slashWeapons.ts`, `src/types/index.ts`
  - `src/ui/hud.ts`, `src/dismembermentEngine.ts`, rename `public/models/weapon_machete .glb` → `weapon_machete.glb`
- **Verification:** Typecheck + build pass. Headless Chromium (360×740): every weapon loads (HTTP 200), mesh count stable
  across switches, shots fire with R870/M24/DE, no console errors, weapon sheet fits and close button is hit-testable.
- **Manual Check:** Switch guns in aim mode and fire; switch stab/slash blades; check the menu on a phone.
- **Links:** Branch `claude/charming-goldberg-tskgxr` | Live URL: `https://kantrisontikun-coder.github.io/anatomy-sim-v2/`

## 2026-12-05 | chore: initialize multi-agent handoff workflow
- **Goal:** Establish `AGENTS.md`, `CLAUDE.md`, `HANDOFF.md`, `WORKLOG.md`, and `/handoff` command.
- **Changed Files:**
  - `AGENTS.md`, `CLAUDE.md`, `HANDOFF.md`, `WORKLOG.md`, `.claude/commands/handoff.md`
- **Verification:** Setup verified; quality commands configured. Typecheck and build pass.
- **Manual Check:** Review `AGENTS.md` Project Map, Quality Commands, and Live URL.
- **Links:** Branch `chore/setup-agent-handoff` | Live URL: `https://kantrisontikun-coder.github.io/anatomy-sim-v2/`
