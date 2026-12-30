"""file_upload finds a file input hidden in shadow DOM."""
import sys
from harness import session, S
with session("index.html") as s:
    tool, tid = s[0], s[1]["tabId"]
    tool("evaluate", tabId=tid, expression="(()=>{const h=document.createElement('div');document.body.append(h);h.attachShadow({mode:'open'}).innerHTML='<input type=file>'})()")
    r = tool("file_upload", tabId=tid, selector="input[type=file]", files=[S + "/upload-a.txt"])
    ok = "attached 1" in r; print("PASS" if ok else "FAIL", r[:300])
sys.exit(not ok)
