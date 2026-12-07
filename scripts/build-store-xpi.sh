#!/bin/sh
# Build the addons.mozilla.org (store) variant of the Firefox / Tor Browser add-on.
# usage: scripts/build-store-xpi.sh <version> <out-dir>
# Differences from the dev build: <dev-only> blocks removed (no agent-supplied code execution), given version.
set -e
VER="${1:?version}"; OUT="${2:?out dir}"; D="$(cd "$(dirname "$0")/.." && pwd)"
S="$OUT/src"; rm -rf "$S"; mkdir -p "$S"
cp -rL "$D/extension-firefox/." "$S/"
for f in "$S/background.js" "$S/page.js"; do
  awk '/\/\/ <dev-only>/{skip=1} !skip{print} /\/\/ <\/dev-only>/{skip=0}' "$f" > "$f.tmp" && mv "$f.tmp" "$f"
  ! grep -q "pageEval\|wrappedJSObject.eval" "$f" || { echo "dev-only code left in $f" >&2; exit 1; }
done
python3 - "$S/manifest.json" "$VER" <<'PY'
import json, sys
p, v = sys.argv[1:3]; m = json.load(open(p)); m["version"] = v; json.dump(m, open(p, "w"), indent=2)
PY
node --check "$S/background.js"; node --check "$S/page.js"; node --check "$S/popup.js"
echo "$S"
