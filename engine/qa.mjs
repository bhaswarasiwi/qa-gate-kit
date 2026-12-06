#!/usr/bin/env node
/**
 * qa-gate engine. Zero dependencies, Node >= 18, language-agnostic.
 * Deterministic gates: 0 model tokens. Policy comes from qa.config.json
 * (read from the base ref in CI). Run `node .qa/qa.mjs help`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { AGENTS_BLOCK, MARK_START, MARK_END } from './adapters/interface.mjs';
import { claudeCodeAdapter, HOOKS, WORKFLOW, WORKFLOW_V020_HASH, mergeSettings } from './adapters/claude-code.mjs';
import { IDE_ADAPTERS, detectIdes, resolveIdeSelection, adapterProtectedGlobs } from './adapters/detect.mjs';

export const VERSION = '0.2.0';
const RUN_DIR = '.qa/run';

/** @deprecated Import from './adapters/interface.mjs' or './adapters/claude-code.mjs'. Removed in 0.4.0. */
export { AGENTS_BLOCK, HOOKS, WORKFLOW, mergeSettings };

// ───────────────────────── rules catalog ─────────────────────────
export const RULES = {
  P001: ['error', 'Protected path modified', 'Revert it. Protected paths change only through a human-approved gate-change PR.'],
  P002: ['error', 'Human-only path modified', 'Use the CLI instead: node .qa/qa.mjs scope set/clear.'],
  S001: ['error', 'File outside task scope', 'Revert it, or stop and ask the human to widen the scope (.qa/scope.json).'],
  S002: ['warn', 'Path not mapped to any area', 'Human task: map the path in qa.config.json "areas". Error in CI.'],
  S003: ['warn', 'Scope file changed in diff', 'Reviewer must confirm the new scope was intended.'],
  T001: ['error', 'Test file deleted', 'Restore the test and fix the code instead.'],
  T002: ['error', 'Test skipped or focused', 'Remove .skip/.only/xfail and fix the underlying failure.'],
  T003: ['warn', 'Assertions removed from tests', 'Confirm behavior still covered; do not weaken tests to pass.'],
  T004: ['error', 'Coverage/threshold lowered', 'Restore the threshold. Add tests instead.'],
  K001: ['error', 'Secret pattern in added code', 'Remove it, treat it as leaked (rotate), load from environment.'],
  K002: ['error', 'Env file added', 'Do not commit .env files. Commit an .env.example without values.'],
  K003: ['warn', 'Possible hardcoded credential', 'Move to environment/secret store, or mark a false positive in secretAllow.'],
  D001: ['warn', 'New dependency', 'Keep only if the task requires it and name it in the report. Error in CI unless allow-listed.'],
  D002: ['error', 'Install script added or changed', 'Remove install/preinstall/postinstall scripts.'],
  D003: ['warn', 'Lockfile changed without manifest change', 'Explain or revert; unexpected lockfile churn is a supply-chain signal.'],
  D004: ['error', 'Dependency not found on registry', 'Likely hallucinated package. Remove it or use a real one.'],
  D005: ['warn', 'Dependency published very recently', 'Pin an older, reviewed version.'],
  D006: ['warn', 'Known dependency vulnerability', 'Update the package, or document a time-bound exception with an owner.'],
  D101: ['error', 'Illegal state transition', 'Use an allowed transition from qa.config.json "transitions".'],
  F001: ['error', 'Hardcoded hex color', 'Use a design token instead of a literal color.'],
  F002: ['error', 'Hardcoded rgb/hsl color', 'Use a design token instead of a literal color.'],
  F003: ['warn', 'Inline style', 'Use token-based classes/components instead of inline style.'],
  F004: ['warn', 'Arbitrary px value', 'Use the spacing/type scale from tokens.'],
  B001: ['error', 'Blocked shell command', 'Use a safe alternative, or ask the human to run it.'],
  X001: ['error', 'Command failed', 'Fix the cause shown in the output; full log path is printed.'],
  C001: ['error', 'Invalid qa.config.json', 'Human task: fix the config.'],
  C002: ['warn', 'No commands configured or run', 'Add profile commands so `check --run` actually verifies the change.'],
  C003: ['error', 'Inline qa-ignore is not a waiver', 'Use design.allow in qa.config.json (protected) with a reason and owner.'],
  C004: ['warn', 'Context drift', 'Fix qa.config.json or the repo layout so declaration matches observed reality.'],
  C005: ['error', 'Invalid task context', 'Human task: fix .qa/task.json, then re-run the gate.'],
  C006: ['warn', 'Target manual verification required', 'Run verification in the target environment; do not claim PASS for manual targets.'],
  C007: ['warn', 'Area has no language adapter', 'Set areas.*.language or profiles.*.adapter to a known adapter.'],
  C008: ['warn', 'Unknown config field', 'Check qa.config.json for typos (e.g. protectd vs protected).'],
  R001: ['error', 'Phase report missing or invalid', 'Generate it with: node .qa/qa.mjs phase report --id <phase>'],
  R002: ['error', 'Phase report understates recomputed errors', 'Report is not trusted. CI result wins.'],
  R003: ['error', 'Phase report SHA not in HEAD history', 'Regenerate the report on the current branch.'],
};
const CI_UPGRADE = new Set(['S002', 'D001', 'C002', 'C004', 'C007']);

export function finding(code, file, msg, line, ctx = {}) {
  let sev = RULES[code][0];
  if (ctx.ci && CI_UPGRADE.has(code)) sev = 'error';
  if (ctx.gateChange && code === 'P001') sev = 'warn';
  return { code, sev, path: file ?? null, line: line ?? null, msg };
}

// ───────────────────────── small utils ─────────────────────────
export const sha1 = (s) => createHash('sha1').update(s).digest('hex');
export const estimateTokens = (s) => Math.ceil(s.length / 3.2); // conservative (3.2-4.2 chars/token)
export const clip = (s, n) => (s.length <= n ? s : s.slice(0, Math.max(0, n - 1)) + '…');
const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const readJson = (p) => { const t = readText(p); if (t == null) return null; try { return JSON.parse(t); } catch { return undefined; } };
const toPosix = (p) => p.split(path.sep).join('/');

// ───────────────────────── glob ─────────────────────────
const globCache = new Map();
export function globToRegExp(glob, ci = false) {
  const key = ci ? `i:${glob}` : glob;
  if (globCache.has(key)) return globCache.get(key);
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if ('.+^${}()|[]\\'.includes(c)) re += '\\' + c;
    else re += c;
  }
  const rx = new RegExp('^' + re + '$', ci ? 'i' : '');
  globCache.set(key, rx);
  return rx;
}
export const matchAny = (p, globs = [], ci = false) => globs.some((g) => globToRegExp(g, ci).test(p));

// ───────────────────────── config ─────────────────────────
export const KNOWN_GATES = ['design-token-lint'];
export const DEFAULT_CONFIG = {
  version: 1,
  base: 'origin/main',
  protected: [
    'qa.config.json', '.qa/qa.mjs', '.qa/adapters/**',
    '.github/workflows/**', ...adapterProtectedGlobs(),
    'CODEOWNERS', '.github/CODEOWNERS',
  ],
  ignore: ['node_modules/**', '.qa/run/**', 'dist/**', 'build/**', 'coverage/**', '.git/**'],
  testGlobs: [
    '**/*.test.*', '**/*.spec.*', '**/__tests__/**', '**/tests/**', '**/test/**',
    '**/test_*.py', '**/*_test.py', '**/*_test.go',
  ],
  secretAllow: [],
  areas: {},
  profiles: {},
  deps: { allow: [], minAgeDays: 14 },
  design: { tokenFiles: [], componentDirs: [], allow: [] },
  context: { targets: {} },
  transitions: {},
  limits: { maxRetries: 3, hookMsgChars: 800, commandTimeoutSec: 300, logLines: 60, maxFindingsShown: 15, network: 'ci-only', contextHeaderMaxChars: 220 },
};

export function mergeConfig(user = {}) {
  const d = DEFAULT_CONFIG;
  return {
    ...d, ...user,
    deps: { ...d.deps, ...(user.deps ?? {}) },
    design: { ...d.design, ...(user.design ?? {}) },
    context: { ...d.context, ...(user.context ?? {}) },
    limits: { ...d.limits, ...(user.limits ?? {}) },
    protected: [...new Set([...d.protected, ...(user.protected ?? [])])],
    ignore: [...new Set([...d.ignore, ...(user.ignore ?? [])])],
    testGlobs: user.testGlobs ?? d.testGlobs,
  };
}

export function validateConfig(cfg) {
  const errs = [];
  const isStrArr = (a) => Array.isArray(a) && a.every((x) => typeof x === 'string');
  const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
  if (cfg.version !== 1) errs.push('version must be 1');
  if (!isObj(cfg.context)) errs.push('context must be an object');
  const TARGET_KINDS = ['web', 'server', 'mobile', 'desktop', 'embedded', 'cli'];
  const VERIFY = ['local', 'ci', 'manual'];
  const targets = cfg.context?.targets;
  if (targets != null && !isObj(targets)) errs.push('context.targets must be an object');
  else for (const [id, t] of Object.entries(targets ?? {})) {
    if (!isObj(t)) { errs.push(`context.targets.${id} must be an object`); continue; }
    if (!TARGET_KINDS.includes(t.kind)) errs.push(`context.targets.${id}.kind must be one of: ${TARGET_KINDS.join(', ')}`);
    if (t.verification != null && !VERIFY.includes(t.verification)) errs.push(`context.targets.${id}.verification must be one of: ${VERIFY.join(', ')}`);
    for (const k of ['browsers', 'devices']) if (t[k] != null && !isStrArr(t[k])) errs.push(`context.targets.${id}.${k} must be a string array`);
    for (const k of ['os', 'arch']) if (t[k] != null && (typeof t[k] !== 'string' || !t[k].trim())) errs.push(`context.targets.${id}.${k} must be a non-empty string`);
  }
  const targetIds = isObj(targets) ? new Set(Object.keys(targets)) : new Set();
  if (!cfg.areas || typeof cfg.areas !== 'object') errs.push('areas must be an object');
  for (const [n, a] of Object.entries(cfg.areas ?? {})) {
    if (!isStrArr(a.paths) || a.paths.length === 0) errs.push(`area "${n}": paths must be a non-empty string array`);
    if (a.profile && !(a.profile in (cfg.profiles ?? {}))) errs.push(`area "${n}": unknown profile "${a.profile}"`);
    if (a.language != null && (typeof a.language !== 'string' || !a.language.trim())) errs.push(`area "${n}": language must be a non-empty string`);
    if (a.target != null) {
      if (typeof a.target !== 'string' || !a.target) errs.push(`area "${n}": target must be a non-empty string`);
      else if (!targetIds.has(a.target)) errs.push(`area "${n}": unknown target "${a.target}" (define it in context.targets)`);
    }
    for (const t of a.triggers ?? []) if (!(t in cfg.areas)) errs.push(`area "${n}": trigger "${t}" is not an area`);
  }
  if (!isObj(cfg.profiles)) errs.push('profiles must be an object');
  for (const [n, p] of Object.entries(cfg.profiles ?? {})) {
    for (const [k, v] of Object.entries(p.commands ?? {})) if (typeof v !== 'string') errs.push(`profile "${n}": command "${k}" must be a string`);
    for (const g of p.gates ?? []) if (!KNOWN_GATES.includes(g)) errs.push(`profile "${n}": unknown gate "${g}" (known: ${KNOWN_GATES.join(', ')})`);
    if (p.adapter != null && (typeof p.adapter !== 'string' || !p.adapter.trim())) errs.push(`profile "${n}": adapter must be a non-empty string`);
    if (p.ref != null && typeof p.ref !== 'string') errs.push(`profile "${n}": ref must be a string`);
  }
  for (const k of ['protected', 'ignore', 'testGlobs', 'secretAllow', 'deps.allow']) {
    const key = k === 'deps.allow' ? cfg.deps?.allow : cfg[k];
    if (!isStrArr(key)) errs.push(`${k} must be a string array`);
  }
  for (const [n, m] of Object.entries(cfg.transitions ?? {})) {
    if (!m.allow || typeof m.allow !== 'object' || Array.isArray(m.allow)) {
      errs.push(`transitions.${n}: "allow" must be an object mapping state -> string[]`);
    } else {
      for (const [from, tos] of Object.entries(m.allow)) {
        if (!isStrArr(tos)) errs.push(`transitions.${n}.allow.${from} must be a string array`);
      }
    }
  }
  if (!Array.isArray(cfg.design?.allow ?? [])) errs.push('design.allow must be an array');
  else for (const [i, a] of (cfg.design?.allow ?? []).entries()) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) { errs.push(`design.allow[${i}] must be an object`); continue; }
    if (typeof a.file !== 'string' || !a.file) errs.push(`design.allow[${i}].file must be a non-empty string`);
    if (a.code != null && typeof a.code !== 'string') errs.push(`design.allow[${i}].code must be a string`);
    if (a.reason != null && typeof a.reason !== 'string') errs.push(`design.allow[${i}].reason must be a string`);
  }
  if (cfg.deps?.minAgeDays != null && (typeof cfg.deps.minAgeDays !== 'number' || cfg.deps.minAgeDays < 0)) errs.push('deps.minAgeDays must be a non-negative number');
  if (!isObj(cfg.limits)) errs.push('limits must be an object');
  if (cfg.limits?.network != null && !['off', 'ci-only', 'always'].includes(cfg.limits.network)) errs.push('limits.network must be one of: off, ci-only, always');
  for (const k of ['hookMsgChars', 'commandTimeoutSec', 'logLines', 'maxFindingsShown', 'contextHeaderMaxChars']) {
    const v = cfg.limits?.[k];
    if (v != null && (typeof v !== 'number' || !Number.isFinite(v) || v <= 0)) errs.push(`limits.${k} must be a positive number`);
  }
  if (cfg.limits?.maxRetries != null && (typeof cfg.limits.maxRetries !== 'number' || !Number.isFinite(cfg.limits.maxRetries) || cfg.limits.maxRetries < 0)) errs.push('limits.maxRetries must be a non-negative number');
  return errs;
}

export function validateConfigWarnings(user = {}) {
  if (!user || typeof user !== 'object' || Array.isArray(user)) return [];
  const KNOWN_TOP = new Set(['$schema', 'version', 'base', 'context', 'areas', 'profiles', 'design', 'deps', 'limits', 'protected', 'ignore', 'testGlobs', 'secretAllow', 'transitions']);
  const KNOWN_LIMITS = new Set(['maxRetries', 'hookMsgChars', 'commandTimeoutSec', 'logLines', 'maxFindingsShown', 'contextHeaderMaxChars', 'network']);
  const KNOWN_DEPS = new Set(['allow', 'minAgeDays']);
  const KNOWN_DESIGN = new Set(['tokenFiles', 'componentDirs', 'allow']);
  const warns = [];
  for (const k of Object.keys(user)) if (!KNOWN_TOP.has(k)) warns.push(`unknown top-level field "${k}"`);
  if (user.limits && typeof user.limits === 'object') for (const k of Object.keys(user.limits)) if (!KNOWN_LIMITS.has(k)) warns.push(`unknown limits field "${k}"`);
  if (user.deps && typeof user.deps === 'object') for (const k of Object.keys(user.deps)) if (!KNOWN_DEPS.has(k)) warns.push(`unknown deps field "${k}"`);
  if (user.design && typeof user.design === 'object') for (const k of Object.keys(user.design)) if (!KNOWN_DESIGN.has(k)) warns.push(`unknown design field "${k}"`);
  return warns;
}

export function gitShow(cwd, spec) {
  try { return execFileSync('git', ['show', spec], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 }); } catch { return null; }
}

/** In CI the policy is read from the base ref so a PR cannot weaken its own gates. */
export function loadConfig(cwd, { baseRef } = {}) {
  let raw = null, source = 'default';
  if (baseRef) {
    const t = gitShow(cwd, `${baseRef}:qa.config.json`);
    if (t != null) { raw = t; source = 'base'; }
  }
  if (raw == null) { raw = readText(path.join(cwd, 'qa.config.json')); if (raw != null) source = 'worktree'; }
  let user = {};
  if (raw != null) { try { user = JSON.parse(raw); } catch { return { cfg: mergeConfig(), source, errors: ['qa.config.json is not valid JSON'], warnings: [] }; } }
  const cfg = mergeConfig(user);
  return { cfg, source, errors: raw == null ? [] : validateConfig(cfg), warnings: raw == null ? [] : validateConfigWarnings(user) };
}

// ───────────────────────── context resolver ─────────────────────────
// Built-in, versioned language adapters. Config selects an ID; a repo can never
// inject executable adapter code. These are data-only records for v1.
export const LANGUAGE_ADAPTERS = {
  ts: { id: 'ts', version: 1, toolchain: 'node', markers: ['tsconfig.json', 'package.json'], ref: 'languages/ts.md' },
  js: { id: 'js', version: 1, toolchain: 'node', markers: ['package.json'], ref: 'languages/ts.md' },
  rust: { id: 'rust', version: 1, toolchain: 'cargo', markers: ['Cargo.toml'], ref: 'languages/rust.md' },
  python: { id: 'python', version: 1, toolchain: 'python', markers: ['pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg', 'tox.ini', 'pytest.ini'], ref: 'languages/python.md' },
  go: { id: 'go', version: 1, toolchain: 'go', markers: ['go.mod'], ref: 'languages/go.md' },
  ruby: { id: 'ruby', version: 1, toolchain: 'ruby', markers: ['Gemfile'], ref: 'languages/ruby.md' },
  java: { id: 'java', version: 1, toolchain: 'java', markers: ['pom.xml', 'build.gradle', 'build.gradle.kts'], ref: 'languages/java.md' },
  kotlin: { id: 'kotlin', version: 1, toolchain: 'kotlin', markers: ['build.gradle.kts'], ref: 'languages/kotlin.md' },
  csharp: { id: 'csharp', version: 1, toolchain: 'dotnet', markers: ['Directory.Build.props', 'global.json'], ref: 'languages/csharp.md' },
};

const quoteWin = (s) => '"' + String(s).replace(/"/g, '\\"') + '"';
const quotePosix = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

/** Platform adapters: only built-in code. A repo config selects an ID; it never injects code. */
export const PLATFORM_ADAPTERS = {
  win32: {
    id: 'win32', version: 1, shell: 'pwsh', shells: ['pwsh', 'cmd'], pathSep: '\\',
    caseSensitive: false, eol: 'crlf', timeoutMultiplier: 1.5,
    quote: quoteWin, hookCommand: (script, ide = null) => (ide ? `node ${script} --ide ${ide}` : `node ${script}`), ref: 'platforms/windows.md',
  },
  linux: {
    id: 'linux', version: 1, shell: 'bash', shells: ['bash', 'sh'], pathSep: '/',
    caseSensitive: true, eol: 'lf', timeoutMultiplier: 1,
    quote: quotePosix, hookCommand: (script, ide = null) => (ide ? `node ${script} --ide ${ide}` : `node ${script}`), ref: 'platforms/linux.md',
  },
  darwin: {
    id: 'darwin', version: 1, shell: 'zsh', shells: ['zsh', 'bash'], pathSep: '/',
    caseSensitive: false, eol: 'lf', timeoutMultiplier: 1,
    quote: quotePosix, hookCommand: (script, ide = null) => (ide ? `node ${script} --ide ${ide}` : `node ${script}`), ref: 'platforms/macos.md',
  },
};

/** Target adapters are keyed by target `kind`; config supplies the concrete id/verification. */
export const TARGET_ADAPTERS = {
  web: { id: 'web', kind: 'web', version: 1, verification: 'ci', requires: ['node'], gates: ['design-token-lint'], ref: 'targets/web.md' },
  server: { id: 'server', kind: 'server', version: 1, verification: 'ci', requires: [], gates: [], ref: 'targets/server.md' },
  mobile: { id: 'mobile', kind: 'mobile', version: 1, verification: 'manual', requires: [], gates: [], ref: 'targets/mobile.md' },
  desktop: { id: 'desktop', kind: 'desktop', version: 1, verification: 'manual', requires: [], gates: [], ref: 'targets/desktop.md' },
  embedded: { id: 'embedded', kind: 'embedded', version: 1, verification: 'manual', requires: [], gates: [], ref: 'targets/embedded.md' },
  cli: { id: 'cli', kind: 'cli', version: 1, verification: 'local', requires: [], gates: [], ref: 'targets/cli.md' },
};

export function platformAdapter(os = process.platform) {
  return PLATFORM_ADAPTERS[os] ?? PLATFORM_ADAPTERS.linux;
}

export function commandTimeout(cfg, os = process.platform) {
  const base = cfg?.limits?.commandTimeoutSec ?? DEFAULT_CONFIG.limits.commandTimeoutSec;
  return Math.round(base * platformAdapter(os).timeoutMultiplier);
}

export const registry = {
  languages: LANGUAGE_ADAPTERS,
  platforms: PLATFORM_ADAPTERS,
  targets: TARGET_ADAPTERS,
  get({ language, platform, target } = {}) {
    return {
      language: language ? LANGUAGE_ADAPTERS[language] ?? null : null,
      platform: platform ? platformAdapter(platform) : null,
      target: target ? TARGET_ADAPTERS[target] ?? null : null,
    };
  },
  assertConfig(cfg) {
    const issues = [];
    for (const [id, p] of Object.entries(cfg?.profiles ?? {})) {
      if (p?.adapter && !LANGUAGE_ADAPTERS[p.adapter]) {
        issues.push({ code: 'C007', path: 'qa.config.json', msg: `profile "${id}": unknown adapter "${p.adapter}"` });
      }
    }
    for (const [id, a] of Object.entries(cfg?.areas ?? {})) {
      if (a?.language && !LANGUAGE_ADAPTERS[a.language]) {
        issues.push({ code: 'C007', path: 'qa.config.json', msg: `area "${id}": unknown language "${a.language}"` });
      }
    }
    return issues;
  },
  refs() {
    const out = [];
    const add = (kind, id, version, ref) => { if (ref) out.push({ kind, id, version, path: ref }); };
    for (const [id, a] of Object.entries(LANGUAGE_ADAPTERS)) add('language', id, a.version, a.ref);
    for (const [id, a] of Object.entries(PLATFORM_ADAPTERS)) add('platform', id, a.version, a.ref);
    for (const [id, a] of Object.entries(TARGET_ADAPTERS)) add('target', id, a.version, a.ref);
    return [...new Map(out.map((r) => [`${r.kind}:${r.path}`, r])).values()];
  },
};

export const CONTEXT_VERSION = 1;

const LANG_BY_EXT = {
  ts: 'ts', tsx: 'ts', mts: 'ts', cts: 'ts',
  js: 'js', jsx: 'js', mjs: 'js', cjs: 'js',
  rs: 'rust', py: 'python', go: 'go', rb: 'ruby', java: 'java', kt: 'kotlin', kts: 'kotlin', cs: 'csharp',
};
const TASK_PHASES = ['plan', 'implement', 'verify', 'ship'];
const TASK_MODES = ['author', 'reviewer', 'release'];
const TASK_RISKS = ['normal', 'sensitive'];
const DEFAULT_TASK = { id: null, phase: 'implement', mode: 'author', risk: 'normal', note: null };
const toolCache = new Map();
const contextCache = new Map();

export function detectHost(env = process.env) {
  const os = process.platform;
  const shell = env.SHELL
    ? path.basename(env.SHELL).replace(/\.exe$/i, '')
    : os === 'win32'
      ? (env.PSModulePath ? 'pwsh' : 'cmd')
      : 'sh';
  return {
    os,
    arch: process.arch,
    shell,
    pathSep: path.sep,
    caseSensitive: os !== 'win32' && os !== 'darwin',
    eol: os === 'win32' ? 'crlf' : 'lf',
    source: 'detected',
  };
}

export function detectRunner(env = process.env) {
  const provider = env.GITHUB_ACTIONS ? 'github' : env.GITLAB_CI ? 'gitlab' : env.CI ? 'ci' : null;
  return { ci: !!provider, provider, os: process.platform, arch: process.arch, source: 'detected' };
}

export function detectToolVersion(tool) {
  if (toolCache.has(tool)) return toolCache.get(tool);
  let version = null;
  try {
    const isWin = process.platform === 'win32';
    const bin = isWin && ['npm', 'pnpm', 'yarn', 'npx'].includes(tool) ? `${tool}.cmd` : tool;
    const r = spawnSync(bin, ['--version'], {
      encoding: 'utf8', timeout: 2500, windowsHide: true,
      shell: isWin && /\.cmd$/i.test(bin),
    });
    if (r.status === 0) {
      const line = String(r.stdout || r.stderr || '').trim().split('\n')[0].replace(/\s+/g, ' ').slice(0, 80);
      version = line || 'present';
    }
  } catch { /* missing tool */ }
  toolCache.set(tool, version);
  return version;
}

/** Directory prefixes for globs, e.g. `apps/web/**` -> `apps/web`. */
function areaBaseDirs(paths = []) {
  return [...new Set(paths.map((g) => String(g).split('*')[0].replace(/\/+$/, '')).filter(Boolean))];
}

function findLanguageMarker(cwd, area, lang, { root = true } = {}) {
  const adapter = LANGUAGE_ADAPTERS[lang];
  if (!adapter) return null;
  const bases = areaBaseDirs(area.paths);
  for (const marker of adapter.markers) {
    for (const base of bases) {
      const direct = path.join(cwd, base, marker);
      if (fs.existsSync(direct)) return toPosix(path.relative(cwd, direct));
      try {
        for (const ent of fs.readdirSync(path.join(cwd, base), { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const nested = path.join(cwd, base, ent.name, marker);
          if (fs.existsSync(nested)) return toPosix(path.relative(cwd, nested));
        }
      } catch { /* missing dir */ }
    }
    if (root && fs.existsSync(path.join(cwd, marker))) return marker;
  }
  return null;
}

function isDocOnlyArea(area) {
  const paths = area.paths ?? [];
  if (!paths.length) return false;
  return paths.every((p) => (
    /\*\*\/\*\.(md|mdx|txt|rst|adoc)$/i.test(p)
    || /\.(md|mdx|txt|rst|adoc)$/i.test(p)
    || /(^|\/)(docs?|documentation)(\/|$)/i.test(p)
  ));
}

function detectAreaLanguage(cwd, area, files) {
  const counts = {};
  for (const f of files) {
    if (!matchAny(f, area.paths ?? [])) continue;
    const lang = LANG_BY_EXT[path.extname(f).slice(1).toLowerCase()];
    if (lang) counts[lang] = (counts[lang] ?? 0) + 1;
  }
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  if (best) return { language: best, source: 'detected:changed-files' };
  if (isDocOnlyArea(area)) return { language: 'unknown', source: 'not-a-code-area' };
  // Prefer a marker located inside the area before a repo-root marker: a Rust
  // workspace can legitimately sit beside a JS tooling package.json.
  for (const lang of Object.keys(LANGUAGE_ADAPTERS)) {
    const marker = findLanguageMarker(cwd, area, lang, { root: false });
    if (marker) return { language: lang, source: `detected:${marker}` };
  }
  for (const lang of Object.keys(LANGUAGE_ADAPTERS)) {
    const marker = findLanguageMarker(cwd, area, lang, { root: true });
    if (marker) return { language: lang, source: `detected:${marker}` };
  }
  return { language: 'unknown', source: 'unknown' };
}

function detectAreaTarget(area, targets, files = []) {
  if (area.target) return { target: area.target, source: 'qa.config.json' };
  const hay = (area.paths ?? []).join(' ');
  const pathGuess = /(^|\/)(?:apps\/)?(?:web|frontend|client)(?:\/|$)/.test(hay) ? 'web'
    : /(^|\/)(?:api|server|backend)(?:\/|$)/.test(hay) ? 'server'
      : null;
  if (pathGuess && targets[pathGuess]) return { target: pathGuess, source: 'detected:path' };
  for (const f of files) {
    if (!matchAny(f, area.paths ?? [])) continue;
    if (/\.(tsx?|jsx?|vue|svelte|css|scss|sass|less|html)$/i.test(f) && targets.web) {
      return { target: 'web', source: 'detected:changed-files' };
    }
    if (/\.(py|go|rs|rb|java|kt|kts|cs|php)$/i.test(f) && targets.server) {
      return { target: 'server', source: 'detected:changed-files' };
    }
  }
  const targetKeys = Object.keys(targets);
  const hint = targetKeys.length === 0
    ? 'define context.targets (e.g. { web: { kind: "web" }, server: { kind: "server" } }) and set areas.<id>.target'
    : `no target matches; available: ${targetKeys.join(', ')}`;
  return { target: null, source: 'unknown', hint };
}

function detectOrphanAreas(cwd, cfg) {
  const orphans = [];
  for (const [id, area] of Object.entries(cfg.areas ?? {})) {
    const paths = area.paths ?? [];
    const hasAny = paths.some((p) => {
      const base = String(p).split('*')[0].replace(/\/+$/, '');
      if (!base) return true;
      try { return fs.existsSync(path.join(cwd, base)); } catch { return false; }
    });
    if (!hasAny) orphans.push(id);
  }
  return orphans;
}

function parseTaskText(text) {
  if (text == null) return null;
  let o;
  try { o = JSON.parse(text); } catch { return { invalid: '.qa/task.json is not valid JSON' }; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return { invalid: '.qa/task.json must be a JSON object' };
  const task = { ...DEFAULT_TASK };
  if (o.id != null) { if (typeof o.id !== 'string') return { invalid: 'task.id must be a string' }; task.id = o.id || null; }
  if (o.phase != null) { if (!TASK_PHASES.includes(o.phase)) return { invalid: `task.phase must be one of: ${TASK_PHASES.join(', ')}` }; task.phase = o.phase; }
  if (o.mode != null) { if (!TASK_MODES.includes(o.mode)) return { invalid: `task.mode must be one of: ${TASK_MODES.join(', ')}` }; task.mode = o.mode; }
  if (o.risk != null) { if (!TASK_RISKS.includes(o.risk)) return { invalid: `task.risk must be one of: ${TASK_RISKS.join(', ')}` }; task.risk = o.risk; }
  if (o.note != null) { if (typeof o.note !== 'string') return { invalid: 'task.note must be a string' }; task.note = o.note; }
  return { task };
}

export function loadTaskFile(cwd, { baseRef } = {}) {
  const head = parseTaskText(readText(path.join(cwd, '.qa/task.json')));
  const base = baseRef ? parseTaskText(gitShow(cwd, `${baseRef}:.qa/task.json`)) : null;
  let task = { ...DEFAULT_TASK };
  let source = 'default';
  if (baseRef) {
    // Policy comes from the base ref. Head may raise risk but never lower it.
    if (base?.task) { task = { ...base.task }; source = 'base'; }
    if (head?.task?.risk === 'sensitive' || base?.task?.risk === 'sensitive') task.risk = 'sensitive';
  } else if (head?.task) {
    task = { ...head.task };
    source = '.qa/task.json';
  }
  return { task, source, invalid: base?.invalid ?? head?.invalid ?? null };
}

function toolsForAreas(areas) {
  const tools = new Set(['node', 'git']);
  for (const a of areas) {
    const lang = a.language;
    if (lang === 'rust') { tools.add('cargo'); tools.add('rustc'); }
    else if (lang === 'python') { tools.add('python'); tools.add('pytest'); }
    else if (lang === 'go') tools.add('go');
    else if (lang === 'ts' || lang === 'js') tools.add('npm');
  }
  return [...tools];
}

/**
 * Read-only context resolution. It never mutates policy and never touches the
 * network. `files` are repo-relative paths; when omitted, areas are reported but
 * not marked active. Set `detectTools` only outside the hot check path.
 */
export function resolveContext(cwd, { cfg, files = [], mode = 'worktree', base, detectTools = true } = {}) {
  const loaded = cfg ? { cfg, errors: [], source: 'provided' } : loadConfig(cwd, { baseRef: mode === 'ci' ? base : undefined });
  const conf = cfg ?? loaded.cfg;
  const baseRef = mode === 'ci' ? base : undefined;
  const scope = loadScope(cwd, { baseRef });
  const taskInfo = loadTaskFile(cwd, { baseRef });
  // Cache key: policy + task + scope + the exact diff + platform. Any config
  // edit invalidates it; no cache can leak across repos because `conf` is included.
  const cacheKey = sha1(JSON.stringify({
    cwd: path.resolve(cwd), mode, base: baseRef ?? null, detectTools, platform: `${process.platform}-${process.arch}`,
    files: [...files].sort(), cfg: conf, task: taskInfo, scope: scope?.allow ?? null,
  }));
  if (contextCache.has(cacheKey)) return contextCache.get(cacheKey);
  const routed = route(files, conf);
  const active = files.length ? new Set(routed.areas) : null;
  const issues = [];
  for (const e of loaded.errors ?? []) issues.push({ code: 'C001', path: 'qa.config.json', msg: e });
  if (taskInfo.invalid) issues.push({ code: 'C005', path: '.qa/task.json', msg: taskInfo.invalid });
  // Declared-but-unknown IDs are config problems even when the area is inactive.
  issues.push(...registry.assertConfig(conf));

  const targetsById = conf.context?.targets ?? {};
  const areas = Object.entries(conf.areas ?? {}).map(([id, a]) => {
    const detected = detectAreaLanguage(cwd, a, files);
    const language = a.language ?? detected.language;
    const target = detectAreaTarget(a, targetsById, files);
    const profile = a.profile ?? null;
    const isActive = active ? active.has(id) : true;
    if (isActive) {
      if (a.language) {
        const marker = findLanguageMarker(cwd, a, a.language, { root: true });
        if (!marker) {
          issues.push({ code: 'C004', path: 'qa.config.json', msg: `area "${id}": language "${a.language}" declared but no ${(LANGUAGE_ADAPTERS[a.language]?.markers ?? ['project marker']).join('/')} found` });
        } else if (detected.language !== 'unknown' && detected.language !== a.language && detected.source === 'detected:changed-files') {
          issues.push({ code: 'C004', path: 'qa.config.json', msg: `area "${id}": declared "${a.language}" but changed files are ${detected.language}` });
        }
      }
      if (isActive && profile && !a.language && !conf.profiles?.[profile]?.adapter && language === 'unknown') {
        issues.push({ code: 'C007', path: 'qa.config.json', msg: `area "${id}": no language detected; declare areas.${id}.language or a profile adapter` });
      }
    }
    return {
      id,
      paths: a.paths ?? [],
      profile,
      language,
      target: target.target,
      targetHint: target.hint ?? null,
      active: active ? active.has(id) : null,
      source: { language: a.language ? 'qa.config.json' : detected.source, target: target.source },
    };
  });

  const targets = Object.entries(targetsById).map(([id, t]) => ({ id, ...t }));
  const capabilities = {};
  if (detectTools) for (const tool of toolsForAreas(areas)) capabilities[tool] = detectToolVersion(tool);
  const sources = {
    task: taskInfo.source,
    scope: scope ? (mode === 'ci' ? 'base' : 'worktree') : 'none',
    'host.os': 'detected', 'host.arch': 'detected', 'host.shell': 'detected',
    'runner.ci': 'detected', 'runner.provider': 'detected',
  };
  for (const a of areas) {
    sources[`areas.${a.id}.language`] = a.source.language;
    sources[`areas.${a.id}.target`] = a.source.target;
  }
  const ctx = {
    version: CONTEXT_VERSION,
    task: { ...taskInfo.task, source: taskInfo.source },
    scope: scope ? { allow: scope.allow, source: mode === 'ci' ? 'base' : 'worktree' } : { allow: null, source: 'none' },
    host: detectHost(),
    runner: detectRunner(),
    areas,
    targets,
    capabilities,
    sources,
    orphanAreas: detectOrphanAreas(cwd, conf),
  };
  const result = { ctx, issues };
  if (contextCache.size >= 32) contextCache.delete(contextCache.keys().next().value);
  contextCache.set(cacheKey, result);
  return result;
}

/** Compact context for agents: active areas only, omitting sources, capabilities, orphanAreas, and task.note. */
export function contextActiveJson(ctx) {
  const activeAreas = (ctx.areas ?? [])
    .filter((a) => a.active === true)
    .map((a) => ({ id: a.id, language: a.language, profile: a.profile, target: a.target }));
  const targetMap = new Map((ctx.targets ?? []).map((t) => [t.id, t]));
  const seen = new Set();
  const usedTargets = [];
  for (const a of activeAreas) {
    if (a.target && targetMap.has(a.target) && !seen.has(a.target)) {
      seen.add(a.target);
      usedTargets.push(targetMap.get(a.target));
    }
  }
  return {
    version: ctx.version,
    task: { id: ctx.task.id, phase: ctx.task.phase, mode: ctx.task.mode, risk: ctx.task.risk },
    scope: { allow: ctx.scope.allow, source: ctx.scope.source },
    host: `${ctx.host.os}-${ctx.host.arch}/${ctx.host.shell}`,
    areas: activeAreas,
    targets: usedTargets,
  };
}

export function contextFingerprint(ctx) {
  return sha1(JSON.stringify({
    version: ctx.version,
    task: ctx.task,
    scope: ctx.scope,
    host: ctx.host,
    runner: ctx.runner,
    areas: ctx.areas.map((a) => ({ id: a.id, language: a.language, profile: a.profile, target: a.target })),
    targets: ctx.targets,
  }));
}

export function contextHeader(ctx, { maxChars = 220 } = {}) {
  const visible = ctx.areas.filter((a) => a.active !== false);
  const join = (vals) => { const s = [...new Set(vals.filter(Boolean))]; return s.length ? s.join(',') : '-'; };
  const ids = join(visible.map((a) => a.id));
  const langs = join(visible.map((a) => a.language).filter((l) => l && l !== 'unknown'));
  const profiles = join(visible.map((a) => a.profile));
  const targets = join(visible.map((a) => a.target));
  const head = `qa-ctx v${ctx.version} task=${ctx.task.id ?? '-'} phase=${ctx.task.phase} mode=${ctx.task.mode} risk=${ctx.task.risk}`;
  const tail = `host=${ctx.host.os}-${ctx.host.arch}/${ctx.host.shell} env=${ctx.runner.ci ? 'ci' : 'local'} scope=${ctx.scope.allow ? ctx.scope.allow.length : 0}`;
  const build = (n) => `${head} area=${clip(ids, n)} lang=${clip(langs, n)} profile=${clip(profiles, n)} target=${clip(targets, n)} ${tail}`;
  let line = build(32);
  if (line.length > maxChars) line = build(16);
  return clip(line, maxChars);
}

export function explainContextField(ctx, field) {
  if (!field) return 'usage: qa context --explain <field> (e.g. host.os, task, areas.web.language)';
  const parts = String(field).split('.');
  let value = ctx;
  for (const p of parts) {
    if (value == null || typeof value !== 'object') return `unknown field: ${field}`;
    if (Array.isArray(value)) {
      const item = value.find((x) => x && x.id === p);
      if (!item) return `unknown field: ${field}`;
      value = item;
    } else if (p in value) value = value[p];
    else return `unknown field: ${field}`;
  }
  const rendered = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return `${field} = ${rendered}\n  source : ${ctx.sources[field] ?? 'derived'}`;
}

// ───────────────────────── scope router ─────────────────────────
export function route(files, cfg) {
  const active = new Set();
  const byArea = {};
  const unmapped = [];
  for (const f of files) {
    if (matchAny(f, cfg.ignore)) continue;
    let hit = false;
    for (const [name, a] of Object.entries(cfg.areas)) {
      if (matchAny(f, a.paths)) {
        hit = true; active.add(name); (byArea[name] ??= []).push(f);
        for (const t of a.triggers ?? []) active.add(t); // contract edge: consumers activate
      }
    }
    if (!hit) unmapped.push(f);
  }
  const areas = [...active].sort();
  const profiles = [...new Set(areas.map((n) => cfg.areas[n]?.profile).filter(Boolean))];
  return { areas, profiles, byArea, unmapped };
}

// ───────────────────────── git diff ─────────────────────────
export function parseDiff(text) {
  const files = [];
  let cur = null, inHunk = false, n = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      cur = { path: m ? m[2] : null, old: m ? m[1] : null, status: 'M', added: [], removed: [] };
      files.push(cur); inHunk = false; continue;
    }
    if (!cur) continue;
    if (!inHunk) {
      if (line.startsWith('new file mode')) cur.status = 'A';
      else if (line.startsWith('deleted file mode')) cur.status = 'D';
      else if (line.startsWith('rename from ')) { cur.status = 'R'; cur.old = line.slice(12); }
      else if (line.startsWith('rename to ')) cur.path = line.slice(10);
      else if (line.startsWith('+++ b/')) cur.path = line.slice(6);
      else if (line.startsWith('--- a/')) cur.old = line.slice(6);
      else if (line.startsWith('@@')) { const m = /\+(\d+)/.exec(line); n = m ? +m[1] : 0; inHunk = true; }
      continue;
    }
    if (line.startsWith('@@')) { const m = /\+(\d+)/.exec(line); n = m ? +m[1] : 0; }
    else if (line.startsWith('+')) cur.added.push({ n: n++, text: line.slice(1) });
    else if (line.startsWith('-')) cur.removed.push(line.slice(1));
  }
  return files.filter((f) => f.path);
}

const git = (cwd, args) => execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 128 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const hasHead = (cwd) => { try { git(cwd, ['rev-parse', '--verify', 'HEAD']); return true; } catch { return false; } };

/** mode: 'ci' | 'base' (committed diff vs base), 'staged', 'worktree'. */
export function getDiff({ cwd, mode, base, paths } = {}) {
  const wanted = paths?.length ? new Set(paths.map(toPosix)) : null;
  const pathArgs = wanted ? ['--', ...wanted] : [];
  let text = '';
  const mb = () => { try { return git(cwd, ['merge-base', base, 'HEAD']).trim(); } catch { return base; } };
  if (mode === 'ci' || mode === 'base') text = git(cwd, ['diff', '-U0', '--no-color', '-M', `${mb()}..HEAD`, ...pathArgs]);
  else if (mode === 'staged') text = git(cwd, ['diff', '--cached', '-U0', '--no-color', '-M', ...pathArgs]);
  else text = git(cwd, ['diff', hasHead(cwd) ? 'HEAD' : EMPTY_TREE, '-U0', '--no-color', '-M', ...pathArgs]);
  const files = parseDiff(text);
  if (mode === 'worktree') {
    let untracked = git(cwd, ['ls-files', '-o', '--exclude-standard']).split('\n').filter(Boolean);
    if (wanted) untracked = untracked.filter((f) => wanted.has(toPosix(f)));
    for (const f of untracked) {
      const abs = path.join(cwd, f);
      let content = null;
      try { if (fs.statSync(abs).size < 1 << 20) content = fs.readFileSync(abs, 'utf8'); } catch { /* skip */ }
      if (content == null || content.includes('\u0000')) { files.push({ path: f, old: null, status: 'A', added: [], removed: [] }); continue; }
      files.push({ path: f, old: null, status: 'A', added: content.split('\n').map((t, i) => ({ n: i + 1, text: t })), removed: [] });
    }
  }
  return files.filter((f) => !f.path.startsWith(RUN_DIR + '/'));
}

/** Old/new file content readers for manifest comparison, per mode. */
export function contentReaders({ cwd, mode, base }) {
  let mbRef = base;
  if (mode === 'ci' || mode === 'base') { try { mbRef = git(cwd, ['merge-base', base, 'HEAD']).trim(); } catch { /* keep */ } }
  return {
    old: (p) => gitShow(cwd, `${mode === 'ci' || mode === 'base' ? mbRef : 'HEAD'}:${p}`),
    new: (p) => (mode === 'ci' || mode === 'base' ? gitShow(cwd, `HEAD:${p}`) : mode === 'staged' ? gitShow(cwd, `:${p}`) : readText(path.join(cwd, p))),
  };
}

// ───────────────────────── gate: protected paths + scope ─────────────────────────
export function gateProtected(files, cfg, ctx) {
  const out = [];
  for (const f of files) {
    for (const p of new Set([f.path, f.old].filter(Boolean))) {
      if (matchAny(p, cfg.protected, true)) { out.push(finding('P001', p, 'protected path', null, ctx)); break; }
    }
  }
  return out;
}

export function loadScope(cwd, { baseRef } = {}) {
  let raw = null;
  if (baseRef) {
    const t = gitShow(cwd, `${baseRef}:.qa/scope.json`);
    if (t != null) { raw = t; }
    else { return null; } // CI mode: base ref has no scope.json → no scope
  } else {
    raw = readText(path.join(cwd, '.qa/scope.json'));
  }
  const j = raw ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : null;
  return j && Array.isArray(j.allow) ? j : null;
}

export function gateScope(files, cfg, ctx, scope, routed) {
  const out = [];
  if (scope) {
    for (const f of files) {
      if (matchAny(f.path, cfg.ignore)) continue;
      // The scope file is how a human grants scope; it must never violate its own scope.
      if (f.path === '.qa/scope.json') continue;
      if (!matchAny(f.path, scope.allow)) out.push(finding('S001', f.path, `outside task scope [${scope.allow.join(', ')}]`, null, ctx));
    }
    if (files.some((f) => f.path === '.qa/scope.json')) out.push(finding('S003', '.qa/scope.json', 'scope file changed', null, ctx));
  }
  for (const u of routed.unmapped) out.push(finding('S002', u, 'not mapped to any area', null, ctx));
  return out;
}

// ───────────────────────── gate: test integrity ─────────────────────────
// Anchored: a real skip/only directive starts the statement (after indentation),
// not inside a string assignment like `const s = "it.skip(...)"`.
const SKIP_RES = [
  /^it\.concurrent\.skip\b/,
  /^(?:test|describe)\.describe\.(?:skip|todo)\b/,
  /^(?:it|test|describe|context|suite)\.(?:skip|todo)\b/,
  /^(?:xit|xtest|xdescribe)\s*\(/,
  /^@pytest\.mark\.(?:skip|xfail)\b/,
  /^#\[ignore\b/,
  /^pytest\.skip\s*\(/,
  /^@unittest\.skip/,
  /^(?:self\.)?skipTest\s*\(/,
  /^t\.Skip(?:f|Now)?\s*\(/,
  /^@(?:Disabled|Ignore)\b/,
  /^#\[ignore\b/,
];
const ONLY_RES = [
  /^it\.concurrent\.only\b/,
  /^(?:test|describe)\.describe\.only\b/,
  /^(?:it|test|describe|context|suite)\.only\b/,
  /^f(?:it|describe)\s*\(/,
];
const THRESH_RE = /["']?(threshold|fail_under|fail-under|minCoverage|lines|branches|functions|statements)["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i;

export const isSkipLine = (t) => {
  if (typeof t !== 'string') return false;
  const s = t.trimStart();
  if (!s) return false;
  // Comments are documentation, not executed tests. Rust attributes (`#[ignore]`)
  // are the one `#` form that is real code.
  if (/^(?:\/\/|\/\*|\*|<!--|--)/.test(s)) return false;
  if (/^#/.test(s) && !/^#\[/.test(s)) return false;
  return SKIP_RES.some((re) => re.test(s)) || ONLY_RES.some((re) => re.test(s));
};

export function countAssertions(text) {
  const G = /\b(?:expect|assert[A-Za-z_]*|should|require\.\w+)\b/g;
  let c = 0, m;
  while ((m = G.exec(text)) !== null) c++;
  return c;
}

export function gateTestIntegrity(files, cfg, ctx) {
  const out = [];
  const rxTest = /#\[(?:tokio::)?test\]/;
  for (const f of files) {
    const isTest = matchAny(f.path, cfg.testGlobs) || (f.old && matchAny(f.old, cfg.testGlobs));
    if (f.status === 'D' && isTest) out.push(finding('T001', f.path, 'test file deleted', null, ctx));
    if (isTest && f.status !== 'D') {
      // isSkipLine handles JS/TS/Python/Go/Java and Rust #[ignore] on added lines.
      for (const l of f.added) if (isSkipLine(l.text)) { out.push(finding('T002', f.path, `skip/only added: ${clip(l.text.trim(), 60)}`, l.n, ctx)); }
      // Removing #[test] or #[tokio::test] weakens test coverage; adding new tests is allowed.
      for (const t of f.removed) {
        if (rxTest.test(t)) { out.push(finding('T002', f.path, `test removed: ${clip(t.trim(), 60)}`, null, ctx)); }
      }
      let added = 0, removed = 0;
      for (const l of f.added) added += countAssertions(l.text);
      for (const t of f.removed) removed += countAssertions(t);
      if (removed - added >= 2) out.push(finding('T003', f.path, `assertions: -${removed} +${added}`, null, ctx));
    }
    const was = new Map();
    for (const t of f.removed) { const m = THRESH_RE.exec(t); if (m) was.set(m[1].toLowerCase(), parseFloat(m[2])); }
    for (const l of f.added) {
      const m = THRESH_RE.exec(l.text);
      if (m && was.has(m[1].toLowerCase()) && parseFloat(m[2]) < was.get(m[1].toLowerCase())) {
        out.push(finding('T004', f.path, `${m[1]} lowered ${was.get(m[1].toLowerCase())} -> ${m[2]}`, l.n, ctx));
      }
    }
  }
  return out;
}

// ───────────────────────── gate: secrets ─────────────────────────
const SECRET_PATTERNS = [
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['GitHub fine-grained token', /\bgithub_pat_[A-Za-z0-9_]{22,}\b/],
  ['Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI-style key', /\bsk-(?:proj-)?[A-Za-z0-9]{32,}\b/],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Stripe live key', /\bsk_live_[0-9a-zA-Z]{24,}\b/],
  ['Private key block', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/],
];
const GENERIC_RE = /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)\b["']?\s*[:=]\s*["']([^"'\s]{12,})["']/i;
const PLACEHOLDER_RE = /example|sample|placeholder|changeme|your[_-]|x{4,}|<.*>|\$\{|process\.env|import\.meta\.env|env\(/i;

function entropy(s) {
  const m = new Map();
  for (const c of s) m.set(c, (m.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of m.values()) { const p = n / s.length; h -= p * Math.log2(p); }
  return h;
}

/** Returns [{name, strong}] for one line of text. Never returns the secret itself. */
export function scanLine(text) {
  const hits = [];
  for (const [name, re] of SECRET_PATTERNS) if (re.test(text)) hits.push({ name, strong: true });
  const g = GENERIC_RE.exec(text);
  if (g && !PLACEHOLDER_RE.test(g[1]) && entropy(g[1]) >= 3.5) hits.push({ name: 'credential assignment', strong: false });
  return hits;
}
export const scanText = (t) => t.split('\n').flatMap((l) => scanLine(l));

export function redact(text) {
  let s = text;
  for (const [, re] of SECRET_PATTERNS) s = s.replace(new RegExp(re.source, 'g'), '[REDACTED]');
  return s.replace(new RegExp(GENERIC_RE.source, 'gi'), (m, v) => m.replace(v, '[REDACTED]'));
}

const ENV_FILE_RE = /(^|\/)\.env(\.[^/]+)?$/;
const ENV_OK_RE = /\.(example|sample|template|dist)$/;

export function gateSecrets(files, cfg, ctx) {
  const out = [];
  for (const f of files) {
    if (f.status === 'D' || matchAny(f.path, cfg.secretAllow) || matchAny(f.path, cfg.ignore)) continue;
    if (ENV_FILE_RE.test(f.path) && !ENV_OK_RE.test(f.path)) out.push(finding('K002', f.path, 'must not be committed', null, ctx));
    if (/\.lock$|package-lock\.json$|pnpm-lock\.yaml$|go\.sum$/.test(f.path)) continue;
    for (const l of f.added) {
      for (const h of scanLine(l.text)) out.push(finding(h.strong ? 'K001' : 'K003', f.path, `${h.name} pattern`, l.n, ctx));
    }
  }
  return out;
}

// ───────────────────────── gate: dependencies ─────────────────────────
const LOCKFILES = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|go\.sum|Cargo\.lock|Gemfile\.lock|uv\.lock)$/;
const MANIFESTS = /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|go\.mod|Cargo\.toml|Gemfile|pom\.xml)$/;
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall'];

function npmDeps(j) {
  const out = {};
  for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [n, v] of Object.entries(j?.[k] ?? {})) if (!/^(workspace|file|link):/.test(String(v))) out[n] = v;
  }
  return out;
}
const parseJson = (t) => { try { return t ? JSON.parse(t) : null; } catch { return null; } };

/** Returns { findings, newDeps:[{eco,name,file}] } (sync, offline). */
export function gateDeps(files, cfg, ctx, readers) {
  const out = [];
  const newDeps = [];
  const manifestTouched = files.some((f) => MANIFESTS.test(f.path));
  for (const f of files) {
    if (f.status === 'D') continue;
    if (/(^|\/)package\.json$/.test(f.path)) {
      const oldJ = parseJson(readers.old(f.old ?? f.path)); const newJ = parseJson(readers.new(f.path));
      if (!newJ) continue;
      const a = npmDeps(oldJ), b = npmDeps(newJ);
      for (const name of Object.keys(b)) {
        if (!(name in a) && !cfg.deps.allow.includes(name)) { newDeps.push({ eco: 'npm', name, file: f.path }); out.push(finding('D001', f.path, `new npm dependency: ${name}@${b[name]}`, null, ctx)); }
      }
      for (const s of INSTALL_SCRIPTS) {
        if (newJ.scripts?.[s] && newJ.scripts[s] !== oldJ?.scripts?.[s]) out.push(finding('D002', f.path, `scripts.${s} added or changed`, null, ctx));
      }
    } else if (/(^|\/)requirements[^/]*\.txt$/.test(f.path)) {
      for (const l of f.added) {
        const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:[=<>!~;\[#]|$)/.exec(l.text);
        if (m && !cfg.deps.allow.includes(m[1]) && !l.text.trim().startsWith('#')) { newDeps.push({ eco: 'pypi', name: m[1], file: f.path }); out.push(finding('D001', f.path, `new python dependency: ${m[1]}`, l.n, ctx)); }
      }
    } else if (/(^|\/)go\.mod$/.test(f.path)) {
      for (const l of f.added) {
        const m = /^\s*(?:require\s+)?([\w.-]+\.[\w.-]+\/[\w./~-]+)\s+v[\d.]+/.exec(l.text);
        if (m && !cfg.deps.allow.includes(m[1])) out.push(finding('D001', f.path, `new go module: ${m[1]}`, l.n, ctx));
      }
    } else if (/(^|\/)(Cargo\.toml|pyproject\.toml)$/.test(f.path)) {
      for (const l of f.added) {
        const m = /^([A-Za-z0-9_-]+)\s*=\s*(?:"|\{)/.exec(l.text);
        if (m && !['name', 'version', 'edition', 'description', 'license', 'authors', 'readme', 'requires-python'].includes(m[1]) && !cfg.deps.allow.includes(m[1])) {
          out.push(finding('D001', f.path, `possible new dependency: ${m[1]} (heuristic)`, l.n, ctx));
        }
      }
    }
  }
  if (!manifestTouched) for (const f of files) if (LOCKFILES.test(f.path)) out.push(finding('D003', f.path, 'lockfile changed but no manifest did', null, ctx));
  return { findings: out, newDeps };
}

/** PyPI exposes file upload times, not a project `time.created`. Use the latest release. */
export function pypiPublishedAt(j) {
  const times = [];
  const add = (v) => { if (!v) return; const t = Date.parse(v); if (Number.isFinite(t)) times.push(t); };
  const latest = j?.info?.version;
  const rel = latest ? j?.releases?.[latest] : null;
  if (Array.isArray(rel)) for (const f of rel) add(f?.upload_time_iso_8601 ?? f?.upload_time);
  if (!times.length && Array.isArray(j?.urls)) for (const f of j.urls) add(f?.upload_time_iso_8601 ?? f?.upload_time);
  if (!times.length && j?.releases && typeof j.releases === 'object') {
    for (const files of Object.values(j.releases)) if (Array.isArray(files)) for (const f of files) add(f?.upload_time_iso_8601 ?? f?.upload_time);
  }
  return times.length ? Math.max(...times) : NaN;
}

/** Check crates.io age for a package version. TODO: implement crates.io API; currently returns NaN and gateDepsOnline skips non-npm/pypi. */
export function cratesIoAge(packageName, version) {
  if (!packageName || typeof packageName !== 'string') return NaN;
  if (/^\d+\.\d+\.\d+/.test(version)) return NaN;
  return NaN;
}

/** Workspace routing via `cargo metadata --no-deps --format-version 1`. */
export function cargoMetadata(cwd) {
  try {
    const output = execFileSync('cargo', ['metadata', '--no-deps', '--format-version=1'], {
      cwd, encoding: 'utf8', timeout: 60000,
    });
    return JSON.parse(output);
  } catch { return null; }
}

/** Parse [dependencies] from Cargo.toml content. */
function parseCargoDeps(tomlContent) {
  const deps = {};
  const lines = tomlContent.split('\n');
  let inDeps = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '[dependencies]') { inDeps = true; continue; }
    if (inDeps && trimmed.startsWith('[')) { inDeps = false; continue; }
    if (inDeps && trimmed && !trimmed.startsWith('#')) {
      const m = trimmed.match(/^([a-zA-Z0-9_.-]+)\s*=\s*["']?((?:[^"'\s]+))["']?\s*$/);
      if (m) { deps[m[1]] = { version: m[2] }; }
    }
  }
  return deps;
}

/** Online registry check (CI): existence + age for npm and pypi. Network failures or unsupported ecosystems yield no finding. */
export async function gateDepsOnline(newDeps, cfg, ctx, fetchImpl = globalThis.fetch) {
  const out = [];
  if (!fetchImpl) return out;
  for (const d of newDeps) {
    if (d.eco !== 'npm' && d.eco !== 'pypi') continue;
    const url = d.eco === 'npm' ? `https://registry.npmjs.org/${d.name.replace('/', '%2F')}` : `https://pypi.org/pypi/${encodeURIComponent(d.name)}/json`;
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(5000) });
      if (res.status === 404) { out.push(finding('D004', d.file, `${d.name} not found on ${d.eco} registry`, null, ctx)); continue; }
      if (!res.ok) continue;
      const j = await res.json();
      const created = d.eco === 'pypi'
        ? pypiPublishedAt(j)
        : (j?.time?.created ? Date.parse(j.time.created) : NaN);
      if (Number.isFinite(created) && (Date.now() - created) / 86400000 < cfg.deps.minAgeDays) out.push(finding('D005', d.file, `${d.name} is younger than ${cfg.deps.minAgeDays} days`, null, ctx));
    } catch { /* offline: skip */ }
  }
  return out;
}

/**
 * Vulnerability scanning via `npm audit`.
 * CI + online only: this makes a network call and is too slow for a local turn.
 * Injected `execImpl` keeps it testable without touching the network.
 */
export async function gateDepsVuln(files, cfg, ctx, { cwd, execImpl = execFileSync } = {}) {
  const out = [];
  if (!ctx?.ci || !ctx?.online || !cwd) return out;
  if (cfg?.limits?.network === 'off') return out;
  // Only run if there's a package.json or lockfile in the changed files
  const hasPackageJson = files.some((f) => /(^|\/)package\.json$/.test(f.path));
  const hasLockFile = files.some((f) => /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(f.path));
  if (!hasPackageJson && !hasLockFile) return out;

  let stdout = '';
  try {
    stdout = execImpl('npm', ['audit', '--json'], { cwd, encoding: 'utf8', maxBuffer: 32 << 20 });
  } catch (e) {
    // npm audit exits non-zero when vulnerabilities are found; the JSON is still on stdout.
    stdout = e?.stdout ?? '';
  }
  if (!stdout) return out;
  let data;
  try { data = JSON.parse(stdout); } catch { return out; }
  const vulns = data?.vulnerabilities;
  if (!vulns || typeof vulns !== 'object') return out;
  const manifest = files.find((f) => /(^|\/)package\.json$/.test(f.path))?.path
    ?? files.find((f) => /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(f.path))?.path
    ?? null;
  for (const [name, info] of Object.entries(vulns).slice(0, 25)) {
    const severity = String(info?.severity ?? 'moderate');
    const via = (Array.isArray(info?.via) ? info.via : [])
      .map((v) => (typeof v === 'string' ? v : v?.title ?? v?.url))
      .filter(Boolean);
    const range = info?.range ? ` ${info.range}` : '';
    const msg = `${name}${range}: ${severity}${via.length ? ` — ${clip(via.join('; '), 120)}` : ''}`;
    const f = finding('D006', manifest, msg, null, ctx);
    if (severity === 'critical' || severity === 'high') f.sev = 'error';
    out.push(f);
  }
  return out;
}

// ───────────────────────── gate: FE design tokens ─────────────────────────
const FE_EXT = /\.(?:[jt]sx?|css|scss|sass|less|html|vue|svelte)$/;
const COMMENT_LINE_RE = /^\s*(?:#|\/\/|\/\*|\*|<!--)/;
const HEX_TOKEN_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/g;
// Hex color, but not inside a comment line and not an anchor/url/selector.
// Matches the value in `color: #fff`, `const c = "#fff"`, `fill="#fff"`, `["#fff"]`.
export function isHexColorLiteral(line) {
  if (/(?:href|xlink:href|id)\s*=\s*["']?#|url\(\s*#/i.test(line)) return false;
  for (const m of line.matchAll(HEX_TOKEN_RE)) {
    const before = line.slice(0, m.index);
    const after = line.slice(m.index + m[0].length);
    // CSS selector: `#abc {`, `a, #abc {`, `#abc:hover`.
    if (/^\s*$/.test(before) && /^\s*(?:[{,:>+~]|$)/.test(after)) continue;
    if (/,\s*$/.test(before) && /^\s*[{,:>+~]/.test(after)) continue;
    // Value context: after ':', '=', '(', '[', '{', ',', '?', '+', or arrow.
    if (/(?:[:=([{,?+]|=>)\s*["']?$/.test(before)) return true;
  }
  return false;
}
const RGB_RE = /\b(?:rgba?|hsla?)\(\s*\d/;
// Inline style attribute in HTML (style="...") or React object style (style={{...}}).
const INLINE_RE = /\bstyle\s*=\s*(?:\{\{|"|')/;
// Arbitrary px in CSS value context (padding: 13px), not JS array ([12px]).
const PX_RE = /\d+(?:\.\d+)?px\b/;

function allowedDesignCodes(file, cfg) {
  const set = new Set();
  for (const a of cfg.design?.allow ?? []) {
    if (a && typeof a.file === 'string' && matchAny(file, [a.file])) set.add(a.code ?? '*');
  }
  return set;
}

/** Inline waivers are not trusted: they are an undocumented, agent-writable bypass. */
export function gateWaivers(files, cfg, ctx) {
  const out = [];
  for (const f of files) {
    if (f.status === 'D' || matchAny(f.path, cfg.ignore)) continue;
    if (f.path.startsWith('.qa/')) continue;
    if (/\.(md|mdx|txt|rst|adoc)$/i.test(f.path)) continue;
    for (const l of f.added) {
      if (/\bqa-ignore\b/.test(l.text)) out.push(finding('C003', f.path, 'inline qa-ignore is not a waiver; use design.allow', l.n, ctx));
    }
  }
  return out;
}

export function gateDesignTokens(files, cfg, ctx) {
  const out = [];
  for (const f of files) {
    if (f.status === 'D' || !FE_EXT.test(f.path) || matchAny(f.path, cfg.design.tokenFiles) || matchAny(f.path, cfg.testGlobs)) continue;
    const allowed = allowedDesignCodes(f.path, cfg);
    const allow = (code) => allowed.has('*') || allowed.has(code);
    for (const l of f.added) {
      // Skip comment lines: color names in comments are documentation, not UI tokens.
      if (COMMENT_LINE_RE.test(l.text.trim())) continue;
      const hexOk = /href\s*=|url\(#|xlink:href/.test(l.text);
      if (!hexOk && !allow('F001') && isHexColorLiteral(l.text)) out.push(finding('F001', f.path, `hex color literal: ${clip(l.text.trim(), 50)}`, l.n, ctx));
      else if (!allow('F002') && RGB_RE.test(l.text)) out.push(finding('F002', f.path, `color function literal: ${clip(l.text.trim(), 50)}`, l.n, ctx));
      if (!allow('F003') && INLINE_RE.test(l.text)) out.push(finding('F003', f.path, 'inline style', l.n, ctx));
      if (!allow('F004') && PX_RE.test(l.text)) out.push(finding('F004', f.path, `arbitrary px value: ${clip(l.text.trim(), 50)}`, l.n, ctx));
    }
  }
  return out;
}

// ───────────────────────── domain: state machines ─────────────────────────
export function checkTransition(cfg, machine, from, to) {
  const m = cfg.transitions?.[machine];
  if (!m) return { ok: false, finding: finding('D101', null, `unknown machine "${machine}"`) };
  const allowed = m.allow?.[from];
  if (!allowed) return { ok: false, finding: finding('D101', null, `${machine}: "${from}" is terminal or unknown; cannot go to "${to}"`) };
  if (!allowed.includes(to)) return { ok: false, finding: finding('D101', null, `${machine}: ${from} -> ${to} not allowed (allowed: ${allowed.join(', ') || 'none'})`) };
  return { ok: true };
}

// ───────────────────────── runner, report, ledger, state ─────────────────────────
export function defaultRunner(cmd, { cwd, timeoutSec }) {
  const r = spawnSync(cmd, { shell: true, cwd, encoding: 'utf8', timeout: timeoutSec * 1000, maxBuffer: 64 << 20 });
  return { code: r.status ?? (r.signal ? 124 : 1), output: redact(`${r.stdout ?? ''}${r.stderr ?? ''}`) };
}

export function digest(output, maxLines) {
  const lines = output.replace(/\r/g, '').trimEnd().split('\n');
  if (lines.length <= maxLines) return lines.join('\n');
  const head = 20, tail = maxLines - head;
  return [...lines.slice(0, head), `… ${lines.length - maxLines} lines omitted …`, ...lines.slice(-tail)].join('\n');
}

function writeLog(cwd, name, output) {
  const rel = `${RUN_DIR}/logs/${name}.log`;
  try { fs.mkdirSync(path.join(cwd, RUN_DIR, 'logs'), { recursive: true }); fs.writeFileSync(path.join(cwd, rel), output); } catch { /* ignore */ }
  return rel;
}

export function appendLedger(cwd, rec) {
  try {
    fs.mkdirSync(path.join(cwd, RUN_DIR), { recursive: true });
    fs.appendFileSync(path.join(cwd, RUN_DIR, 'ledger.jsonl'), JSON.stringify(rec) + '\n');
  } catch { /* the ledger must never break a gate */ }
}
const STATE_SCHEMA_VERSION = 2;
const statePath = (cwd) => path.join(cwd, RUN_DIR, 'state.json');
const readState = (cwd) => {
  const raw = readJson(statePath(cwd));
  if (!raw || raw.schemaVersion !== STATE_SCHEMA_VERSION) {
    return { schemaVersion: STATE_SCHEMA_VERSION, sessions: {} };
  }
  return raw;
};
const writeState = (cwd, s) => {
  try {
    fs.mkdirSync(path.join(cwd, RUN_DIR), { recursive: true });
    fs.writeFileSync(statePath(cwd), JSON.stringify({ schemaVersion: STATE_SCHEMA_VERSION, sessions: s.sessions ?? {} }));
  } catch { /* ignore */ }
};

export function signature(findings) {
  return sha1(findings.filter((f) => f.sev === 'error').map((f) => `${f.code}|${f.path}|${String(f.msg).replace(/\d+/g, '#')}`).sort().join('\n'));
}

export async function runCheck(opts) {
  const { cwd, mode = 'worktree', run = false, online = false, all = false, filesOverride, fetchImpl, runner = defaultRunner, now = () => new Date().toISOString() } = opts;
  const ci = mode === 'ci';
  const base = opts.base ?? loadConfig(cwd).cfg.base;
  const loaded = loadConfig(cwd, { baseRef: ci ? base : undefined });
  const cfg = opts.cfg ?? loaded.cfg;
  const ctx = { ci, gateChange: ci && process.env.QA_GATE_CHANGE === '1', online };
  const findings = [];
  const timings = {};
  const timed = (name, fn) => { const s = performance.now(); const r = fn(); timings[name] = Math.round((performance.now() - s) * 10) / 10; return r; };
  for (const e of loaded.errors) findings.push(finding('C001', 'qa.config.json', e, null, ctx));
  for (const w of loaded.warnings ?? []) findings.push(finding('C008', 'qa.config.json', w, null, ctx));

  const files = getDiff({ cwd, mode, base, paths: filesOverride });
  const readers = contentReaders({ cwd, mode, base });
  const diffHash = sha1(JSON.stringify(files));
  const routed = route(files.map((f) => f.path), cfg);
  const scope = loadScope(cwd, { baseRef: ci ? base : undefined });
  // Context resolution is read-only and uses observed facts only to report drift.
  // It never changes the set of gates that run (that stays config-driven).
  const resolved = resolveContext(cwd, { cfg, files: files.map((f) => f.path), mode, base, detectTools: false });
  const context = resolved.ctx;
  const contextIssues = resolved.issues;
  const contextBlocked = contextIssues.some((i) => i.code === 'C005');
  for (const i of contextIssues) findings.push(finding(i.code, i.path ?? null, i.msg, null, ctx));

  const runGate = async (name, fn) => {
    try {
      return await fn();
    } catch (e) {
      findings.push(finding('X001', null, `gate ${name} threw: ${e.message}`, null, ctx));
      timings[name] = -1;
      return [];
    }
  };
  findings.push(...await runGate('protected', () => timed('protected', () => gateProtected(files, cfg, ctx))));
  findings.push(...await runGate('scope', () => timed('scope', () => gateScope(files, cfg, ctx, scope, routed))));
  findings.push(...await runGate('test-integrity', () => timed('test-integrity', () => gateTestIntegrity(files, cfg, ctx))));
  findings.push(...await runGate('waivers', () => timed('waivers', () => gateWaivers(files, cfg, ctx))));
  findings.push(...await runGate('secrets', () => timed('secrets', () => gateSecrets(files, cfg, ctx))));
  const deps = await runGate('deps', () => timed('deps', () => gateDeps(files, cfg, ctx, readers)));
  findings.push(...deps.findings);
  // Vulnerability scanning is CI+online only (network + slow); the gate enforces that.
  const depsVuln = await runGate('deps-vuln', async () => {
    const s = performance.now();
    const r = await gateDepsVuln(files, cfg, ctx, { cwd });
    timings['deps-vuln'] = Math.round((performance.now() - s) * 10) / 10;
    return r;
  });
  findings.push(...depsVuln);
  if (online) {
    try { findings.push(...await gateDepsOnline(deps.newDeps, cfg, ctx, fetchImpl)); } catch (e) { findings.push(finding('X001', null, `gate deps-online threw: ${e.message}`, null, ctx)); }
  }
  for (const prof of routed.profiles) {
    const gates = cfg.profiles[prof]?.gates ?? [];
    const inProf = new Set(Object.entries(routed.byArea).filter(([a]) => cfg.areas[a].profile === prof).flatMap(([, fs_]) => fs_));
    const pf = files.filter((f) => inProf.has(f.path));
    if (gates.includes('design-token-lint')) {
      findings.push(...await runGate(`${prof}:design-token-lint`, () => timed(`${prof}:design-token-lint`, () => gateDesignTokens(pf, cfg, ctx))));
    }
  }

  const notes = [];
  const ran = [];
  const seenCmds = new Set();
  if (run) {
    if (contextBlocked) notes.push('commands skipped: task context invalid (C005)');
    else if (!all && findings.some((f) => f.sev === 'error')) notes.push('commands skipped: fix static errors first');
    else {
      outer: for (const prof of routed.profiles) {
        for (const [key, cmd] of Object.entries(cfg.profiles[prof]?.commands ?? {})) {
          if (!cmd || !cmd.trim() || cmd.trim() === '...') continue;
          if (seenCmds.has(cmd)) { notes.push(`deduped command: ${cmd}`); continue; }
          seenCmds.add(cmd);
          const s = performance.now();
          const r = runner(cmd, { cwd, timeoutSec: commandTimeout(cfg) });
          ran.push({ profile: prof, key, code: r.code, ms: Math.round(performance.now() - s) });
          if (r.code !== 0) {
            const log = writeLog(cwd, `${prof}.${key}`, r.output);
            findings.push(finding('X001', null, `${prof}.${key} exit ${r.code}\n${digest(r.output, cfg.limits.logLines)}\nfull log: ${log}`, null, ctx));
            if (!all) break outer;
          }
        }
      }
    }
    if (!contextBlocked && ran.length === 0 && files.length > 0 && !findings.some((f) => f.sev === 'error')) {
      findings.push(finding('C002', null, 'no commands configured or run for this change', null, ctx));
    }
  }

  const errors = findings.filter((f) => f.sev === 'error').length;
  const warnings = findings.length - errors;
  const contextHeaderLine = contextHeader(context, { maxChars: cfg.limits.contextHeaderMaxChars });
  const contextHash = contextFingerprint(context);
  const res = {
    findings, errors, warnings, areas: routed.areas, profiles: routed.profiles, unmapped: routed.unmapped,
    files: files.length, ran, notes, timings, diffHash, mode, configSource: loaded.source,
    context: { ...context, issues: contextIssues }, contextHeader: contextHeaderLine, contextHash,
  };
  appendLedger(cwd, {
    ts: now(), kind: 'check', mode, decision: errors ? 'fail' : 'pass', errors, warnings,
    codes: [...new Set(findings.map((f) => f.code))], areas: routed.areas, inputHash: diffHash,
    contextHash, context: { header: contextHeaderLine, task: context.task, areas: context.areas.map((a) => ({ id: a.id, language: a.language, profile: a.profile, target: a.target })) },
    timings, ran,
  });
  return res;
}

export const summaryLine = (r) => `qa-gate: ${r.errors ? 'FAIL' : 'PASS'} errors=${r.errors} warnings=${r.warnings} areas=${r.areas.join(',') || '-'} files=${r.files}`;

function groupFindings(findings) {
  const map = new Map();
  for (const f of findings) {
    const key = `${f.code}|${f.sev}|${f.msg}`;
    if (!map.has(key)) map.set(key, { code: f.code, sev: f.sev, msg: f.msg, items: [] });
    map.get(key).items.push(f);
  }
  return [...map.values()];
}

function formatGroup(g) {
  if (g.items.length === 1) {
    const f = g.items[0];
    return `[${f.code}] ${f.sev === 'warn' ? 'warn ' : ''}${f.path ?? ''}${f.line ? ':' + f.line : ''} ${f.msg}`.replace(/\s+/g, (m) => (m.includes('\n') ? m : ' '));
  }
  const paths = g.items.map((f) => `${f.path ?? ''}${f.line ? ':' + f.line : ''}`).slice(0, 5);
  const suffix = g.items.length > 5 ? ` (+${g.items.length - 5} more)` : '';
  return `[${g.code}] ${g.sev === 'warn' ? 'warn ' : ''}×${g.items.length} ${g.msg}\n  ${paths.join('\n  ')}${suffix}`;
}

export function formatReport(res, cfg) {
  const max = cfg.limits.maxFindingsShown;
  const sorted = [...res.findings].sort((a, b) => (a.sev === b.sev ? 0 : a.sev === 'error' ? -1 : 1));
  const grouped = groupFindings(sorted);
  const body = grouped.slice(0, max).map((g) => formatGroup(g)).filter(Boolean);
  const lines = res.contextHeader ? [res.contextHeader, ...body] : body;
  if (grouped.length > max) lines.push(`… +${grouped.length - max} more (run with --json)`);
  const codes = [...new Set(sorted.filter((f) => f.sev === 'error').map((f) => f.code))].slice(0, 3);
  for (const c of codes) lines.push(`fix ${c}: ${RULES[c][2]}`);
  for (const p of res.profiles ?? []) if (cfg.profiles[p]?.ref && res.errors + res.warnings > 0) lines.push(`standards: ${cfg.profiles[p].ref}`);
  lines.push(...(res.notes ?? []));
  lines.push(summaryLine(res));
  return lines.join('\n');
}

const CHECKS_DIR = `${RUN_DIR}/checks`;
const KEEP_CHECKS = 5;
const lastCheckRelPath = () => `${RUN_DIR}/last-check.txt`;

function checkTimestamp(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
}

function cleanupChecks(cwd) {
  try {
    const dir = path.join(cwd, CHECKS_DIR);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.txt')).sort();
    if (files.length <= KEEP_CHECKS) return;
    for (const f of files.slice(0, files.length - KEEP_CHECKS)) {
      try { fs.unlinkSync(path.join(dir, f)); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/** Write full verbose output to checks/<ts>-<hash>.txt and plain copy to last-check.txt. */
export function writeCheckArtifacts(cwd, res, cfg) {
  const body = formatReport(res, cfg);
  const rel = `${CHECKS_DIR}/${checkTimestamp()}-${sha1(body).slice(0, 4)}.txt`;
  try {
    fs.mkdirSync(path.join(cwd, CHECKS_DIR), { recursive: true });
    fs.writeFileSync(path.join(cwd, rel), body + '\n');
    fs.writeFileSync(path.join(cwd, RUN_DIR, 'last-check.txt'), body + '\n');
    cleanupChecks(cwd);
  } catch { /* non-fatal */ }
}

export function writeInstallArtifact(cwd, result) {
  try {
    fs.mkdirSync(path.join(cwd, RUN_DIR), { recursive: true });
    fs.writeFileSync(path.join(cwd, RUN_DIR, 'last-install.json'), JSON.stringify({
      ts: new Date().toISOString(),
      adapters: result.adapters,
      files: result.files,
      version: VERSION,
    }, null, 2) + '\n');
  } catch { /* non-fatal */ }
}

export function resolveFormat(opts = {}) {
  if (opts.json) return 'json';
  if (opts.verbose) return 'verbose';
  return process.stdout.isTTY ? 'verbose' : 'agent';
}

export function formatCheck(res, cfg, { format = 'agent' } = {}) {
  if (format === 'json') return JSON.stringify(res, null, 2);
  if (format === 'verbose') return formatReport(res, cfg);
  if (res.errors > 0) return `qa-gate: FAIL errors=${res.errors} warnings=${res.warnings}\ndetails: ${lastCheckRelPath()}`;
  if (res.warnings > 0) return `qa-gate: PASS (${res.warnings} warnings; details: ${lastCheckRelPath()})`;
  return 'qa-gate: PASS';
}

export function formatDoctor(rows, { format = 'agent' } = {}) {
  if (format === 'json') return JSON.stringify(rows, null, 2);
  if (format === 'verbose') return rows.map((r) => `${r.status.padEnd(5)} ${r.id.padEnd(22)} ${r.msg}`).join('\n');
  const pass = rows.filter((r) => r.status === 'ok').length;
  const warn = rows.filter((r) => r.status === 'warn');
  const fail = rows.filter((r) => r.status === 'FAIL');
  if (fail.length) return `doctor: ${pass} pass, ${warn.length} warn, ${fail.length} fail\nfailed: ${fail.map((r) => r.id).join(', ')}`;
  if (warn.length) return `doctor: ${pass} pass, ${warn.length} warn, 0 fail\nwarnings: ${warn.map((r) => r.id).join('; ')}`;
  return `doctor: ${pass} pass, 0 fail`;
}

export function formatInstall(result, { format = 'agent' } = {}) {
  if (format === 'json') return JSON.stringify(result, null, 2);
  if (format === 'verbose') return result.files.map((f) => `wrote ${f}`).join('\n');
  const adapterList = result.adapters.join(', ') || 'none';
  return [
    `Installed ${result.files.length} files for ${result.adapters.length} adapters (${adapterList}).`,
    'Next:',
    '  1. git add -A && git commit -m "chore: add qa-gate"',
    '  2. node .qa/qa.mjs doctor',
    '  3. node .qa/qa.mjs check --run',
  ].join('\n');
}

// ───────────────────────── hooks ─────────────────────────
const WRITE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const literalPrefix = (g) => g.split(/[*?]/)[0];

const SHELL_RULES = [
  [/\brm\s+-[a-zA-Z]*[rR][a-zA-Z]*\s+(?:--\s+)?(?:\/|~|\$HOME|\.|\*)\/?(?:\s|$)/, 'destructive rm target.'],
  [/\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/, 'piping a download into a shell is blocked.'],
  [/\bchmod\s+-R\s+777\b/, 'chmod -R 777 is blocked.'],
  [/\bdrop\s+(?:database|schema)\b/i, 'DROP DATABASE/SCHEMA is blocked.'],
  [/qa\.mjs["']?\s+(?:scope\s+(?:set|clear)|task\s+(?:set|clear)|install|init)\b/, 'scope/task/install/init are human-only commands.'],
];

// ───────────────────────── shell analysis ─────────────────────────
const HUMAN_ONLY = ['.qa/scope.json', '.qa/task.json'];

/** Tokenise a shell line into command segments. Quotes are honoured, so text inside
 *  `-m "fix; done --no-verify"` is one argument and can neither hide nor fake a flag.
 *  Best-effort only (not a shell parser): the hook is a guard rail, CI repeats every check. */
export function shellSegments(cmd) {
  const segs = [];
  let toks = [], cur = '', has = false, q = null;
  const tok = () => { if (has) toks.push(cur); cur = ''; has = false; };
  const seg = () => { tok(); if (toks.length) segs.push(toks); toks = []; };
  const t = String(cmd);
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === q) q = null;
      else if (c === '\\' && q === '"' && i + 1 < t.length) cur += t[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') { q = c; has = true; continue; }
    if (c === '\\' && t[i + 1] === '\n') { i++; tok(); continue; }
    if (c === '\\' && i + 1 < t.length) { cur += t[++i]; has = true; continue; }
    if (';\n|&()`'.includes(c)) { seg(); continue; }
    if (/\s/.test(c)) { tok(); continue; }
    cur += c; has = true;
  }
  seg();
  return segs;
}

const WRAPPERS = new Set(['sudo', 'command', 'exec', 'nohup', 'time', 'env', 'nice', 'xargs', 'stdbuf']);
const HOOK_SKIP_ENV = /^(?:HUSKY=0|HUSKY_SKIP_HOOKS=(?!0$|false$)\S+|LEFTHOOK=0|SKIP_SIMPLE_GIT_HOOKS=\S+|SKIP=\S+)$/i;
const NO_VERIFY = new Set(['--no-verify', '--no-verif', '--no-veri', '--no-ver']);
const GIT_HOOK_SUBS = new Set(['commit', 'push', 'merge', 'rebase', 'am']);
const LONG_WITH_ARG = {
  commit: new Set(['--message', '--file', '--author', '--date', '--template', '--reuse-message', '--reedit-message', '--fixup', '--squash', '--cleanup', '--trailer']),
  push: new Set(['--push-option', '--repo', '--receive-pack', '--exec']),
};
const DANGEROUS_RM = new Set(['/', '~', '$HOME', '${HOME}', '.', '*', './*', '..', '../*', '$PWD', '${PWD}', '.git', '.qa', '.claude']);

function splitPrefix(toks) {
  const env = [];
  let i = 0, wrapped = false;
  for (; i < toks.length; i++) {
    const t = toks[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { env.push(t); continue; }
    if (WRAPPERS.has(t)) { wrapped = true; continue; }
    if (wrapped && t.startsWith('-')) continue;
    break;
  }
  return { env, rest: toks.slice(i) };
}

function gitFinding(rest, env) {
  let i = 1;
  const cfgs = [];
  while (i < rest.length && rest[i].startsWith('-')) {
    const t = rest[i];
    if (t === '-c' || t === '--config-env') { cfgs.push(rest[i + 1] ?? ''); i += 2; continue; }
    if (t.startsWith('--config-env=')) { cfgs.push(t.slice(13)); i++; continue; }
    if (['-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--attr-source'].includes(t)) { i += 2; continue; }
    i++;
  }
  if (cfgs.some((c) => /^core\.hookspath\b/i.test(c))) return 'overriding core.hooksPath bypasses the hooks.';
  const sub = rest[i];
  const args = rest.slice(i + 1);
  if (!sub) return null;
  if (env.some((e) => HOOK_SKIP_ENV.test(e))) return 'environment switches that skip git hooks are blocked.';
  if (sub === 'config' && args.some((a) => /^core\.hookspath$/i.test(a))
    && !args.some((a) => ['--get', '--get-all', '--get-regexp', '--unset', '--unset-all', '--list', '-l'].includes(a))) {
    return 'setting core.hooksPath bypasses the hooks.';
  }
  if (!GIT_HOOK_SUBS.has(sub)) return null;
  let skip = false;
  for (const a of args) {
    if (skip) { skip = false; continue; }
    if (a === '--') break;
    if (NO_VERIFY.has(a)) return '--no-verify bypasses the gates.';
    if (sub === 'push') {
      if (/^--force(?:-with-lease|-if-includes)?(?:=|$)/.test(a)) return 'force push is blocked.';
      if (a === '--mirror') return 'mirror push overwrites remote refs.';
      if (/^\+\S/.test(a)) return 'force push (+refspec) is blocked.';
    }
    if (a.startsWith('--')) { if (LONG_WITH_ARG[sub]?.has(a)) skip = true; continue; }
    if (a.length > 1 && a[0] === '-' && (sub === 'commit' || sub === 'push')) {
      const stop = sub === 'commit' ? 'mFCctuS' : 'o';
      const bad = sub === 'commit' ? 'n' : 'f';
      for (let k = 1; k < a.length; k++) {
        const ch = a[k];
        if (ch === bad) return sub === 'commit' ? '-n is --no-verify: it bypasses the gates.' : 'force push is blocked.';
        if (stop.includes(ch)) { if (k === a.length - 1) skip = true; break; }
      }
    }
  }
  return null;
}

/** Returns a human-readable reason when the command bypasses hooks or does something destructive. */
export function shellFinding(cmd, depth = 0) {
  for (const toks of shellSegments(cmd)) {
    const { env, rest } = splitPrefix(toks);
    if (!rest.length) continue;
    const name = rest[0].split('/').pop();
    if (name === 'git') { const m = gitFinding(rest, env); if (m) return m; }
    else if (name === 'rm') {
      const flags = rest.slice(1).filter((a) => a.startsWith('-'));
      const targets = rest.slice(1).filter((a) => !a.startsWith('-'));
      const recursive = flags.some((f) => f === '--recursive' || /^-[a-zA-Z]*[rR]/.test(f));
      if (recursive && targets.some((t) => DANGEROUS_RM.has(t.replace(/\/+$/, '') || '/'))) return 'destructive rm target.';
    } else if (depth < 3 && /^(?:ba|z|da|k)?sh$/.test(name)) {
      const ci = rest.findIndex((t, k) => k > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t));
      if (ci > 0 && rest[ci + 1]) { const m = shellFinding(rest[ci + 1], depth + 1); if (m) return m; }
    } else if (depth < 3 && name === 'eval') {
      const m = shellFinding(rest.slice(1).join(' '), depth + 1);
      if (m) return m;
    }
  }
  return null;
}

const INTERPRETER = /\b(?:python[0-9.]*|node(?:js)?|deno|bun|ruby|perl|php|pwsh|powershell)\b/i;
const WRITE_API = /(?:\bopen\s*\([^)]*,\s*['"][^'"]*[wax+][^'"]*['"]|write_?(?:text|bytes|file(?:sync)?)|\bwritelines?\b|appendfile|createwritestream|\bunlink|\brename|\bremove\b|\brmsync\b|\brm\s*\(|copyfile|shutil\.|os\.(?:remove|replace|rename|unlink)|file\.(?:write|open|delete)|set-content|out-file|add-content|remove-item|new-item|\btruncate)/i;

/** True when the command looks like it writes to `target` (redirect, editor, copy, or an inline script). */
function shellWritesTo(scan, target) {
  const hay = scan.toLowerCase();
  const t = target.toLowerCase();
  if (!hay.includes(t)) return false;
  const verbs = '(?:>>?|\\btee\\b|\\bsed\\s+-i\\S*|\\bmv\\b|\\bcp\\b|\\brm\\b|\\bperl\\s+-pi\\S*|\\bdd\\b[^\\n;|&]*\\bof=|\\btruncate\\b|\\bln\\b|\\binstall\\b|\\bsponge\\b)';
  if (new RegExp(`${verbs}[^\\n;|&]*${escRe(target)}`, 'i').test(scan)) return true;
  return INTERPRETER.test(scan) && WRITE_API.test(scan);
}

/** Pure decision function. Accepts raw Claude Code input or canonical input via an IDE adapter. */
export function decidePreTool(input, { cfg, scope, cwd, gateChange = false, adapter = claudeCodeAdapter }) {
  const norm = input?.kind ? input : (adapter?.normalizePreToolInput ? adapter.normalizePreToolInput(input) : claudeCodeAdapter.normalizePreToolInput(input));
  const deny = (code, msg) => ({ code, reason: clip(`qa-gate [${code}] ${msg} ${RULES[code][2]}`, cfg.limits.hookMsgChars) });

  if (norm.kind === 'write' || norm.kind === 'edit') {
    const fp = norm.filePath;
    if (!fp) return null;
    const abs = path.resolve(cwd, fp);
    const p = toPosix(path.relative(cwd, abs));
    if (p.startsWith('..')) return null;
    // Scope and task metadata are human decisions; an agent may never widen its own scope.
    if (HUMAN_ONLY.includes(p.toLowerCase())) return deny('P002', `${p} is human-only.`);
    if (matchAny(p, cfg.protected, true) && !gateChange) return deny('P001', `${p} is protected.`);
    if (scope && !matchAny(p, cfg.ignore) && !matchAny(p, scope.allow)) return deny('S001', `${p} is outside task scope.`);
    if (ENV_FILE_RE.test(p) && !ENV_OK_RE.test(p)) return deny('K002', `${p} must not be written.`);
    const pairs = norm.kind === 'write' ? [[readText(abs) ?? '', norm.content ?? '']] : (norm.pairs ?? []);
    const isTest = matchAny(p, cfg.testGlobs);
    for (const [oldT, newT] of pairs) {
      if (typeof newT !== 'string') continue;
      const oldLines = new Set(oldT.split('\n'));
      const fresh = newT.split('\n').filter((l) => !oldLines.has(l));
      if (!matchAny(p, cfg.secretAllow)) {
        const hit = fresh.flatMap(scanLine).find((h) => h.strong);
        if (hit) return deny('K001', `${hit.name} in ${p}.`);
      }
      if (isTest && fresh.some(isSkipLine)) return deny('T002', `skip/only added in ${p}.`);
    }
    return null;
  }

  if (norm.kind === 'shell') {
    const cmd = String(norm.command ?? '');
    for (const [re, msg] of SHELL_RULES) if (re.test(cmd)) return deny('B001', msg);
    const sh = shellFinding(cmd);
    if (sh) return deny('B001', sh);
    const scan = cmd.replace(/\bnode\s+\S*qa\.mjs\b/g, '');
    if (!gateChange) {
      for (const g of cfg.protected) {
        const pre = literalPrefix(g);
        if (pre && shellWritesTo(scan, pre)) return deny('P001', `shell write to protected path ${pre}.`);
      }
    }
    for (const humanOnly of HUMAN_ONLY) {
      if (shellWritesTo(scan, humanOnly)) return deny('P002', `shell write to human-only ${humanOnly}.`);
    }
  }
  return null;
}

const readStdin = () => { try { return fs.readFileSync(0, 'utf8'); } catch { return ''; } };

export function hookPreFor(ideId, cwd, input, { now = () => new Date().toISOString(), ide } = {}) {
  const activeIde = ide ?? ideId;
  const adapter = IDE_ADAPTERS[activeIde] ?? claudeCodeAdapter;
  const { cfg } = loadConfig(cwd);
  const d = decidePreTool(input, { cfg, scope: loadScope(cwd), cwd, gateChange: process.env.QA_GATE_CHANGE === '1', adapter });
  const sessionId = input.session_id ?? input.conversationId ?? null;
  if (d) appendLedger(cwd, { ts: now(), kind: 'hook-pre', ide: activeIde ?? adapter.id, sessionId, decision: 'deny', codes: [d.code], tool: input.tool_name ?? input.toolCall?.name });
  return adapter.formatPreOutput(d);
}

export function hookPre(cwd, input, opts = {}) {
  return hookPreFor(opts.ide ?? 'claude-code', cwd, input, opts);
}

export async function hookStopFor(ideId, cwd, input, opts = {}) {
  const activeIde = opts.ide ?? input.ide ?? ideId ?? 'unknown';
  const adapter = IDE_ADAPTERS[activeIde] ?? claudeCodeAdapter;
  const { cfg } = loadConfig(cwd);
  const state = readState(cwd);
  const sessionId = input.session_id ?? input.conversationId ?? null;
  const sessionKey = `${activeIde}:${sessionId ?? 'null'}`;
  let st = state.sessions[sessionKey] ?? { blocks: 0, sigs: [], lastPass: null };
  const res = await runCheck({ cwd, mode: 'worktree', run: true, cfg, ...opts });
  if (res.errors === 0) {
    state.sessions[sessionKey] = { ...st, blocks: 0, sigs: [], lastPass: res.diffHash };
    writeState(cwd, state);
    return null;
  }
  const sig = signature(res.findings);
  st.blocks += 1;
  const report = clip(formatReport(res, cfg), cfg.limits.hookMsgChars);
  const limit = cfg.limits.maxRetries;
  const stagnant = st.sigs.includes(sig);
  if (!stagnant) st.sigs.push(sig);
  const exhausted = st.blocks > limit;
  const escalation = stagnant
    ? 'same findings repeated (stagnant). Refusing to release the gate; human review needed.'
    : exhausted
      ? `retry limit ${limit} reached. Refusing to release the gate; human review needed.`
      : `Attempt ${st.blocks}/${limit}. Fix the cause; do not weaken tests or edit protected paths.`;
  state.sessions[sessionKey] = st;
  writeState(cwd, state);
  const formatted = adapter.formatStopOutput({ res, report, escalation, stagnant, exhausted, blocks: st.blocks, input });
  if (formatted.released) {
    appendLedger(cwd, { ts: new Date().toISOString(), kind: 'hook-stop', ide: activeIde, sessionId, decision: 'release-exhausted', errors: res.errors });
  }
  return formatted.payload;
}

export async function hookStop(cwd, input, opts = {}) {
  return hookStopFor(opts.ide ?? input?.ide ?? 'claude-code', cwd, input, opts);
}

// ───────────────────────── phase report / gate ─────────────────────────
export function skillPaths(cwd) {
  for (const rel of ['.claude/skills/qa-gate', '.agents/skills/qa-gate', '.opencode/skills/qa-gate']) {
    const dir = path.join(cwd, rel);
    if (fs.existsSync(path.join(dir, 'SKILL.md'))) return { dir, skill: path.join(dir, 'SKILL.md'), refs: path.join(dir, 'references') };
  }
  const dir = path.join(cwd, '.claude/skills/qa-gate');
  return { dir, skill: path.join(dir, 'SKILL.md'), refs: path.join(dir, 'references') };
}

export function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const l of m[1].split('\n')) { const k = /^([A-Za-z_-]+):\s*(.*)$/.exec(l); if (k) meta[k[1]] = k[2].trim(); }
  return { meta, body: m[2] };
}

export const BUDGET = { descChars: 250, bodyTokens: 1500, refTokens: 1500, agentsTokens: 250 };
export function extractBlock(text) { const a = text?.indexOf(MARK_START) ?? -1, b = text?.indexOf(MARK_END) ?? -1; return a >= 0 && b > a ? text.slice(a, b + MARK_END.length) : null; }

export function budget(cwd) {
  const sp = skillPaths(cwd);
  const raw = readText(sp.skill);
  const out = { skillFound: raw != null, descChars: 0, bodyTokens: 0, listingTokens: 0, refTokens: {}, agentsTokens: 0 };
  if (raw != null) {
    const { meta, body } = parseFrontmatter(raw);
    out.descChars = (meta.description ?? '').length;
    out.bodyTokens = estimateTokens(body);
    out.listingTokens = estimateTokens(`${meta.name ?? ''}: ${meta.description ?? ''}`);
  }
  // Recursive: language/platform/target references live in subdirectories.
  const walk = (dir, rel = '') => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      const childAbs = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(childAbs, childRel);
      else if (ent.isFile()) out.refTokens[childRel] = estimateTokens(readText(childAbs) ?? '');
    }
  };
  walk(sp.refs);
  const block = extractBlock(readText(path.join(cwd, 'AGENTS.md')));
  out.agentsTokens = block ? estimateTokens(block) : 0;
  return out;
}

export function phaseReport(cwd, { id, deviations = [], risks = [], res, now = () => new Date().toISOString() }) {
  const sha = git(cwd, ['rev-parse', 'HEAD']).trim();
  const rep = {
    schema: 1, phase: id, sha, generatedBy: `qa-gate@${VERSION}`, generatedAt: now(),
    checks: { errors: res.errors, warnings: res.warnings, codes: [...new Set(res.findings.map((f) => f.code))] },
    context: res.contextHeader ?? null,
    areas: res.areas, filesChanged: res.files, tokenSurface: budget(cwd), deviations, openRisks: risks,
  };
  fs.mkdirSync(path.join(cwd, '.qa'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.qa/phase-report.json'), JSON.stringify(rep, null, 2) + '\n');
  return rep;
}

export async function phaseGate(cwd, { reportPath = '.qa/phase-report.json', base, opts = {} }) {
  const findings = [];
  const rep = readJson(path.join(cwd, reportPath));
  const ok = rep && rep.schema === 1 && typeof rep.phase === 'string' && /^[0-9a-f]{40}$/.test(rep.sha ?? '') && rep.checks && Number.isInteger(rep.checks.errors);
  if (!ok) { findings.push(finding('R001', reportPath, 'missing or malformed')); return { findings, errors: 1 }; }
  try { git(cwd, ['merge-base', '--is-ancestor', rep.sha, 'HEAD']); } catch { findings.push(finding('R003', reportPath, `${rep.sha.slice(0, 8)} is not an ancestor of HEAD`)); }
  const res = await runCheck({ cwd, mode: 'ci', base, run: true, ...opts });
  if (rep.checks.errors < res.errors) findings.push(finding('R002', reportPath, `report errors=${rep.checks.errors}, recomputed=${res.errors}`));
  findings.push(...res.findings.filter((f) => f.sev === 'error'));
  return { findings, errors: findings.filter((f) => f.sev === 'error').length, recomputed: res };
}

// ───────────────────────── doctor ─────────────────────────
export function doctor(cwd) {
  const out = [];
  const add = (status, id, msg) => out.push({ status, id, msg });
  const loaded = loadConfig(cwd);
  const { errors } = loaded;
  const hasCfg = fs.existsSync(path.join(cwd, 'qa.config.json'));
  add(hasCfg && !errors.length ? 'ok' : 'FAIL', 'config', hasCfg ? (errors.join('; ') || 'qa.config.json valid') : 'qa.config.json missing (run init)');

  // Capabilities are observed, never inferred from config alone. A missing tool
  // is a warning: it only becomes fatal when a command that needs it runs.
  const ctxRes = resolveContext(cwd, { cfg: loaded.cfg, files: [], detectTools: true });
  for (const [tool, ver] of Object.entries(ctxRes.ctx.capabilities)) {
    add(ver ? 'ok' : 'warn', `tool.${tool}`, ver ? `v${ver}` : 'not found');
  }
  const adapterIds = [...new Set([
    ...ctxRes.ctx.areas.map((a) => a.language).filter((l) => l && l !== 'unknown'),
    ...Object.values(loaded.cfg.profiles ?? {}).map((p) => p.adapter).filter(Boolean),
  ])].sort();
  for (const id of adapterIds) {
    const ad = LANGUAGE_ADAPTERS[id];
    if (!ad) { add('warn', `adapter.${id}`, `unknown adapter "${id}"`); continue; }
    const ver = ctxRes.ctx.capabilities[ad.toolchain] ?? detectToolVersion(ad.toolchain);
    add(ver ? 'ok' : 'warn', `adapter.${id}`, `${id} v${ad.version} (${ad.toolchain} ${ver ?? 'missing'})`);
  }
  if (fs.existsSync(path.join(cwd, 'pnpm-lock.yaml'))) {
    const v = detectToolVersion('pnpm');
    add(v ? 'ok' : 'warn', 'tool.pnpm', v ? `v${v}` : 'not found (pnpm-lock.yaml present)');
  }
  if (fs.existsSync(path.join(cwd, 'Dockerfile'))) {
    const v = detectToolVersion('docker');
    add(v ? 'ok' : 'warn', 'tool.docker', v ? `v${v}` : 'not found (Dockerfile present)');
  }
  const b = budget(cwd);
  const ides = detectIdes(cwd);
  add('info', 'ides', `detected: ${ides.map((a) => a.id).join(', ') || 'none'}`);
  const hasSkillIde = ides.some((a) => a.capabilities.skills);
  if (!b.skillFound && hasSkillIde) add('FAIL', 'skill', 'SKILL.md missing in active IDE skill directory');
  else if (b.skillFound) {
    add(b.descChars <= BUDGET.descChars ? 'ok' : b.descChars <= 1536 ? 'warn' : 'FAIL', 'skill.description', `${b.descChars} chars (limit ${BUDGET.descChars}; listing ≈${b.listingTokens} tokens/turn)`);
    add(b.bodyTokens <= BUDGET.bodyTokens ? 'ok' : 'FAIL', 'skill.body', `≈${b.bodyTokens} tokens (limit ${BUDGET.bodyTokens})`);
    for (const [f, t] of Object.entries(b.refTokens)) add(t <= BUDGET.refTokens ? 'ok' : 'FAIL', `skill.ref.${f}`, `≈${t} tokens (limit ${BUDGET.refTokens})`);
  }
  add(b.agentsTokens > 0 && b.agentsTokens <= BUDGET.agentsTokens ? 'ok' : 'FAIL', 'agents.block', b.agentsTokens ? `≈${b.agentsTokens} tokens (limit ${BUDGET.agentsTokens})` : 'qa-gate block missing in AGENTS.md');
  const usesClaude = ides.some((a) => a.id === 'claude-code');
  if (usesClaude) {
    const claude = readText(path.join(cwd, 'CLAUDE.md')) ?? '';
    add(/@AGENTS\.md/.test(claude) || extractBlock(claude) ? 'ok' : 'warn', 'claude.md', 'CLAUDE.md must import @AGENTS.md (Claude Code reads CLAUDE.md)');
    const settings = readText(path.join(cwd, '.claude/settings.json')) ?? '';
    add(/qa\.mjs["']?\s+hook pre-tool/.test(settings) && /qa\.mjs["']?\s+hook stop/.test(settings) ? 'ok' : 'FAIL', 'hooks', 'PreToolUse + Stop hooks in .claude/settings.json');
    let hookOk = false, hookRepaired = false, hookRuntime = '.qa/qa.mjs missing';
    const repairedMsgs = [];
    if (fs.existsSync(path.join(cwd, '.qa/qa.mjs'))) {
      const sj = readJson(path.join(cwd, '.claude/settings.json'));
      const cmds = (sj?.hooks?.PreToolUse ?? []).flatMap((e) => (e.hooks ?? []).map((h) => h.command))
        .filter((c) => /qa\.mjs["']?\s+hook pre-tool/.test(c ?? ''));
      if (!cmds.length) hookRuntime = 'no pre-tool hook command in .claude/settings.json';
      else {
        const probe = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git commit -m x --no-verify' } });
        const env = { ...process.env, PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH ?? '') };
        delete env.CLAUDE_PROJECT_DIR;
        const bad = [];
        for (const orig of cmds) {
          let c = orig;
          if (/\$CLAUDE_PROJECT_DIR/.test(orig)) {
            const rep = orig.replace(/(?:cd\s+["']?\$CLAUDE_PROJECT_DIR["']?\s*&&\s*|\$CLAUDE_PROJECT_DIR\s*\/\s*)/g, '');
            if (rep !== orig) {
              c = rep;
              hookRepaired = true;
              repairedMsgs.push(`repaired legacy hook command: ${orig} -> ${rep}`);
            }
          }
          try {
            const r = spawnSync(c, { cwd, shell: true, input: probe, encoding: 'utf8', timeout: 8000, env });
            const out = (r.stdout ?? '').trim();
            const j = out ? JSON.parse(out) : null;
            if (!(r.status === 0 && j?.hookSpecificOutput?.permissionDecision === 'deny')) {
              bad.push(`${c} -> exit ${r.status}${r.stderr ? ': ' + String(r.stderr).trim().split('\n')[0].slice(0, 100) : ''}`);
            }
          } catch (e) { bad.push(`${c} -> ${e.message}`); }
        }
        hookOk = !bad.length;
        hookRuntime = hookOk
          ? (hookRepaired ? repairedMsgs.join('; ') : 'settings.json hook command denies a probe command')
          : `hook does not deny: ${bad.join('; ')}. Re-run install or init to repair.`;
      }
    }
    add(hookOk ? (hookRepaired ? 'warn' : 'ok') : 'FAIL', 'hook-runtime', hookRuntime);
  }
  if (ides.some((a) => a.id === 'antigravity')) {
    const hj = readJson(path.join(cwd, '.agents/hooks.json'));
    add(hj?.['qa-gate']?.PreToolUse?.length ? 'ok' : 'FAIL', 'hooks.antigravity', '.agents/hooks.json configured');
  }
  if (ides.some((a) => a.id === 'opencode')) {
    add(fs.existsSync(path.join(cwd, '.opencode/plugin/qa-gate.js')) ? 'ok' : 'FAIL', 'hooks.opencode', '.opencode/plugin/qa-gate.js present');
  }
  add((readText(path.join(cwd, '.gitignore')) ?? '').includes('.qa/run') ? 'ok' : 'warn', 'gitignore', '.qa/run/ should be ignored');
  const co = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'].map((p) => readText(path.join(cwd, p))).find((t) => t != null) ?? '';
  add(co.includes('qa.config.json') && co.includes('.qa/') ? 'ok' : 'warn', 'codeowners', 'CODEOWNERS should cover qa.config.json, .qa/, .claude/, .github/workflows/');
  let wf = false;
  try { wf = fs.readdirSync(path.join(cwd, '.github/workflows')).some((f) => /qa\.mjs/.test(readText(path.join(cwd, '.github/workflows', f)) ?? '') && /check --ci/.test(readText(path.join(cwd, '.github/workflows', f)) ?? '')); } catch { /* none */ }
  add(wf ? 'ok' : 'warn', 'ci', 'CI workflow running `qa.mjs check --ci`');
  add('info', 'branch-protection', 'Cannot verify offline: require the qa-gate check and CODEOWNERS review on the default branch.');
  return out;
}

// ───────────────────────── init / install ─────────────────────────
function ensureLine(file, line) {
  const t = readText(file) ?? '';
  if (t.split('\n').some((l) => l.trim() === line)) return false;
  fs.writeFileSync(file, t + (t && !t.endsWith('\n') ? '\n' : '') + line + '\n');
  return true;
}

export function init(cwd, { force = false, ide = 'auto', skillSrc = null } = {}) {
  const did = [];
  const cfgPath = path.join(cwd, 'qa.config.json');
  if (!fs.existsSync(cfgPath) || force) { fs.writeFileSync(cfgPath, JSON.stringify(detectConfig(cwd), null, 2) + '\n'); did.push('qa.config.json'); }
  if (ensureLine(path.join(cwd, '.gitignore'), '.qa/run/')) did.push('.gitignore');
  const ag = path.join(cwd, 'AGENTS.md');
  const cur = readText(ag);
  if (cur == null) { fs.writeFileSync(ag, AGENTS_BLOCK); did.push('AGENTS.md'); }
  else if (extractBlock(cur)) { const a = cur.indexOf(MARK_START), b = cur.indexOf(MARK_END) + MARK_END.length; fs.writeFileSync(ag, cur.slice(0, a) + AGENTS_BLOCK.trimEnd() + cur.slice(b)); did.push('AGENTS.md (block updated)'); }
  else { fs.writeFileSync(ag, cur.trimEnd() + '\n\n' + AGENTS_BLOCK); did.push('AGENTS.md (block appended)'); }
  const adapters = resolveIdeSelection(cwd, ide);
  for (const ad of adapters) did.push(...ad.install(cwd, { skillSrc }));
  fs.mkdirSync(path.join(cwd, '.github/workflows'), { recursive: true });
  const wf = path.join(cwd, '.github/workflows/qa-gate.yml');
  if (!fs.existsSync(wf)) {
    fs.writeFileSync(wf, WORKFLOW);
    did.push('.github/workflows/qa-gate.yml');
  } else {
    const existingWf = readText(wf) ?? '';
    if (sha1(existingWf) === WORKFLOW_V020_HASH) {
      fs.writeFileSync(wf, WORKFLOW);
      did.push('.github/workflows/qa-gate.yml (upgraded to v0.3.0 with --verbose)');
    } else if (!existingWf.includes('--verbose')) {
      did.push('note: custom .github/workflows/qa-gate.yml detected; add --verbose to check --ci --run for full CI logs');
    }
  }
  return did;
}

export function installForIde(target, { ide = 'auto', force = false } = {}) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const kit = path.resolve(here, '..');
  const skillSrc = path.join(kit, 'skill/qa-gate');
  if (!fs.existsSync(skillSrc)) throw new Error('install must run from the kit (skill/qa-gate not found next to engine/).');
  fs.mkdirSync(path.join(target, '.qa'), { recursive: true });
  fs.copyFileSync(fileURLToPath(import.meta.url), path.join(target, '.qa/qa.mjs'));
  const adaptersSrc = path.join(here, 'adapters');
  if (fs.existsSync(adaptersSrc)) fs.cpSync(adaptersSrc, path.join(target, '.qa/adapters'), { recursive: true });
  const adapters = resolveIdeSelection(target, ide).map((a) => a.id);
  const files = ['.qa/qa.mjs', '.qa/adapters/', ...init(target, { force, ide, skillSrc })];
  return { adapters, files };
}

export function install(target, opts = {}) {
  return installForIde(target, opts).files;
}

// ───────────────────────── CLI ─────────────────────────
const VALUE_FLAGS = new Set(['base', 'files', 'cwd', 'id', 'target', 'report', 'deviation', 'risk', 'phase', 'mode', 'note', 'explain', 'ide']);

function commandsFor(scripts = {}, pm = 'npm', dir = null) {
  const out = {};
  const run = (name) => {
    if (!dir) return pm === 'npm' ? (name === 'test' ? 'npm test --silent' : `npm run ${name}`) : `${pm} ${name}`;
    if (pm === 'npm') return `npm --prefix ${dir} run ${name}`;
    if (pm === 'yarn') return `yarn --cwd ${dir} ${name}`;
    return `pnpm --dir ${dir} run ${name}`;
  };
  if (scripts.typecheck) out.typecheck = run('typecheck');
  if (scripts.lint) out.lint = run('lint');
  if (scripts.test) out.test = run('test');
  return out;
}

export function detectConfig(cwd) {
  const has = (p) => fs.existsSync(path.join(cwd, p));
  const dirs = (list) => list.filter((d) => has(d));
  const pkg = readJson(path.join(cwd, 'package.json')) || null;
  const appPkgs = ['apps', 'packages'].flatMap((d) => { try { return fs.readdirSync(path.join(cwd, d)).map((n) => readJson(path.join(cwd, d, n, 'package.json'))); } catch { return []; } });
  const allDeps = Object.assign({}, ...[pkg, ...appPkgs].filter(Boolean).map((p) => ({ ...p.dependencies, ...p.devDependencies })));
  const react = 'react' in allDeps;
  const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm';
  const scripts = pkg?.scripts ?? {};
  const cmds = {};
  if (pkg) {
    Object.assign(cmds, commandsFor(scripts, pm));
    if (!cmds.typecheck && allDeps.typescript && has('tsconfig.json')) cmds.typecheck = pm === 'npm' ? 'npx tsc --noEmit' : `${pm} exec tsc --noEmit`;
  } else if (has('pyproject.toml') || has('requirements.txt')) { cmds.lint = 'ruff check .'; cmds.test = 'pytest -q'; }
  else if (has('go.mod')) { cmds.lint = 'go vet ./...'; cmds.test = 'go test ./...'; }
  else if (has('Cargo.toml')) { cmds.lint = 'cargo clippy -q'; cmds.test = 'cargo test -q'; }

  const be = dirs(['apps/api', 'apps/server', 'apps/backend', 'packages/api', 'server', 'api', 'backend', 'src/server', 'src/api']);
  const fe = dirs(['apps/web', 'apps/frontend', 'apps/client', 'packages/web', 'web', 'frontend', 'client', 'src/components', 'src/app', 'src/pages']);
  const areas = {}; const profiles = {};
  const feProfile = react ? 'fe-react' : 'fe';

  // A monorepo profile must still run commands on a FE-only change. Prefer root
  // scripts, then fill missing keys from the first workspace package.
  const areaCmds = (areaDirs) => {
    const out = { ...cmds };
    const dir = areaDirs.find((d) => has(`${d}/package.json`));
    if (!dir) return out;
    const wpkg = readJson(path.join(cwd, dir, 'package.json')) || {};
    const wc = commandsFor(wpkg.scripts ?? {}, pm, dir);
    for (const k of ['typecheck', 'lint', 'test']) if (!out[k] && wc[k]) out[k] = wc[k];
    if (!out.typecheck && (wpkg.devDependencies?.typescript || wpkg.dependencies?.typescript) && has(`${dir}/tsconfig.json`)) {
      out.typecheck = pm === 'npm' ? `npx tsc --noEmit -p ${dir}/tsconfig.json` : `${pm} exec tsc --noEmit -p ${dir}/tsconfig.json`;
    }
    return out;
  };

  const ides = detectIdes(cwd);
  const skillBase = ides.find((a) => a.skillDir)?.skillDir ?? '.claude/skills/qa-gate';
  const beCmds = areaCmds(be);
  const feCmds = areaCmds(fe);
  if (be.length) { areas.be = { paths: be.map((d) => `${d}/**`), profile: 'be' }; profiles.be = { commands: beCmds, ref: `${skillBase}/references/backend.md` }; }
  if (fe.length) { areas.fe = { paths: fe.map((d) => `${d}/**`), profile: feProfile }; profiles[feProfile] = { commands: feCmds, gates: ['design-token-lint'], ref: `${skillBase}/references/frontend.md` }; }
  if (!be.length && !fe.length) {
    const src = dirs(['src', 'lib', 'app', 'pkg', 'cmd', 'internal']).map((d) => `${d}/**`);
    areas.app = { paths: src.length ? src : ['src/**'], profile: 'app' };
    profiles.app = { commands: cmds, ref: `${skillBase}/references/backend.md` };
    if (react) { profiles.app.gates = ['design-token-lint']; }
  }
  const contract = dirs(['packages/contract', 'packages/shared', 'shared', 'contract']).map((d) => `${d}/**`);
  if (has('openapi.yaml') || has('openapi.json') || contract.length) {
    areas.contract = { paths: [...contract, '**/openapi.*'], triggers: Object.keys(areas).filter((a) => a === 'be' || a === 'fe' || a === 'app') };
  }
  if (cmds.test) { areas.tests = { paths: ['tests/**', 'test/**', '**/*.test.*', '**/*.spec.*', '**/__tests__/**', '**/test_*.py', '**/*_test.go'], profile: 'tests' }; profiles.tests = { commands: { test: cmds.test } }; }
  areas.deps = { paths: ['**/package.json', '**/*lock*', '**/requirements*.txt', 'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock', 'pyproject.toml'] };
  areas.infra = { paths: ['.github/**', '.qa/**', '.claude/**', '.agents/**', '.opencode/**', '.cursor/**', '.clinerules/**', 'Dockerfile*', 'docker-compose*', 'qa.config.json', 'CODEOWNERS'] };
  areas.docs = { paths: ['docs/**', '**/*.md'] };
  return {
    version: 1, base: 'origin/main', areas, profiles,
    design: { tokenFiles: ['**/tokens.*', '**/theme.*', 'tailwind.config.*', '**/*.tokens.*'], componentDirs: [] },
    deps: { allow: [], minAgeDays: 14 },
    transitions: {},
  };
}

const REPEAT = new Set(['deviation', 'risk']);
export function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const k = a.slice(2);
    if (VALUE_FLAGS.has(k) && argv[i + 1] !== undefined) { const v = argv[++i]; if (REPEAT.has(k)) (flags[k] ??= []).push(v); else flags[k] = v; }
    else flags[k] = true;
  }
  return { pos, flags };
}

const HELP = `qa-gate ${VERSION}
  check [--run] [--ci] [--base REF] [--staged] [--online] [--all] [--json] [--verbose] [--files a,b]
  context [--ci] [--base REF] [--files a,b] [--active] [--json] [--explain <field>]
  route [--files a,b]            show active areas/profiles for a change
  explain <CODE>                 what a rule means and how to fix it
  transition <machine> <from> <to>
  task set --id <id> [--phase p] [--mode m] [--risk r] [--note t] | show | clear   (human-only)
  scope set <globs...> | show | clear     (human-only)
  phase report --id <id> [--deviation t] [--risk t] | phase gate [--base REF]
  doctor [--verbose] [--json] | budget [--json]
  init [--force] [--ide auto|none|id1,id2] | install --target <dir> [--ide auto|none|id1,id2] [--verbose] [--json]
  hook pre-tool | hook stop | hook pre-tool-opencode | hook stop-opencode | hook pre-tool-antigravity | hook stop-antigravity [--ide <id>]`;

export async function main(argv) {
  const { pos, flags } = parseArgs(argv);
  const cwd = path.resolve(flags.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd() || '.');
  const cmd = pos[0];
  const out = (s) => process.stdout.write(s + '\n');
  try {
    switch (cmd) {
      case undefined: case 'help': out(HELP); return 0;
      case 'check': {
        const mode = flags.ci ? 'ci' : flags.staged ? 'staged' : flags.base ? 'base' : 'worktree';
        const fmt = resolveFormat({ verbose: !!flags.verbose, json: !!flags.json });
        const res = await runCheck({ cwd, mode, base: typeof flags.base === 'string' ? flags.base : undefined, run: !!flags.run, online: !!flags.online, all: !!flags.all, filesOverride: flags.files ? String(flags.files).split(',') : undefined });
        const { cfg } = loadConfig(cwd);
        if (fmt !== 'json' && flags.run) writeCheckArtifacts(cwd, res, cfg);
        out(formatCheck(res, cfg, { format: fmt }));
        return res.errors ? 1 : 0;
      }
      case 'route': {
        const { cfg } = loadConfig(cwd);
        const files = flags.files ? String(flags.files).split(',') : getDiff({ cwd, mode: 'worktree' }).map((f) => f.path);
        const r = route(files, cfg);
        out(JSON.stringify({ areas: r.areas, profiles: r.profiles, unmapped: r.unmapped }, null, 2));
        return 0;
      }
      case 'context': {
        const mode = flags.ci ? 'ci' : flags.base ? 'base' : 'worktree';
        const base = typeof flags.base === 'string' ? flags.base : undefined;
        const files = flags.files ? String(flags.files).split(',') : getDiff({ cwd, mode, base }).map((f) => f.path);
        const { ctx, issues } = resolveContext(cwd, { files, mode, base, detectTools: true });
        if (flags.explain && flags.explain !== true) { out(explainContextField(ctx, String(flags.explain))); return 0; }
        if (flags.json && flags.active) { out(JSON.stringify(contextActiveJson(ctx), null, 2)); return issues.some((i) => i.code === 'C005') ? 1 : 0; }
        if (flags.json) { out(JSON.stringify({ ...ctx, issues }, null, 2)); return issues.some((i) => i.code === 'C005') ? 1 : 0; }
        const lines = [contextHeader(ctx, { maxChars: 220 })];
        for (const a of ctx.areas) lines.push(`area ${a.id}: language=${a.language} target=${a.target ?? '-'} profile=${a.profile ?? '-'} active=${a.active ?? '?'}`);
        for (const i of issues) lines.push(`[${i.code}] ${i.path ?? ''} ${i.msg}`);
        out(lines.join('\n'));
        return issues.some((i) => i.code === 'C005') ? 1 : 0;
      }
      case 'explain': {
        const r = RULES[(pos[1] ?? '').toUpperCase()];
        if (!r) { out(`unknown code. known: ${Object.keys(RULES).join(' ')}`); return 1; }
        out(`${pos[1].toUpperCase()} (${r[0]}): ${r[1]}\nfix: ${r[2]}`); return 0;
      }
      case 'transition': {
        const { cfg } = loadConfig(cwd);
        const r = checkTransition(cfg, pos[1], pos[2], pos[3]);
        out(r.ok ? 'ok' : `[${r.finding.code}] ${r.finding.msg}`); return r.ok ? 0 : 1;
      }
      case 'task': {
        const f = path.join(cwd, '.qa/task.json');
        if (pos[1] === 'set') {
          const cur = readJson(f) ?? {};
          const next = { ...cur };
          if (flags.id !== undefined) next.id = String(flags.id);
          if (flags.phase !== undefined) next.phase = String(flags.phase);
          if (flags.mode !== undefined) next.mode = String(flags.mode);
          if (flags.risk !== undefined) next.risk = String(flags.risk);
          if (flags.note !== undefined) next.note = String(flags.note);
          const parsed = parseTaskText(JSON.stringify(next));
          if (!parsed?.task) { out(`invalid task: ${parsed?.invalid ?? 'unknown'}`); return 1; }
          fs.mkdirSync(path.dirname(f), { recursive: true });
          fs.writeFileSync(f, JSON.stringify(parsed.task, null, 2) + '\n');
          out(`task: ${parsed.task.id ?? '-'} phase=${parsed.task.phase} mode=${parsed.task.mode} risk=${parsed.task.risk}`);
          return 0;
        }
        if (pos[1] === 'clear') { fs.rmSync(f, { force: true }); out('task cleared'); return 0; }
        const t = readJson(f);
        if (t === undefined) { out('.qa/task.json is not valid JSON'); return 1; }
        out(JSON.stringify(t ?? { ...DEFAULT_TASK, source: 'default' }, null, 2));
        return 0;
      }
      case 'scope': {
        const f = path.join(cwd, '.qa/scope.json');
        if (pos[1] === 'set') { if (pos.length < 3) { out('usage: scope set <globs...>'); return 1; } fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ allow: pos.slice(2) }, null, 2) + '\n'); out(`scope: ${pos.slice(2).join(', ')}`); }
        else if (pos[1] === 'clear') { fs.rmSync(f, { force: true }); out('scope cleared'); }
        else out(readText(f) ?? 'no scope set');
        return 0;
      }
      case 'phase': {
        const { cfg } = loadConfig(cwd);
        if (pos[1] === 'report') {
          if (!flags.id || flags.id === true) { out('usage: phase report --id <id>'); return 1; }
          const res = await runCheck({ cwd, mode: 'worktree', run: true });
          const rep = phaseReport(cwd, { id: flags.id, deviations: flags.deviation ?? [], risks: flags.risk ?? [], res });
          out(`wrote .qa/phase-report.json phase=${rep.phase} sha=${rep.sha.slice(0, 8)} errors=${rep.checks.errors}`); return rep.checks.errors ? 1 : 0;
        }
        if (pos[1] === 'gate') {
          const g = await phaseGate(cwd, { base: typeof flags.base === 'string' ? flags.base : cfg.base });
          out(g.findings.map((f) => `[${f.code}] ${f.path ?? ''} ${f.msg}`).join('\n') || 'phase-gate: PASS'); return g.errors ? 1 : 0;
        }
        out('usage: phase report|gate'); return 1;
      }
      case 'doctor': {
        const fmt = resolveFormat({ verbose: !!flags.verbose, json: !!flags.json });
        const rows = doctor(cwd);
        out(formatDoctor(rows, { format: fmt }));
        return rows.some((r) => r.status === 'FAIL') ? 1 : 0;
      }
      case 'budget': { const b = budget(cwd); out(flags.json ? JSON.stringify(b, null, 2) : `desc=${b.descChars}ch listing≈${b.listingTokens}t body≈${b.bodyTokens}t agents≈${b.agentsTokens}t refs=${JSON.stringify(b.refTokens)}`); return 0; }
      case 'init': out(init(cwd, { force: !!flags.force, ide: flags.ide ?? 'auto' }).map((d) => `wrote ${d}`).join('\n')); return 0;
      case 'install': {
        if (!flags.target || flags.target === true) { out('usage: install --target <dir> [--ide auto|none|id1,id2]'); return 1; }
        const fmt = resolveFormat({ verbose: !!flags.verbose, json: !!flags.json });
        const targetDir = path.resolve(flags.target);
        const result = installForIde(targetDir, { ide: flags.ide ?? 'auto', force: !!flags.force });
        writeInstallArtifact(targetDir, result);
        out(formatInstall(result, { format: fmt }));
        return 0;
      }
      case 'hook': {
        let input = {}; try { input = JSON.parse(readStdin() || '{}'); } catch { return 0; } // fail-open on bad payload
        const hookCwd = path.resolve(process.env.CLAUDE_PROJECT_DIR || input.cwd || cwd);
        const ideFlag = typeof flags.ide === 'string' ? flags.ide : undefined;
        let r = null;
        if (pos[1] === 'pre-tool') r = hookPreFor(ideFlag ?? 'claude-code', hookCwd, input, { ide: ideFlag });
        else if (pos[1] === 'stop') r = await hookStopFor(ideFlag ?? 'claude-code', hookCwd, input, { ide: ideFlag });
        else if (pos[1] === 'pre-tool-opencode') r = hookPreFor('opencode', hookCwd, input, { ide: ideFlag ?? 'opencode' });
        else if (pos[1] === 'stop-opencode') r = await hookStopFor('opencode', hookCwd, input, { ide: ideFlag ?? 'opencode' });
        else if (pos[1] === 'pre-tool-antigravity') r = hookPreFor('antigravity', hookCwd, input, { ide: ideFlag ?? 'antigravity' });
        else if (pos[1] === 'stop-antigravity') r = await hookStopFor('antigravity', hookCwd, input, { ide: ideFlag ?? 'antigravity' });
        if (r) out(JSON.stringify(r));
        return 0;
      }
      default: out(HELP); return 1;
    }
  } catch (e) {
    if (cmd === 'hook') return 0; // hooks fail-open; CI repeats every check
    process.stderr.write(`qa-gate error: ${e.message}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}

