import fs from 'node:fs';
import path from 'node:path';
import { ADAPTER_CONTRACT_VERSION, AGENTS_BLOCK } from './interface.mjs';

export const clineAdapter = {
  id: 'cline',
  version: ADAPTER_CONTRACT_VERSION,
  capabilities: { realtimeHooks: false, stopHook: false, skills: false, agentsMd: true },
  protectedGlobs: ['.clinerules/qa-gate.md'],
  skillDir: null,

  detect(cwd) {
    return fs.existsSync(path.join(cwd, '.clinerules'));
  },

  normalizePreToolInput() { return { kind: 'other' }; },
  formatPreOutput() { return null; },
  formatStopOutput() { return { released: true, payload: null }; },

  install(cwd) {
    const dir = path.join(cwd, '.clinerules');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'qa-gate.md'), `# qa-gate (rules-only; CI enforces hard gates)\n\n${AGENTS_BLOCK}`);
    return ['.clinerules/qa-gate.md'];
  },
};
