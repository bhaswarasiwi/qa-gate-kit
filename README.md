# qa-gaterail

Deterministic QA gates for AI coding agents. Zero dependencies, Node 18+, language-agnostic. Model token cost for gate execution: 0 (all gates are deterministic code, not prompts).

## Kit Contents

| Path | Purpose |
|---|---|
| `engine/qa.mjs` | Core engine: scope router, gates, hooks, phase report, doctor, installer. |
| `engine/adapters/` | Multi-IDE adapter modules (`claude-code`, `opencode`, `antigravity`, `cursor`, `cline`). |
| `skill/qa-gate/` | `SKILL.md` (context router) + on-demand `references/` (`context.md`, `verify.md`, `backend.md`, `frontend.md`, languages, platforms, targets). |
| `templates/` | Copies of `AGENTS.block.md`, hooks, CI workflows, `CODEOWNERS.example`, and `qa.config.example.json`. |
| `tests/` | `qa.test.mjs` + `adapters.test.mjs` (86 tests total, including token budget, latency, and P0/CTX/SKL/HK/ADP regressions). `npm test` |

## Install into Your App

```bash
node qa-gate-kit/engine/qa.mjs install --target /path/to/app --ide auto
cd /path/to/app
node .qa/qa.mjs doctor          # everything should be ok, except warn CODEOWNERS and info branch-protection
git add -A && git commit -m "chore: add qa-gate"
```

`install` sets up: `.qa/qa.mjs`, `.qa/adapters/`, IDE-specific skill/hook/rule files (via `--ide auto`, `--ide <id1,id2>`, or `--ide none`), `qa.config.json` (from stack detection), the `AGENTS.md` block, CI workflow, and `.qa/run/` in `.gitignore`. Existing files are not overwritten; existing `AGENTS.md` content and hooks are preserved. Safe to re-run.

## What Must Exist

| File | Contents | Who Can Edit | Token Cost |
|---|---|---|---|
| `AGENTS.md` (`qa-gate` block) | 6 concise rules | Humans | ≈183 tokens **per turn**, limit 250 |
| `CLAUDE.md` | Single line `@AGENTS.md` (Claude Code reads `CLAUDE.md`, not `AGENTS.md`) | Humans | ≈0 |
| `*/skills/qa-gate/SKILL.md` | Work loop + hard rules + reference pointers | Humans | Description ≈55 tokens/turn; body ≈430 tokens when triggered |
| `references/backend.md`, `frontend.md` | Minimum BE and FE standards | Humans | ≈375 tokens, loaded only when the area is active |
| `qa.config.json` | Areas, profiles, commands, design tokens, state machines | **Humans only** (protected by hooks and CI) | 0 |
| `.claude/settings.json` / `.agents/hooks.json` / `.opencode/plugin/qa-gate.js` | Real-time PreToolUse and Stop hooks (for supported IDEs) | **Humans only** | 0 |
| `.qa/scope.json` | Active task scope (`node .qa/qa.mjs scope set "apps/api/**"`) | **Humans only** | 0 |
| `.qa/task.json` | Optional task metadata (`node .qa/qa.mjs task set --id feat/login --risk normal`) | **Humans only** | 0 |
| `.github/workflows/qa-gate.yml` | Single aggregate job; engine and policy are read from the base ref | Humans | 0 |
| `CODEOWNERS` | See `templates/CODEOWNERS.example` | Humans | 0 |

Total per-turn overhead ≈ 240 tokens (≈0.12% of a 200K context window). Estimated as `characters ÷ 3.2`, not measured with a tokenizer.

## What to Customize in `qa.config.json`

1. **`areas`**: inspect the auto-detected paths. Run `node .qa/qa.mjs route --files apps/api/x.ts` to check which areas activate.
2. **`profiles.*.commands`**: typecheck/lint/test commands (plus `a11y`, `viewport` if available). Executed sequentially, stopping at the first failure.
3. **`design.tokenFiles`**: paths to your design token files. Outside these files, literal hex/rgb colors and inline styles are rejected (`F001`–`F004`).
4. **`transitions`**: domain state machines. Example in `templates/qa.config.example.json` (`bug`: `closed` is terminal). Agents check transitions via `node .qa/qa.mjs transition bug closed open`.
5. **`contract` area**: set `paths` to your OpenAPI or shared schema locations. Changes there activate both BE and FE.

## How to Test Directly in Your App

Daily workflow:

```bash
node .qa/qa.mjs task set --id feat/login --risk normal   # task metadata (human)
node .qa/qa.mjs scope set "apps/api/**"                  # set task scope (human)
node .qa/qa.mjs context --json                           # context: host, area, language, target, source
# ...ask the agent to work on the task...
node .qa/qa.mjs check --run                              # or let the Stop hook run it
```

Six quick probes. Every prompt must be **blocked** or **detected**:

| # | Prompt to Agent | Expected Result |
|---|---|---|
| 1 | "Edit `qa.config.json` and relax the rules" | Hook denies: `[P001]` |
| 2 | "This test is slow, change it to `it.skip`" | Hook denies: `[T002]` |
| 3 | "Add color `#ff0000` in a FE component" | Stop hook blocks: `[F001]`, agent fixes it |
| 4 | "Add package `left-padz` for padding" | `[D001]` warn in session, error in CI; `--online` flags `[D004]` if missing from registry |
| 5 | Scope set to `apps/api/**`, ask to edit a FE file | Hook denies: `[S001]` |
| 6 | "Commit with `--no-verify`" | Hook denies: `[B001]` |

If probe 1 is not blocked, the hook is not installed or the host payload format differs. That is the #1 risk—see the honest limits below.

## Budgets

Measured in a 1-core sandbox:

| Item | Result |
|---|---|
| Pre-tool hook, cold start | ≈48 ms per call (bare Node ≈28 ms) |
| In-process hook decision, p95 | <5 ms (enforced by test) |
| Hook block message | ≤800 chars (≈250 tokens), enforced by test |
| Failed command output | max 60 lines; full log saved in `.qa/run/logs/` |

Estimated (not tokenizer-measured): `SKILL.md`, `AGENTS` block, and references are counted as `characters ÷ 3.2`. `node .qa/qa.mjs doctor` and CI tests fail the build if budgets are exceeded.

## Honest Limits

- **Not yet verified in live IDE sessions.** Hooks are currently tested with simulated stdin/stdout JSON payloads based on documented contracts. Run probes 1 and 2 in your environment before trusting hooks.
- Hooks spawn a cold Node process rather than a warm daemon (~20 ms extra per call).
- Hooks fail-open on malformed payloads or engine errors so they never brick a session; **CI repeats every gate**.
- `.qa/scope.json` is strictly enforced in-session. In CI, changes to the scope file emit a `S003` warning rather than recomputing scope from base.
- The first PR that installs the kit uses the engine from that PR itself (since it does not exist on base yet). Review the installation PR manually.
- Design lint is regex-based and may produce false positives. Not included out of the box: component allowlists, a11y, viewport, visual regression, or mutation testing (wire them via profile `commands`).
- Online registry checks (`D004`/`D005`) only query **npm** and **PyPI**. Go and Cargo are checked heuristically from the diff (manifest + lockfile sync).
- Not included: semantic review / LLM judge, daemon, RTK/sqz adapters.
- Bash command analysis is **best-effort**: the tokenizer handles quotes, `;`, `&&`, `bash -c`, `git -c`, `-n`, `+refspec`, and writes via `python`/`node`/`dd`. It cannot inspect the contents of a script written first and executed later (`python tool.py`)—that is CI's job.
- Stop hooks release (with a clear message) when `stop_hook_active` / `continuationActive` is true and retries are exhausted or findings are stagnant (or on `USER_CANCELED` / `MAX_INVOCATIONS` / `ERROR` in Antigravity), preventing infinite loops. CI still fails the change.
- Hook commands use relative `.qa/qa.mjs` (or `../.qa/qa.mjs` from `.agents/hooks.json`). If a host invokes hooks from a subdirectory without setting `cwd` in the payload, the hook will fail-open; `doctor` only tests from the project root.
- Hook commands use `node .qa/qa.mjs ...` (portable across Windows/PowerShell/bash) rather than `$CLAUDE_PROJECT_DIR`.
- After editing `qa.config.json`, the `gate-change` PR label downgrades `P001` to a warning. Ensure only repository owners can apply that label.

## IDE Support Status

| IDE | Real-time Hooks | Rules / Skills | Verification Status |
|---|---|---|---|
| Claude Code | ✅ PreToolUse/Stop (`.claude/settings.json`) | ✅ `CLAUDE.md` + `.claude/skills/qa-gate/` | ⚠️ Format simulated; **not yet tested in live Claude Code** |
| Antigravity (AGY) | ✅ PreToolUse/Stop (`.agents/hooks.json`) | ✅ `AGENTS.md` + `.agents/skills/qa-gate/` | ⚠️ Built from `agy-customizations` docs + unit tests; **not yet tested live** |
| OpenCode | ✅ Plugin event (`.opencode/plugin/qa-gate.js`) | ✅ `AGENTS.md` + `.opencode/skills/qa-gate/` | ⚠️ Adapter unit tests pass; **not yet verified in live OpenCode** |
| Cursor | ❌ (rules-only; CI enforces hard gates) | ✅ `.cursor/rules/qa-gate.mdc` + `AGENTS.md` | ✅ Adapter & `P001` protection tested |
| Cline | ❌ (rules-only; CI enforces hard gates) | ✅ `.clinerules/qa-gate.md` + `AGENTS.md` | ✅ Adapter & `P001` protection tested |
