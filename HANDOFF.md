# Handoff State
- **Last Updated:** 2026-12-06
- **Base Commit:** `aaf0229` (origin/main)
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`; Vite warns about >3 MB chunk)
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Latest Fix: False "bone hit" on abdominal stabs (src/scene/stabEngine.ts only)
- Cause: bone hits aggregated per mesh (merged skeleton mesh spans ribs/spine/pelvis). Stray lateral blade-edge
  rays set the bone entry depth at a shallow side bone; `hitCount >= 35% of rays` counted as a core impact; bone
  beyond blade length still arrested the stab. Name-fallback regex also matched substrings (e.g. "bone" in any name).
- Fix: bone intervals re-anchor to core rays (|offset| <= 0.75 cm: `coreEntryDepthCm/coreExitDepthCm`); core impact =
  a core-ray triangle hit only (`centerHitCount > 0`); bone with entry >= blade length is dropped (unreachable);
  a deep stab reaching the lumbar spine stops at its true soft-tissue depth. Fallback regex now word-bounded.
- Untouched: wound slits, 3-phase f(t), blade blood coat, X-Ray, dispose(). Not browser-verified (tsc + build only).

## Current Focus: Unified forensic wound & blood pipeline (Gun + Stab, front & back)
### One path per concern (no duplicates)
- Rivulets (skin AND garment, Gun AND Stab, entry AND exit): `SurfaceBloodFlow` in `src/scene/clothBloodFlow.ts`
  with `rivuletPreset(kind, severity)` (entry 1-2 streams ~1.8-2.9 mm, exit 2-3 fuller/branched).
  - Skin: built by `bloodSystem.createWoundSite` (firearm/stab only), rim = opening radius x1.35 (gun: from
    `permanentCavityMm`; stab: 8.5 mm). Garment hits (`surfaceType === 'cloth'`) build NO skin site visuals.
  - Garment: `ballisticsEngine.buildClothSoak` / `StabDecalLayerSet` (outermost garment layer).
  - Trace: inward probe must be within gap tol (4.5 mm + 2.5 mm) of the guess, normal dot > 0.45, chord midpoint
    re-raycast within 4.5 mm; surface normal n.y < -0.42 (under-bust/buttock/hem/chin) -> stop + falling drops.
- Wound openings: Gun = `FirearmWoundVisuals` (entry decal + halo, exit morphology decal + halo, fouling);
  Stab skin = `bladeBuilder.createWoundDecalMesh` + `getCachedStabWoundMaterial`; Stab garment = tear layer in
  `stabDecalLayers.ts`. Legacy gun flat entry disc / bloodSystem hematoma plane / bloodSystem cloth disc removed.
### 3-layer hierarchy (renderingGroupId never changed; translucent layers disableDepthWrite)
- Gun skin: halo 240 (z -2) < fouling 242 (-3) < rivulets 245 (-4) < entry/exit opening 250 (-6).
- Gun cloth: soak 232 (z -3, torn hole painted as its opaque core) < flows 234 (-4), flows start >= 1.8x tear radius.
- Stab: bruise 200 (-2) / cloth soak 205 (-3) < flows + skin rivulets 215 (-4) < skin slit 230 / fabric tear 232 (-6).
- Mouth chest stains 238, trickles 236 (unchanged).
### Palette (`bloodPalette.ts`)
- freshFlow `#6c0912`, woundCore `#3a040b`, clothSoak `#5a0a13` (soak alpha peak ~0.72 so prints/folds show),
  arterial `#860c16`, freshRim `#a8141f`, abrasion `#7c2e22`. Ribbon edges = lighter, low-alpha (thin film).
### Determinism / X-Ray / dispose
- Gun skin rivulets: `syncLatestShotProgress(u)` sets `liveDripProgress = f(u)` (older shots = 1); no dt growth.
- Stab: while `timelinePhaseFrac !== null` the base is the constant `timelineBaseProgress` (pure f(t));
  real-time growth only after the timeline ends.
- X-Ray: `BallisticsSceneManager.setXRayMode` -> `bloodSystem.setOuterShellAlpha(skin)`, gun
  `woundVisuals.setShellAlpha(skin)`; gun channel + temp cavity are X-Ray only, alpha rises as the shell fades.
- Dispose: `bloodSystem.disposeWoundSite` (meshes + flows + root), `FirearmWoundVisuals.disposeGroup` (entry/halo
  decals), `StabDecalLayerSet.dispose` (tear mesh/material/texture).
### Gun exit-cone fix (all firearms)
- Channel tube: rings span y in [inset, 1-inset] of the chord, both ends necked (0.3x), radius <= 0.16 x chord.
- Temp cavity radius <= 0.45 x chord. Exit mist cone alpha 0.07, gone by exitT 0.55; mist drops by 0.7; spray /
  post-exit tail (now pale translucent tracer) by 0.6-0.65. Exit tent = <= 6 mm skin mound.
### Stab
- Slit texture: crisp fusiform (no broad halo), length ~ blade width (decal 1.24x/1.32x width, slit = 80%),
  gape from `preset.thicknessCm` (quantised, part of the material cache key), blunt spine for single/serrated.
- `CommittedStabWound.hasExit` (= `isValidatedExitWound`) drives exit timing + exit layers, so rear garment-shell
  exits (Qingxiao `UNKNOWN_Up`, Zhezhi dress) get an outward tear + soak + streams even without a skin slit.
### Face (`orificeBleedingEngine.ts`)
- Shock IV weights: mouth_right (+ mouth_left at shock >= 0.7) only. Narrower ribbons, no mouth_center satellite,
  no straight-down off-surface fallback, chin overhang at gDotN > 0.5, snap <= 9 mm; centre stream hidden when
  both corners bleed. Mouth-drop chest stains: conformal CreateDecal only (flat disc fallback removed).

## Character coverage (code-level reasoning, not device-verified)
- Chisa (bare skin + bikini on mixed atlas): skin entry/exit decals + skin rivulets (streams may run onto garments).
- Zhezhi (layered dress): skin wound under dress (hidden), garment soak + tear/torn core + garment streams.
- Qingxiao (`UNKNOWN_Up` shell): garment-shell entry/exit -> soak + tear (stab) / torn core (gun) + streams.

## Protected & Do-Not-Break Rules
- Preserve mobile viewport layout and touch controls. Kill-Cam, Slash mode and HUD untouched.
- Protected: `public/models/*.glb`, `vite.config.ts` (`base: './'`), `tsconfig.json`, `.github/workflows/deploy.yml`, `index.html`.
- Do not touch `src/config/weaponsConfig.ts` / weapon files for character work.

## Known Issues / Risks
- Not browser-verified (per request). Watch: skin rivulet raycast cost on shotgun volleys (<= 5 sites, 1-2 streams,
  ~3 rays/step); canvas `filter: blur` on halo textures is ignored on old Safari (radial mask still feathers).
- Contact-range gas-torn stellate entry from the removed flat disc is gone; soot/stipple come from the fouling decal.
- Stab skin slit is not drawn on skin under a garment shell (hidden there; visible only as garment tear).
- Airborne stab droplets ignore body collision; replay droplets fall at real-time speed (pre-existing).
- `Zhezhi_anatomyV1.glb` has no `BONE_Skull`; trachea detected by name only (pre-existing).
- Draco decoder loads from `cdn.babylonjs.com` (headless tests must route it to node_modules).

## Immediate Next Step
- Device check (X-Ray OFF then slider): Gun pistol/DE .50AE oblique/rifle/shotgun on Chisa chest + back exit: small
  dark entry with collar + faint halo, thin rivulet below rim, larger ragged exit, no red cone/channel outside.
- Stab katana through torso on all 3 characters: crisp slit (skin) / dark cut on translucent soak (garment), rear
  exit slit or tear facing outward, rear streams stop at buttock/hem overhangs; scrub back/forward exact.
- Shock IV face: 1-2 lip-corner trickles ending at chin; no under-eye/cheek dashes; chest drops only on surface.
