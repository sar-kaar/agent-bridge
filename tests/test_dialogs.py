J = lambda txt: __import__("json").loads(txt.split("\n\n--- page")[0])
import json, subprocess, time, os, tempfile, shutil, http.server, threading, functools
S=os.path.dirname(os.path.abspath(__file__)); ROOT=os.path.dirname(S); EXT=os.path.expanduser("~/.local/share/agent-bridge/extension")  # run `agent-bridge unpacked` first
srv=http.server.ThreadingHTTPServer(("127.0.0.1",18999),functools.partial(http.server.SimpleHTTPRequestHandler,directory=S+"/site"))
srv.RequestHandlerClass.log_message=lambda *a:None
threading.Thread(target=srv.serve_forever,daemon=True).start()
prof=tempfile.mkdtemp(prefix="agent-bridge-test-"); os.makedirs(prof+"/NativeMessagingHosts")
shutil.copy(os.path.expanduser("~/.config/agent-bridge/com.agentbridge.pair.json"), prof+"/NativeMessagingHosts/")
br=subprocess.Popen(["chromium","--headless=new",f"--user-data-dir={prof}",f"--load-extension={EXT}",f"--disable-extensions-except={EXT}","--no-first-run","about:blank"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
time.sleep(6)
mcp=subprocess.Popen(["node",os.path.join(ROOT,"mcp.mjs")],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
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
mcp.kill(); br.terminate()
