# Rust

- Use the active profile's `cargo clippy` and `cargo test` commands; do not guess the package name.
- Dependencies: `Cargo.toml` and `Cargo.lock`; both must change together. A new dependency without a matching lockfile change is a finding (`D001`).
- `#[ignore]` marks a skipped test; adding `#[ignore]` or removing `#[test]`/`#[tokio::test]` triggers `T002`.
- `#[test]` and `#[tokio::test]` are test attributes; adding new tests is allowed, removing them is flagged (`T002`).
- Optional gates (`unsafe`, `build.rs`, `dbg!`, `todo!`, `unimplemented!`) are not enabled in the default static scanner; enforce them via `cargo clippy` in profile commands.
- Cargo dependency registry checks (`D004`/`D005`) are not yet queried online; `Cargo.toml` + `Cargo.lock` sync is checked locally (`D001`/`D003`).
