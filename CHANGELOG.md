# Changelog

## [Unreleased]

### Fixed
- **Rust `gateTestIntegrity` false positive:** adding `#[test]` is no longer flagged as `T002`; invalid attribute regexes (`#[unsafe]`, `#[build]`, `#[todo!]`, `#[unimplemented!]`) removed.
- **`gateDepsOnline` ecosystem guard:** explicitly restricted to `npm` and `pypi` instead of routing unsupported ecosystems to PyPI.
- **`schema/qa.config.schema.json`:** `limits.maxRetries` aligned to `minimum: 0`.
- **Docs alignment:** `package.json` bumped to `0.2.0`; `README.md` test count and IDE status table updated; `SKILL.md` / `context.md` / `rust.md` reconciled.

### Added
- **Multi-IDE adapter architecture (`engine/adapters/`):** `interface.mjs`, `detect.mjs`, `claude-code.mjs`, `opencode.mjs`, `antigravity.mjs`, `cursor.mjs`, `cline.mjs`, with canonical `normalizePreToolInput` and adapter-aware `protected` globs / `doctor`.
- **`C008` warning:** `validateConfigWarnings()` warns on unknown fields in `qa.config.json`.
- **Cross-OS tooling:** `scripts/run-evals.mjs` (Node.js eval fixture validator) and `templates/qa-gate-multi-ide.yml` (3-OS CI matrix template).
- **Tests:** `tests/adapters.test.mjs` (`ADP-INT-01..05`) and F1 regression tests (`85/85` passing). Live IDE verification for Claude Code, OpenCode, Antigravity, and multi-model eval runs remain pending.

### Deprecated
- Re-exports `AGENTS_BLOCK`, `HOOKS`, `WORKFLOW`, `mergeSettings` from `engine/qa.mjs` (import from `engine/adapters/` instead; scheduled for removal in `0.4.0`).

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
