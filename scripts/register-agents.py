#!/usr/bin/python3 -I
"""Register the agent-bridge and orchestrator MCP servers (and optionally the agent-browser servers) in every
AI agent installed on this machine. Safe to re-run: existing entries are updated, every changed
file is backed up as <file>.bak.<timestamp>. Unchanged files are not touched.
Also writes the "orchestrator first" rule (ORCHESTRATOR_RULE.md) into each agent's global instruction file, between
markers, so agents delegate without being asked. Edit the rule there and re-run this script.

usage: register-agents.py [--with-browser] [--with-tor] [--dry-run] [--no-rules] [--no-hooks] [--no-lazy] [--servers=orchestrator] [--only claude,cursor,...]
"""
import json, os, re, shutil, subprocess, sys, time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
H = os.path.expanduser("~")
NODE = shutil.which("node") or "node"
args = sys.argv[1:]
DRY = "--dry-run" in args
ONLY = next((a.split("=", 1)[1] if "=" in a else args[args.index(a) + 1] for a in args if a.startswith("--only")), None)
ONLY = set(ONLY.split(",")) if ONLY else None
TS = time.strftime("%Y%m%d%H%M%S")

# lazy.py is a small starter: the real node server runs only once a tool is called (--no-lazy: start it directly)
START = [NODE, f"{ROOT}/mcp.mjs"] if "--no-lazy" in args else [f"{ROOT}/lazy.py", NODE]
SERVERS = {"agent-bridge": START, "orchestrator": [*START, "--orchestrator"]}
if "--with-browser" in args:
    SERVERS["playwright"] = [f"{ROOT}/agent-browser/agent-browser-mcp", "playwright"]
    SERVERS["chrome-devtools"] = [f"{ROOT}/agent-browser/agent-browser-mcp", "devtools"]
if "--with-tor" in args:
    SERVERS["playwright-tor"] = [f"{ROOT}/agent-browser/agent-browser-mcp", "playwright-tor"]
    SERVERS["chrome-devtools-tor"] = [f"{ROOT}/agent-browser/agent-browser-mcp", "devtools-tor"]
_srv = next((a.split("=", 1)[1] for a in args if a.startswith("--servers=")), None)
if _srv: SERVERS = {k: v for k, v in SERVERS.items() if k in _srv.split(",")}
# clients that cap the number of tools get the core toolset only
CORE_ONLY = {"cursor"}

def backup_write(path, text):
    if DRY: print(f"  (dry-run) would write {path}"); return
    if os.path.exists(path): shutil.copy2(path, f"{path}.bak.{TS}")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f: f.write(text)

def load_json(path):
    if not os.path.exists(path): return {}
    txt = open(path).read()
    try: return json.loads(txt or "{}")
    except json.JSONDecodeError:
        # JSONC: drop // and /* */ comments outside strings, and trailing commas
        out, i, n, ins = [], 0, len(txt), False
        while i < n:
            c = txt[i]
            if ins:
                out.append(c)
                if c == "\\": out.append(txt[i + 1]); i += 1
                elif c == '"': ins = False
            elif c == '"': ins = True; out.append(c)
            elif txt.startswith("//", i): i = txt.find("\n", i); i = n if i < 0 else i; continue
            elif txt.startswith("/*", i): i = txt.find("*/", i) + 2; continue
            else: out.append(c)
            i += 1
        return json.loads(re.sub(r",(\s*[}\]])", r"\1", "".join(out)))

def env_for(client, name):
    return {"AGENT_BRIDGE_TOOLSETS": "core"} if client in CORE_ONLY and name == "agent-bridge" else {}

def json_client(client, path, key, entry):
    if not (os.path.exists(path) or os.path.isdir(os.path.dirname(path))): return False
    d = load_json(path); d.setdefault(key, {})
    before = json.dumps(d, sort_keys=True)
    for name, cmd in SERVERS.items():
        old = d[key].get(name)
        if old and ROOT in json.dumps(old) and ("--orchestrator" in json.dumps(old)) == (name == "orchestrator"):   # ours already: only the start command may change, the user's own options stay
            new = entry(client, name, cmd)
            at = old["transport"] if isinstance(old.get("transport"), dict) else old      # Cline nests it
            if at is not old: [old.pop(k, None) for k in ("command", "args") if k in at]
            for k in ("command", "args"):
                if k in new: at[k] = new[k]
            continue
        d[key][name] = entry(client, name, cmd)
    if json.dumps(d, sort_keys=True) != before: backup_write(path, json.dumps(d, indent=2) + "\n")
    return True

std = lambda c, n, cmd: {"command": cmd[0], "args": cmd[1:], "env": env_for(c, n)}
CLIENTS = {
    "cursor":         lambda: json_client("cursor", f"{H}/.cursor/mcp.json", "mcpServers", std),
    "claude-desktop": lambda: json_client("claude-desktop", f"{H}/.config/Claude/claude_desktop_config.json", "mcpServers", std),
    "antigravity":    lambda: json_client("antigravity", f"{H}/.gemini/antigravity/mcp_config.json", "mcpServers", std),
    "gemini":         lambda: shutil.which("gemini") and json_client("gemini", f"{H}/.gemini/settings.json", "mcpServers", std),
    "qwen":           lambda: json_client("qwen", f"{H}/.qwen/settings.json", "mcpServers", std),
    "copilot":        lambda: json_client("copilot", f"{H}/.copilot/mcp-config.json", "mcpServers",
                                          lambda c, n, cmd: {"type": "local", "command": cmd[0], "args": cmd[1:], "tools": ["*"], "env": env_for(c, n)}),
    "vscode":         lambda: json_client("vscode", f"{H}/.config/Code/User/mcp.json", "servers",
                                          lambda c, n, cmd: {"type": "stdio", "command": cmd[0], "args": cmd[1:]}),
    "opencode":       lambda: json_client("opencode", f"{H}/.config/opencode/opencode.json", "mcp",
                                          lambda c, n, cmd: {"type": "local", "command": cmd, "enabled": True, "timeout": 600000}),
    "cline":          lambda: (shutil.which("cline") or os.path.isdir(f"{H}/.cline")) and
                                          json_client("cline", f"{H}/.cline/data/settings/cline_mcp_settings.json", "mcpServers", std),
    "freebuff":       lambda: (shutil.which("freebuff") or shutil.which("codebuff")) and
                                          json_client("freebuff", f"{H}/.agents/mcp.json", "mcpServers", std),
    "kilo":           lambda: json_client("kilo", f"{H}/.config/kilo/kilo.jsonc", "mcp",
                                          lambda c, n, cmd: {"type": "local", "command": cmd, "enabled": True, "timeout": 600000}),
}

def codex():
    path = f"{H}/.codex/config.toml"
    if not os.path.isdir(os.path.dirname(path)): return False
    txt = open(path).read() if os.path.exists(path) else ""
    for name, cmd in SERVERS.items():
        block = f'[mcp_servers.{name}]\ncommand = {json.dumps(cmd[0])}\nargs = {json.dumps(cmd[1:])}\nstartup_timeout_sec = 30\n'
        pat = re.compile(rf"^\[mcp_servers\.{re.escape(name)}\]\n(?:(?!\[).*\n?)*", re.M)
        m = pat.search(txt)
        if m and ROOT in m.group(0):                          # ours already: change the start command, keep approvals and options
            part = re.sub(r"^command = .*$", lambda _: f"command = {json.dumps(cmd[0])}", m.group(0), flags=re.M)
            part = re.sub(r"^args = .*$", lambda _: f"args = {json.dumps(cmd[1:])}", part, flags=re.M)
            txt = txt[:m.start()] + part + txt[m.end():]; continue
        txt = pat.sub(lambda _: block, txt) if m else txt.rstrip() + "\n\n" + block
    if not os.path.exists(path) or open(path).read() != txt: backup_write(path, txt)
    return True
CLIENTS["codex"] = codex

def claude_code():
    if not shutil.which("claude"): return False
    have = load_json(f"{H}/.claude.json").get("mcpServers", {})
    for name, cmd in SERVERS.items():
        if [have.get(name, {}).get("command"), *have.get(name, {}).get("args", [])] == cmd: continue
        if DRY: print(f"  (dry-run) claude mcp add -s user {name} -- {' '.join(cmd)}"); continue
        subprocess.run(["claude", "mcp", "remove", "-s", "user", name], capture_output=True)
        subprocess.run(["claude", "mcp", "add", "-s", "user", name, "--", *cmd], check=True, capture_output=True)
    return True
CLIENTS["claude"] = claude_code

# ---------- the "orchestrator first" rule in each agent's global instructions ----------
RULE_FILES = {
    "claude": f"{H}/.claude/CLAUDE.md", "codex": f"{H}/.codex/AGENTS.md", "opencode": f"{H}/.config/opencode/AGENTS.md",
    "kilo": f"{H}/.config/kilo/AGENTS.md", "gemini": f"{H}/.gemini/GEMINI.md", "qwen": f"{H}/.qwen/QWEN.md",
    "cline": f"{H}/.cline/rules/orchestrator.md", "freebuff": f"{H}/.AGENTS.md",
    "vscode": f"{H}/.copilot/instructions/orchestrator.instructions.md",   # read by VS Code chat and Copilot CLI
}   # antigravity reads gemini's GEMINI.md; cursor gets the rule from its sessionStart hook; claude-desktop only has the server's own instructions
RULE_HEAD = {"vscode": "---\napplyTo: '**'\n---\n"}
BEGIN, END = "<!-- orchestrator-rule:begin (managed by agent-bridge/scripts/register-agents.py) -->", "<!-- orchestrator-rule:end -->"
def install_rule(client):
    path = RULE_FILES.get(client)
    if not path or "--no-rules" in args: return
    txt = open(path).read() if os.path.exists(path) else RULE_HEAD.get(client, "")
    if client == "claude" and "Orchestrator MCP" in txt: return   # the user's own CLAUDE.md already has a fuller version
    block = f"{BEGIN}\n{open(f'{ROOT}/ORCHESTRATOR_RULE.md').read().strip()}\n{END}"
    pat = re.compile(re.escape(BEGIN) + r".*?" + re.escape(END), re.S)
    new = pat.sub(lambda _: block, txt) if pat.search(txt) else (txt.rstrip() + "\n\n" + block + "\n").lstrip()
    if new != txt: backup_write(path, new); print(f"  rule -> {path}")

# ---------- a reminder hook where the agent supports hooks (other hooks in the same file are kept) ----------
HOOK = f"{ROOT}/integrations/orchestrator-hook"
def install_hook(client):
    if "--no-hooks" in args: return
    cmd = f"{HOOK}/nudge.py {client}"
    if client in ("opencode", "kilo"):
        path, new = f"{H}/.config/{client}/plugin/orchestrator-nudge.js", open(f"{HOOK}/orchestrator-nudge.js").read()
        if (open(path).read() if os.path.exists(path) else "") != new: backup_write(path, new); print(f"  hook -> {path}")
        return
    group = lambda t: {"hooks": [{"type": "command", "command": cmd, "timeout": t}]}
    path, events = {
        "codex": (f"{H}/.codex/hooks.json", {"UserPromptSubmit": group(5), "PostToolUse": group(5)}),
        "qwen": (f"{H}/.qwen/settings.json", {"UserPromptSubmit": group(5), "PostToolUse": group(5)}),
        "gemini": (f"{H}/.gemini/settings.json", {"BeforeAgent": group(5000), "AfterTool": {"matcher": "*", **group(5000)}}),   # milliseconds
        "cursor": (f"{H}/.cursor/hooks.json", {e: {"command": cmd, "timeout": 5} for e in ("sessionStart", "beforeSubmitPrompt", "postToolUse")}),
        "antigravity": (f"{H}/.gemini/config/hooks.json", None),
    }.get(client, (None, None))
    if not path: return
    d = load_json(path); before = json.dumps(d)
    if client == "antigravity":
        d["orchestrator-nudge"] = {"PreInvocation": [{"type": "command", "command": cmd, "timeout": 5}], "PostToolUse": [{"matcher": "*", **group(5)}]}
    else:
        if client == "cursor": d.setdefault("version", 1)
        for event, entry in events.items():
            have = d.setdefault("hooks", {}).setdefault(event, [])
            have[:] = [h for h in have if "orchestrator-hook/nudge.py" not in json.dumps(h)] + [entry]
    if json.dumps(d) != before: backup_write(path, json.dumps(d, indent=2, ensure_ascii=False) + "\n"); print(f"  hook -> {path}")

done = []
for name, fn in CLIENTS.items():
    if ONLY and name not in ONLY: continue
    try:
        if fn(): done.append(name); print(f"✔ {name}"); install_rule(name); install_hook(name)
        else: print(f"· {name}: not installed, skipped")
    except Exception as e: print(f"✗ {name}: {e}")
print(f"\nRegistered {', '.join(SERVERS)} in: {', '.join(done) or 'nothing'}. Restart those agents to load the tools.")
