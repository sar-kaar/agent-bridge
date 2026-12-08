J = lambda txt: __import__("json").loads(txt.split("\n\n--- page")[0])
import json, subprocess, os, time, tempfile, http.server, threading, functools, shutil, sys
S=os.path.dirname(os.path.abspath(__file__)); R=os.path.dirname(S)  # usage: python3 tests/test_firefox.py [firefox-binary]; run `agent-bridge build-xpi` first
FF=sys.argv[1] if len(sys.argv)>1 else "firefox-esr"
srv=http.server.ThreadingHTTPServer(("127.0.0.1",18999),functools.partial(http.server.SimpleHTTPRequestHandler,directory=R+"/tests/site"))
srv.RequestHandlerClass.log_message=lambda *a:None
threading.Thread(target=srv.serve_forever,daemon=True).start()
prof=tempfile.mkdtemp(dir=S, prefix="ffprof"); os.makedirs(prof+"/extensions")
shutil.copy(R+"/dist/agent-bridge-firefox.xpi", prof+"/extensions/agent-bridge@localhost.xpi")
open(prof+"/user.js","w").write('\n'.join(f'user_pref("{k}", {json.dumps(v)});' for k,v in {
 "xpinstall.signatures.required":False,"extensions.autoDisableScopes":0,"extensions.enabledScopes":15,
 "browser.shell.checkDefaultBrowser":False,"datareporting.policy.dataSubmissionEnabled":False,"toolkit.telemetry.enabled":False,
 "browser.aboutwelcome.enabled":False,"app.update.enabled":False,"extensions.update.enabled":False,"dom.disable_open_during_load":False}.items()))
before={l.split()[0] for l in subprocess.run(["node",R+"/mcp.mjs","status"],capture_output=True,text=True).stdout.splitlines() if l.strip()}
env2={**os.environ,"TOR_SKIP_LAUNCH":"1","TOR_SOCKS_PORT":"9150"}
ff=subprocess.Popen([FF,"--headless","--no-remote","--profile",prof,"about:blank"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,env=env2)
bid=None
for _ in range(60):
    time.sleep(1)
    lines=subprocess.run(["node",R+"/mcp.mjs","status"],capture_output=True,text=True).stdout.splitlines()
    new=[l for l in lines if l.strip() and l.split()[0] not in before]
    if new: bid=new[0].split()[0]; print("connected:", new[0][:120]); break
if not bid: print("FAIL: extension never connected"); ff.kill(); sys.exit(1)
mcp=subprocess.Popen(["node",R+"/mcp.mjs"],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,env={**os.environ,"AGENT_BRIDGE_BROWSER":bid})
i=[0]; res=[]
def rpc(m,p):
    i[0]+=1; mcp.stdin.write(json.dumps({"jsonrpc":"2.0","id":i[0],"method":m,"params":p})+"\n"); mcp.stdin.flush(); return json.loads(mcp.stdout.readline())
def tool(n, expect=None, err=False, **a):
    r=rpc("tools/call",{"name":n,"arguments":a})["result"]; c=r["content"][0]
    t=c.get("text") if c["type"]=="text" else f"<image {len(c['data'])}b>"
    ok=bool(r.get("isError"))==err and (expect is None or expect in t); res.append(ok)
    print(("PASS " if ok else "FAIL ")+f"{n:16} {json.dumps(a)[:55]:57} -> {t[:150].replace(chr(10),' | ')}"); return t
rpc("initialize",{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}})
tool("browsers_list", expect="Firefox")
tid=J(tool("tab_new", expect="full.html", url="http://127.0.0.1:18999/full.html"))["tabId"]; T=dict(tabId=tid)
tool("snapshot", expect="[1]", **T)
tool("find", expect="button", role="button", **T)
tool("get_markdown", expect="URL:", **T)
tool("get_links", **T)
tool("page_info", expect="readyState", **T)
tool("type", expect="typed", label="Full name", text="hello firefox", **T)
tool("evaluate", expect="hello firefox", expression="document.activeElement.value", **T)
tool("evaluate", expect="2", expression="1+1", **T)
tool("press_key", expect="pressed", key="Tab", **T)
tool("scroll", expect="scrollY", dy=200, **T)
tool("screenshot", expect="<image", **T)
tool("screenshot_marked", expect="<image", **T)
tool("storage", action="set", key="k", value="v", **T); tool("storage", expect="v", action="get", key="k", **T)
tool("http_request", expect='"status": 200', url="/api.json", **T)
tool("cookies_get", **T)
tool("dialog_policy", expect="accepted", mode="accept", **T)
tool("evaluate", expression="confirm('sure?')", **T); tool("handle_dialog", expect="sure?", **T)
tool("navigate", expect="sec.html", url="http://127.0.0.1:18999/sec.html", **T)
tool("type", expect="typed", selector="#q", text="abc", **T)
tool("click", expect="clicked", selector="#q", **T)
tool("ask_user", expect="timed out", question="test?", timeoutMs=2500, **T)
tool("wait_for", expect="condition met", text="Account", **T)
tool("history", expect="full.html", action="back", **T)
tool("file_upload", err=True, expect="not available", selector="#x", files=["/etc/hostname"], **T)
tool("tabs_list", expect=str(tid))
tool("tab_close", expect="closed", **T)
print(f"\n{sum(res)}/{len(res)} passed")
mcp.kill(); ff.terminate(); ff.wait(10); shutil.rmtree(prof, ignore_errors=True)
