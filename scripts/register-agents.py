#!/usr/bin/python3 -I
"""Register the Agent Bridge MCP server (and optionally the agent-browser servers) in every
AI agent installed on this machine. Safe to re-run: existing entries are updated, every changed
file is backed up as <file>.bak.<timestamp>.

usage: register-agents.py [--with-browser] [--with-tor] [--dry-run] [--only claude,cursor,...]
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

SERVERS = {"agent-bridge": [NODE, f"{ROOT}/mcp.mjs"]}
if "--with-browser" in args:
    SERVERS["playwright"] = [f"{ROOT}/agent-browser/agent-browser-mcp", "playwright"]
    SERVERS["chrome-devtools"] = [f"{ROOT}/agent-browser/agent-browser-mcp", "devtools"]
if "--with-tor" in args:
    SERVERS["playwright-tor"] = [f"{ROOT}/agent-browser/agent-browser-mcp", "playwright-tor"]
    SERVERS["chrome-devtools-tor"] = [f"{ROOT}/agent-browser/agent-browser-mcp", "devtools-tor"]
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
    for name, cmd in SERVERS.items(): d[key][name] = entry(client, name, cmd)
    backup_write(path, json.dumps(d, indent=2) + "\n"); return True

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
        txt = pat.sub(block, txt) if pat.search(txt) else txt.rstrip() + "\n\n" + block
    backup_write(path, txt); return True
CLIENTS["codex"] = codex

def claude_code():
    if not shutil.which("claude"): return False
    for name, cmd in SERVERS.items():
        if DRY: print(f"  (dry-run) claude mcp add -s user {name} -- {' '.join(cmd)}"); continue
        subprocess.run(["claude", "mcp", "remove", "-s", "user", name], capture_output=True)
        subprocess.run(["claude", "mcp", "add", "-s", "user", name, "--", *cmd], check=True, capture_output=True)
    return True
CLIENTS["claude"] = claude_code

done = []
for name, fn in CLIENTS.items():
    if ONLY and name not in ONLY: continue
    try:
        if fn(): done.append(name); print(f"✔ {name}")
        else: print(f"· {name}: not installed, skipped")
    except Exception as e: print(f"✗ {name}: {e}")
print(f"\nRegistered {', '.join(SERVERS)} in: {', '.join(done) or 'nothing'}. Restart those agents to load the tools.")
