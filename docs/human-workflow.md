# Human Workflow — Adding Waivers Without Editing JSON

The agent cannot edit `qa.config.json`. That is by design: the checker's
policy is human-owned. To add a waiver, run the CLI **from your terminal**
(not via the agent):

## Allow a design token finding (`F001`–`F004`)

```bash
node .qa/qa.mjs config allow-design \
  --file apps/web/src/components/modals/ExportReportModal.tsx \
  --code F001 \
  --reason "Standalone HTML template requires inline hex colors" \
  --owner "you@example.com"
```

Then commit:

```bash
git add qa.config.json
git commit -m "chore(qa): allow F001 in ExportReportModal"
```

## Allow a secret pattern

```bash
node .qa/qa.mjs config allow-secret \
  --file "apps/api/src/fixtures/**" \
  --reason "test fixtures contain fake keys"
```

## Allow a dependency

```bash
node .qa/qa.mjs config allow-dep \
  --name left-pad \
  --reason "required by legacy code, migration tracked in ISSUE-123"
```

## Allow a non-gate CI workflow (`protectedAllow`)

Core gate files (`qa.config.json`, `.qa/**`, `.github/workflows/qa-gate*.yml`) can never be unlocked, but you can allow non-gate workflows (like `ci-windows.yml`):

```bash
node .qa/qa.mjs config allow-protected \
  --file .github/workflows/ci-windows.yml \
  --reason "app CI workflow can be updated during build fixes"
```

## Show current waivers

```bash
node .qa/qa.mjs config show
```

## Remove a waiver

```bash
node .qa/qa.mjs config remove-allow --section design --file apps/web/x.tsx --code F001
```

## Why not edit `qa.config.json` directly?

- Hooks block the agent from editing it (`P001`) or calling `qa.mjs config` (`B001`).
- Manual edits are error-prone (JSON syntax, schema drift).
- The CLI validates before writing atomically, saves a backup at `.qa/run/qa.config.json.bak`, and appends an audit trail to `.qa/run/allow-audit.jsonl`.
- `check` treats uncommitted config changes in the worktree as `P003` (`warn`), not `P001` (`error`), so you can verify before committing—though you should commit soon to avoid confusion in multi-agent sessions.
