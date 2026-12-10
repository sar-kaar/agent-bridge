// sec_scan: typed recipes for the common recon / scanning tools (ported from agentic-system's typed tool adapter).
// Every parameter must match its pattern, may not start with "-", and targets are checked against the active
// engagement's scope. argv is built element by element and run WITHOUT a shell, so parameters cannot inject commands.
// Output files go to the engagement's evidence/scans folder; the command and a summary are mirrored to the user's
// live window (~/.cache/agent-bridge/live.log, the same one the kilo/opencode plugin uses).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { activeEngagement, checkScope, logCommand } from './security.mjs';

const HOME = os.homedir();
const TARGET = /^[A-Za-z0-9._:\/\[\]-]{1,253}$/;
const SAFE = /^[A-Za-z0-9._:\/@,=+-]{1,256}$/;
const PORTS = /^(\d{1,5}([-,]\d{1,5})*)$/;
const N = (lo, hi) => ({ pattern: /^\d{1,6}$/, check: (v) => +v >= lo && +v <= hi, hint: `${lo}-${hi}` });
const WORDLIST = { pattern: /^[A-Za-z0-9._\/+-]{1,300}$/, kind: 'path', hint: 'path to a wordlist (SecLists)' };

// target kinds: host (host/IP), url, cidr, domain (a registrable domain for passive enum), file (local input)
const RECIPES = {
  nmap_top: { desc: 'nmap TCP scan of the top N ports with service versions', bin: 'nmap', params: { target: { kind: 'host', pattern: TARGET }, top: { ...N(1, 65535), default: '1000' } },
    argv: (p, o) => ['nmap', '-Pn', '-sV', '--top-ports', p.top, '-T3', '-oX', path.join(o, 'nmap.xml'), '-oN', path.join(o, 'nmap.txt'), p.target], parse: 'nmap' },
  nmap_ports: { desc: 'nmap service/version + default scripts on given ports', bin: 'nmap', params: { target: { kind: 'host', pattern: TARGET }, ports: { pattern: PORTS } },
    argv: (p, o) => ['nmap', '-Pn', '-sV', '-sC', '-p', p.ports, '-oX', path.join(o, 'nmap.xml'), '-oN', path.join(o, 'nmap.txt'), p.target], parse: 'nmap' },
  nmap_sweep: { desc: 'nmap host discovery (ping sweep) of a CIDR', bin: 'nmap', params: { target: { kind: 'cidr', pattern: TARGET } },
    argv: (p, o) => ['nmap', '-sn', '-oX', path.join(o, 'nmap.xml'), p.target], parse: 'nmap' },
  httpx_probe: { desc: 'httpx: live web servers, status, title, tech', bin: 'httpx', params: { target: { kind: 'host', pattern: TARGET } },
    argv: (p, o) => ['httpx', '-u', p.target, '-silent', '-json', '-title', '-status-code', '-tech-detect', '-follow-redirects', '-o', path.join(o, 'httpx.jsonl')], parse: 'jsonl' },
  subfinder: { desc: 'subfinder passive subdomain enumeration (no traffic to the target)', bin: 'subfinder', params: { target: { kind: 'domain', pattern: TARGET } },
    argv: (p, o) => ['subfinder', '-d', p.target, '-silent', '-all', '-o', path.join(o, 'subdomains.txt')], parse: 'lines' },
  dnsx_resolve: { desc: 'dnsx: resolve A/CNAME records for a host', bin: 'dnsx', params: { target: { kind: 'host', pattern: TARGET } },
    argv: () => ['dnsx', '-silent', '-a', '-aaaa', '-cname', '-resp'], stdin: (p) => p.target + '\n', parse: 'text' },
  whatweb: { desc: 'whatweb fingerprint (aggression 1, one request)', bin: 'whatweb', params: { target: { kind: 'url', pattern: TARGET } },
    argv: (p, o) => ['whatweb', '-a', '1', '--color=never', `--log-brief=${path.join(o, 'whatweb.txt')}`, p.target], parse: 'text' },
  wafw00f: { desc: 'wafw00f: detect a WAF in front of a site', bin: 'wafw00f', params: { target: { kind: 'url', pattern: TARGET } },
    argv: (p) => ['wafw00f', p.target], parse: 'text' },
  sslscan: { desc: 'sslscan: TLS versions, ciphers, certificate', bin: 'sslscan', params: { target: { kind: 'host', pattern: TARGET } },
    argv: (p, o) => ['sslscan', '--no-colour', `--xml=${path.join(o, 'sslscan.xml')}`, p.target], parse: 'text' },
  nuclei: { desc: 'nuclei templates against one URL (severity filter, rate-limited)', bin: 'nuclei', params: { target: { kind: 'url', pattern: TARGET }, severity: { pattern: /^(info|low|medium|high|critical)(,(info|low|medium|high|critical))*$/, default: 'medium,high,critical' }, tags: { pattern: /^[a-z0-9,_-]{1,200}$/, optional: true }, rate: { ...N(1, 150), default: '30' } },
    argv: (p, o) => ['nuclei', '-u', p.target, '-severity', p.severity, ...(p.tags ? ['-tags', p.tags] : []), '-rate-limit', p.rate, '-silent', '-jsonl', '-o', path.join(o, 'nuclei.jsonl'), '-disable-update-check'], parse: 'jsonl' },
  ffuf_dir: { desc: 'ffuf content discovery: URL must contain FUZZ (e.g. https://host/FUZZ)', bin: 'ffuf', params: { target: { kind: 'url', pattern: /^https?:\/\/[A-Za-z0-9._:\[\]-]+(\/[A-Za-z0-9._~%\/-]*)?FUZZ[A-Za-z0-9._~%\/-]*$/ }, wordlist: { ...WORDLIST, default: '/usr/share/seclists/Discovery/Web-Content/raft-small-directories.txt' }, rate: { ...N(1, 200), default: '40' }, mc: { pattern: /^[\d,]{1,60}$/, default: '200,204,301,302,307,401,403,405' } },
    argv: (p, o) => ['ffuf', '-u', p.target, '-w', p.wordlist, '-rate', p.rate, '-mc', p.mc, '-ac', '-s', '-of', 'json', '-o', path.join(o, 'ffuf.json')], parse: 'ffuf' },
  tshark_summary: { desc: 'blue team: summarize a pcap (protocol hierarchy, top conversations, DNS queries, HTTP hosts)', bin: 'tshark', params: { file: { kind: 'file', pattern: /^[A-Za-z0-9._\/~+-]{1,300}$/ } }, noTarget: true,
    run: async (p, o, exec) => {
      const parts = [];
      for (const [h, args] of [['protocol hierarchy', ['-q', '-z', 'io,phs']], ['top IPv4 conversations', ['-q', '-z', 'conv,ip']],
        ['DNS queries', ['-Y', 'dns.flags.response == 0', '-T', 'fields', '-e', 'dns.qry.name']], ['HTTP hosts / URIs', ['-Y', 'http.request', '-T', 'fields', '-e', 'http.host', '-e', 'http.request.uri']],
        ['TLS SNI', ['-Y', 'tls.handshake.extensions_server_name', '-T', 'fields', '-e', 'tls.handshake.extensions_server_name']]]) {
        const r = await exec(['tshark', '-r', p.file, ...args]);
        let txt = r.out.trim(); if (/fields/.test(args.join(' '))) { const c = {}; for (const l of txt.split('\n').filter(Boolean)) c[l] = (c[l] || 0) + 1; txt = Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, 40).map(([k, v]) => `${String(v).padStart(5)}  ${k}`).join('\n'); }
        parts.push(`## ${h}\n${txt.split('\n').slice(0, 60).join('\n') || '(none)'}`);
      }
      const txt = parts.join('\n\n'); fs.writeFileSync(path.join(o, 'tshark-summary.txt'), txt); return { ok: true, summary: txt };
    } },
};

function liveWrite(s) {
  let show = /^(1|true|yes)$/i.test(process.env.AGENT_BRIDGE_TERMINAL_SHOW || '');
  try { show = show || !!JSON.parse(fs.readFileSync(path.join(HOME, '.config', 'agent-bridge', 'terminal.json'), 'utf8')).show; } catch {}
  if (!show) return;
  const dir = path.join(HOME, '.cache', 'agent-bridge'), log = path.join(dir, 'live.log'), pidf = path.join(dir, 'live.pid');
  try {
    fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(log, s);
    let pid = 0; try { pid = Number(fs.readFileSync(pidf, 'utf8')); } catch {}
    let alive = false; try { if (pid) { process.kill(pid, 0); alive = true; } } catch {}
    if (!alive) { const c = spawn('konsole', ['--separate', '--nofork', '-p', 'tabtitle=agent live', '-e', 'tail', '-n', '300', '-F', log], { detached: true, stdio: 'ignore' }); c.unref(); fs.writeFileSync(pidf, String(c.pid)); }
  } catch {}
}
const which = (b) => { for (const d of (process.env.PATH || '').split(':')) { try { fs.accessSync(path.join(d, b), fs.constants.X_OK); return true; } catch {} } return false; };

function execArgv(argv, { timeoutMs, stdin, cwd }) {
  return new Promise((res) => {
    const c = spawn(argv[0], argv.slice(1), { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' } });
    let out = '', err = ''; const cap = 4e6;
    c.stdout.on('data', d => { if (out.length < cap) out += d; liveWrite(String(d)); });
    c.stderr.on('data', d => { if (err.length < cap) err += d; });
    const t = setTimeout(() => { try { c.kill('SIGTERM'); } catch {} setTimeout(() => { try { c.kill('SIGKILL'); } catch {} }, 3000); }, timeoutMs);
    c.on('error', e => { clearTimeout(t); res({ code: -1, out, err: String(e.message || e), timedOut: false }); });
    c.on('close', (code, sig) => { clearTimeout(t); res({ code, out, err, timedOut: sig === 'SIGTERM' || sig === 'SIGKILL' }); });
    if (stdin) c.stdin.end(stdin); else c.stdin.end();
  });
}

function parse(kind, o, r) {
  const read = (f) => { try { return fs.readFileSync(path.join(o, f), 'utf8'); } catch { return ''; } };
  if (kind === 'nmap') {
    const xml = read('nmap.xml'); const hosts = [];
    for (const h of xml.split('<host ').slice(1)) {
      const addr = (/<address addr="([^"]+)"/.exec(h) || [])[1], state = (/<status state="([^"]+)"/.exec(h) || [])[1];
      const names = [...h.matchAll(/<hostname name="([^"]+)"/g)].map(m => m[1]);
      const ports = [...h.matchAll(/<port protocol="(\w+)" portid="(\d+)">([\s\S]*?)<\/port>/g)].map(m => ({ port: +m[2], proto: m[1], state: (/<state state="([^"]+)"/.exec(m[3]) || [])[1],
        service: (/<service name="([^"]+)"/.exec(m[3]) || [])[1] || '', version: [(/product="([^"]+)"/.exec(m[3]) || [])[1], (/ version="([^"]+)"/.exec(m[3]) || [])[1]].filter(Boolean).join(' ') })).filter(p => p.state === 'open');
      hosts.push({ addr, names, state, ports });
    }
    return hosts.length ? hosts.map(h => `${h.addr}${h.names.length ? ` (${h.names.join(', ')})` : ''} ${h.state}${h.ports.length ? ':\n' + h.ports.map(p => `  ${p.port}/${p.proto}  ${p.service}  ${p.version}`.trimEnd()).join('\n') : ''}`).join('\n') : (r.out.trim() || 'no hosts up');
  }
  if (kind === 'jsonl') {
    const file = fs.readdirSync(o).find(f => f.endsWith('.jsonl')); const rows = (file ? read(file) : r.out).split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    if (!rows.length) return 'no results';
    return `${rows.length} result(s):\n` + rows.slice(0, 60).map(x => x['template-id'] ? `  [${x.info?.severity}] ${x['template-id']} — ${x.info?.name || ''} @ ${x['matched-at'] || x.host}${x['extracted-results'] ? ` → ${x['extracted-results'].slice(0, 3).join(', ')}` : ''}`
      : `  ${x.url || x.input} [${x.status_code ?? x['status-code'] ?? ''}] ${x.title || ''} ${(x.tech || x.technologies || []).slice(0, 6).join(', ')}`.trimEnd()).join('\n');
  }
  if (kind === 'ffuf') {
    let j = {}; try { j = JSON.parse(read('ffuf.json')); } catch {}
    const rs = j.results || []; if (!rs.length) return 'no paths found';
    return `${rs.length} hit(s):\n` + rs.slice(0, 100).map(x => `  [${x.status}] ${x.url}  (${x.length} bytes${x.redirectlocation ? ` → ${x.redirectlocation}` : ''})`).join('\n');
  }
  if (kind === 'lines') { const f = fs.readdirSync(o).find(x => x.endsWith('.txt')); const l = (f ? read(f) : r.out).split('\n').filter(Boolean); return l.length ? `${l.length} line(s):\n` + l.slice(0, 200).join('\n') : 'no results'; }
  return (r.out.trim() || r.err.trim()).split('\n').slice(0, 120).join('\n') || 'no output';
}

export async function secScan(a = {}) {
  if (!a.recipe) return 'recipes:\n' + Object.entries(RECIPES).map(([k, r]) => `  ${k}${which(r.bin) ? '' : ' (NOT INSTALLED)'}: ${r.desc}\n    params: ${Object.entries(r.params).map(([n, s]) => `${n}${s.default ? `=${s.default}` : ''}${s.optional ? '?' : ''}`).join(', ')}`).join('\n');
  const r = RECIPES[a.recipe]; if (!r) throw new Error(`unknown recipe "${a.recipe}". Call sec_scan without recipe to list them.`);
  if (!which(r.bin)) throw new Error(`${r.bin} is not installed`);
  const p = {}; const given = a.params || {};
  for (const k of Object.keys(given)) if (!r.params[k]) throw new Error(`unknown param "${k}" for ${a.recipe} (has: ${Object.keys(r.params).join(', ')})`);
  for (const [k, s] of Object.entries(r.params)) {
    let v = given[k] ?? (k === 'target' ? a.target : undefined) ?? s.default;
    if (v == null) { if (s.optional) continue; throw new Error(`missing param "${k}"`); }
    v = String(v).trim();
    if (v.startsWith('-')) throw new Error(`param ${k} may not start with "-"`);
    if (!(s.pattern || SAFE).test(v) || (s.check && !s.check(v))) throw new Error(`param ${k}="${v}" is not allowed${s.hint ? ` (${s.hint})` : ''}`);
    if (s.kind === 'path' || s.kind === 'file') { v = path.resolve(v.replace(/^~(?=\/|$)/, HOME)); if (!fs.existsSync(v)) throw new Error(`${k}: ${v} does not exist`); }
    p[k] = v;
  }
  const e = activeEngagement();
  if (!r.noTarget) {
    if (!e) throw new Error('no active engagement: start one with engagement_start (scope + authorization) before scanning anything.');
    const host = p.target.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '').replace(/FUZZ.*$/, '');
    const v = checkScope([r.params.target.kind === 'cidr' ? p.target : host], e)[0];
    if (v.verdict !== 'IN') throw new Error(`⛔ ${p.target} is not in engagement "${e.name}" scope (${v.why}). Not scanned.`);
  }
  const base = e ? path.join(e.dir, 'evidence', 'scans') : path.join(HOME, '.cache', 'agent-bridge', 'scans');
  const o = path.join(base, `${new Date().toISOString().replace(/[:.]/g, '-')}-${a.recipe}`); fs.mkdirSync(o, { recursive: true });
  const timeoutMs = Math.min(Math.max(Number(a.timeoutSec) || 600, 10), 3000) * 1000;
  const t0 = Date.now();
  let summary, ok = true, note = '';
  if (r.run) {
    const exec = async (argv) => { liveWrite(`\x1b[1;36m$ ${argv.join(' ')}\x1b[0m\n`); logCommand(argv.join(' '), 'sec_scan'); return execArgv(argv, { timeoutMs, cwd: o }); };
    const res = await r.run(p, o, exec); summary = res.summary; ok = res.ok;
  } else {
    const argv = r.argv(p, o);
    liveWrite(`\n\x1b[2m── ${new Date().toLocaleTimeString()}  sec_scan ${a.recipe}${e ? `  · engagement ${e.name}` : ''}\x1b[0m\n\x1b[1;36m$ ${argv.join(' ')}\x1b[0m\n`);
    logCommand(argv.join(' '), 'sec_scan');
    const res = await execArgv(argv, { timeoutMs, stdin: r.stdin && r.stdin(p), cwd: o });
    ok = res.code === 0 && !res.timedOut;
    if (res.timedOut) note = `\n⚠ stopped after ${timeoutMs / 1000}s (timeoutSec); partial results above.`;
    else if (res.code !== 0) note = `\n⚠ exit ${res.code}: ${res.err.trim().split('\n').slice(-5).join(' | ')}`;
    fs.writeFileSync(path.join(o, 'stdout.txt'), res.out); if (res.err) fs.writeFileSync(path.join(o, 'stderr.txt'), res.err);
    summary = parse(r.parse, o, res);
  }
  liveWrite(`\x1b[${ok ? '1;32' : '1;31'}m[sec_scan ${a.recipe} ${ok ? 'done' : 'finished with errors'} in ${Math.round((Date.now() - t0) / 1000)}s]\x1b[0m\n`);
  return `sec_scan ${a.recipe} ${p.target || p.file || ''} — ${Math.round((Date.now() - t0) / 1000)}s, output in ${o}\n\n${summary}${note}`;
}
export const SCAN_TOOLS = { sec_scan: secScan };
