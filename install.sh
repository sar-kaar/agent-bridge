#!/bin/sh
# Agent Bridge kit installer (Linux, systemd user session). Safe to re-run.
#   ./install.sh                 extension hub + MCP server + auto-pairing
#   ./install.sh --browser       also the on-demand headless "agent-browser" (CDP :9222)
#   ./install.sh --tor           also the Tor-routed agent browser (CDP :9224, needs `tor`)
#   ./install.sh --register      also register the MCP servers in every installed AI agent
set -e
KIT="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
CFG="$HOME/.config/agent-bridge"; UNITS="$HOME/.config/systemd/user"; BIN="$HOME/.local/bin"
WANT_BROWSER=0; WANT_TOR=0; WANT_REG=0
for a in "$@"; do case "$a" in --browser) WANT_BROWSER=1;; --tor) WANT_BROWSER=1; WANT_TOR=1;; --register) WANT_REG=1;; -h|--help) sed -n 2,6p "$0"; exit 0;; esac; done
say() { printf '\033[1;35m==>\033[0m %s\n' "$*"; }
need() { command -v "$1" >/dev/null 2>&1 || { echo "missing: $1 ($2)" >&2; exit 1; }; }

need node "Node.js 18+"; need npm "npm"; need python3 "Python 3"; need openssl "OpenSSL"; need systemctl "systemd"
NODE="$(command -v node)"
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ] || { echo "Node.js 18+ required" >&2; exit 1; }

say "Installing hub dependencies"
(cd "$KIT" && npm ci --omit=dev --silent 2>/dev/null || npm install --omit=dev --silent)

say "Creating per-install secrets in $CFG (never committed)"
mkdir -p "$CFG"; chmod 700 "$CFG"
[ -s "$CFG/token" ] || (umask 077; openssl rand -hex 32 > "$CFG/token")
[ -s "$CFG/extension-key.pem" ] || (umask 077; openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$CFG/extension-key.pem" 2>/dev/null)
EXTID="$("$KIT/keytool.py" id "$CFG/extension-key.pem")"; echo "$EXTID" > "$CFG/extension-id"
cat > "$CFG/com.agentbridge.pair.json" <<EOF
{"name":"com.agentbridge.pair","description":"Agent Bridge pairing","path":"$KIT/native-pair.py","type":"stdio","allowed_origins":["chrome-extension://$EXTID/"]}
EOF
chmod +x "$KIT/native-pair.py" "$KIT/agent-bridge" "$KIT/build-crx" "$KIT/keytool.py" "$KIT"/agent-browser/* "$KIT/scripts/"*.py 2>/dev/null || true

[ -d "$KIT/.git" ] && git -C "$KIT" config core.hooksPath .githooks   # pre-push: lint + submit the add-on when it changes

say "Linking commands into $BIN"
mkdir -p "$BIN"
ln -sf "$KIT/agent-bridge" "$BIN/agent-bridge"
[ $WANT_BROWSER = 1 ] && ln -sf "$KIT/agent-browser/agent-browser" "$BIN/agent-browser" && ln -sf "$KIT/agent-browser/agent-browser-mcp" "$BIN/agent-browser-mcp"
case ":$PATH:" in *":$BIN:"*) ;; *) echo "   note: add $BIN to your PATH";; esac

say "Installing systemd user units"
mkdir -p "$UNITS"
inst() { sed -e "s|@KIT@|$KIT|g; s|@NODE@|$NODE|g" "$KIT/systemd/$1" > "$UNITS/$1"; }
inst agent-bridge.socket; inst agent-bridge.service
if [ $WANT_BROWSER = 1 ]; then
  [ -x /usr/lib/systemd/systemd-socket-proxyd ] || [ -x /lib/systemd/systemd-socket-proxyd ] || { echo "systemd-socket-proxyd not found" >&2; exit 1; }
  for u in agent-browser.socket agent-browser.service agent-browser-chromium.service; do inst $u; done
fi
if [ $WANT_TOR = 1 ]; then
  need tor "sudo apt install tor"
  for u in agent-browser-tor.socket agent-browser-tor.service agent-browser-tor-chromium.service agent-browser-tord.service; do inst $u; done
fi
systemctl --user daemon-reload
systemctl --user enable --now agent-bridge.socket
[ $WANT_BROWSER = 1 ] && systemctl --user enable --now agent-browser.socket
[ $WANT_TOR = 1 ] && systemctl --user enable --now agent-browser-tor.socket

say "Registering the native relay for Firefox / Tor Browser"
printf '#!/bin/sh\nexec "%s" "%s"\n' "$NODE" "$KIT/native-relay.mjs" > "$CFG/native-relay.sh"
chmod 700 "$CFG/native-relay.sh"
# Firefox: ~/.mozilla. Tor Browser looks in its own data dir: <tor-browser>/Browser/TorBrowser/Data/Browser/.mozilla
for b in "$HOME" "$HOME"/.local/share/torbrowser/tbb/*/tor-browser/Browser/TorBrowser/Data/Browser "$HOME"/tor-browser*/Browser/TorBrowser/Data/Browser "$HOME"/.tor-browser/TorBrowser/Data/Browser; do
  [ -d "$b" ] || continue; d="$b/.mozilla"
  mkdir -p "$d/native-messaging-hosts"
  printf '{"name":"com.agentbridge.relay","description":"Agent Bridge relay","path":"%s","type":"stdio","allowed_extensions":["agent-bridge@localhost"]}\n' "$CFG/native-relay.sh" > "$d/native-messaging-hosts/com.agentbridge.relay.json"
  echo "   relay registered in $d"
done
command -v zip >/dev/null && "$KIT/agent-bridge" build-xpi

say "Enabling zero-touch pairing for installed browsers"
"$KIT/agent-bridge" pair || true

if command -v chromium >/dev/null || command -v brave-browser-stable >/dev/null; then
  say "Building signed CRX for policy install"
  "$KIT/build-crx" && cat > "$CFG/agent-bridge-policy.json" <<EOF
{"ExtensionInstallForcelist":["$EXTID;http://127.0.0.1:18765/crx/updates.xml"]}
EOF
fi

[ $WANT_REG = 1 ] && { say "Registering MCP servers in installed agents"; python3 "$KIT/scripts/register-agents.py" $([ $WANT_BROWSER = 1 ] && echo --with-browser) $([ $WANT_TOR = 1 ] && echo --with-tor); }

cat <<EOF

Done. Extension ID for this install: $EXTID

Load the extension (pick one):
  a) run `agent-bridge unpacked`, then Developer mode → "Load unpacked" → the folder it prints
  b) Policy install, no Developer mode (Brave shown; Chrome: /etc/opt/chrome/policies/managed):
       sudo install -D -m 644 $CFG/agent-bridge-policy.json /etc/brave/policies/managed/agent-bridge.json
     then brave://policy → Reload policies.

The badge turns ON by itself. Check with:  agent-bridge status
Register agents later with:  python3 $KIT/scripts/register-agents.py [--with-browser] [--with-tor]
EOF
