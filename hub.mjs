// Agent Bridge hub: relays requests from local agents (MCP servers) to browser extensions.
// Listens on 127.0.0.1:18765 (or a systemd-activated socket). Exits after idle with no connections.
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { WebSocketServer } from 'ws';

const HOME = process.env.HOME;
const TOKEN = fs.readFileSync(process.env.AGENT_BRIDGE_TOKEN_FILE || `${HOME}/.config/agent-bridge/token`, 'utf8').trim();
const IDLE_MS = +(process.env.AGENT_BRIDGE_IDLE_MS || 600000);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const tokenOk = (t) => typeof t === 'string' && t.length === TOKEN.length &&
  crypto.timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN));

// Serves the packaged extension for browser policy installs/updates (read-only, two fixed files).
const DIST = new URL('./dist/', import.meta.url).pathname;
const STATIC = { '/crx/updates.xml': ['updates.xml', 'application/xml'], '/crx/agent-bridge.crx': ['agent-bridge.crx', 'application/x-chrome-extension'] };
const server = http.createServer((req, res) => {
  const f = req.method === 'GET' && STATIC[req.url.split('?')[0]];
  if (!f) { res.writeHead(404); res.end(); return; }
  fs.readFile(DIST + f[0], (err, data) => {
    if (err) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': f[1], 'Cache-Control': 'no-cache' }); res.end(data);
  });
});
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 * 1024 });
const browsers = new Map();   // browserId -> { ws, info }
const pending = new Map();    // hubId -> { ws, id, bws }
let seq = 0;

// which program is behind a connection: a temporary browser profile started by some tool shows up here by name
function whoIs(port) {
  try {
    const out = execFileSync('ss', ['-tnpH', 'state', 'established', `( sport = :${Number(port)} )`], { encoding: 'utf8', timeout: 2000 }); const pid = /pid=(\d+)/.exec(out)?.[1]; if (!pid) return '';
    const cmd = (p) => { try { return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').split(/\0| (?=--)/); } catch { return []; } }; const up = (p) => { try { return /^PPid:\s*(\d+)/m.exec(fs.readFileSync(`/proc/${p}/status`, 'utf8'))?.[1]; } catch { return null; } };
    let p = pid; while (cmd(p).some(a => a.startsWith('--type='))) p = up(p); const dir = cmd(p).find(a => a.startsWith('--user-data-dir=')); let q = up(p); while (q > 1 && /^(ba|da|z)?sh$/.test(path.basename(cmd(q)[0] || ''))) q = up(q);
    return `pid=${p} profile=${dir ? dir.slice(16) : 'default'} started-by=${path.basename(cmd(q)[0] || '?')}`;
  } catch { return ''; }
}
const send = (ws, obj) => { try { ws.send(JSON.stringify(obj)); } catch {} };

wss.on('connection', (ws, req) => {
  const origin = req.headers.origin || '';
  // Websites must never reach the hub: only extension origins or origin-less local processes.
  if (origin && !/^(chrome-extension|moz-extension):\/\//.test(origin)) { ws.close(4003, 'origin not allowed'); return; }
  let role = null, bid = null;
  const authTimer = setTimeout(() => { if (!role) ws.close(4001, 'auth timeout'); }, 5000);

  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!role) {
      if (m.type !== 'hello' || !tokenOk(m.token)) { log('rejected: bad token', origin || 'local'); ws.close(4001, 'bad token'); return; }
      clearTimeout(authTimer);
      if (m.role === 'extension') {
        if (!origin && m.via !== 'native-relay') { ws.close(4003, 'extension must have extension origin'); return; }   // relay = Firefox/Tor Browser via native messaging
        role = 'extension'; bid = String(m.browser?.id || crypto.randomUUID().slice(0, 8));
        const old = browsers.get(bid); if (old && old.ws !== ws) old.ws.close(4000, 'replaced');
        browsers.set(bid, { ws, info: { ...m.browser, id: bid, connectedAt: new Date().toISOString() } });
        log('browser connected', bid, m.browser?.name, m.browser?.version, whoIs(req.socket.remotePort));
      } else if (m.role === 'agent') {
        if (origin) { ws.close(4003, 'agents connect locally'); return; }
        role = 'agent';
      } else { ws.close(4002, 'bad role'); return; }
      send(ws, { type: 'welcome' });
      return;
    }

    if (role === 'extension') {
      if (m.type === 'pong') return;
      const p = pending.get(m.id); if (!p) return;
      pending.delete(m.id);
      send(p.ws, { id: p.id, result: m.result, error: m.error });
      return;
    }

    // agent request
    if (m.op === 'browsers') { send(ws, { id: m.id, result: [...browsers.values()].map(b => b.info) }); return; }
    let target;
    if (m.browserId) target = browsers.get(m.browserId);
    else if (browsers.size === 1) target = [...browsers.values()][0];
    if (!target) {
      const list = [...browsers.values()].map(b => `${b.info.id} (${b.info.name}${b.info.label ? ' ' + b.info.label : ''})`).join(', ');
      const error = m.browserId ? `browser ${m.browserId} not connected. Connected: ${list || 'none'}`
        : browsers.size === 0 ? 'No browser connected. Open a browser that has the Agent Bridge extension installed and paired (token set).'
        : `Several browsers connected: ${list}. Call browser_select with one id first.`;
      send(ws, { id: m.id, error }); return;
    }
    const hid = ++seq;
    pending.set(hid, { ws, id: m.id, bws: target.ws });
    send(target.ws, { id: hid, op: m.op, params: m.params || {} });
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    if (role === 'extension' && browsers.get(bid)?.ws === ws) {
      browsers.delete(bid); log('browser disconnected', bid);
      for (const [h, p] of pending) if (p.bws === ws) { pending.delete(h); send(p.ws, { id: p.id, error: 'browser disconnected' }); }
    }
    if (role === 'agent') for (const [h, p] of pending) if (p.ws === ws) pending.delete(h);
  });
  ws.on('error', () => {});
});

// keep MV3 service workers alive while connected
setInterval(() => { for (const b of browsers.values()) send(b.ws, { type: 'ping' }); }, 20000);

let idleSince = Date.now();
setInterval(() => {
  if (wss.clients.size > 0) idleSince = Date.now();
  else if (Date.now() - idleSince > IDLE_MS) { log('idle, exiting'); process.exit(0); }
}, 10000);

const fds = +(process.env.LISTEN_FDS || 0);
if (fds > 0 && +process.env.LISTEN_PID === process.pid) { server.listen({ fd: 3 }); log('hub listening on systemd socket'); }
else server.listen(18765, '127.0.0.1', () => log('hub listening on 127.0.0.1:18765'));
