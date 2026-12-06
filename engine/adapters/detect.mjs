import { claudeCodeAdapter } from './claude-code.mjs';
import { opencodeAdapter } from './opencode.mjs';
import { antigravityAdapter } from './antigravity.mjs';
import { cursorAdapter } from './cursor.mjs';
import { clineAdapter } from './cline.mjs';

export const IDE_ADAPTERS = {
  'claude-code': claudeCodeAdapter,
  opencode: opencodeAdapter,
  antigravity: antigravityAdapter,
  cursor: cursorAdapter,
  cline: clineAdapter,
};

/**
 * Detect all matching IDE adapters in `cwd`.
 * If none match and `fallbackClaude` is true, defaults to `['claude-code']` for backward compatibility.
 */
export function detectIdes(cwd, { env = process.env, fallbackClaude = true } = {}) {
  const matched = Object.values(IDE_ADAPTERS).filter((ad) => ad.detect(cwd, env));
  if (!matched.length && fallbackClaude) return [claudeCodeAdapter];
  return matched;
}

/** Resolve `--ide` flag: `auto` (all detected), `none` ([]), or comma-separated IDs. */
export function resolveIdeSelection(cwd, ideFlag = 'auto', opts = {}) {
  if (ideFlag === 'none') return [];
  if (!ideFlag || ideFlag === 'auto' || ideFlag === true) return detectIdes(cwd, opts);
  const ids = String(ideFlag).split(',').map((s) => s.trim()).filter(Boolean);
  const selected = [];
  for (const id of ids) {
    const ad = IDE_ADAPTERS[id];
    if (!ad) throw new Error(`Unknown IDE adapter "${id}". Known: ${Object.keys(IDE_ADAPTERS).join(', ')}`);
    selected.push(ad);
  }
  return selected;
}

/** Collect all adapter-specific protected globs for the given adapters (or all known adapters if omitted). */
export function adapterProtectedGlobs(adapters = Object.values(IDE_ADAPTERS)) {
  return [...new Set(adapters.flatMap((ad) => ad.protectedGlobs ?? []))];
}
