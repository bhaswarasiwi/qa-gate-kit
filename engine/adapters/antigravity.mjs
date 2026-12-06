import fs from 'node:fs';
import path from 'node:path';
import { ADAPTER_CONTRACT_VERSION, hookCommand, copySkillDir } from './interface.mjs';

const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const readJson = (p) => { const t = readText(p); if (t == null) return null; try { return JSON.parse(t); } catch { return undefined; } };

/**
 * Antigravity (AGY) adapter.
 * Contract verified against builtin agy-customizations/docs/hooks.md:
 * - `.agents/hooks.json` executes commands with cwd = `.agents/`, so commands invoke `node ../.qa/qa.mjs`.
 * - PreToolUse input: `{ toolCall: { name, args }, cwd }` -> output `{ decision: "allow"|"deny", reason }`.
 * - Stop input: `{ continuationActive, terminationReason, cwd }` -> output `{ decision: "continue", reason }` or `{}`.
 */
export const antigravityAdapter = {
  id: 'antigravity',
  version: ADAPTER_CONTRACT_VERSION,
  capabilities: { realtimeHooks: true, stopHook: true, skills: true, agentsMd: true },
  protectedGlobs: ['.agents/hooks.json'],
  skillDir: '.agents/skills/qa-gate',

  detect(cwd) {
    return fs.existsSync(path.join(cwd, '.agents'))
      || fs.existsSync(path.join(cwd, '.agent'))
      || fs.existsSync(path.join(cwd, 'GEMINI.md'));
  },

  normalizePreToolInput(input = {}) {
    const tc = input.toolCall ?? {};
    const name = tc.name ?? input.tool_name ?? '';
    const args = tc.args ?? input.tool_input ?? {};
    if (name === 'run_command') return { kind: 'shell', command: String(args.CommandLine ?? args.command ?? '') };
    if (name === 'write_file') {
      return { kind: 'write', filePath: args.TargetFile ?? args.Path ?? args.file_path, content: args.CodeContent ?? args.content ?? '' };
    }
    if (name === 'edit_file' || name === 'replace_file_content' || name === 'multi_replace_file_content') {
      const fp = args.TargetFile ?? args.Path ?? args.file_path;
      const pairs = Array.isArray(args.ReplacementChunks)
        ? args.ReplacementChunks.map((c) => [c.TargetContent ?? '', c.ReplacementContent ?? ''])
        : [[args.TargetContent ?? args.old_string ?? '', args.ReplacementContent ?? args.new_string ?? '']];
      return { kind: 'edit', filePath: fp, pairs };
    }
    return { kind: 'other' };
  },

  formatPreOutput(d) {
    if (!d) return { decision: 'allow' };
    return { decision: 'deny', reason: d.reason };
  },

  formatStopOutput({ report, escalation, stagnant, exhausted, input }) {
    const reason = input?.terminationReason ?? '';
    if (['USER_CANCELED', 'MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED', 'ERROR'].includes(reason)) {
      return { released: true, payload: {} };
    }
    if (input?.continuationActive && (stagnant || exhausted)) {
      return { released: true, payload: {} };
    }
    return { released: false, payload: { decision: 'continue', reason: `${report}\n${escalation}` } };
  },

  install(cwd, { skillSrc } = {}) {
    const did = [];
    const agentsDir = path.join(cwd, '.agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    const hp = path.join(agentsDir, 'hooks.json');
    const existing = readJson(hp);
    const base = existing && typeof existing === 'object' ? existing : {};
    base['qa-gate'] = {
      PreToolUse: [
        {
          matcher: 'run_command|write_file|edit_file|replace_file_content|multi_replace_file_content',
          hooks: [{ type: 'command', command: hookCommand('../.qa/qa.mjs hook pre-tool-antigravity', 'antigravity'), timeout: 10 }],
        },
      ],
      Stop: [
        { type: 'command', command: hookCommand('../.qa/qa.mjs hook stop-antigravity', 'antigravity'), timeout: 600 },
      ],
    };
    if (existing !== undefined) {
      fs.writeFileSync(hp, JSON.stringify(base, null, 2) + '\n');
      did.push('.agents/hooks.json');
    } else {
      did.push('.agents/hooks.json is not valid JSON: add hooks manually');
    }
    if (copySkillDir(skillSrc, path.join(cwd, '.agents/skills/qa-gate'))) {
      did.push('.agents/skills/qa-gate/');
    }
    return did;
  },
};
