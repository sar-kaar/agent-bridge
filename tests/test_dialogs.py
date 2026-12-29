J = lambda txt: __import__("json").loads(txt.split("\n\n--- page")[0])
import sys, json, subprocess, time, os, tempfile, shutil, http.server, threading, functools
S=os.path.dirname(os.path.abspath(__file__)); ROOT=os.path.dirname(S); EXT=os.environ.get("AB_TEST_EXT") or os.path.expanduser("~/.local/share/agent-bridge/extension")  # run `agent-bridge unpacked` first
srv=http.server.ThreadingHTTPServer(("127.0.0.1",18999),functools.partial(http.server.SimpleHTTPRequestHandler,directory=S+"/site"))
srv.RequestHandlerClass.log_message=lambda *a:None
threading.Thread(target=srv.serve_forever,daemon=True).start()
prof=tempfile.mkdtemp(prefix="agent-bridge-test-"); os.makedirs(prof+"/NativeMessagingHosts")
shutil.copy(os.path.expanduser("~/.config/agent-bridge/com.agentbridge.pair.json"), prof+"/NativeMessagingHosts/")
br=subprocess.Popen(["chromium","--headless=new",f"--user-data-dir={prof}",f"--load-extension={EXT}",f"--disable-extensions-except={EXT}","--no-first-run","about:blank"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
time.sleep(6)
st=subprocess.run(["node",os.path.join(ROOT,"mcp.mjs"),"status"],capture_output=True,text=True).stdout
BID=[l.split()[0] for l in st.splitlines() if "Chromium" in l][-1]   # never the user's own browser
mcp=subprocess.Popen(["node",os.path.join(ROOT,"mcp.mjs")],env={**os.environ,"AGENT_BRIDGE_BROWSER":BID},stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
n=[0]
def rpc(m,p=None):
    n[0]+=1; mcp.stdin.write(json.dumps({"jsonrpc":"2.0","id":n[0],"method":m,"params":p or {}})+"\n"); mcp.stdin.flush(); return json.loads(mcp.stdout.readline())
def tool(t,**a):
    r=rpc("tools/call",{"name":t,"arguments":a})["result"]; print(f"{t:14} {'ERR ' if r.get('isError') else ''}{r['content'][0].get('text','')[:150]}".replace("\n"," | ")); return r['content'][0].get('text','')
rpc("initialize",{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}})
print(tool("browsers_list")[:120].replace("\n"," "))
tid=J(tool("tab_new",url="http://127.0.0.1:18999/full.html"))["tabId"]
tool("click",tabId=tid,label="Danger"); time.sleep(1)
tool("page_info",tabId=tid)
tool("snapshot",tabId=tid)
tool("handle_dialog",tabId=tid,accept=False)
tool("get_text",tabId=tid,selector="#dres")
tool("click",tabId=tid,label="Danger"); tool("handle_dialog",tabId=tid,accept=True); tool("get_text",tabId=tid,selector="#dres")
# the same in the visible tab: a real dialog that waits for handle_dialog
tool("tab_activate",tabId=tid); a=tool("click",tabId=tid,label="Danger"); b=tool("page_info",tabId=tid); c=tool("handle_dialog",tabId=tid,accept=True); d=tool("get_text",tabId=tid,selector="#dres")
good="confirm opened" in a and "pendingDialog" in b and "Delete everything" in b and "accepted confirm" in c and "confirm=true" in d
print("PASS" if good else "FAIL","visible tab: the dialog waits and handle_dialog answers it")
mcp.kill(); br.terminate(); sys.exit(not good)
