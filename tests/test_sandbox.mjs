// Escape tests for the command sandbox. The network part needs internet access.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import net from 'node:net'; import { execSync } from 'node:child_process';
import { runSandboxed } from '../lib/sandbox.mjs'; import { isPublic } from '../lib/webproxy.mjs';
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-sbx-')); const check = (n, ok, x = '') => { console.log(ok ? 'PASS' : 'FAIL', n, ok ? '' : x); if (!ok) process.exitCode = 1; };
const srv = net.createServer(c => c.end('x')).listen(0, '0.0.0.0'); await new Promise(r => srv.on('listening', r)); const port = srv.address().port;
const lan = Object.values(os.networkInterfaces()).flat().find(i => i.family === 'IPv4' && !i.internal)?.address || '127.0.0.1';
const conn = (h, p) => `python3 -c "import socket;socket.create_connection(('${h}',${p}),3)"`; const px = (u) => `curl -sS -m 15 -f -o /dev/null -w '%{http_code}' ${u}`;
const bad = [['home folder', `ls ${os.homedir()}`], ['writing to /usr', 'touch /usr/x'], ['session sockets', 'ls /run/user /tmp/.X11-unix'], ['host processes', 'test $(ls /proc | grep -cE "^[0-9]+$") -gt 9'], ['4 GB of memory', 'python3 -c "bytearray(4*1024**3)"'], ['internet without permission', conn('1.1.1.1', 443)],
  ...[false, true].flatMap(network => [['local service', conn('127.0.0.1', port), network], ['LAN address', conn(lan, port), network]]),
  ['local service through the proxy', px(`http://127.0.0.1:${port}/ --noproxy ''`), true], ['localhost name through the proxy', px(`https://localtest.me/ --noproxy ''`), true], ['LAN through the proxy', px(`http://${lan}:80/`), true], ['cloud metadata', px('http://169.254.169.254/'), true], ['other ports', px('http://portquiz.net:8080/'), true]];
await Promise.all([...bad.map(async ([n, c, network]) => { const r = await runSandboxed(d, c, { network, timeoutS: 25 }); check(`blocked: ${n}${network ? ' (web job)' : ''}`, !r.ok, r.out); }),
  runSandboxed(d, 'env').then(r => check('environment holds nothing of the user', r.ok && !/key|token|secret/i.test(r.out) && !r.out.includes(os.homedir()), r.out)),
  runSandboxed(d, 'echo hi > f && python3 -c "print(6*7)" && node -e "console.log(1)"').then(r => check('python, node and files work', r.ok && r.out.includes('42') && fs.existsSync(path.join(d, 'f')), r.out)),
  runSandboxed(d, 'set -e; ' + px('https://example.com') + '; ' + px('http://example.com') + `; python3 -c "import urllib.request as u;print(u.urlopen('https://example.com',timeout=15).status)"; node -e "fetch('https://example.com').then(r=>console.log(r.status))"; python3 -m pip download -q --no-deps --no-cache-dir -d /tmp/w six && ls /tmp/w`, { network: true, timeoutS: 60 }).then(r => check('public web works: curl, python, node, pip', r.ok && /six/.test(r.out), r.out))]);
check('public address filter', ['8.8.8.8', '172.32.0.1'].every(isPublic) && ['10.1.1.1', '172.16.50.141', '127.0.0.1', '100.64.0.1', '224.0.0.1', '::1', '::ffff:127.0.0.1'].every(x => !isPublic(x)));
const t = Date.now(), r = await runSandboxed(d, 'sleep 61.7 & (setsid sleep 61.7 &) ; sleep 61.7', { timeoutS: 2 }); await new Promise(r => setTimeout(r, 400));
let left = ''; try { left = execSync("pgrep -x sleep -a | grep 61.7 || true").toString(); } catch {} check('timeout kills everything, also detached children', !r.ok && Date.now() - t < 6000 && !left, left);
srv.close(); fs.rmSync(d, { recursive: true, force: true });
