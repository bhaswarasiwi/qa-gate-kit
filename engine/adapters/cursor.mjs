import fs from 'node:fs';
import path from 'node:path';
import { ADAPTER_CONTRACT_VERSION, AGENTS_BLOCK } from './interface.mjs';

export const cursorAdapter = {
  id: 'cursor',
  version: ADAPTER_CONTRACT_VERSION,
  capabilities: { realtimeHooks: false, stopHook: false, skills: false, agentsMd: true },
  protectedGlobs: ['.cursor/rules/qa-gate.mdc'],
  skillDir: null,

  detect(cwd) {
    return fs.existsSync(path.join(cwd, '.cursor')) || fs.existsSync(path.join(cwd, '.cursorrules'));
  },

  normalizePreToolInput() { return { kind: 'other' }; },
  formatPreOutput() { return null; },
  formatStopOutput() { return { released: true, payload: null }; },

  install(cwd) {
    const dir = path.join(cwd, '.cursor/rules');
    fs.mkdirSync(dir, { recursive: true });
    const content = `---\ndescription: qa-gate deterministic QA rules (rules-only; CI enforces hard gates)\nalwaysApply: true\n---\n\n${AGENTS_BLOCK}`;
    fs.writeFileSync(path.join(dir, 'qa-gate.mdc'), content);
    return ['.cursor/rules/qa-gate.mdc'];
  },
};
