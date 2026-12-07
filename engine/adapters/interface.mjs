import fs from 'node:fs';
import path from 'node:path';

export const ADAPTER_CONTRACT_VERSION = 1;

export const ADAPTER_CAPABILITIES = {
  realtimeHooks: false,
  stopHook: false,
  skills: false,
  agentsMd: false,
};

export const MARK_START = '<!-- qa-gate:start -->';
export const MARK_END = '<!-- qa-gate:end -->';

/** Single source of truth for the AGENTS.md rule block across all IDE adapters. */
export const AGENTS_BLOCK = `${MARK_START}
## QA gate
- Before saying "done": \`node .qa/qa.mjs check --run\` must pass. If it fails, read \`.qa/run/last-check.txt\`, fix the cause, re-run, and quote PASS.
- Never edit protected paths (qa.config.json, .qa/, .github/workflows, .claude/settings*, .agents/hooks.json). Never skip, delete or weaken tests or thresholds. Never use --no-verify. A hook denial is final.
- Human-only commands (\`config\`, \`update\`, \`scope\`, \`task\`, \`install\`, \`init\`) cannot be called by the agent. Ask the human.
- No new dependency, secret or .env unless required. Name any new dependency in your report.
- Stay inside task scope (.qa/scope.json); same findings after 3 attempts: stop and report. Details: skill \`qa-gate\`.
${MARK_END}
`;

export const hookCommand = (script, ide = null) => (ide ? `node ${script} --ide ${ide}` : `node ${script}`);

/** Copy skill directory into target repo, excluding evals/ fixtures. */
export function copySkillDir(src, dst) {
  if (!src || !fs.existsSync(src)) return false;
  fs.cpSync(src, dst, {
    recursive: true,
    filter: (p) => !p.includes(`${path.sep}evals${path.sep}`) && !p.endsWith(`${path.sep}evals`) && !p.includes('/evals/') && !p.endsWith('/evals'),
  });
  return true;
}

/** Validate that an adapter conforms to the v1 contract without dynamic imports. */
export function validateAdapter(ad) {
  if (!ad || typeof ad !== 'object') return false;
  if (typeof ad.id !== 'string' || !ad.id) return false;
  if (ad.version !== ADAPTER_CONTRACT_VERSION) return false;
  if (!ad.capabilities || typeof ad.capabilities !== 'object') return false;
  if (typeof ad.detect !== 'function' || typeof ad.install !== 'function') return false;
  if (!Array.isArray(ad.protectedGlobs)) return false;
  return true;
}
