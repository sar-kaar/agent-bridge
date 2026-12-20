# Agent Bridge — Session Handoff (2026-12-09)

Durable record of this session so the Claude Code conversation logs can be deleted. Lives in the
repo (not the public README). Repo: github.com/sar-kaar/agent-bridge, branch `main`.

## What this session did — stop agents hijacking the user's screen

Theme: agents were stealing focus / keyboard / the active tab. Root causes found and fixed, all
shipped in extension **v0.5.8** + mcp.mjs, committed and pushed.

| Fix | Where | Commit |
|---|---|---|
| `tab_new` opens in the **background** by default (`active:false`) | extension/background.js, mcp.mjs | b3e7cb5 |
| **Headless terminals** — `terminal_open` = detached tmux, **no konsole window**; konsole spawned only for a `terminal_screenshot`, then closed | mcp.mjs (terminalOpen/Screenshot/Close) | b3e7cb5 |
| `terminal_open` **`show:true`** opt-in to watch a terminal live | mcp.mjs | 057734c |
| **Screenshot focus-theft fixed** — removed the `chrome.tabs.update(active:true)` before capture; CDP `Page.captureScreenshot` already grabs a **background** tab's renderer, so activation was unnecessary AND was the real focus-thief | extension/background.js `screenshot()` | 7e871d4 |
| `captcha_status` tool (reports visible vs passive captcha; never solves) | mcp.mjs, background.js, page.js | earlier |
| Snapshot surfaces invalid fields + error/alert banners as text | page.js | earlier |
| Docs: Brave install modes + restore | README.md, BRAVE-POLICY.md | 0415f62 |

Verified live: opened a background tab + screenshotted it → active tab stayed put (0 focus
steal); headless terminal open/run/read → 0 konsole windows; screenshot path still captures.

## Brave extension install mode — now `normal_installed` (unlocked toggle)

- Was **force_installed** (`ExtensionInstallForcelist`) → toggle/Remove were **locked** (normal for
  force-install, not a bug).
- User wanted an unlocked toggle. Load-unpacked was tried but it **requires Developer mode ON**
  (turning Dev mode off disables it) — bad UX.
- Final answer: **`ExtensionSettings` → `installation_mode: "normal_installed"`** in
  `/etc/brave/policies/managed/agent-bridge.json`. Auto-installs + auto-updates the **packed** crx
  from the hub, **no Developer mode**, and the enable/disable + Remove controls **work**.
- The stale unpacked copy (`~/.local/share/agent-bridge/extension`) was blocking the ID; deleting
  that folder + restarting Brave let the packed policy copy install. Confirmed: **ext v0.5.8,
  packed, connected.**
- **Restore to locked force-install anytime:** `sudo cp policy-forcelist.backup.json
  /etc/brave/policies/managed/agent-bridge.json` then fully restart Brave.
- Also set Brave `background_mode.enabled=false` (brave://settings/system) so closing the window
  actually quits Brave.

## Gotchas learned (save future pain)

- **Kill Brave with `pkill -9 brave`**, NOT `pkill -f brave-browser` — the real process is
  `/opt/brave.com/brave/brave`, which does not contain the string "brave-browser".
- **Updating a packed policy extension:** `agent-bridge update` (self-update via requestUpdateCheck,
  throttled ~1/hr) works again now it's packed. After bumping `extension/manifest.json` version:
  `agent-bridge build && agent-bridge update`. No Brave restart needed.
- `~/.cache/ms-playwright` (1.9 GB) is the **test browser** for `tests/harness.py` — do NOT delete.
- Orchestrator workers (`agent_run`: opencode/kilo/kilocode/cline/clixad) run on
  **external free models** — never send secrets/credentials/logs/PII/private file contents.
- MCP code changes go live only after the client reconnects (`/mcp`) or `agent-bridge restart-all`.

## Current state
- Extension **v0.5.8** packed `normal_installed`, togglable, connected to hub (127.0.0.1:18765).
- All work committed/pushed to `main` (HEAD = 0415f62 + this handoff).
- Separate MIT-investigation session has its own running jobs — left untouched.
