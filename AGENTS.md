# Project Rules for AI Agents

## 1. Session Start Protocol (Mandatory Before Editing)
1. Read `HANDOFF.md` for current state, active risks, and next steps.
2. Run `git fetch origin` and check `git status` and `git log -n 5 --oneline`.
3. Create a fresh branch from the latest default branch (`main`):
   - Format: `agent/<type>-<short-slug>` (e.g., `agent/fix-mobile-hud`, `agent/feat-camera-clamp`).
   - NEVER commit or push directly to `main`.
4. Do NOT scan the entire codebase. Use the Project Map below and `git diff` to open only relevant files.

## 2. Project Map
- `index.html` — Vite entry HTML (viewport meta, app root).
- `src/main.ts` — App bootstrap.
- `src/scene/` — Babylon.js scene: character/organ loading, ballistics, slash/stab, weapons, blood.
- `src/config/` — Character/model config (`characters.ts`, `modelsConfig.ts`, `calibration.json`).
- `src/ui/hud.ts` — HUD and mobile touch controls.
- `src/styles/` — Global CSS (responsive/mobile layout).
- `src/*.ts` (root) — Physics/trauma engines (organ physics, dismemberment, bleeding, audio).
- `src/audio/`, `src/data/`, `src/medical/`, `src/types/` — Audio, static data, medical models, shared types.
- `public/models/` — GLB assets (characters, katana, pistol). Protected.
- `scripts/inspect-glb.mjs` — GLB inspection tool (`npm run inspect:glb`); output in `docs/`.
- `vite.config.ts`, `tsconfig.json` — Build config (`base: './'`). Protected.
- `.github/workflows/deploy.yml` — GitHub Pages deploy on push to `main`. Protected.

## 3. Quality Commands
- **Install:** `npm ci`
- **Typecheck:** `npx tsc --noEmit`
- **Lint:** N/A (not configured)
- **Build:** `npm run build` (runs `tsc --noEmit && vite build`)
- **Live URL:** `https://kantrisontikun-coder.github.io/anatomy-sim-v2/` (inferred from Pages workflow)

## 4. Hard Guardrails (NEVER Violate)
- **Mobile UI Guard:** Never break responsive layouts, viewport scaling, or mobile touch controls/buttons. Verify CSS/UI changes do not cause overflow or overlap on narrow mobile screens.
- **Asset & Config Guard:** Never modify, rename, move, or delete critical static assets (media, 3D models, textures, audio, fonts) or core build/deployment config files unless explicitly instructed by the user.
- **Scope Discipline:** Keep changes strictly focused on the assigned task. Do not refactor unrelated files.

## 5. Definition of Done (Pre-Push Gate)
Before finishing ANY task, execute in order:
1. Run **Typecheck**, **Lint** (if configured), and **Build**. ALL must pass with zero errors. If any fail, fix them before committing.
2. Re-check `git diff --stat` to confirm no unintended changes to mobile layout, assets, or config files.
3. Sync/check against latest `origin/main` to avoid conflicts in `HANDOFF.md` and `WORKLOG.md`.
4. Overwrite `HANDOFF.md` with the latest state (strictly under 100 lines).
5. Prepend a concise entry at the top of `WORKLOG.md`.
6. Commit using Conventional Commits (`feat:`, `fix:`, `refactor:`, `chore:`, `docs:`) and push the feature branch to GitHub.
7. Open a Pull Request into `main` using `gh pr create` with the worklog summary as the PR body. If `gh` CLI is unavailable, output the direct GitHub compare/PR URL (`https://github.com/<owner>/<repo>/compare/main...<branch>?expand=1`).
8. End your final chat reply with the **Review Card**:
   - Summary of changes + changed files
   - Verification status (Build / Typecheck / Lint / Mobile & Asset check)
   - Manual test checklist (2-4 concrete things to verify)
   - Commit hash, PR link, and Live URL
