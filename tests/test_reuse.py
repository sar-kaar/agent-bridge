"""Agents reuse tabs and terminals instead of opening new ones; user tabs, busy tabs and half-filled forms are left alone."""
import os, tempfile, json, sys, time
os.environ["AGENT_BRIDGE_STATE_DIR"] = STATE = tempfile.mkdtemp(prefix="ab-reuse-"); os.environ["AGENT_BRIDGE_TERMINAL_SHOW"] = "0"
import harness; from harness import session, J
bad = 0
def ok(name, c, info=""):
    global bad; print("PASS" if c else "FAIL", name, "" if c else str(info)[:400]); bad += not c
U = "http://127.0.0.1:18999/"
def owner(tid=None, **kw):   # rewrite the registry: who owns a tab / how long it has been idle
    p = STATE + "/tabs.json"; d = json.load(open(p))
    for k in d:
        if tid is None or k.endswith(f"|{tid}"): d[k].update(kw)
    json.dump(d, open(p, "w"))
with session("index.html") as s:
    tool, tid = s[0], s[1]["tabId"]
    n = lambda: len(json.loads(tool("tabs_list"))["tabs"])
    base = n(); r = tool("tab_new", url=U + "index.html"); ok("same page: the open tab is used", J(r)["tabId"] == tid and "reused" in J(r) and n() == base, r)
    r = tool("tab_new", url=U + "full.html"); b = J(r)["tabId"]; ok("a tab used seconds ago is not taken (parallel sub-agents)", b != tid and n() == base + 1, r)
    r = tool("tab_new", url=U + "sec.html", newTab=True); c = J(r)["tabId"]; ok("newTab:true opens a second one", c not in (tid, b) and n() == base + 2, r)
    owner(host="127.0.0.1:18999", pid=999999999); r = tool("tab_new", url=U + "apply.html"); d = J(r); ok("a tab left by an ended agent is taken over", d["tabId"] in (tid, b, c) and "apply.html" in d["url"] and n() == base + 2, r)
    owner(host="127.0.0.1:18999", pid=1); r = tool("tab_new", url=U + "index.html?x=1"); e = J(r)["tabId"]; ok("a tab of a running agent is never taken", e not in (tid, b, c), r)
    owner(host="127.0.0.1:18999", pid=1); owner(e, pid=999999999)
    tool("evaluate", tabId=e, expression="(()=>{const i=document.createElement('input');document.body.append(i);i.value='half written'})()")
    r = tool("tab_new", url=U + "full.html?y=2"); f = J(r)["tabId"]; ok("a half-filled form is not lost", f != e, r)
    os.remove(STATE + "/tabs.json"); r = tool("tab_new", url=U + "sec.html?z=3"); ok("tabs no agent opened (the user's) are never taken", J(r)["tabId"] not in (tid, b, c, e, f), r)
    owner(host="127.0.0.1:18999", pid=999999999); k = n(); r = tool("tabs_cleanup", abandoned=True, keep=[tid]); ok("cleanup closes tabs of ended agents, keeps the chosen one", n() < k and "closed" in r, r)
    r1 = tool("terminal_open", expect="terminal", show=False); r2 = tool("terminal_open", expect="terminal", show=False); ok("a terminal used seconds ago is not shared", "opened terminal" in r1 and "opened terminal" in r2, r1 + r2)
    time.sleep(16); r3 = tool("terminal_open", expect="terminal", show=False, command="pwd", cwd="/tmp"); ok("an idle terminal is reused", "reusing idle terminal" in r3 and "/tmp" in r3, r3)
    for i in ("1", "2"): tool("terminal_close", expect="", id=i)
sys.exit(bad)
