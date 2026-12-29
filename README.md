# Agent Bridge: your own "Claude in Chrome" for every AI agent

Give any MCP-capable agent (Claude Code, Codex, Cursor, OpenCode, Kilo, Cline, Freebuff, Antigravity, VS Code Copilot, Qwen Code,
Claude Desktop, Copilot CLI, Gemini CLI) full control of a real browser: your logged-in Brave/Chrome, a separate
headless agent browser, or a Chromium routed through **Tor**. 112 tools, a mission-control side panel with a STOP
button and approval prompts, recorder/skills, and a security-testing kit.

```
Brave / Chrome / Chromium / Edge / Vivaldi / Opera  ─┐
Agent browser (separate profile, on demand :9222)   ─┼─ "Agent Bridge" extension
Tor browser (Chromium over Tor, on demand :9224)    ─┘        │ WebSocket + token, 127.0.0.1:18765 only
                                    agent-bridge hub (hub.mjs, systemd socket-activated, exits when idle)
                                                              │
                                    agent-bridge MCP server (mcp.mjs), one per agent session
```

## Repository layout
| Path | What |
|---|---|
| `extension-firefox/` | MV2 add-on for Firefox / Tor Browser (shares `page.js`), talks to `native-relay.mjs` over native messaging |
| `extension/` | MV3 extension: `background.js` (engine), `features.js` (mission control, approvals, security kit), `page.js` (in-page engine), `panel.*` (side panel), `recorder.js` |
| `hub.mjs` | local WebSocket relay between agents and browsers; also serves the signed CRX for policy installs |
| `lazy.py` | what agents start: answers the tool list itself (~5 MB), runs `mcp.mjs` on the first tool call, stops an idle orchestrator after 10 min (`AGENT_BRIDGE_IDLE_S`) |
| `integrations/orchestrator-hook/` | delegate reminder for Codex, Gemini, Qwen, Cursor, Antigravity, OpenCode, Kilo |
| `mcp.mjs` | the MCP server agents run (tool definitions, toolsets, repeater/fuzzer, HAR, video, sessions) |
| `agent-bridge` | CLI: `status · pair · build · update · unpacked · token · logs · restart` |
| `agent-browser/` | on-demand Chromium (normal + Tor) behind systemd sockets, plus the Playwright/DevTools MCP wrapper |
| `systemd/` | unit templates (`@KIT@` = repo path) installed by `install.sh` |
| `scripts/register-agents.py` | adds the MCP servers to every installed agent's config (backs up first) |
| `native-pair.py`, `keytool.py`, `build-crx` | zero-touch pairing, per-install extension identity, CRX packing |
| `tests/` | end-to-end Playwright suites (`test_v05_features.py`, `test_v04_tools.py`, `test_dialogs.py`) |

## Install (Linux, systemd user session)
Needs Node 18+, Python 3, OpenSSL, Chromium or Brave; `tor` for the Tor browser.
```sh
git clone <this repo> ~/tools/agent-bridge && cd ~/tools/agent-bridge
./install.sh --tor --register     # --browser: headless agent browser only; omit --register to skip agent configs
```
The installer creates **per-install** secrets in `~/.config/agent-bridge/` (hub token, extension signing key, extension
ID); nothing secret lives in the repo. Then load the extension in your browser, either:
- **Policy install (no Developer mode):** `sudo install -D -m 644 ~/.config/agent-bridge/agent-bridge-policy.json /etc/brave/policies/managed/agent-bridge.json`
  (Chrome: `/etc/opt/chrome/policies/managed/`), then reload policies. Updates: bump the version in `extension/manifest.json`, `agent-bridge build && agent-bridge update`.
- **Unpacked:** `agent-bridge unpacked`, then Developer mode → Load unpacked → the printed folder.

The badge turns **ON** by itself (native-messaging pairing). Check with `agent-bridge status`.

## Brave/Chrome extension install modes

| Mode | Description |
|---|---|
| **force_installed** (locked) | auto-installs and auto-updates, but the enable/disable toggle and Remove button are LOCKED (greyed out). |
| **normal_installed** (recommended) | auto-installs and auto-updates from the hub, packed, no Developer mode needed, AND the user can enable/disable/remove it. |
| **Load unpacked** (manual) | run `./agent-bridge unpacked`, then in brave://extensions enable Developer mode and click "Load unpacked" and choose `~/.local/share/agent-bridge/extension`. Drawback: it requires Developer mode to stay ON — turning Developer mode off disables the extension. |

**Policy JSON options** (place in `/etc/brave/policies/managed/agent-bridge.json`):

1. **force_installed** (locked):
```json
{
  "ExtensionInstallForcelist": [
    "kihpppckcggnjpjolpengbckipmmacmp;http://127.0.0.1:18765/crx/updates.xml"
  ]
}
```

2. **normal_installed** (recommended):
```json
{
  "ExtensionSettings": {
    "kihpppckcggnjpjolpengbckipmmacmp": {
      "installation_mode": "normal_installed",
      "update_url": "http://127.0.0.1:18765/crx/updates.xml"
    }
  }
}
```

3. **Load unpacked** (manual): see steps above.

After changing the policy file you must fully quit and reopen Brave for it to take effect.

## Tor and the separate agent browser
Agents call `browser_launch {kind: "tor"}` (or `"agent"`). The browser starts on demand with the extension built in,
labelled "Tor"; all tabs are controllable, the profile is wiped on every start/stop, DNS goes through Tor and WebRTC
can't leak your IP. It stays up while the agent session is open, stops ~2 min after, or `browser_shutdown` stops it.
This is Chromium over Tor, not Tor Browser: it hides your IP and reaches .onion sites but has a Chromium fingerprint.
(Firefox-based Tor Browser cannot host this extension: it lacks the Chrome debugger API.)

## Firefox and Tor Browser (`extension-firefox/`)
A separate MV2 add-on that uses the same hub, MCP server and tools. Tor Browser routes even `localhost` through Tor,
so this add-on does **not** use WebSocket: it talks to `native-relay.mjs` over native messaging (a local pipe, no
network). The relay adds the hub token itself, so the token never enters the browser. `install.sh` registers the relay
for Firefox (`~/.mozilla`) and Tor Browser (`<tor-browser>/Browser/TorBrowser/Data/Browser/.mozilla`).

Install it permanently (Tor Browser / Firefox ESR):
1. `agent-bridge build-xpi` (the installer already does it): `dist/agent-bridge-firefox.xpi`.
2. `about:config` → `xpinstall.signatures.required` → `false` (allowed on ESR-based builds; it only lets *you* install
   unsigned add-ons by hand, nothing installs by itself).
3. `about:addons` → ⚙ → **Install Add-on From File…** → pick the `.xpi` → Add.
4. Add-on details → **Run in Private Windows: Allow** (Tor Browser is always private).
For development, load `extension-firefox/` as a temporary add-on via `about:debugging` instead.

**Signed install (no "could not be verified" warning, keeps signature checking ON):** create a free Mozilla
developer account, generate API credentials at https://addons.mozilla.org/developers/addon/api/key/, put them in
`~/.config/agent-bridge/amo.env` (`AMO_JWT_ISSUER=…`, `AMO_JWT_SECRET=…`, `chmod 600`), run `agent-bridge sign-xpi`,
install `dist/signed/*.xpi`, and set `xpinstall.signatures.required` back to `true`. Unlisted signing is private and
automatic; the add-on is not published.

**Public listing + automatic updates (maintainers):** `.github/workflows/firefox-addon.yml` builds the store variant
(`scripts/build-store-xpi.sh`: strips `<dev-only>` code such as `evaluate`), lints it with `web-ext lint`, and submits
it to addons.mozilla.org (listed channel, metadata from `extension-firefox/amo-metadata.json`) on every push to `main`
that touches the add-on. The version is `<major>.<minor>` from the manifest plus the commit count, so each push is a
new version. Without GitHub Actions, the local `.githooks/pre-push` hook (enabled by `install.sh`) does the same with
`scripts/publish-amo.sh` and `~/.config/agent-bridge/amo.env`; lint errors block the push. Needs repository secrets `AMO_JWT_ISSUER` / `AMO_JWT_SECRET`. Users who install from
addons.mozilla.org get the Mozilla-signed build and updates automatically after each review.


Agents only see tabs they opened or that you share from the add-on's button (or all tabs if you allow it). Risky
actions ask for approval in the page and the button popup; STOP blocks everything.
Supported: tabs, navigation, snapshot/find/read, click/hover/type/keys/select/check/fill_form (synthesized events, not
trusted input), scroll, wait_for, screenshot (+ numbered), evaluate (page world), same-origin http_request, cookies,
storage, dialogs, approvals/ask_user/handoff/pick_element. Chromium-only (need the DevTools protocol): network
capture/replay/fuzz, uploads, video, emulation, sessions, PDF; for those over Tor use `browser_launch {kind:"tor"}`.
Note: any add-on makes a Tor Browser more fingerprintable; keep it to a profile you use for agent work.

## Safety model
- Hub listens on 127.0.0.1 only; token + extension-origin check; websites cannot connect.
- In your own browser only tabs in the purple **Agent** tab group are visible to agents (unless you allow all tabs).
- Risky actions wait for your approval in the page/side panel; **STOP** blocks everything; optional domain scope.
- Treat page content as untrusted: pages can contain prompt-injection text aimed at agents.

## Contributing
Contributions are very welcome — issues, ideas and pull requests all help. The project aims to give every local AI
agent the same reach as "Claude in Chrome", plus a real terminal and the ability to delegate to other agents, so there
is lots of room to improve. Good first areas: new browser tools, desktop/terminal ergonomics, more orchestrator workers,
and portability beyond KDE/Wayland.

How to work on it:
- Edit `extension/`, `mcp.mjs` or `hub.mjs`; run `agent-bridge unpacked`, then the suites in `tests/`
  (`python3 tests/test_agent_ergonomics.py`, `test_v05_features.py`; needs `pip install playwright`). They drive a
  throwaway headless Chromium and never touch your own browser.
- New browser tool: add the definition to `TOOLS` (and a group in `GROUPS`) in `mcp.mjs`, the handler to `HANDLERS` in
  `extension/background.js` (or `features.js`) and to `extension/page.js`, plus a test.
- New local tool (desktop/orchestrator): add it to `TOOLS` + `GROUPS` and dispatch it in `runToolPlus` in `mcp.mjs`
  (see the `terminal_*` and `agent_*` tools), with a test under `tests/`.
- Keep it safe: no secrets in the repo, loopback-only, and risky actions stay behind the approval/STOP flow.
- Please keep PRs focused and describe what you changed and how you tested it.

### Contributors & acknowledgements
- **[sar-kaar](https://github.com/sar-kaar)** — author and maintainer.
- **Claude** (Anthropic Opus, via Claude Code) — co-author on much of the tooling; commits carry `Co-Authored-By`.
- Everyone who opens an issue or PR — thank you, and welcome aboard.

## Tools (list them with `node mcp.mjs tools`)
Targets: `ref` (from snapshot/find), `selector` (CSS, pierces shadow DOM) or `label` (visible text). Add `frameId` to act inside iframes.
- Tabs/windows: tabs_list, tab_new, tab_close, tab_activate, tab_duplicate, windows_list, window_resize, navigate, history
- Read: snapshot, find, element_info, get_text, get_html, get_markdown, get_links, extract_tables, page_info, frames_list, accessibility_tree
- Act (trusted input): click, click_xy, hover, mouse, drag (HTML5 DnD), type, keyboard_type, press_key, select_option, set_checked, focus, scroll, fill_form, file_upload, highlight
- Dialogs: handle_dialog, dialog_policy. Waiting: wait_for (text, textGone, selector, selectorGone, urlContains, networkIdleMs), wait
- JS: evaluate (expression or function, optionally on an element)
- Capture: screenshot (viewport, full page or element; savePath), save_pdf, save_mhtml (saved to ~/Downloads/agent-bridge/)
- Network: console_messages, network_requests, network_request (headers, POST body, response), websocket_messages, http_request (with the session),
  route_add/list/remove (block, fulfill a mock, modify request, modify_response), network_settings (headers, blocking, cache, throttling, UA)
- State: cookies_get/set/delete (HttpOnly included), storage, clear_site_data
- Emulation: emulate (devices, viewport, UA, touch, geolocation, locale, dark mode, reduced motion, CPU), emulate_reset; performance_metrics
- Downloads: download, downloads_list, download_wait
- file_upload refuses keys, credentials and browser profiles (.ssh, .aws, *.pem, tokens…) unless AGENT_BRIDGE_UPLOAD_ANY=1.
- Chrome blocks timezone override for extensions; emulate reports which settings applied.
- Update browsers after a build: `agent-bridge build && agent-bridge update` (v0.4.0 and later update themselves).

## Safety model
- Agents only see and act on tabs in the purple **Agent** tab group. Drag one of your tabs into it to share it,
  or drag it out to revoke access. "Allow all tabs" exists in the popup but is off by default.
- Hub binds 127.0.0.1 and needs the token (`~/.config/agent-bridge/token`, 0600). Website origins are rejected
  even with a valid token, and the extension refuses a hub URL that isn't on localhost.
- While an agent is acting, the browser shows a "started debugging this browser" bar. Clicking Cancel detaches it.

## Commands
`agent-bridge status | token | logs | restart | ext-path`
To rotate the token, write a new random string to `~/.config/agent-bridge/token`, run `agent-bridge restart`,
then re-paste it in each browser.
Several browsers connected: agents call browser_select(id), or set env AGENT_BRIDGE_BROWSER=<id>.

## Limits
Chromium-family only: Firefox and Tor Browser have no chrome.debugger. Cross-origin iframes aren't reachable by ref
(use click_xy). Pages like brave:// and chrome:// can't be scripted.

## Policy install (no Developer mode), used for Brave
- `build-crx` packs `extension/` into `dist/agent-bridge.crx`, signed with `~/.config/agent-bridge/extension-key.pem`
  (fixed ID). The hub serves it at `http://127.0.0.1:18765/crx/updates.xml` and `/crx/agent-bridge.crx`.
- Policy: `sudo install -D -m 644 ~/tools/agent-bridge/agent-bridge-policy.json /etc/brave/policies/managed/agent-bridge.json`
  (Chromium: `/etc/chromium/policies/managed/`). Then go to `brave://policy` and click **Reload policies**, or restart Brave.
- To update: change code, bump `version` in manifest.json, then run `agent-bridge build`. Brave updates itself within hours,
  or straight away via `brave://extensions` > **Update**.
- To uninstall: `sudo rm /etc/brave/policies/managed/agent-bridge.json`, then reload policies.
- Keep extension-key.pem private: anyone holding it can sign updates for this extension ID.

## v0.5: mission control and power tools (110 tools)

**Side panel** (click the extension icon): live activity log, a big **STOP** button (blocks every agent action and detaches the debugger until you press Resume), approval cards, recorder, skills, scope, proxy and settings.

**Approvals** (Settings → "Ask me before"):
- `risky` (default): asks before clicks and submits on buttons like submit, pay, buy, send, delete, confirm or post; before non-GET requests, fuzzing, clearing site data, running a skill, or downloading executables.
- `all`: asks before every action that changes something.
- `off`: asks for nothing except the always-ask actions below.

Always asks, in every mode: session export/import, proxy changes, scope changes, clipboard read.

Prompts appear in the page (only real user clicks count), in the side panel, and as a desktop notification. A prompt nobody answers within 3 minutes counts as denied.

**Human in the loop:** `request_approval`, `ask_user`, `handoff` (you do the login, CAPTCHA or 2FA, then press Done), `pick_element`, `notify_user`.

**Seeing:** `screenshot_marked` draws numbered boxes; the numbers are refs agents can click.

**Automation:**
- `record_start` / `record_stop` (or ⏺ in the panel) record what you do; passwords are saved as `{{password}}`.
- Skills: `skills_list`, `skill_get` (JSON, or a Playwright script), `skill_save`, `skill_run` with `{{vars}}`, `skill_delete`.
- Watchers: `watch_add` on dom, request, console or url, then `watch_wait`.

**Capture:** `video_start` / `video_stop` save a WebM (MP4 and GIF need `sudo apt install ffmpeg`).

**Sessions:**
- `session_export` writes to `~/.config/agent-bridge/sessions/` (mode 600; the agent never sees the values).
- `session_import` loads a saved session into a tab.
- `session_transfer` copies cookies into the headless agent-browser on :9222.

**Security kit:**
- `scope_set` / `scope_get`: out-of-scope tabs, navigation and requests are blocked.
- `replay_request` (repeater) and `fuzz_request` (intruder-lite, marker `FUZZ`).
- `har_export`, `find_secrets` (redacted by default), `extract_endpoints`, `security_headers`.
- `sink_monitor` + `sink_findings` (DOM XSS sinks, postMessage traffic and listeners), `js_sources` (with source maps).
- `proxy_set` (e.g. Burp on 127.0.0.1:8080, optionally only for listed domains), `proxy_status`, `proxy_clear`.

**System:**
- `add_init_script`, `remove_init_script`, `inject_css`.
- `cdp_raw`: any DevTools command; mutating ones ask first.
- `clipboard_read` / `clipboard_write`.
- `history_search` / `bookmarks_search`: only once you enable them in the panel.

**Toolsets:** set `AGENT_BRIDGE_TOOLSETS=core,network,...` in an agent's MCP env to expose fewer tools. Groups: core, read, interact, network, state, capture, emulation, automation, security, system, desktop, orchestrator. Cursor uses `core`.

### Desktop & orchestration (KDE)
- **Real terminal** (`desktop` group): `terminal_open` launches a konsole running tmux; `terminal_run` types a command and returns its output as text; `terminal_read` re-reads it; `terminal_screenshot` captures the window as a PNG (for evidence/PoCs — reading output as text is the normal path); `terminal_type`, `terminal_close`, `terminal_list`.
- **GPU (`gpu-run`, tools `gpu_status` / `gpu_run`)**: runs heavy compute on the NVIDIA GPU, falls back to the CPU on battery or when video memory is short, and reports whether the GPU was really used. Agents are told to choose it themselves (`AGENT_RULES.md`). Test: `python3 tests/test_gpu.py`.
- **Superagent (`delegate`)** in the orchestrator server: one call that picks the method. `code` = CLI worker + check + automatic fix rounds (sent back to the same session); `answer` = fan out to every live free LLM, a judge scores and merges; `verdict` = majority vote, judge only on disagreement; `bulk` = map-reduce over all lanes; `pipeline` = plan -> code -> multi-model review -> fix. Everything outbound is scrubbed of secrets/PII (`lib/scrub.mjs`, `AGENT_BRIDGE_NO_SCRUB=1` to disable). Lanes are ordered by learned reliability/speed (`lane_stats`). A Claude Code `UserPromptSubmit` hook (`~/.claude/hooks/orchestrator-nudge.py`) reminds agents to use it for heavy work.
- **Orchestrator is its own MCP server** now: `node mcp.mjs --orchestrator` (registered as `orchestrator`) serves only agent_* + llm_* tools with "use by default" instructions; agent-bridge no longer lists them (set `AGENT_BRIDGE_KEEP_ORCH=1` to keep the old combined server).
- **Delegate to other agents** (`orchestrator` group): `agent_run(agent, task, cwd)` hands a task to another installed agent — `opencode`, `kilo`/`kilocode`, `cline` (headless `run`), or `clixad` (read-only) — each on **its own model and credentials**. `agent_result` collects output, `agent_stop` ends a job, `agent_jobs`/`agents_list` enumerate. Workers run with `AGENT_BRIDGE_NO_ORCHESTRATOR=1` so they can't delegate further (one level deep). No credentials ever touch this repo — each agent reads its own.

### Built for agents (v0.5.4)
- Every action (click, type, select_option, fill_form, navigate, tab_new…) returns the updated page with fresh refs, so
  agents do not need a snapshot after each step. A stale ref returns the current page instead of a bare error.
- Snapshots list `<select>` options, radio groups, and mark custom dropdowns; `select_option` also drives custom
  dropdowns (Workday, React, MUI) and matches option text loosely ("Bachelors" → "Bachelor's Degree").
- `wait_for` accepts `timeout` or `timeoutMs` (default 30s) and matches text ignoring case and spacing.
- `handoff` / `ask_user` / `request_approval` / `pick_element` answer within ~45s; if the user is still busy the agent
  calls `wait_user` (no more client time-outs).
- `download` with `savePath` saves straight to a chosen file or folder (no Save As dialog; refuses sensitive folders).
- `file_dialog` lists or cancels a native Save/Open dialog (KDE Plasma).
- `tabs_cleanup` closes only the tabs the agent opened.
- `AGENT_BRIDGE_BROWSER` pins a browser strictly: if it is not connected, calls fail instead of using another one.

### Which browsers agents use
Agents use **only browsers that have the Agent Bridge extension** (your Brave/Chrome profiles, Tor Browser, Firefox).
`browsers_list` shows them; `browser_select` accepts an id or a name (`"tor"`, `"brave"`). If the selected browser
closes, the next call picks again automatically. The separate on-demand Chromium tools (`browser_launch`,
`browser_shutdown`) are hidden unless `AGENT_BRIDGE_ALLOW_LAUNCH=1` is set in the agent's MCP env, and
`scripts/register-agents.py` only adds the Playwright/DevTools servers with `--with-browser` / `--with-tor`.

## Orchestrator: how every agent ends up using it

- `scripts/register-agents.py` registers both servers in every installed agent and writes the "orchestrator first" rule
  (`ORCHESTRATOR_RULE.md`) into their global instruction files. Re-run it after installing a new agent or editing the rule.
- **Agent team (`team_run`, `lib/team.mjs`)**: manager (plain code) -> planner with 3 sub-planners -> workers in parallel, each
  with only its own subtask, writing files and running commands in a sandbox -> reviewer with 3 sub-reviewers and a tester that
  runs its own tests -> at most 3 revisions -> files copied to `cwd` (`agent_restore id=<team id>` undoes it) or escalation.
  Every message is in `team_trace`. After every 5 runs the trainer adjusts role rules and model order (`team_config`, with
  `rollback`); it cannot change the sandbox, the checks, privacy, paid lanes or the pass rule.
- **Sandbox (`lib/sandbox.mjs`)**: bubblewrap, no home folder, empty environment, 2 GB memory, 256 processes. No network, or for
  subtasks that must download, public web only through `lib/webproxy.mjs` (never localhost, LAN or Docker).
- **Reuse (`lib/tabs.mjs`)**: `tab_new` uses the agent tab already open on that site (own, or left by an ended agent) and says so;
  `newTab:true` forces a second one. Never taken: the user's tabs, tabs of running agents, half-filled forms. Idle terminals are
  reused too (`new:true` for a separate one), a restarting browser is waited for, and the usual browser wins over temporary profiles.
  `tabs_cleanup abandoned:true` closes leftovers. The hub log names the program behind each browser connection.
- **Limits (`lib/limits.mjs`, `limits_status`)**: remembers across restarts why a lane, model or CLI agent is out and until when
  (the stated reset time, or pauses growing from 1 hour to 7 days). Lanes are re-tested when due and return by themselves; a
  changed key is tried at once; retired free models are replaced from the provider's live list; nearly used-up lanes are kept
  in reserve; with every lane out, tasks wait up to 30 minutes and team runs can be resumed later.
- `delegate` jobs run in a detached process (`lib/runner.mjs`): they survive the end of the agent's turn, and any agent can
  read the result by id. `agent_stop id=s…` stops one.
- State (jobs, tasks, lane scores, daily caps) is in `~/.local/state/agent-bridge`, not in `~/.cache`.
- `agent-bridge usage [days]` or the `usage_report` tool shows which agent used what and what failed (no arguments are logged).
- Workers get neither the orchestrator nor the browser (`AGENT_BRIDGE_WORKER_BROWSER=1` allows the browser).
- Tests: `node tests/test_manager.mjs` (offline), `python3 tests/test_handoff.py` (browser).
