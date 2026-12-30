"""Shared test harness: headless Chromium with the unpacked extension, a local test site, and the MCP server
pinned to that test browser (the user's real browsers are never touched). Run `agent-bridge unpacked` first."""
import json, subprocess, time, os, tempfile, http.server, threading, functools, shutil, queue, contextlib
from playwright.sync_api import sync_playwright
S = os.path.dirname(os.path.abspath(__file__)); ROOT = os.path.dirname(S)
EXT = os.environ.get("AB_TEST_EXT") or os.path.expanduser("~/.local/share/agent-bridge/extension")
# Playwright's own Chromium lives in ~/.cache and may be gone; the system Chromium works as well
import glob
BROWSER = {"channel": "chromium"} if glob.glob(os.path.expanduser("~/.cache/ms-playwright/chromium-*/chrome-linux*/chrome")) and not shutil.which("chromium") else {"executable_path": shutil.which("chromium")}
J = lambda txt: json.loads(txt.split("\n\n--- page")[0])   # JSON part of an action result

@contextlib.contextmanager
def session(start_page, port=18999):
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(http.server.SimpleHTTPRequestHandler, directory=S + "/site"))
    srv.RequestHandlerClass.log_message = lambda *a: None
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    results = []
    with sync_playwright() as p:
        prof = tempfile.mkdtemp(prefix="agent-bridge-test-"); os.makedirs(prof + "/NativeMessagingHosts")
        shutil.copy(os.path.expanduser("~/.config/agent-bridge/com.agentbridge.pair.json"), prof + "/NativeMessagingHosts/")
        ctx = p.chromium.launch_persistent_context(prof, headless=True, **BROWSER, args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}"])
        global CTX; CTX = ctx   # for tests that need the extension itself
        [pg.on("dialog", lambda d: None) for pg in ctx.pages]; ctx.on("dialog", lambda d: None); ctx.on("page", lambda pg: pg.on("dialog", lambda d: None))   # leave dialogs to Agent Bridge (Playwright would auto-dismiss)
        try:
            env = {**os.environ, "AGENT_BRIDGE_OUT_DIR": S + "/out"}
            test_id = None
            for _ in range(40):
                st = subprocess.run(["node", os.path.join(ROOT, "mcp.mjs"), "status"], capture_output=True, text=True, env=env).stdout
                ids = [l.split()[0] for l in st.splitlines() if "Chromium" in l]
                if ids: test_id = ids[-1]; break
                time.sleep(0.5)
            assert test_id, "test browser did not connect"
            env["AGENT_BRIDGE_BROWSER"] = test_id
            mcp = subprocess.Popen(["node", os.path.join(ROOT, "mcp.mjs")], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env)
            n = [0]; lock = threading.Lock(); pending = {}
            def reader():
                for line in mcp.stdout:
                    m = json.loads(line); pending[m["id"]].put(m)
            threading.Thread(target=reader, daemon=True).start()
            def rpc(method, params=None):
                with lock:
                    n[0] += 1; i = n[0]; pending[i] = queue.Queue()
                    mcp.stdin.write(json.dumps({"jsonrpc": "2.0", "id": i, "method": method, "params": params or {}}) + "\n"); mcp.stdin.flush()
                return pending[i]
            def tool(_tool, expect=None, expect_error=False, **a):
                r = rpc("tools/call", {"name": _tool, "arguments": a}).get(timeout=300)["result"]
                c = r["content"][0]; txt = c.get("text") if c["type"] == "text" else "<image>"
                ok = (bool(r.get("isError")) == expect_error) and (expect is None or expect in txt)
                results.append(ok)
                print(f"{'PASS' if ok else 'FAIL'} {_tool:15} {json.dumps({k: v for k, v in a.items() if k != 'tabId'})[:58]:60} -> {txt[:150].replace(chr(10), ' | ')}")
                return txt
            rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}).get()
            tid = J(tool("tab_new", url=f"http://127.0.0.1:{port}/{start_page}"))["tabId"]
            page = next((pg for pg in ctx.pages if start_page in pg.url), None)
            yield tool, {"tabId": tid}, page, J
            mcp.kill()
        finally:
            ctx.close(); shutil.rmtree(prof, ignore_errors=True); srv.shutdown()
            print(f"\n{sum(results)}/{len(results)} passed")
