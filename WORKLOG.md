# Agent Worklog
> Newest entries at the top. Each entry mirrors its corresponding Pull Request.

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
