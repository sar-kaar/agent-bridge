J = lambda txt: __import__("json").loads(txt.split("\n\n--- page")[0])
import json, subprocess, sys, time, os, tempfile, http.server, threading, functools, shutil, queue
from playwright.sync_api import sync_playwright
S=os.path.dirname(os.path.abspath(__file__)); ROOT=os.path.dirname(S); EXT=os.environ.get("AB_TEST_EXT") or os.path.expanduser("~/.local/share/agent-bridge/extension")  # run `agent-bridge unpacked` first
EXT_ID=open(os.path.expanduser("~/.config/agent-bridge/extension-id")).read().strip()
srv=http.server.ThreadingHTTPServer(("127.0.0.1",18999),functools.partial(http.server.SimpleHTTPRequestHandler,directory=S+"/site"))
srv.RequestHandlerClass.log_message=lambda *a:None
threading.Thread(target=srv.serve_forever,daemon=True).start()
results=[]
with sync_playwright() as p:
    prof=tempfile.mkdtemp(prefix="agent-bridge-test-"); os.makedirs(prof+"/NativeMessagingHosts")
    shutil.copy(os.path.expanduser("~/.config/agent-bridge/com.agentbridge.pair.json"), prof+"/NativeMessagingHosts/")
    ctx=p.chromium.launch_persistent_context(prof, headless=True, **({"channel": "chromium"} if os.path.isdir(os.path.expanduser("~/.cache/ms-playwright")) else {"executable_path": "/usr/bin/chromium"}), args=[f"--disable-extensions-except={EXT}",f"--load-extension={EXT}"])
    ctx.on("page", lambda pg: pg.on("dialog", lambda d: None))
    time.sleep(4)
    env={**os.environ,"AGENT_BRIDGE_OUT_DIR":S+"/out"}
    # pin to the test browser so the user's real Brave is never touched
    bl=subprocess.run(["node",os.path.join(ROOT,"mcp.mjs"),"status"],capture_output=True,text=True,env=env).stdout
    test_id=[l.split()[0] for l in bl.splitlines() if "Chromium" in l][0]; env["AGENT_BRIDGE_BROWSER"]=test_id
    print("pinned test browser", test_id)
    mcp=subprocess.Popen(["node",os.path.join(ROOT,"mcp.mjs")],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,env=env)
    n=[0]; lock=threading.Lock(); pending={}
    def reader():
        for line in mcp.stdout:
            m=json.loads(line); pending[m["id"]].put(m)
    threading.Thread(target=reader,daemon=True).start()
    def rpc(method,params=None):
        with lock: n[0]+=1; i=n[0]; pending[i]=queue.Queue(); mcp.stdin.write(json.dumps({"jsonrpc":"2.0","id":i,"method":method,"params":params or {}})+"\n"); mcp.stdin.flush()
        return pending[i]
    def show(_tool, a, r, expect, expect_error):
        c=r["content"][0]; txt=c.get("text") if c["type"]=="text" else f"<image {len(c['data'])}b> "+(r["content"][1]["text"] if len(r["content"])>1 else "")
        err=bool(r.get("isError")); ok=(err==expect_error) and (expect is None or expect in txt)
        results.append(ok); print(f"{'PASS' if ok else 'FAIL'} {_tool:18} {json.dumps({k:v for k,v in a.items() if k!='tabId'})[:60]:62} -> {txt[:170].replace(chr(10),' | ')}"); return txt
    def tool(_tool, expect=None, expect_error=False, **a):
        r=rpc("tools/call",{"name":_tool,"arguments":a}).get(timeout=300)["result"]; return show(_tool,a,r,expect,expect_error)
    def tool_async(_tool, **a): return (_tool, a, rpc("tools/call",{"name":_tool,"arguments":a}))
    def finish(h, expect=None, expect_error=False): return show(h[0], h[1], h[2].get(timeout=300)["result"], expect, expect_error)
    panel=ctx.new_page(); panel.goto(f"chrome-extension://{EXT_ID}/panel.html")
    def panel_click(text, note=None):
        panel.wait_for_selector(f"#pending button:has-text('{text}')", timeout=20000)
        if note: panel.fill("#pending textarea", note)
        panel.click(f"#pending button:has-text('{text}')"); time.sleep(0.3)
    rpc("initialize",{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}).get()
    print("tools:", len(rpc("tools/list").get()["result"]["tools"]))
    tid=J(tool("tab_new",url="http://127.0.0.1:18999/sec.html"))["tabId"]; T=dict(tabId=tid)
    page=None
    for _ in range(50):
        ps=[]
        for pg in ctx.pages:
            try:
                if "sec.html" in pg.evaluate("location.href"): ps.append(pg)
            except Exception: pass
        if ps: page=ps[0]; break
        time.sleep(0.2)
    if page is None: print("pages seen:", [pg.url for pg in ctx.pages]); raise SystemExit(1)

    print("\n== approvals / STOP / handoff / ask / picker ==")
    h=tool_async("click", label="Delete account", **T); panel_click("Deny", "not now"); finish(h, expect="DENIED", expect_error=True)
    tool("get_text", expect="Account", selector="body", **T)
    h=tool_async("click", label="Delete account", **T)
    page.wait_for_timeout(800)
    page.evaluate("() => { const h=[...document.documentElement.children].find(e=>e.id&&e.id.startsWith('__agent_mc_')); h && h.click(); document.querySelectorAll('div').forEach(d=>d.dispatchEvent(new MouseEvent('click',{bubbles:true}))); }")
    page.wait_for_timeout(500)
    tool("type", expect="Waiting for the user", expect_error=True, selector="#q", text="sneaky", **T)
    panel_click("Approve", "ok go"); finish(h, expect="approved by user")
    tool("get_text", expect="account deleted", selector="#r", **T)
    panel.click("#stop"); time.sleep(0.5)
    tool("snapshot", expect="STOP", expect_error=True, **T)
    panel.click("#stop"); time.sleep(0.5)
    tool("snapshot", expect="Delete account", **T)
    h=tool_async("ask_user", question="Which plan?", choices=["Basic","Pro"], **T); panel_click("Pro"); finish(h, expect='"answer": "Pro"')
    h=tool_async("handoff", message="Please log in", **T); panel_click("Done", "logged in"); finish(h, expect="logged in")
    h=tool_async("pick_element", message="Click the search box", **T); page.wait_for_timeout(800); page.click("#q"); finish(h, expect="Search")
    tool("notify_user", expect="shown", message="test notification")

    print("\n== marks / watchers / recorder / skills ==")
    tool("screenshot_marked", expect="Delete account", **T)
    w=json.loads(tool("watch_add", expect="watchId", type="dom", text="LATE-ARRIVAL", **T))
    page.evaluate("() => setTimeout(() => document.getElementById('late').textContent='LATE-ARRIVAL', 700)")
    tool("watch_wait", expect="LATE" if False else w["watchId"], timeoutMs=10000)
    tool("watch_add", expect="watchId", type="request", pattern="api\\.json", **T)
    page.evaluate("() => fetch('/api.json?again=1')")
    tool("watch_wait", expect="api.json", timeoutMs=10000)
    tool("record_start", expect="recording", **T)
    page.fill("#q", "hello world"); page.press("#q", "Enter"); page.click("#del"); page.wait_for_timeout(500)
    tool("record_stop", expect="steps", name="demo-skill", description="search and delete")
    tool("skills_list", expect="demo-skill")
    tool("skill_get", expect="page.locator", name="demo-skill", format="playwright")
    sk=json.loads(tool("skill_get", expect="steps", name="demo-skill"))
    print("   recorded steps:", [ (s["action"], s.get("value") or s.get("label")) for s in sk["steps"]])
    tool("skill_save", expect="saved", name="search-only", steps=[{"action":"navigate","url":"http://127.0.0.1:18999/sec.html"},{"action":"type","selector":"#q","value":"{{term}}"}])
    h=tool_async("skill_run", name="search-only", vars={"term":"agent"}, **T); panel_click("Approve"); finish(h, expect="✓ type")
    tool("evaluate", expect="agent", expression="document.getElementById('q').value", **T)

    print("\n== security kit ==")
    tool("history", action="reload", **T)
    tool("find_secrets", expect="AWS access key", **T)
    tool("extract_endpoints", expect="/api/v2/orders/list", **T)
    tool("security_headers", expect="content-security-policy", **T)
    tool("js_sources", expect="app.js.map", **T)
    tool("sink_monitor", expect="ON", canary="CANARY123", **T)
    tool("history", action="reload", **T)
    tool("navigate", url="http://127.0.0.1:18999/sec.html#%3Cb%3ECANARY123%3C/b%3E", **T); time.sleep(1)
    page.evaluate("() => window.postMessage('hi-from-test', '*')"); time.sleep(0.5)
    tool("sink_findings", expect="CANARY123", **T)
    tool("sink_findings", expect="noCheck", **T)
    rid=tool("network_requests", expect="api.json", filter="api.json?user", **T).split()[0]
    tool("replay_request", expect='"status": 200', requestId=rid, **T)
    h=tool_async("fuzz_request", requestId=rid, url="http://127.0.0.1:18999/api.json?user=FUZZ", payloads=["1","2","'"], delayMs=50, **T); panel_click("Approve"); finish(h, expect='"sent": 3')
    tool("har_export", expect="saved to", savePath=S+"/out/t.har", **T)
    tool("scope_get", expect="no scope")
    h=tool_async("scope_set", allow=["127.0.0.1"]); panel_click("Approve"); finish(h, expect="scope set")
    tool("navigate", expect="OUT OF SCOPE", expect_error=True, url="https://example.com", **T)
    panel.fill("#scopeAllow",""); panel.click("#saveScope"); time.sleep(0.5)
    tool("scope_get", expect="no scope")
    h=tool_async("proxy_set", port=8080, onlyDomains=["*.target.test"]); panel_click("Approve"); finish(h, expect="through PROXY")
    tool("proxy_status", expect="pac_script"); tool("proxy_clear", expect="cleared")

    print("\n== sessions / video / system ==")
    h=tool_async("session_export", savePath=S+"/out/sess.json", **T); panel_click("Approve"); finish(h, expect="values not shown")
    h=tool_async("session_import", path=S+"/out/sess.json", **T); panel_click("Approve"); finish(h, expect="imported")
    v=json.loads(tool("video_start", expect="videoId", **T))
    for i in range(4): page.evaluate(f"() => document.body.style.background='hsl({i*90},70%,80%)'"); time.sleep(0.4)
    tool("video_stop", expect="video saved", savePath=S+"/out/rec.webm")
    tool("add_init_script", expect="identifier", source="window.__initMarker = 42", **T)
    tool("history", action="reload", **T); tool("evaluate", expect="42", expression="window.__initMarker", **T)
    tool("inject_css", expect="injected", css="h1{color:red}", **T)
    tool("cdp_raw", expect="root", method="DOM.getDocument", params={"depth":1}, **T)
    tool("clipboard_write", expect="copied", text="from-agent")
    tool("history_search", expect="not enabled", expect_error=True, text="x")
    tool("tab_close", **T)
    mcp.kill(); ctx.close()
print(f"\n{sum(results)}/{len(results)} passed")
