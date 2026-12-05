# Handoff State
- **Last Updated:** 2026-12-05
- **Base Commit:** `469a271` (origin/main)
- **Build Status:** Passing (`npx tsc --noEmit` + `npm run build`; Vite warns about >3 MB chunk)
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## Current Focus & Recent Milestone
- Central weapon registry `src/config/weaponsConfig.ts` is now the single source of truth for every weapon:
  model file, markers, rotation offset, real-world length, handling (recoil/flash/hold), and full physics.
- `data/weapons.ts`, `scene/bladePresets.ts`, `scene/slashWeapons.ts` derive their tables from it (engine API unchanged).
- 9 weapon GLBs in the menu: firearms (Glock 19, M1911 → legacy `weapon_pistol.glb`; Desert Eagle, M4A1, M24, R870)
  and melee (Flip knife, KA-BAR, Machete, legacy Katana).
- `WeaponModelController` keeps one firearm slot and one melee slot; switching loads the new GLB and disposes the
  old one (meshes/materials/textures/animation groups). Verified: scene mesh count returns to baseline.
- Modern GLBs: forward from markers (`BladeBase→BladeTip`, origin→`MuzzlePoint` flattened onto the bore axis), up = Blender +Z,
  global/per-weapon `rotationOffsetDeg`. Muzzle flash/trajectory originate at `MuzzlePoint`.
- Measured `BladeBase→BladeTip` length overrides `bladeLengthCm` (stab depth / slash reach) when plausible (0.6–1.5× config).

## Recently Modified Files
- `src/config/weaponsConfig.ts` (new), `src/scene/weaponModelController.ts`, `src/scene/BallisticsSceneManager.ts`
- `src/data/weapons.ts`, `src/data/ammoTypes.ts`, `src/scene/bladePresets.ts`, `src/scene/slashWeapons.ts`, `src/types/index.ts`
- `src/ui/hud.ts` (menu built from config, grouped), `src/dismembermentEngine.ts` (sever thresholds for flip_knife/kabar)
- `public/models/weapon_machete .glb` → `weapon_machete.glb` (rename approved by user)

## Protected & Do-Not-Break Rules
- Preserve mobile viewport layout and touch controls.
- Do not modify or delete critical static assets or core deploy configs unless requested.
- Protected: `public/models/*.glb`, `vite.config.ts` (`base: './'`), `tsconfig.json`, `.github/workflows/deploy.yml`, `index.html`.

## Known Issues / Risks
- New GLBs do NOT fully match the stated export standard (checked via glTF JSON):
  - All are ~0.27 m long (M24/R870/M4A1/Machete are not real metres) → auto-rescaled to `overallLengthM`, console warns.
  - Tip axis differs between files (most point Blender −Y; machete +Y) → handled by marker-derived forward.
  - `BladeBase` sits at z=−0.06 (handle butt) in flip knife / KA-BAR → measured length rejected, config length used.
  - Fix: re-export from Blender per the standard, then the warnings disappear (no code change needed).
- Draco decoder loads from `cdn.babylonjs.com` (headless tests here must route it to `node_modules/@babylonjs/core/assets/Draco`).
- Slash edge orientation (edge −Z) of new blades only verified visually in idle stance.

## Immediate Next Step
- User review of weapon visuals on mobile; re-export GLBs if exact sizes/BladeBase are desired.

## Latest (agent/fix-xray-glow-zhezhi)
- GlowLayer disabled (bullet glow gone); organ emissive zeroed on load. Zhezhi mesh names reuse Qingxiao config (untested in-browser).
