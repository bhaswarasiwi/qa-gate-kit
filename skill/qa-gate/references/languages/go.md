# Go

- Use the active profile's commands (typically `go vet ./...`, `go test ./...`) and scoped test commands where relevant.
- Dependencies: `go.mod` and `go.sum`; the sum file must follow the manifest.
- Skip markers: `t.Skip(...)`, `t.Skipf(...)`, `t.SkipNow()`.
- Do not delete or weaken tests to satisfy a gate.
