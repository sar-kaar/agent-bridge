#!/usr/bin/python3 -I
"""Per-install extension identity. Usage: keytool.py pubkey|id <pem>"""
import base64, hashlib, subprocess, sys
der = subprocess.run(["openssl", "pkey", "-in", sys.argv[2], "-pubout", "-outform", "DER"], capture_output=True, check=True).stdout
if sys.argv[1] == "pubkey": print(base64.b64encode(der).decode())
else: print("".join(chr(ord("a") + int(c, 16)) for c in hashlib.sha256(der).hexdigest()[:32]))
