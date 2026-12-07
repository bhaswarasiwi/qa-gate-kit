---
name: qa-gate
description: Run QA gates before any code change is called done: bug fix, feature, refactor, dependency or test/config edit, commit or PR. Not for read-only questions or docs-only edits. Needs .qa/qa.mjs in the project.
---

# qa-gate

Gates run via `node .qa/qa.mjs` and cost 0 model tokens. They exist because you cannot grade your own work reliably: "it looks right" is how unverified code ships. Treat the verdict as binding, except for the false-positive protocol below.

## Loop
1. Orient once per task: `node .qa/qa.mjs context --active --json`. Use `context --json` only if you need to debug detection (sources, capabilities, orphan areas). Work only inside the reported `scope` and `area`. If a value is `unknown`, or you see `C005`/`C007`, stop and ask. Guessing a language, target or permission is how a wrong-environment pass happens.
2. Fixing a bug or touching tests: read `references/verify.md` first.
3. Edit.
4. Verify: `node .qa/qa.mjs check --run`. Fix the cause of each error; use `explain <CODE>` only if unclear. After 3 attempts, or the same findings twice, stop and report.
5. Report (format below). Never say "done" without a passing `check --run` from this turn.

## Hard rules, and why
- Never edit protected paths (qa.config.json, .qa/, CI workflows, .claude/settings*, CODEOWNERS) or `.qa/scope.json` / `.qa/task.json`. The agent being checked must not write the checker's policy.
- Never delete, skip, `.only` or weaken a test, or lower a threshold. A green run you manufactured proves nothing.
- Add a dependency only if the task needs it, confirm it exists, and name it. Invented package names are a supply-chain attack path.
- Never commit secrets or .env files. Never use `--no-verify`, `core.hooksPath` or env switches that skip hooks.
- If a hook denies an action, do not rephrase or route around it (another command, a script, a different tool). A denial is a decision: tell the human what you needed and why.
- Stay in the active area. Backend work stays out of frontend and vice versa, unless `check` activates both (contract change).
- Status changes: `node .qa/qa.mjs transition <machine> <from> <to>` must return ok.

## What a pass does and does not mean
- `C002` or no commands ran: only static gates ran. Report "tests not run", never PASS.
- Targets with `verification: manual` (mobile, desktop, embedded): name the manual check, never PASS. Static gates are not browser verification.
- Engine cannot run (node missing, `MODULE_NOT_FOUND`, hook silent): say so, run from the project root once, and list what is unverified. Never substitute your own judgment for a PASS.
- **P003 (uncommitted config change)**: warn, not error. If you see it, ask the human to commit `qa.config.json` before continuing. Do not try to commit it yourself (it is protected).

## False positives
The scanners are heuristics. If a finding looks wrong, do not dodge it (splitting a literal, renaming, obfuscating). Report code, `file:line` and why you think it is wrong. The human decides: `design.allow` and `secretAllow` are human-owned.

## References: load one each, only for the active area
Profile (`backend.md` or `frontend.md`), language, platform, and target (only when `verification` is not `local`). Read `references/context.md` once per task if a context field is unclear; otherwise skip. Never load a reference for an inactive area.

## Report: max 6 lines, in the human's language, codes verbatim
Areas changed. Last line of `check --run`. New dependencies or none. **Not verified.** Open risks.
