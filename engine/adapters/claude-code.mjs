import fs from 'node:fs';
import path from 'node:path';
import { ADAPTER_CONTRACT_VERSION, AGENTS_BLOCK, MARK_START, MARK_END, hookCommand, copySkillDir } from './interface.mjs';

export { AGENTS_BLOCK };

const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const readJson = (p) => { const t = readText(p); if (t == null) return null; try { return JSON.parse(t); } catch { return undefined; } };

export const HOOKS = {
  PreToolUse: [{ matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash', hooks: [{ type: 'command', command: hookCommand('.qa/qa.mjs hook pre-tool', 'claude-code'), timeout: 10 }] }],
  Stop: [{ hooks: [{ type: 'command', command: hookCommand('.qa/qa.mjs hook stop', 'claude-code'), timeout: 600 }] }],
};

export const WORKFLOW_V020_HASH = '44fa993d22d3aa17a80d29d1e2dfe2d0e85bbec6';

export const WORKFLOW = `name: qa-gate
on:
  pull_request:
permissions:
  contents: read
jobs:
  qa-gate:            # one aggregate job that always runs (do not path-filter a required check)
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      # TODO(human): install your project dependencies here (npm ci / pip install ...).
      - name: Run gates (engine and policy are taken from the base ref)
        env:
          BASE: origin/\${{ github.base_ref }}
          QA_GATE_CHANGE: \${{ contains(github.event.pull_request.labels.*.name, 'gate-change') && '1' || '0' }}
        run: |
          git show "$BASE:.qa/qa.mjs" > "$RUNNER_TEMP/qa.mjs" 2>/dev/null || cp .qa/qa.mjs "$RUNNER_TEMP/qa.mjs"
          node "$RUNNER_TEMP/qa.mjs" check --ci --base "$BASE" --run --online --verbose
`;

export function mergeSettings(existing) {
  const s = existing && typeof existing === 'object' ? existing : {};
  s.hooks ??= {};
  const legacy = /^node\s+(['"]?)\.qa\/qa\.mjs(?: |\1 )(hook [a-z-]+)\1\s*$/;
  for (const entries of Object.values(s.hooks)) {
    for (const e of Array.isArray(entries) ? entries : []) {
      for (const h of e.hooks ?? []) {
        const m = legacy.exec(h.command ?? '');
        if (m) h.command = `node .qa/qa.mjs ${m[2]}`;
      }
    }
  }
  for (const [ev, entries] of Object.entries(HOOKS)) {
    s.hooks[ev] ??= [];
    const has = s.hooks[ev].some((e) => (e.hooks ?? []).some((h) => /qa\.mjs["']?\s+hook/.test(h.command ?? '')));
    if (!has) s.hooks[ev].push(...entries);
  }
  return s;
}

function ensureLine(file, line) {
  const t = readText(file) ?? '';
  if (t.split('\n').some((l) => l.trim() === line)) return false;
  fs.writeFileSync(file, t + (t && !t.endsWith('\n') ? '\n' : '') + line + '\n');
  return true;
}

export const claudeCodeAdapter = {
  id: 'claude-code',
  version: ADAPTER_CONTRACT_VERSION,
  capabilities: { realtimeHooks: true, stopHook: true, skills: true, agentsMd: true },
  protectedGlobs: ['.claude/settings.json', '.claude/settings.local.json'],
  skillDir: '.claude/skills/qa-gate',

  detect(cwd, env = process.env) {
    return fs.existsSync(path.join(cwd, '.claude'))
      || fs.existsSync(path.join(cwd, 'CLAUDE.md'))
      || env.CLAUDECODE === '1';
  },

  normalizePreToolInput(input = {}) {
    const tool = input.tool_name;
    const ti = input.tool_input ?? {};
    if (tool === 'Bash') return { kind: 'shell', command: String(ti.command ?? '') };
    if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
      const fp = ti.file_path ?? ti.notebook_path;
      const pairs = tool === 'MultiEdit' ? (ti.edits ?? []).map((e) => [e.old_string ?? '', e.new_string ?? ''])
        : tool === 'Write' ? null
          : [[ti.old_string ?? '', ti.new_string ?? ti.new_source ?? '']];
      return { kind: tool === 'Write' ? 'write' : 'edit', filePath: fp, content: ti.content, pairs };
    }
    return { kind: 'other' };
  },

  formatPreOutput(d) {
    if (!d) return null;
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: d.reason } };
  },

  formatStopOutput({ report, escalation, stagnant, exhausted, blocks, input }) {
    if (input?.stop_hook_active && (stagnant || exhausted)) {
      return {
        released: true,
        payload: { systemMessage: `qa-gate: still red after ${blocks} attempt(s); releasing the Stop hook to avoid an endless loop. Human review needed. CI will still fail this change.\n${report}` },
      };
    }
    return { released: false, payload: { decision: 'block', reason: `${report}\n${escalation}` } };
  },

  install(cwd, { skillSrc } = {}) {
    const did = [];
    if (ensureLine(path.join(cwd, 'CLAUDE.md'), '@AGENTS.md')) did.push('CLAUDE.md');
    fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
    const sp = path.join(cwd, '.claude/settings.json');
    const existing = readJson(sp);
    if (existing === undefined) did.push('.claude/settings.json is not valid JSON: add hooks manually');
    else { fs.writeFileSync(sp, JSON.stringify(mergeSettings(existing), null, 2) + '\n'); did.push('.claude/settings.json (hooks)'); }
    if (copySkillDir(skillSrc, path.join(cwd, '.claude/skills/qa-gate'))) {
      did.push('.claude/skills/qa-gate/');
    }
    return did;
  },
};

export { MARK_START, MARK_END };
