J = lambda txt: __import__("json").loads(txt.split("\n\n--- page")[0])
import json, subprocess, sys, time, os, tempfile, http.server, threading, functools, shutil
from playwright.sync_api import sync_playwright
S=os.path.dirname(os.path.abspath(__file__)); ROOT=os.path.dirname(S); EXT=os.environ.get("AB_TEST_EXT") or os.path.expanduser("~/.local/share/agent-bridge/extension")  # run `agent-bridge unpacked` first
srv=http.server.ThreadingHTTPServer(("127.0.0.1",18999),functools.partial(http.server.SimpleHTTPRequestHandler,directory=S+"/site"))
srv.RequestHandlerClass.log_message=lambda *a:None
threading.Thread(target=srv.serve_forever,daemon=True).start()
results=[]
with sync_playwright() as p:
    prof=tempfile.mkdtemp(prefix="agent-bridge-test-"); os.makedirs(prof+"/NativeMessagingHosts")
    shutil.copy(os.path.expanduser("~/.config/agent-bridge/com.agentbridge.pair.json"), prof+"/NativeMessagingHosts/")
    ctx=p.chromium.launch_persistent_context(prof, headless=True, **({"channel": "chromium"} if os.path.isdir(os.path.expanduser("~/.cache/ms-playwright")) else {"executable_path": "/usr/bin/chromium"}), accept_downloads=True, args=[f"--disable-extensions-except={EXT}",f"--load-extension={EXT}"])
    ctx.on("page", lambda pg: pg.on("dialog", lambda d: None))   # leave dialogs to Agent Bridge (Playwright would auto-dismiss)
    ctx.on("page", lambda pg: pg.on("dialog", lambda d: None))  # stop Playwright auto-dismissing dialogs
    time.sleep(4)
    env={**os.environ,"AGENT_BRIDGE_OUT_DIR":S+"/out"}
    test_id=None
    for _ in range(40):   # pin to the test browser so the user's real browsers are never touched
        st=subprocess.run(["node",os.path.join(ROOT,"mcp.mjs"),"status"],capture_output=True,text=True,env=env).stdout
        ids=[l.split()[0] for l in st.splitlines() if "Chromium" in l]
        if ids: test_id=ids[-1]; break
        time.sleep(0.5)
    assert test_id, "test browser did not connect"
    env["AGENT_BRIDGE_BROWSER"]=test_id
    mcp=subprocess.Popen(["node",os.path.join(ROOT,"mcp.mjs")],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,env=env)
    n=[0]
    def rpc(method,params=None):
        n[0]+=1; mcp.stdin.write(json.dumps({"jsonrpc":"2.0","id":n[0],"method":method,"params":params or {}})+"\n"); mcp.stdin.flush()
        return json.loads(mcp.stdout.readline())
    def tool(_tool, expect=None, expect_error=False, show=160, **a):
        r=rpc("tools/call",{"name":_tool,"arguments":a})["result"]; c=r["content"][0]
        txt=c.get("text") if c["type"]=="text" else f"<image {len(c['data'])} b64> "+(r["content"][1]["text"] if len(r["content"])>1 else "")
        err=bool(r.get("isError")); ok=(err==expect_error) and (expect is None or expect in txt)
        results.append(ok); print(f"{'PASS' if ok else 'FAIL'} {_tool:20} {json.dumps({k:v for k,v in a.items() if k!='tabId'})[:70]:72} -> {txt[:show].replace(chr(10),' | ')}")
        return txt
    rpc("initialize",{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}})
    print("tools:",len(rpc("tools/list")["result"]["tools"]))
    EXT_ID=open(os.path.expanduser("~/.config/agent-bridge/extension-id")).read().strip()
    _pn=ctx.new_page(); _pn.goto(f"chrome-extension://{EXT_ID}/panel.html"); _pn.select_option("#approvalMode","off"); time.sleep(0.5)
    tid=J(tool("tab_new",url="http://127.0.0.1:18999/full.html"))["tabId"]
    T=dict(tabId=tid)
    tool("snapshot", expect="Shadow button", show=60, **T)
    tool("find", expect="button", text="Save profile", **T)
    tool("type", expect="typed", label="Full name", text="Alice Tester", **T)
    tool("select_option", expect="Blue", selector="#color", value="Blue", **T)
    tool("set_checked", expect="checked", label="I agree", **T)
    tool("file_upload", expect="attached 2", selector="#file1", files=[S+"/upload-a.txt", S+"/upload-b.txt"], **T)
    tool("file_upload", expect="via file chooser", label="Upload avatar", files=[S+"/upload-a.txt"], **T)
    tool("file_upload", expect="refusing", expect_error=True, selector="#file1", files=["~/.config/agent-bridge/token"], **T)
    tool("file_upload", expect="not found", expect_error=True, selector="#file1", files=["/nope/x.txt"], **T)
    tool("get_text", expect="files:upload-a.txt:13,upload-b.txt:12", **T)
    tool("get_text", expect="avatar:upload-a.txt", selector="#up2", **T)
    tool("click", label="Save profile", **T)
    tool("get_text", expect="submitted:Alice Tester|Blue|true", selector="#res", **T)
    tool("tab_activate", **T)   # Chrome shows dialogs only in the active tab; in the background they are answered per dialog_policy
    tool("click", expect="confirm opened", label="Danger", **T)
    # Playwright closes dialogs itself here; page_info + handle_dialog on an open one are tested in test_dialogs.py
    tool("get_text", expect="confirm=false", selector="#dres", **T)
    tool("dialog_policy", expect="accept", mode="accept", **T)
    tool("click", expect="auto-accept", label="Danger", **T)
    tool("get_text", expect="confirm=true", selector="#dres", **T)
    tool("drag", expect="HTML5", **{"from":{"selector":"#src"},"to":{"selector":"#drop"}}, **T)
    tool("get_text", expect="dropped:payload", selector="#drop", **T)
    tool("click", label="Shadow button", **T)
    tool("evaluate", expect="shadow clicked", expression="document.querySelector('my-widget').shadowRoot.querySelector('button').textContent", **T)
    tool("evaluate", expect="Alice Tester", selector="#name", function="(el) => el.value", **T)
    tool("extract_tables", expect="Apple", **T)
    tool("get_links", expect="api.json", **T)
    tool("get_markdown", expect="# Everything test", **T)
    tool("get_html", expect="<table", selector="#t", **T)
    tool("element_info", expect="checkbox", selector="#agree", **T)
    tool("highlight", expect="highlighted", selector="#t", **T)
    tool("wait_for", expect="condition met", text="Late content", **T)
    tool("wait_for", expect="timed out", expect_error=True, text="never-there", timeoutMs=800, **T)
    frames=json.loads(tool("frames_list", expect="frame.html", **T)); fid=[f for f in frames if "frame.html" in f["url"]][0]["frameId"]
    tool("snapshot", expect="Frame button", frameId=fid, **T)
    tool("click", label="Frame button", frameId=fid, **T)
    tool("get_text", expect="frame clicked", frameId=fid, **T)
    tool("type", expect="typed", frameId=fid, selector="#fi", text="in frame", **T)
    tool("evaluate", expect="in frame", expression="document.getElementById('fr').contentDocument.getElementById('fi').value", **T)
    tool("press_key", expect="pressed", key="Control+a", **T)
    tool("scroll", expect="scrollY", to="bottom", **T)
    tool("hover", expect="hovering", selector="#t", **T)
    tool("storage", expect="seed", action="get", **T)
    tool("storage", expect="ok", action="set", key="k1", value="v1", **T)
    tool("history", expect="Full Test", action="reload", **T)
    tool("cookies_get", expect="visible", **T)
    tool("cookies_set", expect="set", name="agentc", value="42", **T)
    tool("cookies_get", expect="agentc", name="agentc", **T)
    tool("cookies_delete", expect="deleted", name="agentc", **T)
    tool("console_messages", **T)
    tool("http_request", expect='secret', url="/api.json", **T)
    rid=tool("network_requests", expect="api.json", filter="api.json", **T).split()[0]
    tool("network_request", expect="responseHeaders", requestId=rid, **T)
    tool("route_add", expect="route 1", urlPattern="*://127.0.0.1:18999/api.json", action="fulfill", body={"mock":True}, **T)
    tool("http_request", expect='mock', url="/api.json", **T)
    tool("route_remove", all=True, **T)
    tool("route_add", expect="route", urlPattern="*api.json*", action="modify_response", replace=[["from-api","REWRITTEN"]], **T)
    tool("http_request", expect="REWRITTEN", url="/api.json?x=1", **T)
    tool("route_add", expect="route", urlPattern="*block.me*", action="block", **T)
    tool("http_request", expect="Failed to fetch", expect_error=True, url="/block.me", **T)
    tool("route_list", expect="hits", **T)
    tool("route_remove", all=True, **T)
    tool("network_settings", expect="extra headers", extraHeaders={"X-Test":"1"}, cacheDisabled=True, **T)
    tool("emulate", expect="viewport 393x852", device="iphone-15", colorScheme="dark", **T)
    tool("evaluate", expect="393 true iPhone", expression="screen.width + ' ' + matchMedia('(prefers-color-scheme: dark)').matches + ' ' + (navigator.userAgent.includes('iPhone') ? 'iPhone' : 'no')", **T)
    tool("emulate_reset", expect="reset", **T)
    tool("performance_metrics", expect="Nodes", **T)
    tool("accessibility_tree", expect="button", show=80, **T)
    tool("screenshot", expect="image", **T)
    tool("screenshot", expect="saved to", selector="#t", savePath=S+"/out/el.png", **T)
    tool("save_pdf", expect="saved to", savePath=S+"/out/page.pdf", **T)
    tool("save_mhtml", expect="saved to", **T)
    tool("download", expect="complete", url="/api.json", filename="agent-test.json", **T)
    tool("downloads_list", expect="complete", **T)
    tool("windows_list", expect="windowId", **T)
    d=json.loads(tool("tab_duplicate", expect="Full Test", **T)); tool("tab_close", tabId=d["tabId"])
    tool("navigate", expect="Example", url="example.com", waitUntil="networkidle", **T)
    tool("click_xy", expect="clicked", x=10, y=10, **T)
    tool("mouse", expect="wheel", action="wheel", x=100, y=100, deltaY=200, **T)
    tool("wait", expect="waited", ms=100)
    tool("tab_close", expect="closed", **T)
    mcp.kill(); ctx.close()
print(f"\n{sum(results)}/{len(results)} passed")
