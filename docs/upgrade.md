# Upgrading `qa-gaterail`

## From `0.2.0` → `0.3.0` (One-Time Upgrade)

Engine `0.2.0` does not include the `update` command. Run `install` from the updated kit once:

```bash
cd /path/to/qa-gaterail && git pull
cd /path/to/app
node /path/to/qa-gaterail/engine/qa.mjs install --target . --ide auto
node .qa/qa.mjs doctor
git add -A && git commit -m "chore(qa): upgrade to 0.3.0"
```

## From `0.3.0+` → Newer Releases

Once `.qa/.version` is present, upgrade in-place with automatic backup to `.qa/run/backup-<ts>/`:

```bash
# Preview changes without writing
node .qa/qa.mjs update --from /path/to/qa-gaterail --dry-run

# Apply upgrade (preserves qa.config.json, .qa/scope.json, .qa/task.json)
node .qa/qa.mjs update --from /path/to/qa-gaterail
node .qa/qa.mjs doctor
git add -A && git commit -m "chore(qa): update qa-gaterail"
```

## Notes
- `update` is a human-only command (`B001` blocks agents from calling it).
- If `.qa/.version` is missing in a repo that already has `.qa/qa.mjs`, `update` assumes a pre-`0.3.0` installation (`0.0.0`) with a warning and upgrades safely.
- `qa.config.json`, `.qa/scope.json`, and `.qa/task.json` are never overwritten by `update`.
