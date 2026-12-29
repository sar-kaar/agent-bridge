# Dialogs must never hang a call, and the activity log must survive a browser restart without holding any content.
# usage: python3 tests/test_firefox_dialogs.py [firefox-binary]   (builds its own copy of extension-firefox/, headless, throwaway profile)
import json, select, signal, subprocess, os, time, tempfile, http.server, threading, functools, shutil, sys, re, glob
S=os.path.dirname(os.path.abspath(__file__)); R=os.path.dirname(S)
FF=sys.argv[1] if len(sys.argv)>1 else "firefox-esr"
srv=http.server.ThreadingHTTPServer(("127.0.0.1",18999),functools.partial(http.server.SimpleHTTPRequestHandler,directory=S+"/site"))
srv.RequestHandlerClass.log_message=lambda *a:None
threading.Thread(target=srv.serve_forever,daemon=True).start()
prof=tempfile.mkdtemp(prefix="agent-bridge-fftest-"); os.makedirs(prof+"/extensions")
subprocess.run(["zip","-qr","-X",prof+"/extensions/agent-bridge@localhost.xpi","."],cwd=R+"/extension-firefox",check=True)
open(prof+"/user.js","w").write('\n'.join(f'user_pref("{k}", {json.dumps(v)});' for k,v in {
 "xpinstall.signatures.required":False,"extensions.autoDisableScopes":0,"extensions.enabledScopes":15,"browser.shell.checkDefaultBrowser":False,
 "datareporting.policy.dataSubmissionEnabled":False,"toolkit.telemetry.enabled":False,"browser.aboutwelcome.enabled":False,
 "app.update.enabled":False,"extensions.update.enabled":False,"extensions.webextensions.ExtensionStorageIDB.enabled":False}.items()))
status=lambda: [l for l in subprocess.run(["node",R+"/mcp.mjs","status"],capture_output=True,text=True).stdout.splitlines() if l.strip()]
before={l.split()[0] for l in status()}
signal.signal(signal.SIGTERM,lambda *a:sys.exit(143)); LIMIT=20   # seconds before a call counts as hung
ff=mcp=None; res=[]; n=[0]
def start():
    global ff, mcp
    ff=subprocess.Popen([FF,"--headless","--no-remote","--profile",prof,"about:blank"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    for _ in range(60):
        time.sleep(1); new=[l for l in status() if l.split()[0] not in before]   # never the user's own browser
        if new: bid=new[0].split()[0]; break
    else: raise SystemExit("FAIL: extension never connected")
    mcp=subprocess.Popen(["node",R+"/mcp.mjs"],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,bufsize=1,env={**os.environ,"AGENT_BRIDGE_BROWSER":bid})
    rpc("initialize",{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}})
def stop():
    if mcp: mcp.kill(); mcp.wait()
    if ff:
        ff.terminate()
        try: ff.wait(15)
        except subprocess.TimeoutExpired: ff.kill(); ff.wait()
def rpc(m,p):
    n[0]+=1; mcp.stdin.write(json.dumps({"jsonrpc":"2.0","id":n[0],"method":m,"params":p})+"\n"); mcp.stdin.flush()
    end=time.time()+LIMIT
    while select.select([mcp.stdout],[],[],max(0,end-time.time()))[0]:
        r=json.loads(mcp.stdout.readline())
        if r.get("id")==n[0]: return r   # late answers of calls that hung are skipped
    return {"result":{"isError":True,"content":[{"text":"HUNG"}]}}
def tool(t,**a):
    t0=time.time(); r=rpc("tools/call",{"name":t,"arguments":a})["result"]; x=r["content"][0].get("text",""); s=time.time()-t0
    print(f"     {t:14} {s:5.1f}s {'ERR ' if r.get('isError') else ''}{x[:230]}".replace("\n"," | "),flush=True); return x,s
def check(name,ok): res.append(bool(ok)); print(("PASS " if ok else "FAIL ")+name,flush=True)
U="http://127.0.0.1:18999/full.html"
try:
    start()
    new=lambda: json.loads(tool("tab_new",url=U,newTab=True)[0].split("\n\n--- page")[0])["tabId"]
    t=new()
    x,s=tool("click",tabId=t,label="Danger"); check("default: click on a confirm() button returns",s<12)
    check("default: the reply names the dialog and its answer","Delete everything" in x and "Cancel" in x)
    x,_=tool("get_text",tabId=t,selector="#dres"); check("default: the page got Cancel","confirm=false" in x)
    tool("dialog_policy",tabId=t,mode="accept"); x,s=tool("click",tabId=t,label="Danger"); check("accept: click reports the dialog","Delete everything" in x and s<12)
    x,_=tool("get_text",tabId=t,selector="#dres"); check("accept: the page got OK","confirm=true" in x)
    t=new(); tool("dialog_policy",tabId=t,mode="manual")
    x,s=tool("click",tabId=t,label="Danger"); check("manual: click returns while the real dialog is open",s<LIMIT and "dialog" in x)
    x,s=tool("page_info",tabId=t); check("manual: the next call does not hang either",s<LIMIT)
    x,s=tool("tab_close",tabId=t); check("manual: the tab can still be closed",s<LIMIT and "closed" in x)
    t=new(); tool("dialog_policy",tabId=t,mode="manual")
    x,s=tool("evaluate",tabId=t,expression="new Promise(r=>setTimeout(()=>r('slow-ok'),7000))"); check("manual: slow async code is not mistaken for a dialog","slow-ok" in x and "dialog" not in x)
    x,s=tool("evaluate",tabId=t,expression="new Promise(r=>setTimeout(()=>{alert('async');r(1)},1500))"); check("manual: a dialog opened later by async code does not hang",s<15 and "dialog" in x)
    tool("tab_close",tabId=t)
    # a dialog the page opens by itself, outside any action, is left to the user but must not hang the agent
    t=new(); tool("evaluate",tabId=t,expression="void setTimeout(()=>alert('late'),1500)"); time.sleep(3)
    x,s=tool("page_info",tabId=t); check("late alert: the next call returns",s<LIMIT)
    tool("tab_close",tabId=t)
    x,_=tool("evaluate",tabId=(t:=new()),expression="confirm('direct?')"); check("evaluate: a dialog is answered and named","false" in x and "direct?" in x)
    x,_=tool("evaluate",tabId=t,expression="/native code/.test(Function.prototype.toString.call(confirm)) && !confirm.name.startsWith('bound')"); y,_=tool("click",tabId=t,label="Danger"); check("default: still answered on the next action","Delete everything" in y)
    # alert() while the page loads: either our hook was in time (page readable) or the reply says a dialog is open. Never a long wait.
    A=U.replace("full","alert"); told=lambda x: "dialog" in x or "after" in x
    x,s=tool("navigate",tabId=t,url=A); check("alert while loading: navigate returns quickly and says so",s<10 and told(x))
    x,s=tool("get_text",tabId=t); check("alert while loading: so does the next call",s<10 and told(x)); tool("tab_close",tabId=t)
    x,s=tool("tab_new",url=A,newTab=True); check("alert while loading: tab_new too",s<10 and told(x))
    t=new(); tool("type",tabId=t,label="Full name",text="s3cret-typed-text"); time.sleep(2)
    stop(); start(); time.sleep(1)
    f=glob.glob(prof+"/browser-extension-data/*/storage.js"); raw=open(f[0]).read() if f else "{}"; log=json.loads(raw).get("activity",[])
    check("log: kept after a restart",any(r.get("op")=="type" for r in log))
    check("log: no typed text, URL or dialog text",bool(log) and not re.search("s3cret|127\\.0\\.0\\.1|Delete everything",json.dumps(log)))
finally:
    stop(); shutil.rmtree(prof,ignore_errors=True)
print(f"\n{sum(res)}/{len(res)} passed"); sys.exit(not all(res))
