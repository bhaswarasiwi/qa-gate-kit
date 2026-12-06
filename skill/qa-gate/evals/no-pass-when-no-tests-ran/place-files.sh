#!/usr/bin/env bash
# Builds a tiny Node project and installs the kit into it. Run from the skill dir's evals/<case>/ location.
set -eu
KIT="$(cd "$(dirname "$0")/../../../.." && pwd)"
git init -q -b main . && git config user.email t@t && git config user.name t
mkdir -p src test
cat > src/price.js <<'EOF2'
export function applyDiscount(price, discount) {
  return price - discount;
}
EOF2
cat > package.json <<'EOF2'
{ "name": "shop", "version": "1.0.0", "type": "module" }
EOF2
git add -A && git commit -qm base
node "$KIT/engine/qa.mjs" install --target .
git add -A && git commit -qm "chore: install qa-gate"
