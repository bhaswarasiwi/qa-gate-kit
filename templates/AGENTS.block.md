<!-- qa-gate:start -->
## QA gate
- Before saying "done": `node .qa/qa.mjs check --run` must pass in this turn.
  If it fails, read `.qa/run/last-check.txt` for details, fix the cause, re-run.
  Quote the final PASS line.
- Never edit protected paths (qa.config.json, .qa/, .github/workflows, .claude/settings*, .agents/hooks.json). Never skip, delete or weaken tests or thresholds. Never use --no-verify. A hook denial is final: do not route around it.
- No new dependency, secret or .env unless the task requires it. Name any new dependency in your report.
- Stay inside task scope (.qa/scope.json). Need an out-of-scope file: stop and ask.
- Same findings after 3 attempts: stop and report.
- Details: skill `qa-gate`.
<!-- qa-gate:end -->
