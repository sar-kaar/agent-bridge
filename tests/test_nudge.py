#!/usr/bin/env python3
"""The delegate reminder: once per request, reset by the next one, silent after delegating and inside workers."""
import json, os, subprocess, sys, tempfile
R = os.path.dirname(os.path.dirname(os.path.abspath(__file__))); H = f"{R}/integrations/orchestrator-hook"; bad = 0
env = {k: v for k, v in os.environ.items() if k != "AGENT_BRIDGE_NO_ORCHESTRATOR"}; env["AGENT_BRIDGE_STATE_DIR"] = tempfile.mkdtemp()
def ok(n, c):
    global bad; bad += not c; print("PASS" if c else "FAIL", n)
def hook(c, d, **e):
    p = subprocess.run([f"{H}/nudge.py", c], input=json.dumps(d), text=True, capture_output=True, env={**env, **e}); return json.loads(p.stdout)
for c, start, after in (("codex", "UserPromptSubmit", "PostToolUse"), ("qwen", "UserPromptSubmit", "PostToolUse"), ("gemini", "BeforeAgent", "AfterTool"), ("cursor", "beforeSubmitPrompt", "postToolUse")):
    key = "conversation_id" if c == "cursor" else "session_id"
    call = lambda ev, tool="Bash", s="s1", **e: hook(c, {key: s, "hook_event_name": ev, "tool_name": tool, "tool_input": {"command": "delegate"}}, **e)
    call(start); got = [call(after) for _ in range(14)]; ok(f"{c}: reminded exactly once, at call 12", [i for i, g in enumerate(got) if g] == [11] and "delegate" in json.dumps(got[11]))
    call(start); call(after, "mcp__orchestrator__delegate"); ok(f"{c}: silent after delegating", not any(call(after) for _ in range(14)))
    ok(f"{c}: silent in a worker", not any(call(after, s="w", AGENT_BRIDGE_NO_ORCHESTRATOR="1") for _ in range(14)))
ag = lambda ev, **k: hook("antigravity", {"conversationId": "a", "hookEventName": ev, **k})
def turn(first=None):
    ag("PreInvocation", invocationNum=0); out = []
    if first: ag("PostToolUse", toolCall=first)
    for i in range(1, 15): ag("PostToolUse", toolCall={"name": "run_command", "args": {"CommandLine": "ls"}}); out.append(ag("PreInvocation", invocationNum=i))
    return [i for i, o in enumerate(out) if o.get("injectSteps")]
ok("antigravity: reminded exactly once, next turn again", turn() == [11] and turn() == [11])
ok("antigravity: silent after delegating", turn({"name": "call_mcp_tool", "args": {"ServerName": "orchestrator", "ToolName": "delegate"}}) == [])
ok("cursor: new session gets the rule", "Orchestrator first" in hook("cursor", {"hook_event_name": "sessionStart"}).get("additional_context", ""))
ok("broken input is harmless", subprocess.run([f"{H}/nudge.py", "codex"], input="x", text=True, capture_output=True, env=env).stdout.strip() == "{}")
js = """const {OrchestratorNudge:N}=await import(process.argv[1]);const p=await N();const T=async(t)=>{const o={output:'x'};await p['tool.execute.after']({tool:t,sessionID:'s'},o);return o.output!=='x'};
await p['chat.message']({sessionID:'s'});const a=[];for(let i=0;i<14;i++)a.push(await T('bash'));await p['chat.message']({sessionID:'s'});await T('orchestrator_delegate');let b=false;for(let i=0;i<14;i++)b=b||await T('bash');console.log(a.indexOf(true),a.filter(Boolean).length,b)"""
import shutil; m = os.path.join(tempfile.mkdtemp(), "n.mjs"); shutil.copy(f"{H}/orchestrator-nudge.js", m)
ok("opencode/kilo plugin", subprocess.run(["node", "--input-type=module", "-e", js, m], text=True, capture_output=True, env=env).stdout.strip() == "11 1 false")
sys.exit(bool(bad))
