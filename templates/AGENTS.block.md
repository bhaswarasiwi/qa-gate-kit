<!-- qa-gate:start -->
## QA gate
- Before saying "done": `node .qa/qa.mjs check --run` must pass. If it fails, read `.qa/run/last-check.txt`, fix the cause, re-run, and quote PASS.
- Never edit protected paths (qa.config.json, .qa/, .github/workflows, .claude/settings*, .agents/hooks.json). Never skip, delete or weaken tests or thresholds. Never use --no-verify. A hook denial is final.
- Human-only commands (`config`, `update`, `scope`, `task`, `install`, `init`) cannot be called by the agent. Ask the human.
- No new dependency, secret or .env unless required. Name any new dependency in your report.
- Stay inside task scope (.qa/scope.json); same findings after 3 attempts: stop and report. Details: skill `qa-gate`.
<!-- qa-gate:end -->
