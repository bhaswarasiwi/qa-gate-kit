# Changelog

## 0.3.0 (Unreleased)

### Breaking
- **Default CLI output is now `agent` mode (1–2 lines)** on non-TTY stdout (`check`, `doctor`, `install`). Use `--verbose` for full output or `--json` for machine-readable output.
- **`state.json` schema v2:** keyed by `<ide>:<sessionId>` (`{ schemaVersion: 2, sessions: {} }`). Older state files reset on first run.
- **Hook commands include `--ide <id>`.** Legacy commands without `--ide` remain supported via `unknown:<sessionId>`.
- **`C002` is now an error in `--ci`** ("No commands configured or run" fails CI gates).
- **`.qa/.version` added:** `install` writes `.qa/.version`; `update` reads it (or falls back to `0.0.0` with a warning when upgrading pre-0.3.0 repos).
- **`P001` → `P003` (`warn`) for uncommitted `qa.config.json`, `.qa/scope.json`, `.qa/task.json` in worktree** (`P001` remains `error` in CI and for `.qa/qa.mjs`). `P001`/`P002` messages now point to the human CLI.

### Added
- `qa.mjs update --from <kit>` (`--dry-run`, `--force`, `--ide`) with dynamic `engine/` + `skill/` diffing and automatic backup to `.qa/run/backup-<ts>/`. Human-only (`B001` blocks agents).
- `doctor` `version` row checking `.qa/.version` against `engine.VERSION`.
- `docs/upgrade.md` documenting both `0.2.0 → 0.3.0` and `0.3.0+` upgrade paths.
- `qa.mjs config` CLI (`show`, `allow-design`, `allow-secret`, `allow-dep`, `allow-protected`, `remove-allow`) with atomic write, `.qa/run/qa.config.json.bak` backup, and `.qa/run/allow-audit.jsonl` audit trail. Human-only; agent blocked from calling it (`B001`).
- `protectedAllow` in `qa.config.json` (unlocks non-gate paths like `.github/workflows/ci-windows.yml` while keeping core gate files `qa.config.json`, `.qa/**`, `.github/workflows/qa-gate*.yml` un-bypassable).
- Interactive security level prompt on TTY `install` (and `--security strict|balanced|relaxed` flag).
- `docs/human-workflow.md` for solo/non-technical users.
- `context --active --json` for agents (active areas only, omitting `sources`, `capabilities`, `orphanAreas`, and `task.note`).
- `.qa/run/checks/<ts>-<hash>.txt` (max 5) and `.qa/run/last-check.txt` (plain copy) on `check --run`, plus `.qa/run/last-install.json`.
- `C003` (`gateWaivers`) explicitly excludes `.qa/` and `*.md`/`*.mdx`/`*.txt`/`*.rst`/`*.adoc`.
- `doctor` repairs legacy `$CLAUDE_PROJECT_DIR` hook commands with a warning.

### Fixed
- `target` fallback inference from changed file extensions (`CTX-08`) plus `targetHint`.
- Doc-only areas (`docs/**`, `**/*.md`) no longer inherit the root `package.json` language (`CTX-09`).
- `orphanAreas` detects declared areas whose base paths do not exist (`CTX-10`).
- `install` no longer copies `skill/qa-gate/evals/` into target repos (`INS-02`).
- `formatReport` groups repeated findings by code (`FMT-01`).
- Workflow templates add `--verbose` to `check --ci --run`; unmodified `v0.2.0` workflows auto-upgrade by SHA1 match.

## 0.2.0

### Fixed
- **Hook never fired on Linux/macOS.** The POSIX adapter quoted the whole string `.qa/qa.mjs hook pre-tool` as one shell word, so Node exited 1 (non-blocking) and every gate was bypassed. The command is now `node .qa/qa.mjs hook ...` on every platform.
- **`doctor` reported a false green.** It called Node on the script directly. It now runs the exact command stored in `.claude/settings.json` through a shell.
- **`install`/`init` did not repair old settings.** Hook commands written by 0.1.0 are rewritten; the merge stays idempotent.
- **Bash hook bypasses.** Token-aware analysis replaces regex-only rules: `git commit -n/-nm/-anm`, `;` inside a message, `git -c core.hooksPath=...`, `git config core.hooksPath`, `HUSKY=0`/`SKIP=`, `bash -c`, `git push +ref / -fu / --mirror`, writes to protected paths via `python`/`node`/`dd`/`truncate`, `rm -rf ..`. Legit commands that mention these words in a message are no longer blocked.
- Protected paths match case-insensitively (macOS/Windows).
- Stop hook no longer loops forever once the retry budget is spent (releases with a loud message when `stop_hook_active`).

### Changed
- `SKILL.md` rewritten: core loop first, reasons for each rule, "what a pass does not mean" (`C002`, manual targets, engine unavailable), false-positive protocol, one language. New `references/verify.md` (repro-first, spec-derived tests, flaky handling, honest "not verified").
- AGENTS block: "A hook denial is final: do not route around it."

### Added
- Tests HK-01..HK-06 (76 total). Five of them fail on 0.1.0 by design.
- `skill/qa-gate/evals/`: four cases in skill-creator format (with/without-skill comparison). Fixtures validated; model runs not executed.
