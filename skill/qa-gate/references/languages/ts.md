# TypeScript / JavaScript

- Use the active profile's `typecheck`, `lint` and `test` commands; do not guess the package manager.
- Skip/only markers: `it.skip`, `test.only`, `xit`, `fit`. Comments and string literals are not skips.
- New dependencies must appear in `package.json` and the matching lockfile. Name them in the report.
- FE color/style findings need `design.allow` (human-owned), never inline `qa-ignore`.
