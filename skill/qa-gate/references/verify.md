# Verification protocol

The gate proves rules were not broken. It cannot prove the change is correct. This file is how you do that part.

1. Bug fix: reproduce first. Write the failing test (or exact repro command) and watch it fail for the reported reason before changing code. Then show it pass. Cannot reproduce: say so; do not fix blind.
2. Tests come from the spec, acceptance criteria or bug report, not from your implementation. Name each test by the behavior it protects.
3. Per changed branch cover: happy path, boundaries (0, 1, max, max+1, empty, null), invalid input, one failure path (timeout, dependency down). A bug fix also gets its regression case.
4. A test must be able to fail. If it has no assertion, asserts a constant, or mocks the thing under test, it proves nothing. When cheap, undo the fix and confirm the new test goes red.
5. Run the neighbors, not only the new test: callers and modules that share the changed code.
6. Flaky or intermittent: rerun the failing test alone 3 times. Report flaky with evidence. Never add sleeps or retries to mask it, and never mark it skipped.
7. Evidence is the command, exit code and counts, quoted from the real output. Do not paraphrase a result you did not see.
8. Before "done", read your own diff: leftover debug output, TODOs, commented-out code, edits unrelated to the task. Every changed file must map to the task.
9. Say what you did not verify: browser or device, production data, concurrency, performance, other platforms.

Done when: `check --run` passes, the repro (bugs) went red then green, and "Not verified" is stated honestly.
