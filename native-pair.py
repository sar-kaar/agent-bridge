#!/usr/bin/python3 -I
# Native messaging host: hands the pairing token to the Agent Bridge extension (fixed ID only).
import json, os, struct, sys
def read():
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4: sys.exit(0)
    return json.loads(sys.stdin.buffer.read(struct.unpack("<I", raw)[0]))
def write(obj):
    b = json.dumps(obj).encode(); sys.stdout.buffer.write(struct.pack("<I", len(b)) + b); sys.stdout.buffer.flush()
msg = read()
if msg.get("get") == "token":
    try: write({"token": open(os.path.expanduser("~/.config/agent-bridge/token")).read().strip()})
    except Exception as e: write({"error": str(e)})
else: write({"error": "unsupported"})
