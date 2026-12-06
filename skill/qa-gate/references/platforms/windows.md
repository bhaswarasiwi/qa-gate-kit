# Windows host

- Hooks run as `node ".qa/qa.mjs" hook ...`; never use `$CLAUDE_PROJECT_DIR`.
- Config paths use `/`; spawned commands receive `\`. The filesystem is case-insensitive.
- Quote arguments with double quotes. PowerShell and cmd both accept the generated hook command.
- Platform timeout multiplier: 1.5x (slower cold starts).
