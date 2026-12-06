# AGENTS.md

Rules for AI coding agents working inside the `qa-gate-kit` repository:

1. **Run tests after every change:** `npm test` (`tests/qa.test.mjs` + `tests/adapters.test.mjs`) and `node scripts/run-evals.mjs` must pass.
2. **Never delete or weaken tests:** If behavior changes intentionally, update tests to cover the new contract.
3. **Keep `skill/qa-gate/` lean:** Do not add documentation essays or changelogs inside `skill/`; `SKILL.md` and `references/` are subject to strict token budgets checked by `doctor`.
4. **Honest claims only:** Never mark an IDE or model evaluation as verified in `README.md` or `CHANGELOG.md` without an actual run.
5. **Single source of truth:** Keep `AGENTS_BLOCK` in `engine/adapters/interface.mjs` synchronized with `templates/AGENTS.block.md` (verified by `ADP-INT-06`).
