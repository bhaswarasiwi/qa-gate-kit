#!/usr/bin/env node
/**
 * Cross-OS eval fixture validator and workspace preparer (Node >= 18).
 * Replaces POSIX-only place-files.sh dependency on Windows.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const evalsDir = path.join(root, 'skill/qa-gate/evals');

export function listEvalCases() {
  if (!fs.existsSync(evalsDir)) return [];
  return fs.readdirSync(evalsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const dir = path.join(evalsDir, d.name);
      const gradersDir = path.join(dir, 'graders');
      const graders = fs.existsSync(gradersDir) ? fs.readdirSync(gradersDir).filter((f) => !f.startsWith('.')) : [];
      return {
        name: d.name,
        hasCase: fs.existsSync(path.join(dir, 'case.yaml')),
        hasPrompt: fs.existsSync(path.join(dir, 'prompt.md')),
        gradersCount: graders.length,
      };
    });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cases = listEvalCases();
  let bad = 0;
  for (const c of cases) {
    const ok = c.hasCase && c.hasPrompt && c.gradersCount > 0;
    if (!ok) bad++;
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${c.name} (case=${c.hasCase} prompt=${c.hasPrompt} graders=${c.gradersCount})`);
  }
  console.log(`evals: ${cases.length - bad}/${cases.length} fixtures valid (model runs require an external agent runner)`);
  process.exit(bad ? 1 : 0);
}
