# Handoff State
- **Last Updated:** 2026-12-05
- **Base Commit:** `8f630eb` (origin/main)
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`; Vite warns about >3 MB chunk)
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Current Focus: Kill-Cam (wound follow-cam, Gun + Stab)
- `src/scene/killCamTargets.ts`: read-only `KillCamWoundTarget[]` (cloned entry/exit/dir/depth/t/playing) built from
  `BallisticsEngine.getKillCamTargets()` (all accumulated hitting shots) and `StabController.getKillCamTargets(liveT)`.
- `src/scene/killCamController.ts`: Auto-Follow pose = pure f(t) keyframes (radius = fraction of character height,
  min 0.16H; beta clamped [0.25, PI-0.25]; shortest-angle alpha; near-vertical dir -> fallback side axis). Views:
  follow / entry / exit / side; `< i/N >` cycles wounds. Drag > 4px / pinch / wheel pauses (manual orbit); scrub,
  Play/Replay, `ตามวิถี`, or a new shot/stab resumes. Live playback slow-mo = dt x0.35 from contact (speed only).
- Saves/restores alpha, beta, radius, target, radius/beta limits, minZ (0.015 while on), and `camLerpTarget`.
  `killCam.deactivate()` on toggle OFF, `resetAllShots`, `setCharacter`, `setWeapon`, `setSimulatorMode`, `setCameraPreset`.
- UI: `#btn-killcam` (🎥) in `#replay-scrubber-bar`; pill `.killcam-pill` mounted by `mountKillCamUi` above the bar.
- Stab live thrust itself is not slowed (only stab replay + gun playback). Slash: no targets.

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
- Stab mouth bursts are seeded per wound (identical on every replay) and spill downward (speed x0.4).
- Each stab mouth droplet is pre-raycast ONCE at spawn (3 chord rays along its parabola, `multiPickWithRay` against
  outer flesh/mixed/clothing meshes, head/face hits ignored) -> on landing it becomes a small glossy stain instance
  flush on the hit surface (oriented to normal, elongated along travel), parented to `subjectRig`.
- Stains: 2 materials (skin vs cloth) whose alpha follows X-Ray shell opacity (`setOuterShellAlpha`, wired in
  `BallisticsSceneManager.setXRayMode` via `computeOuterShellAlpha`). FIFO cap 28 / 14 smooth. Rewind before the
  event clears its stains; reset/bindCharacter clear all; dispose frees mats/texture/base meshes.

## Stab Garment-Shell Entry (clothed models)
- `StabController.pickGarmentShellEntry`: if the aim ray hits organs/bones BEFORE any flesh, the body there is only a
  garment shell (Qingxiao chest `UNKNOWN_Up`); entry = innermost character shell mesh within 6 cm in front of the
  anatomy. Before: entry fell on the BACK skin (no organs, hidden blood). Verified X-Ray OFF (headless):
  Qingxiao entry `UNKNOWN_Up` -> lungs+ribcage, exit back skin, 3 decal layers, mouth stains visible;
  Zhezhi entry `char_zhezhi_12` (mixed) -> liver+lungs, entry/exit decals, trickle on dress, mouth stains.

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
- Device check Qingxiao gun chest shot (X-Ray OFF): entry on dress, soak + drips, exit mist; scrub back hides all.
- Device check Kill-Cam at 390px: 🎥 fits in bar; gun shot follows + slows at penetration; scrub is deterministic;
  stab 3/4 entry -> depth arc -> pullback; drag pauses; Reset/char/weapon switch restore the exact prior view.
- Device check on Qingxiao/Zhezhi with X-Ray OFF: stab chest through the dress -> dress soaks, mouth blood.
- Device check: stab chest (lung/heart) -> scrub t: no spray at contact, slow drops mid, release on withdraw;
  mouth drops leave small glossy stains on sternum/clothing; X-Ray slider fades them; rewind removes them.
- Stab abdomen (liver only) -> confirm NO mouth bleeding; stab stomach -> venous hematemesis.
