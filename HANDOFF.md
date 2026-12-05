# Handoff State
- **Last Updated:** 2026-12-05
- **Base Commit:** `7cc5aa2` (origin/main)
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`; Vite warns about >3 MB chunk)
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Current Focus: Clothed-body blood (Gun + Stab) - `src/scene/clothBloodFlow.ts` (new, shared)
- `FabricWickStain` / `buildFabricWickMap` + `paintFabricWick`: per-texel arrival threshold (domain-warped multi-octave
  noise front, gravity-biased, fibre fingers, optional ragged torn core + late splatter); wet PBR roughness 0.11-0.12;
  wicking = quantised canvas repaint over t/u (never mesh scaling). Gun: ONE stain per garment site (old core+halo
  discs and `createClothSoakTexture` removed), alphaIndex 232. Stab: same map (canvas streams removed).
- `SurfaceBloodFlow`: 3-5 streams from the soak's lower rim, traced ONCE at build: each 1.5 cm step = inward probe
  (-normal) at the gravity-tangent guess, fallback straight -Y probe; lift 1.6 mm along the normal. Width taper +
  noise + gravity beads + 0-2 side forks; reveal = sub-mesh `indexCount` + head bead (pure f(progress)).
  Hem/overhang -> velocity-stretched falling drops -> splat on legs (then a leg continuation stream) or floor (y 0.003).
- Gun: `p.clothFlows` (outermost garment only, leading 1-2 pellets), window u 0.5..1 (exit 0.9..1); length
  (0.16 + 0.62 sev) x1.25 heavy. Stab: entry/exit flows on outermost cloth hit, progress = soak frac (0.36..1).
- X-Ray: gun `setXRayMode` + stab `setOuterOpacity` -> `setShellAlpha`. Dispose: gun `disposeSingleShotVisual`,
  stab `StabDecalLayerSet.dispose` (root TransformNode + material + stain textures).
- Bare skin (Chisa): no garment hits -> no stains/flows (skin blood paths unchanged).

## Previous Focus: Gun exit solver (ballisticsEngine.ts, all guns / every pellet)
- `solveBodyExit(origin, dir, minDist, segLen, pierced)`: forward + reverse `multiPickWithRay` on `isExitShellMesh`
  (isCharacterBody OR garment shell; excludes hair/belts/straps/ribbons/pendants/VFX/organs/bones), hits projected on
  `d = dot(p - origin, dir)`, dedup 0.4 cm, depth walk (normal.dir > 0 leaves, < 0 enters, unknown = parity) ->
  first exit of the pierced volume (min thickness 0.6 cm); clothing <= 2.5 cm behind it is crossed with it.
  NEVER spans an air gap to a T-pose arm/hand/skirt. Re-run after bone deflection from `secStart` along `finalDir`.
- Safety net (non-watertight GLB): far side of the pierced entry (sub)mesh AABB, capped before the next entering
  surface and at 42 cm.
- Invariants: organ spans/drag/lodging only in `[0, dExit)`; a stop at `d >= dExit` -> through-and-through with
  `exitPoint` (exit decal, mist, Kill-Cam `ออก`). Channel = true lengths; temp cavity clipped to `[entry, end]`.
- Previous: stab blade wet blood coat + cloth wicking (`bladeBloodCoatPlugin.ts`, `stabDecalLayers.ts`; see WORKLOG).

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
- Stab mouth bursts are seeded per wound (identical on every replay) and spill downward (speed x0.4).
- Each stab mouth droplet is pre-raycast ONCE at spawn (3 chord rays along its parabola, `multiPickWithRay` against
  outer flesh/mixed/clothing meshes, head/face hits ignored) -> on landing it becomes a small glossy stain instance
  flush on the hit surface (oriented to normal, elongated along travel), parented to `subjectRig`.
- Stains: 2 materials (skin vs cloth) whose alpha follows X-Ray shell opacity (`setOuterShellAlpha`, wired in
  `BallisticsSceneManager.setXRayMode` via `computeOuterShellAlpha`). FIFO cap 28 / 14 smooth. Rewind before the
  event clears its stains; reset/bindCharacter clear all; dispose frees mats/texture/base meshes.

## Stab Garment-Shell Entry
- `StabController.pickGarmentShellEntry`: anatomy hit before flesh -> enter through innermost shell <= 6 cm (see WORKLOG).

## Gun Garment Shell + Dress Blood (ballisticsEngine.ts)
- `BallisticsEngine.pickGarmentShellEntry` = stab rule; exit falls back to the farthest outer shell (<= 42 cm).
- Cloth soak = fabric-wick stain + surface flows (see Current Focus); exit mist cone, droplets and bullet-tip smear
  from u >= 0.85 (severity-scaled, hash-seeded).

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
- Device check Qingxiao/Zhezhi abdomen gunshot + stab (X-Ray OFF): ragged stain (no oval), streams run DOWN the
  dress/skirt, drip off the hem onto legs/floor; scrub back removes; X-Ray slider fades; no clipping. Watch build
  cost of the stream raycasts on shotgun / mobile (reduce STEP count or streams if a hitch shows).
- Device check exit solver: waist / ribs / limb / angled T-pose shots (pistol, SMG, rifle, sniper, shotgun) ->
  exit pin + `ออก` button, no red channel/cavity in air; low-energy pistol into thick torso still `ฝังใน`.
- Device check stab (katana + knife): blade clean before contact, coats tip-up while thrusting, stays bloody on
  pullout, scrub back cleans it; no blood on guard; slash/idle blade clean. Shader compile errors in console = check
  the regex anchor after a Babylon upgrade.
- Device check Qingxiao gun chest shot (X-Ray OFF): entry on dress, soak + drips, exit mist; scrub back hides all.
- Device check Kill-Cam at 390px: 🎥 fits in bar; gun shot follows + slows at penetration; scrub is deterministic;
  stab 3/4 entry -> depth arc -> pullback; drag pauses; Reset/char/weapon switch restore the exact prior view.
- Device check on Qingxiao/Zhezhi with X-Ray OFF: stab chest through the dress -> dress soaks, mouth blood.
- Device check: stab chest (lung/heart) -> scrub t: no spray at contact, slow drops mid, release on withdraw;
  mouth drops leave small glossy stains on sternum/clothing; X-Ray slider fades them; rewind removes them.
- Stab abdomen (liver only) -> confirm NO mouth bleeding; stab stomach -> venous hematemesis.
