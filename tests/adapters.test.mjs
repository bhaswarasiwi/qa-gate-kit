import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ADAPTER_CONTRACT_VERSION, AGENTS_BLOCK, validateAdapter, hookCommand } from '../engine/adapters/interface.mjs';
import { IDE_ADAPTERS, detectIdes, resolveIdeSelection, adapterProtectedGlobs } from '../engine/adapters/detect.mjs';
import * as qa from '../engine/qa.mjs';

const mkDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qa-adp-'));
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

test('ADP-INT-01: every IDE adapter satisfies v1 contract and has no dynamic import()', () => {
  for (const [id, ad] of Object.entries(IDE_ADAPTERS)) {
    assert.equal(ad.id, id);
    assert.equal(ad.version, ADAPTER_CONTRACT_VERSION);
    assert.ok(validateAdapter(ad), `invalid adapter: ${id}`);
    const src = fs.readFileSync(new URL(`../engine/adapters/${id}.mjs`, import.meta.url), 'utf8');
    assert.equal(/\bimport\s*\(/.test(src), false, `dynamic import() forbidden in ${id}`);
  }
});

test('ADP-INT-02: detectIdes detects single and multiple IDEs; --ide=none returns empty', () => {
  const cwd = mkDir();
  assert.deepEqual(detectIdes(cwd).map((a) => a.id), ['claude-code']);

  fs.mkdirSync(path.join(cwd, '.agents'));
  fs.mkdirSync(path.join(cwd, '.cursor'));
  const multi = detectIdes(cwd).map((a) => a.id).sort();
  assert.deepEqual(multi, ['antigravity', 'cursor']);
  assert.deepEqual(resolveIdeSelection(cwd, 'none'), []);
  assert.deepEqual(resolveIdeSelection(cwd, 'opencode,cline').map((a) => a.id), ['opencode', 'cline']);
});

test('ADP-INT-03: Antigravity normalizePreToolInput and Stop anti-loop work correctly', async () => {
  const cwd = mkDir();
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.email', 't@t'); git(cwd, 'config', 'user.name', 't');
  fs.mkdirSync(path.join(cwd, '.agents'));
  qa.install(cwd, { ide: 'antigravity' });
  assert.ok(fs.existsSync(path.join(cwd, '.agents/hooks.json')));
  assert.ok(fs.existsSync(path.join(cwd, '.agents/skills/qa-gate/SKILL.md')));
  assert.equal(fs.existsSync(path.join(cwd, '.claude/settings.json')), false);

  const denyCmd = qa.hookPreFor('antigravity', cwd, {
    toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m x --no-verify' } },
  });
  assert.equal(denyCmd.decision, 'deny');
  assert.match(denyCmd.reason, /\[B001\]/);

  const denyProtected = qa.hookPreFor('antigravity', cwd, {
    toolCall: { name: 'write_file', args: { TargetFile: '.agents/hooks.json', CodeContent: '{}' } },
  });
  assert.equal(denyProtected.decision, 'deny');
  assert.match(denyProtected.reason, /\[P001\]/);

  const red = { runner: () => ({ code: 1, output: 'err' }) };
  const stopCanceled = await qa.hookStopFor('antigravity', cwd, {
    conversationId: 'c1', terminationReason: 'USER_CANCELED', continuationActive: false,
  }, red);
  assert.deepEqual(stopCanceled, {});
});

test('ADP-INT-04: OpenCode normalizePreToolInput and install isolate from .claude/', () => {
  const cwd = mkDir();
  fs.writeFileSync(path.join(cwd, 'opencode.json'), '{}');
  qa.install(cwd, { ide: 'auto' });
  assert.ok(fs.existsSync(path.join(cwd, '.opencode/plugin/qa-gate.js')));
  assert.equal(fs.existsSync(path.join(cwd, '.claude/settings.json')), false);

  const deny = qa.hookPreFor('opencode', cwd, {
    tool_name: 'bash', tool_input: { command: 'git commit -n -m x' },
  });
  assert.equal(deny.deny, true);
  assert.match(deny.reason, /\[B001\]/);
});

test('ADP-INT-05: Cursor & Cline rules-only adapters use single AGENTS_BLOCK and protect their rule files', () => {
  const cwd = mkDir();
  fs.mkdirSync(path.join(cwd, '.cursor'));
  fs.mkdirSync(path.join(cwd, '.clinerules'));
  qa.install(cwd, { ide: 'auto' });

  const mdc = fs.readFileSync(path.join(cwd, '.cursor/rules/qa-gate.mdc'), 'utf8');
  const cline = fs.readFileSync(path.join(cwd, '.clinerules/qa-gate.md'), 'utf8');
  assert.ok(mdc.includes(AGENTS_BLOCK.trim()));
  assert.ok(cline.includes(AGENTS_BLOCK.trim()));

  const globs = adapterProtectedGlobs();
  for (const p of ['.claude/settings.json', '.opencode/plugin/qa-gate.js', '.agents/hooks.json', '.cursor/rules/qa-gate.mdc', '.clinerules/qa-gate.md']) {
    assert.ok(globs.includes(p), `missing protected glob: ${p}`);
  }
});

test('ADP-INT-06: templates/AGENTS.block.md matches interface AGENTS_BLOCK and detectConfig uses IDE skillDir', () => {
  const tpl = fs.readFileSync(new URL('../templates/AGENTS.block.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n').trim();
  assert.equal(tpl, AGENTS_BLOCK.replace(/\r\n/g, '\n').trim());

  const cwd = mkDir();
  fs.mkdirSync(path.join(cwd, '.agents'));
  fs.mkdirSync(path.join(cwd, 'apps/api'), { recursive: true });
  const cfg = qa.detectConfig(cwd);
  assert.equal(cfg.profiles.be.ref, '.agents/skills/qa-gate/references/backend.md');
});

test('ADP-INT-07/MULTI-02: hookCommand includes --ide and AGENTS_BLOCK references last-check.txt', () => {
  assert.equal(hookCommand('.qa/qa.mjs hook pre-tool', 'claude-code'), 'node .qa/qa.mjs hook pre-tool --ide claude-code');
  assert.ok(qa.HOOKS.PreToolUse[0].hooks[0].command.includes('--ide claude-code'));
  assert.ok(AGENTS_BLOCK.includes('.qa/run/last-check.txt'));
});

test('ADP-INT-08: AGENTS_BLOCK mentions qa.mjs config and stays within 250 token budget', () => {
  assert.ok(AGENTS_BLOCK.includes('config'));
  const cwd = mkDir();
  fs.writeFileSync(path.join(cwd, 'AGENTS.md'), AGENTS_BLOCK);
  const b = qa.budget(cwd);
  assert.ok(b.agentsTokens > 0 && b.agentsTokens <= qa.BUDGET.agentsTokens, `agentsTokens=${b.agentsTokens}`);
});
