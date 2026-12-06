# macOS host

- Hooks use the portable `node .qa/qa.mjs hook ...` form (same as Windows and Linux).
- Paths use `/`; the default filesystem is case-insensitive, so do not rely on case-only renames.
- Quote arguments with single quotes, like Linux.
- Platform timeout multiplier: 1x.
