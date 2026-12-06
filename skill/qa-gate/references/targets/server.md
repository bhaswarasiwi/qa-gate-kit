# Server target

- Default verification: CI. Run the area's typecheck/lint/test commands for server code.
- Treat auth, payments, migrations and infra as `risk: sensitive` in `.qa/task.json`.
- Secret and dependency gates are blocking in CI.
