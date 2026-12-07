# Agent Browser — shared browser control for every agent

One Chromium ("agent browser"), dedicated profile `~/.config/agent-browser-profile`,
CDP on 127.0.0.1:9222 (localhost only). Every agent attaches to it via MCP.

**Auto start / auto stop (systemd user units, enabled at login):**
- `agent-browser.socket` listens on 127.0.0.1:9222 (no browser, ~0 resources).
- First CDP connection (an agent's first browser tool call) -> starts `agent-browser-chromium.service` (Chromium on internal 9223).
- When no agent has been connected for 120s, the proxy exits and Chromium stops (StopWhenUnneeded).
- Closing the window also stops it; next agent call starts it again. No display -> headless automatically.

| Command | What |
|---|---|
| `agent-browser [--tor] status` | socket / browser state |
| `agent-browser start` / `stop` | force start / stop now |
| `agent-browser headless on\|off` | window or headless (next start) |
| `agent-browser idle 300` | change idle timeout (seconds) |
| `agent-browser disable` / `enable` | turn the whole thing off / on |
| `agent-browser-mcp playwright\|devtools` | stdio MCP servers registered in all agents |
| `playwright ...` | Node Playwright CLI (npx wrapper in ~/.local/bin) |
| `~/tools/agent-bridge/agent-browser/pyenv/bin/python` | Python with working Playwright |

Units: ~/.config/systemd/user/agent-browser{.socket,.service,-chromium.service}
Logs: `journalctl --user -u agent-browser-chromium -u agent-browser`

## Tor browser (agents)
Second on-demand browser routed through a private Tor (not the system tor service):
`agent-browser-tor.socket` 127.0.0.1:9224 -> proxyd (idle 120s) -> `agent-browser-tor-chromium.service` (CDP 9225)
-> BindsTo `agent-browser-tord.service` (tor, SOCKS 127.0.0.1:9060 only, no DNS/Trans ports, ignores /etc/tor/torrc).
- MCP servers: `playwright-tor`, `chrome-devtools-tor` (wrapper modes playwright-tor / devtools-tor).
- Profile is ephemeral ($XDG_RUNTIME_DIR/agent-browser-tor-profile), wiped on every start and stop.
- DNS resolved through Tor (socks5 + host-resolver-rules), WebRTC non-proxied UDP disabled, QUIC off. .onion works.
- First start takes ~10-15s (Tor bootstrap). CLI: `agent-browser --tor status|start|stop|idle N|disable`.
- NOT Tor Browser: Chromium fingerprint is distinguishable. Fine for reaching .onion / hiding IP from a site;
  not for strong anonymity. Real Tor Browser (torbrowser-launcher) stays manual - it can't be driven over CDP.

Python: `p.chromium.connect_over_cdp("http://127.0.0.1:9222")`

Registered (servers `playwright` + `chrome-devtools`) in:
Claude Code (~/.claude.json, user scope), Codex (~/.codex/config.toml), Cursor (~/.cursor/mcp.json),
OpenCode (~/.config/opencode/opencode.json), Kilo (~/.config/kilo/kilo.jsonc),
Antigravity (~/.gemini/antigravity/mcp_config.json), VS Code (~/.config/Code/User/mcp.json).
Backups: *.bak.20261207094549. Hermes skipped (install missing at ~/.hermes).

Claude in Chrome (extension + native host) is separate and Claude-only; it still works.
Security: anything local can drive this browser while it runs. Log in only to accounts
you're happy for agents to use; `agent-browser stop` when done.
