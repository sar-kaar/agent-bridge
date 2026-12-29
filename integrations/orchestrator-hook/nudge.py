#!/usr/bin/python3 -I
"""Reminds an agent to delegate, once per request, after LIMIT direct tool calls with nothing sent to the orchestrator.
usage: nudge.py codex|gemini|qwen|cursor|antigravity   (hook JSON on stdin, hook JSON on stdout; never blocks, never fails)
Claude Code has its own version in ~/.claude/hooks. Workers started by the orchestrator are left alone."""
import json, os, re, sys
LIMIT = 12
TEXT = (f"Orchestrator check: {LIMIT} direct tool calls in this request and nothing delegated. If a bulk, long or mechanical part is left "
        "(big text, many items, script, tests, docs, research, second opinion), send it now with the orchestrator MCP tool `delegate` "
        "(task + inputFile/items, or cwd + files + check) and carry on meanwhile. If nothing fits, or the data is private, just continue.")
RULE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "ORCHESTRATOR_RULE.md")

def step(client, d, folder):
    event = d.get("hook_event_name") or d.get("hookEventName") or ""
    if client == "cursor" and event == "sessionStart": return {"additional_context": open(RULE).read()}
    sid = re.sub(r"[^A-Za-z0-9-]", "", str(d.get("session_id") or d.get("conversation_id") or d.get("conversationId") or ""))[:64]
    if not sid: return {}
    f = os.path.join(folder, f"{client}-{sid}")
    def read():
        try: return int(open(f).read())
        except Exception: return 0
    def write(n):
        with open(f, "w") as h: h.write(str(n))
    if event in ("UserPromptSubmit", "BeforeAgent", "beforeSubmitPrompt"): write(0); return {}
    if event == "PreInvocation":                       # Antigravity: tools are counted below, the text can only be added here
        if d.get("invocationNum", 0) == 0: write(0); return {}
        if read() < LIMIT: return {}
        write(-1); return {"injectSteps": [{"systemMessage": {"systemMessage": TEXT}}]}
    if event not in ("PostToolUse", "AfterTool", "postToolUse"): return {}
    n = read()
    if n < 0: return {}                                # delegated or already reminded in this request
    call = d.get("toolCall") or {"name": d.get("tool_name"), "args": {k: v for k, v in (d.get("tool_input") or {}).items() if k in ("ServerName", "server", "server_name")} if isinstance(d.get("tool_input"), dict) else {}}
    args = call.get("args") if isinstance(call.get("args"), dict) else {}
    who = " ".join(str(x) for x in (call.get("name"), args.get("ServerName"), args.get("server"), args.get("server_name")))
    if "orchestrator" in who or re.search(r"\b(delegate|team_run)\b", who): write(-1); return {}
    n += 1
    if n < LIMIT or client == "antigravity": write(n); return {}
    write(-1)
    return {"additional_context": TEXT} if client == "cursor" else {"hookSpecificOutput": {"hookEventName": event, "additionalContext": TEXT}}

out = {}
try:
    d = json.load(sys.stdin)
    if not os.environ.get("AGENT_BRIDGE_NO_ORCHESTRATOR") and not d.get("agent_id"):
        folder = os.path.join(os.environ.get("AGENT_BRIDGE_STATE_DIR") or os.path.expanduser("~/.local/state/agent-bridge"), "nudge")
        os.makedirs(folder, mode=0o700, exist_ok=True)
        out = step(sys.argv[1], d, folder)
except Exception: out = {}
print(json.dumps(out))
