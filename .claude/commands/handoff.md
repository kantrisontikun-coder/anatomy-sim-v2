Execute the mandatory project close-out and handoff workflow defined in `AGENTS.md`. Optional task note: $ARGUMENTS

Follow these steps strictly in order:
1. **Inspect Delta:** Run `git status` and `git diff --stat` to review all modified files. Verify you are NOT on `main` (if on `main`, create and switch to `agent/<type>-<short-slug>` first).
2. **Guardrail Audit:** Confirm no unintended edits/deletions were made to static assets, core config files, or mobile UI layouts/touch controls.
3. **Quality Gates:** Run the Typecheck, Lint (if configured), and Build commands listed in `AGENTS.md`. Stop and fix any errors before proceeding. Do NOT commit broken builds.
4. **Update `HANDOFF.md`:** Overwrite `HANDOFF.md` with the latest state (strictly under 100 lines: Date, Commit/Branch, Build status, Live URL, What finished, Modified files, Do-Not-Break rules, Known risks, Immediate next step).
5. **Update `WORKLOG.md`:** Prepend a new concise entry at the very top of `WORKLOG.md` (Goal, Changed Files, Verification, Manual Test Checklist, Risks/Notes, Commit/PR/Live URL).
6. **Commit & Push:** Stage changes, commit with a Conventional Commit message (`feat:`, `fix:`, `refactor:`, `chore:`), and push the branch with `git push -u origin <branch>`.
7. **Create Pull Request:**
   - Run `gh pr create --base main --fill` (or pass `--title` and `--body` containing the worklog entry).
   - If `gh` is unavailable or fails, do not block—generate the exact GitHub PR creation URL: `https://github.com/<owner>/<repo>/compare/main...<branch>?expand=1`.
8. **Output Final Review Card** (concise, mobile-scannable):
   - **Summary & Changed Files**
   - **Quality Gate Results** (Typecheck / Lint / Build / Mobile & Asset Guard)
   - **Manual Test Checklist** (2-4 bullet items to verify)
   - **Links:** Commit hash, PR URL, and Live URL (note if deployment updates after PR merge).
