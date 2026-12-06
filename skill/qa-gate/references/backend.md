# Backend / logic minimum standard

Apply before writing code, verify before reporting done.

1. Contract first. Implement against the approved spec or schema (OpenAPI, schema file). Never invent behavior. Ambiguous spec: ask.
2. Tests come from the spec's acceptance criteria, not from your own implementation. A test that only mirrors your code proves nothing.
3. Every changed branch of logic has a test: happy path, boundary values, invalid input, and one failure path.
4. Validate all external input at the boundary with the project's schema validator. No unchecked casts (`as`) on external data.
5. State changes go through the declared state machine. Check with `qa.mjs transition`. Terminal states stay terminal.
6. Pure functions stay pure: no clock, randomness or I/O inside. Inject them.
7. Errors are explicit: no empty catch, no swallowed rejections, no silent fallback values.
8. Authorization is checked server-side from the authenticated identity, never from a client-supplied role.
9. No secrets, no PII in logs, no hardcoded credentials or URLs.
10. Migrations are reversible and tested on existing data.

Done when: `check --run` passes, tests derive from spec, no rule above violated.
