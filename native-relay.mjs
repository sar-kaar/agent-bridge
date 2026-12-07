// Native-messaging relay for the Firefox / Tor Browser extension.
// The browser starts this program and talks to it over stdin/stdout (no network, so Tor Browser's
// "send even localhost through Tor" protection stays on). It connects to the hub on 127.0.0.1 and
// adds the token itself: the token never enters the browser.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

const HOME = os.userInfo().homedir;   // Tor Browser overrides $HOME; use the real one
const TOKEN = fs.readFileSync(path.join(HOME, '.config', 'agent-bridge', 'token'), 'utf8').trim();
const HUB = process.env.AGENT_BRIDGE_HUB || 'ws://127.0.0.1:18765/ext';
const host = (() => { try { return /tor-browser/i.test(fs.readlinkSync(`/proc/${process.ppid}/exe`)) ? 'Tor Browser' : 'Firefox'; } catch { return 'Firefox'; } })();

// ---- native messaging framing: 4-byte little-endian length + UTF-8 JSON ----
function toBrowser(obj) {
  const b = Buffer.from(JSON.stringify(obj)); const h = Buffer.alloc(4); h.writeUInt32LE(b.length, 0);
  process.stdout.write(Buffer.concat([h, b]));
}
let buf = Buffer.alloc(0);
process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  while (buf.length >= 4) {
    const n = buf.readUInt32LE(0); if (buf.length < 4 + n) break;
    const raw = buf.subarray(4, 4 + n).toString('utf8'); buf = buf.subarray(4 + n);
    let m; try { m = JSON.parse(raw); } catch { continue; }
    fromBrowser(m);
  }
});
process.stdin.on('end', () => process.exit(0));          // browser closed the port

let ws = null, backoff = 1000;
function fromBrowser(m) {
  if (m.type === 'hello') m = { ...m, token: TOKEN, via: 'native-relay', role: 'extension' };
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(m));
}
function connect() {
  ws = new WebSocket(HUB);
  ws.on('open', () => { backoff = 1000; toBrowser({ type: 'relay-open', host }); });
  ws.on('message', (d) => { let m; try { m = JSON.parse(d); } catch { return; } toBrowser(m); });
  ws.on('close', (code, reason) => { toBrowser({ type: 'relay-closed', code, reason: String(reason || '') }); ws = null; setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 15000); });
  ws.on('error', () => {});
}
connect();
