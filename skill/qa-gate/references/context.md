# Context: what you are working on

`qa-gate` separates four things that are easy to confuse. All of them come from
the engine, not from your assumptions.

| Layer | Question | Source |
|---|---|---|
| Task | What am I doing, at what risk? | `.qa/task.json` (human) |
| Scope | Which paths may I touch? | `.qa/scope.json` (human) |
| Area | Which language / profile / target? | `qa.config.json` + observed files |
| Host | Where do commands run? | `process.platform`, CI env |

## Read it before editing

```bash
node .qa/qa.mjs context --json
node .qa/qa.mjs context --explain areas.web.language
```

`check` prints the same summary as its first line:

```text
qa-ctx v1 task=feat/login phase=implement mode=author risk=normal area=web lang=ts profile=fe-react target=web host=win32-x64/pwsh env=local scope=1
```

`check --json` contains the full `context` object. The ledger stores
`contextHash` plus a small snapshot, never the whole policy.

## Precedence (highest first)

1. Human decision for this task: `.qa/task.json`, `.qa/scope.json`.
2. `qa.config.json` from the base ref in CI (a PR cannot weaken its own policy).
3. `qa.config.json` in the worktree locally.
4. Observed facts: changed files, marker files (`Cargo.toml`, `package.json`).
5. Engine defaults.

Declared (`qa.config.json`) and observed (files) are reported separately.
A mismatch is `C004`, not a silent guess. Commands use what can actually run,
but the report names the declaration.

## When the value is `unknown`

`unknown`, `C005` (invalid task) or `C007` (no language adapter) means **stop**.
Do not guess a language, create a task file, or widen scope. Ask the human to
fix `.qa/task.json` or `qa.config.json`; both are human-only (`P002`).

`--run` is skipped while `C005` is present. `C004`/`C007` are warnings locally
and errors in CI.

## Loading references

Read this file once per task if a context field is unclear; otherwise skip. Then load only:

- the active area's `profile.ref`, if any;
- at most one language reference and one platform reference;
- one target reference only when its `verification` is not `local`.

Do not load every reference, and never use a reference for an inactive area.
Targets with `verification: manual` must not be reported as PASS; name the
manual check instead.

## Privacy

Context never includes environment values, tokens, absolute paths, or user
names. Do not add them to task ids, notes, or reports.
