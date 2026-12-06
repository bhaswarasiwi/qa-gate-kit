# Linux host

- Hooks run as `node .qa/qa.mjs hook ...` (same form as Windows); no shell-specific project variable is needed. 0.1.0 quoted the whole string as one word, which silently disabled the hook; `doctor` now runs the exact command from settings.json.
- Paths use `/` and the filesystem is case-sensitive.
- Quote arguments with single quotes; escape embedded single quotes with the standard shell backslash form.
- Platform timeout multiplier: 1x.
