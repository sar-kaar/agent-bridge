#!/usr/bin/env python3
"""lazy.py: same answers as the real server, no node until the first call, restart after idle or a crash, small memory."""
import json, os, re, shutil, signal, subprocess, sys, tempfile, time
R = os.path.dirname(os.path.dirname(os.path.abspath(__file__))); NODE = shutil.which("node"); bad = 0
env = {**os.environ, "XDG_CACHE_HOME": tempfile.mkdtemp(), "AGENT_BRIDGE_STATE_DIR": tempfile.mkdtemp(), "AGENT_BRIDGE_IDLE_S": "2"}; env.pop("AGENT_BRIDGE_NO_ORCHESTRATOR", None)
def ok(n, c, x=""):
    global bad; bad += not c; print("PASS" if c else "FAIL", n, "" if c else x)
class C:
    def __init__(s, cmd, **e): s.p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env={**env, **e}); s.n = 0
    def send(s, m, p=None): s.n += 1; s.p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": s.n, "method": m, "params": p or {}}) + "\n"); s.p.stdin.flush(); return s.n
    def read(s): return json.loads(s.p.stdout.readline())
    def ask(s, m, p=None): i = s.send(m, p); r = s.read(); assert r["id"] == i, r; return r.get("result", r.get("error"))
    def kids(s): return open(f"/proc/{s.p.pid}/task/{s.p.pid}/children").read().split()
    def mb(s): return int(re.search(r"^Pss:\s+(\d+)", open(f"/proc/{s.p.pid}/smaps_rollup").read(), re.M)[1]) / 1024
I = {"protocolVersion": "2025-03-26", "clientInfo": {"name": "lazytest", "version": "1"}}
for role, tool in (([], "scope_get"), (["--orchestrator"], "limits_status")):
    n = role[0][2:] if role else "bridge"
    real, lazy = C([NODE, f"{R}/mcp.mjs", *role]), C([f"{R}/lazy.py", NODE, *role])
    ok(f"{n}: same initialize and tool list", real.ask("initialize", I) == lazy.ask("initialize", I) and real.ask("tools/list") == lazy.ask("tools/list"))
    ok(f"{n}: no server before the first call, {lazy.mb():.0f} MB instead of {real.mb():.0f}", not lazy.kids() and lazy.mb() < real.mb() / 2)
    a, b = (c.ask("tools/call", {"name": tool, "arguments": {}}) for c in (real, lazy)); ok(f"{n}: a call starts it and gives the same answer", a == b and len(lazy.kids()) == 1, (a, b))
    pid = lazy.kids()[0]; ids = {lazy.send("tools/call", {"name": tool}) for _ in range(5)}; ok(f"{n}: parallel calls all answered, one server", {lazy.read()["id"] for _ in ids} == ids and lazy.kids() == [pid])
    time.sleep(4.5); ok(f"{n}: idle -> {'stopped' if role else 'kept (it holds tabs and terminals)'}", bool(lazy.kids()) != bool(role))
    r = lazy.ask("tools/call", {"name": tool}); ok(f"{n}: works after idle", not r.get("isError"), r)
    os.kill(int(lazy.kids()[0]), signal.SIGKILL); time.sleep(0.4); r = lazy.ask("tools/call", {"name": tool}); ok(f"{n}: recovers from a crash", not r.get("isError"), r)
    k = lazy.kids()[0]; lazy.p.stdin.close(); lazy.p.wait(5); time.sleep(0.3); ok(f"{n}: nothing left behind", not os.path.exists(f"/proc/{k}")); real.p.stdin.close()
    w1, w2 = (C(c, AGENT_BRIDGE_NO_ORCHESTRATOR="1") for c in ([NODE, f"{R}/mcp.mjs", *role], [f"{R}/lazy.py", NODE, *role])); ok(f"{n}: a worker gets the worker's tool list", w1.ask("tools/list") == w2.ask("tools/list")); w1.p.stdin.close(); w2.p.stdin.close()
sys.exit(bool(bad))
