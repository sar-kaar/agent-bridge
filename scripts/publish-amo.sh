#!/bin/sh
# Lint and submit the store build of the Firefox / Tor Browser add-on to addons.mozilla.org (public listing).
# usage: scripts/publish-amo.sh [--lint-only] [commit]
# Version = <major>.<minor> from extension-firefox/manifest.json + "." + number of commits up to <commit>
# (always increasing; identical for the local hook and the GitHub workflow, so a version is never sent twice).
set -e
D="$(cd "$(dirname "$0")/.." && pwd)"; CFG="$HOME/.config/agent-bridge"
LINT_ONLY=0; [ "$1" = --lint-only ] && { LINT_ONLY=1; shift; }
REV="${1:-HEAD}"
base=$(python3 -c "import json;v=json.load(open('$D/extension-firefox/manifest.json'))['version'].split('.');print('.'.join(v[:2]))")
VER="$base.$(git -C "$D" rev-list --count "$REV")"
OUT=$(mktemp -d); trap 'rm -rf "$OUT"' EXIT
"$D/scripts/build-store-xpi.sh" "$VER" "$OUT" >/dev/null
echo "add-on $VER: linting…"
npx -y web-ext@8 lint --source-dir "$OUT/src" --self-hosted=false --output=text 2>&1 | grep -E "^(errors|warnings|notices)" || true
npx -y web-ext@8 lint --source-dir "$OUT/src" --self-hosted=false --output=json 2>/dev/null | python3 -c "import json,sys;d=json.load(sys.stdin);n=len(d.get('errors',[]));print(f'{n} lint error(s)');sys.exit(1 if n else 0)"
[ $LINT_ONLY = 1 ] && exit 0
K="$CFG/amo.env"
[ -f "$K" ] || { echo "no $K: skipping Mozilla submission"; exit 0; }
[ "$(stat -c %a "$K")" = 600 ] || { echo "$K must be chmod 600" >&2; exit 1; }
set -a; . "$K"; set +a
echo "add-on $VER: submitting to addons.mozilla.org (public listing)…"
set +e
npx -y web-ext@8 sign --channel=listed --source-dir "$OUT/src" --artifacts-dir "$OUT/out" \
  --amo-metadata "$D/extension-firefox/amo-metadata.json" --approval-timeout 0 \
  --api-key "$AMO_JWT_ISSUER" --api-secret "$AMO_JWT_SECRET" > "$OUT/log" 2>&1
rc=$?; set -e
grep -viE "secret|jwt|api-key|authorization" "$OUT/log" | grep -vE "^\s*$|npm warn" | tail -12
if [ $rc -ne 0 ]; then
  if grep -qiE "already exists|already been used|version.*exists" "$OUT/log"; then echo "version $VER was already submitted: nothing to do"; exit 0; fi
  echo "Mozilla submission FAILED (see above)" >&2; exit 1
fi
mkdir -p "$D/dist/store"; (cd "$OUT/src" && zip -qr -X "$D/dist/store/agent-bridge-tor-firefox-$VER.xpi" .)
echo "submitted $VER (review status: https://addons.mozilla.org/developers/addons). Store build kept in dist/store/."
