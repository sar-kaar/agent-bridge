#!/usr/bin/python3 -ISB
"""Small starter for the two MCP servers. Every open agent session starts both, and most never use them, so this answers
initialize / tools/list from a saved copy (a few MB) and starts the real node server on the first tool call.
The orchestrator server is stopped again after IDLE seconds without calls (its tasks run detached and live on disk).
The browser server is not: it remembers tabs, terminals and routes. usage: lazy.py NODE [--orchestrator]"""
import json, os, select, signal, sys, time, zlib
ROOT = os.path.dirname(os.path.abspath(__file__)); CMD = [sys.argv[1], os.path.join(ROOT, "mcp.mjs"), *sys.argv[2:]]
ORCH = "--orchestrator" in sys.argv; IDLE = float(os.environ.get("AGENT_BRIDGE_IDLE_S") or 600)
FLAG = b"AGENT_BRIDGE_NO_ORCHESTRATOR=1"

def nested():                                        # a worker sees fewer tools: no shortcut there
    pid = os.getpid()
    for _ in range(16):
        try:
            if FLAG in open(f"/proc/{pid}/environ", "rb").read().split(b"\0"): return True
        except OSError: pass
        try: pid = int(next(l for l in open(f"/proc/{pid}/status") if l.startswith("PPid:")).split()[1])
        except (OSError, StopIteration): return False
        if pid <= 1: return False
    return False

def start():
    ir, iw = os.pipe(); r, w = os.pipe()             # not inheritable; dup2 makes the child's copies so
    pid = os.posix_spawn(CMD[0], CMD, os.environ, file_actions=[(os.POSIX_SPAWN_DUP2, ir, 0), (os.POSIX_SPAWN_DUP2, w, 1)])
    os.close(ir); os.close(w); return [pid, iw, r]
def put(fd, data):
    while data: data = data[os.write(fd, data):]
def reap(c, kill=False):
    for fd in c[1:]:
        try: os.close(fd)
        except OSError: pass
    if kill:
        try: os.kill(c[0], signal.SIGTERM)
        except OSError: pass
    try: os.waitpid(c[0], 0)
    except OSError: pass

def saved():
    """The server's own answers, kept until its code or the settings that shape the tool list change."""
    src = [os.path.join(ROOT, "mcp.mjs")] + [os.path.join(ROOT, f) for f in os.listdir(ROOT) if f.endswith(".md")] + [os.path.join(ROOT, "lib", f) for f in os.listdir(os.path.join(ROOT, "lib"))]
    key = repr([(f, os.stat(f).st_mtime_ns) for f in sorted(src)] + sorted((k, v) for k, v in os.environ.items() if k.startswith("AGENT_BRIDGE_") or k in ("PATH", "XDG_CURRENT_DESKTOP", "DISPLAY", "WAYLAND_DISPLAY")) + CMD).encode()
    d = os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"), "agent-bridge")
    f = os.path.join(d, f"tools-{'orchestrator' if ORCH else 'bridge'}-{zlib.crc32(key):08x}{zlib.adler32(key):08x}.json")
    try:
        if time.time() - os.stat(f).st_mtime < 86400: return json.load(open(f))
    except (OSError, ValueError): pass
    c = start(); ask = [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}]
    put(c[1], "".join(json.dumps(a) + "\n" for a in ask).encode()); got = {}; buf = b""
    while len(got) < 2:
        if not select.select([c[2]], [], [], 20)[0]: break
        x = os.read(c[2], 1 << 16)
        if not x: break
        buf += x
        while b"\n" in buf:
            l, buf = buf.split(b"\n", 1); m = json.loads(l); got[m["id"]] = m.get("result")
    reap(c, True)
    if not (got.get(1) and got.get(2)): return None
    res = {"init": got[1], "list": got[2]}
    try:
        os.makedirs(d, mode=0o700, exist_ok=True)
        for o in os.listdir(d):
            p = os.path.join(d, o)
            if o.startswith("tools-") and time.time() - os.stat(p).st_mtime > 7 * 86400: os.unlink(p)
        t = f"{f}.{os.getpid()}"; open(t, "w").write(json.dumps(res)); os.replace(t, f)
    except OSError: pass
    return res

def busy(pid):                                       # the server still has a program of its own running
    try: return bool(open(f"/proc/{pid}/task/{pid}/children").read().strip())
    except OSError: return False

def main():
    if nested(): os.execv(CMD[0], CMD)
    info = saved()
    if not info: os.execv(CMD[0], CMD)
    signal.signal(signal.SIGPIPE, signal.SIG_DFL); reply = lambda i, r: put(1, (json.dumps({"jsonrpc": "2.0", "id": i, "result": r}) + "\n").encode())
    child = None; hello = None; pending = {}; ibuf = b""; obuf = b""; last = time.time(); eof = False
    while True:
        fds = ([] if eof else [0]) + ([child[2]] if child else [])
        if not fds: return
        ready = select.select(fds, [], [], max(1, min(60, IDLE / 2)) if child and ORCH else None)[0]
        if child and child[2] in ready:
            x = os.read(child[2], 1 << 16); last = time.time(); obuf += x
            while b"\n" in obuf:
                l, obuf = obuf.split(b"\n", 1)
                try: i = json.loads(l).get("id")
                except ValueError: continue
                if i == "lazy-init": continue
                pending.pop(json.dumps(i), None); put(1, l + b"\n")
            if not x:                                # it died: answer what was open, the next call starts a new one
                reap(child); child = None; obuf = b""
                for i in list(pending.values()): reply(i, {"isError": True, "content": [{"type": "text", "text": "the server stopped during this call; check whether it took effect, then try again"}]})
                pending.clear()
        if not eof and 0 in ready:
            x = os.read(0, 1 << 16)
            if not x:
                eof = True
                if child: os.close(child[1]); child[1] = -1
            ibuf += x
            while b"\n" in ibuf:
                l, ibuf = ibuf.split(b"\n", 1)
                try: m = json.loads(l)
                except ValueError: continue
                if not isinstance(m, dict) or m.get("id") is None: continue      # the server ignores notifications
                w = m.get("method")
                if w == "initialize": hello = m; reply(m["id"], {**info["init"], "protocolVersion": (m.get("params") or {}).get("protocolVersion") or info["init"]["protocolVersion"]})
                elif w == "tools/list": reply(m["id"], info["list"])
                elif w == "ping": reply(m["id"], {})
                elif w != "tools/call": put(1, (json.dumps({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32601, "message": f"method not found: {w}"}}) + "\n").encode())
                else:
                    if not child:
                        child = start(); put(child[1], (json.dumps({**(hello or {"jsonrpc": "2.0", "method": "initialize", "params": {}}), "id": "lazy-init"}) + "\n").encode())
                    pending[json.dumps(m["id"])] = m["id"]; last = time.time()
                    signal.signal(signal.SIGPIPE, signal.SIG_IGN)
                    try: put(child[1], l + b"\n")
                    except BrokenPipeError: pass     # noticed above as end of output
                    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
        if child and ORCH and not pending and not eof and time.time() - last > IDLE and not busy(child[0]): reap(child, True); child = None; obuf = b""
main()
