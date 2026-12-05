# Handoff State
- **Last Updated:** 2026-12-05
- **Base Commit:** `74d5b0d` (origin/main)
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`; Vite warns about >3 MB chunk)
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Current Focus: Stab blade wet blood coat + cloth capillary wicking
- `src/scene/bladeBloodCoatPlugin.ts` (new): `MaterialPluginBase` on every PBR material of the melee GLB. World-space
  coat (no UVs): `along = dot(tip - posW, fwd)`; coated where `along <= coatLen` (fbm-streaked front), coat clamped to
  0.95 x blade length (never guard/hilt). Blood -> F0 0.02 (metallic 0), roughness 0.06-0.12, darker near tip/edge.
  Injected via regex anchor `float microSurface=reflectivityOut.microSurface;` (GLSL only; no match = no-op).
- `StabKatanaPose.bloodCoatDepthWorld/Intensity`: replay = analytic max penetration f(t) (0 before contact, stays at
  full depth on withdrawal); live = running max. Slash pose / null pose clear the coat (slash untouched otherwise).
- `stabDecalLayers.ts` cloth stain: gravity-aligned wide decal (+U = world down) with a seeded per-texel "arrival"
  map (lobed radial + down streams + lower splatter, severity scaled); `paintClothWick(soak)` redraws the canvas only
  when the quantised soak changes. Soak = `computeStabClothSoakFrac` (stabHemodynamics): sqrt wicking under tamponade,
  accelerated surge after withdrawal (penEndT 0.70). No `mesh.scaling`. X-Ray alpha = clothAlpha.
- Phase 3 (stabHemodynamics): bigger release, heavy downward gush, lower-clothing splatter fan, 4 post-release drop
  waves (all severity scaled); skin reveal surge exponent 2.4 -> 3.4; droplet caps 80 / 32.

## Previous Focus: Kill-Cam (Gun + Stab)
- `killCamTargets.ts` + `killCamController.ts`: pure f(t) follow-cam, touch-to-inspect pause, exact camera restore;
  `#btn-killcam` in `#replay-scrubber-bar` + `.killcam-pill`. Details in WORKLOG.

## Previous Milestone (Stab blood)
- Stab blood = 3-phase hemodynamics driven by the deterministic stab timeline `t` (`src/scene/stabHemodynamics.ts`):
  - Phase 1 entry (contact 0.25..0.30): seam seep only (skin ribbons/cloth gated to <= 5%), NO airborne spray.
  - Phase 2 tamponade (0.30..0.65): slow skin-hugging trickle (gate -> 42% withdrawn / 58% embedded) + 2-3 slow drops.
  - Phase 3 withdrawal (0.65..1.0): release along the wound normal scaled by `computeStabBleedSeverity` (organs/vessel);
    heart/aorta/arterial -> 3 decaying pulsatile bursts. Embedded blade -> slow continued drops only.
  - Events pre-baked per wound from a seeded RNG; `sync(woundId, t)` fires events in (lastT, t]; rewind clears that
    wound's droplets; forward jumps > 0.06 skip events (no burst on scrub). Same f(t) for live thrust + replay.
  - Surface gate = `WoundBloodSite.timelinePhaseFrac` (multiplies effective reveal in `applyWoundSiteScale`; null = done).
- Stab droplets = GPU instances of 2 hidden low-poly spheres (venous/arterial glossy wet PBR, clearcoat), stretched
  along velocity (volume preserving) each frame. Caps 56 high / 24 smooth. Stab ParticleSystems (round dots) removed.
- After the timeline ends, realtime stab overhang drips + pulsatile jets also use the stretched droplets.
- Delayed withdraw (`animateWithdrawOnly`) replays Phase 3 droplets via `syncStabLiveProgress(..., gateSurface=false)`.

## Mouth Bleeding (stab)
- `recordStabTrauma`: mouth bleeds ONLY for lungs, trachea/bronchus/larynx (name match), heart, stomach, esophagus.
  Head/brain stabs keep nose/ear/eye bleeding but never mouth; liver/spleen/ribcage/neck-region rules removed for stab.
- Mouth drops (Gun + Stab, shared path in `orificeBleedingEngine.ts`): bursts + chin drip-tip drips are seeded per
  event (chin drips: event id + `chinDripSeq`), fall under 9.81 m/s^2 and pre-raycast ONCE (6 chords). A miss retries
  with a small inward nudge toward the torso plane (-mouth normal, horizontal). Catch set = visible outer flesh/mixed/
  clothing incl. clothing-only torsos (`UNKNOWN_Up`); hair/piaodai/ribbon/band/pendant/eye/teeth excluded.
- Hit -> irregular splat `CreateDecal` (localMode, +U = travel, alphaIndex 238, no depth write; flush-disc instance
  fallback on 0 verts). Drops within 1.3 cm of a stain feed it. Heavy hits / fed stains build a surface-walk trickle
  (gravity on tangent plane, re-snapped by 1 short ray/step, stops on ledges / curve-away) revealed via indexCount.
- Stains/trickles: X-Ray alpha via `setOuterShellAlpha`; rewind before the event, reset and bindCharacter dispose them.

## Stab Garment-Shell Entry
- `StabController.pickGarmentShellEntry`: anatomy hit before flesh -> enter through innermost shell <= 6 cm (see WORKLOG).

## Gun Garment Shell + Dress Blood (ballisticsEngine.ts)
- `BallisticsEngine.pickGarmentShellEntry` = stab rule; exit falls back to the farthest outer shell (<= 42 cm).
- Cloth soak decals (core/halo, alphaIndex 230/232, no depth write, disc fallback) + outer drips, f(u); exit mist cone,
  droplets and bullet-tip smear from u >= 0.85 (severity-scaled, hash-seeded). Not yet device-verified (no browser run).

## Stab Decal Layers
- `src/scene/stabDecalLayers.ts` owns stab bruise (skin only) + soaked cloth stains (clothing crossed by stab line).
- All stab decal visuals = f(t) via `CommittedStabWound.applyDecalTimeline` (live + replay) x X-Ray shell alpha.
- zOffset: bruise -2 < wound slit -4 < blood stain/trail/mouth stains -6. Never scale CreateDecal meshes.

## Recently Modified Files
- Kill-Cam: `killCamController.ts`, `killCamTargets.ts` (new); hooks in `BallisticsSceneManager.ts`, `ballisticsEngine.ts`,
  `stabController.ts` (read-only getters + playback dt scale), `hud.ts` (button + mount), `styles/main.css`.
- `src/scene/stabHemodynamics.ts` (new), `src/scene/bloodSystem.ts`, `src/scene/stabController.ts` (+ shell entry)
- `src/orificeBleedingEngine.ts`, `src/scene/BallisticsSceneManager.ts` (hitOrganIds to blood, X-Ray -> mouth stains)

## Protected & Do-Not-Break Rules
- Preserve mobile viewport layout and touch controls.
- Do not modify or delete critical static assets or core deploy configs unless requested.
- Protected: `public/models/*.glb`, `vite.config.ts` (`base: './'`), `tsconfig.json`, `.github/workflows/deploy.yml`, `index.html`.
- Do not touch `src/config/weaponsConfig.ts` / weapon files for character work.
- Gun/slash blood paths untouched (shared `spawnSpatterBurst` still used there; collision only for stab mouth drops).

## Known Issues / Risks
- Airborne stab droplets ignore body collision (only mouth droplets collide); they die at the floor / lifetime.
- Bloodsystem `update(dt)` uses real dt during slow-mo replay (pre-existing): droplets fall at real-time speed.
- `Zhezhi_anatomyV1.glb` has no `BONE_Skull` -> head shots never register `brain`.
- Trachea is detected by structure name (`trachea`/`bronch`/`larynx`); no `OrganId` exists for it.
- `mixed` texel test is heuristic: pale/pink garments may count as skin (affects cloth vs skin stain alpha).
- Draco decoder loads from `cdn.babylonjs.com` (headless tests must route it to `node_modules/@babylonjs/core/assets/Draco`).

## Immediate Next Step
- Device check mouth blood (Gun + Stab, Chisa/Zhezhi/Qingxiao): chin drips land on collarbone/chest/dress, stains
  are irregular, trickles run DOWN the contour; X-Ray fades them; rewind/reset removes them.
- Device check stab (katana + knife): blade clean before contact, coats tip-up while thrusting, stays bloody on
  pullout, scrub back cleans it; no blood on guard; slash/idle blade clean. Shader compile errors in console = check
  the regex anchor after a Babylon upgrade.
- Device check white outfit: cloth patch grows slowly, widens fast after withdrawal with down streams (verify streams
  run DOWN; if up, flip the u sign in `buildClothWickMap`).
- Device check Qingxiao gun chest shot (X-Ray OFF): entry on dress, soak + drips, exit mist; scrub back hides all.
- Device check Kill-Cam at 390px: 🎥 fits in bar; gun shot follows + slows at penetration; scrub is deterministic;
  stab 3/4 entry -> depth arc -> pullback; drag pauses; Reset/char/weapon switch restore the exact prior view.
- Device check on Qingxiao/Zhezhi with X-Ray OFF: stab chest through the dress -> dress soaks, mouth blood.
- Device check: stab chest (lung/heart) -> scrub t: no spray at contact, slow drops mid, release on withdraw;
  mouth drops leave small glossy stains on sternum/clothing; X-Ray slider fades them; rewind removes them.
- Stab abdomen (liver only) -> confirm NO mouth bleeding; stab stomach -> venous hematemesis.
